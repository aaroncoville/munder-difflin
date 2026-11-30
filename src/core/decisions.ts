/**
 * Decisions: open questions to the operator (a card's `humanQA` entries with no answer), posted to Slack and
 * answered from there.
 *
 * Each open ask is posted once to one Slack channel as its own message. The operator answers by replying in
 * that message's thread: with the printed number of an option when the ask has one numbered list, or in their
 * own words. Only new, unedited replies from one configured Slack user id count; every other reply in the
 * thread is ignored. The answer is written into the same `humanQA` entry the app's own question board writes
 * (`a`, `answeredAt`), so the card, the board and the Slack thread hold one answer.
 *
 * Every write goes through updateTaskLedgerFile, under the ledger's lock and folded over the cards on disk
 * by mergeTaskLedger, and is decided against the ledger as it is under that lock: an ask that was answered or
 * dismissed meanwhile (on the board, say) keeps that answer, and the Slack reply is told so. Nothing here
 * commits, and nothing here talks to Slack except through the client it is given.
 *
 * The thread an ask was posted in is recorded on its entry (`slack: { channel, ts }`) and in the service's own
 * record outside the hive (decisionsState.ts). Anything that can write the ledger can write the entry's field, so
 * a thread is read, and the app's own Slack listener leaves it alone, only when the record says this service
 * posted it for that entry; its replies are read only when its first message is this bot's post for that card.
 *
 * Switching the service on over a ledger of old open asks posts none of them: the record's creation time is a
 * cut-off, and an older ask is posted only when its card is opted in, in that record (`hive decisions post`;
 * a `postToSlack` field on the card, which any seat could write, is ignored). However many asks are due, one
 * pass posts at most POSTS_PER_PASS of them.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { updateTaskLedgerFile, type TaskLedgerFileOptions } from './taskLedgerFile';
import { freshDecisionsState, hiveIdentity, openDecisionsState, readDecisionsState, updateDecisionsState, type DecisionsState, type PostedThread } from './decisionsState';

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
  /** Present when the message was edited; its text is then the edited text, and the original is gone. */
  edited?: unknown;
}

/** The Slack Web API calls the service makes. Each resolves; a failure is `ok: false`. */
export interface DecisionsSlack {
  /** This token's bot id (auth.test). */
  whoami(): Promise<{ ok: true; botId: string } | { ok: false; error: string }>;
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
  /** The service's own record (decisionsState.ts), outside the hive. Created on the first pass, which makes that
   *  moment the cut-off: older asks are posted only when their card opts in. */
  statePath: string;
  /** The most asks posted in one pass; the rest wait for the next. Default POSTS_PER_PASS. */
  postsPerPass?: number;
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
  /** Open asks due to be posted that the per-pass cap left for a later pass. */
  carried: number;
  /** Open asks never posted: asked before the service was switched on, on a card that does not opt in. */
  older: number;
  answered: number;
  /** Open asks whose entry names a Slack thread this hive's record does not vouch for: their replies are not read. */
  unread: number;
  errors: string[];
}

/** No ledger, however many asks it holds, makes one pass post more than this. */
export const POSTS_PER_PASS = 5;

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

/** True when the record says `thread` was posted for the entry `who` names: same card, place, question and time. */
function postedFor(state: DecisionsState, thread: DecisionThread, who: { cardId: string; index: number; q: string; askedAt?: string }): boolean {
  const r = state.threads[`${thread.channel}:${thread.ts}`];
  return !!r && r.channel === thread.channel && r.ts === thread.ts && r.cardId === who.cardId && r.index === who.index && r.q === who.q && r.askedAt === who.askedAt;
}

/** What a pass does with the open asks, given the record. */
export interface PostPlan {
  /** Not posted yet, due, and within the cap: posted this pass, in this order. */
  post: OpenAsk[];
  /** Due, but over the cap: left for a later pass. */
  carried: OpenAsk[];
  /** Asked before `since` (or with no time) on a card that does not opt in: never posted. */
  older: OpenAsk[];
  /** Posted already (the record says so) but the entry does not name the thread yet: the thread is written, not reposted. */
  unrecorded: Array<{ ask: OpenAsk; thread: DecisionThread }>;
}

