/**
 * The runner that runs a scheduled task as one headless stream (headlessStream.ts runHeadlessStream).
 *
 * A thin adapter: the frozen definition gives the prompt, seat, model, working folder, output file and timeout; the
 * job gives the cap, passed as maxBudgetUsd (the CLI's --max-budget-usd); everything else a seat needs (settings
 * folder, staged hook runtime, plugin map, CLI path, environment) is fixed when the adapter is made. The stream's own
 * cost row and done message are switched off through its `effects` option, because the scheduler writes both, keyed
 * by the run id, so that a resumed run cannot repeat them. The adapter itself writes nothing in the hive.
 *
 * Each launch gets a settings file of its own, keyed by the run id and the attempt (the seat's launchKey), and before
 * the CLI starts the scheduler is given that file's argument, which no other launch's command line holds (the seat's
 * onLaunch, the job's onLaunch). The CLI's pid and process group are handed to it as soon as
 * it starts (the seat's onSpawn, the job's onProcess), so a scheduler that dies while the CLI runs leaves a record the next one can check before starting
 * another. A definition with no timeout gets DEFAULT_SCHEDULED_TIMEOUT_MS: the scheduler heartbeats its lease for as
 * long as the runner works, so a run with no limit could hold its task for good.
 *
 * A definition naming a root the seat could not write (outside the seat's write roots for that working folder) is
 * refused before anything runs: the run fails with that reason rather than run without the folder it was written for.
 */
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { headlessLaunchSettingsFile, LAUNCH_SETTINGS_PREFIX } from '../headlessSeat';
import { holds } from '../hookRuntime';
import { runHeadlessStream as realRunHeadlessStream, type HeadlessCost, type HeadlessStreamOptions, type HeadlessStreamResult } from '../headlessStream';
import { seatWriteRoots } from '../writeRoots';
import { probeProcessGroups, type GroupProcRow } from '../processGroups';
import type { Runner } from './scheduler';
import type { SchedulerStore, StoredRun } from './store';

/** What a seat needs besides the task definition. */
export type HeadlessRunnerSeat = Omit<HeadlessStreamOptions, 'prompt' | 'agentId' | 'model' | 'maxBudgetUsd' | 'cwd' | 'outputFile' | 'timeoutMs' | 'effects' | 'onSpawn' | 'onLaunch' | 'launchKey'> & {
  /** The variables that let one run's hooks reach the app while it runs (Hive.scheduledHookIdentity), and how to
   *  revoke them when the run returns; null when there is no hive socket, and then the hooks fail open. */
  hookIdentity?: (who: { agentId: string; cwd: string; runId: string }) => { env: Record<string, string>; token?: string; release: () => void } | null;
};

/** The time limit of a scheduled run whose definition sets none. */
export const DEFAULT_SCHEDULED_TIMEOUT_MS = 30 * 60_000;

export interface HeadlessRunnerDeps {
  runHeadlessStream: (o: HeadlessStreamOptions) => Promise<HeadlessStreamResult>;
}

const LEFT_TO_SCHEDULER: HeadlessCost = { costRecorded: false, costReason: 'recorded by the scheduler, keyed by the run id', row: null };

export function headlessStreamRunner(seat: HeadlessRunnerSeat, deps: HeadlessRunnerDeps = { runHeadlessStream: realRunHeadlessStream }): Runner {
  const { hookIdentity, ...seatOptions } = seat;
  return async (job) => {
    const s = job.snapshot;
    const writable = seatWriteRoots({ root: seat.hiveRoot, agentId: s.agentId, isGod: seat.isGod === true, cwd: s.cwd });
    const outside = s.roots.find((r) => !writable.some((w) => holds(w, r)));
    if (outside) throw new Error(`the task names ${outside}, which is outside the seat's write roots (${writable.join(', ')})`);
    // Without one (or if it cannot be issued) the run's hooks fail open, as when the app is closed.
    let id: ReturnType<NonNullable<typeof hookIdentity>> = null;
    try { id = hookIdentity?.({ agentId: s.agentId, cwd: s.cwd, runId: job.runId }) ?? null; } catch { id = null; }
    // A CLI carries an identity only once it is stored with its run, so a restarted app can hold it again for a CLI
    // that outlived this one. Not stored, the token is let go and the run starts with none: its hooks fail open.
    if (id) {
      let stored = false;
      if (id.token && job.onHookIdentity) {
        try { job.onHookIdentity({ token: id.token, agentId: s.agentId, cwd: s.cwd }); stored = true; } catch { stored = false; }
      }
      if (!stored) { id.release(); id = null; }
    }
    try {
      return await runOne(job, s, id);
    } finally {
      id?.release();
    }
  };

  async function runOne(job: Parameters<Runner>[0], s: Parameters<Runner>[0]['snapshot'], id: { env: Record<string, string> } | null): ReturnType<Runner> {
    const result = await deps.runHeadlessStream({
      ...seatOptions,
      ...(id ? { seatEnv: id.env } : {}),
      prompt: s.prompt, agentId: s.agentId, model: s.model, cwd: s.cwd, outputFile: s.outputFile,
      maxBudgetUsd: job.maxBudgetUsd,
      timeoutMs: s.timeoutMs ?? DEFAULT_SCHEDULED_TIMEOUT_MS,
      launchKey: `${job.runId}.a${job.attempt}`,
      onLaunch: (l) => job.onLaunch(`--settings ${l.settingsFile} `),
      onSpawn: job.onProcess,
      effects: { recordCost: () => LEFT_TO_SCHEDULER, publish: () => '' },
    });
    return { run: result.run, done: result.done, doneReason: result.doneReason };
  }
}

