/**
 * Decisions: open questions to the operator (a card's `humanQA` entries with no answer), posted to Slack and
 * answered from there.
 *
 * Each open ask is posted once to one Slack channel as its own message, with its options numbered. The
 * operator answers by replying in that message's thread, with an option's number or with their own words.
 * Only replies from one configured Slack user id count; every other reply in the thread is ignored. The
 * answer is written into the same `humanQA` entry the app's own question board writes (`a`, `answeredAt`),
 * so the card, the board and the Slack thread hold one answer.
 *
 * Every write goes through updateTaskLedgerFile, under the ledger's lock and folded over the cards on disk
 * by mergeTaskLedger, and is decided against the ledger as it is under that lock: an ask that was answered or
 * dismissed meanwhile (on the board, say) keeps that answer, and the Slack reply is told so. Nothing here
 * commits, and nothing here talks to Slack except through the client it is given.
 *
 * The thread an ask was posted in is recorded on its entry (`slack: { channel, ts }`). That is how a later
 * pass finds it again, and how the app's own Slack listener knows to leave replies in it alone.
 */
import { readFileSync } from 'node:fs';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { updateTaskLedgerFile, type TaskLedgerFileOptions } from './taskLedgerFile';

/** Where an ask was posted. */
export interface DecisionThread {
  channel: string;
  ts: string;
}

/** One unanswered, undismissed `humanQA` entry. `index` is its place in the card's list, which only grows. */
export interface OpenAsk {
  cardId: string;
  title: string;
  index: number;
  q: string;
  askedAt?: string;
  slack?: DecisionThread;
}

/** One message of a Slack thread, as conversations.replies returns it. */
export interface SlackThreadMessage {
  ts: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  text?: string;
}

/** The three Slack Web API calls the service makes. Each resolves; a failure is `ok: false`. */
export interface DecisionsSlack {
  post(channel: string, text: string): Promise<{ ok: true; ts: string } | { ok: false; error: string }>;
  reply(channel: string, threadTs: string, text: string): Promise<{ ok: boolean; error?: string }>;
  replies(channel: string, threadTs: string): Promise<{ ok: true; messages: SlackThreadMessage[] } | { ok: false; error: string }>;
}

export interface DecisionsOptions {
  /** The task ledger, `<hive>/tasks.json`. */
  ledgerPath: string;
  /** The channel asks are posted to. */
  channel: string;
  /** The only Slack user whose replies are taken as answers. */
  userId: string;
  slack: DecisionsSlack;
  /** Called once for each answer written, after the write. */
  onAnswered?: (ask: OpenAsk, answer: string) => void;
  now?: () => Date;
  ledger?: TaskLedgerFileOptions;
  log?: (event: Record<string, unknown>) => void;
}

/** What one pass did. */
export interface DecisionsPassReport {
  open: number;
  posted: number;
  answered: number;
  errors: string[];
}

type Card = Record<string, unknown>;
type Entry = Record<string, unknown>;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v: unknown): boolean => typeof v === 'string' && v.trim() !== '';

function threadOf(entry: Entry): DecisionThread | undefined {
  const s = entry.slack;
  return isObject(s) && typeof s.channel === 'string' && typeof s.ts === 'string' && s.channel && s.ts
    ? { channel: s.channel, ts: s.ts }
    : undefined;
}

/** Every open ask on the board, card by card, oldest entry first. */
export function openAsks(tasks: unknown): OpenAsk[] {
  const out: OpenAsk[] = [];
  if (!Array.isArray(tasks)) return out;
  for (const card of tasks) {
    if (!isObject(card) || typeof card.id !== 'string' || !card.id || !Array.isArray(card.humanQA)) continue;
    card.humanQA.forEach((entry, index) => {
      if (!isObject(entry) || !nonEmpty(entry.q) || nonEmpty(entry.a) || entry.dismissedAt) return;
      out.push({
        cardId: card.id as string,
        title: typeof card.title === 'string' ? card.title : String(card.id),
        index,
        q: entry.q as string,
        ...(typeof entry.askedAt === 'string' ? { askedAt: entry.askedAt } : {}),
        ...(threadOf(entry) ? { slack: threadOf(entry) } : {}),
      });
    });
  }
  return out;
}

/** `channel:ts` of every thread an ask was ever posted in, answered or not. */
export function decisionThreadKeys(tasks: unknown): Set<string> {
  const keys = new Set<string>();
  if (!Array.isArray(tasks)) return keys;
  for (const card of tasks) {
    if (!isObject(card) || !Array.isArray(card.humanQA)) continue;
    for (const entry of card.humanQA) {
      const t = isObject(entry) ? threadOf(entry) : undefined;
      if (t) keys.add(`${t.channel}:${t.ts}`);
    }
  }
  return keys;
}

