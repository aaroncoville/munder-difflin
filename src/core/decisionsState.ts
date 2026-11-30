/**
 * The decisions service's own record, kept in the app's data folder (never in the hive, which agents can write).
 *
 * - `since`: when the service was first switched on. Only asks asked at or after it are posted, unless their
 *   card opts in, so switching it on over a ledger of old open asks does not post them all.
 * - `threads`: every thread the service posted, keyed `channel:ts`, with the entry it was posted for. This, not
 *   the `slack` field on the entry (which anything that can write the ledger can write), is what says a thread
 *   is a decision thread and whose. It survives a restart and a change of channel.
 * - `handled`: replies already answered without being taken (a refused number, an edit), so each is answered
 *   once, across restarts too.
 * - `optIn`: cards whose asks are posted whenever they were asked, not only from `since` on. Set only by
 *   `hive decisions post <card>`, which writes this file; a sandboxed seat cannot write the app's data folder, and
 *   a card field in the hive, which any seat can write, is not read.
 * - `lostAt`: set when the record was found missing although the service had posted in this hive before. The
 *   threads it posted are not known any more, so from then on no ask older than `since` is posted, opted in or
 *   not, and none of them can be posted twice.
 *
 * One record per hive: its file is named from the hive's real path (decisionsStatePath), and it stores the hive
 * folder's identity (`hive`: real path, device and inode). A record whose identity is not the hive in use (copied
 * from another hive, or left by a hive folder that was moved away and replaced) is never used: the service starts
 * as on a first run, with a new cut-off.
 *
 * Written to a temporary file and renamed into place, readable by the user only. The service and the hive CLI
 * both write it, each changing only its own fields of the record as it is on disk, under `<file>.lock`.
 */
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { acquireFileLock, defaultStartTime, releaseFileLock } from './fileLock';

/** The entry a thread was posted for: its card, its place in the card's list, its question and time. */
export interface PostedThread {
  cardId: string;
  index: number;
  q: string;
  askedAt?: string;
  channel: string;
  ts: string;
}

/** Which hive folder a record belongs to: its real path, and the folder's device and inode (as decimal strings). */
export interface HiveIdentity {
  path: string;
  dev: string;
  ino: string;
}

const realPath = (hiveRoot: string): string => { try { return realpathSync(hiveRoot); } catch { return resolve(hiveRoot); } };

/** The identity of the hive folder at `hiveRoot`, as it is now. */
export function hiveIdentity(hiveRoot: string): HiveIdentity {
  const path = realPath(hiveRoot);
  const st = statSync(path, { bigint: true });
  return { path, dev: String(st.dev), ino: String(st.ino) };
}

/** The record file for the hive at `hiveRoot`, in the app's data folder `dataDir`. Every reader and writer uses it. */
export function decisionsStatePath(dataDir: string, hiveRoot: string): string {
  return join(dataDir, `decisions-state-${createHash('sha256').update(realPath(hiveRoot)).digest('hex').slice(0, 16)}.json`);
}

const sameHive = (a: HiveIdentity, b: HiveIdentity): boolean => a.path === b.path && a.dev === b.dev && a.ino === b.ino;

export interface DecisionsState {
  version: 1;
  hive: HiveIdentity;
  since: string;
  threads: Record<string, PostedThread>;
  handled: string[];
  optIn?: string[];
  /** Threads (`channel:ts`) already told that their replies are no longer read. */
  noticed?: string[];
  lostAt?: string;
}

/** The most refused-reply ids kept; the oldest go first. */
export const HANDLED_MAX = 1000;

