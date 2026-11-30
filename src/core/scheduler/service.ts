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
 *    (the scheduler claims only the latest slot at or before now). A tick still going when the timer fires is not
 *    joined by a second one.
 * Definitions are read once, at start; a changed definition takes effect when the scheduler is next started.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GroupProcRow } from '../processGroups';
import { sweepLaunchSettings } from './headlessRunner';
import { Scheduler, type Runner } from './scheduler';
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
  /** Where the service reports what it did (log rows with a `kind`). */
  log: (event: Record<string, unknown>) => void;
  now?: () => number;
  tickMs?: number;
  setInterval?: (fn: () => unknown, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  processTable?: () => Promise<GroupProcRow[]>;
}

export interface SchedulerService {
  /** One tick now (the timer's own), unless one is still going. */
  tick: () => Promise<void>;
  stop: () => void;
}

/** Reads the task folder into the store; returns nothing, reporting each refused file through `log`. */
function loadTasks(o: SchedulerServiceOptions, store: SchedulerStore, now: number): void {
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
    try {
      const def = importTaskDefinition(readFileSync(file, 'utf8'), { ceilingUsd: o.settings.ceilingUsd });
      store.putTask(def, now);
      kept.add(def.id);
    } catch (e) {
      o.log({ kind: 'scheduler-task-refused', file, reason: (e as Error).message });
    }
  }
  for (const t of store.tasks()) if (!kept.has(t.def.id)) store.removeTask(t.def.id);
}

/** Starts the scheduler when its setting is on; resolves once its first tick is done. Null when it is off, or when no
 *  hive is open. */
export async function startSchedulerService(o: SchedulerServiceOptions): Promise<SchedulerService | null> {
  if (!o.settings.enabled) return null;
  const hiveRoot = o.hiveRoot();
  if (!hiveRoot) {
    o.log({ kind: 'scheduler-not-started', reason: 'no hive is open' });
    return null;
  }
  const now = o.now ?? Date.now;
  const store = o.openStore();
  loadTasks(o, store, now());
  const swept = await sweepLaunchSettings({ store, settingsDir: o.settingsDir, hiveRoot, processTable: o.processTable, now });
  if (swept.removed.length || swept.error) o.log({ kind: 'scheduler-launch-sweep', removed: swept.removed.length, error: swept.error });
  const scheduler = new Scheduler({ store, hiveRoot, runner: o.runner(), now, processTable: o.processTable });
  let going = false;
  const tick = async (): Promise<void> => {
    if (going) {
      o.log({ kind: 'scheduler-tick-skipped', reason: 'the previous tick is still going' });
      return;
    }
    going = true;
    try {
      const r = await scheduler.tick();
      if (r.ran.length || r.skipped.length || r.errors.length || r.ahead.length || r.paused.length) {
        o.log({ kind: 'scheduler-tick', ran: r.ran, skipped: r.skipped.map((x) => x.reason), errors: r.errors, ahead: r.ahead.map((x) => x.reason), paused: r.paused });
      }
    } catch (e) {
      o.log({ kind: 'scheduler-tick-failed', reason: (e as Error).message });
    } finally {
      going = false;
    }
  };
  await tick();
  const handle = (o.setInterval ?? setInterval)(() => { void tick(); }, o.tickMs ?? SCHEDULER_TICK_MS);
  return {
    tick,
    stop: () => {
      (o.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout)))(handle);
      store.close();
    },
  };
}
