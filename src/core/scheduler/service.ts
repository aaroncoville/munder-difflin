/**
 * The scheduler as an app runs it: switched by one setting, off unless that setting is exactly { "enabled": true }.
 *
 * Off, nothing happens: no database is opened, no runner is built, no timer is set, so no scheduled run can start.
 *
 * On, the service:
 *  - reads every `*.json` task definition in its tasks folder (a private folder of the app's, which no agent can
 *    write) and stores each that imports (task.ts importTaskDefinition, with the setting's ceilingUsd); a file that
 *    does not import is reported and left out, and a stored task whose file is gone is removed, so it no longer runs;
 *  - removes launch settings files a scheduler that died while its CLI ran left behind (sweepLaunchSettings);
 *  - ticks at once, then every tickMs. Ticking at once is the missed-run policy: a slot that fell due while the app
 *    was not running, or the machine was asleep, runs when the app is next up, once, and only the latest such slot
 *    (the scheduler claims only the latest slot at or before now). Ticks may overlap, so a long run never holds back
 *    another task's slot; the scheduler never starts a task one of its ticks is still running.
 * Its handle exists before anything runs, and stop() is safe at any moment: it ends ticking, waits a bounded time for
 * runs whose CLI is about to start (recording those that do not, as stopped by quit), and closes the store. A run
 * whose CLI has started is left running: its CLI writes its result to files, and the next start records it.
 * Definitions are read at start, and a definition file re-saved since is taken again on the next tick; a file removed
 * is taken out at the next start.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { writeOutboxMessage } from '../headlessStream';
import type { GroupProcRow } from '../processGroups';
import { sweepLaunchSettings } from './headlessRunner';
import { lostSpendOf, Scheduler, type Runner } from './scheduler';
import type { SchedulerStore } from './store';
import { importTaskDefinition } from './task';

export interface SchedulerServiceSettings {
  enabled: boolean;
  /** The highest cap any one task may have, in US dollars; none when absent. */
  ceilingUsd?: number;
}

/** The service's settings from the raw config value: on only when it is an object whose `enabled` is exactly true. */
export function schedulerServiceSettings(raw: unknown): SchedulerServiceSettings {
  if (typeof raw !== 'object' || raw === null || (raw as { enabled?: unknown }).enabled !== true) return { enabled: false };
  const ceiling = (raw as { ceilingUsd?: unknown }).ceilingUsd;
  return typeof ceiling === 'number' && ceiling > 0 ? { enabled: true, ceilingUsd: ceiling } : { enabled: true };
}

/** The default time between ticks. */
export const SCHEDULER_TICK_MS = 60_000;