/** True when `threadTs` in `channel` is a thread an ask was posted in, by the ledger at `ledgerPath`. An unreadable ledger is no thread. */
export function isDecisionThread(ledgerPath: string, channel: string, threadTs: string): boolean {
  try {
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as unknown;
    return isObject(ledger) && decisionThreadKeys(ledger.tasks).has(`${channel}:${threadTs}`);
  } catch {
    return false;
  }
}

/** The options an ask offers: its numbered lines ("1. …" or "1) …"), or else its bulleted lines. */
export function askOptions(q: string): string[] {
  const lines = q.split('\n');
  const numbered = lines.map((l) => /^\s*\d+[.)]\s+(.+?)\s*$/.exec(l)?.[1]).filter((s): s is string => !!s);
  if (numbered.length) return numbered;
  return lines.map((l) => /^\s*[-*•]\s+(.+?)\s*$/.exec(l)?.[1]).filter((s): s is string => !!s);
}

/** Slack's three reserved characters, escaped as its message format requires. */
function slackEscape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** The Slack message for an ask: the card, the question with Markdown bold turned into Slack's, its options numbered, and how to answer. */
export function decisionMessage(ask: OpenAsk, userId: string): string {
  const options = askOptions(ask.q);
  const hasNumbers = options.length > 0 && /^\s*\d+[.)]\s/m.test(ask.q);
  const body = slackEscape(ask.q).replace(/\*\*(.+?)\*\*/g, '*$1*');
  const parts = [`*Decision needed* on ${slackEscape(ask.title)} (\`${slackEscape(ask.cardId)}\`)`, body];
  if (options.length && !hasNumbers) parts.push(options.map((o, i) => `${i + 1}. ${slackEscape(o)}`).join('\n'));
  parts.push(options.length
    ? `Reply in this thread with a number from 1 to ${options.length}, or with your own answer. Only <@${userId}>'s reply is taken.`
    : `Reply in this thread with your answer. Only <@${userId}>'s reply is taken.`);
  return parts.join('\n\n');
}

/**
 * The answer a reply gives, or null when it gives none. A bare number ("2", "2.", "2)") picks that option and
 * is recorded as "2. <option>"; a number with no such option gives none. Anything else is the answer as written.
 */
export function answerFromReply(text: string, options: string[]): string | null {
  const t = text.trim();
  if (!t) return null;
  const n = /^(\d+)\s*[.)]?$/.exec(t);
  if (n && options.length) {
    const i = Number(n[1]);
    return i >= 1 && i <= options.length ? `${i}. ${options[i - 1]}` : null;
  }
  return t;
}

