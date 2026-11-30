/**
 * Starts the app's scheduled headless runs (core/scheduler/service.ts), from the middle of starting the hive's
 * services. Off unless the scheduledRuns setting is { "enabled": true }: off, nothing is opened or built and no run
 * can start. Task definitions are read from a private folder of the app's, which no agent can write, so no agent can
 * schedule a run.
 *
 * It never throws: a scheduler that cannot start (a core.db the store refuses, a folder that cannot be made private)
 * stays off, and the reason is logged and shown on the task board, while the rest of start-up goes on.
 */
import { join } from 'node:path';
import { headlessStreamRunner, type HeadlessRunnerSeat } from '../core/scheduler/headlessRunner';
import { schedulerServiceSettings, startSchedulerService, type SchedulerService } from '../core/scheduler/service';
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
    setScheduledPaused: (paused: Array<{ taskId: string; runs: string[] }>) => void;
    setSchedulerNotStarted: (why: string | null) => void;
  };
  /** Opens core.db for the hive at `hiveRoot`. */
  openStore: (hiveRoot: string) => SchedulerStore;
}

export function startScheduledRuns(d: ScheduledRunsDeps): SchedulerService | null {
  const log = (event: Record<string, unknown>): void => { try { d.hive.appendLog(event); } catch { /* best effort */ } };
  const notStarted = (why: string): void => { try { d.hive.setSchedulerNotStarted(why); } catch { /* best effort */ } };
  try {
    const settings = schedulerServiceSettings(d.setting);
    if (!settings.enabled) return null;
    const tasksDir = join(d.userData, 'scheduled-tasks');
    d.registerPrivateDir(tasksDir, 'the scheduled tasks folder');
    return startSchedulerService({
      settings, tasksDir, log,
      hiveRoot: () => d.hive.root(),
      settingsDir: join(d.userData, 'seat-settings'),
      openStore: () => d.openStore(d.hive.root() as string),
      runner: () => headlessStreamRunner(d.hive.scheduledRunSeat()),
      // Paused tasks, and a scheduler that did not start, reach the task board on the cost rows' notice line.
      onPaused: (paused) => d.hive.setScheduledPaused(paused),
      onNotStarted: notStarted,
    });
  } catch (e) {
    const reason = (e as Error).message;
    log({ kind: 'scheduler-not-started', reason });
    notStarted(reason);
    return null;
  }
}
