/**
 * Whether a headless run was stopped by the account's usage limit, and when that limit resets.
 *
 * The CLI reports the limit two ways, read in this order:
 *  - a `rate_limit_event` line whose `rate_limit_info.status` is "rejected", with `resetsAt` in epoch seconds (the
 *    last such event in the output counts);
 *  - a result text holding "usage limit reached|<epoch seconds>".
 * A result text that is "usage limit reached" with no time is still a limit stop, with no reset time. The text counts
 * only when it is the whole result, so an answer that quotes it is not a limit stop. A run that succeeded, or one the
 * budget cap stopped, is never a limit stop, whatever it printed on the way.
 */
import type { HeadlessRun } from '../headlessSeat';

export interface UsageLimitStop {
  /** When the limit resets (epoch ms), or null when the CLI did not say. */
  resetAt: number | null;
}

/** The whole result text of a limit stop, never a phrase inside a longer answer. */
const LIMIT_TEXT = /^\s*(?:Claude AI )?usage limit reached(?:\|(\d{9,11}))?\s*$/i;

const seconds = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v * 1000 : null);

/** The usage-limit stop of `run`, or null when it was not stopped by one. */
export function usageLimitStop(run: Pick<HeadlessRun, 'ok' | 'stdout' | 'result' | 'subtype'>): UsageLimitStop | null {
  if (run.ok || run.subtype === 'error_max_budget_usd') return null;
  let rejected: number | null | undefined;
  for (const line of run.stdout.split('\n')) {
    if (!line.includes('rate_limit_event')) continue;
    let ev: { type?: unknown; rate_limit_info?: { status?: unknown; resetsAt?: unknown } };
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev?.type !== 'rate_limit_event' || !ev.rate_limit_info) continue;
    rejected = ev.rate_limit_info.status === 'rejected' ? seconds(ev.rate_limit_info.resetsAt) : undefined;
  }
  if (rejected) return { resetAt: rejected };
  const text = LIMIT_TEXT.exec(run.result ?? '');
  if (text) return { resetAt: text[1] ? Number(text[1]) * 1000 : null };
  return rejected === null ? { resetAt: null } : null;
}
