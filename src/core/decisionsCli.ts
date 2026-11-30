/**
 * `hive decisions preview`: what the decisions service's next pass would post, read without posting anything,
 * writing anything or reading any Slack thread, so it can be checked before the service is switched on.
 *
 * `hive decisions post <card>` / `unpost <card>`: opt a card's asks in to being posted whatever their age, or out
 * again. The opt-in is kept in the service's own record in the app's data folder, which a sandboxed seat cannot
 * write, never on the card. Neither command posts anything.
 *
 * With --check-token it also reads the service's bot token from the keychain and asks Slack which bot it
 * belongs to (auth.test, which posts nothing). The token is never printed.
 */
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { appDataDir } from './appDataDir';
import { readFileSync } from 'node:fs';
import { POSTS_PER_PASS, previewDecisions, slackWebApi, type DecisionsSlack } from './decisions';
import { decisionsStatePath, hiveIdentity, updateDecisionsState } from './decisionsState';
import { readKeychainToken } from './decisionsToken';

export const DECISIONS_CLI_USAGE = `usage: hive [--hive <dir>] decisions preview [--state <file>] [--check-token]
       hive [--hive <dir>] decisions post <card> [--state <file>]
       hive [--hive <dir>] decisions unpost <card> [--state <file>]
       hive [--hive <dir>] decisions reset-lost [--state <file>]

Prints what the decisions service's next pass would post to Slack, without
posting, writing or reading any thread: the cut-off, how many open asks are
older than it (never posted unless the card is opted in with post), and
the card ids of the asks it would post (at most ${POSTS_PER_PASS} a pass).

options:
  --hive <dir>     the hive folder (default: $HIVE_ROOT)
  --state <file>   the service's record (default: this hive's record,
                   decisions-state-<id>.json in the app's data folder). A
                   record that belongs to another hive is never used
  --check-token    also read the bot token from the keychain and print the bot
                   it belongs to (Slack auth.test; posts nothing)

post <card> opts the card in: its open asks are posted whatever their age (at
most ${POSTS_PER_PASS} a pass), by the service's next passes. unpost <card> opts it out.
Both refuse a card id that is not on exactly one card, and need the service's
record, which its first pass creates. Neither posts anything.

reset-lost clears the mark a lost record leaves (after which no ask asked
before the cut-off is posted, opted in or not) and starts a new cut-off now.
Asks posted before the record was lost are not known to it, so opting their
card in afterwards can post them again.

exit status: 0 done; 1 error, or --check-token found no usable token; 2 usage
`;

export interface DecisionsCliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface DecisionsCliDeps {
  now?: () => Date;
  readToken?: () => Promise<string | null>;
  makeSlack?: (token: string) => Pick<DecisionsSlack, 'whoami'>;
  /** The app's data folder, where each hive's record lives. Default: appDataDir. */
  dataDir?: () => string;
}

/** True when the command line is a `decisions` command (after an optional `--hive <dir>`). */
export function isDecisionsCommand(argv: string[]): boolean {
  const rest = argv[0] === '--hive' ? argv.slice(2) : argv;
  return rest[0] === 'decisions';
}

