/**
 * Starts the app's scheduled headless runs (core/scheduler/service.ts), from the middle of starting the hive's
 * services. Off unless the scheduledRuns setting is { "enabled": true }: off, nothing is opened or built and no run
 * can start. Task definitions are read from a private folder of the app's, which no agent can write, so no agent can
 * schedule a run.
 *
 * It never throws: a scheduler that cannot start (a core.db the store refuses, a folder that cannot be made private)
 * stays off, and the reason is logged and shown on the task board, while the rest of start-up goes on.
 */
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { headlessStreamRunner, type HeadlessRunnerSeat } from '../core/scheduler/headlessRunner';
import { schedulerServiceSettings, startSchedulerService, type SchedulerService } from '../core/scheduler/service';
import type { Runner } from '../core/scheduler/scheduler';
import type { SchedulerStore } from '../core/scheduler/store';

export interface ScheduledRunsDeps {
  /** The raw scheduledRuns setting. */
  setting: unknown;
  /** The app's data folder. */
  userData: string;
  registerPrivateDir: (dir: string, what: string) => void;
  hive: {
    root: () => string | null;
    appendLog: (event: Record<string, unknown>) => void;
    scheduledRunSeat: () => HeadlessRunnerSeat;
    setScheduledPaused: (paused: Array<{ taskId: string; runs: string[]; lost?: number }>) => void;
    setScheduledLost: (lost: Array<{ taskId: string; runId: string; reason: string }>) => void;
    setScheduledUnconfirmed: (unconfirmed: Array<{ taskId: string; runId: string; since: number }>) => void;
    setSchedulerNotStarted: (why: string | null) => void;
    holdScheduledToken: (h: { runId: string; token: string; agentId: string; cwd: string }) => void;
    releaseScheduledToken: (token: string) => void;
  };
  /** Opens core.db for the hive at `hiveRoot`. */
  openStore: (hiveRoot: string) => SchedulerStore;
  /** Builds the runner from the seat (headlessStreamRunner); for tests. */
  makeRunner?: (seat: HeadlessRunnerSeat) => Runner;
}

/** The app's folders for scheduled runs: the task definitions, and the hive's runs' CLI output. The output folder is
 *  the hive's own (named by a digest of its resolved path), since a run's id comes from its task and slot alone and
 *  two hives can share both: one hive's result must never be read as another's. */
export function scheduledRunsFolders(userData: string, hiveRoot: string): { tasksDir: string; runFilesDir: string } {
  const hive = createHash('sha256').update(realpathSync(hiveRoot)).digest('hex').slice(0, 32);
  return { tasksDir: join(userData, 'scheduled-tasks'), runFilesDir: join(userData, 'scheduled-run-output', hive) };
}

/** Makes `dir` (and its parent folders) when missing, and refuses one that is not a real folder of this user's that
 *  only this user can read and write: a link, another user's folder, or one others can enter would let them read or
 *  plant a run's output. */
export function ensurePrivateFolder(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const d of [dir, join(dir, '..')]) {
    const st = lstatSync(d);
    const uid = process.getuid?.();
    if (!st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077) !== 0) {
      throw new Error(`${d} is not a private folder (it must be a folder of this user's, not a link, with mode 700; it has mode ${(st.mode & 0o777).toString(8)})`);
    }
  }
}

export function startScheduledRuns(d: ScheduledRunsDeps): SchedulerService | null {
  const log = (event: Record<string, unknown>): void => { try { d.hive.appendLog(event); } catch { /* best effort */ } };
  const notStarted = (why: string): void => { try { d.hive.setSchedulerNotStarted(why); } catch { /* best effort */ } };
  try {
    const settings = schedulerServiceSettings(d.setting);
    if (!settings.enabled) return null;
    const hiveRoot = d.hive.root();
    if (!hiveRoot) return null;
    const { tasksDir, runFilesDir } = scheduledRunsFolders(d.userData, hiveRoot);
    d.registerPrivateDir(tasksDir, 'the scheduled tasks folder');
    // Each run's CLI writes its output here, so a run can finish while the app is closed and be read at the next
    // start; private like the seat settings, since it holds what the CLI printed.
    d.registerPrivateDir(runFilesDir, 'the scheduled run output folder');
    ensurePrivateFolder(runFilesDir);
    return startSchedulerService({
      settings, tasksDir, log,
      hiveRoot: () => d.hive.root(),
      settingsDir: join(d.userData, 'seat-settings'),
      openStore: () => d.openStore(d.hive.root() as string),
      runFilesDir,
      runner: () => (d.makeRunner ?? headlessStreamRunner)({ ...d.hive.scheduledRunSeat(), outputDir: runFilesDir }),
      // Paused tasks, and a scheduler that did not start, reach the task board on the cost rows' notice line.
      onPaused: (paused) => d.hive.setScheduledPaused(paused),
      onLost: (lost) => d.hive.setScheduledLost(lost),
      onUnconfirmed: (unconfirmed) => d.hive.setScheduledUnconfirmed(unconfirmed),
      // A run's hook token outlives an app restart while the run is running (scheduler store).
      holdHookToken: (h) => d.hive.holdScheduledToken(h),
      releaseHookToken: (token) => d.hive.releaseScheduledToken(token),
      onNotStarted: notStarted,
    });
  } catch (e) {
    const reason = (e as Error).message;
    log({ kind: 'scheduler-not-started', reason });
    notStarted(reason);
    return null;
  }
}