export class DecisionsStateUnreadable extends Error {
  constructor(path: string, why: string) {
    super(`the decisions record ${path} cannot be read (${why}); nothing is posted or read until it is fixed or removed`);
    this.name = 'DecisionsStateUnreadable';
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function valid(v: unknown): v is DecisionsState {
  if (!isObject(v) || v.version !== 1 || !isObject(v.hive) || typeof v.hive.path !== 'string' || typeof v.hive.dev !== 'string' || typeof v.hive.ino !== 'string') return false;
  if (typeof v.since !== 'string' || Number.isNaN(Date.parse(v.since))) return false;
  if (v.noticed !== undefined && (!Array.isArray(v.noticed) || !v.noticed.every((c) => typeof c === 'string'))) return false;
  if (v.optIn !== undefined && (!Array.isArray(v.optIn) || !v.optIn.every((c) => typeof c === 'string'))) return false;
  if (v.lostAt !== undefined && (typeof v.lostAt !== 'string' || Number.isNaN(Date.parse(v.lostAt)))) return false;
  if (!isObject(v.threads) || !Array.isArray(v.handled) || !v.handled.every((h) => typeof h === 'string')) return false;
  return Object.values(v.threads).every((t) => isObject(t) && typeof t.cardId === 'string' && Number.isInteger(t.index)
    && typeof t.q === 'string' && (t.askedAt === undefined || typeof t.askedAt === 'string') && typeof t.channel === 'string' && typeof t.ts === 'string');
}

/**
 * The record at `path` for hive `hive`, or null when there is none yet, or when the one there belongs to another
 * hive. A file that exists but is not a record throws.
 */
export function readDecisionsState(path: string, hive: HiveIdentity): DecisionsState | null {
  const found = readRecordFile(path);
  return found && sameHive(found.hive, hive) ? found : null;
}

function readRecordFile(path: string): DecisionsState | null {
  let text: string;
  try { text = readFileSync(path, 'utf8'); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new DecisionsStateUnreadable(path, (e as Error).message);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new DecisionsStateUnreadable(path, 'not JSON'); }
  if (!valid(parsed)) throw new DecisionsStateUnreadable(path, 'not a decisions record');
  return parsed;
}

export function writeDecisionsState(path: string, state: DecisionsState): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify({ ...state, handled: state.handled.slice(-HANDLED_MAX) }, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

/** A new record whose cut-off is `now`; marked lost when the service is known to have posted here before. */
export function freshDecisionsState(hive: HiveIdentity, now: Date, postedBefore: boolean): DecisionsState {
  return { version: 1, hive, since: now.toISOString(), threads: {}, handled: [], ...(postedBefore ? { lostAt: now.toISOString() } : {}) };
}

/**
 * The record at `path`. When there is none, a new one whose `since` is `now` is written there; if
 * `postedBefore` (the service is known to have run in this hive), it is marked lost and `lost` is true.
 */
export function openDecisionsState(path: string, hive: HiveIdentity, now: Date, postedBefore = false): { state: DecisionsState; lost: boolean } {
  let lost = false;
  const state = updateDecisionsState(path, hive, (found) => {
    if (found) return null;
    lost = postedBefore;
    return freshDecisionsState(hive, now, postedBefore);
  });
  return { state: state!, lost };
}

/** The lock on the record could not be taken: another writer kept it for the whole wait. */
export class DecisionsStateBusy extends Error {
  constructor(lock: string, waitedMs: number, holder: string) {
    super(`could not lock ${lock} within ${waitedMs} ms: held by ${holder}`);
    this.name = 'DecisionsStateBusy';
  }
}

/**
 * Applies `mutate` to the record as it is on disk now, under `<path>.lock`, and writes the result. `mutate` gets
 * the record, or null when there is none, and returns the record to write, or null to write nothing. Returns what
 * was written, or the record as found when nothing was.
 */
export function updateDecisionsState(path: string, hive: HiveIdentity, mutate: (found: DecisionsState | null) => DecisionsState | null, waitMs = 250): DecisionsState | null {
  mkdirSync(dirname(path), { recursive: true });
  const lock = `${path}.lock`;
  const own = acquireFileLock(lock, {
    waitMs, staleMs: 30_000, retryMs: 10, startTime: defaultStartTime, link: linkSync, hooks: {},
    name: 'the decisions record', disabled: 'decisions record writes',
    timeout: (l, waited, holder) => new DecisionsStateBusy(l, waited, holder),
  });
  try {
    const found = readDecisionsState(path, hive);
    const next = mutate(found);
    if (!next) return found;
    writeDecisionsState(path, next);
    return next;
  } finally {
    releaseFileLock(lock, own);
  }
}

/**
 * Carries the record of the hive at `oldHiveRoot` to the hive at `newHiveRoot`, for the app's own move of its
 * home folder, which copies the hive to a new path (a new identity). Everything in it is kept; only the identity
 * changes. The old file is then renamed to `<file>.moved`, not deleted. A record that merely sits beside a hive it
 * does not match is never used; this is the only path that rebinds one, and it runs only for a hive the app itself
 * has just copied. Returns whether there was a record to carry.
 */
export function carryDecisionsState(dataDir: string, oldHiveRoot: string, newHiveRoot: string): boolean {
  const oldPath = decisionsStatePath(dataDir, oldHiveRoot);
  if (!existsSync(oldPath)) return false;
  const found = updateDecisionsState(oldPath, hiveIdentity(oldHiveRoot), () => null);
  if (!found) return false;
  const hive = hiveIdentity(newHiveRoot);
  updateDecisionsState(decisionsStatePath(dataDir, newHiveRoot), hive, () => ({ ...found, hive }));
  renameSync(oldPath, `${oldPath}.moved`);
  return true;
}

/**
 * Why the record of the hive at `hiveRoot` cannot be carried by a move right now (it cannot be read, or another
 * writer holds its lock), or null when it can, or when there is none to carry. Checked before anything is copied.
 */
export function decisionsMoveBlocker(dataDir: string, hiveRoot: string): string | null {
  const path = decisionsStatePath(dataDir, hiveRoot);
  if (!existsSync(path)) return null;
  try {
    updateDecisionsState(path, hiveIdentity(hiveRoot), () => null);
    return null;
  } catch (e) {
    return `The Slack decisions record cannot be read or is in use (${(e as Error).message}); fix it or wait, then try again. Nothing was copied.`;
  }
}