export interface LaunchSettingsSweep {
  /** The launch settings files removed. */
  removed: string[];
  /** Launch settings files kept: their run is still going, or a live process names them. */
  kept: string[];
  /** Why nothing was removed: the folder or the process table could not be read. */
  error: string | null;
}

/** A launch settings file younger than this is never removed: a launch's file is written just before its CLI
 *  starts, so a fresh file may belong to a CLI the process table does not show yet. */
export const LAUNCH_SETTINGS_MIN_AGE_MS = 10 * 60_000;

/** The exact form of a launch's settings file name: the prefix, a SHA-256 digest in lowercase hex, and .json
 *  (seatSettings.ts). Anything else in the folder is not a launch file and is never removed. */
const LAUNCH_FILE_NAME = new RegExp(`^${LAUNCH_SETTINGS_PREFIX}[0-9a-f]{64}\\.json$`);

/** Characters that may sit beside a file name inside a longer one. */
const NAME_CHAR = /[A-Za-z0-9._-]/;

/**
 * Whether `commandLine` names the file `name` anywhere, whatever the flag form, quoting, folder spelling or position:
 * the name holds a digest no other file shares, and a process table gives no reliable way to split arguments. Erring
 * this way only keeps a small private file a while longer; a file removed from under a running CLI cannot be put
 * back. The name must stand whole, so a longer name that merely contains it does not count. A plain substring search,
 * so nothing in the name is ever read as pattern syntax.
 */
export function commandLineNames(commandLine: string, name: string): boolean {
  for (let i = commandLine.indexOf(name); i !== -1; i = commandLine.indexOf(name, i + 1)) {
    const before = i === 0 ? '' : commandLine[i - 1];
    const after = commandLine[i + name.length] ?? '';
    if (!NAME_CHAR.test(before) && !NAME_CHAR.test(after)) return true;
  }
  return false;
}

/** Run states in which a launch's settings file may still be read by its CLI. */
const OPEN_STATES: ReadonlyArray<StoredRun['state']> = ['claimed', 'running', 'ran'];

/**
 * Removes the launch settings files a scheduler that died while its CLI ran left in the seat settings folder. For
 * a scheduler to call when it starts.
 *
 * Only entries named exactly as a launch's own file are looked at (LAUNCH_FILE_NAME); a seat's shared settings file
 * is never touched. Each is matched to its run through core.db (every attempt of every run, by the name the adapter
 * gives its launch from this hive's folder). The settings folder is shared by every hive on the machine, so a file
 * that matches none of this hive's runs is another hive's, or belongs to a run this hive no longer knows, and is
 * kept. A file is removed only when it is a regular file at least LAUNCH_SETTINGS_MIN_AGE_MS old, its run in this
 * hive is over, and its name appears in no running process's command line (one read of the process table): an
 * orphaned CLI may still be reading it. When the folder, the hive or the table cannot be read, nothing is removed and
 * the error says why.
 */
export async function sweepLaunchSettings(o: {
  store: SchedulerStore; settingsDir: string; hiveRoot: string; processTable?: () => Promise<GroupProcRow[]>;
  /** The wall clock (epoch ms), for the files' age. */
  now?: () => number;
}): Promise<LaunchSettingsSweep> {
  const out: LaunchSettingsSweep = { removed: [], kept: [], error: null };
  let names: string[];
  try {
    names = readdirSync(o.settingsDir).filter((n) => LAUNCH_FILE_NAME.test(n));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return out;
    return { ...out, error: `the seat settings folder could not be read: ${(e as Error).message}` };
  }
  if (!names.length) return out;
  const stateOf = new Map<string, StoredRun['state']>();
  try {
    for (const run of o.store.runs()) {
      for (let n = 1; n <= Math.max(1, run.attempt); n++) {
        stateOf.set(basename(headlessLaunchSettingsFile(o.settingsDir, o.hiveRoot, run.snapshot.agentId, `${run.id}.a${n}`)), run.state);
      }
    }
  } catch (e) {
    return { ...out, error: `the runs' launch settings files could not be named, so none was removed: ${(e as Error).message}` };
  }
  let rows: GroupProcRow[];
  try {
    rows = await (o.processTable ?? probeProcessGroups)();
  } catch (e) {
    return { ...out, error: `the process table could not be read, so no launch settings file was removed: ${(e as Error).message}` };
  }
  const named = (name: string): boolean => rows.some((r) => commandLineNames(r.commandLine, name));
  const now = (o.now ?? Date.now)();
  for (const name of names) {
    const file = join(o.settingsDir, name);
    const state = stateOf.get(name);
    let st;
    try { st = lstatSync(file); } catch { continue; }
    if (!st.isFile() || now - st.mtimeMs < LAUNCH_SETTINGS_MIN_AGE_MS || state === undefined || OPEN_STATES.includes(state) || named(name)) {
      out.kept.push(file);
      continue;
    }
    try { rmSync(file, { force: true }); out.removed.push(file); } catch { out.kept.push(file); }
  }
  return out;
}