export function planPosts(asks: OpenAsk[], state: DecisionsState, cap: number = POSTS_PER_PASS): PostPlan {
  // A smaller cap is allowed; a larger one is not.
  cap = Math.min(POSTS_PER_PASS, Math.max(1, Math.floor(cap) || 1));
  const plan: PostPlan = { post: [], carried: [], older: [], unrecorded: [] };
  const since = Date.parse(state.since);
  for (const ask of asks) {
    if (ask.slack) continue;
    const posted = Object.values(state.threads).find((r) => postedFor(state, r, ask));
    if (posted) { plan.unrecorded.push({ ask, thread: { channel: posted.channel, ts: posted.ts } }); continue; }
    const asked = ask.askedAt === undefined ? NaN : Date.parse(ask.askedAt);
    // After a lost record, an opt-in no longer lets an older ask through: it may have been posted already.
    const optedIn = !!state.optIn?.includes(ask.cardId);
    if (!(optedIn && !state.lostAt) && !(asked >= since)) { plan.older.push(ask); continue; }
    (plan.post.length < cap ? plan.post : plan.carried).push(ask);
  }
  return plan;
}

/** True when an entry of the ledger at `ledgerPath` names `threadTs` in `channel`. That anything could have
 *  written; it is not proof the thread is a decision thread. An unreadable ledger names no thread. */
export function isDecisionThread(ledgerPath: string, channel: string, threadTs: string): boolean {
  try {
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as unknown;
    return isObject(ledger) && decisionThreadKeys(ledger.tasks).has(`${channel}:${threadTs}`);
  } catch {
    return false;
  }
}

/**
 * How an ask may be answered with a number.
 *
 * - `numbered`: the ask has exactly one numbered list ("5. …" or "5) …"), its items on consecutive lines (blank
 *   lines between them allowed), labelled with consecutive numbers. A reply is matched to the PRINTED label.
 * - `words`: numbered lines that are not one such list (two lists, a gap, a repeated label), or a bulleted list,
 *   whose lines may be context as much as options. A bare number is not read as an option.
 * - `none`: no list. A reply is the answer as written, a number included.
 */
export type AskMenu =
  | { kind: 'numbered'; options: Map<number, string>; first: number; last: number }
  | { kind: 'words'; why: 'not-one-list' | 'bullets' }
  | { kind: 'none' };

export function askMenu(q: string): AskMenu {
  const lines = q.split('\n');
  const items: Array<{ line: number; label: number; text: string }> = [];
  lines.forEach((l, line) => {
    const m = /^\s*(\d+)[.)]\s+(.+?)\s*$/.exec(l);
    if (m) items.push({ line, label: Number(m[1]), text: m[2] });
  });
  if (!items.length) return lines.some((l) => /^\s*[-*•]\s+\S/.test(l)) ? { kind: 'words', why: 'bullets' } : { kind: 'none' };
  for (let i = 1; i < items.length; i++) {
    if (items[i].label !== items[i - 1].label + 1) return { kind: 'words', why: 'not-one-list' };
    for (let l = items[i - 1].line + 1; l < items[i].line; l++) if (lines[l].trim()) return { kind: 'words', why: 'not-one-list' };
  }
  return { kind: 'numbered', options: new Map(items.map((it) => [it.label, it.text])), first: items[0].label, last: items[items.length - 1].label };
}