export async function runDecisionsCli(argv: string[], env: Record<string, string | undefined>, io: DecisionsCliIo, deps: DecisionsCliDeps = {}): Promise<number> {
  const usage = (why: string): number => { io.stderr(`${why ? `hive: ${why}\n\n` : ''}${DECISIONS_CLI_USAGE}`); return 2; };
  let hive = env.HIVE_ROOT;
  let state: string | undefined;
  let checkToken = false;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help') { io.stdout(DECISIONS_CLI_USAGE); return 0; }
    if (a === '--hive' || a === '--state') {
      const v = argv[++i];
      if (!v) return usage(`${a} needs a value`);
      if (a === '--hive') hive = v; else state = v;
    } else if (a === '--check-token') checkToken = true;
    else if (a.startsWith('--')) return usage(`unknown option ${a}`);
    else positional.push(a);
  }
  const command = positional[1];
  const isPost = command === 'post' || command === 'unpost';
  const shapeOk = command === 'preview' || command === 'reset-lost' ? positional.length === 2 : isPost && positional.length === 3;
  if (positional[0] !== 'decisions' || !shapeOk) return usage('');
  if (!hive) return usage('no hive folder: pass --hive <dir> or set HIVE_ROOT');
  if (command !== 'preview' && checkToken) return usage(`--check-token does not apply to ${command}`);
  const statePath = state ?? decisionsStatePath((deps.dataDir ?? (() => appDataDir(process.platform, env, homedir())))(), hive);
  const now = (deps.now ?? (() => new Date()))();
  if (isPost) return optIn(command === 'post', positional[2], join(hive, 'tasks.json'), statePath, io, now);
  if (command === 'reset-lost') return resetLost(hive, statePath, io, now);

  let status = 0;
  try {
    const p = previewDecisions(join(hive, 'tasks.json'), statePath, (deps.now ?? (() => new Date()))());
    io.stdout([
      p.firstRun
        ? `cut-off: none yet (the service has not run); it will be the time of its first pass, so asks asked before then are not posted`
        : p.lostRecord
          ? `cut-off: none, and the record is missing although this hive was posted to before; the next pass starts a new one and posts no ask asked before it, opted in or not`
          : `cut-off: ${p.since} (from ${statePath})`,
      `open asks: ${p.open}; already posted: ${p.alreadyPosted}; asked before the cut-off, never posted: ${p.older}; on a card id another card shares, never posted: ${p.duplicateId}`,
      `the next pass would post ${p.wouldPost.length} (at most ${POSTS_PER_PASS} a pass)${p.wouldPost.length ? `: ${p.wouldPost.join(', ')}` : ''}`,
      `left for later passes: ${p.carried}`,
    ].join('\n') + '\n');
  } catch (e) {
    io.stderr(`hive: ${(e as Error).message}\n`);
    return 1;
  }
  if (checkToken) {
    const token = await (deps.readToken ?? (() => readKeychainToken()))();
    if (!token) {
      io.stdout('token: none in the keychain\n');
      status = 1;
    } else {
      const me = await (deps.makeSlack ?? ((t: string) => slackWebApi(t)))(token).whoami();
      io.stdout(me.ok ? `token: bot ${me.botId} (auth.test ok)\n` : `token: auth.test failed: ${me.error}\n`);
      if (!me.ok) status = 1;
    }
  }
  return status;
}

/** Opts card `cardId` in (or out) in the record at `statePath`, and says what the next pass would post for it. */
function optIn(on: boolean, cardId: string, ledgerPath: string, statePath: string, io: DecisionsCliIo, now: Date): number {
  try {
    const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8')) as { tasks?: unknown };
    const cards = Array.isArray(ledger?.tasks) ? ledger.tasks : [];
    const n = cards.filter((c) => !!c && typeof c === 'object' && (c as { id?: unknown }).id === cardId).length;
    if (n !== 1) {
      io.stderr(`hive: ${n === 0 ? `no card has the id ${cardId}` : `${n} cards have the id ${cardId}, so it names no card for certain`}; nothing was changed\n`);
      return 1;
    }
    let missing = false;
    const written = updateDecisionsState(statePath, hiveIdentity(dirname(ledgerPath)), (found) => {
      if (!found) { missing = true; return null; }
      const rest = (found.optIn ?? []).filter((c) => c !== cardId);
      return { ...found, optIn: on ? [...rest, cardId] : rest };
    });
    if (missing || !written) {
      io.stderr(`hive: the decisions service has no record at ${statePath} yet; it creates one on its first pass. Nothing was changed\n`);
      return 1;
    }
    if (!on) { io.stdout(`${cardId} opted out\n`); return 0; }
    const p = previewDecisions(ledgerPath, statePath, now);
    const mine = p.wouldPost.filter((c) => c === cardId).length;
    io.stdout(`${cardId} opted in; the next pass would post ${mine} of its asks${written.lostAt ? ` (none asked before ${written.since}: the record was lost once, so older asks are never posted)` : ''}\n`);
    return 0;
  } catch (e) {
    io.stderr(`hive: ${(e as Error).message}\n`);
    return 1;
  }
}

/** Clears a lost record's mark in the hive's record and starts a new cut-off at `now`. */
function resetLost(hive: string, statePath: string, io: DecisionsCliIo, now: Date): number {
  try {
    let found = false;
    let wasLost = false;
    updateDecisionsState(statePath, hiveIdentity(hive), (rec) => {
      if (!rec) return null;
      found = true;
      if (!rec.lostAt) return null;
      wasLost = true;
      const { lostAt: _lost, ...rest } = rec;
      return { ...rest, since: now.toISOString() };
    });
    if (!found) { io.stderr(`hive: this hive has no decisions record at ${statePath}; nothing was changed\n`); return 1; }
    io.stdout(wasLost
      ? `the lost mark is cleared; the cut-off is now ${now.toISOString()}, and opted-in cards' older asks can be posted again\n`
      : 'the record is not marked lost; nothing was changed\n');
    return 0;
  } catch (e) {
    io.stderr(`hive: ${(e as Error).message}\n`);
    return 1;
  }
}
