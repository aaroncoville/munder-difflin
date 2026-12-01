/**
 * The scheduler: on each tick, every task that is due is claimed as one run and run, and every run a crash or restart
 * left unfinished is resumed.
 *
 * Claim. A run is one row per (task, slot), unique in core.db; its id is derived from the task and the slot's key, and
 * the slot is named by the schedule, never by the clock reading (task.ts). A slot fires only when it falls after the
 * task was first stored and after the newest slot already claimed for the task, so neither a second scheduler, nor a
 * restart, nor a wall clock stepped backwards can fire a slot twice or fire an older slot after a newer one. A clock
 * stepped forwards over several slots fires only the latest of them, once; slots it skipped are not run. The same rule
 * is the missed-run policy: slots that fell due while no scheduler ran yield one run, of the latest. At claim, the task
 * definition is frozen into the run row; the run uses that snapshot whatever is edited later.
 *
 * Lease. Only the holder of the task's lease (lease.ts) claims or runs it, and the holder heartbeats while its runner
 * works. A live holder on this host is never taken over; a dead one's run is resumed by the next holder. A run whose
 * runner had finished ("ran", its outcome stored) is finished off without calling the runner again. One that was
 * "claimed" is started. The lease is released when the task's turn ends, however it ends.
 *
 * Resume, not repeat. A run found "running" belonged to a scheduler that died while its runner worked, and the process
 * that runner started (the headless CLI, detached into a process group of its own) may still be running and spending.
 * So the runner reports that process as soon as it starts (RunJob.onProcess), and its pid, process group, host and
 * start time are stored on the run row. A later scheduler judges that record by the file lock's own rule
 * (fileLock.ts isStaleHolder: a pid that is running, and not proven by its start time to be another process, is
 * alive; asked on this machine whatever host name was recorded, since core.db is local to it), and also asks whether
 * anything is left in the process group:
 *  - still running: the run is not started again. The task is skipped with a reason naming the process, the same
 *    "hung" report a live lease holder gets; the run goes on once the process has ended. Stopping a stuck one is the
 *    operator's call.
 *  - gone: the CLI may have finished while no scheduler watched it. With an output folder (runFilesDir), the CLI
 *    wrote its output to files of the run's attempt, and a complete result there is judged (the done-check
 *    included) and recorded, with its cost row and done mail, and the run is never started again.
 *  - gone with no complete result, or never reported: the CLI died, and the attempt counts. The runner is started
 *    again only while fewer than MAX_RUN_ATTEMPTS attempts have been made; after that the run is marked failed.
 *  - still running past its time limit, or with an output file past the output bound: the CLI ran on while no
 *    scheduler watched it, so the bounds the runner would have kept are kept now: it is killed with its group and
 *    the run fails, without another attempt.
 * A normal quit leaves a run whose CLI has started to that CLI, for the next start to read as above
 * (stopForQuit).
 * Before the process is started, the runner says what its command line will hold that no other process's does: the
 * headless seat's settings file argument, for a settings file of this run and attempt's own (headlessRunner.ts). That
 * is written to the run row first; a runner that cannot have it
 * written does not start the process. So a crash between the start and the pid's record cannot hide the process: a
 * later scheduler that finds a "running" run with that text but no pid reads the process table once, and a process
 * (not itself) holding exactly that text is recorded, with its start time, and judged as above. Since the text names
 * the run and the attempt, another task's CLI on the same seat never matches. A run whose runner gave no such text, or whose process is not
 * found, counts as an attempt, so at most MAX_RUN_ATTEMPTS processes can ever be started for one run.
 *
 * In this process, a task whose turn is still going is not started again by a second tick (a lease whose holder's
 * host name has changed would otherwise look like another machine's, and be taken over by its own process).
 *
 * Side effects, keyed by the run id. A finished run gets at most one cost-ledger row and one done mail, however often
 * it is resumed:
 *  - the cost row carries the run id (run_id). Before appending, the run row records "pending" and the ledger's size;
 *    after, "recorded". A run found "pending" was interrupted between the two, so the ledger is searched from that
 *    size for a row with its run id, and only appended to when there is none. The ledger is append-only, so the
 *    search is bounded by what was appended since.
 *  - the done mail's id is derived from the run id and the claim time. Before writing, the run row records "pending"
 *    and the id; after, "sent". Before writing, the seat's outbox and then outbox/.sent (where the router files a
 *    delivered message under the same name, perhaps with a prefix) are searched for that id: in that order, because
 *    mail moves from the first to the second, so a message the router moves in between is still seen.
 * A run whose cost row or done mail cannot be written (the ledger or the seat's outbox refuses it) stays "ran" with
 * the reason stored and shown in the status, is reported on each tick, and is tried again; it does not hold up the
 * task's later slots, except that once MAX_UNRECORDED_RUNS of a task's runs have spent with their cost rows unwritten,
 * the task is paused: no run of it starts until they are recorded. The pause is reported on each tick, shown in the
 * status, and sent to god once from the seat's outbox. A clock that ran ahead and claimed a future slot is reported on each tick until that slot's time.
 *
 * One window is left: a crash after the runner's process has ended but before its outcome is stored (one synchronous
 * SQLite write) leaves the run "running" with a process that is gone, so it counts as an interrupted attempt and is
 * run again while attempts remain; the ledger then has one row, for the second turn.
 *
 * No run starts without a spend cap: a frozen definition whose maxBudgetUsd is not a positive number (one stored by
 * some other way than importTaskDefinition, which refuses it) fails before its runner is called.
 *
 * Usage limits. A run the CLI stopped because the account's usage limit was reached (usageLimit.ts) is marked failed
 * and, when the CLI said when the limit resets, re-queued: a run of its own (its own id, cost row and done mail) for the
 * same slot and frozen definition, claimed in the same write, that starts no earlier than the reset. A slot is
 * re-queued at most once, and a limit whose reset time cannot be read, or is not in the future, is not re-queued, so
 * a limit that stays on costs at most two launches per slot. Only the latest slot runs, so a re-queued run that has
 * not started when the task's next slot falls due gives way to that slot, whatever its reset time.
 *
 * A runner that throws marks the run failed with its reason; it writes no cost row and no mail, and is not retried. A
 * run whose CLI did not succeed (a usage limit, a budget stop, an error) gets its cost row as any other, and is marked
 * failed with the CLI's reason, never done.
 */
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readdirSync, readSync, rmSync, statSync } from 'node:fs';
import { hostname, uptime } from 'node:os';
import { join } from 'node:path';
import { defaultStartTime, isStaleHolder } from '../fileLock';
import { probeProcessGroups, type GroupProcRow } from '../processGroups';
import { HEADLESS_MAX_OUTPUT_BYTES, headlessOutputFiles, judgeHeadlessOutput, readBounded, readTail, type HeadlessRun } from '../headlessSeat';
import { appendCostLedgerRow, COST_LEDGER_FILE } from '../costLedgerFile';
import { checkHeadlessOutput, headlessCostRow, headlessDoneMessage, writeOutboxMessage } from '../headlessStream';
import { leaseStatus, ownsLease, releaseLease, renewLease, takeLease, type HeldLease, type LeaseStatus } from './lease';
import type { RunnerProcess, SchedulerStore, StoredRun } from './store';
import { slotAtOrBefore, type ScheduledTask, type Slot } from './task';
import { DEFAULT_SCHEDULED_TIMEOUT_MS } from './headlessRunner';
import { usageLimitStop } from './usageLimit';

/** What a runner is given: the run, the definition frozen at claim, and the cap to pass as --max-budget-usd. */
export interface RunJob {
  runId: string;
  taskId: string;
  slot: string;
  snapshot: ScheduledTask;
  maxBudgetUsd: number;
  /** Which attempt at the run this is (1 for the first). With runId it names this launch and no other. */
  attempt: number;
  /** The runner calls this as soon as it has started the process that does the work (the headless CLI), with its
   *  pid and the process group it leads, before awaiting anything: see the header. */
  onProcess: (proc: { pid: number; pgid: number | null }) => void;
  /** The runner calls this just before it starts that process, with text its command line will hold and no other
   *  process's will, naming this run and attempt (the headless seat's settings file argument for a launch keyed by
   *  run id and attempt): see the header. If it throws, the runner must not
   *  start the process. */
  onLaunch: (marker: string) => void;
  /** The runner calls this with the hook identity it was issued for this attempt, before it starts the process, so
   *  the scheduler stores it with the run. */
  onHookIdentity?: (h: { token: string; agentId: string; cwd: string }) => void;
}

/** What a runner returns: the finished headless run, and whether its output is in place. */
export interface RunnerOutcome {
  run: HeadlessRun;
  done: boolean;
  doneReason: string | null;
}