/** Slack's three reserved characters, escaped as its message format requires. */
function slackEscape(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** A message's text as the operator typed it: Slack sends its three reserved characters escaped. */
export function slackUnescape(text: string): string {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** The tag every posted ask carries, naming its card; a thread's first message must hold it. */
const cardTag = (cardId: string): string => `(\`${slackEscape(cardId)}\`)`;

/** The Slack message for an ask: the card, the question with Markdown bold turned into Slack's, and how to answer. */
export function decisionMessage(ask: OpenAsk, userId: string): string {
  const menu = askMenu(ask.q);
  const body = slackEscape(ask.q).replace(/\*\*(.+?)\*\*/g, '*$1*');
  const how = menu.kind === 'numbered'
    ? `Reply in this thread with the number of an option (${menu.first} to ${menu.last}), or with your own answer.`
    : menu.kind === 'words'
      ? 'Reply in this thread in words: numbers are not read as options for this question.'
      : 'Reply in this thread with your answer.';
  return [`*Decision needed* on ${slackEscape(ask.title)} ${cardTag(ask.cardId)}`, body,
    `${how} Only <@${userId}>'s new replies are taken; edits are not read.`].join('\n\n');
}

/**
 * What a reply (as the operator typed it) gives: an answer, or a reason it gives none. A bare number ("6", "6.",
 * "6)") picks the option printed with that label, recorded as "6. <option>"; on an ask with no single numbered
 * list it is refused, and on an ask with no list at all it is the answer as written. Anything else is the answer.
 */
export function answerFromReply(text: string, menu: AskMenu): { answer: string } | { refused: string } | null {
  const t = text.trim();
  if (!t) return null;
  const n = /^(\d+)\s*[.)]?$/.exec(t);
  if (n && menu.kind === 'numbered') {
    const option = menu.options.get(Number(n[1]));
    return option !== undefined
      ? { answer: `${n[1]}. ${option}` }
      : { refused: `There is no option ${n[1]}. Reply with a number from ${menu.first} to ${menu.last}, or with your own answer.` };
  }
  if (n && menu.kind === 'words') return { refused: 'Numbers are not read as options for this question. Reply in words.' };
  return { answer: t };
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
/**
 * The one card in `cards` with id `id`: its place and the card, or null when there is none, or 'duplicate' when
 * more than one card has that id. An entry is named by its card's id, so with two such cards no entry can be
 * named for certain, and nothing is read from or written to either.
 */
function soleCard(cards: unknown[], id: string): { cardIndex: number; card: Card } | null | 'duplicate' {
  let found: { cardIndex: number; card: Card } | null = null;
  for (let i = 0; i < cards.length; i++) {
    const c = cards[i];
    if (!isObject(c) || c.id !== id) continue;
    if (found) return 'duplicate';
    found = { cardIndex: i, card: c };
  }
  return found;
}

/** Card ids that more than one card in `tasks` carries. */
function duplicateCardIds(tasks: unknown[]): Set<string> {
  const seen = new Set<string>();
  const twice = new Set<string>();
  for (const c of tasks) {
    if (!isObject(c) || typeof c.id !== 'string') continue;
    if (seen.has(c.id)) twice.add(c.id); else seen.add(c.id);
  }
  return twice;
}

function locate(cards: unknown[], ask: OpenAsk): { cardIndex: number; card: Card; list: unknown[]; entry: Entry } | null | 'duplicate' {
  const sole = soleCard(cards, ask.cardId);
  if (sole === null || sole === 'duplicate') return sole;
  const { cardIndex, card } = sole;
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

export type RecordOutcome = 'recorded' | 'already-answered' | 'gone' | 'other-thread' | 'duplicate-card';

/**
 * Writes `answer`, taken from `thread`, into the ask's entry. Under the lock the entry must still be there and
 * still name that thread, and must not be answered or dismissed already. Whether the thread is the entry's is
 * the record's to say (the caller checks it); another entry naming the same thread changes nothing here.
 */
export function recordAnswer(ledgerPath: string, ask: OpenAsk, thread: DecisionThread, answer: string, now: Date, options: TaskLedgerFileOptions = {}): { outcome: RecordOutcome; existing?: string } {
  let result: { outcome: RecordOutcome; existing?: string } = { outcome: 'gone' };
  updateTaskLedgerFile(ledgerPath, (cards) => {
    const at = locate(cards, ask);
    if (at === 'duplicate') { result = { outcome: 'duplicate-card' }; return null; }
    if (!at) { result = { outcome: 'gone' }; return null; }
    if (nonEmpty(at.entry.a) || at.entry.dismissedAt) {
      result = { outcome: 'already-answered', ...(nonEmpty(at.entry.a) ? { existing: at.entry.a as string } : {}) };
      return null;
    }
    const named = threadOf(at.entry);
    if (!named || named.channel !== thread.channel || named.ts !== thread.ts) {
      result = { outcome: 'other-thread' };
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
    if (!at || at === 'duplicate' || threadOf(at.entry)) return null;
    wrote = true;
    return withEntry(cards, at, ask.index, { ...at.entry, slack: thread });
  }, options);
  return wrote;
}

/** Names one ask on a card the way the board knows it: its place in the card's list, its question and when it
 *  was asked. Two entries may carry the same question and time, so the place is what names it. */
export interface AskRef {
  index: number;
  q: string;
  askedAt?: string;
}

/**
 * Answers or dismisses one ask in `cards`, for a writer holding the ledger lock: the entry at `ref.index` on
 * card `cardId`, if it still has the same question and time, gets `fields` spread over it, and every other
 * entry, and every other field of that one (a recorded Slack thread, say), is left as it is. No other entry is
 * looked for. Returns the new cards, or null with why nothing was written: the ask is answered or dismissed
 * already, or that place no longer holds it, or more than one card has the id.
 */
export function settleAsk(cards: unknown[], cardId: string, ref: AskRef, fields: { a: string; answeredAt: string } | { dismissedAt: string }): { next: unknown[] | null; outcome: 'settled' | 'already-answered' | 'gone' } {
  // With two cards carrying the id, the board cannot say which one it showed: nothing is written.
  const sole = soleCard(cards, cardId);
  if (!sole || sole === 'duplicate' || !Array.isArray(sole.card.humanQA)) return { next: null, outcome: 'gone' };
  const { cardIndex, card } = sole;
  const humanQA = card.humanQA as unknown[];
  const entry = humanQA[ref.index];
  if (!isObject(entry) || entry.q !== ref.q || entry.askedAt !== ref.askedAt) return { next: null, outcome: 'gone' };
  if (nonEmpty(entry.a) || entry.dismissedAt) return { next: null, outcome: 'already-answered' };
  return { next: withEntry(cards, { cardIndex, card, list: humanQA }, ref.index, { ...entry, ...fields }), outcome: 'settled' };
}

const askKey = (a: OpenAsk): string => `${a.cardId}#${a.index}#${a.askedAt ?? ''}`;

function readTasks(ledgerPath: string): unknown[] {
  const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as unknown;
  return isObject(ledger) && Array.isArray(ledger.tasks) ? ledger.tasks : [];
}

/**
 * The file in the hive that says the decisions service has run there: `decisions-activated.json` beside the
 * ledger. It is written before the first post and outlives the service's own record, which lives in the app's
 * data folder and can be lost (another build, a new data folder, a deleted file). Without it, a record lost
 * between a post and the ledger write naming its thread would look like a first switch-on.
 */
export function activationMarkerPath(ledgerPath: string): string {
  return join(dirname(ledgerPath), 'decisions-activated.json');
}

/** True when this hive shows the service has posted here before: the marker exists, or an entry names a thread. */
function postedBefore(ledgerPath: string, tasks: unknown[]): boolean {
  return existsSync(activationMarkerPath(ledgerPath)) || decisionThreadKeys(tasks).size > 0;
}

/** What the first (or next) pass would do, read without posting, writing or calling Slack. */
export interface DecisionsPreview {
  /** The cut-off: the record's, or now when there is no record yet (the service has never run). */
  since: string;
  firstRun: boolean;
  /** No record, although the service has posted in this hive before: it will start with no ask older than now. */
  lostRecord: boolean;
  open: number;
  /** Open asks on a card whose id another card shares: never posted or read. */
  duplicateId: number;
  wouldPost: string[];
  carried: number;
  older: number;
  alreadyPosted: number;
}

export function previewDecisions(ledgerPath: string, statePath: string, now: Date, cap: number = POSTS_PER_PASS): DecisionsPreview {
  const hive = hiveIdentity(dirname(ledgerPath));
  const found = readDecisionsState(statePath, hive);
  const tasks = readTasks(ledgerPath);
  const lostRecord = !found && postedBefore(ledgerPath, tasks);
  const state: DecisionsState = found ?? freshDecisionsState(hive, now, lostRecord);
  const all = openAsks(tasks);
  const duplicates = duplicateCardIds(tasks);
  const asks = all.filter((a) => !duplicates.has(a.cardId));
  const plan = planPosts(asks, state, cap);
  return {
    since: state.since, firstRun: !found && !lostRecord, lostRecord, open: all.length, duplicateId: all.length - asks.length, wouldPost: plan.post.map((a) => a.cardId),
    carried: plan.carried.length, older: plan.older.length, alreadyPosted: asks.filter((a) => a.slack).length + plan.unrecorded.length,
  };
}

export class DecisionsService {
  /** Recorded threads already reported as not this service's, so each is reported once a run. */
  private readonly distrusted = new Set<string>();
  private botId: string | null = null;
  private state: DecisionsState | null = null;
  private reportedCardField = false;
  private reportedUnread = 0;

  constructor(private readonly opts: DecisionsOptions) {}

  private log(event: Record<string, unknown>): void {
    try { this.opts.log?.({ kind: 'decisions', ...event }); } catch { /* logging never stops a pass */ }
  }

  /** Applies `apply` to the record on disk, under its lock, so another writer's fields (opt-ins) are kept. */
  private change(apply: (state: DecisionsState) => void): void {
    this.state = updateDecisionsState(this.opts.statePath, hiveIdentity(dirname(this.opts.ledgerPath)), (found) => {
      // The record vanished mid-run: write this run's back, unless it belongs to another hive folder by now.
      const base = found ?? (this.state && JSON.stringify(this.state.hive) === JSON.stringify(hiveIdentity(dirname(this.opts.ledgerPath))) ? this.state : null);
      if (!base) return null;
      apply(base);
      return base;
    });
  }

  /**
   * One pass: take the first valid reply in each posted ask's thread, then post at most `postsPerPass` asks that
   * are due. Never throws.
   */
  async pass(): Promise<DecisionsPassReport> {
    const report: DecisionsPassReport = { open: 0, posted: 0, carried: 0, older: 0, answered: 0, unread: 0, errors: [] };
    const now = this.opts.now ?? (() => new Date());
    let asks: OpenAsk[];
    let duplicates: Set<string>;
    let tasks: unknown[];
    try {
      tasks = readTasks(this.opts.ledgerPath);
      asks = openAsks(tasks);
      duplicates = duplicateCardIds(tasks);
    } catch (e) {
      report.errors.push(`ledger unreadable: ${(e as Error).message}`);
      return report;
    }
    report.open = asks.length;
    try {
      // Read afresh each pass: `hive decisions post` changes the opt-ins while the service runs.
      {
        const opened = openDecisionsState(this.opts.statePath, hiveIdentity(dirname(this.opts.ledgerPath)), now(), postedBefore(this.opts.ledgerPath, tasks));
        this.state = opened.state;
        if (opened.lost) {
          report.errors.push(`the decisions record was missing although this hive was posted to before; asks asked before ${opened.state.since}, opted in or not, will not be posted`);
          this.log({ event: 'record-lost', since: opened.state.since });
        }
      }
    } catch (e) {
      report.errors.push((e as Error).message);
      this.log({ event: 'pass-errors', errors: report.errors });
      return report;
    }
    const state = this.state;
    const ignored = tasks.filter((c) => isObject(c) && 'postToSlack' in c).map((c) => String((c as Card).id));
    if (ignored.length && !this.reportedCardField) {
      this.reportedCardField = true;
      report.errors.push(`"postToSlack" on card ${ignored.join(', ')} is ignored; opt a card in with hive decisions post <card>`);
    }
    if (!this.botId) {
      const me = await this.opts.slack.whoami();
      if (!me.ok) { report.errors.push(`auth.test: ${me.error}`); return report; }
      this.botId = me.botId;
    }
    // An ask on a card whose id another card shares cannot be named for certain: it is neither posted nor read.
    for (const ask of asks) if (duplicates.has(ask.cardId)) this.distrust(ask, 'duplicate card id', report);
    asks = asks.filter((a) => !duplicates.has(a.cardId));
    const plan = planPosts(asks, state, this.opts.postsPerPass ?? POSTS_PER_PASS);
    report.carried = plan.carried.length;
    report.older = plan.older.length;
    const unread: Array<OpenAsk & { slack: DecisionThread }> = [];
    for (const ask of asks) {
      if (!ask.slack) continue;
      try {
        if (!postedFor(state, ask.slack, ask)) { unread.push(ask as OpenAsk & { slack: DecisionThread }); continue; }
        if (await this.takeReply(ask as OpenAsk & { slack: DecisionThread }, now(), report)) report.answered++;
      } catch (e) {
        report.errors.push(`${ask.cardId}: ${(e as Error).message}`);
      }
    }
    if (unread.length) await this.sayUnread(unread, report);
    for (const { ask, thread } of plan.unrecorded) {
      try { recordThread(this.opts.ledgerPath, ask, thread, this.opts.ledger); } catch (e) { report.errors.push(`${ask.cardId}: ${(e as Error).message}`); }
    }
    // The hive must say the service has run here before anything is posted; until it does, nothing is.
    if (plan.post.length && !existsSync(activationMarkerPath(this.opts.ledgerPath))) {
      try {
        writeFileSync(activationMarkerPath(this.opts.ledgerPath), `${JSON.stringify({ since: state.since })}\n`, { flag: 'wx' });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') {
          report.errors.push(`nothing posted: the activation marker could not be written: ${(e as Error).message}`);
          plan.post.length = 0;
        }
      }
    }
    for (const ask of plan.post) {
      try {
        const r = await this.opts.slack.post(this.opts.channel, decisionMessage(ask, this.opts.userId));
        if (!r.ok) { report.errors.push(`post ${ask.cardId}: ${r.error}`); continue; }
        const posted: PostedThread = { cardId: ask.cardId, index: ask.index, q: ask.q, ...(ask.askedAt !== undefined ? { askedAt: ask.askedAt } : {}), channel: this.opts.channel, ts: r.ts };
        this.change((st) => { st.threads[`${posted.channel}:${posted.ts}`] = posted; });
        report.posted++;
        this.log({ event: 'posted', card: ask.cardId, ts: r.ts });
        // Its replies are read from the next pass on.
        recordThread(this.opts.ledgerPath, ask, { channel: posted.channel, ts: posted.ts }, this.opts.ledger);
      } catch (e) {
        report.errors.push(`${ask.cardId}: ${(e as Error).message}`);
      }
    }
    if (report.errors.length) this.log({ event: 'pass-errors', errors: report.errors });
    return report;
  }

  /**
   * True for a thread whose replies are this service's to read: the record says it posted the thread for an entry,
   * and that entry, answered or not, still names it. That holds across restarts and channel changes. Any other
   * thread named in the ledger is not.
   */
  skipsThread(channel: string, threadTs: string): boolean {
    try {
      const state = this.state ?? readDecisionsState(this.opts.statePath, hiveIdentity(dirname(this.opts.ledgerPath)));
      const r = state?.threads[`${channel}:${threadTs}`];
      if (!state || !r) return false;
      const sole = soleCard(readTasks(this.opts.ledgerPath), r.cardId);
      const card = sole && sole !== 'duplicate' ? sole.card : undefined;
      const entry = card && Array.isArray(card.humanQA) ? card.humanQA[r.index] : undefined;
      if (!isObject(entry) || entry.q !== r.q || entry.askedAt !== r.askedAt) return false;
      const named = threadOf(entry);
      return !!named && named.channel === channel && named.ts === threadTs;
    } catch {
      return false;
    }
  }

  /**
   * Asks whose entry names a Slack thread this hive's record does not vouch for (the record was lost, or belongs
   * to another hive, or the field was written by hand) are never read from Slack. Nothing about that is silent: the
   * pass says how many there are whenever the number changes, and each such thread is told once, in the thread,
   * that its replies are no longer read; but only a thread whose first message is this bot's post for that card,
   * so a thread named by a hand-written field is never posted to.
   */
  private async sayUnread(unread: Array<OpenAsk & { slack: DecisionThread }>, report: DecisionsPassReport): Promise<void> {
    report.unread = unread.length;
    if (unread.length !== this.reportedUnread) {
      this.reportedUnread = unread.length;
      report.errors.push(`${unread.length} ask${unread.length === 1 ? '' : 's'} posted to Slack ${unread.length === 1 ? 'is' : 'are'} no longer read there; answer ${unread.length === 1 ? 'it' : 'them'} on the board (${unread.map((a) => a.cardId).join(', ')})`);
      this.log({ event: 'unread-threads', count: unread.length, cards: unread.map((a) => a.cardId) });
    }
    for (const ask of unread) {
      const key = `${ask.slack.channel}:${ask.slack.ts}`;
      if (this.state?.noticed?.includes(key)) continue;
      try {
        const r = await this.opts.slack.replies(ask.slack.channel, ask.slack.ts);
        if (!r.ok) continue;
        const root = r.messages.find((m) => m.ts === ask.slack.ts);
        const ours = !!root && root.bot_id === this.botId && (root.text ?? '').includes(cardTag(ask.cardId));
        this.change((st) => { st.noticed = [...(st.noticed ?? []), key]; });
        if (ours) await this.opts.slack.reply(ask.slack.channel, ask.slack.ts, 'Replies here are no longer read; answer on the board.');
      } catch (e) {
        report.errors.push(`${ask.cardId}: ${(e as Error).message}`);
      }
    }
  }

  private distrust(ask: OpenAsk, why: string, report: DecisionsPassReport): void {
    const key = `${askKey(ask)}@${ask.slack?.channel}:${ask.slack?.ts}`;
    if (this.distrusted.has(key)) return;
    this.distrusted.add(key);
    report.errors.push(`${ask.cardId}: recorded thread not used: ${why}`);
    this.log({ event: 'thread-not-trusted', card: ask.cardId, why });
  }

  private async note(channel: string, ts: string, reply: string, text: string): Promise<void> {
    this.change((st) => { st.handled.push(reply); });
    await this.opts.slack.reply(channel, ts, text);
  }

  private async takeReply(ask: OpenAsk & { slack: DecisionThread }, now: Date, report: DecisionsPassReport): Promise<boolean> {
    const { channel, ts } = ask.slack;
    const r = await this.opts.slack.replies(channel, ts);
    if (!r.ok) { report.errors.push(`replies ${ask.cardId}: ${r.error}`); return false; }
    const root = r.messages.find((m) => m.ts === ts);
    if (!root || root.bot_id !== this.botId || !(root.text ?? '').includes(cardTag(ask.cardId))) {
      this.distrust(ask, 'its first message was not posted by this bot for this card', report);
      return false;
    }
    const handled = new Set(this.state?.handled ?? []);
    const menu = askMenu(ask.q);
    const theirs = r.messages
      .filter((m) => m.ts !== ts && m.user === this.opts.userId && !m.bot_id && (!m.subtype || m.subtype === 'thread_broadcast') && !handled.has(m.ts))
      .sort((a, b) => Number(a.ts) - Number(b.ts));
    for (const m of theirs) {
      if (m.edited !== undefined) {
        await this.note(channel, ts, m.ts, 'Edited replies are not read. Send your answer as a new reply.');
        continue;
      }
      const taken = answerFromReply(slackUnescape(m.text ?? ''), menu);
      if (taken === null) continue;
      if ('refused' in taken) { await this.note(channel, ts, m.ts, slackEscape(taken.refused)); continue; }
      const { outcome, existing } = recordAnswer(this.opts.ledgerPath, ask, ask.slack, taken.answer, now, this.opts.ledger);
      this.log({ event: 'reply', card: ask.cardId, outcome });
      if (outcome === 'recorded') {
        try { this.opts.onAnswered?.(ask, taken.answer); } catch { /* the answer is written; telling others is best-effort */ }
        await this.opts.slack.reply(channel, ts, `Recorded: ${slackEscape(taken.answer)}`);
        return true;
      }
      if (outcome === 'already-answered') {
        await this.opts.slack.reply(channel, ts, existing
          ? `This was already answered, so your reply was not recorded. The answer is: ${slackEscape(existing)}`
          : 'This question was dismissed, so your reply was not recorded.');
      }
      if (outcome === 'other-thread') this.distrust(ask, 'the entry no longer names this thread', report);
      if (outcome === 'duplicate-card') this.distrust(ask, 'duplicate card id', report);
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
    async whoami() {
      const j = await call('POST', '/api/auth.test');
      return j.ok === true && typeof j.bot_id === 'string' && j.bot_id ? { ok: true, botId: j.bot_id } : { ok: false, error: j.ok === true ? 'not a bot token' : err(j) };
    },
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
