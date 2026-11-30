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
 * - `lostAt`: set when the record was found missing although the service had posted in this hive before. The
 *   threads it posted are not known any more, so from then on no ask older than `since` is posted, opted in or
 *   not, and none of them can be posted twice.
 *
 * Written to a temporary file and renamed into place, readable by the user only.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** The entry a thread was posted for: its card, its place in the card's list, its question and time. */
export interface PostedThread {
  cardId: string;
  index: number;
  q: string;
  askedAt?: string;
  channel: string;
  ts: string;
}

export interface DecisionsState {
  version: 1;
  since: string;
  threads: Record<string, PostedThread>;
  handled: string[];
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
  if (!isObject(v) || v.version !== 1 || typeof v.since !== 'string' || Number.isNaN(Date.parse(v.since))) return false;
  if (v.lostAt !== undefined && (typeof v.lostAt !== 'string' || Number.isNaN(Date.parse(v.lostAt)))) return false;
  if (!isObject(v.threads) || !Array.isArray(v.handled) || !v.handled.every((h) => typeof h === 'string')) return false;
  return Object.values(v.threads).every((t) => isObject(t) && typeof t.cardId === 'string' && Number.isInteger(t.index)
    && typeof t.q === 'string' && (t.askedAt === undefined || typeof t.askedAt === 'string') && typeof t.channel === 'string' && typeof t.ts === 'string');
}

/** The record at `path`, or null when there is none yet. A record that exists but is not one throws. */
export function readDecisionsState(path: string): DecisionsState | null {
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
export function freshDecisionsState(now: Date, postedBefore: boolean): DecisionsState {
  return { version: 1, since: now.toISOString(), threads: {}, handled: [], ...(postedBefore ? { lostAt: now.toISOString() } : {}) };
}

/**
 * The record at `path`. When there is none, a new one whose `since` is `now` is written there; if
 * `postedBefore` (the service is known to have run in this hive), it is marked lost and `lost` is true.
 */
export function openDecisionsState(path: string, now: Date, postedBefore = false): { state: DecisionsState; lost: boolean } {
  const found = readDecisionsState(path);
  if (found) return { state: found, lost: false };
  const fresh = freshDecisionsState(now, postedBefore);
  writeDecisionsState(path, fresh);
  return { state: fresh, lost: postedBefore };
}