export interface SchedulerServiceOptions {
  settings: SchedulerServiceSettings;
  /** Holds again, as a scheduled run's, the hook token stored with a run still running from before this start. Called
   *  for each such run as the service starts, before it returns, so before the app takes any hook call. */
  holdHookToken?: (h: { runId: string; token: string; agentId: string; cwd: string }) => void;
  /** Stops holding a run's hook token once the attempt it was issued for is over. */
  releaseHookToken?: (token: string) => void;
  /** The hive the runs belong to; null when none is open (then the service does not start). */
  hiveRoot: () => string | null;
  /** The folder the task definitions are read from. */
  tasksDir: string;
  /** The seat settings folder, for the launch settings sweep. */
  settingsDir: string;
  /** Opens core.db. Called only when the service starts. */
  openStore: () => SchedulerStore;
  /** Builds the runner. Called only when the service starts. */
  runner: () => Runner;
  /** Told after every tick which tasks are paused because their runs' cost rows could not be written, for the task
   *  board. */
  onPaused?: (paused: Array<{ taskId: string; runs: string[]; lost: number }>) => void;
  /** Told after every tick which runs spent what could not be known (no cost row), for the task board. */
  onLost?: (lost: Array<{ taskId: string; runId: string; reason: string }>) => void;
  /** Told after every tick which runs left running have had a CLI that could be neither confirmed as running nor as
   *  gone for a while (TickReport.unconfirmed), so the board can say so; an empty list once none has. */
  onUnconfirmed?: (unconfirmed: Array<{ taskId: string; runId: string; since: number }>) => void;
  /** The private folder the runner's CLI writes its output files to (Scheduler runFilesDir). */
  runFilesDir?: string;
  /** Told why the scheduler did not start, when it is on but cannot start (core.db cannot be opened). */
  onNotStarted?: (why: string) => void;
  /** Where the service reports what it did (log rows with a `kind`). */
  log: (event: Record<string, unknown>) => void;
  now?: () => number;
  tickMs?: number;
  setInterval?: (fn: () => unknown, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  processTable?: () => Promise<GroupProcRow[]>;
}

export interface SchedulerService {
  /** Settles once the definitions are read, the sweep is done and the first tick has run. */
  ready: Promise<void>;
  /** One tick now (the timer's own). Nothing, once stopped. */
  tick: () => Promise<void>;
  /** Stops ticking, waits up to `graceMs` (SCHEDULER_STOP_GRACE_MS) for runs whose CLI is about to start, then
   *  closes the store. Safe to call at any moment, and more than once. */
  stop: (graceMs?: number) => Promise<void>;
}

/** Reads the task folder into the store, reporting each refused file through `log` (once per version of the file).
 *  A stored task whose file has been re-saved (its content or its time changed) is taken again, and the count of its
 *  attempts whose spend could not be known is reset: re-saving the file is how the operator, who alone can write the
 *  folder, resumes a task paused by them. With `remove`, a stored task whose file is gone is removed. */
function loadTasks(o: SchedulerServiceOptions, store: SchedulerStore, now: number, refused: Map<string, number>, remove: boolean): void {
  let names: string[];
  try {
    names = readdirSync(o.tasksDir).filter((n) => n.endsWith('.json')).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') o.log({ kind: 'scheduler-tasks-unreadable', dir: o.tasksDir, reason: (e as Error).message });
    names = [];
  }
  const kept = new Set<string>();
  for (const name of names) {
    const file = join(o.tasksDir, name);
    let mtime = 0;
    try {
      mtime = statSync(file).mtimeMs;
      const def = importTaskDefinition(readFileSync(file, 'utf8'), { ceilingUsd: o.settings.ceilingUsd });
      kept.add(def.id);
      refused.delete(file);
      const stored = store.getTask(def.id);
      const storedMtime = stored ? store.taskFileMtime(def.id) : null;
      if (stored && JSON.stringify(stored) === JSON.stringify(def) && storedMtime === mtime) continue;
      // A file stored before its time was kept is not counted as re-saved.
      if (stored && storedMtime !== null) store.resetLost(def.id);
      store.putTask(def, now, mtime);
    } catch (e) {
      if (refused.get(file) !== mtime) o.log({ kind: 'scheduler-task-refused', file, reason: (e as Error).message });
      refused.set(file, mtime);
    }
  }
  if (remove) for (const t of store.tasks()) if (!kept.has(t.def.id)) store.removeTask(t.def.id);
}

/** How long stop() waits for runs whose CLI is about to start before it closes the store. It never waits for a
 *  run's CLI: a run whose CLI has started keeps running when the app quits. */
export const SCHEDULER_STOP_GRACE_MS = 5000;

/** Starts the scheduler when its setting is on, and returns its handle at once, before anything runs, so the caller
 *  can stop it at any moment; `ready` settles once the first tick is done. Null when it is off, or when no hive is
 *  open. */
export function startSchedulerService(o: SchedulerServiceOptions): SchedulerService | null {
  if (!o.settings.enabled) return null;
  const hiveRoot = o.hiveRoot();
  if (!hiveRoot) {
    o.log({ kind: 'scheduler-not-started', reason: 'no hive is open' });
    return null;
  }
  const now = o.now ?? Date.now;
  let store: SchedulerStore;
  try {
    store = o.openStore();
  } catch (e) {
    // A scheduler that cannot start never takes its caller down: it stays off and says why.
    const reason = `core.db could not be opened: ${(e as Error).message}`;
    o.log({ kind: 'scheduler-not-started', reason });
    try { o.onNotStarted?.(reason); } catch { /* best effort */ }
    return null;
  }
  // A run still running from before this start may have a CLI that outlived the app: its hook token is held again
  // now, synchronously, so its calls are a scheduled run's from the first one the app takes.
  try {
    for (const h of store.heldHookIdentities()) { try { o.holdHookToken?.(h); } catch { /* that run's calls are then unknown */ } }
  } catch (e) { o.log({ kind: 'scheduler-hook-tokens-not-held', reason: (e as Error).message }); }
  let stopped = false;
  let timer: unknown = null;
  let lastLogged = '';
  const refused = new Map<string, number>();
  let scheduler: Scheduler | null = null;

  // Ticks may overlap: a run that takes longer than the timer's period must not hold back other tasks' slots. The
  // scheduler itself never starts a task that one of its ticks is still running.
  const tick = (): Promise<void> => {
    if (stopped || !scheduler) return Promise.resolve();
    const s = scheduler;
    const p = (async () => {
      try {
        // A definition re-saved since the last tick is taken now (and lifts a pause for lost spend).
        loadTasks(o, store, now(), refused, false);
        const r = await s.tick();
        try { o.onPaused?.(r.paused.map((p) => ({ taskId: p.taskId, runs: p.runs, lost: p.lost }))); } catch { /* the board is told on the next tick */ }
        try { if (o.onLost && !stopped) o.onLost(lostSpendOf(store)); } catch { /* the board is told on the next tick */ }
        try { o.onUnconfirmed?.(r.unconfirmed.map((u) => ({ taskId: u.taskId, runId: u.runId, since: u.since }))); } catch { /* the board is told on the next tick */ }
        const row = { ran: r.ran, skipped: r.skipped.map((x) => x.reason), errors: r.errors, ahead: r.ahead.map((x) => x.reason), paused: r.paused };
        // A state that lasts (a run waiting for a limit to reset, a paused task, a clock ahead) is logged when it
        // starts and when it changes, not on every tick.
        const key = JSON.stringify({ ...row, ahead: r.ahead.map((x) => [x.taskId, x.slot]) });
        if ((r.ran.length || r.skipped.length || r.errors.length || r.ahead.length || r.paused.length) && key !== lastLogged) o.log({ kind: 'scheduler-tick', ...row });
        lastLogged = key;
      } catch (e) {
        if (!stopped) o.log({ kind: 'scheduler-tick-failed', reason: (e as Error).message });
      }
    })();
    return p;
  };

  const ready = (async () => {
    try {
      loadTasks(o, store, now(), refused, true);
      const swept = await sweepLaunchSettings({ store, settingsDir: o.settingsDir, hiveRoot, processTable: o.processTable, now });
      if (swept.removed.length || swept.error) o.log({ kind: 'scheduler-launch-sweep', removed: swept.removed.length, error: swept.error });
      if (stopped) return;
      scheduler = new Scheduler({ store, hiveRoot, runner: o.runner(), now, processTable: o.processTable, runFilesDir: o.runFilesDir, releaseHookToken: o.releaseHookToken, log: o.log });
      const survivors = await scheduler.sweepQuitSurvivors();
      if (survivors.length) o.log({ kind: 'scheduler-quit-survivors-stopped', runs: survivors });
      if (stopped) return;
      timer = (o.setInterval ?? setInterval)(() => tick(), o.tickMs ?? SCHEDULER_TICK_MS);
      await tick();
    } catch (e) {
      if (!stopped) {
        const reason = (e as Error).message;
        o.log({ kind: 'scheduler-not-started', reason });
        try { o.onNotStarted?.(reason); } catch { /* best effort */ }
      }
    }
  })();

  return {
    ready,
    tick,
    stop: async (graceMs = SCHEDULER_STOP_GRACE_MS) => {
      if (stopped) return;
      stopped = true;
      if (timer !== null) (o.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout)))(timer);
      // A run whose CLI has started is left running: the CLI writes its result to its output files, and the next start
      // records it. A run whose CLI has not started is not started, and is recorded so before the store closes.
      const quit = scheduler ? await scheduler.stopForQuit({ waitMs: graceMs }) : [];
      if (quit.length) {
        try {
          const at = new Date(now()).toISOString();
          writeOutboxMessage(hiveRoot, quit[0].agentId, {
            id: `${at.replace(/[:.]/g, '-')}-scheduled-quit-${quit[0].runId}`, to: 'god', act: 'inform', created_at: at,
            subject: `Scheduled runs stopped by quit: ${quit.map((q) => q.taskId).join(', ')}`,
            body: [
              'The app quit before these scheduled runs had started their CLIs, so they were not started. Nothing was spent, and their slots are not run again.',
              ...quit.map((q) => `- task ${q.taskId}, run ${q.runId} (slot ${q.slot}), ran ${Math.round(q.ranMs / 1000)} s`),
            ].join('\n'),
          });
        } catch (e) {
          o.log({ kind: 'scheduler-quit-mail-failed', reason: (e as Error).message });
        }
      }
      // A tick still going is waiting on a CLI, or on a read that ends shortly; the writes it makes are synchronous,
      // so the store can close between them, and anything it would still write is judged at the next start.
      // A store that fails to close is reported; stop() still resolves, so the app's quit waits for the rest.
      try { store.close(); } catch (e) { o.log({ kind: 'scheduler-store-close-failed', reason: (e as Error).message }); }
    },
  };
}