/** Runs one job. It records no cost and sends no mail: the scheduler does both, keyed by the run id. */
export type Runner = (job: RunJob) => Promise<RunnerOutcome>;

/** Points between the steps of a run, where a test can stop the process as a crash would. Not for production use. */
export interface SchedulerHooks {
  afterClaim?: () => void;
  beforeRunnerStart?: () => void;
  afterRunnerResult?: () => void;
  afterCostAppend?: () => void;
  afterMailWrite?: () => void;
}

export const DEFAULT_LEASE_MS = 120_000;

/** How many times one run's runner may be started before a run interrupted again is marked failed. */
export const MAX_RUN_ATTEMPTS = 2;

/** The suffix of a re-queued run's slot key: a slot is re-queued at most once. */
const REQUEUE_SUFFIX = '~limit1';

/** How many of a task's runs may have spent with their cost rows unwritten before the task is paused. */
export const MAX_UNRECORDED_RUNS = 2;

/** The start of a run's failure when a quit stopped it. */
export const STOPPED_BY_QUIT = 'stopped by quit';

/** A run in flight in this scheduler (Scheduler.flights). */
interface Flight {
  runId: string; taskId: string; slot: string; agentId: string; lease: HeldLease; startedAt: number;
  proc: { pid: number; pgid: number | null } | null;
  /** The lease heartbeat while its runner works. */
  beat?: ReturnType<typeof setInterval>;
  /** Whether its runner's launch was allowed (onLaunch returned), so its CLI is being or has been started. */
  launched: boolean;
  /** Whether the quit refused its runner's launch (onLaunch), so no CLI of it was started. */
  launchRefused: boolean;
  /** Whether it has been recorded as stopped by quit. */
  recorded: boolean;
}

/** What a run's output files say (Scheduler.readRunResult). */
type RunFileResult =
  | { kind: 'none' }
  | { kind: 'unreadable'; why: string }
  | { kind: 'complete'; j: ReturnType<typeof judgeHeadlessOutput>; stdout: string; stderr: string; finishedAt: number | null }
  | { kind: 'over'; complete: boolean; j: ReturnType<typeof judgeHeadlessOutput>; stdout: string; stderr: string; why: string };

/** A run a quit stopped. */
export interface StoppedRun { taskId: string; runId: string; slot: string; agentId: string; ranMs: number }

/** The longest one process start-time read may take (it runs ps on macOS). */
const START_READ_MS = 500;

/** How many times, and how far apart, a launched CLI's start time is read when a read gives nothing. */
const START_READ_TRIES = 4;
const START_RETRY_MS = 1000;

/** How long a run left running may stay unconfirmed (its CLI can be neither proven its own nor proven gone) before
 *  the board and god are told. */
export const UNCONFIRMED_TELL_MS = 10 * 60_000;

/** Whether the process recorded as a run's CLI is that CLI: proven its own, proven gone (or another process), or
 *  not known, because a read failed or timed out, or its start time was never recorded. */
type CliIdentity = 'own' | 'gone' | 'unknown';

export interface SchedulerOptions {
  store: SchedulerStore;
  /** The hive the cost ledger and the seats' outboxes are in. */
  hiveRoot: string;
  runner: Runner;
  /** The wall clock (epoch ms). */
  now?: () => number;
  /** How long a lease lasts after its last heartbeat (default DEFAULT_LEASE_MS). */
  leaseMs?: number;
  /** How often the holder heartbeats while its runner works (default a quarter of leaseMs). */
  heartbeatMs?: number;
  /** When process `pid` started (fileLock.ts defaultStartTime). */
  startTime?: (pid: number, timeoutMs: number) => string | null;
  /** One read of the process table, with process groups (processGroups.ts probeProcessGroups). */
  processTable?: () => Promise<GroupProcRow[]>;
  /** The private folder the runner's CLI writes its output files to (headlessSeat outputDir), named by run id and
   *  attempt: where a run that ended while no scheduler watched it is read from. */
  runFilesDir?: string;
  /** The output bound of each of a run's output files (default HEADLESS_MAX_OUTPUT_BYTES). */
  maxOutputBytes?: number;
  /** When this machine last started (epoch ms); for tests. A process recorded as started before it cannot be alive. */
  bootTime?: () => number | null;
  /** Sends a signal (process.kill); for tests. */
  kill?: (pid: number, sig: NodeJS.Signals) => void;
  /** Stops the app holding a run's hook token, once the attempt it was issued for is over. */
  releaseHookToken?: (token: string) => void;
  /** Where the scheduler reports an event the app keeps in its log. */
  log?: (event: Record<string, unknown>) => void;
  hooks?: SchedulerHooks;
}

export interface TickReport {
  /** Runs this tick took to an end, or left failed. */
  ran: Array<{ taskId: string; runId: string; slot: string; state: StoredRun['state'] }>;
  /** Tasks with work to do that were left alone, and why: their lease is someone else's (holder), the process an
   *  earlier runner started for their run is still running (runner), or this scheduler is already running them. */
  skipped: Array<{ taskId: string; reason: string; holder?: LeaseStatus; runner?: RunnerProcess }>;
  /** Tasks whose turn stopped on an error; their run is left to resume on a later tick. */
  errors: Array<{ taskId: string; error: string }>;
  /** Tasks whose newest run is for a slot after the clock's reading: a clock that ran ahead claimed it. No earlier slot
   *  fires after a later one, so the task runs nothing until that slot's time comes; this says so on every tick. */
  ahead: Array<{ taskId: string; slot: string; slotAt: number; reason: string }>;
  /** Tasks paused because MAX_UNRECORDED_RUNS of their runs have spent with their cost rows unwritten: the runs. */
  paused: Array<{ taskId: string; runs: string[]; reason: string; lost: number }>;
  /** Runs left running whose CLI has been neither proven their own nor proven gone for UNCONFIRMED_TELL_MS or more,
   *  and since when. They are not started again. */
  unconfirmed: Array<{ taskId: string; runId: string; since: number }>;
}

/** The lease was taken over while this holder was still working. */
class LeaseLost extends Error {}

/** A run's id: the same for the same task and slot, whoever claims it. */
export function runIdFor(taskId: string, slot: string): string {
  return `r-${createHash('sha256').update(`${taskId}\n${slot}`).digest('hex').slice(0, 24)}`;
}

/** The done mail's id for a run: a safe message id, in the router's time-first form. */
export function doneMailIdFor(run: Pick<StoredRun, 'id' | 'claimedAt'>): string {
  return `${new Date(run.claimedAt).toISOString().replace(/[:.]/g, '-')}-scheduled-${run.id}`;
}

/** Whether the ledger has a row for `runId` at or after byte `from` (from the start, if the ledger is now shorter). */
function ledgerHasRun(ledger: string, runId: string, from: number): boolean {
  let fd: number;
  try { fd = openSync(ledger, 'r'); } catch { return false; }
  try {
    const size = fstatSync(fd).size;
    const start = from <= size ? from : 0;
    const buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, start + got);
      if (n === 0) break;
      got += n;
    }
    return buf.subarray(0, got).toString('utf8').split('\n').some((line) => {
      if (!line.includes(runId)) return false;
      try { return (JSON.parse(line) as { run_id?: unknown }).run_id === runId; } catch { return false; }
    });
  } finally {
    closeSync(fd);
  }
}