/** The terminal banner: one line saying how many decisions wait, then one per ask. Empty when none does. */
export function decisionsBanner(asks: OpenAsk[]): string {
  if (!asks.length) return '';
  const lines = [`${asks.length} decision${asks.length === 1 ? '' : 's'} waiting for you:`];
  for (const a of asks) {
    const first = a.q.split('\n').map((l) => l.replace(/\*\*/g, '').trim()).find(Boolean) ?? '';
    lines.push(`  [${a.cardId}] ${a.title}: ${first}${a.slack ? ' (in Slack)' : ''}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Finds the entry `ask` names in `cards`: same card, same place in its list, same question and time. */
function locate(cards: unknown[], ask: OpenAsk): { cardIndex: number; card: Card; list: unknown[]; entry: Entry } | null {
  const cardIndex = cards.findIndex((c) => isObject(c) && c.id === ask.cardId);
  if (cardIndex < 0) return null;
  const card = cards[cardIndex] as Card;
  if (!Array.isArray(card.humanQA)) return null;
  const entry = card.humanQA[ask.index];
  if (!isObject(entry) || entry.q !== ask.q || entry.askedAt !== ask.askedAt) return null;
  return { cardIndex, card, list: card.humanQA, entry };
}

function withEntry(cards: unknown[], at: { cardIndex: number; card: Card; list: unknown[] }, index: number, entry: Entry): unknown[] {
  const list = at.list.slice();
  list[index] = entry;
  const next = cards.slice();
  next[at.cardIndex] = { ...at.card, humanQA: list };
  return next;
}

export type RecordOutcome = 'recorded' | 'already-answered' | 'gone';

/** Writes `answer` into the ask's entry, unless under the lock it is answered or dismissed already, or no longer there. */
export function recordAnswer(ledgerPath: string, ask: OpenAsk, answer: string, now: Date, options: TaskLedgerFileOptions = {}): { outcome: RecordOutcome; existing?: string } {
  let result: { outcome: RecordOutcome; existing?: string } = { outcome: 'gone' };
  updateTaskLedgerFile(ledgerPath, (cards) => {
    const at = locate(cards, ask);
    if (!at) { result = { outcome: 'gone' }; return null; }
    if (nonEmpty(at.entry.a) || at.entry.dismissedAt) {
      result = { outcome: 'already-answered', ...(nonEmpty(at.entry.a) ? { existing: at.entry.a as string } : {}) };
      return null;
    }
    result = { outcome: 'recorded' };
    return withEntry(cards, at, ask.index, { ...at.entry, a: answer, answeredAt: now.toISOString(), answeredVia: 'slack' });
  }, options);
  return result;
}

/** Records where the ask was posted, unless under the lock its entry already names a thread or is no longer there. */
export function recordThread(ledgerPath: string, ask: OpenAsk, thread: DecisionThread, options: TaskLedgerFileOptions = {}): boolean {
  let wrote = false;
  updateTaskLedgerFile(ledgerPath, (cards) => {
    const at = locate(cards, ask);
    if (!at || threadOf(at.entry)) return null;
    wrote = true;
    return withEntry(cards, at, ask.index, { ...at.entry, slack: thread });
  }, options);
  return wrote;
}

/** Names one ask on a card the way the board knows it: its question and when it was asked. */
export interface AskRef {
  q: string;
  askedAt?: string;
}

/**
 * Answers or dismisses one ask in `cards`, for a writer holding the ledger lock: the first open entry on card
 * `cardId` with the same question and time gets `fields` spread over it, and every other entry, and every other
 * field of that one (a recorded Slack thread, say), is left as it is. Returns the new cards, or null with why
 * nothing was written: the ask is answered or dismissed already, or there is no such ask.
 */
export function settleAsk(cards: unknown[], cardId: string, ref: AskRef, fields: { a: string; answeredAt: string } | { dismissedAt: string }): { next: unknown[] | null; outcome: 'settled' | 'already-answered' | 'gone' } {
  const cardIndex = cards.findIndex((c) => isObject(c) && c.id === cardId);
  const card = cardIndex >= 0 ? (cards[cardIndex] as Card) : null;
  if (!card || !Array.isArray(card.humanQA)) return { next: null, outcome: 'gone' };
  const same = (e: unknown): e is Entry => isObject(e) && e.q === ref.q && e.askedAt === ref.askedAt;
  const index = card.humanQA.findIndex((e) => same(e) && !nonEmpty(e.a) && !e.dismissedAt);
  if (index < 0) return { next: null, outcome: card.humanQA.some(same) ? 'already-answered' : 'gone' };
  return { next: withEntry(cards, { cardIndex, card, list: card.humanQA }, index, { ...(card.humanQA[index] as Entry), ...fields }), outcome: 'settled' };
}

const askKey = (a: OpenAsk): string => `${a.cardId}#${a.index}#${a.askedAt ?? ''}`;

export class DecisionsService {
  /** Asks posted whose thread is not yet written to the ledger, so a failed write is retried, not reposted. */
  private readonly posted = new Map<string, DecisionThread>();
  /** Replies already handled without an answer (a number with no option), so each is answered once. */
  private readonly refused = new Set<string>();

  constructor(private readonly opts: DecisionsOptions) {}

  private log(event: Record<string, unknown>): void {
    try { this.opts.log?.({ kind: 'decisions', ...event }); } catch { /* logging never stops a pass */ }
  }

  /** One pass: post every ask not yet posted, then take the first valid reply in each posted ask's thread. Never throws. */
  async pass(): Promise<DecisionsPassReport> {
    const report: DecisionsPassReport = { open: 0, posted: 0, answered: 0, errors: [] };
    const now = this.opts.now ?? (() => new Date());
    let asks: OpenAsk[];
    try {
      const ledger = JSON.parse(readFileSync(this.opts.ledgerPath, 'utf8')) as unknown;
      asks = openAsks(isObject(ledger) ? ledger.tasks : []);
    } catch (e) {
      report.errors.push(`ledger unreadable: ${(e as Error).message}`);
      return report;
    }
    report.open = asks.length;
    for (const ask of asks) {
      try {
        let thread = ask.slack ?? this.posted.get(askKey(ask));
        if (!thread) {
          const r = await this.opts.slack.post(this.opts.channel, decisionMessage(ask, this.opts.userId));
          if (!r.ok) { report.errors.push(`post ${ask.cardId}: ${r.error}`); continue; }
          thread = { channel: this.opts.channel, ts: r.ts };
          this.posted.set(askKey(ask), thread);
          report.posted++;
          this.log({ event: 'posted', card: ask.cardId, ts: r.ts });
        }
        if (!ask.slack) {
          recordThread(this.opts.ledgerPath, ask, thread, this.opts.ledger);
          this.posted.delete(askKey(ask));
        }
        if (await this.takeReply({ ...ask, slack: thread }, now(), report)) report.answered++;
      } catch (e) {
        report.errors.push(`${ask.cardId}: ${(e as Error).message}`);
      }
    }
    if (report.errors.length) this.log({ event: 'pass-errors', errors: report.errors });
    return report;
  }

  private async takeReply(ask: OpenAsk & { slack: DecisionThread }, now: Date, report: DecisionsPassReport): Promise<boolean> {
    const { channel, ts } = ask.slack;
    const r = await this.opts.slack.replies(channel, ts);
    if (!r.ok) { report.errors.push(`replies ${ask.cardId}: ${r.error}`); return false; }
    const options = askOptions(ask.q);
    const theirs = r.messages
      .filter((m) => m.ts !== ts && m.user === this.opts.userId && !m.bot_id && !m.subtype && !this.refused.has(m.ts))
      .sort((a, b) => Number(a.ts) - Number(b.ts));
    for (const m of theirs) {
      const answer = answerFromReply(m.text ?? '', options);
      if (answer === null) {
        this.refused.add(m.ts);
        await this.opts.slack.reply(channel, ts, `There is no option ${slackEscape((m.text ?? '').trim())}. Reply with a number from 1 to ${options.length}, or with your own answer.`);
        continue;
      }
      const { outcome, existing } = recordAnswer(this.opts.ledgerPath, ask, answer, now, this.opts.ledger);
      this.log({ event: 'reply', card: ask.cardId, outcome });
      if (outcome === 'recorded') {
        await this.opts.slack.reply(channel, ts, `Recorded: ${slackEscape(answer)}`);
        try { this.opts.onAnswered?.(ask, answer); } catch { /* the answer is written; telling others is best-effort */ }
        return true;
      }
      if (outcome === 'already-answered') {
        await this.opts.slack.reply(channel, ts, existing
          ? `This was already answered, so your reply was not recorded. The answer is: ${slackEscape(existing)}`
          : 'This question was dismissed, so your reply was not recorded.');
      }
      return false;
    }
    return false;
  }
}

/** Slack Web API calls with a bot token, over node:https, each cut off after `timeoutMs`. */
export function slackWebApi(token: string, timeoutMs = 10_000, request: (o: RequestOptions, cb: (res: IncomingMessage) => void) => ClientRequest = httpsRequest): DecisionsSlack {
  const call = (method: 'GET' | 'POST', path: string, body?: string): Promise<Record<string, unknown>> => new Promise((resolve) => {
    let done = false;
    const finish = (v: Record<string, unknown>): void => { if (!done) { done = true; resolve(v); } };
    const req = request({
      method, hostname: 'slack.com', path,
      headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) } : {}) },
      timeout: timeoutMs,
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { raw += c; });
      res.on('end', () => {
        try { const j = JSON.parse(raw) as unknown; finish(isObject(j) ? j : { ok: false, error: 'bad response' }); }
        catch { finish({ ok: false, error: `HTTP ${res.statusCode ?? '?'}` }); }
      });
    });
    req.on('timeout', () => { req.destroy(); finish({ ok: false, error: 'timeout' }); });
    req.on('error', (e) => finish({ ok: false, error: e.message }));
    if (body) req.write(body);
    req.end();
  });
  const err = (j: Record<string, unknown>): string => (typeof j.error === 'string' ? j.error : 'unknown error');
  return {
    async post(channel, text) {
      const j = await call('POST', '/api/chat.postMessage', JSON.stringify({ channel, text, unfurl_links: false, unfurl_media: false }));
      return j.ok === true && typeof j.ts === 'string' ? { ok: true, ts: j.ts } : { ok: false, error: err(j) };
    },
    async reply(channel, threadTs, text) {
      const j = await call('POST', '/api/chat.postMessage', JSON.stringify({ channel, thread_ts: threadTs, text, unfurl_links: false, unfurl_media: false }));
      return j.ok === true ? { ok: true } : { ok: false, error: err(j) };
    },
    async replies(channel, threadTs) {
      const q = new URLSearchParams({ channel, ts: threadTs, limit: '200' });
      const j = await call('GET', `/api/conversations.replies?${q.toString()}`);
      return j.ok === true && Array.isArray(j.messages)
        ? { ok: true, messages: (j.messages as unknown[]).filter(isObject).filter((m) => typeof m.ts === 'string') as unknown as SlackThreadMessage[] }
        : { ok: false, error: err(j) };
    },
  };
}