/** Whether process group `pgid` still has a member: signal 0 to the group, where EPERM means one exists. */
function groupHasMember(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function sizeOf(file: string): number {
  try { return statSync(file).size; } catch { return 0; }
}

/** Whether a message with id `id` is in the seat's outbox or has been filed under outbox/.sent. */
function mailWritten(outbox: string, id: string): boolean {
  const named = (n: string): boolean => n === `${id}.json` || n.endsWith(`-${id}.json`);
  for (const dir of [outbox, join(outbox, '.sent')]) {
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { continue; }
    if (names.some(named)) return true;
  }
  return false;
}

export class Scheduler {
  private readonly store: SchedulerStore;
  private readonly now: () => number;
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;
  private readonly hooks: SchedulerHooks;
  /** Tasks whose turn is going on in this process. */
  private readonly inFlight = new Set<string>();
  /** Runs in flight in this scheduler, from the moment one is about to start its runner until the runner has returned
   *  and the run is recorded, with the process the runner reported, if any. A quit waits on these, not on processes,
   *  so a run whose process is not reported yet is not missed. */
  private readonly flights = new Map<string, Flight>();
  /** Set by stopForQuit: no runner starts and no CLI is launched; a run whose launch the quit refused is recorded as
   *  stopped by quit, and a run whose CLI was launched is left to it. */
  private quitting = false;
  private readonly stopped: StoppedRun[] = [];

  constructor(private readonly o: SchedulerOptions) {
    this.store = o.store;
    this.now = o.now ?? Date.now;
    this.leaseMs = o.leaseMs ?? DEFAULT_LEASE_MS;
    this.heartbeatMs = o.heartbeatMs ?? Math.max(10, Math.floor(this.leaseMs / 4));
    this.hooks = o.hooks ?? {};
  }

  /** Resumes every unfinished run and claims and runs every due slot, each task under its lease, all at once. */
  async tick(): Promise<TickReport> {
    const report: TickReport = { ran: [], skipped: [], errors: [], ahead: [], paused: [], unconfirmed: [] };
    await Promise.all(this.store.tasks().map((t) => this.tickTask(t.def.id, t.createdAt, report)));
    return report;
  }

  /** The task's run whose runner has not finished, if any: the one run a task's turn starts or resumes. */
  private openRun(taskId: string): StoredRun | null {
    const open = this.store.runs(taskId).filter((r) => r.state === 'claimed' || r.state === 'running');
    return open[0] ?? null;
  }

  /** The task's runs whose runner has finished but whose cost row or done mail is still to be written. */
  private unfinished(taskId: string): StoredRun[] {
    return this.store.runs(taskId).filter((r) => r.state === 'ran');
  }

  /** The slot to claim now, if any: the latest one at or before now, if it falls after the task was first stored and
   *  after the newest slot already claimed. */
  private dueSlot(def: ScheduledTask, createdAt: number, now: number): Slot | null {
    const slot = slotAtOrBefore(def.schedule, now);
    if (slot.at < createdAt) return null;
    const newest = this.store.db.prepare('SELECT MAX(slot_at) AS at FROM scheduler_runs WHERE task_id = ?').get(def.id) as { at: number | null };
    return newest.at !== null && slot.at <= Number(newest.at) ? null : slot;
  }

  private async tickTask(taskId: string, createdAt: number, report: TickReport): Promise<void> {
    const def = this.store.getTask(taskId);
    if (!def) return;
    const now = this.now();
    const ahead = newestAhead(this.store, taskId, now);
    if (ahead) {
      report.ahead.push({ taskId, slot: ahead.slot, slotAt: ahead.slotAt, reason: `task ${taskId}: its newest run is for slot ${ahead.slot}, `
        + `which lies after the clock's reading now (${new Date(now).toISOString()}), so a clock that ran ahead claimed it; no earlier slot fires `
        + 'after a later one, so the task runs nothing until that slot\'s time comes. If the clock was wrong, removing that run lets the task go on' });
    }
    if (!this.openRun(taskId) && !this.unfinished(taskId).length && !this.dueSlot(def, createdAt, now)) return;
    if (this.inFlight.has(taskId)) {
      report.skipped.push({ taskId, reason: `task ${taskId}: this scheduler is already running it` });
      return;
    }
    const took = takeLease(this.store, taskId, now, { leaseMs: this.leaseMs, startTime: this.o.startTime });
    if (!took.ok) {
      report.skipped.push({ taskId, reason: took.holder.summary, holder: took.holder });
      return;
    }
    const lease = took.lease;
    this.inFlight.add(taskId);
    const problem = (error: string): void => { report.errors.push({ taskId, error }); };
    try {
      for (const done of this.unfinished(taskId)) {
        const end = this.finish(done, lease, problem);
        if (end !== 'ran') report.ran.push({ taskId, runId: done.id, slot: done.slot, state: end });
      }
      if (this.paused(def, report, problem)) return;
      let run = this.openRun(taskId);
      if (run && run.state === 'claimed' && (run.notBefore !== null || run.attempt === 0)) {
        // A run that has never started (re-queued after a usage limit, or claimed by a scheduler that was quitting)
        // gives way to a newer due slot of its task whatever its reset time, so one start never runs both; a
        // re-queued one otherwise waits for the reset.
        const due = this.dueSlot(def, createdAt, now);
        if (!due && run.notBefore !== null && run.notBefore > now) {
          report.skipped.push({ taskId, reason: `task ${taskId}: run ${run.id} was stopped by a usage limit and waits for it; the limit resets at ${new Date(run.notBefore).toISOString()}, and the run starts then` });
          return;
        }
        if (due) {
          this.guarded(lease, "UPDATE scheduler_runs SET state = 'failed', failure = ?, ended_at = ? WHERE id = ?",
            `the run had not started when the task's slot ${due.key} fell due; only the latest slot runs, so this one gives way to it`, now, run.id);
          report.ran.push({ taskId, runId: run.id, slot: run.slot, state: 'failed' });
          run = null;
        }
      }
      // With output files, a run left running is judged by its result first, then by whether its own CLI is still
      // running (pid, start time and launch marker all its own). Only a CLI proven its own is ever signalled; only one
      // proven gone lets the attempt count as lost and the run start again; one that cannot be told is waited for.
      if (run && run.state === 'running' && this.o.runFilesDir) {
        const read = this.readRunResult(run);
        // A CLI still running (and proven the run's own) after its result is complete, or past the bound, is stopped.
        if (read.kind !== 'none' && read.kind !== 'unreadable' && run.runner && await this.cliIdentity(run) === 'own') this.stopSurvivor(run.runner);
        if (read.kind !== 'none') {
          this.unsure.delete(run.id);
          const end = this.recordFromFiles(run, lease, read, problem);
          report.ran.push({ taskId, runId: run.id, slot: run.slot, state: end });
          return;
        }
        if (!run.runner && run.runnerMarker) {
          const why = await this.adoptUnrecorded(run, lease);
          if (why) {
            report.skipped.push({ taskId, reason: why });
            return;
          }
          run = this.store.run(run.id) as StoredRun;
        }
        const who = run.runner ? await this.cliIdentity(run) : 'gone';
        if (who === 'unknown') {
          this.unconfirmed(run, report);
          return;
        }
        this.unsure.delete(run.id);
        if (run.runner && who === 'own') {
          const over = this.overLimits(run);
          if (over) {
            this.stopSurvivor(run.runner);
            this.loseRun(run, lease, `${over} while the app was closed, so its CLI was stopped at this start; what it spent is unknown, and it is not started again`, { terminal: true, keepFiles: false });
            report.ran.push({ taskId, runId: run.id, slot: run.slot, state: 'failed' });
            return;
          }
          report.skipped.push({ taskId, reason: `task ${taskId}: run ${run.id}'s CLI (pid ${run.runner.pid}) is still running from before this start; it is waited for`, runner: run.runner });
          return;
        }
        // Its CLI ended without a result (a shutdown or logout kills it): the attempt's spend is unknown. It may be
        // started again, as any interrupted attempt, but the lost spend counts toward the pause.
        if (run.attempt >= 1) this.loseRun(run, lease, 'its CLI ended while the app was closed without writing a result, so this attempt\'s spend is unknown and not recorded', { terminal: false, keepFiles: false });
        if (this.paused(def, report, problem)) return;
        run = this.store.run(run.id) as StoredRun;
      }
      if (run && run.state === 'running' && !this.o.runFilesDir && !run.runner && run.runnerMarker) {
        const why = await this.adoptUnrecorded(run, lease);
        if (why) {
          report.skipped.push({ taskId, reason: why });
          return;
        }
        run = this.store.run(run.id) as StoredRun;
      }
      if (run && run.state === 'running' && !this.o.runFilesDir && run.runner) {
        const why = this.survivor(run, run.runner);
        if (why) {
          report.skipped.push({ taskId, reason: why, runner: run.runner });
          return;
        }
      }
      if (!run) {
        run = this.claim(taskId, createdAt, lease);
        if (!run) return;
        this.hooks.afterClaim?.();
      }
      const end = await this.execute(run, lease, problem);
      report.ran.push({ taskId, runId: run.id, slot: run.slot, state: end });
      this.paused(def, report, problem);
    } catch (e) {
      report.errors.push({ taskId, error: (e as Error).message });
    } finally {
      // After a quit the store may be closed while a run left running still has its turn; its lease is then judged by
      // its holder at the next start.
      try { releaseLease(this.store, lease); } catch (e) { report.errors.push({ taskId, error: `the lease could not be released: ${(e as Error).message}` }); }
      this.inFlight.delete(taskId);
    }
  }

  /** Why the process an earlier attempt's runner started must be waited for, or null when it is gone. Judged by the
   *  file lock's rule for a recorded holder, with no age: a pid that is running, and not proven by its start time to
   *  be another process, is alive. core.db is local to this machine, so the pid is asked about here whatever host
   *  name was recorded with it: macOS changes its host name with the network, and a recorded name that differs says
   *  nothing about the process. A group that still has a member counts as running too, since the CLI's own
   *  subprocesses join it. */
  private survivor(run: StoredRun, p: RunnerProcess): string | null {
    const startTime = this.o.startTime ?? defaultStartTime;
    const cliAlive = !isStaleHolder({ pid: p.pid, host: hostname(), started: p.started ?? undefined }, Number.POSITIVE_INFINITY,
      { staleMs: 0, startTime: (pid) => startTime(pid, START_READ_MS) });
    const groupAlive = !cliAlive && p.pgid !== null && p.pgid > 1 && groupHasMember(p.pgid);
    if (!cliAlive && !groupAlive) return null;
    const what = cliAlive ? `its runner's process (pid ${p.pid}${p.pgid === null ? '' : `, group ${p.pgid}`})` : `a process in its runner's group ${p.pgid}`;
    return `task ${run.taskId}: run ${run.id} was started by a scheduler that has since stopped, and ${what} on ${p.host} is still running; `
      + 'it is not started again, and the run goes on once that process has ended: if it is stuck, stopping it frees the run';
  }

  /** For a run whose runner said what its process's command line holds but whose pid was never recorded (a crash
   *  between the two): one read of the process table, and a process found holding that text is recorded as the
   *  runner's, to be judged as any recorded one. Returns why the run must wait when the table cannot be read. */
  private async adoptUnrecorded(run: StoredRun, lease: HeldLease): Promise<string | null> {
    const marker = run.runnerMarker as string;
    let rows: GroupProcRow[];
    try {
      rows = await (this.o.processTable ?? probeProcessGroups)();
    } catch (e) {
      return `task ${run.taskId}: run ${run.id} was started by a scheduler that has since stopped before recording its runner's process, and the process table, where it would be found, could not be read (${(e as Error).message}); it is not started again this time`;
    }
    const found = rows.find((r) => r.pid !== process.pid && ` ${r.commandLine} `.includes(` ${marker}`));
    if (found) {
      // Its start time too, so that a later reuse of the pid can be told from it.
      const started = (this.o.startTime ?? defaultStartTime)(found.pid, START_READ_MS);
      this.guarded(lease, 'UPDATE scheduler_runs SET runner_pid = ?, runner_pgid = ?, runner_host = ?, runner_started = ? WHERE id = ?',
        found.pid, found.pgid ?? null, hostname(), started, run.id);
    }
    return null;
  }

  /** The output files of a run's current attempt, when the runner writes them. */
  private runFiles(run: Pick<StoredRun, 'id' | 'attempt'>): { stdout: string; stderr: string } | null {
    return this.o.runFilesDir ? headlessOutputFiles(this.o.runFilesDir, `${run.id}.a${run.attempt}`) : null;
  }

  private removeRunFiles(run: Pick<StoredRun, 'id' | 'attempt'>): void {
    const files = this.runFiles(run);
    if (files) for (const f of [files.stdout, files.stderr]) { try { rmSync(f, { force: true }); } catch { /* left for the next start */ } }
  }

  /** Why a run's CLI, still running, has gone past what it was allowed: its time limit (since it started) or the
   *  output bound of either output file. Null when neither. */
  private overLimits(run: StoredRun): string | null {
    const limitMs = run.snapshot.timeoutMs ?? DEFAULT_SCHEDULED_TIMEOUT_MS;
    if (run.startedAt !== null && this.now() - run.startedAt > limitMs) return `the run went past its time limit of ${limitMs} ms`;
    const files = this.runFiles(run);
    const bound = this.o.maxOutputBytes ?? HEADLESS_MAX_OUTPUT_BYTES;
    for (const stream of ['stdout', 'stderr'] as const) {
      let size = 0;
      try { if (files) size = statSync(files[stream]).size; } catch { /* not there */ }
      if (size > bound) return `the run's ${stream} passed the output bound of ${bound} bytes`;
    }
    return null;
  }

  /** Kills a run's CLI that outlived its scheduler, with its group, never the app's own process. */
  private stopSurvivor(p: RunnerProcess): void {
    const kill = this.o.kill ?? ((pid: number, sig: NodeJS.Signals) => { process.kill(pid, sig); });
    try { kill(p.pgid !== null && p.pgid > 1 ? -p.pgid : p.pid, 'SIGKILL'); } catch { /* already gone */ }
  }

  /** Whether the process recorded as a run's CLI is that CLI (CliIdentity).
   *  - Own: its pid is listed in the process table with the run's launch marker as whole arguments, its start time
   *    reads as the one recorded, and it started after this machine last started.
   *  - Gone: the table does not list the pid, or what was read of it does not match (another command line, another
   *    start time, or a start before the last boot): a pid reused by another program, or a group with that number.
   *  - Unknown: the table or the start time could not be read, or no start time or marker was recorded to match.
   *  Unknown is never taken for gone: a CLI that may be alive and spending is not started a second time. */
  private async cliIdentity(run: StoredRun): Promise<CliIdentity> {
    const p = run.runner;
    if (!p) return 'gone';
    let rows: GroupProcRow[];
    try { rows = await (this.o.processTable ?? probeProcessGroups)(); } catch { return 'unknown'; }
    const row = rows.find((r) => r.pid === p.pid);
    if (!row) return 'gone';
    const marker = run.runnerMarker;
    if (marker && !` ${row.commandLine} `.includes(` ${marker}`)) return 'gone';
    if (!p.started) return 'unknown';
    const now = (this.o.startTime ?? defaultStartTime)(p.pid, START_READ_MS);
    if (now === null) return 'unknown';
    if (now !== p.started) return 'gone';
    // A start time read by ps (fileLock.ts defaultStartTime) is the wall-clock time in UTC; another form gives no date.
    const began = p.started.startsWith('ps:') ? Date.parse(`${p.started.slice(3)} UTC`) : Number.NaN;
    const boot = (this.o.bootTime ?? (() => Date.now() - uptime() * 1000))();
    if (!Number.isNaN(began) && boot !== null && boot > began) return 'gone';
    return marker ? 'own' : 'unknown';
  }

  /** Since when each run left running has had a CLI that could not be told (cliIdentity 'unknown'), by run id. */
  private readonly unsure = new Map<string, number>();

  /** A run whose CLI can be neither proven its own nor proven gone waits as it is: nothing is signalled and nothing is
   *  started, and it is looked at again on the next tick. Once that has lasted UNCONFIRMED_TELL_MS it is reported,
   *  and god is told, once per attempt. */
  private unconfirmed(run: StoredRun, report: TickReport): void {
    const now = this.now();
    const since = this.unsure.get(run.id) ?? now;
    this.unsure.set(run.id, since);
    const pid = run.runner ? run.runner.pid : null;
    report.skipped.push({ taskId: run.taskId, reason: `task ${run.taskId}: whether run ${run.id}'s CLI (pid ${pid}) is still running cannot be confirmed (the process table or its start time could not be read, or no start time was recorded); it is not started again, nothing is signalled, and it is checked again on the next tick` });
    if (now - since < UNCONFIRMED_TELL_MS) return;
    report.unconfirmed.push({ taskId: run.taskId, runId: run.id, since });
    const id = `${new Date(run.claimedAt).toISOString().replace(/[:.]/g, '-')}-scheduled-unconfirmed-${run.id}-a${run.attempt}`;
    try {
      if (!mailWritten(join(this.o.hiveRoot, 'agents', run.snapshot.agentId, 'outbox'), id)) {
        writeOutboxMessage(this.o.hiveRoot, run.snapshot.agentId, { id, to: 'god', act: 'inform', created_at: new Date(now).toISOString(),
          subject: `Scheduled run ${run.id} of ${run.taskId}: whether its CLI is still running cannot be confirmed`,
          body: `Task ${run.taskId}, run ${run.id} (slot ${run.slot}), attempt ${run.attempt}: since ${new Date(since).toISOString()} its CLI (pid ${pid}) could be neither confirmed as still running nor as gone. The run is not started again and nothing is signalled until that can be told. If no CLI of it is running, removing the run's row frees the task.` });
      }
    } catch { /* the board still shows it */ }
  }

  /** What a run's output files say: a complete result, a result past the output bound (with what can be read of it),
   *  files that cannot be read, or nothing to go on (no file, or no complete result: the CLI ended without one, or is
   *  still running). Only a file that is not there counts as no file. */
  private readRunResult(run: StoredRun): RunFileResult {
    const files = this.runFiles(run);
    if (!files) return { kind: 'none' };
    const bound = this.o.maxOutputBytes ?? HEADLESS_MAX_OUTPUT_BYTES;
    const out = readBounded(files.stdout, bound);
    if (out.error) return { kind: 'unreadable', why: out.error };
    if (out.missing) return { kind: 'none' };
    // The bound covers stderr as it covers stdout, as while the run is watched; a stderr that is not there is fine.
    const err = readBounded(files.stderr, bound);
    if (out.over) {
      // The result line is the last one; a CLI past the bound may still have printed it, with what it spent.
      const tail = readTail(files.stdout, Math.min(bound, 64 * 1024)) ?? '';
      const j = judgeHeadlessOutput({ stdout: tail, exitCode: null, signal: null, exitKnown: false });
      return { kind: 'over', complete: j.complete, j, stdout: tail, stderr: err.text, why: `the CLI's stdout passed the output bound of ${bound} bytes while the app was closed` };
    }
    const j = judgeHeadlessOutput({ stdout: out.text, exitCode: null, signal: null, exitKnown: false });
    const errWhy = err.error ? `the CLI's stderr could not be read (${err.error})` : err.over ? `the CLI's stderr passed the output bound of ${bound} bytes while the app was closed` : null;
    if (errWhy) return { kind: 'over', complete: j.complete, j, stdout: out.text, stderr: err.text, why: errWhy };
    if (!j.complete) return { kind: 'none' };
    return { kind: 'complete', j, stdout: out.text, stderr: err.text, finishedAt: out.mtimeMs };
  }

  /** Records a run left running from what its output files say (readRunResult, not 'none'), and returns how it ends. */
  private recordFromFiles(run: StoredRun, lease: HeldLease, read: Exclude<RunFileResult, { kind: 'none' }>, problem: (error: string) => void): StoredRun['state'] {
    this.dropHook(run.id);
    if (read.kind === 'unreadable') {
      this.loseRun(run, lease, `its result could not be read (${read.why}), so what it spent is unknown; its output files are kept, and it is not started again`, { terminal: true, keepFiles: true });
      return 'failed';
    }
    if (read.kind === 'over' && !read.complete) {
      this.loseRun(run, lease, `${read.why}, and no result could be read from its stdout, so what it spent is unknown; its output files are kept, and it is not started again`, { terminal: true, keepFiles: true });
      return 'failed';
    }
    const s = run.snapshot;
    const startedAt = run.startedAt ?? run.claimedAt;
    let error = read.j.error;
    let ok = read.j.ok;
    if (read.kind === 'over') {
      error = read.why;
      ok = false;
    } else {
      // The limit keeps its meaning when nobody watched: the result file's last write is when the CLI printed its
      // result, set by the system rather than by what the CLI says about itself.
      const limitMs = s.timeoutMs ?? DEFAULT_SCHEDULED_TIMEOUT_MS;
      if (read.finishedAt !== null && read.finishedAt - startedAt > limitMs) {
        error = `the run went past its time limit while the app was closed: it finished ${Math.round((read.finishedAt - startedAt) / 1000)} s after it started, over its limit of ${limitMs} ms`;
        ok = false;
      }
    }
    const cli: HeadlessRun = {
      ok, outcome: ok ? 'success' : read.j.outcome === 'budget-stop' ? 'budget-stop' : 'failed', exitCode: null, signal: null,
      result: read.j.result, sessionId: read.j.sessionId, totalCostUsd: read.j.totalCostUsd, subtype: read.j.subtype, error,
      stdout: read.stdout, stderr: read.stderr, argv: [], cwd: s.cwd, settingsFile: '', outputFile: s.outputFile,
      timedOut: false, killSignal: null, startedAt, swept: 0, sweepError: null,
    };
    const check = cli.ok
      ? checkHeadlessOutput({ hiveRoot: this.o.hiveRoot, agentId: s.agentId, cwd: s.cwd }, s.outputFile, { notBefore: startedAt })
      : { done: false, reason: `the run did not succeed: ${cli.error ?? 'the CLI reported an error'}` };
    const outcome: RunnerOutcome = { run: cli, done: check.done, doneReason: check.reason };
    this.guarded(lease, "UPDATE scheduler_runs SET state = 'ran', outcome = ? WHERE id = ?", JSON.stringify(outcome), run.id);
    // Output past the bound, or that could not be read, is kept to show why the run failed.
    if (read.kind !== 'over') this.removeRunFiles(run);
    return this.finish(this.store.run(run.id) as StoredRun, lease, problem);
  }

  /** Records that an attempt of a run spent what cannot be known (its CLI ended or was stopped without a result, or its
   *  result cannot be read): it counts toward the pause for unrecorded spend, and god is told, once per attempt. A
   *  terminal one ends the run failed with no cost row; otherwise the run may be started again. */
  private loseRun(run: StoredRun, lease: HeldLease, why: string, o: { terminal: boolean; keepFiles: boolean }): void {
    this.dropHook(run.id);
    const reason = `attempt ${run.attempt}: ${why}`;
    if (o.terminal) {
      this.guarded(lease, "UPDATE scheduler_runs SET state = 'failed', failure = ?, cost_state = 'none', cost_reason = ?, mail_state = 'none', lost_attempts = COALESCE(lost_attempts, 0) + 1, lost_reason = ?, ended_at = ? WHERE id = ?",
        why, 'what the run spent is unknown', reason, this.now(), run.id);
    } else {
      this.guarded(lease, 'UPDATE scheduler_runs SET lost_attempts = COALESCE(lost_attempts, 0) + 1, lost_reason = ? WHERE id = ?', reason, run.id);
    }
    if (!o.keepFiles) this.removeRunFiles(run);
    const id = `${new Date(run.claimedAt).toISOString().replace(/[:.]/g, '-')}-scheduled-lost-${run.id}-a${run.attempt}`;
    try {
      if (!mailWritten(join(this.o.hiveRoot, 'agents', run.snapshot.agentId, 'outbox'), id)) {
        writeOutboxMessage(this.o.hiveRoot, run.snapshot.agentId, { id, to: 'god', act: 'inform', created_at: new Date(this.now()).toISOString(),
          subject: `Scheduled run ${run.id} of ${run.taskId}: spend unknown, not recorded`,
          body: `Task ${run.taskId}, run ${run.id} (slot ${run.slot}), ${reason}. No cost row could be written for it. Runs whose spend is not recorded count toward pausing the task.` });
      }
    } catch { /* the status and the board still show it */ }
  }

  /** The attempt a run's stored hook identity was issued for is over: the app stops holding its token, and the
   *  stored copy is cleared, so a later start does not hold it again. A run that is still running, or cannot be told,
   *  keeps it. */
  private dropHook(runId: string): void {
    let token: string | null = null;
    try {
      const r = this.store.db.prepare('SELECT hook_token FROM scheduler_runs WHERE id = ?').get(runId) as { hook_token?: string | null } | undefined;
      token = r?.hook_token ?? null;
      if (token) this.store.write(() => { this.store.db.prepare('UPDATE scheduler_runs SET hook_token = NULL, hook_agent = NULL, hook_cwd = NULL WHERE id = ?').run(runId); });
    } catch { /* a closed store (a quit): the next start judges the run */ }
    if (token) { try { this.o.releaseHookToken?.(token); } catch { /* the app's own registry */ } }
  }

  /** Records the runner's process on the run row; see the header. The start time is read after, off the spawn path. A
   *  write that fails is reported through `problem`: the run then counts as unrecorded if this scheduler stops. */
  private recordRunner(run: StoredRun, lease: HeldLease, proc: { pid: number; pgid: number | null }, problem: (error: string) => void): void {
    const failed = (what: string, e: unknown): void => problem(`run ${run.id}: ${what} of its runner's process (pid ${proc.pid}) could not be recorded, so a scheduler that restarts while it runs cannot judge it by that: ${(e as Error).message}`);
    try {
      this.guarded(lease, 'UPDATE scheduler_runs SET runner_pid = ?, runner_pgid = ?, runner_host = ? WHERE id = ?', proc.pid, proc.pgid, hostname(), run.id);
    } catch (e) { failed('the pid', e); return; }
    // A read that gives nothing is tried again: a run whose start time is missing cannot be judged by it later, and
    // waits whenever its pid is listed.
    const read = (tries: number): void => {
      const started = (this.o.startTime ?? defaultStartTime)(proc.pid, START_READ_MS);
      if (started === null) {
        if (tries > 1) setTimeout(() => read(tries - 1), START_RETRY_MS).unref?.();
        return;
      }
      try {
        this.guarded(lease, 'UPDATE scheduler_runs SET runner_started = ? WHERE id = ? AND runner_pid = ?', started, run.id, proc.pid);
      } catch (e) { failed('the start time', e); }
    };
    setImmediate(() => read(START_READ_TRIES));
  }

  /** Claims the due slot, freezing the task's definition as it is stored now; null when there is none to claim. */
  private claim(taskId: string, createdAt: number, lease: HeldLease): StoredRun | null {
    const now = this.now();
    return this.store.write(() => {
      if (!ownsLease(this.store, lease)) throw new LeaseLost(`the lease on task ${taskId} was taken over`);
      const def = this.store.getTask(taskId);
      if (!def) return null;
      const slot = this.dueSlot(def, createdAt, now);
      if (!slot) return null;
      const id = runIdFor(taskId, slot.key);
      const inserted = this.store.db.prepare(`INSERT OR IGNORE INTO scheduler_runs (id, task_id, slot, slot_at, state, snapshot, claimed_at)
        VALUES (?, ?, ?, ?, 'claimed', ?, ?)`).run(id, taskId, slot.key, slot.at, JSON.stringify(def), now);
      return Number(inserted.changes) === 1 ? this.store.run(id) : null;
    });
  }

  /** One write for the run, made only while the lease is still this holder's. */
  private guarded(lease: HeldLease, sql: string, ...args: Array<string | number | null>): void {
    this.store.write(() => {
      if (!ownsLease(this.store, lease)) throw new LeaseLost(`the lease on task ${lease.taskId} was taken over`);
      this.store.db.prepare(sql).run(...args);
    });
  }

  private async execute(claimed: StoredRun, lease: HeldLease, problem: (error: string) => void): Promise<StoredRun['state']> {
    let run = claimed;
    if (run.state === 'claimed' || run.state === 'running') {
      const cap = run.snapshot.maxBudgetUsd as unknown;
      if (typeof cap !== 'number' || !(cap > 0)) {
        this.guarded(lease, "UPDATE scheduler_runs SET state = 'failed', failure = ?, ended_at = ? WHERE id = ?",
          `the task has no spend cap (maxBudgetUsd is ${JSON.stringify(cap) ?? 'missing'}), and no scheduled run starts without one`, this.now(), run.id);
        return 'failed';
      }
      if (run.attempt >= MAX_RUN_ATTEMPTS) {
        this.guarded(lease, "UPDATE scheduler_runs SET state = 'failed', failure = ?, ended_at = ? WHERE id = ?",
          `the run was interrupted after each of its ${run.attempt} attempts (the scheduler stopped while its runner worked); it is not started again`, this.now(), run.id);
        return 'failed';
      }
      if (this.quitting) return run.state;
      // In the same synchronous step as the check above, so a quit that begins from here on sees this run.
      const flight: Flight = { runId: run.id, taskId: run.taskId, slot: run.slot, agentId: run.snapshot.agentId, lease, startedAt: this.now(), proc: null, launched: false, launchRefused: false, recorded: false };
      this.flights.set(run.id, flight);
      try {
        return await this.fly(run, flight, problem);
      } finally {
        this.flights.delete(run.id);
      }
    }
    return this.finish(run, lease, problem);
  }

  /** Starts the run's runner and records what it returned; see execute. */
  private async fly(claimed: StoredRun, flight: Flight, problem: (error: string) => void): Promise<StoredRun['state']> {
    let run = claimed;
    const lease = flight.lease;
    this.hooks.beforeRunnerStart?.();
    this.guarded(lease, "UPDATE scheduler_runs SET state = 'running', attempt = attempt + 1, started_at = ?, runner_pid = NULL, runner_pgid = NULL, runner_host = NULL, runner_started = NULL, runner_marker = NULL WHERE id = ?", this.now(), run.id);
    const beat = setInterval(() => { try { renewLease(this.store, lease, this.now()); } catch { /* the next beat tries again */ } }, this.heartbeatMs);
    flight.beat = beat;
    let outcome: RunnerOutcome;
    try {
      const started = run;
      outcome = await this.o.runner({
        runId: run.id, taskId: run.taskId, slot: run.slot, snapshot: run.snapshot, maxBudgetUsd: run.snapshot.maxBudgetUsd, attempt: run.attempt + 1,
        onProcess: (proc) => {
          flight.proc = proc;
          this.recordRunner(started, lease, proc, problem);
        },
        onLaunch: (marker) => {
          // The runner must not start its CLI when this throws (RunJob.onLaunch), so none starts once a quit has begun.
          if (this.quitting) {
            flight.launchRefused = true;
            throw new Error('the app is quitting, so no CLI is started');
          }
          this.guarded(lease, 'UPDATE scheduler_runs SET runner_marker = ? WHERE id = ?', marker, started.id);
          flight.launched = true;
        },
        onHookIdentity: (h) => {
          // Throws unless the identity is on the run's row, read back: the runner then starts the CLI without it.
          try {
            this.dropHook(started.id);
            this.guarded(lease, 'UPDATE scheduler_runs SET hook_token = ?, hook_agent = ?, hook_cwd = ? WHERE id = ?', h.token, h.agentId, h.cwd, started.id);
            const r = this.store.db.prepare('SELECT hook_token FROM scheduler_runs WHERE id = ?').get(started.id) as { hook_token?: string | null } | undefined;
            if (r?.hook_token !== h.token) throw new Error('the run\'s row does not show the identity after it was written');
          } catch (e) {
            try { this.o.log?.({ kind: 'scheduler-hook-identity-not-stored', taskId: started.taskId, runId: started.id, reason: (e as Error).message }); } catch { /* the log is best effort */ }
            throw e;
          }
        },
      });
      if (!outcome || typeof outcome !== 'object' || !outcome.run) throw new Error('the runner returned no run');
    } catch (e) {
      // Stopped by quit only when the quit refused the launch; a runner that failed for its own reason says so.
      if (flight.launchRefused) return this.recordStopped(flight, 'the app quit before the run\'s CLI was started');
      this.guarded(lease, "UPDATE scheduler_runs SET state = 'failed', failure = ?, ended_at = ? WHERE id = ?", `the runner failed: ${(e as Error).message}`, this.now(), run.id);
      return 'failed';
    } finally {
      clearInterval(beat);
      // The attempt is over, whatever it returned.
      this.dropHook(run.id);
    }
    // A runner that reports a refused launch as a result rather than a throw (the shipped one does) started no CLI.
    if (flight.launchRefused && !outcome.run.ok) return this.recordStopped(flight, 'the app quit before the run\'s CLI was started');
    if (flight.recorded) return 'failed';
    this.guarded(lease, "UPDATE scheduler_runs SET state = 'ran', outcome = ? WHERE id = ?", JSON.stringify(outcome), run.id);
    // Its outcome is stored, so its output files are no longer needed to recover it.
    this.removeRunFiles({ id: run.id, attempt: run.attempt + 1 });
    this.hooks.afterRunnerResult?.();
    run = this.store.run(run.id) as StoredRun;
    return this.finish(run, lease, problem);
  }

  /** Records a run in flight whose CLI was never started as stopped by quit, once: failed, with no cost row (nothing
   *  was spent) and no done mail; its slot is not run again. */
  private recordStopped(flight: Flight, why: string): StoredRun['state'] {
    if (flight.recorded) return 'failed';
    flight.recorded = true;
    this.guarded(flight.lease, "UPDATE scheduler_runs SET state = 'failed', failure = ?, cost_state = 'none', cost_reason = ?, mail_state = 'none', ended_at = ? WHERE id = ?",
      `${STOPPED_BY_QUIT}: ${why}; the slot is not run again`, 'stopped by quit before its CLI was started, so nothing was spent', this.now(), flight.runId);
    this.stopped.push({ taskId: flight.taskId, runId: flight.runId, slot: flight.slot, agentId: flight.agentId, ranMs: this.now() - flight.startedAt });
    return 'failed';
  }

  /** Writes a finished run's cost row and done mail, once each, and ends it done or failed. When either cannot be
   *  written, the run stays "ran" with the reason stored (effects_error, shown in the status) and reported, and is
   *  tried again on later ticks; it no longer holds up the task's later slots. */
  private finish(ran: StoredRun, lease: HeldLease, problem: (error: string) => void): StoredRun['state'] {
    const run = ran;
    try {
      this.writeEffects(run, lease);
    } catch (e) {
      if (e instanceof LeaseLost) throw e;
      const why = `run ${run.id}: its cost row or done mail could not be written (${(e as Error).message}); its turn has been paid for, so it is tried again on each tick, and the task's later slots go on meanwhile`;
      this.guarded(lease, 'UPDATE scheduler_runs SET effects_error = ? WHERE id = ?', why, run.id);
      problem(why);
      return 'ran';
    }
    const cli = (run.outcome as RunnerOutcome).run;
    const limit = cli.ok ? null : usageLimitStop(cli);
    if (limit) return this.requeue(run, lease, limit.resetAt);
    if (!cli.ok) {
      const why = cli.error ?? `the CLI ended ${cli.outcome}${cli.subtype ? ` (${cli.subtype})` : ''}`;
      this.guarded(lease, "UPDATE scheduler_runs SET state = 'failed', failure = ?, effects_error = NULL, ended_at = ? WHERE id = ?", `the run did not succeed: ${why}`, this.now(), run.id);
      return 'failed';
    }
    this.guarded(lease, "UPDATE scheduler_runs SET state = 'done', effects_error = NULL, ended_at = ? WHERE id = ?", this.now(), run.id);
    return 'done';
  }

  /** Whether the task is paused because MAX_UNRECORDED_RUNS of its runs have spent with their cost rows unwritten;
   *  when it is, the pause is reported and god is told (once). */
  private paused(def: ScheduledTask, report: TickReport, problem: (error: string) => void): boolean {
    const unrecorded = unrecordedRuns(this.store, def.id);
    if (unrecordedCount(this.store, def.id) < MAX_UNRECORDED_RUNS) return false;
    const runs = [...new Set([...unrecorded, ...lostRuns(this.store, def.id)].map((r) => r.id))];
    const lost = lostRuns(this.store, def.id).reduce((n, r) => n + r.lostAttempts, 0);
    report.paused.push({ taskId: def.id, runs, lost, reason: lost
      ? `task ${def.id}: paused, because ${lost} attempts of its runs (${runs.join(', ')}) ended with unknown spend, which can never be recorded: re-save the task's definition file to resume it`
      : `task ${def.id}: paused, because ${runs.length} of its runs (${runs.join(', ')}) have spent and their cost rows could not be written; no run of it starts until they are recorded, which is tried on every tick` });
    try { this.notifyPaused(def, lost || !unrecorded.length ? lostRuns(this.store, def.id) : unrecorded, lost); } catch (e) { problem(`task ${def.id}: god could not be told it is paused: ${(e as Error).message}`); }
    return true;
  }

  /**
   * For a normal quit: no runner starts and no CLI is launched from now on. A run whose CLI has been launched is left
   * running: its CLI writes its result to its output files, and the next start reads it there (recover). A run whose
   * runner has not launched its CLI is waited for, within `waitMs`, and recorded as stopped by quit when its launch is
   * refused or the bound runs out first. Resolves with the runs stopped.
   */
  async stopForQuit(o: { waitMs?: number } = {}): Promise<StoppedRun[]> {
    this.quitting = true;
    const unlaunched = (): Flight[] => [...this.flights.values()].filter((f) => !f.launched && !f.recorded);
    const end = Date.now() + (o.waitMs ?? 5000);
    while (unlaunched().length && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    // A runner that has not launched its CLI when the bound runs out never will (its launch is refused), so its run
    // is recorded now, and the next start neither adopts it nor starts it again.
    for (const f of unlaunched()) {
      clearInterval(f.beat);
      try { this.recordStopped(f, 'the app quit before the run\'s CLI was started'); } catch { /* the store may be closing */ }
    }
    // Launched runs are left to their CLIs: their heartbeat stops and their lease is given up, since this scheduler is
    // going; the next start judges them by their process and their output files. Anything this scheduler would still
    // write for them is refused, as it no longer holds their lease.
    for (const f of this.flights.values()) {
      clearInterval(f.beat);
      try { releaseLease(this.store, f.lease); } catch { /* the store is closing; the lease is judged by its holder */ }
    }
    return this.stopped.slice();
  }

  /**
   * At start: a run a quit recorded as stopped whose CLI may still be alive (its launch marker was written) is looked
   * for in the process table, once, and a process holding the marker as whole arguments (it names that run's launch
   * and no other) is killed with its group. The app's own process and process group are never signalled: the CLI was
   * started in a group of its own. Returns what was killed.
   */
  async sweepQuitSurvivors(): Promise<Array<{ runId: string; pid: number }>> {
    const runs = this.store.runs().filter((r) => r.state === 'failed' && r.failure?.startsWith(STOPPED_BY_QUIT) && r.runnerMarker);
    if (!runs.length) return [];
    let rows: GroupProcRow[];
    try { rows = await (this.o.processTable ?? probeProcessGroups)(); } catch { return []; }
    const ownGroup = rows.find((r) => r.pid === process.pid)?.pgid ?? null;
    const kill = this.o.kill ?? ((pid: number, sig: NodeJS.Signals) => { process.kill(pid, sig); });
    const killed: Array<{ runId: string; pid: number }> = [];
    for (const r of runs) {
      const marker = r.runnerMarker as string;
      for (const row of rows) {
        if (row.pid === process.pid || (ownGroup !== null && row.pgid === ownGroup) || !` ${row.commandLine} `.includes(` ${marker}`)) continue;
        try { kill(row.pgid !== undefined && row.pgid !== null && row.pgid > 1 ? -row.pgid : row.pid, 'SIGKILL'); killed.push({ runId: r.id, pid: row.pid }); } catch { /* gone */ }
      }
      // Looked for once: the marker is cleared whether or not a process held it.
      this.store.db.prepare('UPDATE scheduler_runs SET runner_marker = NULL WHERE id = ?').run(r.id);
    }
    return killed;
  }

  /** Tells god, once per pause, that the task is paused: from the seat's outbox, under an id derived from the run
   *  that paused it, so a later tick finds it there (or filed under .sent) and does not write it again. */
  private notifyPaused(def: ScheduledTask, unrecorded: StoredRun[], lost: number): void {
    const last = unrecorded[unrecorded.length - 1];
    const id = `${new Date(last.claimedAt).toISOString().replace(/[:.]/g, '-')}-scheduled-paused-${lost ? 'lost-' : ''}${last.id}`;
    if (mailWritten(join(this.o.hiveRoot, 'agents', def.agentId, 'outbox'), id)) return;
    if (lost) {
      // Spend that could not be known has no row to write later: only the operator can resume the task.
      const body = [
        `The scheduled task ${def.id} is paused: ${lost} runs ended with unknown spend; re-save the task's definition file to resume.`,
        ...unrecorded.map((r) => `- ${r.id} (slot ${r.slot}): ${r.lostReason ?? 'no reason stored'}`),
      ].join('\n');
      writeOutboxMessage(this.o.hiveRoot, def.agentId, { id, to: 'god', act: 'inform', subject: `Scheduled task ${def.id} paused: runs ended with unknown spend`, body, created_at: new Date(this.now()).toISOString() });
      return;
    }
    const body = [
      `The scheduled task ${def.id} is paused: ${unrecorded.length} of its runs have spent, and their cost rows could not be written to the cost ledger.`,
      ...unrecorded.map((r) => `- ${r.id} (slot ${r.slot}): ${r.effectsError ?? 'no reason stored'}`),
      '',
      'No run of the task starts until these rows are recorded. They are tried again on every tick, and the task goes on by itself once they are.',
    ].join('\n');
    writeOutboxMessage(this.o.hiveRoot, def.agentId, { id, to: 'god', act: 'inform', subject: `Scheduled task ${def.id} paused: its cost rows cannot be written`, body, created_at: new Date(this.now()).toISOString() });
  }

  /** Ends a run the CLI stopped because of a usage limit: when the limit's reset time is known, a run of its own for
   *  the same slot, with the same frozen definition, is queued to start then, in the same write that ends this one. */
  private requeue(run: StoredRun, lease: HeldLease, resetAt: number | null): StoredRun['state'] {
    const now = this.now();
    const fail = (why: string): StoredRun['state'] => {
      this.guarded(lease, "UPDATE scheduler_runs SET state = 'failed', failure = ?, effects_error = NULL, ended_at = ? WHERE id = ?",
        `the run was stopped by a usage limit, and ${why}, so it is not re-queued`, now, run.id);
      return 'failed';
    };
    if (resetAt === null) return fail('the reset time could not be read from the CLI\'s output');
    // A reset time that is not in the future cannot be right while the limit is still on: taken at its word, it would
    // start the run again on every tick. It is treated as unreadable.
    if (resetAt <= now) return fail(`the reset time it gave (${new Date(resetAt).toISOString()}) is not in the future`);
    if (run.slot.endsWith(REQUEUE_SUFFIX)) return fail('this slot was already re-queued once');
    const slot = `${run.slot}${REQUEUE_SUFFIX}`;
    const id = runIdFor(run.taskId, slot);
    this.store.write(() => {
      if (!ownsLease(this.store, lease)) throw new LeaseLost(`the lease on task ${lease.taskId} was taken over`);
      this.store.db.prepare(`INSERT OR IGNORE INTO scheduler_runs (id, task_id, slot, slot_at, state, snapshot, claimed_at, not_before)
        VALUES (?, ?, ?, ?, 'claimed', ?, ?, ?)`).run(id, run.taskId, slot, run.slotAt, JSON.stringify(run.snapshot), now, resetAt);
      this.store.db.prepare("UPDATE scheduler_runs SET state = 'failed', failure = ?, effects_error = NULL, ended_at = ? WHERE id = ?")
        .run(`the run was stopped by a usage limit; it is re-queued as run ${id}, to start when the limit resets at ${new Date(resetAt).toISOString()}`, now, run.id);
    });
    return 'failed';
  }

  private writeEffects(run: StoredRun, lease: HeldLease): void {
    this.recordCost(run, lease);
    this.sendDoneMail(this.store.run(run.id) as StoredRun, lease);
  }

  /** At most one ledger row for the run: see the header. Throws when the append fails, leaving the run to resume. */
  private recordCost(run: StoredRun, lease: HeldLease): void {
    if (run.costState === 'recorded' || run.costState === 'none') return;
    const ledger = join(this.o.hiveRoot, COST_LEDGER_FILE);
    if (run.costState === 'pending' && ledgerHasRun(ledger, run.id, run.costFrom ?? 0)) {
      this.guarded(lease, "UPDATE scheduler_runs SET cost_state = 'recorded' WHERE id = ?", run.id);
      return;
    }
    const outcome = run.outcome as RunnerOutcome;
    const { row, reason } = headlessCostRow(run.snapshot.agentId, outcome.run, this.now());
    if (!row) {
      this.guarded(lease, "UPDATE scheduler_runs SET cost_state = 'none', cost_reason = ? WHERE id = ?", reason, run.id);
      return;
    }
    this.guarded(lease, "UPDATE scheduler_runs SET cost_state = 'pending', cost_from = ? WHERE id = ?", sizeOf(ledger), run.id);
    try {
      appendCostLedgerRow(this.o.hiveRoot, { ...row, run_id: run.id }, 'scheduled run cost rows');
    } catch (e) {
      throw new Error(`run ${run.id}: ${(e as Error).message}`);
    }
    this.hooks.afterCostAppend?.();
    this.guarded(lease, "UPDATE scheduler_runs SET cost_state = 'recorded' WHERE id = ?", run.id);
  }

  /** At most one done mail for the run, and only when its output is in place: see the header. */
  private sendDoneMail(run: StoredRun, lease: HeldLease): void {
    if (run.mailState === 'sent' || run.mailState === 'none') return;
    const outcome = run.outcome as RunnerOutcome;
    if (!outcome.done) {
      this.guarded(lease, "UPDATE scheduler_runs SET mail_state = 'none' WHERE id = ?", run.id);
      return;
    }
    const agentId = run.snapshot.agentId;
    const id = doneMailIdFor(run);
    if (mailWritten(join(this.o.hiveRoot, 'agents', agentId, 'outbox'), id)) {
      this.guarded(lease, "UPDATE scheduler_runs SET mail_state = 'sent', mail_id = ? WHERE id = ?", id, run.id);
      return;
    }
    this.guarded(lease, "UPDATE scheduler_runs SET mail_state = 'pending', mail_id = ? WHERE id = ?", id, run.id);
    const cost = run.costState === 'recorded' ? { costRecorded: true, costReason: null } : { costRecorded: false, costReason: run.costReason };
    const msg = { ...headlessDoneMessage(agentId, outcome.run, run.snapshot.outputFile, cost, this.now()), id };
    writeOutboxMessage(this.o.hiveRoot, agentId, msg);
    this.hooks.afterMailWrite?.();
    this.guarded(lease, "UPDATE scheduler_runs SET mail_state = 'sent' WHERE id = ?", run.id);
  }
}

/** The task's runs that have spent (their runner finished) and whose cost row the ledger refused. */
function unrecordedRuns(store: SchedulerStore, taskId: string): StoredRun[] {
  return store.runs(taskId).filter((r) => r.state === 'ran' && r.costState === 'pending' && r.effectsError !== null);
}

/** Every run with attempts whose spend could not be known, for the task board. */
export function lostSpendOf(store: SchedulerStore): Array<{ taskId: string; runId: string; reason: string }> {
  return store.runs().filter((r) => r.lostAttempts > 0).map((r) => ({ taskId: r.taskId, runId: r.id, reason: r.lostReason ?? '' }));
}

/** The task's runs with attempts whose spend could not be known (lost_attempts). */
function lostRuns(store: SchedulerStore, taskId: string): StoredRun[] {
  return store.runs(taskId).filter((r) => r.lostAttempts > 0);
}

/** How many of the task's run attempts spent without a cost row: runs whose row the ledger refused, and attempts whose
 *  spend could not be known. */
function unrecordedCount(store: SchedulerStore, taskId: string): number {
  return unrecordedRuns(store, taskId).length + lostRuns(store, taskId).reduce((n, r) => n + r.lostAttempts, 0);
}

/** The task's newest run, when its slot lies after `now`. */
function newestAhead(store: SchedulerStore, taskId: string, now: number): { slot: string; slotAt: number } | null {
  const r = store.db.prepare('SELECT slot, slot_at FROM scheduler_runs WHERE task_id = ? ORDER BY slot_at DESC LIMIT 1').get(taskId) as Record<string, unknown> | undefined;
  return r && Number(r.slot_at) > now ? { slot: String(r.slot), slotAt: Number(r.slot_at) } : null;
}

export interface SchedulerStatus {
  /** Every lease, with its holder and whether it is held, hung (expired, holder alive) or stale. */
  leases: LeaseStatus[];
  /** Tasks whose newest run is for a slot after `now` (see TickReport.ahead). */
  ahead: Array<{ taskId: string; slot: string; slotAt: number }>;
  /** Runs claimed but not yet done or failed. */
  openRuns: Array<Pick<StoredRun, 'id' | 'taskId' | 'slot' | 'state' | 'attempt' | 'runner' | 'effectsError' | 'notBefore'>>;
  /** Tasks paused because their runs' cost rows could not be written (see TickReport.paused), with those runs. */
  paused: Array<{ taskId: string; runs: string[] }>;
  /** Runs with attempts whose spend could not be known (their CLI ended or was stopped without a result, or the result
   *  could not be read): no cost row is written for them, and they count toward the pause. */
  lostSpend: Array<{ taskId: string; runId: string; slot: string; attempts: number; reason: string }>;
  /** Tasks whose newest run a quit stopped (stopForQuit): its spend is unknown and its slot is not run again. */
  stoppedByQuit: Array<{ taskId: string; runId: string; slot: string; failure: string }>;
}

/** What the scheduler is doing, for a caller to read: a hung holder shows as a lease in state "hung". */
export function schedulerStatus(store: SchedulerStore, o: { now?: number; startTime?: (pid: number, timeoutMs: number) => string | null } = {}): SchedulerStatus {
  return {
    leases: leaseStatus(store, o.now ?? Date.now(), { startTime: o.startTime }),
    ahead: store.tasks().flatMap((t) => { const a = newestAhead(store, t.def.id, o.now ?? Date.now()); return a ? [{ taskId: t.def.id, ...a }] : []; }),
    openRuns: store.runs().filter((r) => r.state !== 'done' && r.state !== 'failed')
      .map((r) => ({ id: r.id, taskId: r.taskId, slot: r.slot, state: r.state, attempt: r.attempt, runner: r.runner, effectsError: r.effectsError, notBefore: r.notBefore })),
    paused: store.tasks().flatMap((t) => {
      const runs = [...new Set([...unrecordedRuns(store, t.def.id), ...lostRuns(store, t.def.id)].map((r) => r.id))];
      return unrecordedCount(store, t.def.id) >= MAX_UNRECORDED_RUNS ? [{ taskId: t.def.id, runs }] : [];
    }),
    lostSpend: store.runs().filter((r) => r.lostAttempts > 0).map((r) => ({ taskId: r.taskId, runId: r.id, slot: r.slot, attempts: r.lostAttempts, reason: r.lostReason ?? '' })),
    stoppedByQuit: store.tasks().flatMap((t) => {
      const last = store.runs(t.def.id).pop();
      return last && last.state === 'failed' && last.failure?.startsWith(STOPPED_BY_QUIT) ? [{ taskId: t.def.id, runId: last.id, slot: last.slot, failure: last.failure }] : [];
    }),
  };
}
