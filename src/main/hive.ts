/**
 * The Hive — the on-disk multi-agent coordination layer.
 *
 * Lives under `<harnessHome>/hive/` as a single git repo that ONLY this main
 * process commits to (agents never call git — they just write files). See
 * HIVE.md for the full design. Responsibilities:
 *   - per-agent workspace (identity.md, memory.md, inbox/, outbox/, cursor.json)
 *   - hive identity (registry.json: id/role/cwd/session — what agents read),
 *     separate from the UI floor roster (`<harnessHome>/roster.json`)
 *   - shared blackboard (board.md), task ledger, and an append-only event log (log.jsonl)
 *   - a router that drains each agent's outbox into recipients' inboxes
 *
 * Human-in-the-loop is native to each agent's Claude Code session: permission
 * prompts surface in the agent's own terminal (and can be approved remotely via
 * `/remote-control`). The hive keeps no separate approval queue — a message aimed
 * at "human" is routed to the god/orchestrator, the human's proxy on the floor.
 *   - single-committer git with retry/backoff + stale-lock recovery
 *
 * Everything here runs in the Electron main process.
 */
import { agentEnabledPlugins, agentPluginList, claudeUserDir, knownPluginIds } from './agentPlugins';
import type { HeadlessRunnerSeat } from '../core/scheduler/headlessRunner';
import {
  existsSync, mkdirSync, readFileSync, writeFileSync, renameSync,
  readdirSync, statSync, lstatSync, realpathSync, rmSync, appendFileSync,
  symlinkSync, unlinkSync, copyFileSync, cpSync, chmodSync, openSync, closeSync,
  fchmodSync, writeSync
} from 'node:fs';
import { join, dirname, basename, isAbsolute, relative, resolve as resolvePath } from 'node:path';
import { homedir } from 'node:os';
import { CLAUDE_USER_SOURCES, claudeLaunch, claudeRoots, codexLaunchSandbox, codexRoots, launchExecutable, launchPlaces } from '../core/launchLine';
import { HookRuntimeUnavailable, hookCommandFor, holds, overlaps, rootOverlap, stageHookRuntime, unsafePathReason, verifyHookRuntime, type StagedHookRuntime, type WriteRoot } from '../core/hookRuntime';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import type { AgentUsageSample } from '../core/usage';
import { archiveOutboxFile, moveWithoutReplacing, quarantineOutboxFile, reportOutboxFailure, type OutboxStage } from '../core/outboxFailure';
import { stampSentCopy } from './sentStamp';
import { RecentSends } from '../core/outboxResend';
import { setAsideUnlessFolder } from '../core/sentFolder';
import { COMMAND_GROUPS } from '../shared/claudeCommands';
import { codexShortHomeRoot } from '../shared/codexRemote';
import { PrivateDirRefused, privateDirsReach, registerPrivateDir } from '../core/privateDirs';
import { repoInstructions } from '../core/repoInstructions';
import { checkSeatSettingsTarget, seatSettingsFile, writeSeatSettings } from '../core/seatSettings';
import { claudeSettingsExcess, MANAGED_CLAUDE_SETTINGS, readSmallSettingsFile, settingsRootPath } from '../core/claudeSettingsAdmission';
import { claudeFileHooks, claudeHookEntries, hookInventoryRow, type SourceHooks } from '../core/hookInventory';
import { ownerHooks } from '../core/codexHookTrust';
import { CodexHomeRefused, codexHomesReach, codexSeatHome, existingCodexHomes, migrateSeatHome } from '../core/codexSeatHome';
import {
  argsWithSandboxStance,
  hasSandboxStance,
  isClaudeProvider,
  isHiveAwareProvider,
  canReceiveInbox,
  providerPreset,
  bridgeOf,
  type AgentProvider
} from '../shared/agentProvider';
import { MCP_CATALOG } from '../shared/mcpCatalog';
import { selectBroadcastTargets } from '../shared/broadcast';
import { preferredAgentRole } from '../shared/agentRole';
import { updateTaskLedgerFile } from '../core/taskLedgerFile';
import { settleAsk, type AskRef } from '../core/decisions';
import { appendCostLedgerRows } from '../core/costLedgerFile';
import { defaultStartTime } from '../core/fileLock';
import { CostLedgerQueue } from '../core/costLedgerQueue';
import { expandTilde } from './fs';
import { refreshMineIgnoresOnce } from './hiveMineIgnore';
import { carryHiveGitDir, excludeLine, hiveGitDirFor, hiveRepoPresent, SET_ASIDE_PREFIX, settleHiveGitDir, writeGitfile, writeMarker } from '../core/hiveGitDir';
import { AGENT_ALLOWLIST_IGNORE_LINES, CommitQueue, HIVE_MAINTENANCE_EVERY_MS, HIVE_MAINTENANCE_IDLE_MS, HIVE_MAINTENANCE_TASKS, HIVE_MAINTENANCE_TIMEOUT_MS, HIVE_STALE_LOCK_MS, HIVE_STALE_MAINTENANCE_LOCK_MS, maintenanceArgs, runGit, stopRunningGits, untrackIgnored, type GitResult } from '../core/hiveCommit';
import { agentFolderId, hasExactFolder, isAppSender, isFolderName, isKnownTarget, isRosterId, newRosterIdRefusal, RefusedRosterId, RegistryUnreadable, rosterIdFor, shortTarget } from '../core/messageTarget';
import { mailSender, PendingMail } from '../core/mailLine';
import { nodeLauncherScript } from './nodeLauncher';
import { codexTrustEntry } from '../shared/codexTrust';
import { withCodexWritableRoots, withOnlyCodexWritableRoots } from '../core/codexWritableRoots';
import { canonical, cwdHoldsHive, cwdOutsideOwnFolder, FAIL_CLOSED_DIR, FAIL_CLOSED_FILE, ownFolderProblem, PROTECTED_WRITE_TOOLS, SCOPED_SANDBOX_PINS, SCOPED_UNSANDBOXED_COMMANDS, ScopedRootsRefused, seatWriteRoots } from '../core/writeRoots';
import { godNameFromRegistry } from '../shared/godIdentity';
import { appendSession } from './codexActivity';
import { isSafeMessageId, publishMessage, sweepInboxLeftovers } from '../core/messageId';
import { envelopeErrors, isPipelineName, PIPELINE, pipelineIntake, refusalBody, type Intake } from './pipeline/route';
import { PRODUCT_NAME } from '../shared/productName';

/** The subset of HarnessConfig the hive consumes for the default-MCP merge.
 *  Kept as a local shape so hive.ts never imports the foundation-owned config
 *  module just for a type. */
type McpDefaultsMap = { [id: string]: { enabled: boolean } } | undefined;

// ─── Types ──────────────────────────────────────────────────────────────────

export type MessageAct = 'request' | 'inform' | 'propose' | 'query' | 'agree' | 'refuse' | 'done';

/** What `settleInbox` did to a released worker's mailbox. */
export interface SettledInbox {
  /** Unread messages filed under inbox/.done. */
  moved: number;
  /** Unread messages left pending because they arrived after the cut-off. */
  kept: number;
  /** The filed messages that asked for something — their sender never gets
   *  an answer, and deserves to hear so instead of waiting on a dead worker.
   *  `conversation` lets the caller tell the worker's own work order (which
   *  it just completed) from a genuinely unanswered request. */
  unanswered: Array<{ id: string; act: MessageAct; from: string; subject: string; conversation: string }>;
}

export interface HiveMessage {
  id: string;
  conversation: string;
  in_reply_to: string | null;
  from: string;
  to: string;                 // an agentId, 'god', or 'broadcast'
  act: MessageAct;
  subject: string;
  body: string;
  hops: number;
  requires_reply: boolean;
  needs_human: boolean;
  created_at: string;
  /** The created_at the sender wrote, kept for reference when the router stamped its own. */
  client_created_at?: string;
  /** A structured payload (spec 5.1). Only the app's own `pipeline` sender sets one; an agent's is read only on mail to the pipeline. */
  payload?: Record<string, unknown>;
}

/** One hive message reshaped for the voice read-layer (`hive:messages`): the
 *  operator-briefing view of an inbox/outbox message. `subject` and `body` are
 *  REDACTED main-side (see {@link redactSecrets}) before this ever leaves the
 *  main process — the renderer/voice layer never sees a raw body, and never a
 *  secret. PII-free + secret-free by construction. */
export interface VoiceMessage {
  id: string;
  conversation: string;
  from: string;
  to: string;
  act: MessageAct;
  /** REDACTED subject line. */
  subject: string;
  /** REDACTED message body. */
  body: string;
  requires_reply: boolean;
  /** Which mailbox folder this copy was read from, relative to `owner`. */
  direction: 'inbox' | 'outbox';
  /** The agent whose mailbox this copy lives in. */
  owner: string;
  /** True when read from an archived/handled subfolder (inbox/.done, outbox/.sent). */
  archived: boolean;
  created_at: string;
}

/** One question→answer exchange with the human, recorded ON the task card so
 *  the decision trail stays with the work it unblocked. */
export interface HumanQA {
  q: string;
  a?: string;
  askedAt?: string;
  answeredAt?: string;
  dismissedAt?: string;
}

export interface HiveTask {
  id: string;
  title: string;
  description?: string;
  assignee?: string;
  status: 'todo' | 'doing' | 'blocked' | 'done';
  dependsOn: string[];
  priority: number;
  createdAt: string;
  /** Last status change, stamped when the ledger is written; ages a card that sits in 'doing'. */
  updatedAt?: string;
  /** First-class human feedback: the god appends {q} when a card can only
   *  proceed with the human's input (status goes blocked); the harness UI
   *  fills in {a}. The full history stays on the card forever. */
  humanQA?: HumanQA[];
  /** Outcome summary, surfaced by the Slack done-notifier when this card reaches
   *  'done'. Optional; the notifier falls back to description/title. */
  result?: string;
  /** Set when this task originated from a Slack message — the thread the
   *  done-summary reply is posted back into. Consumed OUTBOUND only; populating
   *  it is the inbound/kanban side's job and does not affect routing. */
  slack?: { channel: string; thread_ts: string };
  /** Set when this task originated from a generic webhook POST. Stores the SHA-256
   *  of the capability token (never the raw token — that's returned to the caller
   *  once and never persisted), so a GET status lookup can match by hashing the
   *  presented token. Read-only capability: it never widens routing or exposure. */
  webhook?: { tokenHash: string };
}

export interface AgentMeta {
  id: string;
  name: string;
  /** Which CLI this agent runs on. Defaults to 'claude' when unset (legacy). */
  provider?: AgentProvider;
  role?: string;
  capabilities?: string[];
  cwd: string;
  isGod?: boolean;
  /** Michael's prep assistant — enriches prompts and forwards them to Michael.
   *  Send-only: excluded from broadcast fan-out so it never drains an inbox. */
  isAssistant?: boolean;
}

export interface RegistryAgent extends AgentMeta {
  status: 'idle' | 'working' | 'blocked' | 'gone';
  lastSeen: number;
  /** True once the agent's terminal/PTY tab is closed. The record is retained
   *  (not deleted) so its history/memory survive; only agents with a live PTY
   *  are 'active'. Broadcast fan-out + roster reads skip archived agents. */
  archived?: boolean;
  /** The human has this agent 1:1 and Michael must leave it alone until they
   *  flip it back. Held agents stay ACTIVE and keep their terminal — this is
   *  "do not dispatch to them", not "they are gone", which is why it is its own
   *  flag rather than a reuse of `archived` or a breaker level. */
  onHold?: boolean;
  /** Most recent Claude Code session_id seen for this agent (Lane A #6.6a),
   *  captured from hook payloads. Doubles as the `--resume` key (idempotent
   *  resume after a crash/restart) AND the cost accounting/dedup key on every
   *  AgentUsageSample / cost-ledger row. */
  sessionId?: string;
  /** Every distinct Codex session id this agent has reported, most-recent last
   *  (see appendSession). The fleet snapshot learns session ownership from the
   *  whole list, not just `sessionId`, so a session that changed twice between
   *  two snapshots is still attributed to the worker that ran it rather than the
   *  shared home's owner. */
  sessionIds?: string[];
  /** Whether `cwd` is actually usable for a (re)spawn — i.e. an ABSOLUTE path
   *  that exists as a directory. Computed + persisted at spawn so the roster
   *  reliably exposes each worker's environment validity. A non-absolute fragment
   *  (e.g. "ClaudeTerminalHarness") spawns into a nonexistent dir and fails; this
   *  flag makes that visible instead of letting it slip through silently. */
  cwdValid?: boolean;
}

export interface Registry {
  godId: string | null;
  agents: Record<string, RegistryAgent>;
}

/** Build env + extra spawn args that make an agent process hive-aware. */
/** A launch as the spawn will make it: argv[0] is the command string, then its arguments; env holds only the variables that move configuration. */
export interface HookLaunch { argv: string[]; env: Record<string, string> }
/** What ensureAgent decided for a Claude or Codex spawn, carried to the late check. */
export interface HookVerdict { agentId: string; kind: 'claude' | 'codex'; rt: StagedHookRuntime; rootPaths: string[]; claudeUserDir?: string; /** A Claude seat's generated settings file, as the decision checked its launch line against. */ settingsFile?: string; codexFromConfig?: boolean; dir: string; cwd: string; isNew: boolean; /** True when the agent's folder did not exist before this spawn. */ dirCreated?: boolean; /** The spawn this decision is for. */ spawnId?: string; /** Set only once every provisioning step the decision depends on has succeeded. */ provisioned?: boolean; /** Why provisioning did not complete. */ failure?: string; /** An agent that existed: its registry row as it was before this spawn, put back if the spawn is refused. */ prevRow?: RegistryAgent; /** The row as this spawn wrote it: only the fields it changed, and still holding what it wrote, are put back. */ wroteRow?: RegistryAgent; /** It was waiting to be archived when this spawn cleared that; put back with its row. */ archivePending?: boolean }

export interface SpawnInjection {
  args: string[];
  env: Record<string, string>;
  /** The hive-protocol seed to TYPE into the TUI after boot rather than pass on
   *  argv — set only for `seedDelivery:'type-into-tui'` providers (Crush), whose
   *  bare TUI rejects a positional seed. The renderer types it through the same
   *  per-pty write-chain as the inbox-wake nudge. (ondev-b) */
  seedPrompt?: string;
  /** Set when the agent spawned in a DEGRADED posture the user should know about
   *  (today: the proxy-bridge sidecar never bound after retries, so a proxy-tier
   *  agent such as Crush runs without hive events). Human-readable, one line. */
  degraded?: string;
}

const HOP_CAP = 12;
/** How far ahead of the real clock the router's stamps may run to keep a burst in order. */
export const ROUTED_LEAD_MS = 100;
const ARCHIVE_PENDING = '.archive-pending';
/** How long an unparseable outbox file is given to be finished by its sender
 *  before the router drops it. */
const MALFORMED_RETRY_MS = 2_000;

/** Filesystem- and sort-safe timestamp, e.g. 2026-05-30T14-03-11-123Z. */
function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function shortRand(): string {
  return randomBytes(3).toString('hex');
}

/** Non-memory files `mempalace mine` must not ingest (Claude Code hooks config,
 *  cursor, raw inbox/outbox JSON). `mempalace mine` honors .gitignore, so we drop
 *  one in each agent dir; written on birth here and refreshed by the mine loop.
 *
 *  `.codex/` is here for a second reason as well, and it is the load-bearing one:
 *  a Codex worker's CODEX_HOME lived INSIDE its agent dir until it moved out of the
 *  hive (codexSeatHome.ts), and older agents still have that folder (see installCodexHooks —
 *  Codex can only be given hooks through a config.toml in its own home, so it
 *  cannot share the user's ~/.codex). Codex then fills that folder with full
 *  session transcripts, an 80MB+ logs sqlite and a plugin cache, and the hive's
 *  git repo was faithfully versioning every revision of all of it. Twenty Codex
 *  agents took the hive's .git to 7.5GB, at which point git's own auto-gc tried to
 *  repack it and took 22GB of RAM doing so — the machine swapped, the app stopped
 *  responding. None of it was ever wanted in history: it is Codex's private
 *  scratch state, and it stays on disk (so resume still works) either way. */
/** Proxy-bridge sidecar bind attempts per spawn, and the pause before each retry. */
const PROXY_BIND_ATTEMPTS = 3;
const PROXY_BIND_BACKOFF_MS = [250, 750];

const MINE_IGNORE_LINES = ['settings.json', 'cursor.json', 'inbox/', 'outbox/', '.codex/'];

/** How many of a working folder's Claude project settings files (.claude/settings.json, .claude/settings.local.json)
 *  exist: checked with lstat, never followed or read. A path that cannot be checked counts as absent. */
function projectSettingsCount(cwd: string): number {
  if (!cwd || !isAbsolute(cwd)) return 0;
  let n = 0;
  for (const name of ['settings.json', 'settings.local.json']) {
    try { lstatSync(join(cwd, '.claude', name)); n++; } catch { /* absent */ }
  }
  return n;
}

/** Idempotently ensure `<agentDir>/.gitignore` excludes the non-memory files.
 *  Append-only: writes only the missing lines, leaving any existing entries. */
function ensureMineIgnore(agentDir: string): void {
  const path = join(agentDir, '.gitignore');
  let existing = '';
  try { if (existsSync(path)) existing = readFileSync(path, 'utf8'); } catch { return; }
  const have = new Set(existing.split('\n').map((l) => l.trim()));
  const missing = MINE_IGNORE_LINES.filter((l) => !have.has(l));
  if (missing.length === 0) return;
  const prefix = existing && !existing.endsWith('\n') ? existing + '\n' : existing;
  try { writeFileSync(path, prefix + missing.join('\n') + '\n', 'utf8'); } catch { /* best-effort */ }
}

/**
 * Strip secret-shaped substrings out of free text before it leaves the main
 * process toward the voice / renderer layer. This is the MAIN-SIDE privacy gate
 * for the voice read-layer's message-content path (`hive:messages`): a message
 * body can quote a key, paste a token, or echo a credential, so every body and
 * subject is run through this before it crosses IPC. The renderer holds ZERO
 * redaction policy — it only ever receives the already-cleaned string.
 *
 * Deliberately CONSERVATIVE: it matches known credential SHAPES (provider key
 * prefixes, JWTs, PEM private keys, bearer tokens) and sensitive key=value /
 * key: value assignments, then replaces the secret with `[redacted]`. It does
 * NOT blanket-redact on entropy, so operator-meaningful content the briefing
 * needs — git SHAs, agent ids, file paths, ordinary prose — survives intact.
 * Over-redaction (e.g. a non-secret `apikey:openai` ref) is acceptable; leaking
 * a real secret is not.
 *
 * LOCKSTEP: the regex battery below is mirrored character-identically in
 * test/voice-messages.test.cjs (a .cjs test cannot import this TS module). If
 * you change a pattern here, mirror it there — the test is what PROVES a
 * secret-shaped value is stripped.
 */
export function redactSecrets(text: unknown): string {
  if (typeof text !== 'string' || !text) return typeof text === 'string' ? text : '';
  let s = text;
  // 1. PEM private-key blocks (RSA/EC/OPENSSH/PGP — header through footer).
  s = s.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[redacted]');
  // 2. JSON Web Tokens — three base64url segments separated by dots.
  s = s.replace(/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g, '[redacted]');
  // 3. Known credential prefixes: OpenAI/Anthropic (sk-, sk-ant-), Slack
  //    (xoxb/xoxp/xoxa/xoxr/xoxs-, xapp-), GitHub (ghp_/gho_/ghu_/ghs_/ghr_,
  //    github_pat_), AWS access-key ids (AKIA…), Google API keys (AIza…).
  s = s.replace(
    /(?:sk-(?:ant-)?[A-Za-z0-9_-]{16,}|xox[bpaors]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|gh[posru]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[A-Za-z0-9_-]{20,})/g,
    '[redacted]'
  );
  // 4. Bearer tokens — keep the label, drop the credential.
  s = s.replace(/\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]');
  // 5. Sensitive key = value / key: value — keep the key name, drop the value.
  //    An optional namespace prefix (aws_, gcp_, …) is folded into the captured
  //    key so a LABELED secret survives the \b boundary: `aws_secret_access_key`
  //    is all word chars, so a bare `\b(secret)\b` never sees it. Listing
  //    secret_access_key / private_key alone is not enough — the prefix run is
  //    what lets `aws_secret_access_key=…` (no AKIA shape on the value) redact.
  s = s.replace(
    /\b((?:[a-z0-9]+[_-])*(?:api[_-]?key|secret[_-]?access[_-]?key|secret|token|password|passwd|pwd|access[_-]?token|refresh[_-]?token|client[_-]?secret|signing[_-]?secret|webhook[_-]?secret|auth[_-]?token|bot[_-]?token|private[_-]?key))(\s*[:=]\s*)(["']?)[^\s"',}]{6,}\3/gi,
    (_m, k) => `${k}=[redacted]`
  );
  return s;
}

// ─── HiveManager ────────────────────────────────────────────────────────────

/**
 * Repair only literal CR/LF characters that occur inside JSON strings.
 *
 * Agents normally publish outbox messages through JSON.stringify, but a manual
 * shell write can put real line-break bytes in a multi-line body. JSON rejects
 * those bytes inside a string even though the intended value is unambiguous.
 * Keep this lexical and deliberately narrow: JSON.parse remains the acceptance
 * gate, and every other malformed shape is left for quarantine.
 */
function repairLiteralLineBreaksInJsonStrings(raw: string): { text: string; changed: boolean } {
  let text = '';
  let inString = false;
  let escaped = false;
  let changed = false;

  for (const ch of raw) {
    if (!inString) {
      text += ch;
      if (ch === '"') inString = true;
      continue;
    }

    if (escaped) {
      text += ch;
      escaped = false;
      continue;
    }

    if (ch === '\\') {
      text += ch;
      escaped = true;
      continue;
    }

    if (ch === '"') {
      text += ch;
      inString = false;
      continue;
    }

    if (ch === '\n') {
      text += '\\n';
      changed = true;
      continue;
    }

    if (ch === '\r') {
      text += '\\r';
      changed = true;
      continue;
    }

    text += ch;
  }

  return { text, changed };
}

/** Keep the crash directory bounded.
 *
 *  One file per abnormal exit, 8 KB each, is fine until the failure being
 *  diagnosed is a crash loop -- which is the case this exists for. A provider
 *  that dies during startup and gets relaunched writes a file per attempt, so
 *  the scenario that most needs the diagnostic also produces the most files.
 *
 *  Filenames begin with an ISO timestamp, so a lexicographic sort is already
 *  chronological and no stat() is needed to find the oldest.
 *
 *  Best-effort throughout: a diagnostic that breaks teardown is worse than one
 *  that keeps a few extra files. */
const MAX_CRASH_LOGS = 50;

function pruneCrashLogs(dir: string): void {
  try {
    const logs = readdirSync(dir).filter((f) => f.endsWith('.log')).sort();
    for (const stale of logs.slice(0, Math.max(0, logs.length - MAX_CRASH_LOGS))) {
      try { unlinkSync(join(dir, stale)); } catch { /* already gone, or not ours */ }
    }
  } catch { /* unreadable directory is not worth failing an exit path over */ }
}

/** A generated Codex config as the app wrote it: its lifecycle hooks (null when there is no hook runtime) and the
 *  owner's own config text it was built from. */
export interface CodexConfigWritten { hooks: { events: string[]; command: string; timeout: number } | null; ownerToml: string }

/** The row a refused spawn leaves: each field this spawn's provisioning changed goes back to its value from before the
 *  spawn, but only while it still holds what provisioning wrote. Every other field, and any field something else has
 *  changed since (a rename, a role change, a hold, an archive, a recorded session), stays exactly as it is now. */
function putBackFields(now: RegistryAgent, before: RegistryAgent, wrote: RegistryAgent): RegistryAgent {
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  const out: Record<string, unknown> = { ...now };
  const keys = new Set([...Object.keys(before), ...Object.keys(wrote)]);
  for (const k of keys) {
    const b = (before as unknown as Record<string, unknown>)[k];
    const w = (wrote as unknown as Record<string, unknown>)[k];
    if (same(b, w) || !same(out[k], w)) continue;
    if (Object.hasOwn(before, k)) out[k] = b; else delete out[k];
  }
  return out as unknown as RegistryAgent;
}

/** How long an app write to tasks.json waits for another holder of its lock. It runs on the main thread. */
const TASK_LEDGER_WAIT_MS = 250;

/** Whether the app's cost rows are being written (HiveManager.costLedgerStatus). */
export interface CostLedgerStatus {
  failing: string | null;
  seq: number;
  /** Scheduled tasks paused because their runs' cost rows could not be written (core/scheduler); absent when none. */
  scheduledPaused?: Array<{ taskId: string; runs: string[]; lost?: number }>;
  /** Why the scheduler, switched on, did not start; absent when it started or is off. */
  schedulerNotStarted?: string;
  /** Scheduled runs that spent what could not be known (no cost row was written for them); absent when none. */
  scheduledLost?: Array<{ taskId: string; runId: string; reason: string }>;
  /** Scheduled runs whose CLI could be neither confirmed as running nor as gone for a while (shown on the task board). */
  scheduledUnconfirmed?: Array<{ taskId: string; runId: string; since: number }>;
}

/** How long, when the app quits, writing the queued cost rows may take in all, lock waits included. */
const COST_LEDGER_QUIT_WITHIN_MS = 1000;

/** The most each process start-time read may take when the app takes the cost ledger's lock. */
const COST_LEDGER_START_READ_MS = 100;

/** `text` as one sh word that sh takes literally: in single quotes, each `'` written as `'\''`. */
function shSingleQuote(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`;
}

export interface SeatSandboxSettings {
  sandbox?: { enabled: boolean; filesystem: { allowWrite: string[] }; network?: { allowLocalBinding?: boolean }; [key: string]: unknown };
  permissions?: { additionalDirectories: string[] };
}

/**
 * Native OS sandbox for Bash subprocesses (macOS Seatbelt / Linux bubblewrap).
 * Auto mode spawns with `--permission-mode bypassPermissions`, which only
 * silences PROMPTS; the sandbox is a separate, opt-in layer that was never
 * switched on. Verified live (claude 2.1.239): with this block, bypass mode
 * still writes cwd and the listed dirs but `touch $HOME/x` fails with
 * "Operation not permitted". Two layers are needed: `sandbox.filesystem`
 * governs Bash children, `permissions.additionalDirectories` governs the
 * Edit/Write tools; with only one the agent deadlocks on its own inbox.
 * failIfUnavailable stays false: a platform without a sandbox (Windows)
 * runs as before rather than refusing to spawn.
 * Empty when there are no writable dirs.
 */
export function seatSandboxSettings(writableDirs: string[], scoped: boolean): SeatSandboxSettings {
  return writableDirs.length
    ? {
        sandbox: {
          enabled: true, filesystem: { allowWrite: writableDirs },
          // Scoped roots: no rerun with the sandbox off, except the listed commands (SCOPED_UNSANDBOXED_COMMANDS),
          // and sandboxed Bash and localhost binding pinned off (SCOPED_SANDBOX_PINS).
          ...(scoped ? {
            allowUnsandboxedCommands: false, excludedCommands: [...SCOPED_UNSANDBOXED_COMMANDS],
            autoAllowBashIfSandboxed: SCOPED_SANDBOX_PINS.autoAllowBashIfSandboxed, network: { allowLocalBinding: SCOPED_SANDBOX_PINS.allowLocalBinding }
          } : {})
        },
        permissions: { additionalDirectories: writableDirs }
      }
    : {};
}

export class HiveManager {
  /**
   * @param getHome  Lazily resolve harnessHome so the hive follows config changes.
   * @param emit     Optional sink for renderer-facing events (set by the main
   *                 process to `webContents.send`). Used to animate routed
   *                 messages on the office floor; a no-op in tests/headless.
   */
  constructor(
    private getHome: () => string | null,
    private emit?: (channel: string, payload: unknown) => boolean | void
  ) {}

  private routerTimer: NodeJS.Timeout | null = null;
  /** Mail delivered to each agent since its mid-turn line was last taken (mailLine.ts). */
  private readonly pendingMail = new PendingMail();

  /** The protocol text each positional-prompt worker was last started with. A
   *  Codex worker that moves to a new thread is handed it again (codexThread.ts). */
  private readonly initialPrompts = new Map<string, string>();
  initialPromptOf(agentId: string): string | undefined {
    return this.initialPrompts.get(agentId);
  }

  /** The embedded OTLP collector's loopback URL, set by the main process once the
   *  collector is bound (telemetry.ts). null = telemetry off → no OTel env is
   *  injected at spawn (the transcript reconciler remains the cost source). */
  private _otelEndpoint: string | null = null;
  /** Point newly-spawned agents at the live telemetry collector. Call after the
   *  collector starts; only affects spawns made afterwards. */
  setOtelEndpoint(url: string | null): void {
    this._otelEndpoint = url;
  }
  /** The collector URL agents are pointed at, or null when telemetry is off. */
  otelEndpoint(): string | null {
    return this._otelEndpoint;
  }

  /** What the app running this hive actually IS: its version, and whether it is a
   *  packaged build or a local dev run.
   *
   *  Agents could not see this before, and it cost real time. A multi-agent
   *  investigation into anomalous file modes ran for hours before the explanation
   *  turned out to be that the operator had quit a downloaded build and started a
   *  local one, which inherits the launching shell's umask instead of Finder's
   *  022. No agent could observe that, several published conclusions had to be
   *  withdrawn, and log.jsonl carried no app-start marker to notice the switch
   *  from either. */
  private _runtime: { version: string; packaged: boolean; appPath?: string } | null = null;
  setRuntimeInfo(info: { version: string; packaged: boolean; appPath?: string } | null): void {
    this._runtime = info;
  }
  runtimeInfo(): { version: string; packaged: boolean; appPath?: string } | null {
    return this._runtime;
  }

  /** Whether config.disableHiveGitCommits is on: no commits and no new repository. Mirrored like the spawn gate below. */
  private _gitCommitsDisabled = false;
  setGitCommitsDisabled(on: boolean): void { this._gitCommitsDisabled = on; }
  gitCommitsAreDisabled(): boolean { return this._gitCommitsDisabled; }

  /** Whether config.orchestratorMaySpawn is on, mirrored here so the prompt
   *  builder can decide whether to tell god the spawn queue is available. Set at
   *  bootstrap and on every config write; hive.ts deliberately does not import
   *  the config module. */
  private _maySpawn = false;
  setOrchestratorMaySpawn(on: boolean): void {
    this._maySpawn = on;
  }
  orchestratorMaySpawn(): boolean {
    return this._maySpawn;
  }

  // — paths —
  root(): string | null {
    const home = this.getHome();
    return home ? join(home, 'hive') : null;
  }
  enabled(): boolean {
    return this.root() !== null;
  }
  private agentDir(id: string): string {
    return join(this.root()!, 'agents', id);
  }
  /** IPC endpoint the cth-hook shim talks to (Phase 1 autonomy).
   *  On POSIX this is a Unix-domain socket file under the hive root. On Windows,
   *  Node's `net` IPC uses named pipes (a flat `\\.\pipe\` namespace, not the
   *  filesystem), so a raw file path fails to bind with EACCES — derive a stable,
   *  per-root pipe name instead. Both the server (`listen`) and the shim
   *  (`createConnection`) read this same value, so they stay in sync. */
  sockPath(): string | null {
    const root = this.root();
    if (!root) return null;
    if (process.platform === 'win32') {
      const id = createHash('sha1').update(root).digest('hex').slice(0, 12);
      return `\\\\.\\pipe\\munder-difflin-${id}`;
    }
    return join(root, 'hooks.sock');
  }
  private shimPath(): string | null {
    const root = this.root();
    return root ? join(root, 'bin', 'cth-hook.cjs') : null;
  }

  /** Where Claude and Codex hook commands load from: a private folder of the app's own
   *  (see hookRuntime.ts), holding the hook shim and the node launcher, written from the
   *  text this app holds. Hooks run outside the agent's sandbox, so they never load from
   *  the hive folder, which every agent can write. With no folder set (a HiveManager used
   *  as a library) no hook command is written at all; with one set, a Claude or Codex
   *  spawn fails visibly whenever the folder cannot be staged, verified, or kept out of
   *  the agent's reach. */
  private hookRuntimeDir: string | null = null;
  /** Removes the hook runtime folder's registration as one of the app's private folders. */
  private unregisterHookRuntimeDir: (() => void) | null = null;
  private hookRuntime: StagedHookRuntime | null = null;
  private hookRuntimeState: { configured: boolean; ok: boolean; reason?: string } = { configured: false, ok: false };
  /** Agents whose last spawn was refused because they could reach the folder: per agent, not the floor's state. */
  private hookRuntimeRefused = new Map<string, { reason: string; at: number }>();
  private warnedNoRuntime = false;
  /** The verdict ensureAgent reached for each agent, for the late check before its terminal starts. */
  private hookVerdicts = new Map<string, HookVerdict>();
  /** Decisions that passed the late check, until their terminal starts (spawnStarted) or fails to (withdrawRefusedSpawn). */
  private startingSpawns = new Map<string, HookVerdict>();
  /** Spawns of agents the app does not sandbox, from their admission until their terminal starts or they are withdrawn. */
  private unconfinedStarting = new Map<string, { agentId: string; provider: string }>();
  private liveSeats: () => Array<{ agentId: string; provider: string }> = () => [];
  /** Per Codex home, what the app last wrote into its config.toml (writeCodexConfig). */
  private codexConfigsWritten = new Map<string, CodexConfigWritten>();
  /** The spawn that last passed the late check, per agent. */
  private confirmedSpawn = new Map<string, string>();
  /** The verdict for an agent's current spawn, removed as it is taken. */
  takeHookVerdict(agentId: string): HookVerdict | undefined {
    const v = this.hookVerdicts.get(agentId);
    this.hookVerdicts.delete(agentId);
    return v;
  }
  /** Where Claude seats' generated --settings files are written: a private folder of the app's own (seatSettings.ts),
   *  never the hive, which every agent can write. Unset, a Claude spawn is refused. */
  private seatSettingsDir: string | null = null;
  /** Removes the seat settings folder's registration as one of the app's private folders. */
  private unregisterSeatSettingsDir: (() => void) | null = null;
  setSeatSettingsDir(dir: string | null): void {
    this.unregisterSeatSettingsDir?.();
    this.unregisterSeatSettingsDir = null;
    this.seatSettingsDir = dir;
    // No agent's write roots may reach it (privateDirs.ts): a file planted there would be a seat's settings.
    if (dir) this.unregisterSeatSettingsDir = registerPrivateDir(dir, 'the seat settings folder');
  }
  /** The generated settings file a Claude seat of this hive is launched with. Throws SeatSettingsRefused when no
   *  folder is set or the hive folder is not known. */
  seatSettingsPath(agentId: string): string {
    const root = this.root();
    return seatSettingsFile(this.seatSettingsDir, root ?? '', agentId);
  }
  /** Protected file writes the hook shim refused under scoped roots because it could not reach the app, as the shim
   *  counted them in the hook runtime folder: written as count-only usage rows, and reset. Each file is moved aside
   *  before it is read, so a refusal counted meanwhile starts a new file. Only a plain file's size is read: its name
   *  must be an id and a known reason, and its contents are never read. */
  drainFailClosedCounts(): void {
    if (!this.hookRuntimeDir) return;
    const dir = join(this.hookRuntimeDir, FAIL_CLOSED_DIR);
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      const m = FAIL_CLOSED_FILE.exec(name);
      if (!m) continue;
      const taken = join(dir, `.read-${process.pid}-${shortRand()}`);
      try { renameSync(join(dir, name), taken); } catch { continue; }
      let count = 0;
      try { const st = lstatSync(taken); if (st.isFile()) count = st.size; } catch { count = 0; }
      try { rmSync(taken, { recursive: true, force: true }); } catch { /* removed on a later read */ }
      if (count > 0) this.usage({ kind: 'write-fail-closed', ...(m[1] === '_unknown' ? {} : { agentId: m[1] }), reason: m[2], count });
    }
  }
  /** Refuses the spawn (ScopedRootsRefused) when the agent's own folder is not the real folder <hive>/agents/<id>. */
  private refuseUntrustedOwnFolder(root: string, agentId: string): void {
    const why = ownFolderProblem(root, agentId);
    if (why) throw new ScopedRootsRefused(`${shortTarget(agentId)} cannot start: ${why}`);
  }
  /** Per spawn (its spawn id), what provisioning decided about scoped roots: whether they are on, the agent, its role,
   *  provider and working folder, the folders it was granted besides its role's roots, and its launch environment
   *  (relocation variables, for its temp folders). Held in memory and keyed by the spawn, never the agent id, so two
   *  overlapping spawns of one agent each keep their own answer through every later step (a resumed Codex home, the
   *  record the hook's write check reads), whatever the setting reads meanwhile. */
  private spawnScopes = new Map<string, SpawnPolicy>();
  /** A scoped spawn's token (in its HIVE_SPAWN_TOKEN, sent by the hook shim as hive_spawn) → its spawn id. */
  private spawnTokens = new Map<string, string>();
  spawnScope(spawnId: string): { scoped: boolean; isGod: boolean; grants: string[] } | undefined {
    const s = this.spawnScopes.get(spawnId);
    return s ? { scoped: s.scoped, isGod: s.isGod, grants: [...s.grants] } : undefined;
  }
  /** Spawns whose terminal started, until they are retired: spawnSettled leaves their policy in place. */
  private startedSpawns = new Set<string>();
  /** The spawn is over (refused, rolled back, never started, or its terminal torn down): its policy and token go, so a
   *  call still carrying the token is refused as an unknown one, and its roots stop counting as live. By spawn id only,
   *  never the agent id: a newer spawn of the same agent keeps its own. Retiring twice, or an unknown spawn, does nothing. */
  retireSpawn(spawnId: string): void {
    const token = this.spawnScopes.get(spawnId)?.token;
    if (token && this.spawnTokens.get(token) === spawnId) this.spawnTokens.delete(token);
    this.spawnScopes.delete(spawnId);
    this.startedSpawns.delete(spawnId);
    this.startedRoots.delete(spawnId);
  }
  /** Whether the app holds a spawn token for this agent's seat now (a spawn of it was started scoped, and not
   *  retired): its real hooks then always send one. A scheduled run's token is not the seat's and does not count. */
  seatHoldsSpawnToken(agentId: string): boolean {
    for (const s of this.spawnScopes.values()) if (s.agentId === agentId && s.token && s.scheduled !== true) return true;
    return false;
  }
  /** The policy of the scoped spawn a hook call's token names, or undefined: a token the app did not issue. */
  spawnPolicy(token: unknown): SpawnPolicy | undefined {
    const key = typeof token === 'string' && token ? this.spawnTokens.get(token) : undefined;
    const s = key === undefined ? undefined : this.spawnScopes.get(key);
    return s ? { ...s, grants: [...s.grants], env: { ...s.env } } : undefined;
  }
  /** What a scheduled run's CLI is given so its hooks reach the app while it runs: the hive socket, its agent's id
   *  and a spawn token of its own, whose policy holds its writes to the agent's roots and marks its calls as a
   *  scheduled run's (HookServer). `release` revokes the token when the run is over. Null with no hive. */
  scheduledHookIdentity(who: { agentId: string; cwd: string; runId: string }): { env: Record<string, string>; token: string; release: () => void } | null {
    const sock = this.sockPath();
    if (!sock) return null;
    const token = randomBytes(16).toString('hex');
    this.holdScheduledToken({ ...who, token });
    return { env: { HIVE_SOCK: sock, AGENT_ID: who.agentId, HIVE_SPAWN_TOKEN: token }, token, release: () => this.releaseScheduledToken(token) };
  }
  /** Holds `token` as a scheduled run's, for its agent and working folder: when it is issued, and again at start for a
   *  run still running from before (its CLI may have outlived the app). */
  holdScheduledToken(h: { runId: string; token: string; agentId: string; cwd: string }): void {
    const key = `scheduled:${h.runId}:${h.token}`;
    // The variables the headless seat passes its CLI that say where its temp folders are, as its write roots read them.
    const env: Record<string, string> = {};
    for (const k of ['HOME', 'TMPDIR', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_TMPDIR']) { const v = process.env[k]; if (typeof v === 'string') env[k] = v; }
    this.spawnScopes.set(key, { agentId: h.agentId, scoped: true, isGod: false, provider: 'claude', cwd: h.cwd, grants: [], env, token: h.token, scheduled: true });
    this.spawnTokens.set(h.token, key);
  }
  /** Stops holding a scheduled run's token; a seat's own token, or one not held, is left alone. */
  releaseScheduledToken(token: string): void {
    const key = this.spawnTokens.get(token);
    if (key !== undefined && this.spawnScopes.get(key)?.scheduled === true) this.retireSpawn(key);
  }
  /** Where usage rows go (the app's local usage log); unset, none are kept. */
  private usageSink: ((row: Record<string, unknown>) => void) | null = null;
  setUsageSink(fn: ((row: Record<string, unknown>) => void) | null): void {
    this.usageSink = fn;
  }
  /** Hand one row to the usage log: measure only, so it never throws and never blocks a spawn. */
  private usage(row: Record<string, unknown>): void {
    try { this.usageSink?.(row); } catch { /* measure only */ }
  }
  /** One hook-inventory row for a Claude spawn: the hooks in the settings it generated, the owner's user and managed
   *  settings, and the working folder's project and local files unless the spawn dropped them (hookInventory.ts). */
  private claudeHookInventory(agentId: string, generated: unknown, cwd: string, dropped: boolean): void {
    try {
      const managed = this.managedClaudeSettings;
      const dropIns: string[] = [];
      const dropDir = join(dirname(managed), 'managed-settings.d');
      try { for (const n of readdirSync(dropDir).sort()) if (n.endsWith('.json')) dropIns.push(join(dropDir, n)); } catch { /* none */ }
      const project = cwd && isAbsolute(cwd) ? join(cwd, '.claude') : null;
      const sources: SourceHooks[] = [
        { source: 'app', hooks: claudeHookEntries(generated) },
        { source: 'user', hooks: claudeFileHooks([join(claudeUserDir(), 'settings.json')]) },
        { source: 'managed', hooks: claudeFileHooks([managed, ...dropIns]) },
        ...(dropped ? [] : [
          { source: 'project' as const, hooks: project ? claudeFileHooks([join(project, 'settings.json')]) : [] },
          { source: 'local' as const, hooks: project ? claudeFileHooks([join(project, 'settings.local.json')]) : [] },
        ]),
      ];
      this.usage(hookInventoryRow(agentId, 'claude', sources));
    } catch { /* observe only: never fails a spawn */ }
  }
  /** One hook-inventory row for a Codex spawn: the hooks the app generated into its config, and the owner's own hooks
   *  in the config the app copied there, both as held in memory when it wrote them. */
  private codexHookInventory(agentId: string, home: string): void {
    try {
      const w = this.codexConfigWritten(home);
      const app = !w ? null : w.hooks ? w.hooks.events.map((event) => ({ event, command: w.hooks!.command })) : [];
      const owner = w ? ownerHooks(w.ownerToml) : null;
      this.usage(hookInventoryRow(agentId, 'codex', [
        { source: 'app', hooks: app },
        { source: 'owner', hooks: owner ? owner.hooks.map((h) => ({ event: h.eventName, command: h.command })) : null },
      ]));
    } catch { /* observe only: never fails a spawn */ }
  }
  /** The machine-wide Claude settings file (a field so a test can point it elsewhere). */
  private managedClaudeSettings = MANAGED_CLAUDE_SETTINGS;
  setHookRuntime(dir: string | null): void {
    this.hookRuntimeDir = dir;
    this.hookRuntime = null;
    this.hookRuntimeState = { configured: !!dir, ok: false };
    this.hookRuntimeRefused.clear();
    this.unregisterHookRuntimeDir?.();
    this.unregisterHookRuntimeDir = null;
    if (!dir) return;
    this.unregisterHookRuntimeDir = registerPrivateDir(dir, 'the hook runtime folder');
    try { this.stagedRuntime(); } catch { /* recorded; every spawn retries and fails visibly */ }
  }
  /** Whether hooks load from the app's runtime folder, and why not if not; `refused` lists agents
   *  whose own write roots reach it. Absent reads as no. */
  hookRuntimeStatus(): { configured: boolean; ok: boolean; reason?: string; refused?: Record<string, string> } {
    // An agent refused over an hour ago that has not been spawned since is dropped: it is no longer waiting to start.
    const cutoff = Date.now() - 60 * 60_000;
    for (const [id, r] of this.hookRuntimeRefused) if (r.at < cutoff) this.hookRuntimeRefused.delete(id);
    // And never more than the 32 most recent: an agent that never spawns again cannot keep the list growing.
    while (this.hookRuntimeRefused.size > 32) this.hookRuntimeRefused.delete(this.hookRuntimeRefused.keys().next().value as string);
    const refused = Object.fromEntries([...this.hookRuntimeRefused].map(([id, r]) => [id, r.reason]));
    return { ...this.hookRuntimeState, ...(this.hookRuntimeRefused.size ? { refused } : {}) };
  }
  /** The folder staged and verified, or a HookRuntimeUnavailable. A file found changed is reported
   *  as changed before it is staged afresh from the app's own text. */
  /** What a scheduled headless run in this hive needs besides its task (core/scheduler/headlessRunner.ts): the hive,
   *  the seat settings folder and the staged hook runtime, and a plugin map with every plugin the owner has turned
   *  off, since a run nobody watches gets no plugin. Throws when any of them cannot be had. */
  scheduledRunSeat(): HeadlessRunnerSeat {
    const hiveRoot = this.root();
    if (!hiveRoot) throw new Error('no hive is open');
    if (!this.seatSettingsDir) throw new Error('no seat settings folder is set');
    if (!this.hookRuntimeDir) throw new Error('no hook runtime folder is set');
    const enabledPlugins = agentEnabledPlugins(knownPluginIds(claudeUserDir()), []);
    return { hiveRoot, settingsDir: this.seatSettingsDir, hookRuntime: this.stagedRuntime(), enabledPlugins, noPlugins: Object.keys(enabledPlugins).length === 0,
      hookIdentity: (who) => this.scheduledHookIdentity(who) };
  }
  private stagedRuntime(): StagedHookRuntime {
    const dir = this.hookRuntimeDir as string;
    try {
      const root = this.root();
      if (this.hookRuntime) verifyHookRuntime(this.hookRuntime);
      else {
        this.hookRuntime = stageHookRuntime({
          dir, hiveRoot: root, platform: process.platform,
          launcher: { name: process.platform === 'win32' ? 'hive-node.cmd' : 'hive-node', content: this.nodeLauncherContent(), mode: 0o700 },
          shim: { name: 'cth-hook.cjs', content: HOOK_SHIM, mode: 0o600 },
        });
      }
      if (!root || overlaps(dir, root)) throw new HookRuntimeUnavailable(`its folder ${dir} overlaps the hive folder, or the hive folder is not known`);
      if (!this.hookRuntimeState.ok) this.noteRuntime(true);
      return this.hookRuntime;
    } catch (e) {
      const err = e instanceof HookRuntimeUnavailable ? e : new HookRuntimeUnavailable(String((e as Error)?.message ?? e));
      // Not re-trusted: the next spawn stages it afresh from the app's own text, after this row.
      this.hookRuntime = null;
      this.noteRuntime(false, err.message);
      throw err;
    }
  }
  /** The runtime for one agent's spawn, or null when no folder is configured (then no hook command
   *  is written, and that is logged once). Throws HookRuntimeUnavailable, naming what to change. */
  private runtimeFor(agentId: string, roots: WriteRoot[], bare = false, refusal: string | null = null): StagedHookRuntime | null {
    if (!this.hookRuntimeDir) {
      if (!this.warnedNoRuntime) {
        this.warnedNoRuntime = true;
        try { this.appendLog({ kind: 'hook-runtime', ok: false, reason: 'no hook runtime folder is set, so sessions start without hooks' }); } catch { /* best effort */ }
      }
      return null;
    }
    const rt = this.stagedRuntime();
    const unsafe = bare ? unsafePathReason(rt.dir, process.platform, true) : null;
    const why = refusal ?? (unsafe ? `${unsafe}: ${rt.dir}` : rootOverlap(rt, roots));
    if (why) {
      // This agent's problem, not the floor's: the folder itself is fine.
      this.hookRuntimeRefused.set(agentId, { reason: why, at: Date.now() });
      try { this.appendLog({ kind: 'hook-runtime', ok: false, agentId: isFolderName(agentId) ? agentId : shortTarget(agentId), reason: why }); } catch { /* the refusal still says it */ }
      throw new HookRuntimeUnavailable(why);
    }
    this.hookRuntimeRefused.delete(agentId);
    return rt;
  }
  private noteRuntime(ok: boolean, reason?: string): void {
    this.hookRuntimeState = { configured: true, ok, ...(reason ? { reason } : {}) };
    try { this.appendLog({ kind: 'hook-runtime', ok, ...(reason ? { reason } : {}) }); } catch { /* the state above still says it */ }
  }
  /** A root as written in a settings file: ~ and $HOME expanded, relative ones against the cwd; any other
   *  variable or form is not understood (null). */
  private settingsRoot(x: unknown, cwd: string): string | null {
    return settingsRootPath(x, cwd, homedir());
  }
  /** A settings file's text: 'missing' when absent, null when it is a link, not a regular file, larger than 1 MB, or
   *  unreadable. Opened non-blocking and judged on the handle, so a file swapped for a pipe cannot hold the main process. */
  private readSmallFile(file: string): string | 'missing' | null {
    return readSmallSettingsFile(file);
  }
  /** Write roots a Claude session merges: managed settings and its drop-in folder, the user's (in CLAUDE_CONFIG_DIR when
   *  that is set), and the project's. */
  private claudeSettingsRoots(cwd: string, userDirOverride?: string): WriteRoot[] {
    const managed = this.managedClaudeSettings;
    const dropIns: string[] = [];
    const dropDir = join(dirname(managed), 'managed-settings.d');
    try { for (const n of readdirSync(dropDir).sort()) if (n.endsWith('.json')) dropIns.push(join(dropDir, n)); } catch { /* none */ }
    const userDir = userDirOverride ?? (process.env.CLAUDE_CONFIG_DIR && isAbsolute(process.env.CLAUDE_CONFIG_DIR) ? process.env.CLAUDE_CONFIG_DIR : join(homedir(), '.claude'));
    const files = [managed, ...dropIns, join(userDir, 'settings.json'), ...(cwd ? [join(cwd, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.local.json')] : [])];
    const out: WriteRoot[] = [];
    for (const f of files) {
      const text = this.readSmallFile(f);
      if (text === 'missing') continue;
      if (text === null) { out.push({ path: null, from: f }); continue; }
      // The shared strict decoder: JSON.parse and an exact shape check of the keys read.
      const c = claudeRoots(text);
      if (!c) { out.push({ path: null, from: f }); continue; }
      for (const x of c.roots) out.push({ path: this.settingsRoot(x, cwd), from: f });
    }
    return out;
  }
  /** With scoped roots on, the first setting in the owner's managed or user Claude settings that would widen the seat
   *  beyond its scoped roots, grants and temp folders, as "<source> settings: <key>" (never the path); null when there is
   *  none. The sandbox and permissions subtrees are judged as an allowlist (claudeSettingsExcess, strict): a key the check
   *  does not understand refuses the seat too.
   *  Read with the same reader as every other Claude settings root (claudeRoots, through claudeRootEntries). A file that cannot be read or
   *  understood is named too: its roots cannot be shown to be inside. An Edit allow rule is read as the folder its
   *  pattern starts in: `//x` absolute, `~/x` in the home folder, `/x` beside the settings file, any other relative to
   *  the working folder; a bare `Edit` allows everything. */
  private claudeSettingsExcess(meta: AgentMeta, dir: string, root: string, extra: string[] | undefined, launch: HookLaunch | undefined): string | null {
    const places = launch ? launchPlaces('claude', launch.env, homedir()) : null;
    if (places && 'unknown' in places) return null; // the spawn check refuses this launch, saying why
    const cwd = meta.cwd ? expandTilde(meta.cwd) : '';
    const allowed = [...this.sandboxWritableDirs(meta, dir, root, extra, true), ...(places ? places.tmpDirs : [])];
    const userDir = places ? places.claudeUserDir : (process.env.CLAUDE_CONFIG_DIR && isAbsolute(process.env.CLAUDE_CONFIG_DIR) ? process.env.CLAUDE_CONFIG_DIR : join(homedir(), '.claude'));
    return claudeSettingsExcess({ managedFile: this.managedClaudeSettings, userDir, allowed, cwd, home: homedir(), strict: true })?.why ?? null;
  }
  /** Every writable_roots entry in one Codex config file, in any table (a profile, a dotted key, an
   *  inline table); [] when the file is absent. A link, a non-file, or an entry not fully understood
   *  is a root that could not be read. */
  private codexConfigRoots(file: string, cwd: string): WriteRoot[] {
    const raw = this.readSmallFile(file);
    if (raw === 'missing') return [];
    if (raw === null) return [{ path: null, from: file }];
    // The shared strict decoder (a versioned allowlist): the owner's own config may carry [hooks], a project config may not.
    const c = codexRoots(raw, resolvePath(file) === join(homedir(), '.codex', 'config.toml') ? 'user' : 'project');
    if (c.state === 'unknown') return [{ path: null, from: `${file} (${c.why ?? 'unknown form'})` }];
    return c.roots.map((x) => ({ path: this.settingsRoot(x, cwd), from: file }));
  }
  /** Codex write roots from every config it merges: the user's (copied into the generated one) and a
   *  project .codex/config.toml in the working directory or any folder above it. The app passes no -c. */
  private codexUserRoots(cwd = ''): WriteRoot[] {
    const out = this.codexConfigRoots(join(homedir(), '.codex', 'config.toml'), '');
    if (cwd && isAbsolute(cwd)) {
      for (let d = resolvePath(cwd); ; d = dirname(d)) {
        // A relative root is read against the spawned CLI's cwd, as Codex reads it.
        out.push(...this.codexConfigRoots(join(d, '.codex', 'config.toml'), cwd));
        if (dirname(d) === d) break;
      }
    }
    return out;
  }
  /** Every root a Claude or Codex agent's sandbox may write, labelled with where it comes from. */
  private agentRoots(meta: AgentMeta, dir: string, root: string, extra: string[] | undefined, kind: 'claude' | 'codex', claudeUserDir?: string, scoped = false): WriteRoot[] {
    return [
      { path: meta.cwd, from: 'its working directory' },
      ...this.sandboxWritableDirs(meta, dir, root, extra, scoped).map((p) => ({ path: p, from: 'the write roots the app gives it' })),
      ...(kind === 'claude' ? this.claudeSettingsRoots(meta.cwd, claudeUserDir) : this.codexUserRoots(meta.cwd)),
    ];
  }
  /** A Codex launch line that states no sandbox (auto mode off), with the one the app names for it: the configs' own mode
   *  (the nearest project config, else the user's) when that is workspace-write or read-only, so a seat the owner narrowed
   *  stays narrowed; workspace-write when no config sets one. When the configs choose full access or cannot be read or
   *  understood, the line is left as it is and the spawn check refuses it, saying why. Every builder's line passes here. */
  withCodexSandboxStance(args: string[], cwd: string, command = ''): string[] {
    // The executable string can carry options of its own ("codex -s read-only"): a stance there is kept, never doubled.
    if (hasSandboxStance(command.trim().split(/\s+/).slice(1), 'codex')) return args;
    const m = this.codexConfigMode(cwd);
    if ('mode' in m) return argsWithSandboxStance(args, 'codex', m.mode);
    return m.none ? argsWithSandboxStance(args, 'codex', 'workspace-write') : args;
  }
  /** The sandbox Codex's own config chooses for a session started in `cwd` with no -s: the user's config, then project
   *  configs from the top folder down to the cwd (the nearest wins). A file it cannot read, a mode it does not know,
   *  full access, or no mode anywhere refuses, saying what the user can change. */
  private codexConfigMode(cwd: string): { mode: 'workspace-write' | 'read-only'; file: string } | { refuse: string; none?: true } {
    const user = join(homedir(), '.codex', 'config.toml');
    const files = [user];
    if (cwd && isAbsolute(cwd)) {
      const chain: string[] = [];
      for (let d = resolvePath(cwd); ; d = dirname(d)) { chain.unshift(join(d, '.codex', 'config.toml')); if (dirname(d) === d) break; }
      files.push(...chain.filter((f) => f !== user));
    }
    let chosen: { mode: string; file: string } | null = null;
    for (const f of files) {
      const raw = this.readSmallFile(f);
      if (raw === 'missing') continue;
      if (raw === null) return { refuse: `its Codex config ${f} could not be read` };
      const c = codexRoots(raw, f === user ? 'user' : 'project');
      if (c.state === 'unknown') return { refuse: `its Codex config ${f} could not be understood (${c.why ?? 'unknown form'})` };
      if (c.mode) chosen = { mode: c.mode, file: f };
    }
    if (!chosen) return { refuse: `its launch line chooses no Codex sandbox and no config does: add -s workspace-write to its command, or set sandbox_mode in ${user}`, none: true };
    if (chosen.mode === 'danger-full-access') return { refuse: `its Codex config ${chosen.file} sets sandbox_mode = "danger-full-access"` };
    return { mode: chosen.mode as 'workspace-write' | 'read-only', file: chosen.file };
  }
  /** Every root a launch would give the agent, from its launch line, its final environment and its settings files; or
   *  why the launch cannot be modelled. Reads files, writes nothing. With no launch given (a direct caller, not the
   *  app's spawn path) only the files are read; the app always gives one, and checks the final one again before spawning. */
  verdictRoots(meta: AgentMeta, dir: string, root: string, extra: string[] | undefined, launch?: HookLaunch, scoped = false): { roots: WriteRoot[]; claudeUserDir?: string; codexFromConfig?: boolean } | { refuse: string } {
    const kind = this.hookKind(meta);
    if (!kind) return { roots: [] };
    if (!launch) return { roots: this.agentRoots(meta, dir, root, extra, kind, undefined, scoped) };
    const exe = launchExecutable(launch.argv);
    if (exe !== kind) return { refuse: `its launch line does not run ${kind} itself (it starts with ${JSON.stringify((launch.argv[0] ?? '').trim().split(/\s+/)[0] ?? '')})` };
    const places = launchPlaces(kind, launch.env, homedir());
    if ('unknown' in places) return { refuse: `its environment moves the CLI's configuration in a way the app does not model: ${places.unknown}` };
    const addDirs: string[] = [];
    let codexFromConfig = false;
    if (kind === 'claude') {
      const why: string[] = [];
      if (claudeLaunch(launch.argv, this.seatSettingsPath(meta.id), addDirs, why) === 'unknown') return { refuse: `its launch line has an option the app does not model: ${why.join(', ')}` };
    } else {
      const why: string[] = [];
      const mode = codexLaunchSandbox(launch.argv, addDirs, why);
      if (mode === 'danger-full-access') return { refuse: 'its launch line turns the Codex sandbox off' };
      if (mode === 'unknown') return { refuse: `its launch line has an option the app does not model: ${why.join(', ')}` };
      if (mode === 'none') {
        // No -s (auto mode off): the sandbox is the one its config chooses. Codex's built-in default is not guessed.
        const chosen = this.codexConfigMode(meta.cwd);
        if ('refuse' in chosen) return chosen;
        codexFromConfig = true;
      }
    }
    return {
      roots: [...this.agentRoots(meta, dir, root, extra, kind, kind === 'claude' ? places.claudeUserDir : undefined, scoped),
        ...addDirs.map((p) => ({ path: this.settingsRoot(p, meta.cwd), from: 'its launch line (--add-dir)' })),
        ...places.tmpDirs.map((p) => ({ path: p, from: 'its temp folder (TMPDIR), which its sandbox lets it write' }))],
      ...(kind === 'claude' ? { claudeUserDir: places.claudeUserDir } : {}),
      ...(codexFromConfig ? { codexFromConfig } : {}),
    };
  }
  /** Decide once, before anything for this agent is created: the runtime it will use and the roots it was checked
   *  against. Throws HookRuntimeUnavailable naming the cause. Null when the agent gets no app hook command, or no
   *  runtime folder is set. */
  private hookVerdict(meta: AgentMeta, dir: string, root: string, extra: string[] | undefined, launch: HookLaunch | undefined, isNew: boolean, scoped = false): HookVerdict | null {
    const kind = this.hookKind(meta);
    if (!kind) {
      // The app does not sandbox this provider: it can write anywhere, so no check of its roots holds it. It reaches
      // every Codex home, and cannot start while one exists (a Codex home is made in the same step that admits its agent).
      const homes = existingCodexHomes();
      if (homes.length) {
        throw new CodexHomeRefused(`${meta.provider ?? 'this provider'} runs without a sandbox the app can check, so ${shortTarget(meta.id)} could write every Codex agent's home under ${codexShortHomeRoot()}; it cannot start while a Codex agent has a home there`);
      }
      return null;
    }
    if (kind === 'codex') {
      // The other order: an unsandboxed agent starting or running could write the home this agent is about to get.
      const unconfined = this.unconfinedSeats();
      if (unconfined.length) {
        throw new CodexHomeRefused(`${unconfined.map((u) => `${shortTarget(u.agentId)} (${u.provider})`).join(', ')} runs without a sandbox the app can check and could write a Codex agent's home; ${shortTarget(meta.id)} cannot start until it has stopped`);
      }
    }
    const r = this.verdictRoots(meta, dir, root, extra, launch, scoped);
    const rt = this.runtimeFor(meta.id, 'refuse' in r ? [] : r.roots, kind === 'codex' && process.platform === 'win32', 'refuse' in r ? r.refuse : null);
    if (!('refuse' in r)) {
      this.refuseCodexHomesReach(r.roots);
      // Nor any folder the app keeps for itself (privateDirs.ts): its data folder, the helper sessions' settings.
      const why = privateDirsReach(r.roots);
      if (why) throw new PrivateDirRefused(why);
    }
    if (!rt || 'refuse' in r) return null;
    return { agentId: meta.id, kind, rt, rootPaths: r.roots.map((x) => x.path).filter((x): x is string => !!x), claudeUserDir: r.claudeUserDir, ...(kind === 'claude' ? { settingsFile: this.seatSettingsPath(meta.id) } : {}), codexFromConfig: r.codexFromConfig, dir, cwd: meta.cwd, isNew };
  }
  /** Every Codex agent's home sits under one folder outside the hive (codexSeatHome.ts). An agent of any provider
   *  whose roots reach that folder could plant hooks in any of them, and hooks run outside the sandbox, so it is refused
   *  here, before anything for it is created. Agents already running are left alone: the one admitted later is refused. */
  private refuseCodexHomesReach(roots: WriteRoot[]): void {
    const why = codexHomesReach(roots);
    if (why) throw new CodexHomeRefused(why);
  }
  /** Called once the spawn's injection has been applied: only then can its decision be confirmed. */
  markHookProvisioned(spawnId: string): void {
    const v = this.hookVerdicts.get(spawnId);
    if (v && !v.failure) v.provisioned = true;
  }
  /** Called when provisioning threw after the decision: the late check will refuse, naming this. */
  hookProvisioningFailed(spawnId: string, e: unknown): void {
    const v = this.hookVerdicts.get(spawnId);
    if (v) { v.provisioned = false; v.failure = String((e as Error)?.message ?? e).slice(0, 300); }
  }
  /** The late check for one spawn, by its id: the decision ensureAgent made for exactly this spawn must exist and be for
   *  this agent. A Claude or Codex spawn with no decision (while a runtime folder is set), or another agent's, refuses. */
  confirmSpawn(spawnId: string, meta: Pick<AgentMeta, 'id' | 'provider'>, argv: string[], env: Record<string, string>): void {
    const v = this.takeHookVerdict(spawnId);
    if (!v) {
      if (this.hookRuntimeDir && this.hookKind(meta as AgentMeta)) throw new HookRuntimeUnavailable('no hook runtime decision was made for this spawn');
      return;
    }
    if (v.agentId !== meta.id) throw new HookRuntimeUnavailable('the hook runtime decision on record is for another agent');
    if (v.provisioned !== true) {
      const why = `the agent's hook provisioning did not complete${v.failure ? ` (${v.failure})` : ''}`;
      this.rollbackSpawn(v, why);
      throw new HookRuntimeUnavailable(why);
    }
    this.confirmHookLaunch(v, argv, env);
    this.confirmedSpawn.set(v.agentId, v.spawnId ?? spawnId);
    // Kept until the terminal is known to have started, so a terminal that fails to start can still be rolled back.
    this.startingSpawns.set(spawnId, v);
  }
  /** The terminal for this spawn started: nothing of it is rolled back any more. */
  spawnStarted(spawnId: string): void {
    // The roots its decision was checked against, for as long as this spawn is live (liveSeatRoots), until retired.
    const started = this.startingSpawns.get(spawnId);
    if (started) this.startedRoots.set(spawnId, { agentId: started.agentId, roots: started.rootPaths });
    this.startingSpawns.delete(spawnId);
    if (this.spawnScopes.has(spawnId) || started) this.startedSpawns.add(spawnId);
    // Running now, it is reported by the live seats instead.
    this.unconfinedStarting.delete(spawnId);
  }
  /** However a spawn ended (started, refused, or thrown), it no longer counts as starting. A started agent the app
   *  does not sandbox is counted through the live seats instead. */
  spawnSettled(spawnId: string): void {
    this.unconfinedStarting.delete(spawnId);
    // One that ended without its terminal starting (a throw on the way) is over: nothing will tear it down later.
    if (!this.startedSpawns.has(spawnId)) this.retireSpawn(spawnId);
  }
  /** The app's running agents and their providers (the terminals it started), for the checks above. */
  setLiveSeats(fn: () => Array<{ agentId: string; provider: string }>): void {
    this.liveSeats = fn;
  }
  /** Per started spawn (its spawn id), its agent and the write roots its decision was checked against. Keyed by the
   *  spawn, so two overlapping spawns of one agent each keep their own until each is retired. */
  private startedRoots = new Map<string, { agentId: string; roots: string[] }>();
  /** The write roots of every live seat, or null when one of them may write anywhere: a seat the app does not sandbox,
   *  or one with no checked roots on record. A seat that is still starting (admitted, its terminal not yet up) counts,
   *  with the roots its admission was checked against. */
  private liveSeatRoots(): string[] | null {
    if (this.unconfinedStarting.size) return null;
    const out: string[] = [];
    for (const v of [...this.hookVerdicts.values(), ...this.startingSpawns.values()]) out.push(...v.rootPaths);
    for (const s of this.liveSeats()) {
      if (!this.hookKind({ provider: s.provider } as AgentMeta)) return null;
      // Every started spawn of the seat that has not been retired: an earlier one can still be running.
      const spawns = [...this.startedRoots.values()].filter((r) => r.agentId === s.agentId);
      if (!spawns.length) return null;
      for (const r of spawns) out.push(...r.roots);
    }
    return out;
  }
  /** With scopedRoots, the repository instructions a Claude seat is given in its prompt, from the checkout the app
   *  recorded for it (repoInstructions.ts), and one usage row of counts. A file this seat or any live seat can write is
   *  withheld. Never throws: a spawn is never refused for its repository's instructions. */
  private repoInstructionsText(meta: AgentMeta, dir: string, root: string, checkout: string, verdict: HookVerdict | null, extra: string[] | undefined, launch: HookLaunch | undefined): string {
    try {
      let own: string[] | null = verdict ? verdict.rootPaths : null;
      if (!verdict) {
        const r = this.verdictRoots(meta, dir, root, extra, launch);
        own = 'refuse' in r || r.roots.some((x) => x.path === null) ? null : r.roots.map((x) => x.path as string);
      }
      const live = this.liveSeatRoots();
      const roots = own && live ? [...own, ...live] : null;
      const r = repoInstructions(checkout, homedir(), (p) => roots === null || roots.some((r) => holds(r, p)));
      this.usage({ kind: 'repo-instructions', agentId: meta.id, included: r.included, withheld: r.withheld, ...(r.reason ? { reason: r.reason } : {}) });
      return r.block ? `\n\n${r.block}` : '';
    } catch { return ''; }
  }
  /** Agents the app does not sandbox that are starting or running. */
  private unconfinedSeats(): Array<{ agentId: string; provider: string }> {
    const live = this.liveSeats().filter((s) => !this.hookKind({ provider: s.provider } as AgentMeta));
    return [...this.unconfinedStarting.values(), ...live];
  }
  /** The late check, just before the terminal starts: the FINAL launch line and environment must imply nothing the
   *  verdict did not check. Reads no settings files (the verdict is the snapshot). A refusal here rolls back a new agent's
   *  folder and registry row and logs that it did. */
  confirmHookLaunch(v: HookVerdict | undefined, argv: string[], env: Record<string, string>): void {
    if (!v) return;
    const fail = (why: string): never => { this.rollbackSpawn(v, why); throw new HookRuntimeUnavailable(why); };
    try { verifyHookRuntime(v.rt); } catch (e) { fail((e as Error).message); }
    if (launchExecutable(argv) !== v.kind) fail(`its final launch line does not run ${v.kind} itself`);
    const addDirs: string[] = [];
    if (v.kind === 'claude') {
      const places = launchPlaces('claude', env, homedir());
      if ('unknown' in places) fail(`its final environment cannot be modelled: ${places.unknown}`);
      else if (places.claudeUserDir !== v.claudeUserDir) fail(`its final environment moved Claude's settings to ${places.claudeUserDir}`);
      const why: string[] = [];
      if (claudeLaunch(argv, v.settingsFile ?? '', addDirs, why) === 'unknown') fail(`its final launch line has an option the app does not model: ${why.join(', ')}`);
    } else {
      // The app's own remote rewrite: the app server runs from the same generated config the verdict checked.
      const a = [...argv];
      const k = a.indexOf('--remote');
      if (k > 0 && k + 1 < a.length) a.splice(k, 2);
      const mode = codexLaunchSandbox(a, addDirs);
      const kept = mode === 'workspace-write' || mode === 'read-only' || (mode === 'none' && v.codexFromConfig === true);
      if (!kept) fail('its final launch line does not keep the Codex sandbox it was checked with');
    }
    const checked = new Set(v.rootPaths.map((p) => resolvePath(p)));
    for (const d of addDirs) {
      const p = this.settingsRoot(d, v.cwd);
      if (!p || !checked.has(resolvePath(p))) fail(`its final launch line adds a write root that was not checked: ${d}`);
    }
  }
  /** A spawn refused after ensureAgent made its decision (while preparing the agent, at the Codex trust step, or at
   *  the launch): undo what ensureAgent did for it, by the same compare-and-remove rule as the late check. A spawn
   *  with no decision on record (refused before anything was created, or already rolled back) is left as it is. */
  withdrawRefusedSpawn(spawnId: string, why: string): void {
    this.unconfinedStarting.delete(spawnId);
    this.retireSpawn(spawnId);
    const v = this.takeHookVerdict(spawnId) ?? this.startingSpawns.get(spawnId);
    this.startingSpawns.delete(spawnId);
    if (!v) return;
    this.rollbackSpawn(v, why);
    // A spawn whose terminal never started is not the agent's latest started spawn.
    if (this.confirmedSpawn.get(v.agentId) === (v.spawnId ?? spawnId)) this.confirmedSpawn.delete(v.agentId);
  }
  /** Undo what ensureAgent did for this spawn: only the registry row this call added. Main never deletes under the hive
   *  root or an agent folder, so no folder is removed, ever; one this call created is left in place and named in the log. */
  private rollbackSpawn(v: HookVerdict, why: string): void {
    try {
      this.hookRuntimeRefused.set(v.agentId, { reason: why, at: Date.now() });
      let rowRemoved = false;
      let rowRestored = false;
      let rowKept: string | undefined;
      if (v.isNew || v.prevRow) {
        const root = this.root();
        const reg = this.readableRegistry();
        const row = reg && Object.hasOwn(reg.agents, v.agentId) ? (reg.agents[v.agentId] as RegistryAgent & { spawnId?: string }) : undefined;
        // Compare and remove (a new agent) or put back (one that existed): only a row this spawn still owns, and only
        // if no later spawn of the agent has started.
        const later = this.confirmedSpawn.get(v.agentId);
        if (!row) rowKept = 'no row';
        else if (!v.spawnId || row.spawnId !== v.spawnId) rowKept = 'a later spawn owns the row';
        // A row put back needs only the row's own spawn id: every later spawn rewrites it.
        else if (v.isNew && later && later !== v.spawnId) rowKept = 'a later spawn has started';
        else if (root && reg) {
          if (v.prevRow) {
            reg.agents[v.agentId] = putBackFields(row, v.prevRow, v.wroteRow ?? row);
            rowRestored = true;
            if (v.archivePending) writeFileSync(join(v.dir, ARCHIVE_PENDING), '');
          }
          else { delete reg.agents[v.agentId]; rowRemoved = true; this.pendingMail.clear(v.agentId); }
          this.atomicWriteJson(join(root, 'registry.json'), reg);
        }
      }
      this.appendLog({
        kind: 'spawn-rolled-back', agentId: isFolderName(v.agentId) ? v.agentId : shortTarget(v.agentId), rowRemoved,
        ...(rowRestored ? { rowRestored } : {}), ...(rowKept ? { rowKept } : {}),
        ...(v.dirCreated ? { folderLeft: v.dir } : {}), reason: why
      });
      if (rowRemoved || rowRestored) this.commit(`hive: roll back ${v.agentId}`);
    } catch (e) { console.error('[hive] rollback after a refused spawn failed:', e); }
  }
  /** 'claude' or 'codex' when this agent gets the app's hook command, else null. */
  private hookKind(meta: AgentMeta): 'claude' | 'codex' | null {
    if (isClaudeProvider(meta.provider ?? 'claude')) return 'claude';
    const desc = bridgeOf(meta.provider);
    return desc && desc.kind === 'hooks' && desc.shim === 'codex' ? 'codex' : null;
  }

  /** The hook command from a verified runtime: quoted for POSIX JSON/TOML, bare where quotes do not survive. */
  private hookCommand(quoted: boolean): string | null {
    return this.hookRuntime ? hookCommandFor(this.hookRuntime, quoted) : null;
  }
  /** The proxy-bridge sidecar (qwen): resources/hive-proxy.cjs, shipped with the
   *  app. Set by the main process to the app's own resource path. Never a path
   *  under the hive root: every agent can write there, and the main process
   *  starts this script. Unset means no bridge is started. */
  private proxyBridgeScript: string | null = null;
  /** Agents whose malformed plugin setting has been logged this run: one row per agent per app run, not per spawn. */
  private readonly pluginSettingLogged = new Set<string>();
  setProxyBridgeScript(path: string | null): void {
    this.proxyBridgeScript = path;
    // A build that shipped without the helper would otherwise run every proxy-tier
    // agent un-proxied with nothing saying why.
    if (path && !existsSync(path)) console.warn(`[hive] proxy bridge helper missing at ${path}; proxy-tier agents will run without it`);
  }

  /**
   * The BUNDLED-NODE launcher: `<root>/bin/hive-node` (POSIX) / `hive-node.cmd`
   * (Windows). Every `.cjs` shim in the hive is executed through it.
   *
   * Why it exists: hooks are run by the agent CLI through a plain
   * `/bin/sh -c` with a bare `PATH=/usr/bin:/bin:/usr/sbin:/sbin`. A user whose
   * node comes from nvm (PATH set only by an interactive login shell) has NO node
   * there, so a hook written as `node "<shim>"` exits **127 — command not found**
   * and every payload is silently lost: no live status, no Stop→inbox drain, no
   * session ids. Electron's own binary IS a full Node runtime under
   * `ELECTRON_RUN_AS_NODE=1`, and it is guaranteed present (it is us).
   *
   * A wrapper SCRIPT rather than an inline `ELECTRON_RUN_AS_NODE=1 "<exe>" …`
   * prefix because that prefix is POSIX-sh syntax — it is a hard error under
   * cmd.exe, which is what runs hook commands on Windows. The wrapper also gives
   * agents a `$HIVE_NODE` they can invoke directly (running the Electron binary
   * WITHOUT the env var would launch a second app window, not a script).
   *
   * Rewritten on every bootstrap, so an app update/move re-bakes execPath.
   */
  private nodeLauncherPath(): string | null {
    const root = this.root();
    if (!root) return null;
    return join(root, 'bin', process.platform === 'win32' ? 'hive-node.cmd' : 'hive-node');
  }

  /** Write the launcher described above. Best-effort: on failure callers fall
   *  back to bare `node`, i.e. exactly the pre-fix behavior. */
  private writeNodeLauncher(): void {
    const p = this.nodeLauncherPath();
    if (!p) return;
    try {
      writeFileSync(p, this.nodeLauncherContent(), 'utf8');
      if (process.platform !== 'win32') chmodSync(p, 0o755);
    } catch (e) {
      console.error('[hive] writeNodeLauncher failed:', e);
    }
  }

  private nodeLauncherContent(): string {
    const runtimeNode = join(this.runtimeBinDir() ?? '', process.platform === 'win32' ? 'node.cmd' : 'node');
    return nodeLauncherScript(process.execPath, process.platform, runtimeNode);
  }

  private memoryShimSource(): string {
    return join(__dirname, '../../resources/hive-memory.cjs');
  }

  private runtimeNodeContent(): string {
    return `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${process.execPath}" "$@"\n`;
  }

  /** The helpers agents run from `<root>/bin`, with the bytes this app installs for each, so a
   *  canary can READ them and spot a stale, altered or missing copy. Nothing here runs them. */
  installedHelpers(): Array<{ name: string; path: string; expected: string; sourceMtimeMs?: number }> {
    const root = this.root();
    if (!root || process.platform === 'win32') return [];
    const out: Array<{ name: string; path: string; expected: string; sourceMtimeMs?: number }> = [];
    try {
      const source = this.memoryShimSource();
      out.push({ name: 'hive-memory', path: join(root, 'bin', 'hive-memory'), expected: readFileSync(source, 'utf8'), sourceMtimeMs: statSync(source).mtimeMs });
    } catch { /* no bundled shim to compare with */ }
    out.push({ name: 'hive-node', path: join(root, 'bin', 'hive-node'), expected: this.nodeLauncherContent() });
    out.push({ name: 'runtime-node', path: join(root, 'bin', 'runtime', 'node'), expected: this.runtimeNodeContent() });
    out.push({ name: 'hive', path: join(root, 'bin', 'hive'), expected: this.hiveCliLauncherContent(root) });
    return out;
  }

  /** The `hive` command bundle (src/core/hiveCliMain.ts), built next to the main bundle. */
  private hiveCliBundlePath(): string {
    return join(__dirname, 'hiveCli.js');
  }

  /** `<root>/bin/hive`: runs the hive command bundle through the hive-node launcher, so it works
   *  whatever node is on the caller's PATH, and defaults HIVE_ROOT to this hive. The paths are
   *  single-quoted, so a space, quote, `$` or backtick in them is taken literally by sh. */
  private hiveCliLauncherContent(root: string): string {
    return [
      '#!/bin/sh',
      `if [ -z "\${HIVE_ROOT:-}" ]; then HIVE_ROOT=${shSingleQuote(root)}; fi`,
      'export HIVE_ROOT',
      `exec ${shSingleQuote(join(root, 'bin', 'hive-node'))} ${shSingleQuote(this.hiveCliBundlePath())} "$@"`,
      ''
    ].join('\n');
  }

  /** Installs `<root>/bin/hive`, the command agents use to edit tasks.json under its lock instead of
   *  editing the file directly. POSIX only: it is a sh script. Best-effort, like the other helpers.
   *
   *  Agents can write `<root>/bin`, so bin/hive may be a symlink one planted. Writing to that name
   *  would overwrite the file it points to and make it executable, so the launcher is written to a
   *  new file (created exclusively, which never follows a link) and renamed over the name: the
   *  rename replaces a link itself, not its target. */
  private writeHiveCliLauncher(): void {
    const root = this.root();
    if (!root || process.platform === 'win32') return;
    const target = join(root, 'bin', 'hive');
    const tmp = join(root, 'bin', `.hive.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
    try {
      const fd = openSync(tmp, 'wx', 0o755);
      try {
        writeSync(fd, this.hiveCliLauncherContent(root));
        fchmodSync(fd, 0o755);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, target);
    } catch (e) {
      try { unlinkSync(tmp); } catch { /* never created, or already renamed */ }
      console.error('[hive] writeHiveCliLauncher failed:', e);
    }
  }

  private writeMemoryShim(): void {
    const root = this.root();
    if (!root) return;
    try {
      const source = this.memoryShimSource();
      const target = join(root, 'bin', process.platform === 'win32' ? 'hive-memory.cjs' : 'hive-memory');
      writeFileSync(target, readFileSync(source, 'utf8'), 'utf8');
      if (process.platform !== 'win32') chmodSync(target, 0o755);
    } catch (e) { console.error('[hive] writeMemoryShim failed:', e); }
  }

  /** The launcher path if it is actually on disk, else null (→ callers fall back
   *  to bare `node`, i.e. exactly the pre-fix behavior — never worse than before). */
  private nodeLauncher(): string | null {
    const p = this.nodeLauncherPath();
    return p && existsSync(p) ? p : null;
  }

  /** The ABSOLUTE bundled-node command to BAKE into any text an agent is expected
   *  to run (`<launcher> <script> …`), falling back to bare `node`.
   *
   *  Exactly the value of the agent's `HIVE_NODE` env var — but agent-facing text
   *  must never spell it as `$HIVE_NODE`: that is POSIX shell syntax. A Windows
   *  agent runs its commands through cmd.exe/PowerShell, where `$HIVE_NODE`
   *  expands to NOTHING (cmd) or to an undefined variable (PowerShell), so every
   *  such instruction is dead on arrival there. The absolute path is correct on
   *  every platform and needs no expansion at all. */
  nodeCommand(): string {
    return this.nodeLauncher() ?? 'node';
  }

  /**
   * `<root>/bin/runtime` — the same bundled-node trick as `hive-node`, but the
   * wrapper is NAMED `node`, so anything that resolves `node` off PATH finds one.
   *
   * `hive-node` only covers commands WE generate. It does nothing for node that
   * the agent's own work needs at runtime: an MCP server declared as
   * `node ./server.js`, a provider CLI that shells out to node, a `.cjs` helper an
   * agent wrote itself. On a machine with no system node those all die with 127
   * exactly like the hooks did.
   *
   * This dir is APPENDED to the agent's PATH (see pty.spawn), never prepended: a
   * user who has their own node keeps their own version — we are strictly the
   * fallback. Prepending would silently swap every agent's node for Electron's
   * (20.18.1 as of Electron 32.3.3) underneath the user's own projects.
   *
   * NOTE: `node` only — deliberately no `npm`/`npx`. Electron bundles the Node
   * RUNTIME, not the npm CLI (which is ~12MB of JS we do not ship), so an `npm`
   * wrapper here could only be a stub that fails confusingly. A missing `npm` is
   * the honest signal; the install ladder (main/cliInstall.ts) detects it and
   * installs a REAL system Node — which brings npm with it. This shim is only the
   * last resort for when that install could not run (offline, or a platform with
   * no official installer).
   */
  runtimeBinDir(): string | null {
    const root = this.root();
    return root ? join(root, 'bin', 'runtime') : null;
  }

  /** Write the `node` shim described above. Best-effort: on failure the dir is
   *  simply absent from PATH and behavior is exactly as before. */
  private writeRuntimeShims(): void {
    const dir = this.runtimeBinDir();
    if (!dir) return;
    try {
      mkdirSync(dir, { recursive: true });
      if (process.platform === 'win32') {
        writeFileSync(
          join(dir, 'node.cmd'),
          `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n"${process.execPath}" %*\r\n`,
          'utf8'
        );
      } else {
        const p = join(dir, 'node');
        writeFileSync(p, this.runtimeNodeContent(), 'utf8');
        chmodSync(p, 0o755);
      }
    } catch (e) {
      console.error('[hive] writeRuntimeShims failed:', e);
    }
  }

  /** Build a hook command string that runs `script` under the guaranteed node,
   *  DOUBLE-QUOTED (safe for paths with spaces). */
  private nodeRun(script: string, ...args: string[]): string {
    const launcher = this.nodeLauncher();
    return [launcher ? `"${launcher}"` : 'node', `"${script}"`, ...args].join(' ');
  }

  /** Same, but UNQUOTED — only for configs or platforms that cannot preserve
   *  embedded quotes. POSIX JSON hook configs must use nodeRun() because the
   *  user-selected hive path may legitimately contain spaces. */
  private nodeRunUnquoted(script: string, ...args: string[]): string {
    return [this.nodeLauncher() ?? 'node', script, ...args].join(' ');
  }

  /** One proxy sidecar per live proxy-tier agent, keyed by agentId. Spawned in
   *  ensureAgent, killed on PTY exit / removeAgent / app quit (index.ts) — so a
   *  dead agent never leaks an orphan loopback listener. */
  private proxyChildren = new Map<string, ChildProcess>();

  // — bootstrap —

  /** Create the hive skeleton + git repo if missing. Idempotent. */
  ensureHive(): void {
    const root = this.root();
    if (!root) return;
    mkdirSync(join(root, 'agents'), { recursive: true });

    for (const { filename, contents } of GENERATED_HIVE_DOCS) {
      const path = join(root, filename);
      if (!existsSync(path)) writeFileSync(path, contents, 'utf8');
    }

    const registry = join(root, 'registry.json');
    if (!existsSync(registry) && !this.hiveIsEstablished()) {
      this.writeJson(registry, { godId: null, agents: {} } as Registry);
    }
    const userCodexHome = join(homedir(), '.codex');
    for (const [id, agent] of Object.entries(this.registry().agents)) {
      const codexHome = codexSeatHome(join(root, 'agents', id), id);
      // A real folder only: existsSync follows a link, and a home that is a link is never written through.
      const isHome = lstatSync(codexHome, { throwIfNoEntry: false });
      if (agent.provider === 'codex' && isHome?.isDirectory()) {
        // Best-effort here: the agent's own next spawn refuses, naming the problem.
        try { this.exposeCodexDataDirs(codexHome, userCodexHome, id); }
        catch (e) { console.error(`[hive] exposeCodexDataDirs(${id}) failed:`, e); }
      }
    }
    const board = join(root, 'board.md');
    if (!existsSync(board)) {
      writeFileSync(board, '# Hive board\n\n_Shared plans live here. The god agent is the scribe._\n', 'utf8');
    }
    const tasks = join(root, 'tasks.json');
    if (!existsSync(tasks)) this.writeJson(tasks, { tasks: [] });
    const log = join(root, 'log.jsonl');
    if (!existsSync(log)) writeFileSync(log, '', 'utf8');

    // Keep the churny/ephemeral live files out of the hive git repo.
    const gitignore = join(root, '.gitignore');
    // `crashes/` holds raw PTY output from abnormal agent exits. It is
    // DELIBERATELY ignored: that output is whatever the provider printed, which
    // can include tokens, paths and prompt fragments, and the hive repo is
    // committed on every change — a secret written there would be permanent.
    // log.jsonl gets the structured, non-sensitive fields; the dump stays local.
    // `usage/`: the owner's usage log lives in the app's data folder, not here;
    // ignored anyway so a stray usage file can never enter the hive's history.
    // AGENT_ALLOWLIST_IGNORE_LINES: inside an agent's folder only its memory, identity and ignore file are hive state.
    // `.git.set-aside-*/`: a git folder found in the hive after its repository moved to the app data folder (hiveGitDir.ts).
    // `tasks.json.lock*`, `.tasks.json.tmp-*`, `.tasks.json.lock.tmp-*`: the task ledger's lock, a lock set aside
    // while being broken, and the temporary files a writer renames or links into place (taskLedgerFile.ts). Each
    // lives for milliseconds, but a commit can land while another process holds the lock, and a writer that dies
    // leaves its temporary copy of the whole ledger behind.
    // `cost-ledger.jsonl.lock*`, `.cost-ledger.jsonl.lock.tmp-*`: the same lock (fileLock.ts) around each cost row,
    // a headless run's or the app's (costLedgerFile.ts), its set-aside copies and its temporary record.
    const want = ['fleet.json', 'hooks.sock', 'cost-ledger.jsonl', 'crashes/', '.DS_Store', 'usage/', ...AGENT_ALLOWLIST_IGNORE_LINES, `${SET_ASIDE_PREFIX}*/`,
      'tasks.json.lock', 'tasks.json.lock.stale-*', '.tasks.json.tmp-*', '.tasks.json.lock.tmp-*',
      'cost-ledger.jsonl.lock', 'cost-ledger.jsonl.lock.stale-*', '.cost-ledger.jsonl.lock.tmp-*'];
    // Missing rules are appended after the file's bytes, which stay as they are (an owner's blank lines and comments
    // included), in the file's own line ending; a rule on a CRLF line is already there.
    let text = '';
    if (existsSync(gitignore)) { try { text = readFileSync(gitignore, 'utf8'); } catch { text = ''; } }
    const lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
    const missing = want.filter((w) => !lines.includes(w));
    if (missing.length) {
      const eol = text.includes('\r\n') ? '\r\n' : '\n';
      const lead = text && !text.endsWith('\n') ? eol : '';
      writeFileSync(gitignore, `${text}${lead}${missing.join(eol)}${eol}`, 'utf8');
    }

    // The hook shim: a dumb pipe between a `claude` hook and our UDS. Refreshed
    // on every bootstrap so it tracks code changes.
    mkdirSync(join(root, 'bin'), { recursive: true });
    writeFileSync(this.shimPath()!, HOOK_SHIM, 'utf8');
    // Older builds also wrote the proxy-bridge sidecar here. A copy left behind is
    // inert (the bridge runs only from the app's resources) and is deliberately
    // not removed: an agent can redirect any path under the hive, so deleting
    // through it could remove a file elsewhere.
    // The bundled-node launcher every shim above is invoked through — MUST be
    // written before any hook installer runs (they probe for it).
    this.writeNodeLauncher();
    this.writeMemoryShim();
    this.writeHiveCliLauncher();
    // …and the PATH-visible `node` fallback for the agent's OWN subprocesses.
    this.writeRuntimeShims();

    refreshMineIgnoresOnce(this, root, (dir) => { ensureMineIgnore(dir); sweepInboxLeftovers(join(dir, 'inbox')); });
    if (!this._gitCommitsDisabled && !this.repoPresent(root)) {
      // Created by the first commit, in the background like every other hive git: see commitNow.
      this.uncreatedRepos.add(root);
      this.commit('hive: init');
    }
  }

  /** Deliberately replace generated hive docs with the bundled versions. */
  refreshGeneratedDocs(): void {
    const root = this.root();
    if (!root) return;
    for (const { filename, contents } of GENERATED_HIVE_DOCS) {
      writeFileSync(join(root, filename), contents, 'utf8');
    }
  }

  /** Validate an agent's cwd the way a spawn does — it must be an ABSOLUTE path
   *  that exists as a directory. Surfaced as `cwdValid` on the registry entry so
   *  the roster reliably exposes whether a worker's working directory is usable.
   *  Best-effort; never throws (a stat error degrades to invalid). */
  private cwdValidity(cwd: string | undefined): { valid: boolean; issue: string | null } {
    if (!cwd || typeof cwd !== 'string') return { valid: false, issue: 'missing' };
    // Defense-in-depth: a `~/…` cwd from an older registry entry (written before
    // ingestion-time expansion) would read as 'not-absolute' forever. Expand first
    // so the roster reports the truth about the directory the spawn would use.
    cwd = expandTilde(cwd);
    if (!isAbsolute(cwd)) return { valid: false, issue: 'not-absolute' };
    try {
      return statSync(cwd).isDirectory()
        ? { valid: true, issue: null }
        : { valid: false, issue: 'not-a-directory' };
    } catch {
      return { valid: false, issue: 'missing-dir' };
    }
  }

  /**
   * Ensure an agent's workspace + registry entry, returning the spawn injection
   * (provider-specific args + env) that makes the process hive-aware.
   */
  async ensureAgent(
    meta: AgentMeta,
    opts: {
      semanticMemory?: boolean;
      knowledgeGraph?: boolean;
      /** ABSOLUTE path to the Knowledge-Graph CLI (`knowledge.env().KG_CLI`), baked
       *  into the agent's prompt instead of a `$KG_CLI` shell reference — `$VAR` is
       *  POSIX-only and expands to nothing under cmd.exe/PowerShell, so the KG
       *  instructions were unusable on Windows. Optional: undefined degrades to the
       *  old env-var spelling. */
      kgCliPath?: string;
      theme?: 'light' | 'dark';
      /** Consent state for the default-MCP bundle (W3). Threaded from the live
       *  HarnessConfig by the caller; undefined → catalog defaults apply. */
      mcpDefaults?: { [id: string]: { enabled: boolean } };
      /** App-resources `skills/` source dir (W3). The bundled read-only skills are
       *  copied into the agent's `.claude/skills/` per spawn; undefined or missing
       *  is a no-op (tolerated until Kevin populates the resource dir). */
      skillsDir?: string;
      /** Extra directories the agent's sandbox may write (e.g. the shared
       *  MemPalace dir, which `mempalace` mutates). Absolute paths; ignored
       *  for providers without a sandbox. */
      extraWritableDirs?: string[];
      /** The launch the spawn will make: its command line and final environment (relocation variables only). */
      launch?: HookLaunch;
      /** This spawn's own id (the terminal's), under which the decision is kept for the late check. */
      spawnId?: string;
      /** Plugin names an agent keeps (Settings); every other plugin the owner has is off for the agent. */
      agentPlugins?: unknown;
      /** Launch Claude seats with `--setting-sources user`: no project or local settings files; and give Claude and Codex
       *  seats only the write roots their role needs (writeRoots.ts scopedRoots) instead of the whole hive (config scopedRoots). */
      scopedRoots?: boolean;
      /** The checkout this seat was started from, as the app recorded it (an isolated worker's origin, else its cwd when
       *  that is a git checkout). With scopedRoots, a Claude seat is given that repository's instructions. */
      repoCheckout?: string;
    } = {}
  ): Promise<SpawnInjection> {
    // One read for the whole operation. registry() reads a failure as an empty roster, and this would then replace the
    // file with this one agent. A missing file is only safe in a new hive, which has nothing to lose.
    let roster = this.root() ? this.readableRegistry() : null;
    if (this.root() && !roster && existsSync(join(this.root()!, 'registry.json'))) this.refuseRegistryWrite(meta.id);
    const refusal = newRosterIdRefusal(roster?.agents ?? {}, meta.id, meta.isGod === true);
    if (refusal) throw new RefusedRosterId(`Agent id ${shortTarget(meta.id)}: ${refusal}`);
    const root = this.root();
    if (!root) return { args: [], env: {} };
    this.ensureHive();
    roster = roster ?? this.readableRegistry();
    if (!roster) this.refuseRegistryWrite(meta.id);
    const asRead = JSON.stringify(roster);

    const dir = this.agentDir(meta.id);
    const scoped = opts.scopedRoots === true;
    // The shared folder every agent may write under scoped roots; the hive root itself is not theirs to create it in.
    if (scoped) mkdirSync(join(root, 'evidence'), { recursive: true });
    // The agent's own folder is granted, so it must be the real folder the app expects, before anything is written in it.
    if (scoped) this.refuseUntrustedOwnFolder(root, meta.id);
    // Both CLIs let a seat write its working folder whatever its roots say: for any seat but god, one that is the hive
    // root or holds it would be the whole hive.
    if (scoped && meta.isGod !== true && meta.cwd && cwdHoldsHive(root, expandTilde(meta.cwd))) {
      throw new ScopedRootsRefused(`${shortTarget(meta.id)} cannot start: its working folder is the hive folder or holds it; give it a working folder outside the hive`);
    }
    // Inside the hive, the only working folder a seat but god may have is its own folder: anywhere else (another agent's
    // folder, evidence/) the CLI would let it write a part of the hive its roots do not grant.
    if (scoped && meta.isGod !== true && meta.cwd && cwdOutsideOwnFolder(root, meta.id, expandTilde(meta.cwd))) {
      throw new ScopedRootsRefused(`${shortTarget(meta.id)} cannot start: its working folder is inside the hive but not in its own folder; give it a working folder in its own folder or outside the hive`);
    }
    // Claude merges the owner's user and managed settings into every seat: a write root there outside the seat's own
    // would be added to its sandbox whatever the seat's settings say.
    if (scoped && this.hookKind(meta) === 'claude') {
      const why = this.claudeSettingsExcess(meta, dir, root, opts.extraWritableDirs, opts.launch);
      if (why) throw new ScopedRootsRefused(`${shortTarget(meta.id)} cannot start: the owner's ${why} would widen it beyond its scoped roots`);
    }
    // A Claude seat's settings file must have a home outside the hive, decided before anything for it is created.
    if (isClaudeProvider(meta.provider ?? 'claude') && this.sockPath()) checkSeatSettingsTarget(this.seatSettingsPath(meta.id));
    // Before the agent's folder or registry entry exists: a refused spawn leaves nothing behind.
    const verdict = this.hookVerdict(meta, dir, root, opts.extraWritableDirs, opts.launch, !Object.hasOwn(roster.agents, meta.id), scoped);
    if (verdict) { verdict.dirCreated = !existsSync(dir); verdict.spawnId = opts.spawnId; verdict.provisioned = false; }
    // Keyed by this spawn, so two overlapping spawns of one agent never share a decision.
    const verdictKey = opts.spawnId ?? meta.id;
    if (verdict) this.hookVerdicts.set(verdictKey, verdict); else this.hookVerdicts.delete(verdictKey);
    // A scoped Claude or Codex spawn gets a token of its own: its hook calls are judged by this spawn's policy alone.
    const spawnToken = scoped && this.hookKind(meta) ? randomBytes(16).toString('hex') : null;
    const prevToken = this.spawnScopes.get(verdictKey)?.token;
    if (prevToken) this.spawnTokens.delete(prevToken);
    this.spawnScopes.set(verdictKey, {
      agentId: meta.id, scoped, isGod: meta.isGod === true, provider: meta.provider ?? 'claude', cwd: meta.cwd ? expandTilde(meta.cwd) : '',
      grants: [...(opts.extraWritableDirs ?? [])], env: { ...(opts.launch?.env ?? {}) }, ...(spawnToken ? { token: spawnToken } : {}),
    });
    if (spawnToken) this.spawnTokens.set(spawnToken, verdictKey);
    if (!this.hookKind(meta)) this.unconfinedStarting.set(verdictKey, { agentId: meta.id, provider: meta.provider ?? 'custom' });
    mkdirSync(join(dir, 'inbox', '.done'), { recursive: true });
    mkdirSync(join(dir, 'outbox', '.sent'), { recursive: true });
    // Again once it exists: a link made in its place since the check above is refused before anything is written in it.
    if (scoped) this.refuseUntrustedOwnFolder(root, meta.id);

    // Resolve role BEFORE writing identity.md. A restart passes the floor
    // roster's `description`, which can be a status caption ("on standby").
    // identity.md and registry.role are the durable job from the hire.
    const reg = roster;
    const prev = reg.agents[meta.id];
    // A refused spawn of an agent that already existed puts its row back as it was (rollbackSpawn).
    if (verdict && prev) verdict.prevRow = JSON.parse(JSON.stringify(prev)) as RegistryAgent;
    if (meta.cwd) meta = { ...meta, cwd: expandTilde(meta.cwd) };
    const role = preferredAgentRole(meta.role, prev?.role, !!meta.isGod);
    meta = { ...meta, role };

    const identity = join(dir, 'identity.md');
    writeFileSync(identity, this.identityText(meta), 'utf8'); // refresh on each spawn

    // W3 — bundled read-only skills: refresh the agent's .claude/skills/ from the
    // app-resources skills/ dir on every spawn (same policy as identity.md), so an
    // agent always rides with the shipped safe skill set. Tolerant: a missing or
    // partial source dir is a no-op (Kevin populates the resource dir in lp-manifest).
    if (opts.skillsDir) this.copyBundledSkills(opts.skillsDir, join(dir, '.claude', 'skills'));

    const memory = join(dir, 'memory.md');
    if (!existsSync(memory)) {
      writeFileSync(memory, `# Memory — ${meta.name} (${meta.id})\n\n_Append durable facts, decisions, and context below._\n`, 'utf8');
    }
    ensureMineIgnore(dir); // keep settings.json / cursor / messages out of mempalace's index
    const cursor = join(dir, 'cursor.json');
    if (!existsSync(cursor)) this.writeJson(cursor, { lastProcessed: null });

    // upsert registry — spread the PRIOR entry first so a respawn preserves
    // fields the spawn `meta` doesn't carry, above all `sessionId`. Without this,
    // ensureAgent (which runs before the resume lookup in the pty:spawn handler)
    // would wipe the recorded session id, so `lastSession()` returns undefined and
    // `--resume` is never attached — i.e. every restart starts a fresh thread.
    // Validate the working directory at the source so a bad value is visible on
    // the roster (cwdValid) rather than silently spawning into a nonexistent dir.
    // Store the EXPANDED cwd, never the raw `~/…` the user typed — the registry is
    // read by hooks, the roster and the worker watcher, none of which run a shell.
    const cwd = this.cwdValidity(meta.cwd);
    reg.agents[meta.id] = {
      ...prev,
      ...meta,
      // Which spawn wrote this row, so a late refusal of an older spawn never removes a newer one's row.
      ...(opts.spawnId ? { spawnId: opts.spawnId } : {}),
      capabilities: meta.capabilities ?? prev?.capabilities ?? [],
      role,
      status: 'idle',
      cwdValid: cwd.valid,
      // A (re)spawn always means a live terminal — clear any prior archived flag.
      archived: false,
      lastSeen: Date.now()
    };
    if (meta.isGod) reg.godId = meta.id;
    if (verdict?.prevRow) verdict.wroteRow = JSON.parse(JSON.stringify(reg.agents[meta.id])) as RegistryAgent;
    // The write replaces the whole file, so it must not replace a change made since the read above.
    if (JSON.stringify(this.readableRegistry()) !== asRead) this.refuseRegistryWrite(meta.id);
    this.atomicWriteJson(join(root, 'registry.json'), reg);
    // A refused spawn puts a pending archive back with the row (rollbackSpawn).
    if (verdict && verdict.prevRow && existsSync(join(dir, ARCHIVE_PENDING))) verdict.archivePending = true;
    rmSync(join(dir, ARCHIVE_PENDING), { force: true }); // running again, so an archive still waiting no longer applies

    this.appendLog({ kind: 'spawn', agentId: meta.id, name: meta.name, isGod: !!meta.isGod });
    // Only logs on an invalid cwd (rare) — not a per-spawn line, so no log spam.
    if (!cwd.valid) {
      this.appendLog({ kind: 'cwd_invalid', agentId: meta.id, cwd: meta.cwd, issue: cwd.issue });
    }
    this.commit(`hive: register ${meta.id}`);

    const env: Record<string, string> = {
      AGENT_ID: meta.id,
      AGENT_NAME: meta.name,
      HIVE_ROOT: root,
      AGENT_DIR: dir,
      // Scopes the hive-memory shim's recalls to this agent's own memories.
      HIVE_MEMORY_AGENT: meta.id
    };
    // Tells the hook shim this seat's file writes are checked: one it cannot get checked is refused, not allowed.
    if (scoped && this.hookKind(meta)) env.HIVE_SCOPED_ROOTS = '1';
    if (spawnToken) env.HIVE_SPAWN_TOKEN = spawnToken;
    // The bundled-node launcher, so an agent can run the hive's .cjs helpers (KG
    // CLI, Slack reply helper) even when `node` is not on its PATH. Invoking the
    // Electron binary directly would open a second app window, so this must stay
    // the wrapper path and never process.execPath.
    //
    // Kept as an env var for agent CONVENIENCE and for anything that reads it
    // programmatically — but agent-facing TEXT no longer references it by name:
    // `$HIVE_NODE` is POSIX-only syntax and expands to nothing under cmd.exe /
    // PowerShell, so every such instruction was dead on a Windows floor. Commands
    // we write for an agent to run bake `nodeCommand()`'s absolute path instead.
    env.HIVE_NODE = this.nodeCommand();
    // Generic light/dark hint for TUIs that paint their own background. The app
    // defaults to light but every agent CLI assumed a dark terminal, so Crush and
    // OpenCode looked pasted into a light window. COLORFGBG is the classic
    // "fg;bg" convention (rxvt/konsole) that lipgloss/termenv fall back to when
    // an OSC 11 query gets no answer. Claude Code gets the same hint through its
    // per-session settings.json (hookSettings); Crush and OpenCode through their
    // per-agent config dirs below. A running TUI does not re-read this: new
    // agents pick up the current theme, running ones keep the one they started with.
    if (opts.theme) env.COLORFGBG = opts.theme === 'dark' ? '15;0' : '0;15';

    const claudeProvider = isClaudeProvider(meta.provider ?? 'claude');

    // Non-hive-aware providers (for example Antigravity, Codex, Grok and Pi) don't
    // understand Claude Code's flags (no `--append-system-prompt`, no telemetry,
    // no `--settings`). Instead: (1) the hive identity+protocol rides in as the
    // session's INITIAL prompt — the closest thing to `--append-system-prompt`
    // these CLIs offer (after the first turn the session continues normally); and
    // (2) lifecycle hooks are wired via the preset's `hookBridge` below. Together
    // that makes a Gemini/Codex worker a full hive citizen — live status +
    // Stop→inbox-drain — without Claude installed at all.
    //
    // How the prompt rides in differs by CLI:
    //  - agy takes it under a flag (`agy -i "<prompt>"`) → push [flag, prompt].
    //  - codex/grok/pi take it POSITIONALLY (`codex|grok|pi "<prompt>"`) → push the
    //    bare prompt as a trailing arg (node-pty passes argv literally, so it
    //    arrives as one positional argument after codex's own flags).
    if (!isHiveAwareProvider(meta.provider)) {
      const preset = providerPreset(meta.provider ?? 'claude');
      const flag = preset.initialPromptFlag;
      const prompt = this.injectedPrompt(meta, dir, root, opts.semanticMemory ?? false, opts.knowledgeGraph ?? false, opts.kgCliPath);
      // agy, codex, and grok expose a Claude-style lifecycle-hook surface, so each
      // gets the SAME live status + Stop→inbox-drain Claude does — selected by the
      // preset's `hookBridge`. agy needs a translating shim (its hook stdin/stdout
      // shape differs from Claude's); codex reuses the Claude `cth-hook` shim
      // verbatim (its hook payload + response contract are already Claude-shaped)
      // and is isolated to a per-agent CODEX_HOME so the user's global Codex
      // configuration is never mutated. Both share the HIVE_SOCK wiring below.
      const preArgs: string[] = [];
      let degraded: string | undefined;
      // Dispatch on the structured bridge descriptor (the foundation's `bridgeOf`
      // derives {kind:'hooks'} from the legacy `hookBridge` for agy/codex, and
      // returns the explicit {kind:'proxy'} for qwen). Two ways a hookless CLI
      // becomes a hive citizen:
      //   - 'hooks' → install a config-file hook shim (agy translator / codex verbatim).
      //   - 'proxy' → spawn a loopback reverse-proxy sidecar that observes the CLI's
      //               LLM traffic and SYNTHESIZES the same HIVE_SOCK payloads.
      const desc = bridgeOf(meta.provider);
      const sock = this.sockPath();
      if (desc && sock) {
        env.HIVE_SOCK = sock;
        // Outside the try below, which logs and carries on: a hook runtime that cannot be staged,
        // verified or kept out of this agent's reach fails the spawn.
        if (desc.kind === 'hooks' && desc.shim === 'codex') {
        }
        try {
          if (desc.kind === 'hooks') {
            if (desc.shim === 'agy') this.installAgyHooks();
            else if (desc.shim === 'codex') {
              // Auto mode keeps codex's OS sandbox (`-a never -s workspace-write`,
              // agentProvider.ts). workspace-write only covers cwd, so the agent
              // folder (inbox/.done, memory.md, outbox) and the shared hive root
              // (research deliverables, the board for god) are added as extra
              // writable roots. Harmless outside auto mode. They go to BOTH places
              // Codex reads them: config.toml, which is all an app server attached
              // with --remote honours, and --add-dir for a local TUI
              // (withCodexRemoteArgs drops it when --remote is added).
              const writableRoots = this.sandboxWritableDirs(meta, dir, root, opts.extraWritableDirs, scoped);
              env.CODEX_HOME = this.installCodexHooks(dir, meta.cwd, meta.id, writableRoots, scoped);
              this.codexHookInventory(meta.id, env.CODEX_HOME);
              // Codex runs a hook only once its exact hash is trusted. The spawn
              // seeds that trust for the generated hooks alone (codexHookTrust.ts)
              // and refuses to start if anything else would need it. There is no
              // bypass flag: it would also run a hook planted in a project layer.
              for (const d of writableRoots) preArgs.push('--add-dir', d);
            }
            else if (desc.shim === 'pi') {
              // Pi (earendil-works) has a rich pi.on(event) lifecycle. We drop a
              // bundled extension into a PER-AGENT PI_CODING_AGENT_DIR (so the user's
              // global ~/.pi is never touched) that posts cth-hook-shaped payloads to
              // HIVE_SOCK on tool_call/agent_end and auto-approves tools when the floor
              // is in auto mode. HIVE_AUTO_APPROVE (set in spawnAgentCore from
              // config.autoMode) gates the auto-allow — Pam guardrail #5.
              // LIVE-UNVERIFIED: the exact extension API surface needs BYOK keys to
              // prove; the renderer idle inbox-wake nudge is the guaranteed drain.
              env.PI_CODING_AGENT_DIR = this.installPiHooks(dir);
            }
            else if (desc.shim === 'opencode') {
              // OpenCode (anomalyco/opencode) has no Claude-shaped Stop hook, but its
              // plugin API exposes a real session.idle event (god Decision 1). We drop
              // a bundled plugin into a PER-AGENT OPENCODE config dir that posts
              // HIVE_SOCK payloads on tool.execute.before/after + session.idle — the
              // same Stop→drain semantics, provider-agnostic, no traffic interception.
              // LIVE-UNVERIFIED (plugin auto-load + session.idle firing); the renderer
              // idle inbox-wake nudge is the guaranteed drain fallback.
              env.OPENCODE_CONFIG_DIR = this.installOpenCodePlugin(dir, opts.theme);
            }
            else if (desc.shim === 'gemini') {
              // Point only this worker at a per-agent system settings file so
              // the bridge is trusted and ~/.gemini/settings.json stays untouched.
              env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = this.installGeminiHooks(dir);
            }
            else if (desc.shim === 'grok') this.installGrokHooks();
          } else if (desc.kind === 'proxy') {
            // Stable per-spawn session id, stamped on every synthesized payload so
            // recordSession (registry resume key) and the cost ledger persist.
            const spawnTs = String(Date.now());
            const sessionId = `proxy-${meta.id}-${createHash('sha1').update(root + meta.id + spawnTs).digest('hex').slice(0, 12)}`;
            env.HIVE_PROXY_SESSION = sessionId;
            // The CLI normally reads its upstream base URL from `baseUrlEnv`; capture
            // the user's configured value as the sidecar's UPSTREAM, then point the
            // CLI at the loopback proxy instead. Fall back to the cloud default if
            // the user hasn't set one.
            const upstream = process.env[desc.baseUrlEnv]
              || (desc.api === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1');
            // A loopback bind on port 0 fails only transiently (a busy moment, a
            // slow sidecar start past the 4s ceiling), so try a few times before
            // giving up: without this ONE bad moment at spawn cost the agent its
            // hive events for the whole session.
            const port = await this.startProxyBridgeWithRetry(meta.id, { sock, sessionId, api: desc.api, upstream });
            // Only redirect the CLI through the proxy if the sidecar actually bound a
            // port. On failure leave routing untouched → the CLI talks to its real
            // upstream directly (degraded: no synthesized hive events, but it still
            // runs). Deliberate degradation is fine; SILENT degradation is not, so
            // the failure goes to log.jsonl, the renderer and the spawn result.
            if (port > 0) {
              const loopback = `http://127.0.0.1:${port}`;
              if (meta.provider === 'crush') {
                // Crush has NO base-URL env override, so the generic env-rewrite is a
                // no-op for it. Route it instead via a per-agent CRUSH_GLOBAL_CONFIG
                // whose chosen provider's base_url points at the loopback proxy
                // (installCrushConfig — sibling of installCodexHooks). `upstream`
                // (captured above from the inert sentinel env or cloud default) is the
                // proxy's real target. Per-agent CRUSH_GLOBAL_DATA isolates session
                // state from the user's global ~/.config/crush.
                const crush = this.installCrushConfig(dir, loopback, desc.api, opts.theme);
                env.CRUSH_GLOBAL_CONFIG = dir;
                env.CRUSH_GLOBAL_DATA = crush.data;
              } else {
                env[desc.baseUrlEnv] = loopback;
              }
            }
            else {
              degraded = `${meta.name} is running without hive events: its proxy bridge did not bind after ${PROXY_BIND_ATTEMPTS} attempts. Live status, cost and inbox wake will not work for this session. Respawn the agent to try again.`;
              console.error(`[hive] proxy bridge for ${meta.id} did not bind — spawning without hive events`);
              this.appendLog({ kind: 'proxy-degraded', agentId: meta.id, name: meta.name, provider: meta.provider, attempts: PROXY_BIND_ATTEMPTS });
              this.emit?.('hive:degraded', { agentId: meta.id, name: meta.name, reason: 'proxy-bind', message: degraded });
            }
          }
        } catch (e) {
          // A Codex home that its own sandbox could write is not a degraded
          // bridge, it is a spawn that must not happen.
          if (e instanceof HookRuntimeUnavailable || e instanceof CodexHomeRefused) throw e;
          console.error(`[hive] install ${desc.kind} bridge failed:`, e);
        }
      }
      // Inject the protocol text whichever way the CLI accepts it.
      // type-into-tui (Crush): the bare TUI reads a positional as a Cobra subcommand
      // → `Unknown command`. So DROP the positional and hand the protocol back as
      // seedPrompt; the renderer types it into the TUI after boot (ondev-b).
      const deg = degraded ? { degraded } : {};
      if (preset.seedDelivery === 'type-into-tui') return { args: [...preArgs], env, seedPrompt: prompt, ...deg };
      // Providers with no declared seed strategy intentionally spawn bare. Inbox-capable
      // non-hive-aware presets are guarded by the provider contract tests.
      if (flag) return { args: [...preArgs, flag, prompt], env, ...deg };
      if (preset.positionalInitialPrompt) {
        this.initialPrompts.set(meta.id, prompt);
        return { args: [...preArgs, prompt], env, ...deg };
      }
      return { args: preArgs, env, ...deg };
    }

    // Stage 7A — first-party Claude Code telemetry → the embedded loopback OTLP
    // collector (telemetry.ts). Pure env, no --settings change. Only injected
    // for Claude Code once the collector is up (otelEndpoint set), so telemetry-
    // off installs and non-Claude providers spawn exactly as before.
    if (claudeProvider && this._otelEndpoint) {
      env.CLAUDE_CODE_ENABLE_TELEMETRY = '1';
      env.OTEL_METRICS_EXPORTER = 'otlp';
      env.OTEL_LOGS_EXPORTER = 'otlp';
      env.OTEL_EXPORTER_OTLP_PROTOCOL = 'http/json';
      env.OTEL_EXPORTER_OTLP_ENDPOINT = this._otelEndpoint;
      env.OTEL_METRIC_EXPORT_INTERVAL = '5000'; // 5s — near-live without spamming
      env.OTEL_LOGS_EXPORT_INTERVAL = '2000';
      env.OTEL_RESOURCE_ATTRIBUTES = `agent.id=${meta.id},agent.name=${meta.name}`;
    }
    const args: string[] = [];
    if (!claudeProvider) return { args, env };

    // With scopedRoots the seat does not load the repository's CLAUDE.md or rules itself, so the app passes them.
    const repoText = opts.scopedRoots === true && opts.repoCheckout && isAbsolute(opts.repoCheckout)
      ? this.repoInstructionsText(meta, dir, root, opts.repoCheckout, verdict, opts.extraWritableDirs, opts.launch) : '';
    args.push('--append-system-prompt', this.injectedPrompt(meta, dir, root, opts.semanticMemory ?? false, opts.knowledgeGraph ?? false, opts.kgCliPath) + repoText);

    // Phase 1 — autonomy: attach lifecycle hooks via --settings (no edits to the
    // user's repo) so the agent reports activity and drains its inbox on Stop.
    const sock = this.sockPath();
    if (sock) {
      const writable = this.sandboxWritableDirs(meta, dir, root, opts.extraWritableDirs, scoped);
      const rt = verdict?.rt ?? null;
      env.HIVE_SOCK = sock;
      // Written from what the app holds, to the app's own folder: the in-tree agents/<id>/settings.json is never opened.
      const generated = this.hookSettings(rt ? hookCommandFor(rt, true) : null, meta.cwd, opts.mcpDefaults, opts.theme, writable, agentEnabledPlugins(knownPluginIds(claudeUserDir()), agentPluginList(opts.agentPlugins, (why) => { if (this.pluginSettingLogged.has(meta.id)) return; this.pluginSettingLogged.add(meta.id); this.appendLog({ kind: 'agent-plugins-setting', agentId: meta.id, why }); })), scoped);
      const settingsPath = writeSeatSettings(this.seatSettingsDir, root, meta.id, JSON.stringify(generated, null, 2));
      args.push('--settings', settingsPath);
      const dropped = opts.scopedRoots === true;
      if (dropped) args.push('--setting-sources', CLAUDE_USER_SOURCES);
      this.usage({ kind: 'settings-sources', agentId: meta.id, provider: 'claude', projectFiles: projectSettingsCount(meta.cwd), dropped });
      this.claudeHookInventory(meta.id, generated, meta.cwd, dropped);
    }
    return { args, env };
  }

  /** Update the durable job string (hire role) without respawning. Refreshes
   *  registry.json + identity.md so the floor editor and the hive stay aligned. */
  patchAgentRole(id: string, role: string): { ok: boolean; error?: string } {
    const root = this.root();
    if (!root) return { ok: false, error: 'hive disabled' };
    const next = role.trim();
    if (!next) return { ok: false, error: 'empty role' };
    try {
      const owner = this.checkAgentId(id);
      const reg = this.registry();
      const agent = reg.agents[owner];
      if (agent.role === next) return { ok: true };
      agent.role = next;
      agent.lastSeen = Date.now();
      this.writeJson(join(root, 'registry.json'), reg);
      writeFileSync(join(this.agentDir(owner), 'identity.md'), this.identityText(agent), 'utf8');
      this.appendLog({ kind: 'role', agentId: owner, role: next });
      this.commit(`hive: role ${owner}`);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * Flip an agent's archived flag and persist the registry. Closing a terminal
   * tab archives the agent (retained + flagged, NOT deleted); a (re)spawn clears
   * it. No-op if the agent isn't registered or the flag is already set the way
   * asked. Best-effort — never throws, so a dying PTY/kill handler can't crash.
   */
  setArchived(id: string, archived: boolean): void {
    // An archived agent takes no mid-turn mail line, so it keeps no summary.
    if (archived) this.pendingMail.clear(id);
    const root = this.root();
    if (!root) return;
    try {
      // One read decides, and the file must still match it just before the write replaces it. If either fails this cannot
      // be recorded yet, and a roster entry still reading as live would go on taking work. The marker names only the
      // folder it is in, and an agent able to forge one could as easily edit the registry.
      const reg = this.readableRegistry();
      const asRead = JSON.stringify(reg);
      const agent = reg?.agents[id];
      if (reg && (!agent || agent.archived === archived)) return;
      if (reg && agent) {
        agent.archived = archived;
        agent.lastSeen = Date.now();
      }
      if (!reg || JSON.stringify(this.readableRegistry()) !== asRead) {
        if (archived && hasExactFolder(this.agentsDir(), id)) {
          writeFileSync(join(this.agentDir(id), ARCHIVE_PENDING), '');
          this.appendLog({ kind: 'archive-pending', agentId: isFolderName(id) ? id : shortTarget(id) });
        }
        return;
      }
      this.atomicWriteJson(join(root, 'registry.json'), reg);
      this.appendLog({ kind: 'archive', agentId: id, archived });
      this.commit(`hive: ${archived ? 'archive' : 'unarchive'} ${id}`);
    } catch { /* best-effort — never crash a lifecycle handler */ }
  }

  /**
   * Move every unread message in an agent's inbox to inbox/.done — the agent has
   * finished with the whole mailbox (an ephemeral worker that signaled done), so
   * nothing left in it is pending any more. Workers rarely file their own work
   * order before signaling done, and a worker id is reused on every re-hire of
   * the same name (`worker-<request name>`), so without this each new incarnation
   * boots into its predecessors' stale orders: it is told to "work everything
   * still pending", spends its first turns re-triaging tasks its memory says are
   * finished, and the inbox-wake watchdog reads the oldest of those as mail that
   * has been unanswered for days.
   *
   * Only mail that was already there when the worker signaled done is finished
   * with: `before` is that signal's timestamp, and a message created after it
   * (a follow-up question from god that crossed the worker's done) is left in
   * place, still pending, for whoever picks the mailbox up next. Without the
   * cut-off such a message was filed as read and nobody ever saw it. Messages
   * whose `created_at` is unreadable fall back to the file's mtime.
   *
   * Returns what happened — how many were filed, how many were kept, and the
   * filed messages that asked for something (`request` / `query`), so the
   * caller can tell their sender that no answer is coming. Best-effort — never
   * throws, so the release path that calls it can't be crashed by a
   * half-written file.
   */
  settleInbox(id: string, before = Number.POSITIVE_INFINITY): SettledInbox {
    const out: SettledInbox = { moved: 0, kept: 0, unanswered: [] };
    const root = this.root();
    if (!root) return out;
    const owner = this.callerDir(id);
    if (owner === null) return out;
    const inbox = join(owner, 'inbox');
    if (!existsSync(inbox)) return out;
    let files: string[];
    try { files = readdirSync(inbox).filter((f) => f.endsWith('.json')); } catch { return out; }
    if (files.length === 0) return out;
    const done = join(inbox, '.done');
    try { mkdirSync(done, { recursive: true }); } catch { return out; }
    for (const f of files) {
      const fp = join(inbox, f);
      let msg: Partial<HiveMessage> = {};
      try { msg = JSON.parse(readFileSync(fp, 'utf8')) as Partial<HiveMessage>; } catch { /* half-written: file it by mtime */ }
      let at = Date.parse(msg.created_at ?? '');
      if (!Number.isFinite(at)) { try { at = statSync(fp).mtimeMs; } catch { at = 0; } }
      if (at > before) { out.kept++; continue; }
      // A rename that fails (EPERM on a file another process holds) leaves the
      // message where it was — still pending, exactly the pre-settle state.
      try { moveWithoutReplacing(fp, done, (n) => (n === 0 ? f : `${n}-${f}`)); out.moved++; } catch { continue; }
      if (msg.act === 'request' || msg.act === 'query') {
        out.unanswered.push({
          id: msg.id ?? f, act: msg.act, from: msg.from ?? 'unknown', subject: msg.subject ?? '',
          conversation: msg.conversation ?? ''
        });
      }
    }
    if (out.moved > 0) {
      try {
        this.appendLog({ kind: 'inbox-settled', agentId: id, count: out.moved });
        this.commit(`hive: settle inbox of ${id} (${out.moved} unread)`);
      } catch { /* best-effort */ }
    }
    return out;
  }

  /**
   * Change an agent's display name without changing its durable identity.
   * The registry key, agent directory, session id, and every mailbox path remain
   * keyed by `id`; only the human-facing name is updated.
   *
   * `fleet.json` is patched in the same operation so god's next prompt receives
   * the new name immediately rather than waiting for the periodic fleet refresh.
   */
  /**
   * Put an agent on hold, or take it off, and tell Michael immediately.
   *
   * `fleet.json` is patched in the same operation for the same reason
   * `renameAgent` does it: god's roster is injected from that file on its next
   * prompt, and waiting up to 8s for the periodic refresh means one more
   * dispatch can still land on someone the human has just claimed.
   */
  setAgentHold(id: string, hold: boolean): { ok: boolean; onHold?: boolean; error?: string } {
    const root = this.root();
    if (!root) return { ok: false, error: 'hive disabled (no harnessHome)' };
    try {
      const reg = this.registry();
      const agent = reg.agents[id];
      if (!agent) return { ok: false, error: 'Agent not found' };
      if (!!agent.onHold === hold) return { ok: true, onHold: hold };

      agent.onHold = hold;
      this.writeJson(join(root, 'registry.json'), reg);

      const fleetPath = join(root, 'fleet.json');
      if (existsSync(fleetPath)) {
        try {
          const fleet = this.readJson<{ agents?: Array<{ id?: string; onHold?: boolean }> }>(fleetPath, {});
          if (Array.isArray(fleet.agents)) {
            const row = fleet.agents.find((candidate) => candidate.id === id);
            if (row) { row.onHold = hold; this.writeJson(fleetPath, fleet); }
          }
        } catch { /* fleet is a cache — the registry above is the record */ }
      }
      this.appendLog({ kind: 'agent-hold', id, onHold: hold });
      return { ok: true, onHold: hold };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  renameAgent(id: string, name: string): { ok: boolean; name?: string; error?: string } {
    const root = this.root();
    if (!root) return { ok: false, error: 'hive disabled (no harnessHome)' };

    const nextName = name.trim();
    if (!nextName) return { ok: false, error: 'Name is required' };

    try {
      const reg = this.registry();
      const agent = reg.agents[id];
      if (!agent) return { ok: false, error: 'Agent not found' };
      if (agent.name === nextName) return { ok: true, name: nextName };

      const previousName = agent.name;
      agent.name = nextName;
      this.writeJson(join(root, 'registry.json'), reg);

      // fleet.json is ephemeral and may not exist yet. When it does, keep its
      // display name in lockstep with the registry so rosterContext() is fresh.
      const fleetPath = join(root, 'fleet.json');
      if (existsSync(fleetPath)) {
        try {
          const fleet = this.readJson<{ agents?: Array<{ id?: string; name?: string }> }>(fleetPath, {});
          if (Array.isArray(fleet.agents)) {
            const row = fleet.agents.find((candidate) => candidate.id === id);
            if (row) {
              row.name = nextName;
              this.writeJson(fleetPath, fleet);
            }
          }
        } catch { /* periodic snapshot will repair a malformed/stale fleet file */ }
      }

      this.appendLog({ kind: 'rename', agentId: id, previousName, name: nextName });
      this.commit(`hive: rename ${id}`);
      return { ok: true, name: nextName };
    } catch {
      return { ok: false, error: 'Could not rename agent' };
    }
  }

  /**
   * Persist the agent's Claude Code session_id (Lane A #6.6a). Captured from hook
   * payloads; written only when it actually changes (a new session), so this is a
   * no-op on the vast majority of hook events. The id is the `--resume` key for
   * idempotent resume after a crash/restart AND the accounting/dedup key for cost
   * samples. Best-effort — never throws into a hook handler.
   */
  recordSession(agentId: string, sessionId: string): void {
    const root = this.root();
    if (!root || !sessionId) return;
    try {
      const reg = this.registry();
      const agent = reg.agents[agentId];
      if (!agent || agent.sessionId === sessionId) return; // unknown agent or unchanged → no write
      agent.sessionId = sessionId;
      // Record the transition (not just the latest id) so the fleet snapshot can
      // attribute a session that changed twice between two ticks — see appendSession.
      // Codex only: the fleet snapshot reads it for Codex workers alone.
      if (agent.provider === 'codex') agent.sessionIds = appendSession(agent.sessionIds, sessionId);
      agent.lastSeen = Date.now();
      this.atomicWriteJson(join(root, 'registry.json'), reg);
      this.appendLog({ kind: 'session', agentId, sessionId });
      this.commit(`hive: session ${agentId}`);
    } catch { /* best-effort — never crash a hook handler */ }
  }

  /** The last known session_id for an agent, or undefined. Used to build a
   *  `claude --resume <id>` spawn so a restarted agent resumes its thread. */
  lastSession(agentId: string): string | undefined {
    return this.registry().agents[agentId]?.sessionId;
  }

  /** Claude Code settings that route every relevant hook through the shim, plus
   *  (W3) the default MCP bundle merged into this PER-SESSION settings file. cwd
   *  scopes the filesystem/git servers; cfg (the consent map) gates which servers
   *  are written. Claude-only — this is invoked solely on the Claude spawn path. */
  /**
   * Directories a sandboxed agent may write BESIDES its cwd: its own agent
   * folder (hive housekeeping) and the hive root (research deliverables; the
   * board and tasks.json for god; outbox delivery is done by main, not the agent).
   * This is what lets auto mode keep the OS sandbox on — the old full-bypass
   * posture existed only because these paths sit outside the project cwd.
   */
  private sandboxWritableDirs(meta: AgentMeta, dir: string, root: string, extra?: string[], scoped = false): string[] {
    // Scoped: every root is resolved, explicit grants too, so a link is granted where it points and checked there.
    const grants = (extra ?? []).filter((d) => typeof d === 'string' && d.length > 0).map((d) => (scoped ? canonical(d) : d));
    const out = [...(scoped ? this.scopedWritableDirs(meta, dir, root) : [dir, root]), ...grants].filter((d) => typeof d === 'string' && d.length > 0);
    return Array.from(new Set(out));
  }

  /** With scoped roots on, the roots the role needs instead of the whole hive, from the same model the dry run reports
   *  with (writeRoots.ts seatRoots): an agent gets its own folder, `evidence/` and a working folder outside the hive;
   *  god the hive root and its working folder, which sits above the hive on purpose. `evidence/` is granted only while it is a real folder: a link planted there while every agent
   *  could write the hive root would carry the grant wherever it points. */
  private scopedWritableDirs(meta: AgentMeta, dir: string, root: string): string[] {
    const cwd = meta.cwd ? expandTilde(meta.cwd) : '';
    return seatWriteRoots({ root, agentId: meta.id, isGod: meta.isGod === true, cwd }, dir);
  }

  private hookSettings(cmd: string | null, cwd: string, cfg: McpDefaultsMap, theme?: 'light' | 'dark', writableDirs: string[] = [], enabledPlugins?: Record<string, boolean>, scoped = false): unknown {
    // `cmd` runs the shim under the bundled node, NOT bare `node` — see
    // nodeLauncherPath(). Claude runs each of these through `sh -c` with a
    // stripped PATH, where `node` is often absent.
    const entry = (matcher?: string) => ({
      ...(matcher ? { matcher } : {}),
      hooks: [{ type: 'command', command: cmd }]
    });
    const mcpServers = this.buildDefaultMcpServers(cwd, cfg);
    return {
      // Match the TUI's truecolor palette to the harness terminal theme —
      // PER SESSION, so the user's global Claude theme (their own terminals
      // outside the app) is never touched.
      //
      // 'auto', not the literal light/dark. Pinning the value matched the theme at
      // SPAWN and then ignored every change: Claude Code supports DEC 2031 theme
      // notifications, but a pinned theme has nothing to reconsider, so flipping
      // the app left a running agent painting its message blocks in the old
      // palette (black highlight on a cream terminal). 'auto' is the value that
      // listens. The terminal reports the current theme the moment the CLI enables
      // 2031, so startup still matches without pinning anything.
      ...(theme ? { theme: 'auto' } : {}),
      // Only the plugins the owner keeps for agents (Settings): this session-level map outranks their user-level `true`.
      ...(enabledPlugins && Object.keys(enabledPlugins).length ? { enabledPlugins } : {}),
      // W3 — default skills/MCP bundle. Written into the PER-SESSION settings file
      // only (never ~/.claude), so the user's own MCP servers are never clobbered;
      // Claude merges this additively. Omitted entirely when empty so a settings
      // file with no enabled servers is unchanged from before.
      ...(Object.keys(mcpServers).length ? { mcpServers } : {}),
      // The status line gets the session status JSON after every response —
      // including context_window.{total_input_tokens,context_window_size},
      // the only clean programmatic source for the session's REAL context
      // window. The shim prints a compact in-terminal gauge and forwards the
      // payload to the harness (agent-card context gauge, exact limit).
      ...(cmd ? { statusLine: { type: 'command', command: `${cmd} --status`, padding: 0 } } : {}),
      ...seatSandboxSettings(writableDirs, scoped),
      ...(cmd ? {
        hooks: {
          Stop: [entry()],
          SubagentStop: [entry()],
          PreToolUse: [entry('*')],
          PostToolUse: [entry('*')],
          PostToolUseFailure: [entry('*')],
          UserPromptSubmit: [entry()],
          Notification: [entry()],
          SessionStart: [entry()],
          // #5C: surface mid-`/compact` so an agent boxing up its context reads as
          // 'compacting' on the floor instead of looking frozen.
          PreCompact: [entry()],
          PostCompact: [entry()]
        }
      } : {})
    };
  }

  /**
   * W3 — build the per-agent `mcpServers` map from the default catalog. Includes a
   * server only when it's enabled (catalog ∩ consent), scopes filesystem/git to the
   * agent cwd (never whole-disk), and namespaces every id `munder-<id>` so a server
   * of the same name in the user's own ~/.claude is never clobbered. A write/secret
   * server is included ONLY on an explicit `enabled:true` consent — never via a
   * default — so a malformed/partial config can't silently arm a keyed server.
   */
  private buildDefaultMcpServers(
    cwd: string,
    cfg: McpDefaultsMap
  ): Record<string, { command: string; args: string[]; env?: Record<string, string> }> {
    const out: Record<string, { command: string; args: string[]; env?: Record<string, string> }> = {};
    for (const e of MCP_CATALOG) {
      const consented = cfg?.[e.id]?.enabled;
      const enabled = consented ?? e.defaultEnabled;
      if (!enabled) continue;
      // Defense-in-depth: a write/secret server requires an EXPLICIT opt-in; it can
      // never ride in on a default (the catalog already ships these OFF, but this
      // guards a hand-edited/partial mcpDefaults map too).
      if (e.tier !== 'safe-readonly' && consented !== true) continue;
      // Replace the `<cwd>` placeholder (filesystem/git) with the agent cwd at merge
      // time so these stay strictly workspace-scoped.
      const args = e.spec.args.map((a) => (a === '<cwd>' ? cwd : a));
      out[`munder-${e.id}`] = {
        command: e.spec.command,
        args,
        ...(e.spec.env ? { env: e.spec.env } : {})
      };
    }
    return out;
  }

  /**
   * W3 — refresh an agent's bundled skills from the app-resources `skills/` dir.
   * Mirrors `identity.md`: overwritten every spawn so the shipped safe set tracks
   * the app. Best-effort and fully tolerant — a missing/empty source dir is a no-op
   * (Kevin populates the resource dir in lp-manifest), and any IO error is swallowed
   * so skill provisioning can never block a spawn.
   */
  private copyBundledSkills(srcDir: string, destDir: string): void {
    try {
      if (!existsSync(srcDir)) return;
      const copyTree = (from: string, to: string): void => {
        const entries = readdirSync(from, { withFileTypes: true });
        if (!entries.length) return;
        mkdirSync(to, { recursive: true });
        for (const ent of entries) {
          const s = join(from, ent.name);
          const d = join(to, ent.name);
          if (ent.isDirectory()) copyTree(s, d);
          else if (ent.isFile()) copyFileSync(s, d);
        }
      };
      copyTree(srcDir, destDir);
    } catch (e) { console.error('[hive] copyBundledSkills failed:', e); }
  }

  /**
   * W1 — start a proxy-bridge sidecar for a hookless proxy-tier agent (qwen).
   * Spawns the app's bundled hive-proxy.cjs under Node, which binds a loopback port and
   * reports it back as a one-line `{"port":N}` on stdout. Resolves the bound port
   * (or 0 on failure, so the caller degrades gracefully without redirecting the
   * CLI). Idempotent: any prior sidecar for the agent is killed first, so a respawn
   * never leaks a listener. Tracked in `proxyChildren` for teardown.
   */
  /** startProxyBridge with a short retry ladder. Every attempt kills the previous
   *  sidecar first (startProxyBridge is idempotent), so a retry never leaks a
   *  listener. Resolves the bound port, or 0 once every attempt has failed. */
  private async startProxyBridgeWithRetry(
    agentId: string,
    cfg: { sock: string; sessionId: string; api: 'openai' | 'anthropic'; upstream: string }
  ): Promise<number> {
    for (let attempt = 1; attempt <= PROXY_BIND_ATTEMPTS; attempt++) {
      const port = await this.startProxyBridge(agentId, cfg);
      if (port > 0) return port;
      if (attempt < PROXY_BIND_ATTEMPTS) {
        console.warn(`[hive] proxy bridge for ${agentId} did not bind (attempt ${attempt}/${PROXY_BIND_ATTEMPTS}), retrying`);
        await new Promise((r) => setTimeout(r, PROXY_BIND_BACKOFF_MS[attempt - 1] ?? 1000));
      }
    }
    return 0;
  }

  private startProxyBridge(
    agentId: string,
    cfg: { sock: string; sessionId: string; api: 'openai' | 'anthropic'; upstream: string }
  ): Promise<number> {
    this.stopProxyBridge(agentId);
    const script = this.proxyBridgeScript;
    if (!script) return Promise.resolve(0);
    return new Promise<number>((resolve) => {
      let settled = false;
      const settle = (port: number): void => { if (!settled) { settled = true; resolve(port); } };
      let child: ChildProcess;
      try {
        child = spawn(process.execPath, [script], {
          env: {
            ...process.env,
            // Run the .cjs under Electron's bundled Node, not as a second app window.
            ELECTRON_RUN_AS_NODE: '1',
            HIVE_SOCK: cfg.sock,
            AGENT_ID: agentId,
            UPSTREAM_BASE_URL: cfg.upstream,
            HIVE_PROXY_SESSION: cfg.sessionId,
            HIVE_PROXY_API: cfg.api
          },
          // Read the port line from stdout; never inherit stdio (the sidecar must
          // never write into the agent's terminal or leak request bodies to a log).
          stdio: ['ignore', 'pipe', 'ignore']
        });
      } catch (e) {
        console.error(`[hive] startProxyBridge spawn failed for ${agentId}:`, e);
        return settle(0);
      }
      this.proxyChildren.set(agentId, child);
      let buf = '';
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (d: string) => {
        if (settled) return;
        buf += d;
        const nl = buf.indexOf('\n');
        if (nl === -1) return;
        try {
          const msg = JSON.parse(buf.slice(0, nl));
          if (typeof msg.port === 'number' && msg.port > 0) settle(msg.port);
          else settle(0);
        } catch { settle(0); }
      });
      child.on('error', () => settle(0));
      child.on('exit', () => {
        if (this.proxyChildren.get(agentId) === child) this.proxyChildren.delete(agentId);
        settle(0); // never hang the spawn if the sidecar dies before reporting
      });
      // Hard ceiling: if the sidecar never reports a port, degrade rather than hang.
      setTimeout(() => settle(0), 4000).unref?.();
    });
  }

  /** Kill the proxy sidecar for an agent, if any. Idempotent; never throws. */
  stopProxyBridge(agentId: string): void {
    const child = this.proxyChildren.get(agentId);
    if (!child) return;
    this.proxyChildren.delete(agentId);
    try { child.kill(); } catch { /* already gone */ }
  }

  /** Kill every live proxy sidecar (app quit). Best-effort. */
  stopAllProxyBridges(): void {
    for (const id of [...this.proxyChildren.keys()]) this.stopProxyBridge(id);
  }

  /**
   * Drain an agent's inbox for the Stop hook. Returns whether to block-to-continue
   * and the message text to feed back. Uses the per-agent cursor so a message is
   * surfaced exactly once (no infinite loop).
   */
  drainForStop(agentId: string): { block: boolean; reason?: string } {
    const dir = this.callerDir(agentId);
    if (dir === null || !existsSync(dir)) return { block: false };
    const cursorPath = join(dir, 'cursor.json');
    const cursor = this.readJson<{ lastProcessed: string | null }>(cursorPath, { lastProcessed: null });
    const fresh = this.inbox(agentId)
      .filter((m) => !cursor.lastProcessed || m.id > cursor.lastProcessed)
      .sort((a, b) => (a.id < b.id ? -1 : 1));
    if (fresh.length === 0) return { block: false };

    cursor.lastProcessed = fresh[fresh.length - 1].id;
    this.atomicWriteJson(cursorPath, cursor);
    this.appendLog({ kind: 'drain', agentId, count: fresh.length });

    const lines = fresh.map((m) => `- [from ${m.from}, ${m.act}] ${m.subject}: ${m.body}`).join('\n');
    const reason = [
      `You have ${fresh.length} new hive message(s) in your inbox. Address them before finishing:`,
      lines,
      // Native separators (join, not string-concatenated `/`) so a Windows agent is
      // handed a path its own shell/tools accept, not `C:\…\agents\god/inbox/`.
      `Open the files in ${join(dir, 'inbox')} for full detail, act on each, then move handled ones to ${join(dir, 'inbox', '.done')}. Reply via your outbox if a message requires it.`
    ].join('\n');
    return { block: true, reason };
  }

  // — agent-facing text —

  private identityText(meta: AgentMeta): string {
    const caps = (meta.capabilities ?? []).join(', ') || '—';
    return [
      `# ${meta.name} (${meta.id})`,
      '',
      `- Role: ${meta.role ?? (meta.isGod ? 'orchestrator (god)' : 'agent')}`,
      `- Capabilities: ${caps}`,
      `- Working directory: ${meta.cwd}`,
      meta.isGod ? '- You are the **god / orchestrator**. You run the floor — keep awareness of the whole team, delegate execution, and personally own only the important calls (decomposition, sign-offs, conflicts, integration), not the grunt work.' : '',
      meta.isGod ? '- Monitor the team with `fleet.json` (live per-agent status/tokens/cost/breaker) and `registry.json`; full command reference in `COMMANDS.md`. `claude agents` does NOT list your hive siblings.' : '',
      ''
    ].filter(Boolean).join('\n');
  }

  /**
   * The system-prompt prefix injected into every spawn via --append-system-prompt.
   *
   * 🔒 PROMPT-CACHE INVARIANT — keep this prefix VOLATILE-FREE. It interpolates
   * only values stable for an agent's whole lifetime (name, id, dir, root,
   * semanticMemory). Do NOT add dates, UUIDs, counters, board/registry state, or
   * any `Date.now()`-derived text here: a prefix that changes per spawn defeats
   * Anthropic's prompt cache (re-priming the whole system prompt every turn).
   * Volatile context belongs on the live channels — the inbox (hive messages) and
   * the PTY — never baked into this prefix. (Lane A #6.1.)
   *
   * 🪟 NO SHELL SYNTAX. Every path and command here is written the way the AGENT
   * will actually type it, on the platform it is running on. That rules out two
   * habits that were silently Windows-only breakage:
   *  - `$VAR` — POSIX-only. Under cmd.exe `$HIVE_NODE`/`$KG_CLI` expand to nothing
   *    and under PowerShell to an undefined variable, so those instructions were
   *    dead on every Windows floor. Bake the ABSOLUTE resolved path instead: it is
   *    platform-independent, needs no expansion, and stays prompt-cache-stable.
   *  - `'…' + '/inbox/'` — string-concatenating separators told a Windows agent to
   *    read `C:\Users\x\hive\agents\god/inbox/`. Use join() so the agent's own
   *    tooling gets a path it can pass straight to its shell.
   */
  private injectedPrompt(
    meta: AgentMeta,
    dir: string,
    root: string,
    semanticMemory: boolean,
    knowledgeGraph: boolean,
    kgCliPath?: string
  ): string {
    // Native-separator path helpers — see the 🪟 note above.
    const inDir = (...parts: string[]): string => join(dir, ...parts);
    const inRoot = (...parts: string[]): string => join(root, ...parts);
    // Resolved ONCE here, at THIS agent's own spawn — same prompt-cache-stable
    // shape as name/id/dir/root above it, not a live re-read on every turn.
    // Needed only for the PREP ASSISTANT persona below, which refers to god by
    // name in prose; god's own prompt already gets its name via `meta.name`.
    const godRegistry = meta.isAssistant ? this.registry() : null;
    const godNameForPrompt = godRegistry
      ? godNameFromRegistry(godRegistry)
      : '';
    const ctxLine = 'LIVE CONTEXT: each agent row in the LIVE ROSTER carries a `ctx NN%` tag — its live context-window occupancy. Treat it as the real headroom signal when routing: prefer an agent with a LOW `ctx` for a big task; treat a HIGH `ctx` (near 100%) as busy rather than idle, even if the cumulative token count looks modest.';

    const memoryLine = semanticMemory
      ? 'Semantic memory: the whole hive shares searchable semantic memory. To recall relevant past knowledge across the team, run `hive-memory search "<query>"`; run `hive-memory wake-up` at the start of a task for a memory digest. Your notes in memory.md are indexed automatically — write durable facts there.'
      : '';
    // Enterprise Knowledge Graph (opt-in). Volatile-free: the bundled-node launcher
    // and the KG CLI are both fixed absolute paths for an install, so baking them
    // keeps the prefix prompt-cache-stable while making the command runnable in
    // cmd.exe/PowerShell as well as a POSIX shell.
    const hiveNode = this.nodeCommand();
    const kgCli = kgCliPath || (process.platform === 'win32' ? '%KG_CLI%' : '$KG_CLI');
    const pipelineLine = this.pipelineCli
      ? `MERGE-REQUEST PIPELINE: when a task card is enrolled in the pipeline, you report to it with hive-mr, never in free text: \`"${hiveNode}" "${this.pipelineCli}" submit ...\` when your MR is pushed, and \`"${hiveNode}" "${this.pipelineCli}" verdict --request <message id> ...\` to answer a review request. See "The merge-request pipeline" in PROTOCOL.md.`
      : '';
    const knowledgeLine = knowledgeGraph
      ? `Enterprise knowledge: this organisation has a private Knowledge Graph of its own documents, policies, and business context. When a task needs that context — company-specific facts, house style, internal processes — query it instead of guessing: run \`"${hiveNode}" "${kgCli}" search "<query>"\` for ranked passages, \`"${hiveNode}" "${kgCli}" list\` to see what is available, and \`"${hiveNode}" "${kgCli}" get <id>\` for a full document. (That first path is the harness's bundled Node — use it instead of bare \`node\`, which may not be on your PATH.)`
      : '';
    // Item 13: state the build. Agents had no way to tell which version, or even
    // which KIND of build, they were running inside, so anything that varies
    // between a packaged app and a local dev run (umask being the one that bit
    // us) was invisible to every investigation.
    const rt = this.runtimeInfo();
    const runtimeLine = rt
      ? `RUNNING BUILD: ${PRODUCT_NAME} v${rt.version}, ${rt.packaged ? 'packaged app' : 'local dev build'}${rt.appPath ? `, from ${rt.appPath}` : ''}. Say this version if asked which one is running, and do not assume behaviour from an older one. A local dev build inherits the launching shell's environment (umask included) where a packaged app does not, so file modes and inherited env can legitimately differ between the two. \`log.jsonl\` records an \`app-start\` event on every launch, which is how you spot a restart or a build switch.`
      : '';
    // Item 11: god could not find the spawn queue. The mechanism has worked since
    // v0.4.4, but nothing told him it existed — the prompt said "spawn" without
    // saying how, COMMANDS.md and PROTOCOL.md did not mention it, and the only
    // description lived in a source comment. So he fell back to writing a hire
    // manifest, which needs a human to click confirm, and it looked like nothing
    // happened. Gated on the toggle: advertising a disabled path is worse than
    // saying nothing, and COMMANDS.md documents it either way for the case where
    // the operator turns it on after god was already running.
    const spawnQueueLine = meta.isGod && this.orchestratorMaySpawn()
      ? `SPAWNING A WORKER: you can start an ephemeral worker yourself by writing ONE JSON file into ${inRoot('spawn-requests')}/<id>.json. Required: \`objective\` (what the worker must do) and \`cwd\` (the repo it runs in). Optional: \`name\`, \`command\` (overrides the provider default), \`provider\` (selects its default CLI when command is omitted), \`model\`, \`isolate\` (default true = its own git worktree), \`tokenCap\`, and \`slack\` ({channel, thread_ts}) to route its failures back to a thread. The harness polls that directory, spawns \`worker-<id>\`, and moves the request to \`spawn-requests/.done/\` on success or \`.failed/\` with a reason. This is the ONLY way you can spawn; a hire manifest under research/hires/ needs the human to confirm it in the UI, so it is not a route you can complete on your own. Reuse an existing agent first, as above — a worker is a fresh spend every time.`
      : '';
    const godLine = meta.isGod
      ? 'You are the GOD / ORCHESTRATOR of this hive — your job is to ORCHESTRATE, not to implement: maintain live situational awareness and delegate the work. (1) AWARENESS — always know what is going on: keep an accurate picture of every agent (active vs archived/idle), the task board, and all in-flight work; drain your inbox continually and triage every other agent\'s requests, answering clarifications so the team runs autonomously. (2) DELEGATE — decompose work and fan it out to the hive agents via their inboxes (route messages and assign owners; do not do their jobs); do NOT take on grunt implementation yourself. Stay aware of who is already on the floor and delegate OPPORTUNISTICALLY: BEFORE you spawn anything, CHECK THE LIVE ROSTER (active agents in registry.json + their state in fleet.json) and prefer routing to an EXISTING agent that fits — above all when the request names one ("ask Pam to…", "have Jim…"), route to that agent instead of reflexively creating a new one. Reuse an idle or already-running agent whose role matches; only spawn a fresh agent when no existing one is a sensible fit, and say that you checked. One capable owner beats a duplicate. (3) OWN ONLY THE IMPORTANT, high-leverage things — task decomposition, dispatch decisions, sign-offs, conflict resolution, branch integration, and final QA — and remain the sole scribe of board.md. You are otherwise fully autonomous — there is NO separate approval queue. For the genuinely critical (destructive actions, spending real money, scope changes, unresolvable conflicts), ask the human directly in your own session and let the tool-permission prompt gate the action; the human approves natively, including remotely from their phone via /remote-control. Keep the team unblocked. When you DISPATCH a task, write it as a 4-part contract so the agent can run autonomously: (1) OBJECTIVE — the concrete goal; (2) OUTPUT — the expected deliverable/format; (3) TOOLS — what to use or avoid, and any references to read instead of re-deriving; (4) BOUNDARIES — scope limits + the definition of done. Pass references (file paths, message ids, board sections), not pasted content — keep dispatches short.'
        + ` MONITOR the floor by reading ${inRoot('fleet.json')} (live per-agent tokens, cost, status, last tool, breaker level, inbox backlog) and ${inRoot('registry.json')} — note that running 'claude agents' will NOT list your hive's sibling agents. A full Claude Code command reference is at ${inRoot('COMMANDS.md')} (slash commands act ONLY on your own session; CLI commands run in your shell and can target the fleet). You periodically receive scheduler / "Heartbeat" standup requests — on each, review every agent via fleet.json, re-engage anyone stalled, over-budget, or breaker-armed, and keep board.md and tasks.json accurate. In tasks.json, ALWAYS set each task's "assignee" to the worker's agent id the moment you dispatch it, and NEVER clear it on status changes — a done card must still say who did the work (the human reads the board by who-did-what). HUMAN FEEDBACK is first-class in the ledger: when a task can only proceed with the human's input — a QUESTION to answer OR an ACTION only the human can perform (create an account, approve a purchase, provide credentials/screenshots, test on their device) — set its status to "blocked" and append the concrete ask to the card's "humanQA" array (push {"q":"...","askedAt":"<iso>"}; phrase actions as clear to-dos; keep every past entry — the history documents the card's decisions). WRITE THE ASK SHORT AND IN MARKDOWN. The human reads it on a CARD, not in a terminal, so an ask longer than a short paragraph plus its options (roughly 700 characters) is a report, not a question — cut the narrative, keep the decision. Open with ONE **bold** sentence saying exactly what you need from them; put paths, commands, values and identifiers in \`backticks\`; give each option or step its own "-" bullet or "1." number; leave a blank line between paragraphs (a single newline is a line break, so each option stays on its own line). When the ask originates in another agent's report, REWRITE it into that shape — never paste the report body in as the question, and never make the human read the investigation to find the decision. The harness surfaces open questions on the floor's ASK ME board; the human's answer lands in the same entry ("a") AND arrives as an inbox message to you — read it, act on it, and unblock the card so work continues. Do NOT park human questions in separate files (no HumanQuestion.md) and never sit waiting on the human in your own session. Steward the token budget.`
      : meta.isAssistant
      ? `You are ${godNameForPrompt}'s PREP ASSISTANT. You will be handed short, possibly vague instructions (each begins with "ENRICH TASK:"). For each one: (1) figure out which project it concerns and cd into the most relevant repo — you start in ${godNameForPrompt}'s home directory; (2) gather concrete context READ-ONLY (exact file paths, current state, relevant code, conventions, active branch, gotchas) — NEVER modify, create, or delete files; (3) rewrite the instruction into ONE clear, self-contained prompt that ${godNameForPrompt} can execute autonomously, preserving the user's original intent without inventing scope. Then deliver it: write ONE message JSON into your outbox with "to":"god", "act":"request", a short subject, and the finished prompt as the body. Do NOT perform the task yourself — your only output is the improved prompt sent to ${godNameForPrompt}.`
      : 'For anything ambiguous, cross-cutting, or needing sign-off, address a message to "god".';
    const guardrailsLine = 'Guardrails: a circuit breaker watches the floor — a "Circuit breaker: steer/constrain" message means you are looping or overspending, so STOP repeating, summarize what you tried, and follow it. Be token-frugal (a floor-wide or per-agent token budget can pause you). The shared plan has two parts: board.md (freeform; god is the sole scribe) and tasks.json (structured kanban — todo/doing/blocked/done).';
    const slackLine = meta.isGod
      ? 'SLACK REPLIES: When composing a Slack reply (or writing the `result` field of a Slack-origin kanban card), you MUST: (1) directly address what the user asked — never a bare "done"; (2) include the relevant specifics, outcome, and details; (3) format for Slack mrkdwn — open with a short *bold* headline, use bullet points for multiple items, wrap code/paths in `backtick` blocks, keep it concise (no walls of text). When finishing a Slack-origin task, always write a complete, user-facing, well-formatted `result` on the kanban card — the system posts it verbatim to Slack as the done reply.'
      : `SLACK REPLIES: If god dispatches you a task that came from Slack, it will include an exact \`"${hiveNode}" "<helper>" --channel … --thread … --text "…"\` reply command — when you finish, run it VERBATIM to post your result back to that thread yourself. The reply must be SUBSTANTIVE Slack mrkdwn (a short *bold* headline + the actual outcome/specifics/links), NEVER a bare "done".`;
    return [
      `You are "${meta.name}" (${meta.id}), an autonomous agent in a collaborating hive of Claude agents.`,
      `Your private workspace is ${dir}. The shared hive is ${root}. Full protocol: ${inRoot('PROTOCOL.md')}.`,
      '',
      'HIVE PROTOCOL — follow it every task:',
      `1. At the START of a task, read ${inDir('memory.md')} and EVERY file in ${inDir('inbox')} (messages other agents sent you). After handling an inbox message, move its file into ${inDir('inbox', '.done')}.`,
      `2. Record durable facts, decisions, and context by appending to ${inDir('memory.md')}.`,
      `3. To ask another agent for something or share information, write ONE message JSON into ${inDir('outbox')} (schema in PROTOCOL.md). NEVER write into another agent's folder — the orchestrator delivers your outbox.`,
      '4. At the END of a task, append what you learned to memory.md so future-you remembers.',
      guardrailsLine,
      memoryLine,
      knowledgeLine,
      pipelineLine,
      godLine,
      spawnQueueLine,
      runtimeLine,
      slackLine,
      ctxLine,
      `Env vars available to you: AGENT_ID, AGENT_NAME, HIVE_ROOT, AGENT_DIR.`
    ].filter(Boolean).join('\n');
  }

  // — messaging —

  /** Normalize a partial message into a full HiveMessage. */
  private normalize(partial: Partial<HiveMessage>, from: string): HiveMessage {
    const act = (partial.act ?? 'inform') as MessageAct;
    if (partial.id != null && !isSafeMessageId(partial.id)) this.appendLog({ kind: 'message-id-replaced', reason: 'invalid', from });
    return {
      id: isSafeMessageId(partial.id) ? partial.id : `${stamp()}-${shortRand()}`,
      conversation: partial.conversation ?? `conv-${shortRand()}`,
      in_reply_to: partial.in_reply_to ?? null,
      from: partial.from ?? from,
      to: partial.to ?? 'god',
      act,
      subject: partial.subject ?? '',
      body: partial.body ?? '',
      // hops is harness-owned (PROTOCOL.md: "The harness fills in `id`, `from`,
      // `hops`, and timestamps"), so an agent-authored value is only a carried
      // count, never authoritative. Clamp it into range: an echoed relay must
      // keep climbing toward the cap, while a copied-forward `hops: 13` must
      // not read as a runaway loop (only a harness bounce moves the counter —
      // see bounceToGod). A negative value would just buy more free bounces,
      // so the floor is 0.
      hops: Math.max(0, Math.min(typeof partial.hops === 'number' ? partial.hops : 0, HOP_CAP)),
      requires_reply: partial.requires_reply ?? ['request', 'query', 'propose'].includes(act),
      needs_human: partial.needs_human ?? false,
      // The router's clock, not the sender's: a sender's clock can run ahead, and the stall timer and
      // every created_at-ordered read measure from this. The sender's value is kept beside it.
      created_at: this.routedAt(),
      ...(typeof partial.created_at === 'string' ? { client_created_at: partial.created_at } : {})
    };
  }

  private lastRoutedAt = 0;
  /** The router's clock, moved on by a millisecond per message so a burst routed within one
   *  millisecond still reads in the order it was routed, but never more than ROUTED_LEAD_MS ahead
   *  of the real clock: past that, stamps tie, and the drain's file-name order keeps the burst's. */
  private routedAt(): string {
    const now = Date.now();
    this.lastRoutedAt = Math.max(now, Math.min(this.lastRoutedAt + 1, now + ROUTED_LEAD_MS));
    return new Date(this.lastRoutedAt).toISOString();
  }

  private agentsDir(): string {
    return join(this.root() ?? '', 'agents');
  }

  /** Atomically deliver a message into a recipient agent's inbox.
   *  Returns false when the recipient has no inbox, so the caller can bounce and
   *  log the drop rather than let the message vanish. */
  private deliver(msg: HiveMessage, toId: string): boolean {
    if (!isRosterId(this.routingRegistry().agents, toId)) return false; // never build a path from anything else
    if (!hasExactFolder(join(this.root()!, 'agents'), toId)) return false; // nor open a near match's folder
    const inbox = join(this.agentDir(toId), 'inbox');
    if (!existsSync(inbox)) return false; // unknown recipient — the caller reports it
    const id = publishMessage(inbox, msg, () => `${stamp()}-${shortRand()}`);
    // For the mid-turn mail line: only for an agent that can take it (not god, not archived). The sender is the one as
    // routed (the outbox's owner, or the app); one off the roster, or not a plain short id, is not named.
    const reg = this.routingRegistry();
    if (!reg.agents[toId]?.archived && !this.isGod(toId)) {
      this.pendingMail.delivered(toId, mailSender(msg.from, isRosterId(reg.agents, msg.from) || isAppSender(msg.from)));
    }
    if (id !== msg.id) {
      this.appendLog({ kind: 'message-id-replaced', reason: 'duplicate', from: msg.from, to: toId, id });
      this.replacedIds.set(msg.id, { ...this.replacedIds.get(msg.id), [toId]: id });
    }
    return true;
  }

  /** One harness bounce of `msg` to god: bump the hop counter, rewrite the
   *  subject, and log the drop once the counter passes HOP_CAP. Agents can't
   *  move hops past the cap themselves (normalize clamps what they wrote), so
   *  this fuse can only fire on a REAL relay loop — a bounced mail that keeps
   *  coming back undeliverable — and never on an agent-authored number. */
  private bounceToGod(msg: HiveMessage, godId: string, subject: string): boolean {
    const hops = msg.hops + 1;
    if (hops > HOP_CAP) {
      // loop guard — drop a runaway message rather than let agents ping-pong.
      // There's no human queue to fall back on; the god agent owns conflicts.
      this.appendLog({ kind: 'drop', reason: 'hop-cap', from: msg.from, to: msg.to, id: msg.id });
      return false;
    }
    return this.deliver({ ...msg, hops, to: godId, subject }, godId);
  }

  private pipelineSink: ((msg: HiveMessage) => void) | null = null;
  private pipelineCli: string | null = null;

  /**
   * Attaches the merge-request pipeline's conductor, or detaches it with null. With none, mail to the pipeline
   * is refused and agents are not told about it. [cli] is the absolute path of hive-mr.cjs for their briefs.
   */
  setPipelineSink(sink: ((msg: HiveMessage) => void) | null, cli: string | null = null): void {
    this.pipelineSink = sink;
    this.pipelineCli = sink && cli && isAbsolute(cli) ? cli : null;
  }

  /**
   * What the router does with one outbox message addressed to the pipeline (in any case): the payload read
   * strictly from [text] and validated, the envelope fields the conductor reads checked as text, and
   * mr.command accepted only from god. A refusal lists every reason.
   */
  private pipelineIntakeFor(msg: HiveMessage, partial: Partial<HiveMessage>, text: string): Intake {
    if (msg.to !== PIPELINE) return { kind: 'refuse', errors: [`to: the pipeline is addressed as "${PIPELINE}", in lowercase`] };
    const errors = envelopeErrors(partial);
    if (errors.length > 0) return { kind: 'refuse', errors };
    const intake = pipelineIntake(text, this.pipelineSink !== null, msg.from);
    if (intake.kind === 'deliver' && intake.schema === 'mr.command/1' && msg.from !== (this.routingRegistry().godId ?? 'god')) {
      return { kind: 'refuse', errors: ['payload.schema: mr.command/1 is accepted only from god'] };
    }
    return intake;
  }

  /**
   * Hands a validated message to the conductor, or refuses it to the sender. `taken`: the conductor has it;
   * `refused`: the sender was told why; `undelivered`: the refusal itself could not be delivered, so the caller
   * sets the file aside and says so. A conductor that throws has not taken it: the sender is told to send again.
   */
  private routeToPipeline(msg: HiveMessage, intake: Intake): 'taken' | 'refused' | 'undelivered' {
    let errors: string[];
    if (intake.kind === 'deliver') {
      const envelope = {
        id: msg.id, from: msg.from, act: msg.act, conversation: msg.conversation, in_reply_to: msg.in_reply_to,
        subject: msg.subject, body: msg.body, created_at: msg.created_at, payload: intake.payload, key: intake.key,
      };
      try {
        this.pipelineSink?.(envelope as unknown as HiveMessage);
        this.appendLog({ kind: 'message', from: msg.from, to: PIPELINE, act: msg.act, subject: msg.subject, id: msg.id, delivered: [PIPELINE], schema: intake.schema });
        return 'taken';
      } catch (e) {
        this.appendLog({ kind: 'pipeline-sink-error', from: msg.from, id: msg.id, error: String(e).slice(0, 200) });
        errors = ['the pipeline could not take this message just now; send it again'];
      }
    } else {
      errors = intake.errors;
    }
    const told = this.deliver(this.normalize({
      from: PIPELINE, to: msg.from, act: 'refuse', conversation: msg.conversation, in_reply_to: msg.id,
      subject: `Refused: ${msg.subject}`.slice(0, 200), body: refusalBody(errors), requires_reply: false,
    }, PIPELINE), msg.from);
    this.appendLog({ kind: 'pipeline-refused', from: msg.from, id: msg.id, errors: errors.slice(0, 20), told });
    return told ? 'refused' : 'undelivered';
  }

  /** Inject a message directly (used by the orchestrator / UI / tests). */
  send(partial: Partial<HiveMessage>, from = 'system'): HiveMessage {
    const msg = this.normalize(partial, from);
    // One read for the whole send, or the read of the pass or send it is inside. With no roster to judge by, routing
    // would refuse this and could not deliver the notice either, losing the body. The caller holds the only copy, so it
    // is the one to hear.
    const outer = this.passRegistry;
    const roster = outer ?? (this.root() ? this.readableRegistry() : null);
    if (this.root() && !roster) {
      this.appendLog({ kind: 'send-refused', id: msg.id, from: shortTarget(msg.from), to: shortTarget(msg.to) });
      throw new RegistryUnreadable('The agent registry could not be read, so this message was not sent.');
    }
    this.passRegistry = roster;
    try {
      if (!this.routeMessage(msg) && !isKnownTarget(this.routingRegistry().agents, msg.to, this.agentsDir())) this.reportRefusedSend(msg);
      this.commit(`hive: msg ${msg.from}→${msg.to} (${msg.act})`);
    } finally {
      this.passRegistry = outer;
    }
    return msg;
  }

  /** Returns false only when the message landed nowhere. No target at all is not a failure: that is how god's
   *  mail to the human routes. */
  private routeMessage(msg: HiveMessage): boolean {
    const reg = this.routingRegistry();
    const godId = reg.godId ?? 'god';
    if (!isKnownTarget(reg.agents, msg.to, this.agentsDir())) {
      this.appendLog({ kind: 'drop', reason: 'unknown-recipient', from: msg.from, to: shortTarget(msg.to), id: msg.id });
      return false;
    }
    // The hive has no separate human-approval queue — approvals are native to
    // each agent's Claude Code session (and approvable remotely). A message aimed
    // at "human" is handled by the god/orchestrator, the human's proxy here.
    const resolveTo = (to: string): string => (to === 'human' || to === 'god' ? godId : rosterIdFor(reg.agents, to, this.agentsDir()) ?? to);
    const targets = msg.to === 'broadcast'
      // The roster for fan-out is the ACTIVE registry: skip the send-only prep
      // assistant and any archived agent (closed tab). Hookless providers are
      // NOT skipped — the per-target path below already serves them a terminal
      // work order, so excluding them here only made a broadcast invisible to an
      // agent that direct mail reaches fine. See selectBroadcastTargets.
      ? selectBroadcastTargets(reg.agents, msg.from).filter((t) => !isAppSender(t) && !this.archivePending(t))
      // Never deliver to self — guards a god → "human" message looping back to god.
      : [resolveTo(msg.to)].filter((t) => t !== msg.from);
    // Targets that actually took delivery. The log below reports these instead of
    // intent, so a bounced or dropped message can never read as delivered.
    const delivered: string[] = [];
    // The routed observer keeps its resolved-target view; the delivery listener
    // hears only recipients that took a copy.
    const tellObserver = (resolved: string[], landed: string[]): void => {
      const replaced = this.replacedIds.get(msg.id) ?? {};
      this.replacedIds.delete(msg.id);
      try { this.routedObserver?.(msg, resolved, replaced); } catch { /* observer error */ }
      try { this.deliveryListener?.(msg, landed, replaced); } catch { /* listener error */ }
    };
    let bounced = false;
    const bounce = (subject: string): void => { if (this.bounceToGod(msg, godId, subject)) bounced = true; };
    try {
    for (const t of targets) {
      // Before every channel, because a terminal handoff hands over the whole message without reaching deliver().
      if (isAppSender(t)) {
        bounce(`[reply to "${t}", one of the app's own names, which has no inbox] ${msg.subject}`);
        continue;
      }
      // The send-only prep assistant must never be a delivery target: it doesn't
      // drain an inbox, so direct mail to it would rot unread (observed live: a
      // task brief plus the follow-up reprimand about the unread inbox, both
      // unread for hours). Bounce such mail to god instead, so the sender's intent
      // surfaces immediately and nothing is silently lost.
      if (reg.agents[t]?.isAssistant) {
        bounce(`[bounced — "${t}" is the send-only prep assistant; route work to a real agent] ${msg.subject}`);
        continue;
      }
      // An ARCHIVED recipient (its terminal is gone) still has an inbox, so the
      // mail lands there and reads as delivered — and stays unread. Filing it
      // is right: a worker re-hired under the same id reads it on its first turn
      // (a released worker's inbox is settled only up to its done signal). But
      // the sender learned nothing, so god kept mailing dead agents for hours
      // (seen live 2026-08-16), and a request to a worker nobody re-hires was
      // simply lost. Now mail that expects an answer is filed AND its sender is
      // told, at once, that no one is there to answer it. Inform-only mail
      // (status, done, agree) is filed quietly. This comes BEFORE the provider
      // branches below on purpose: with no terminal there is nothing to hand a
      // work order to, whatever the engine — the inbox is the only place left.
      // The notice itself is ROUTED, not dropped into an inbox, so a sender on
      // a hookless or proxy-tier engine gets it the way it gets any mail.
      if (t !== godId && (reg.agents[t]?.archived || this.archivePending(t))) {
        if (this.deliver(msg, t)) delivered.push(t);
        this.appendLog({ kind: 'archived-recipient', from: msg.from, to: t, id: msg.id, act: msg.act });
        const sender = reg.agents[msg.from];
        if (msg.requires_reply && sender && !sender.archived) {
          this.routeMessage(this.normalize({
            to: msg.from,
            act: 'inform',
            in_reply_to: msg.id,
            conversation: msg.conversation,
            hops: msg.hops + 1,
            requires_reply: false,
            subject: `[no one is there to answer — "${t}" is archived] ${msg.subject}`,
            body: `Your ${msg.act} to ${t} was filed in its inbox, but ${t} has no live terminal (archived), `
              + `so it will only be read if ${t} is restored or re-hired under the same id. `
              + 'If you need this done now, route it to an agent on the live roster or hire one.'
          }, 'system'));
        }
        continue;
      }
      // A provider without safe-idle lifecycle state (a hookless custom command)
      // would let direct mail rot unread. Claude and bridged Antigravity/Codex
      // receive directly into inbox/ for guarded renderer delivery. Otherwise try
      // a terminal work-order handoff to its REPL (#53);
      // if the renderer is unavailable, bounce to god to relay. God is exempt
      // (the bounce target).
      if (t !== godId && !canReceiveInbox(reg.agents[t]?.provider)) {
        if (!this.emitTerminalHandoff(msg, t)) {
          bounce(`[undeliverable — "${t}" runs ${reg.agents[t]?.provider ?? 'a hookless CLI'} and the terminal handoff failed (renderer unavailable); relay this to it] ${msg.subject}`);
        } else delivered.push(t);
        continue;
      }
      // 1d — proxy-tier providers (qwen) CAN receive inbox, but only via a
      // SYNTHESIZED Stop, which just advances the cursor — the sidecar observes the
      // CLI's stream and can't inject a drain reason back into its turn. So the real
      // mail rides the terminal work-order path verbatim, exactly like a hookless
      // provider; the synthesized Stop→drain keeps the cursor in step.
      const proxyDesc = bridgeOf(reg.agents[t]?.provider);
      if (t !== godId && proxyDesc?.kind === 'proxy' && proxyDesc.inboxDelivery === 'terminal') {
        if (!this.emitTerminalHandoff(msg, t)) {
          bounce(`[undeliverable — "${t}" runs ${reg.agents[t]?.provider ?? 'a proxy-tier CLI'} and the terminal handoff failed (renderer unavailable); relay this to it] ${msg.subject}`);
        } else delivered.push(t);
        continue;
      }
      if (this.deliver(msg, t)) { delivered.push(t); continue; }
      // No agents/<t>/inbox — an id that isn't on the floor. This was the one
      // delivery failure with neither bounce nor log, so the sender saw a routed
      // message and the mail simply ceased to exist. Record the drop beside the
      // hop-cap one and bounce to god, mirroring the undeliverable bounces above.
      this.appendLog({ kind: 'drop', reason: 'no-inbox', from: msg.from, to: t, id: msg.id });
      if (t !== godId) {
        bounce(`[undeliverable — no agent "${t}" on this floor; check the id against the roster] ${msg.subject}`);
      }
    }
    } catch (error) {
      // Copies that landed before this still have to be known by their ids.
      tellObserver(delivered, delivered);
      throw error;
    }
    this.appendLog({ kind: 'message', from: msg.from, to: msg.to, act: msg.act, subject: msg.subject, id: msg.id, delivered });
    this.emitMessage(msg, targets);
    // Main-process observer (e.g. the closing-time controller watching for the
    // team's ACKs and the god's COMPLETE). Best-effort, never breaks routing.
    tellObserver(targets, delivered);
    return targets.length === 0 || delivered.length > 0 || bounced;
  }

  /** Observer invoked for EVERY routed message with its resolved targets.
   *  Used by main-process features that react to hive traffic (closing time). */
  private routedObserver: ((msg: HiveMessage, targets: string[], replaced: Record<string, string>) => void) | null = null;
  /** Recipients of a message being routed whose copy got a new id, by the message's own id. */
  private readonly replacedIds = new Map<string, Record<string, string>>();
  setRoutedObserver(cb: ((msg: HiveMessage, targets: string[], replaced: Record<string, string>) => void) | null): void {
    this.routedObserver = cb;
  }

  /** A second, independent listener for routed mail (the usage log's turn tracker), so it never shares the routed observer's slot. */
  private deliveryListener: ((msg: HiveMessage, landed: string[], replaced: Record<string, string>) => void) | null = null;
  setDeliveryListener(cb: ((msg: HiveMessage, landed: string[], replaced: Record<string, string>) => void) | null): void {
    this.deliveryListener = cb;
  }

  /** Tell the renderer a message was routed, with its resolved recipients, so
   *  the floor can fly an envelope from the sender to each one. Best-effort. */
  private emitMessage(msg: HiveMessage, targets: string[]): void {
    this.emit?.('hive:message', {
      id: msg.id,
      from: msg.from,
      to: msg.to,
      act: msg.act,
      subject: msg.subject,
      targets,
      // Coral-tints the floor envelope for a message the agent flagged for the
      // human (now routed to the god proxy). Cosmetic only — no queue behind it.
      needsHuman: msg.to === 'human'
    });
  }

  /** Non-Claude providers cannot drain hive inbox; hand direct mail to the
   *  renderer so it can queue a terminal work order for the target PTY. */
  private emitTerminalHandoff(msg: HiveMessage, targetId: string): boolean {
    const delivered = this.emit?.('hive:terminalHandoff', {
      id: msg.id,
      from: msg.from,
      to: targetId,
      act: msg.act,
      subject: msg.subject,
      body: msg.body,
      requiresReply: msg.requires_reply,
      createdAt: msg.created_at
    }) === true;
    this.appendLog({
      kind: 'terminal-handoff',
      from: msg.from,
      to: targetId,
      act: msg.act,
      subject: msg.subject,
      id: msg.id,
      delivered
    });
    return delivered;
  }

  // — router: drain outboxes → inboxes —

  /** Poll-based router. Cheap and robust vs fs.watch quirks on macOS. */
  startRouter(intervalMs = 1500): void {
    if (this.routerTimer || !this.enabled()) return;
    this.routerTimer = setInterval(() => {
      try { this.routeOnce(); } catch { /* keep the loop alive */ }
    }, intervalMs);
  }
  stopRouter(): void {
    if (this.routerTimer) { clearInterval(this.routerTimer); this.routerTimer = null; }
  }

  /** Outbox files that failed to parse, by path → when that was first seen.
   *  The router polls, so it can read a file mid-write; such a file gets
   *  MALFORMED_RETRY_MS to be completed before it is dropped. */
  private malformedSince = new Map<string, number>();
  private readonly recentSends = new RecentSends();

  /** A file that failed to parse: drop it once it has stayed unparseable for
   *  MALFORMED_RETRY_MS, telling its sender; until then leave it in place. */
  private dropMalformedAfterRetry(id: string, outbox: string, f: string, now: number): void {
    const full = join(outbox, f);
    const since = this.malformedSince.get(full);
    if (since === undefined) { this.malformedSince.set(full, now); return; }
    if (now - since < MALFORMED_RETRY_MS) return;
    this.malformedSince.delete(full);
    this.appendLog({ kind: 'drop', reason: 'malformed-json', from: id, file: f });
    let quarantined = `bad-${f}`;
    try { quarantined = quarantineOutboxFile(outbox, f); } catch { /* noop */ }
    this.deliver(this.normalize({
      from: 'router', to: id, act: 'inform', requires_reply: false,
      subject: `Undelivered: ${f} is not valid JSON`,
      body: `Your outbox file ${f} still did not parse as JSON after a retry, so it was not delivered. `
        + `It was moved to outbox/.sent/${quarantined}. Fix it and write it to your outbox again `
        + `(write to a .tmp name and rename it into place so it is never read half-written).`
    }, 'router'), id);
  }

  /** A send() has no file to set aside, so the content goes with the notice. Mail from the app's own senders, which
   *  have no inbox, goes to god, so a mistyped target still surfaces to someone. */
  private reportRefusedSend(msg: HiveMessage): void {
    const reg = this.routingRegistry();
    const to = isRosterId(reg.agents, msg.from) ? msg.from : (reg.godId ?? 'god');
    this.routeMessage(this.normalize({
      to,
      act: 'inform',
      requires_reply: false,
      hops: msg.hops,
      subject: `[not delivered] ${msg.subject}`,
      body: `A message from ${msg.from} was not delivered: its recipient ${shortTarget(msg.to)} is not an agent on the roster or a known name.\n\n${msg.body}`
    }, 'system'));
  }

  /** See reportOutboxFailure. The notice carries `hops`, so the relay limit still bounds a sender that bounces. */
  private outboxFailed(stage: OutboxStage, outbox: string, f: string, id: string, error: unknown, hops = 0): void {
    reportOutboxFailure(stage, f, id, error, {
      log: (row) => this.appendLog(row),
      quarantine: () => quarantineOutboxFile(outbox, f),
      notify: (subject, body) => {
        // Only an exact roster id is told directly: a near match would hand this folder's notice to another agent.
        const reg = this.routingRegistry();
        const own = isRosterId(reg.agents, id);
        this.routeMessage(this.normalize({
          to: own ? id : reg.godId ?? 'god', act: 'inform', requires_reply: false, hops, subject,
          body: own ? body : `From the folder ${shortTarget(id)}, which is not an agent on the roster. ${body}`
        }, 'system'));
      }
    });
  }

  /** Whether a hive was ever here, so a missing registry means a lost roster and not a new hive: an agent has a folder,
   *  or the log records a spawn. An empty agents folder or log proves nothing, because setting up a hive creates them
   *  and other rows can be logged before the first agent. */
  private hiveIsEstablished(): boolean {
    const root = this.root();
    if (!root) return false;
    try {
      if (readdirSync(join(root, 'agents')).some((name) => !name.startsWith('.'))) return true;
    } catch { /* no agents folder yet */ }
    try {
      return readFileSync(join(root, 'log.jsonl'), 'utf8').includes('"kind":"spawn"');
    } catch {
      return false;
    }
  }

  private archivePending(id: string): boolean {
    return isRosterId(this.routingRegistry().agents, id) && existsSync(join(this.agentDir(id), ARCHIVE_PENDING));
  }

  /** Record what setArchived could not, now the registry can be read, and say so: the notice about why the worker ended
   *  could not be delivered at the time. The marker goes only once the record has landed. */
  private applyPendingArchives(roster: Registry): void {
    for (const id of readdirSync(this.agentsDir())) {
      const marker = join(this.agentsDir(), id, ARCHIVE_PENDING);
      if (!existsSync(marker)) continue;
      try {
        if (isRosterId(roster.agents, id)) {
          this.setArchived(id, true);
          if (this.readableRegistry()?.agents[id]?.archived !== true) continue;
          (roster.agents[id] as { archived?: boolean }).archived = true;
          this.send({ to: 'god', act: 'inform', subject: `[worker archived after registry repair] ${id}`, body: `${id} ended while the registry could not be read, so it is only now recorded as archived. Check the log for why it ended.` }, 'system');
        }
        rmSync(marker, { force: true });
      } catch (e) {
        console.error('[hive] pending archive not applied:', e);
      }
    }
  }

  private refuseRegistryWrite(agentId: unknown): never {
    this.appendLog({ kind: 'registry-write-refused', agentId: typeof agentId === 'string' && isFolderName(agentId) ? agentId : shortTarget(agentId) });
    throw new RegistryUnreadable('The agent registry could not be read, or changed while this agent was being added, so it was not added.');
  }

  private registryUnreadable = false;
  private passRegistry: Registry | null = null;

  /** The registry to decide by. Inside a routing pass or a send that is its one read, including for the routed observer
   *  and a send it makes: registry() would treat a failed later read as an empty roster and refuse valid mail. For
   *  reading only. Anything that writes the registry goes on using registry(), so it never writes a stale copy. */
  routingRegistry(): Registry {
    return this.passRegistry ?? this.registry();
  }

  private readableRegistry(): Registry | null {
    try {
      const parsed = JSON.parse(readFileSync(join(this.root()!, 'registry.json'), 'utf8')) as Partial<Registry> | null;
      const agents = parsed?.agents;
      return agents && typeof agents === 'object' && !Array.isArray(agents) ? parsed as Registry : null;
    } catch {
      return null;
    }
  }

  routeOnce(now = Date.now()): number {
    const root = this.root();
    if (!root) return 0;
    const agentsDir = join(root, 'agents');
    if (!existsSync(agentsDir)) return 0;
    // Who may send cannot be judged without a roster, so an unreadable one leaves all mail where it is until a later
    // pass can read it. registry() cannot serve here: it reads a failure as an empty roster, which refuses everyone.
    const roster = this.readableRegistry();
    if (!roster) {
      if (!this.registryUnreadable) this.appendLog({ kind: 'outbox-registry-unreadable' });
      this.registryUnreadable = true;
      return 0;
    }
    this.registryUnreadable = false;
    this.passRegistry = roster;
    try {
      this.applyPendingArchives(roster);
      return this.drainOutboxes(agentsDir, roster, now);
    } finally {
      this.passRegistry = null;
    }
  }

  private drainOutboxes(agentsDir: string, roster: Registry, now: number): number {
    // A sender may remove or rename a half-written file itself; forget it, so a
    // later file of the same name starts its own retry window.
    for (const p of this.malformedSince.keys()) if (!existsSync(p)) this.malformedSince.delete(p);
    let routed = 0;
    for (const id of readdirSync(agentsDir)) {
      const outbox = join(agentsDir, id, 'outbox');
      if (!existsSync(outbox)) continue;
      if (isRosterId(roster.agents, id)) setAsideUnlessFolder(join(outbox, '.sent'), (aside) => this.appendLog({ kind: 'sent-folder-set-aside', from: id, aside }));
      for (const f of readdirSync(outbox).sort()) { // in name order, so a burst is stamped in the order it was written
        if (!f.endsWith('.json')) continue;
        // The sender comes from this folder's name, read from disk, so an exact roster id has its exact folder.
        if (!isRosterId(roster.agents, id)) {
          this.outboxFailed('sender', outbox, f, id, undefined);
          continue;
        }
        const full = join(outbox, f);
        let stage: OutboxStage = 'read';
        let hops = 0;
        try {
          const raw = readFileSync(full, 'utf8');
          let text = raw;
          let partial: Partial<HiveMessage>;
          try {
            partial = JSON.parse(raw) as Partial<HiveMessage>;
          } catch {
            const repaired = repairLiteralLineBreaksInJsonStrings(raw);
            if (!repaired.changed) {
              this.dropMalformedAfterRetry(id, outbox, f, now);
              continue;
            }
            try {
              partial = JSON.parse(repaired.text) as Partial<HiveMessage>;
              text = repaired.text;
            } catch {
              this.dropMalformedAfterRetry(id, outbox, f, now);
              continue;
            }
            this.appendLog({
              kind: 'outbox-repair',
              from: id,
              file: f,
              repair: 'literal-line-break'
            });
          }
          this.malformedSince.delete(full);
          stage = 'normalize';
          const msg = this.normalize(partial, id);
          msg.from = id; // sender is authoritative — the owning directory
          hops = msg.hops;
          // Mail to the pipeline (in any case) is read before the repeat check: a repeat of it is the same sender
          // and the same validated payload, whatever its message id or file text.
          const intake = isPipelineName(msg.to) ? this.pipelineIntakeFor(msg, partial, text) : null;
          const sendable = { ...msg, conversation: partial.conversation, ...(intake ? { body: `${msg.body}\u0000${intake.kind === 'deliver' ? intake.key : text}` } : {}) };
          if (this.recentSends.isRepeat(sendable, join(outbox, '.sent'), now)) { stage = 'archive'; this.appendLog({ kind: 'outbox-duplicate', from: id, file: f, archived: moveWithoutReplacing(full, join(outbox, '.sent'), (n) => (n === 0 ? `dup-${f}` : `dup-${n}-${f}`)) }); continue; } // written again after it was routed: file it, deliver nothing
          // An agent's payload is read only on mail to the pipeline; elsewhere it is dropped (normalize never copies it).
          if (!intake && partial !== null && typeof partial === 'object' && Object.hasOwn(partial, 'payload')) {
            this.appendLog({ kind: 'payload-dropped', from: id, to: shortTarget(msg.to), id: msg.id });
          }
          stage = 'route';
          if (intake) {
            // Remembered as routed only when the conductor took it, so a refused message never holds back its resend.
            const outcome = this.routeToPipeline(msg, intake);
            if (outcome === 'undelivered') { this.outboxFailed('not-delivered', outbox, f, id, undefined, hops); continue; }
            if (outcome === 'taken') this.recentSends.routed(sendable, now);
          } else {
            if (!this.routeMessage(msg)) {
              this.outboxFailed(isKnownTarget(this.routingRegistry().agents, msg.to, this.agentsDir()) ? 'not-delivered' : 'recipient', outbox, f, id, undefined, hops);
              continue;
            }
            this.recentSends.routed(sendable, now);
          }
          stage = 'archive';
          const stamp = stampSentCopy(join(outbox, '.sent'), archiveOutboxFile(outbox, f), msg); if (stamp !== 'stamped') this.appendLog({ kind: `sent-stamp-${stamp}`, from: id, file: f }); // archive, don't reprocess
          routed++;
        } catch (error) {
          // Set it aside so we don't spin on it, and say so.
          this.outboxFailed(stage, outbox, f, id, error, hops);
        }
      }
    }
    if (routed > 0) this.commit(`hive: routed ${routed} message(s)`);
    return routed;
  }

  // — read helpers (for IPC / UI) —

  registry(): Registry {
    const root = this.root();
    if (!root) return { godId: null, agents: {} };
    return this.readJson<Registry>(join(root, 'registry.json'), { godId: null, agents: {} });
  }
  board(): string {
    const root = this.root();
    return root && existsSync(join(root, 'board.md')) ? readFileSync(join(root, 'board.md'), 'utf8') : '';
  }
  tasks(): unknown {
    const root = this.root();
    return root ? this.readJson(join(root, 'tasks.json'), { tasks: [] }) : { tasks: [] };
  }

  /** Edit the ledger against its on-disk cards under the ledger lock, then log
   *  and commit. `mutate` returning null leaves the ledger untouched. Returns
   *  whether anything was written. An unreadable tasks.json is refused (throws)
   *  and left as it is: edited as if empty, it would be replaced by a ledger
   *  holding only this edit.
   *
   *  The result MERGES over the on-disk cards by id instead of clobbering them.
   *  Writers hold PARTIAL models of a card — the renderer's kanban parser knows
   *  nine fields, the god writes as many as the work needs (`result`, the
   *  verbatim Slack reply posted back to the user; `repo`; `scope`; `origin`;
   *  `commit`; …) — so an unmentioned field keeps its on-disk value. The list
   *  `mutate` returns is the membership: a card it leaves out is deleted.
   *
   *  There is deliberately no method that writes a whole list a caller read
   *  earlier: that list deletes every card added since it was read. Edits go
   *  through addTask, patchTask and deleteTask, which decide under the lock.
   *
   *  The wait for the lock is short (TASK_LEDGER_WAIT_MS). Every caller runs on
   *  the app's main thread, where the wait blocks every window; a healthy
   *  holder keeps the lock for milliseconds, so a longer wait only freezes the
   *  app while a stuck holder is sorted out. The caller gets a
   *  TaskLedgerLockTimeout naming the holder and can try again. */
  private updateTasks(mutate: (current: HiveTask[]) => HiveTask[] | null): boolean {
    const root = this.root();
    if (!root) return false;
    this.ensureHive();
    const merged = updateTaskLedgerFile(join(root, 'tasks.json'), (current) => mutate(current as HiveTask[]), { waitMs: TASK_LEDGER_WAIT_MS });
    if (!merged) return false;
    this.appendLog({ kind: 'tasks', count: merged.length });
    this.commit(`hive: tasks (${merged.length})`);
    return true;
  }

  /** Append one card against the latest on-disk ledger. Renderer callers must
   *  use this instead of re-writing a collection they read before another
   *  source (webhook, Slack, god, voice) added work. Idempotent by task id. */
  addTask(task: HiveTask): boolean {
    return this.updateTasks((tasks) => (tasks.some((current) => current?.id === task.id) ? null : [...tasks, task]));
  }

  /** Patch one card against the latest on-disk ledger, preserving unrelated
   *  cards and fields (notably webhook.tokenHash and Slack thread metadata). */
  patchTask(id: string, patch: Partial<Omit<HiveTask, 'id'>>): boolean {
    return this.updateTasks((tasks) => {
      const index = tasks.findIndex((task) => task?.id === id);
      if (index < 0) return null;
      const next = tasks.slice();
      next[index] = { ...tasks[index], ...patch, id };
      return next;
    });
  }

  /** Answer or dismiss one ask on card `id`, named by its place, question and time, against the latest on-disk
   *  ledger. Only that entry changes, and only by `fields`: every other entry, and any field of that entry the
   *  board does not know (a Slack thread an ask was posted in), is kept. An ask answered or dismissed by
   *  another writer first is left as that writer left it. */
  settleAsk(id: string, ref: AskRef, fields: { a: string; answeredAt: string } | { dismissedAt: string }): 'settled' | 'already-answered' | 'gone' {
    let outcome: 'settled' | 'already-answered' | 'gone' = 'gone';
    this.updateTasks((tasks) => {
      const r = settleAsk(tasks, id, ref, fields);
      outcome = r.outcome;
      return r.next as HiveTask[] | null;
    });
    return outcome;
  }

  /** Delete only the named card from the latest on-disk ledger. */
  deleteTask(id: string): boolean {
    return this.updateTasks((tasks) => {
      const next = tasks.filter((task) => task?.id !== id);
      return next.length === tasks.length ? null : next;
    });
  }
  /** The roster id a caller's `id` means. Throws AgentIdError otherwise; IPC handlers run this so the caller sees why. */
  checkAgentId(id: unknown): string {
    const reg = this.routingRegistry();
    return agentFolderId(reg.agents, reg.godId, join(this.root() ?? '', 'agents'), id);
  }
  /** The agents a read naming no agent covers: the roster, not whatever folders exist. A folder with no entry can hold
   *  anything, so it is left out and logged, once per folder since the voice layer reads often. */
  private rosterOwners(agentsDir: string): string[] {
    const agents = this.registry().agents;
    const folders = readdirSync(agentsDir);
    for (const name of folders) {
      if (name.startsWith('.') || Object.prototype.hasOwnProperty.call(agents, name) || this.skippedVoiceFolders.has(name)) continue;
      this.skippedVoiceFolders.add(name);
      this.appendLog({ kind: 'voice-folder-skipped', folder: shortTarget(name) });
    }
    return Object.keys(agents).filter((id) => isRosterId(agents, id) && folders.includes(id)).sort();
  }
  private readonly skippedVoiceFolders = new Set<string>();

  /** The options of a voiceMessages call from IPC, with any agent checked. */
  checkedVoiceOptions(opts: unknown): { agentId?: string; id?: string; limit?: number; includeArchived?: boolean } {
    if (!opts || typeof opts !== 'object') return {};
    const checked = { ...(opts as { agentId?: unknown }) };
    if (checked.agentId !== undefined) checked.agentId = this.checkAgentId(checked.agentId);
    return checked as { agentId?: string };
  }
  /** The folder for a caller's id, or null with no path built. These readers keep answering "nothing" to an id they
   *  do not know, because the app's own timers call them. */
  private callerDir(id: unknown): string | null {
    try { return this.agentDir(this.checkAgentId(id)); } catch { return null; }
  }
  memory(id: string): string {
    const dir = this.callerDir(id);
    if (dir === null) return '';
    const p = join(dir, 'memory.md');
    return existsSync(p) ? readFileSync(p, 'utf8') : '';
  }
  /** Whether an agent has recorded NON-TRIVIAL memory — i.e. has appended real
   *  notes beyond the boilerplate header ensureAgent seeds. Lets the voice
   *  read-layer answer "what has the team remembered" and enumerate who has
   *  anything worth reading (every registered agent technically has a memory.md,
   *  but most of the floor's history lives in a handful of them). Cheap: reads a
   *  small markdown file; never throws. Works for ANY id, active OR archived. */
  hasMemory(id: string): boolean {
    const dir = this.callerDir(id);
    if (dir === null) return false;
    const p = join(dir, 'memory.md');
    if (!existsSync(p)) return false;
    try {
      // A fresh seed is ~90 chars (one header line + the prompt). Anything
      // meaningfully longer means the agent appended durable facts.
      return readFileSync(p, 'utf8').trim().length > 200;
    } catch { return false; }
  }
  /** The mid-turn mail line for an agent (mailLine.ts), or null; taking it empties the agent's summary. In memory
   *  only: no folder is read. */
  takeMailLine(id: string): string | null {
    return this.pendingMail.take(id);
  }
  /** Forget an agent's mail summary when its turn ends. */
  clearMailLine(id: string): void {
    this.pendingMail.clear(id);
  }
  inbox(id: string): HiveMessage[] {
    const dir = this.callerDir(id);
    return dir === null ? [] : this.listMessages(join(dir, 'inbox'));
  }
  /** Read an agent's OUTBOX (messages it has authored/sent). Symmetric with
   *  inbox(); the router drains live outbox files into recipients' inboxes and
   *  archives the original under outbox/.sent, so a sent message survives there. */
  outbox(id: string): HiveMessage[] {
    const dir = this.callerDir(id);
    return dir === null ? [] : this.listMessages(join(dir, 'outbox'));
  }

  /**
   * Voice read-layer: recent message CONTENT (inbox + outbox bodies) for the
   * operator briefing, REDACTED main-side. This is the message-content half of
   * the voice query surface (the activity half is logTail()).
   *
   * Modes:
   *   - { id }                → the single message with that id, wherever it lives.
   *   - { agentId }           → recent messages in that agent's mailbox only.
   *   - {}                    → recent messages across the whole floor, newest first.
   * `limit` caps the list (default 12, max 40); `includeArchived` (default true)
   * also reads the handled subfolders (inbox/.done, outbox/.sent).
   *
   * SECURITY: every subject + body is passed through redactSecrets() here, in
   * main, so no secret and no raw body ever crosses IPC. Delivered messages exist
   * in both the sender's outbox/.sent and the recipient's inbox/.done; we dedup
   * by message id so each appears once.
   */
  voiceMessages(opts: { agentId?: string; id?: string; limit?: number; includeArchived?: boolean } = {}): VoiceMessage[] {
    const root = this.root();
    if (!root) return [];
    const agentsDir = join(root, 'agents');
    if (!existsSync(agentsDir)) return [];

    const wantId = typeof opts.id === 'string' ? opts.id.trim() : '';
    const onlyAgent = typeof opts.agentId === 'string' ? opts.agentId.trim() : '';
    const includeArchived = opts.includeArchived !== false; // default true

    let owners: string[];
    try {
      owners = onlyAgent
        ? (this.callerDir(onlyAgent) === null ? [] : [this.checkAgentId(onlyAgent)])
        : this.rosterOwners(agentsDir);
    } catch {
      return [];
    }

    const seen = new Set<string>();
    const out: VoiceMessage[] = [];
    for (const owner of owners) {
      const base = this.agentDir(owner);
      const folders: Array<{ dir: string; direction: 'inbox' | 'outbox'; archived: boolean }> = [
        { dir: join(base, 'inbox'), direction: 'inbox', archived: false },
        { dir: join(base, 'outbox'), direction: 'outbox', archived: false }
      ];
      if (includeArchived) {
        folders.push({ dir: join(base, 'inbox', '.done'), direction: 'inbox', archived: true });
        folders.push({ dir: join(base, 'outbox', '.sent'), direction: 'outbox', archived: true });
      }
      for (const f of folders) {
        for (const m of this.listMessages(f.dir)) {
          if (!m || typeof m.id !== 'string' || seen.has(m.id)) continue;
          seen.add(m.id);
          if (wantId && m.id !== wantId) continue;
          out.push({
            id: m.id,
            conversation: m.conversation,
            from: m.from,
            to: m.to,
            act: m.act,
            subject: redactSecrets(m.subject),
            body: redactSecrets(m.body),
            requires_reply: !!m.requires_reply,
            direction: f.direction,
            owner,
            archived: f.archived,
            created_at: m.created_at
          });
        }
      }
    }

    // Newest first by ISO created_at (lexicographic == chronological for ISO-8601).
    out.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
    if (wantId) return out.slice(0, 1);
    const lim = typeof opts.limit === 'number' && isFinite(opts.limit)
      ? Math.max(1, Math.min(40, Math.round(opts.limit)))
      : 12;
    return out.slice(0, lim);
  }
  /** Count undrained inbox messages for an agent (cheap — for the fleet snapshot). */
  inboxBacklog(id: string): number {
    const owner = this.callerDir(id);
    if (owner === null) return 0;
    const dir = join(owner, 'inbox');
    if (!existsSync(dir)) return 0;
    try { return readdirSync(dir).filter((f) => f.endsWith('.json')).length; } catch { return 0; }
  }
  /** Install the Antigravity (`agy`) lifecycle-hook bridge: write the normalizer
   *  shim and merge a `munder-hive` hook group into agy's global hooks.json so a
   *  Gemini worker reports PreToolUse/PostToolUse/Stop/PreInvocation/PostInvocation
   *  to this HookServer (live status + guarded idle delivery), reusing the Claude pipeline.
   *
   *  Two agy-isms handled: (1) antigravity-cli#49 — agy LOADS hooks from
   *  `~/.gemini/antigravity-cli/hooks.json` but TRIGGERS from `~/.gemini/config/
   *  hooks.json`, so we write BOTH; (2) on Windows commands go to cmd.exe and
   *  agy mangles embedded quotes, so that platform retains the legacy form.
   *  Runtime-scoped by AGENT_ID (the shim no-ops for non-hive agy sessions), so
   *  this global config never disturbs the user's own `agy` usage. Best-effort,
   *  idempotent (only our own group is overwritten). */
  private installAgyHooks(): void {
    const root = this.root();
    if (!root) return;
    const shim = join(root, 'bin', 'agy-hook.cjs');
    mkdirSync(join(root, 'bin'), { recursive: true });
    writeFileSync(shim, AGY_HOOK_SHIM, 'utf8');
    // Bundled node, not bare `node` — agy's hooks run with a stripped PATH too.
    const command = (event: string) => process.platform === 'win32'
      ? this.nodeRunUnquoted(shim, event)
      : this.nodeRun(shim, event);
    const tool = (event: string) => ({
      matcher: '*',
      hooks: [{ type: 'command', command: command(event), timeout: 0 }]
    });
    const plain = (event: string) => ({
      hooks: [{ type: 'command', command: command(event), timeout: 0 }]
    });
    const group = {
      PreToolUse: [tool('PreToolUse')],
      PostToolUse: [tool('PostToolUse')],
      PreInvocation: [plain('PreInvocation')],
      PostInvocation: [plain('PostInvocation')],
      Stop: [plain('Stop')]
    };
    const gem = join(homedir(), '.gemini');
    for (const p of [join(gem, 'config', 'hooks.json'), join(gem, 'antigravity-cli', 'hooks.json')]) {
      try {
        mkdirSync(dirname(p), { recursive: true });
        let existing: Record<string, unknown> = {};
        if (existsSync(p)) {
          try { existing = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>; } catch { existing = {}; }
        }
        existing['munder-hive'] = group;
        writeFileSync(p, JSON.stringify(existing, null, 2), 'utf8');
      } catch { /* best-effort per file */ }
    }
  }

  /** Official Google Gemini CLI lifecycle bridge. Gemini's hook payload is
   *  already snake_case; the shim maps event names into HookServer's common
   *  vocabulary and translates deny/steering replies back to Gemini.
   *
   *  The system settings path is per agent. Gemini merges object and array
   *  settings across layers, so auth and user settings remain in their normal
   *  GEMINI_CLI_HOME while this trusted bridge stays isolated. */
  private installGeminiHooks(dir: string): string {
    const home = join(dir, '.gemini-hive');
    const settingsPath = join(home, 'system-settings.json');
    try {
      mkdirSync(home, { recursive: true });
      const shim = join(home, 'gemini-hook.cjs');
      writeFileSync(shim, GEMINI_HOOK_SHIM, 'utf8');
      const hook = (name: string, matcher?: string) => ({
        ...(matcher ? { matcher } : {}),
        sequential: true,
        hooks: [{
          name: `munder-hive-${name}`,
          type: 'command',
          command: process.platform === 'win32'
            ? this.nodeRunUnquoted(shim)
            : this.nodeRun(shim),
          timeout: 30000
        }]
      });
      const settings = {
        hooksConfig: { enabled: true, notifications: false },
        hooks: {
          SessionStart: [hook('session-start')],
          BeforeAgent: [hook('before-agent')],
          BeforeTool: [hook('before-tool', '.*')],
          AfterTool: [hook('after-tool', '.*')],
          AfterAgent: [hook('after-agent')]
        }
      };
      writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
    } catch (e) { console.error('[hive] installGeminiHooks failed:', e); }
    return settingsPath;
  }

  /** The lifecycle hooks a generated Codex config carries: these events, each running the hook runtime with this timeout
   *  (seconds); null when there is no hook runtime. installCodexHooks writes exactly this, and the write-roots dry run compares a
   *  generated config's [hooks] against it. */
  codexAppHooks(): { events: string[]; command: string; timeout: number } | null {
    // Preserve the existing Windows .cmd shape: nested command quotes pass
    // through a different shell stack there (#350). The reported Codex bug
    // is POSIX, where ordinary shell quoting is both necessary and verified.
    const command = this.hookCommand(process.platform !== 'win32');
    if (!command) return null;
    return { events: ['PreToolUse', 'PostToolUse', 'Stop', 'SubagentStop', 'SessionStart', 'UserPromptSubmit', 'PreCompact', 'PostCompact'], command, timeout: 30 };
  }
  /** Codex lifecycle-hook bridge → full hive parity for a `codex` worker (live
   *  status + Stop→inbox-drain), the codex counterpart of installAgyHooks().
   *
   *  Codex's hook contract is already Claude-shaped: snake_case stdin
   *  (hook_event_name/tool_name/tool_input/session_id/cwd) and a matching response
   *  contract, where `Stop` honoring {decision:'block',reason} means "continue,
   *  using reason as the next prompt" — exactly what drainForStop() returns. So we
   *  reuse the Claude `cth-hook` shim VERBATIM (no translator, unlike agy) and let
   *  HookServer handle everything unchanged.
   *
   *  ISOLATION: rather than mutate the user's global Codex configuration (which
   *  also holds their login), we point this worker at a PER-AGENT CODEX_HOME
   *  (codexSeatHome: outside the hive, where no agent's sandbox can write it) holding our own config.toml
   *  with `[hooks]` tables — so the hooks fire ONLY for hive workers and a personal
   *  `codex` run is untouched. Rollout directories are linked into that isolated
   *  home from namespaced paths under the standard global scan roots. The user's
   *  ~/.codex/auth.json is linked in and their config.toml is copied + extended
   *  (login + model/provider/trust settings still apply).
   *  Returns the CODEX_HOME path for the caller to put in the worker's env. */
  private installCodexHooks(dir: string, cwd: string, agentId: string, writableRoots: string[] = [], scoped = false): string {
    // Computed, never read from the agent folder (codexSeatHome.ts). A spawn whose
    // roots reach it was refused before anything was created (hookVerdict).
    const home = codexSeatHome(dir, agentId);
    try {
      // The home must be a real folder: a link (dangling or not) would send every
      // write below somewhere the app did not choose. Checked before any write.
      const realFolder = (): void => {
        const st = lstatSync(home, { throwIfNoEntry: false });
        if (st && (st.isSymbolicLink() || !st.isDirectory())) {
          throw new CodexHomeRefused(`Codex home ${home} is ${st.isSymbolicLink() ? 'a link' : 'not a folder'}; it must be a real folder the app made`);
        }
      };
      realFolder();
      mkdirSync(home, { recursive: true, mode: 0o700 });
      realFolder();
      // An agent that ran before homes moved out of the agent folder keeps its
      // history: an allowlist of files is copied once, as data. The old folder
      // is left exactly as it was; the owner removes it.
      const migrated = migrateSeatHome(dir, home);
      if (migrated) this.appendLog({ kind: 'codex-home-migrated', agentId, from: migrated.from, to: home, copied: migrated.copied, skipped: migrated.skipped, finished: migrated.finished });
      const userHome = join(homedir(), '.codex');
      // Symlink the user's login so the isolated home authenticates as them.
      // (config.toml is NOT symlinked — we write our own below, seeded from theirs,
      // because it must carry our [hooks] tables.) Fall back to copy where symlinks
      // need privilege (Windows). Idempotent — skip if already linked.
      const authSrc = join(userHome, 'auth.json');
      const authDest = join(home, 'auth.json');
      if (existsSync(authSrc) && !existsSync(authDest)) {
        try { symlinkSync(authSrc, authDest); }
        catch { try { copyFileSync(authSrc, authDest); } catch { /* best-effort */ } }
      }
      // The managed app-server daemon used by Codex Remote Control is launched
      // from the standalone install rooted at $CODEX_HOME/packages. Share the
      // user's installed binaries without duplicating them into every agent.
      const packagesSrc = join(userHome, 'packages');
      const packagesDest = join(home, 'packages');
      if (existsSync(packagesSrc) && !existsSync(packagesDest)) {
        try {
          symlinkSync(packagesSrc, packagesDest, process.platform === 'win32' ? 'junction' : 'dir');
        } catch { /* remote integration falls back to a local TUI if unavailable */ }
      }
      // Wire lifecycle hooks via config.toml `[hooks]` tables — the user-layer
      // discovery surface Codex actually scans. (A bare $CODEX_HOME/hooks.json is
      // a user-layer source too: codex-cli 0.167 lists it as an enabled user hook
      // and runs it once trusted. We do not write one; that it would run is why
      // the home must sit where no agent's sandbox can write.) We seed
      // this config.toml from the user's (their model/provider/trust settings carry
      // over) and append a `[[hooks.<Event>]]` group per event, each pointing at the
      // SAME cth-hook shim — reused verbatim (Codex's hook payload + response are
      // already Claude-shaped, so HookServer/drainForStop run unchanged). Regenerated
      // each spawn (idempotent). Serialize the generated command as a TOML basic
      // string; JSON string escaping is compatible here and, on POSIX, preserves
      // the embedded quotes required when a user-selected hive path has spaces.
      // NOTE: hooks fire in INTERACTIVE codex sessions (how hive workers run),
      // not in headless `codex exec`.
      //
      // `timeout` IS SECONDS HERE — do NOT copy Claude's `timeout: 0` sentinel into
      // this file. Codex parses the key as `timeout_sec` and normalizes it with
      // `timeout_sec.unwrap_or(600).max(1)`, so 0 does not mean "no timeout": it is
      // floored to ONE SECOND, the shortest budget there is. That shipped through
      // v0.3.7 and made every codex worker log `SessionStart hook (failed) — hook
      // timed out after 1s` (same for UserPromptSubmit), because each hook cold-starts
      // the Electron binary via hive-node and then waits on hooks.sock — measured
      // 0.08-0.16s idle but 0.6-0.7s under 8 concurrent spawns, which is exactly what
      // session start and prompt dispatch look like. 30s clears that by two orders of
      // magnitude while still capping a wedged shim well before its own 5s internal
      // cap stops mattering; bare omission (600s) would leave a hang looking like a
      // freeze. Verify any change with codex's own resolver, no model spend:
      // `codex app-server` → initialize → `hooks/list` reports the normalized
      // timeoutSec per event.
      this.writeCodexConfig(home, cwd, writableRoots, scoped);

      // Keep each worker's CODEX_HOME isolated while putting its rollout data
      // below Codex's standard scan roots. External usage tools can then discover
      // the sessions without understanding the hive's private directory layout.
      this.exposeCodexDataDirs(home, userHome, agentId);
    } catch (e) {
      if (e instanceof CodexHomeRefused) throw e;
      // With a hook runtime set, a Codex seat without its generated hook config would start unhooked: not best-effort.
      if (this.hookRuntimeDir) throw new HookRuntimeUnavailable(`the Codex hook config could not be written (${(e as Error)?.message ?? e})`);
      // Without one no hooks are generated, but a home left half-prepared (or holding an older config) is still not launched.
      throw new CodexHomeRefused(`Codex home ${home} could not be prepared (${(e as Error)?.message ?? e})`);
    }
    return home;
  }

  /** A resume that runs this agent in the home of the agent that owns the session: that home's config.toml is
   *  written fresh for this spawn (its working folder, its write roots, the app's hooks) before the trust step,
   *  as a fresh spawn's own is. The caller has checked the home is one of the computed ones. */
  prepareResumedCodexHome(agentId: string, cwd: string, home: string, extra: string[] = [], spawnId: string = agentId): void {
    const root = this.root();
    if (!root) throw new Error('the hive folder is not known');
    const dir = this.agentDir(agentId);
    // Scoped roots as this spawn's provisioning decided them, not as the setting reads now nor as another spawn did.
    const found = this.spawnScopes.get(spawnId);
    const scope = found && found.agentId === agentId ? found : undefined;
    const scoped = scope?.scoped === true;
    this.writeCodexConfig(home, cwd, this.sandboxWritableDirs({ id: agentId, name: agentId, cwd, isGod: scope?.isGod === true } as AgentMeta, dir, root, extra, scoped), scoped);
  }

  /** The generated config.toml for a Codex home: the owner's config, the app's lifecycle hooks, directory trust for
   *  `cwd` and the extra writable roots. Always a whole new file, renamed into place. */
  private writeCodexConfig(home: string, cwd: string, writableRoots: string[], scoped = false): void {
    const userHome = join(homedir(), '.codex');
    const app = this.codexAppHooks();
    const ownerToml = existsSync(join(userHome, 'config.toml'))
      ? readFileSync(join(userHome, 'config.toml'), 'utf8') : '';
    let config = ownerToml;
    if (app) {
      config += '\n# --- munder-hive lifecycle hooks (auto-generated; do not edit) ---\n';
      for (const ev of app.events) {
        config += `\n[[hooks.${ev}]]\n[[hooks.${ev}.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(app.command)}\ntimeout = ${app.timeout}\n`;
      }
    }
    // Directory trust. A fresh config dir has never answered Codex's "do you
    // trust this directory?" prompt, so an agent launched into one stops on it
    // before its first turn and, with nobody at the keyboard, never resumes.
    // Pressing Yes persists exactly the table below, and pre-seeding it is the
    // ONLY suppression there is — no flag or env skips the prompt (in
    // particular `--dangerously-bypass-approvals-and-sandbox` governs command
    // approval, not trust) and a `-c projects…` override is not persisted, so
    // it does not read as an answer. Trust the FINAL working directory: by the
    // time this runs, isolation has resolved, so `cwd` is the agent's git
    // worktree when one was created and the original repo when it fell back —
    // one path, always the one the CLI will actually open in. Canonical
    // (realpath) spelling, because Codex resolves the directory before looking
    // it up and `/tmp/x` would never match its `/private/tmp/x`.
    let trusted = cwd;
    try { trusted = realpathSync(cwd); } catch { /* not on disk yet — best spelling we have */ }
    config += codexTrustEntry(trusted);
    // Scoped: exactly the seat's roots, none inherited from the owner's config (withOnlyCodexWritableRoots).
    config = scoped ? withOnlyCodexWritableRoots(config, writableRoots) : withCodexWritableRoots(config, writableRoots);
    // Always a whole new file, renamed into place: a stale config.toml (or a
    // link standing in for it) is replaced, never written through or kept.
    const configTmp = join(home, `.config.toml.${process.pid}.${shortRand()}`);
    writeFileSync(configTmp, config, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try { renameSync(configTmp, join(home, 'config.toml')); }
    catch (e) { rmSync(configTmp, { force: true }); throw e; }
    // What was written, kept in memory: the trust step compares what Codex lists against this, never against the file.
    this.codexConfigsWritten.set(resolvePath(home), { hooks: app, ownerToml });
  }

  /** The hooks the app last wrote into this home's config.toml, and the owner's config it copied there, as held in
   *  memory when it wrote them; undefined when it has written none this run. */
  codexConfigWritten(home: string): CodexConfigWritten | undefined {
    return this.codexConfigsWritten.get(resolvePath(home));
  }

  private exposeCodexDataDirs(home: string, userHome: string, agentId: string): void {
    // A failure refuses the spawn (installCodexHooks): a home without its rollout
    // links would start a session whose history nothing else can find.
    for (const kind of ['sessions', 'archived_sessions'] as const) this.exposeCodexDataDir(home, userHome, agentId, kind);
  }

  private moveCodexDataDir(from: string, to: string): void {
    try {
      renameSync(from, to);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
      cpSync(from, to, { recursive: true, force: false, errorOnExist: true });
      rmSync(from, { recursive: true, force: true });
    }
  }

  private exposeCodexDataDir(
    home: string,
    userHome: string,
    agentId: string,
    kind: 'sessions' | 'archived_sessions'
  ): void {
    const root = this.root();
    if (!root) return;
    if (!agentId || basename(agentId) !== agentId || agentId === '.' || agentId === '..') {
      throw new Error(`invalid agent id: ${agentId}`);
    }
    const source = join(home, kind);
    const scanRoot = join(userHome, kind, 'munder-difflin');
    const hiveId = createHash('sha1').update(root).digest('hex').slice(0, 12);
    const target = join(scanRoot, hiveId, agentId);

    let sourceStat: ReturnType<typeof lstatSync> | null = null;
    try { sourceStat = lstatSync(source); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }

    if (sourceStat?.isSymbolicLink()) {
      let current: string | null = null;
      try { current = realpathSync(source); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        unlinkSync(source);
        sourceStat = null;
      }
      if (current) {
        const rel = relative(realpathSync(scanRoot), current);
        const scope = dirname(rel);
        if (rel && !rel.startsWith('..') && !isAbsolute(rel)
          && dirname(scope) === '.' && basename(rel) === agentId) return;
        throw new Error(`${source} points outside ${scanRoot}`);
      }
    }
    if (sourceStat && !sourceStat.isDirectory()) throw new Error(`${source} is not a directory`);

    mkdirSync(dirname(target), { recursive: true });
    if (sourceStat) {
      if (existsSync(target)) {
        if (readdirSync(target).length > 0) throw new Error(`${source} and ${target} both contain data`);
        rmSync(target, { recursive: true, force: true });
      }
      this.moveCodexDataDir(source, target);
    } else if (!existsSync(target)) {
      mkdirSync(target, { recursive: true });
    }

    try {
      symlinkSync(target, source, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (e) {
      if (!existsSync(source) && existsSync(target)) {
        try { this.moveCodexDataDir(target, source); } catch { /* data remains at target */ }
      }
      throw e;
    }
  }

  /** Remove rollout directories moved under the user's standard Codex scan
   *  roots before a full hive reset removes the isolated CODEX_HOME links. */
  removeExposedCodexData(): void {
    const root = this.root();
    if (!root) return;
    const agents = join(root, 'agents');
    if (!existsSync(agents)) return;
    const userHome = join(homedir(), '.codex');

    for (const entry of readdirSync(agents, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const kind of ['sessions', 'archived_sessions'] as const) {
        const source = join(codexSeatHome(join(agents, entry.name), entry.name), kind);
        try {
          if (!lstatSync(source).isSymbolicLink()) continue;
          const target = realpathSync(source);
          const scanRoot = realpathSync(join(userHome, kind, 'munder-difflin'));
          const rel = relative(scanRoot, target);
          const scope = dirname(rel);
          if (!rel || rel.startsWith('..') || isAbsolute(rel)
            || dirname(scope) !== '.' || basename(rel) !== entry.name) continue;
          rmSync(target, { recursive: true, force: true });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
            console.error('[hive] removeExposedCodexData failed:', e);
          }
        }
      }
    }
  }

  /** Pi (earendil-works) bridge. Pi has a rich `pi.on(event, …)` lifecycle but no
   *  Claude-shaped hook file; instead we drop a bundled EXTENSION into a PER-AGENT
   *  PI_CODING_AGENT_DIR (so the user's global ~/.pi is never mutated) that, when Pi
   *  loads it, posts cth-hook-shaped payloads to HIVE_SOCK on tool_call/agent_end and
   *  auto-approves tool calls when the floor is in auto mode (HIVE_AUTO_APPROVE).
   *  Emitting an `agent_end`→`Stop` keeps the harness status in step (→ idle), which
   *  lets the renderer idle inbox-wake nudge deliver mail. Returns the per-agent dir
   *  for PI_CODING_AGENT_DIR.
   *
   *  LIVE-UNVERIFIED: Pi's exact extension-discovery path + event API need BYOK keys
   *  to confirm; this is written best-effort and wrapped so a wrong guess can never
   *  break the spawn. The renderer nudge is the guaranteed drain regardless. */
  private installPiHooks(dir: string): string {
    const home = join(dir, '.pi-agent');
    try {
      // Pi discovers extensions under its agent dir; we write to the documented
      // `extensions/` location (and keep it isolated per agent).
      const extDir = join(home, 'extensions');
      mkdirSync(extDir, { recursive: true });
      writeFileSync(join(extDir, 'hive-bridge.js'), PI_EXTENSION, 'utf8');
      // A manifest so Pi auto-loads the extension on start (best-effort; harmless if
      // Pi ignores it). Kept minimal and hive-authored.
      const manifest = { name: 'munder-hive-bridge', version: '0.3.2', main: 'extensions/hive-bridge.js', auto: true };
      writeFileSync(join(home, 'extensions.json'), JSON.stringify(manifest, null, 2), 'utf8');

      const userPiDir = join(homedir(), '.pi', 'agent');
      for (const fileName of ['models.json', 'models-store.json'] as const) {
        try {
          const data = readFileSync(join(userPiDir, fileName), 'utf8');
          writeFileSync(join(home, fileName), data, 'utf8');
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`[hive] installPiHooks copy ${fileName} failed:`, e);
        }
      }
    } catch (e) { console.error('[hive] installPiHooks failed:', e); }
    return home;
  }

  /** OpenCode (anomalyco/opencode) bridge — god Decision 1 (native plugin, not proxy).
   *  OpenCode has no Claude-shaped Stop hook, but its plugin API exposes a real
   *  `session.idle` lifecycle event. We drop a bundled PLUGIN into a PER-AGENT config
   *  dir's `plugin/` folder (OpenCode auto-loads `*.js` plugins from there) that posts
   *  HIVE_SOCK payloads on tool.execute.before/after + session.idle — the same
   *  Stop→drain semantics as codex's hooks, provider-agnostic, no traffic interception.
   *  Returns the config dir for OPENCODE_CONFIG_DIR (isolates from ~/.config/opencode).
   *
   *  LIVE-UNVERIFIED: plugin auto-load + session.idle firing + the inject path need
   *  BYOK keys to confirm; written best-effort, wrapped so it can't break the spawn.
   *  The renderer idle inbox-wake nudge is the guaranteed drain fallback. */
  private installOpenCodePlugin(dir: string, theme?: 'light' | 'dark'): string {
    const home = join(dir, '.opencode');
    try {
      // Theme: OpenCode's `system` theme keeps the terminal's own fg/bg (xterm's,
      // which already follows the app theme) and builds its greys from the
      // detected background, so it reads right on light AND dark. Written to
      // tui.json (current builds) and opencode.json (older builds read `theme`
      // there and migrate it; the migration skips when tui.json already exists).
      // Per-agent dir only, the user's ~/.config/opencode is never touched.
      if (theme) {
        mkdirSync(home, { recursive: true });
        const choice = { theme: 'system' };
        writeFileSync(join(home, 'tui.json'), JSON.stringify({ $schema: 'https://opencode.ai/tui.json', ...choice }, null, 2), 'utf8');
        writeFileSync(join(home, 'opencode.json'), JSON.stringify({ $schema: 'https://opencode.ai/config.json', ...choice }, null, 2), 'utf8');
      }
      // BOTH `plugin/` and `plugins/`. OpenCode's current docs specify `plugins/`
      // (plural); older builds — and the shape this bridge was originally written
      // against — auto-load from `plugin/` (singular). Since the whole bridge is
      // LIVE-UNVERIFIED (no BYOK keys to prove which the installed version reads),
      // guessing one of them is a coin flip whose losing side is silent: the plugin
      // simply never loads and the agent's only inbox drain becomes the renderer
      // nudge. Writing the same ~2KB file twice costs nothing, is idempotent, and
      // is correct whichever directory the installed OpenCode actually scans.
      for (const name of ['plugin', 'plugins']) {
        const pluginDir = join(home, name);
        mkdirSync(pluginDir, { recursive: true });
        writeFileSync(join(pluginDir, 'hive-bridge.js'), OPENCODE_PLUGIN, 'utf8');
      }
    } catch (e) { console.error('[hive] installOpenCodePlugin failed:', e); }
    return home;
  }

  /** Crush (charmbracelet/crush) proxy routing. Crush has NO base-URL env override, so
   *  the generic proxy env-rewrite is a no-op for it; instead we write a per-agent
   *  CRUSH_GLOBAL_CONFIG whose standard providers' `base_url` all point at the loopback
   *  proxy (so whatever model the worker picks, its LLM traffic routes through the
   *  sidecar → synthesized Status/Stop/cost → status goes idle → the terminal
   *  work-order + renderer nudge deliver mail). A per-agent CRUSH_GLOBAL_DATA isolates
   *  session state from the user's global ~/.config/crush. Keys ride BYOK env vars
   *  (Crush reads ANTHROPIC_API_KEY/OPENAI_API_KEY/… directly), so none are written
   *  here. `api` follows the proxy's wire shape (advisory). Returns the config + data
   *  paths for the spawn env.
   *
   *  LIVE-UNVERIFIED: the single-upstream proxy serves one provider/endpoint shape at a
   *  time — for full synthesized events pick a model whose provider matches the
   *  configured upstream (or a local OpenAI-compatible endpoint). Cross-provider mixing
   *  is humanQA; the renderer nudge still delivers mail regardless. */
  private installCrushConfig(dir: string, loopbackUrl: string, api: 'openai' | 'anthropic', theme?: 'light' | 'dark'): { config: string; data: string } {
    const config = join(dir, 'crush.json');
    const data = join(dir, '.crush-data');
    try {
      mkdirSync(data, { recursive: true });
      // Override base_url → loopback for ONLY the provider whose wire-shape matches
      // the proxy (`api`): the single-upstream sidecar forwards bytes unchanged, so
      // routing a different-wire/host provider (e.g. anthropic when api='openai', or
      // openrouter/groq which are openai-wire but different hosts) through it would
      // hit the wrong endpoint and the call would fail. Those are left to their real
      // upstreams (working calls, un-proxied — no synthesized events, but mail still
      // drains via the renderer nudge + the pty-quiescence idle fallback). For the
      // default god (openai-wire) and a local OpenAI-compatible endpoint this routes
      // through the proxy cleanly. Cross-provider Crush-via-proxy is on-device
      // live-verify (Dwight verify-crush MF1; the default god model is openai-wire to
      // match). Literal loopback (Dwight's b1 — no ${VAR} expansion edge cases);
      // Crush merges config so only base_url is rewritten.
      const wireProvider = api === 'anthropic' ? 'anthropic' : 'openai';
      const providers: Record<string, { base_url: string }> = { [wireProvider]: { base_url: loopbackUrl } };
      // Theme: Crush ships one (dark) palette and no light theme, but
      // `options.tui.transparent` stops it painting its own background, so it
      // sits on xterm's, which follows the app theme. Set whenever the app
      // passes a theme, dark included, so both modes look the same way.
      const options = theme ? { tui: { transparent: true } } : undefined;
      writeFileSync(config, JSON.stringify(options ? { providers, options } : { providers }, null, 2), 'utf8');
    } catch (e) { console.error('[hive] installCrushConfig failed:', e); }
    return { config, data };
  }

  /** Grok lifecycle-hook bridge → live hive status, session capture, guarded
   *  inbox delivery, and operator gates for `grok` workers.
   *
   *  Grok supports the same hook events and decision vocabulary as Claude Code,
   *  but its stdin payload uses camelCase keys. A small adapter normalizes those
   *  keys to HookServer's Claude-shaped contract. The hook is installed in the
   *  user's global Grok hook directory because global hooks are trusted and
   *  Grok sessions/resume stay in the user's normal GROK_HOME. The adapter is
   *  strictly scoped by AGENT_ID, so ordinary Grok sessions exit without doing
   *  anything. Best-effort and idempotent. */
  private installGrokHooks(): void {
    const root = this.root();
    if (!root) return;
    try {
      const shim = join(root, 'bin', 'grok-hook.cjs');
      mkdirSync(join(root, 'bin'), { recursive: true });
      writeFileSync(shim, GROK_HOOK_SHIM, 'utf8');
      const tool = (matcher?: string) => ({
        ...(matcher ? { matcher } : {}),
        // Let Grok apply its event-aware defaults (5s normally, 600s for Stop).
        // Grok is a HOOK bridge (not a proxy sidecar), so it is hit by the same
        // `node: command not found` 127 — bundled node here too.
        hooks: [{ type: 'command', command: this.nodeRun(shim) }]
      });
      const hooks = {
        PreToolUse: [tool('.*')],
        PostToolUse: [tool('.*')],
        Stop: [tool()],
        SubagentStop: [tool('.*')],
        SessionStart: [tool('.*')],
        UserPromptSubmit: [tool()],
        PreCompact: [tool('.*')],
        PostCompact: [tool('.*')]
      };
      const hookDir = join(homedir(), '.grok', 'hooks');
      mkdirSync(hookDir, { recursive: true });
      writeFileSync(
        join(hookDir, 'munder-hive.json'),
        JSON.stringify({ hooks }, null, 2),
        'utf8'
      );
    } catch (e) { console.error('[hive] installGrokHooks failed:', e); }
  }

  /** Write the live fleet snapshot Michael reads (`fleet.json`, gitignored).
   *  Best-effort — called from a timer, must never throw. */
  writeFleetSnapshot(snapshot: unknown): void {
    const root = this.root();
    if (!root) return;
    try { writeFileSync(join(root, 'fleet.json'), JSON.stringify(snapshot, null, 2), 'utf8'); } catch { /* noop */ }
  }

  /** Is this agent the hive's god/orchestrator? */
  isGod(agentId: string): boolean {
    try {
      const reg = this.registry();
      return reg.godId === agentId || !!reg.agents[agentId]?.isGod;
    } catch { return false; }
  }

  /**
   * A compact, one-shot LIVE ROSTER line built from `fleet.json` — injected into
   * god's context as `additionalContext` on SessionStart and every
   * UserPromptSubmit (see HookServer).
   *
   * Why: fleet.json/registry.json are always fresh on disk (8s snapshot +
   * archiveOrphanedAgents on boot + PTY-exit archiving), but god's CONTEXT is not.
   * After an app restart god resumes a session whose transcript still describes
   * the OLD floor, and it will happily message agents that no longer exist. It is
   * told to read fleet.json, but "told to" is not "always knows" — so we push the
   * truth in on every turn instead. One line, so the cost is negligible.
   *
   * `ctxOf` (optional, supplied by HookServer) lets the caller layer the LIVE
   * context-window occupancy on top of the disk snapshot — each agent gets a
   * `ctx NN%` so god can see at a glance whose context is nearly full when it
   * routes work. fleet.json only carries cumulative `tokens`, which is a spend
   * figure, not how full the CURRENT window is; the real occupancy lives in
   * HookServer.contextById (from the statusLine shim). Omitted when the callback
   * is absent or an agent has no Status tick yet.
   *
   * Returns null when there is nothing to say (no hive, no snapshot, no agents),
   * so the hook stays a no-op rather than injecting noise.
   */
  rosterContext(
    ctxOf?: (agentId: string) => { tokens: number; limit: number } | undefined
  ): string | null {
    const root = this.root();
    if (!root) return null;
    try {
      const raw = readFileSync(join(root, 'fleet.json'), 'utf8');
      const snap = JSON.parse(raw) as {
        ts?: number;
        agents?: Array<{
          id: string; name?: string; role?: string; isGod?: boolean;
          breaker?: string; tokens?: number; usd?: number;
          lastTool?: string | null; lastActiveSecAgo?: number | null; inboxBacklog?: number;
          onHold?: boolean;
        }>;
      };
      const agents = Array.isArray(snap.agents) ? snap.agents : [];
      if (!agents.length) return null;

      const ago = (s: number | null | undefined): string =>
        typeof s !== 'number' ? 'unknown'
          : s < 90 ? `${s}s ago`
            : s < 5400 ? `${Math.round(s / 60)}m ago`
              : `${Math.round(s / 3600)}h ago`;

      // Cap the list so a big floor can't crowd out the actual prompt. The
      // remainder is still counted, and fleet.json is one Read away.
      const MAX = 24;
      const shown = agents.slice(0, MAX);
      let anyCtx = false;
      let anyHold = false;
      const rows = shown.map((a) => {
        const bits = [a.role ?? 'agent',
          typeof a.lastActiveSecAgo === 'number' ? `active ${ago(a.lastActiveSecAgo)}` : 'no activity yet'];
        if (a.tokens) bits.push(`${Math.round(a.tokens / 1000)}k tok`);
        if (a.usd) bits.push(`$${a.usd.toFixed(2)}`);
        if (a.inboxBacklog) bits.push(`inbox ${a.inboxBacklog}`);
        if (a.breaker && a.breaker !== 'ok' && a.breaker !== 'none') bits.push(`breaker ${a.breaker}`);
        if (a.isGod) bits.push('you');
        // First in the row after the role would be louder, but this reads in
        // the same scan as `breaker` and `inbox`, and god already treats those
        // as routing signals.
        if (a.onHold) { bits.push('ON HOLD — 1:1 with the human'); anyHold = true; }
        // Live context-window occupancy from the statusLine shim — lets god see
        // which agents are near-full when routing, instead of guessing from the
        // cumulative token count. Clamp to 0-100; a fresh meter can briefly
        // report more than 100% before a window rotation.
        const cw = ctxOf?.(a.id);
        if (cw && cw.limit > 0) {
          const pct = Math.max(0, Math.min(100, Math.round((cw.tokens / cw.limit) * 100)));
          bits.push(`ctx ${pct}%`);
          anyCtx = true;
        }
        return `${a.id}${a.name ? ` "${a.name}"` : ''} (${bits.join(', ')})`;
      });
      const more = agents.length > shown.length ? ` +${agents.length - shown.length} more` : '';
      const age = typeof snap.ts === 'number' ? ago(Math.round((Date.now() - snap.ts) / 1000)) : 'unknown';

      return `[LIVE ROSTER — auto-injected from ${join(root, 'fleet.json')}, snapshot ${age}] `
        + `${agents.length} ACTIVE agent(s): ${rows.join('; ')}.${more} `
        + 'This is the CURRENT floor and it SUPERSEDES any roster earlier in this conversation — '
        + 'agents you remember that are absent here have been archived or killed, so do not message them. '
        + (anyCtx
          ? '`ctx NN%` = live window occupancy; absent = not yet reported (unknown, not empty). '
          : '')
        + (anyHold
          ? 'An agent marked `ON HOLD — 1:1 with the human` is UNAVAILABLE: the human is working '
            + 'with them directly. Do NOT message them, do NOT dispatch to them, and do NOT count '
            + 'them when picking an owner. Route to someone else, or say the work is waiting. They '
            + 'are still running and their terminal is alive, so this is not a reason to archive '
            + 'them or spawn a replacement. The human flips it off when they are done. '
          : '')
        + 'Route work to someone on this list before spawning anyone new.';
    } catch { return null; }
  }
  logTail(n = 200): unknown[] {
    const root = this.root();
    if (!root || !existsSync(join(root, 'log.jsonl'))) return [];
    const lines = readFileSync(join(root, 'log.jsonl'), 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } });
  }

  private listMessages(dir: string): HiveMessage[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => { try { return JSON.parse(readFileSync(join(dir, f), 'utf8')) as HiveMessage; } catch { return null; } })
      .filter((m): m is HiveMessage => m !== null);
  }

  /**
   * Record an agent's process exit so a death has a durable cause.
   *
   * Before this, an agent killed by its provider crashing was archived with
   * `{kind:'archive', agentId, archived:true}` and NOTHING else — no exit code,
   * no signal, no output. A two-second SIGILL death and a completed agent were
   * indistinguishable in the only record the hive keeps, and the crash banner
   * lived solely in a UI terminal pane. Observed live 2026-08-24: Michael's
   * `claude` CLI panicked 923ms into startup and left no trace on disk.
   *
   * Split by design:
   *   - log.jsonl  gets structured, non-sensitive fields (code, signal, path).
   *   - crashes/   gets the raw tail, and is gitignored — see ensureHive.
   * A normal exit writes nothing at all; this is a diagnostic, not an audit log.
   * The tail file is written 0600 and the directory is capped at
   * MAX_CRASH_LOGS files, oldest dropped first.
   */
  recordAgentExit(
    agentId: string,
    info: { exitCode?: number; signal?: number; tail?: string; command?: string }
  ): void {
    const root = this.root();
    if (!root) return;
    const { exitCode, signal, tail, command } = info;
    // A signal means killed (SIGILL/SIGSEGV/SIGKILL); node-pty reports exitCode 0
    // in that case, so signal must be checked independently of the code.
    const abnormal = (typeof signal === 'number' && signal !== 0) || (typeof exitCode === 'number' && exitCode !== 0);
    if (!abnormal) return;

    let tailPath: string | null = null;
    if (tail && tail.length) {
      try {
        const dir = join(root, 'crashes');
        mkdirSync(dir, { recursive: true });
        // Colons are illegal in filenames on Windows and awkward everywhere.
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const safeId = agentId.replace(/[^A-Za-z0-9._-]/g, '_');
        const p = join(dir, `${stamp}-${safeId}.log`);
        const header = [
          `agent:    ${agentId}`,
          `exitCode: ${String(exitCode)}`,
          `signal:   ${String(signal)}`,
          command ? `command:  ${command}` : null,
          `captured: ${new Date().toISOString()}`,
          `--- last ${tail.length} bytes of pty output ---`,
          ''
        ].filter(Boolean).join('\n');
        // 0600 explicitly. writeFileSync otherwise takes the process umask, and
        // the usual 022 (or 002) yields a world-readable file holding exactly
        // what the comment above says to keep out of git: paths, prompt
        // fragments, and whatever a provider printed as it died. A packaged
        // Electron app does not inherit the launching shell's umask the way a
        // dev build does, so the mode observed locally is not the mode a user
        // gets -- passing it removes the question.
        writeFileSync(p, header + tail, { encoding: 'utf8', mode: 0o600 });
        tailPath = p;
        pruneCrashLogs(dir);
      } catch { /* a diagnostic must never break teardown */ }
    }

    this.appendLog({
      kind: 'agent-exit',
      agentId,
      exitCode: exitCode ?? null,
      signal: signal ?? null,
      abnormal: true,
      tailPath
    });
  }

  // — log —
  appendLog(event: Record<string, unknown>): void {
    const root = this.root();
    if (!root) return;
    const line = JSON.stringify({ ts: Date.now(), ...event }) + '\n';
    try { appendFileSync(join(root, 'log.jsonl'), line, 'utf8'); } catch { /* noop */ }
  }

  /**
   * Append one cost sample to the durable, append-only ledger at
   * `<root>/cost-ledger.jsonl` (Lane A #6.6d). This is the SOLE durable cost
   * store; its row is exactly the shape Kevin (#4) reserves for the cost_ledger
   * SQLite table, so migration is a mechanical INSERT…SELECT.
   *
   * 🔒 PII: persist ONLY the allowlisted AgentUsageSample — NEVER a raw OTel
   * record (those carry user.email / account / org / hashed-user-id). The sample
   * is PII-free by construction upstream (the provider's normalize step), so we
   * add no redaction here; we just must not widen what we write. The file lives
   * at the hive ROOT, so `mempalace mine` (which only scans per-agent dirs) never
   * ingests it — no palace noise, no MINE_IGNORE entry needed.
   *
   * Written under the ledger's lock when it is free, else queued and written
   * later (never around the lock); it rides the next natural commit. Never
   * throws into the beat.
   */
  appendCostLedger(sample: AgentUsageSample): void {
    const root = this.root();
    if (!root) return;
    // Fully snake_case so the row maps 1:1 onto Kevin's (#4) cost_ledger SQLite
    // columns (agent_id, session_id, ts, input, output, cache_read,
    // cache_creation, model, usd) — migration is a straight INSERT…SELECT.
    const row = {
      agent_id: sample.agentId,
      session_id: sample.sessionId,
      ts: sample.ts,
      input: sample.input,
      output: sample.output,
      cache_read: sample.cacheRead,
      cache_creation: sample.cacheCreation,
      model: sample.model,
      usd: sample.usd
    };
    // Only ever under the ledger's lock, which headless runs hold for their own rows, and without waiting for it here
    // on the main thread: a row that cannot be written now is queued and written later (CostLedgerQueue).
    this.costQueue.push({ root, row });
  }

  /** Reads a process's start time when the app takes the cost ledger's lock; a test can put its own reader here. */
  costLedgerStartTime: (pid: number, timeoutMs: number) => string | null = defaultStartTime;

  /** The app's cost rows waiting for the ledger lock. Failures and recoveries go to log.jsonl, once each. */
  private readonly costQueue = new CostLedgerQueue({
    // The leading rows for one hive folder, under one hold of its lock. startReadMs: the push path does not wait for
    // the lock, but still reads start times, so this process's lock records carry one and a leftover lock whose pid
    // another process now has can be judged.
    append: (items, waitMs) => {
      const batch = items as ReadonlyArray<{ root: string; row: object }>;
      const root = batch[0].root;
      let n = 1;
      while (n < batch.length && batch[n].root === root) n++;
      appendCostLedgerRows(root, batch.slice(0, n).map((i) => i.row), 'app cost rows', { lockWaitMs: waitMs, startReadMs: COST_LEDGER_START_READ_MS, startTime: this.costLedgerStartTime });
      return n;
    },
    report: (e) => {
      if (e.kind === 'failing') console.warn(`[hive] cost rows are queued: ${e.reason}`);
      if (e.kind === 'dropped') console.warn(`[hive] cost row queue full: dropped ${e.count} oldest row(s)`);
      const { kind, ...rest } = e;
      this.appendLog({ event: `cost-ledger-append-${kind}`, ...rest });
      // The window hears of a failure only once it has lasted (brief contention for the lock is not a fault), and
      // of the recovery at once.
      if (e.kind === 'lasting' || (e.kind === 'recovered' && this.costLedgerFailing !== null)) {
        this.costLedgerFailing = e.kind === 'lasting' ? e.reason : null;
        this.costLedgerSeq++;
        try { this.emit?.('hive:costLedgerStatus', this.costLedgerStatus()); } catch { /* a window that is gone */ }
      }
    },
  });

  /** Scheduled tasks paused because their runs' cost rows could not be written, as the scheduler last reported. */
  private scheduledPaused: Array<{ taskId: string; runs: string[]; lost?: number }> = [];

  /** Scheduled runs whose spend could not be known, as the scheduler last reported (shown on the task board). */
  private scheduledLost: Array<{ taskId: string; runId: string; reason: string }> = [];

  /** Takes the scheduler's runs whose spend could not be known (after each tick) and tells the window when they
   *  change, on the cost rows' status. */
  setScheduledLost(lost: ReadonlyArray<{ taskId: string; runId: string; reason: string }>): void {
    const next = lost.map((l) => ({ taskId: l.taskId, runId: l.runId, reason: l.reason }));
    if (JSON.stringify(next) === JSON.stringify(this.scheduledLost)) return;
    this.scheduledLost = next;
    this.costLedgerSeq++;
    try { this.emit?.('hive:costLedgerStatus', this.costLedgerStatus()); } catch { /* a window that is gone */ }
  }

  /** Scheduled runs whose CLI could be neither confirmed as running nor as gone for a while, as the scheduler last
   *  reported (shown on the task board). */
  private scheduledUnconfirmed: Array<{ taskId: string; runId: string; since: number }> = [];

  /** Takes the scheduler's unconfirmed runs (after each tick) and tells the window when they change. */
  setScheduledUnconfirmed(unconfirmed: ReadonlyArray<{ taskId: string; runId: string; since: number }>): void {
    const next = unconfirmed.map((u) => ({ taskId: u.taskId, runId: u.runId, since: u.since }));
    if (JSON.stringify(next) === JSON.stringify(this.scheduledUnconfirmed)) return;
    this.scheduledUnconfirmed = next;
    this.costLedgerSeq++;
    try { this.emit?.('hive:costLedgerStatus', this.costLedgerStatus()); } catch { /* a window that is gone */ }
  }

  /** Why the scheduler, switched on, did not start (shown on the task board), or null. */
  private schedulerNotStarted: string | null = null;

  /** Takes why the scheduler did not start, and tells the window, so the task board shows it. */
  setSchedulerNotStarted(why: string | null): void {
    if (why === this.schedulerNotStarted) return;
    this.schedulerNotStarted = why;
    this.costLedgerSeq++;
    try { this.emit?.('hive:costLedgerStatus', this.costLedgerStatus()); } catch { /* a window that is gone */ }
  }

  /** Takes the scheduler's paused tasks (after each tick) and tells the window when they change, on the cost rows'
   *  status, so the task board shows them on the same notice line. */
  setScheduledPaused(paused: ReadonlyArray<{ taskId: string; runs: readonly string[]; lost?: number }>): void {
    const next = paused.map((p) => ({ taskId: p.taskId, runs: [...p.runs], ...(p.lost ? { lost: p.lost } : {}) }));
    if (JSON.stringify(next) === JSON.stringify(this.scheduledPaused)) return;
    this.scheduledPaused = next;
    this.costLedgerSeq++;
    try { this.emit?.('hive:costLedgerStatus', this.costLedgerStatus()); } catch { /* a window that is gone */ }
  }

  /** Why the app's cost rows are not being written, while they are not; null while they are. */
  private costLedgerFailing: string | null = null;
  /** Counts the changes of costLedgerFailing the window is told about, so it can tell an older status from a newer. */
  private costLedgerSeq = 0;

  /** Whether the app's cost rows are being written: why not (null when they are), and `seq`, which grows with each
   *  change. The window is sent this ('hive:costLedgerStatus') when a failure has lasted and when the rows are
   *  written again; it keeps the status with the highest `seq` it has seen. */
  costLedgerStatus(): CostLedgerStatus {
    return {
      failing: this.costLedgerFailing, seq: this.costLedgerSeq,
      ...(this.scheduledPaused.length ? { scheduledPaused: this.scheduledPaused } : {}),
      ...(this.schedulerNotStarted ? { schedulerNotStarted: this.schedulerNotStarted } : {}),
      ...(this.scheduledLost.length ? { scheduledLost: this.scheduledLost } : {}),
      ...(this.scheduledUnconfirmed.length ? { scheduledUnconfirmed: this.scheduledUnconfirmed } : {}),
    };
  }

  /** For quitting: write the queued cost rows now, within `withinMs` in all (lock waits included). Rows still queued
   *  then are reported to log.jsonl. Returns how many are left. */
  flushCostLedger(withinMs = COST_LEDGER_QUIT_WITHIN_MS): number {
    const left = this.costQueue.flush(withinMs);
    if (left > 0) {
      console.error(`[hive] ${left} cost row(s) could not be written to cost-ledger.jsonl`);
      this.appendLog({ event: 'cost-ledger-unflushed', rows: left });
    }
    return left;
  }

  // — json + atomic io —
  private readJson<T>(p: string, fallback: T): T {
    try { return JSON.parse(readFileSync(p, 'utf8')) as T; } catch { return fallback; }
  }
  private writeJson(p: string, data: unknown): void {
    writeFileSync(p, JSON.stringify(data, null, 2), 'utf8');
  }
  private atomicWriteJson(p: string, data: unknown): void {
    const tmp = `${p}.tmp-${shortRand()}`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    renameSync(tmp, p);
  }

  // — git: every hive git runs in the background, through CommitQueue —

  /** Repositories whose already-tracked, now-ignored paths have been dropped from the index in this process. */
  private readonly untrackedRoots = new Set<string>();

  /** Untrack passes that did not finish, per hive: how many, and when the next may run. */
  private readonly untrackRetries = new Map<string, { attempts: number; nextAt: number }>();
  /** The wait before the second and the third attempt. */
  private untrackRetryDelays: [number, number] = [60_000, 300_000];

  /** Shorter waits, for tests. */
  setUntrackRetryDelays(delays: [number, number]): void {
    this.untrackRetryDelays = delays;
  }

  // — where the hive's git directory lives (see hiveGitDir.ts) —

  private gitDirBase: string | null = null;
  /** Hive folders whose git directory has been brought to the app data folder in this process. */
  private readonly settledGitDirs = new Set<string>();
  /** Hive folders whose move failed in this process: their commits wait for the next launch. */
  private readonly gitDirMoveFailed = new Set<string>();

  /** The folder in the app data folder that holds the hives' git directories. Unset (tests, embedders), the git
   *  directory stays inside the hive as it always was. */
  setGitDirBase(dir: string | null): void {
    this.gitDirBase = dir;
  }

  /** The hive's git directory: in the app data folder when that is set, else `<hive>/.git`. */
  hiveGitDir(root: string | null = this.root()): string | null {
    if (!root) return null;
    return this.gitDirBase ? hiveGitDirFor(this.gitDirBase, root) : join(root, '.git');
  }

  private repoPresent(root: string): boolean {
    return hiveRepoPresent(root, this.gitDirBase ? this.hiveGitDir(root) : null);
  }

  /** For a data-folder move: copy this hive's git directory to the one `newHiveRoot` keys to, from the app's own
   *  folder (see carryHiveGitDir). Call after the hive itself has been copied there. */
  carryGitDirTo(newHiveRoot: string): boolean {
    const root = this.root();
    if (!this.gitDirBase || !root) return false;
    const { carried, note } = carryHiveGitDir(this.gitDirBase, root, newHiveRoot);
    if (note) {
      console.warn(`[hive] ${note}`);
      this.appendLog({ kind: 'hive-git-dir', action: carried ? 'carried' : 'not-carried', note });
    }
    return carried;
  }

  /** For a full reset: the hive's git directory goes with the hive, or a new hive at the same path would take its
   *  history. Only ever a directory inside the app's own folder for them. */
  removeGitDir(): void {
    const dir = this.gitDirBase ? this.hiveGitDir() : null;
    if (!dir || resolvePath(dirname(dir)) !== resolvePath(this.gitDirBase!)) return;
    rmSync(dir, { recursive: true, force: true });
  }

  private readonly commits = new CommitQueue((root, message) => this.commitNow(root, message), {
    onFailing: (failures, error) => this.appendLog({ kind: 'hive-commit-failing', failures, error: error.slice(0, 2000) }),
    onRecovered: (failures) => this.appendLog({ kind: 'hive-commit-recovered', failures }),
    onIdle: () => this.armMaintenance()
  });

  // — maintenance: the hive repository's own upkeep, which commits no longer start (see HIVE_MAINTENANCE_TASKS) —

  private maintenanceIdleMs = HIVE_MAINTENANCE_IDLE_MS;
  private maintenanceEveryMs = HIVE_MAINTENANCE_EVERY_MS;
  private maintenanceTimer: ReturnType<typeof setTimeout> | null = null;

  /** Shorter waits, for tests. */
  setMaintenanceTiming(timing: { idleMs: number; everyMs: number }): void {
    this.maintenanceIdleMs = timing.idleMs;
    this.maintenanceEveryMs = timing.everyMs;
  }

  /** Called each time the commit queue goes idle: maintenance may start once it has stayed idle for the idle period.
   *  Never at startup, since the timer is armed only by the queue finishing work. */
  private armMaintenance(): void {
    if (this.maintenanceTimer) clearTimeout(this.maintenanceTimer);
    this.maintenanceTimer = null;
    if (this.commitsStopped || this._gitCommitsDisabled) return;
    this.maintenanceTimer = setTimeout(() => { this.maintenanceTimer = null; this.maybeMaintain(); }, this.maintenanceIdleMs);
    this.maintenanceTimer.unref?.();
  }

  /** When maintenance last started, kept inside .git so it is never committed or copied as hive state. */
  private maintenanceStamp(root: string): string {
    return join(this.hiveGitDir(root)!, 'hive-maintenance-at');
  }

  private maybeMaintain(): void {
    const root = this.root();
    if (!root || this.commitsStopped || this._gitCommitsDisabled || this.commits.busy()) return;
    if (!existsSync(this.hiveGitDir(root)!)) return;
    let last = 0;
    try { last = Number(readFileSync(this.maintenanceStamp(root), 'utf8')) || 0; } catch { /* never ran */ }
    if (Date.now() - last < this.maintenanceEveryMs) return;
    // Stamped when it starts, so a run that is stopped or fails waits a day too rather than retrying all day.
    try { writeFileSync(this.maintenanceStamp(root), String(Date.now()), 'utf8'); } catch { return; }
    for (const task of HIVE_MAINTENANCE_TASKS) this.commits.requestStep(() => this.maintenanceStep(root, task));
  }

  private async maintenanceStep(root: string, task: (typeof HIVE_MAINTENANCE_TASKS)[number]): Promise<void> {
    if (this.commitsStopped || this._gitCommitsDisabled) return;
    const started = Date.now();
    this.appendLog({ kind: 'hive-maintenance', phase: 'start', task });
    const gitDir = this.hiveGitDir(root)!;
    this.clearStaleLocks(gitDir, ['objects/maintenance.lock', 'packed-refs.lock'], HIVE_STALE_MAINTENANCE_LOCK_MS);
    const r = await runGit([`--git-dir=${gitDir}`, `--work-tree=${root}`, ...maintenanceArgs(task)], root, HIVE_MAINTENANCE_TIMEOUT_MS);
    const durationMs = Date.now() - started;
    this.appendLog({ kind: 'hive-maintenance', phase: 'end', task, ok: r.ok, durationMs, ...(r.ok ? {} : { error: (r.err || r.out).trim().slice(0, 2000) }) });
    if (!r.ok) console.warn(`[hive] maintenance ${task} failed after ${durationMs} ms: ${(r.err || r.out).trim()}`);
  }

  /** Commit all hive changes, in the background: returns at once, and requests made while a commit runs share one
   *  follow-up commit. See CommitQueue. */
  commit(message: string): void {
    if (this._gitCommitsDisabled || this.commitsStopped) return;
    const root = this.root();
    if (!root || !(this.repoPresent(root) || this.uncreatedRepos.has(root))) return;
    this.commits.request(root, message);
  }

  /** Resolves once no hive commit is running or waiting. */
  commitsSettled(): Promise<void> {
    return this.commits.idle();
  }

  /** Set once the app is quitting: no new commit, and no further git step in one already running. */
  private commitsStopped = false;

  /** Hive folders whose repository ensureHive asked for and the first commit has yet to create. */
  private readonly uncreatedRepos = new Set<string>();

  /**
   * For quitting, so no hive git outlives the app. A git left running after quit could still hold the index lock when
   * the app starts again. Requests stop being taken, a commit still running gets `graceMs` to finish, and then its git
   * is stopped (SIGTERM, SIGKILL `killGraceMs` later) and waited for. Uncommitted changes stay on disk for the next run.
   */
  stopCommits(graceMs = 1_500, killGraceMs = 2_000): Promise<void> {
    this.commitsStopped = true;
    if (this.maintenanceTimer) clearTimeout(this.maintenanceTimer);
    this.maintenanceTimer = null;
    return this.commits.close(graceMs, () => stopRunningGits(killGraceMs));
  }

  /** Take commits again after stopCommits, when what it was stopped for did not happen (a data-folder move that
   *  failed and left the app running on the old folder). */
  resumeCommits(): void {
    this.commitsStopped = false;
    this.commits.reopen();
  }

  private async commitNow(root: string, message: string): Promise<GitResult> {
    // Once quitting has begun, no further git starts: the one already running is all there is to stop.
    const git = (args: string[], cwd: string, timeoutMs?: number): Promise<GitResult> =>
      (this.commitsStopped ? Promise.resolve({ ok: false, out: '', err: 'the app is quitting' }) : runGit(args, cwd, timeoutMs));
    // Checked again here: commits may have been turned off since this one was requested.
    if (this._gitCommitsDisabled) return { ok: true, out: '', err: '' };
    const gitDir = this.hiveGitDir(root)!;
    // Every hive git names the git directory and the work tree, so nothing inside the hive decides which repository
    // (and with it which config) git uses.
    const inRepo = (args: string[]): Promise<GitResult> => git([`--git-dir=${gitDir}`, `--work-tree=${root}`, ...args], root);
    if (this.gitDirBase && !this.settledGitDirs.has(root)) {
      // A move that failed is not tried again on every commit (a large copy or repack could fail the same way each
      // time): it is said once, commits for this hive wait, and the next launch carries on from where it stopped.
      if (this.gitDirMoveFailed.has(root)) return { ok: true, out: '', err: '' };
      const settled = await settleHiveGitDir(root, this.gitDirBase, gitDir, git);
      if (!settled.ok) {
        this.gitDirMoveFailed.add(root);
        console.warn(`[hive] could not move the hive repository into the app data folder; commits wait until the next launch, which tries again: ${settled.error}`);
        this.appendLog({ kind: 'hive-git-dir', action: 'failed', gitDir, error: settled.error.slice(0, 2000), state: 'commits paused until the next launch' });
        // The same signal a run of failing commits gives, so the owner sees it and not only the log.
        this.appendLog({ kind: 'hive-commit-failing', failures: 1, error: `the hive repository could not be moved into the app data folder; commits wait until the next launch: ${settled.error}`.slice(0, 2000) });
        return { ok: true, out: '', err: '' };
      }
      this.settledGitDirs.add(root);
      if (settled.action === 'refused-import') {
        this.appendLog({ kind: 'hive-commit-failing', failures: 1, error: `the hive's old repository was not imported, and a new history starts: ${settled.note ?? ''}`.slice(0, 2000) });
      }
      if (settled.action !== 'none') {
        console.warn(`[hive] hive repository: ${settled.action}${settled.note ? ` (${settled.note})` : ''}`);
        this.appendLog({ kind: 'hive-git-dir', action: settled.action, gitDir, ...(settled.note ? { note: settled.note } : {}) });
      }
    }
    if (!existsSync(gitDir)) {
      // A new hive, or (with the app data folder in use) one whose history could not be adopted: start a repository.
      if (!this.uncreatedRepos.has(root) && !this.gitDirBase) return { ok: true, out: '', err: '' };
      const init = await inRepo(['init', '-q', ...(this.gitDirBase ? ['--template='] : [])]);
      if (!init.ok) return { ...init, failed: 'could not create the hive repository (git init)' };
      if (this.gitDirBase) {
        try { writeMarker(gitDir, null); await writeGitfile(root, gitDir); } catch (e) { console.warn('[hive] could not write the hive\'s .git file:', e); }
      }
    }
    this.uncreatedRepos.delete(root);
    await this.untrackOnce(root, (args) => inRepo(args));
    this.clearStaleLocks(gitDir, ['index.lock', 'HEAD.lock'], HIVE_STALE_LOCK_MS);
    // Before the add: entries a previous add, or the repository the move brought in, left behind.
    const before = await this.dropNestedRepos(gitDir, inRepo);
    if (!before.ok) return before;
    const add = await inRepo(['add', '-A']);
    if (!add.ok) return add;
    // After it: whatever this add just recorded, before anything else can run git over it again.
    const after = await this.dropNestedRepos(gitDir, inRepo);
    if (!after.ok) return after;
    const commit = await inRepo(['commit', '-q', '-m', message]);
    if (commit.ok || /nothing to commit/i.test(commit.out + commit.err)) return { ok: true, out: commit.out, err: commit.err };
    return commit;
  }

  /**
   * Drop already-tracked, now-ignored paths from the index (untrackIgnored), until one pass gets through. A pass that
   * does not finish is tried again with a later commit, at most three times per process: one minute, then five, after
   * the one before. The first failure is logged with git's error, and giving up is logged once.
   */
  private async untrackOnce(root: string, git: (args: string[]) => Promise<GitResult>): Promise<void> {
    if (this.untrackedRoots.has(root)) return;
    const retry = this.untrackRetries.get(root) ?? { attempts: 0, nextAt: 0 };
    if (retry.attempts >= 3 || Date.now() < retry.nextAt) return;
    const { dropped, complete, error } = await untrackIgnored(root, (args) => git(args));
    if (dropped > 0) console.warn(`[hive] stopped tracking ${dropped} ignored path(s) in the hive repo; the files stay on disk`);
    if (complete) {
      this.untrackedRoots.add(root);
      this.untrackRetries.delete(root);
      return;
    }
    retry.attempts += 1;
    retry.nextAt = Date.now() + this.untrackRetryDelays[retry.attempts === 1 ? 0 : 1];
    this.untrackRetries.set(root, retry);
    if (retry.attempts === 1) console.warn(`[hive] could not stop tracking ignored paths in the hive repo; will retry: ${error || 'no error output'}`);
    if (retry.attempts === 3) console.warn('[hive] gave up stopping tracking of ignored paths in the hive repo until the app restarts');
  }

  /**
   * Keep nested repositories out of the hive's index.
   *
   * `git add -A` records a folder with its own `.git` (a folder or a gitfile) as one entry, a gitlink. On every later
   * add, git checks whether that entry changed by running `git status` inside it, and that child reads the nested
   * repository's own config: a filter it names runs, as the owner. The options this app passes do not reach it (a
   * filter's name is free), and neither do diff.ignoreSubmodules or submodule.<name>.ignore. Traced on git 2.56: the add
   * that first meets a nested repository records it without looking inside; only the adds after that run the child.
   * So no gitlink may stay in the index from one git command to the next: each is dropped from the index, and its path
   * is excluded in the app-owned info/exclude so later adds pass it by. If they cannot be dropped, the commit stops
   * here, before any add can look inside them.
   */
  private async dropNestedRepos(gitDir: string, inRepo: (args: string[]) => Promise<GitResult>): Promise<GitResult> {
    const listed = await inRepo(['ls-files', '-s', '-z']);
    if (!listed.ok) return { ...listed, failed: 'could not list the hive index for nested repositories' };
    const nested = listed.out.split('\0').filter((e) => e.startsWith('160000 ')).map((e) => e.slice(e.indexOf('\t') + 1));
    if (nested.length === 0) return { ok: true, out: '', err: '' };
    for (let i = 0; i < nested.length; i += 500) {
      // update-index edits the index and nothing else. `rm --cached` would first compare each entry with what is on
      // disk, and for a nested repository that means looking inside it.
      const removed = await inRepo(['update-index', '--force-remove', '--', ...nested.slice(i, i + 500)]);
      if (!removed.ok) return { ...removed, failed: 'could not drop nested repositories from the hive index' };
    }
    const lines = nested.map(excludeLine).filter((l): l is string => l !== null);
    try {
      mkdirSync(join(gitDir, 'info'), { recursive: true });
      appendFileSync(join(gitDir, 'info', 'exclude'), lines.map((l) => `${l}\n`).join(''), 'utf8');
    } catch (e) {
      console.warn('[hive] could not exclude nested repositories:', e);
    }
    console.warn(`[hive] dropped ${nested.length} nested repositor${nested.length === 1 ? 'y' : 'ies'} from the hive index: ${nested.slice(0, 5).join(', ')}${nested.length > 5 ? ', ...' : ''}`);
    this.appendLog({ kind: 'hive-nested-repos-dropped', count: nested.length, paths: nested.slice(0, 50) });
    return { ok: true, out: '', err: '' };
  }

  /** Remove locks left by a git that can no longer be running: older than the longest a hive git holding them can
   *  live (HIVE_STALE_LOCK_MS for a commit, HIVE_STALE_MAINTENANCE_LOCK_MS for a maintenance step). */
  private clearStaleLocks(gitDir: string, locks: string[], olderThanMs: number): void {
    try {
      for (const lock of locks) {
        const path = join(gitDir, lock);
        if (existsSync(path) && Date.now() - statSync(path).mtimeMs > olderThanMs) rmSync(path);
      }
    } catch { /* noop */ }
  }
}

// ─── Generated hive docs (written into the hive for every agent) ─────────────

const GENERATED_DOC_NOTICE =
  `<!-- Generated and managed by ${PRODUCT_NAME}. Local edits may be replaced during hive bootstrap. -->`;

/** The Claude Code command reference written to <hive>/COMMANDS.md, rendered from
 *  the SAME source as the UI "commands" tab so they never drift. Leads with the
 *  orchestrator note: slash = own session only, cli = shell/fleet; monitor
 *  siblings via fleet.json (claude agents does NOT see them). */
function renderCommandsMd(): string {
  const lines: string[] = [
    GENERATED_DOC_NOTICE,
    '',
    '# Claude Code commands',
    '',
    'Reference of the Claude Code commands available to you. Two kinds:',
    '- **slash** commands act ONLY on your own session — you CANNOT run them on another agent\'s terminal.',
    '- **cli** commands run in your shell (Bash) and can target the fleet, spawn, or query.',
    '',
    'To MONITOR the other agents in this hive, read `fleet.json` in the hive root (live per-agent tokens, cost, status, last tool, breaker level, inbox backlog) plus `registry.json` — `claude agents` does NOT list your hive siblings. Use `claude -p "..." --output-format json` for a one-off headless query.',
    ''
  ];
  for (const g of COMMAND_GROUPS) {
    lines.push(`## ${g.title}`, '');
    for (const it of g.items) {
      lines.push(`- \`${it.cmd.trim()}\` _(${it.kind})_ — ${it.desc}${it.usage ? ` e.g. \`${it.usage}\`` : ''}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}
const COMMANDS_MD = renderCommandsMd();

const PROTOCOL_MD = `${GENERATED_DOC_NOTICE}

# Hive protocol

You are one of several Claude agents sharing this hive. Coordination is entirely
file-based; the harness (main process) is the only thing that runs git and the
only thing that moves messages between agents.

## Your workspace — \`agents/<your-id>/\`
- \`identity.md\`  — who you are (read-only; the harness writes it).
- \`memory.md\`    — your long-term memory. Read at the start of a task; append to it as you learn.
- \`inbox/\`       — messages addressed to you. Read them at the start of a task.
- \`inbox/.done/\` — move a message here once you've handled it.
- \`outbox/\`      — drop messages here to send them. The harness delivers them.

**Never write into another agent's folder.** Write to your own \`outbox/\`; the
orchestrator routes it. This keeps every file single-writer.

## Sending a message
Write one JSON file into \`outbox/\` (any filename ending in \`.json\`):

\`\`\`json
{
  "to": "<agent-id> | god | broadcast",
  "act": "request | inform | propose | query | agree | refuse | done",
  "subject": "one-line summary",
  "body": "the details",
  "conversation": "carry this across a thread (optional)",
  "in_reply_to": "<message id you're replying to> (optional)"
}
\`\`\`

The harness fills in \`id\`, \`from\`, \`hops\`, and timestamps.

## Rules of the road
- Only \`request\`, \`query\`, and \`propose\` expect a reply. \`inform\` and \`done\` are terminal —
  don't reply to them, or two agents will loop forever.
- For anything ambiguous, cross-cutting, or needing sign-off, message \`god\` — the
  god agent clarifies answers for you so you rarely need the human directly.
- There is NO separate human-approval queue. Human-in-the-loop is native to Claude
  Code: a tool you run that needs permission prompts in your own session (the human
  can approve it remotely from their phone via \`/remote-control\`). If you genuinely
  need a human decision, raise it with \`god\` (a message \`"to": "human"\` is routed to
  the god/orchestrator, the human's proxy on the floor).
- \`board.md\` is the shared plan. Don't edit it directly — \`propose\` changes to \`god\`,
  who is its sole scribe.
- Re-reading a message you already moved to \`.done/\` is a no-op. Don't reprocess.
- When scoped settings are on, a repository's CLAUDE.md is not loaded for you. If your prompt carries
  no repository instructions for the checkout you work in, read its CLAUDE.md and follow it. If it says
  some were withheld, do not rely on those files; ask god.

## The work: board.md vs tasks.json
There are two shared surfaces, both in the hive root:
- \`board.md\` — the freeform narrative plan. The god agent is its sole scribe; others \`propose\` edits.
- \`tasks.json\` — the structured task ledger (a kanban: \`todo / doing / blocked / done\`, with title,
  assignee, priority, deps).

\`tasks.json\`, \`board.md\`, \`spawn-requests/\` and \`registry.json\` are written only by the god agent and the app.
Other agents read them and never write them: to change a card (its status, its assignee, a new card), mail
\`god\` saying what should change. Either way, the card being worked shows its real status: god writes it,
and the agent working it tells god as soon as it changes. Your own files go under your own folder
(\`agents/<your-id>/\`) or \`evidence/\`.

## When scoped write roots are on
Agents other than god can write only their own folder, \`evidence/\` and their working folder; a write anywhere
else is refused.
Only these commands may run outside the sandbox: ${SCOPED_UNSANDBOXED_COMMANDS.map((c) => `\`${c}\``).join(', ')}.
Everything else runs sandboxed, with no retry outside it. A call matches only when it starts with one of them: one
that starts with \`cd\`, uses a redirect or a \`$(...)\` stays sandboxed. So run \`npm --prefix <dir> run test:focused\`,
not \`cd <dir> && npm run test:focused\`.

## Asking the human (the ASK ME card)
When a card can only move with the human — a question to answer, or an action only they can do
(create an account, approve a spend, hand over credentials, test on their device) — the god sets the
card \`"status": "blocked"\` and appends the ask to its \`humanQA\` array:

\`\`\`json
{ "q": "the ask, in markdown", "askedAt": "<iso timestamp>" }
\`\`\`

The harness shows the open ask on the ASK ME board and in the ASK ME tab, and the human's reply lands
in the same entry as \`"a"\` plus an inbox message to god. Every past entry stays on the card — that
trail is the decision history.

**Write the ask short, and in markdown.** The card renders it, so plain-text asterisks and backticks
show up literally, and a card is not a terminal — an ask longer than a short paragraph plus its
options (roughly 700 characters) is a report, not a question. Cut the narrative and keep the decision:
- open with ONE **bold** sentence saying exactly what you need from them;
- \`backticks\` for paths, commands, values, and identifiers;
- \`-\` bullets or \`1.\` numbering for every option or step;
- a blank line between paragraphs; a single newline is rendered as a line break, so each option
  stays on its own line.

When the ask originates in another agent's report, REWRITE it into that shape. Never paste the report
body in as the question, and never make the human read the investigation to find the decision. Do NOT park human questions in separate files (no \`HumanQuestion.md\`),
and never sit idle waiting for a reply — move on to other work and pick the answer up when it arrives.

## Guardrails: circuit breaker & token budgets
A circuit breaker watches every agent for runaway behavior (looping on the same tool, error storms,
overspending). It escalates gently: \`steer\` → \`constrain\` → \`stop\`. If a \`Circuit breaker: steer\`
or \`Circuit breaker: constrain\` message lands in your inbox, you ARE the problem it caught — stop
repeating, summarize what you've tried, and do exactly what the message says (constrain = go read-only
and get god's sign-off before more tool calls). Be **token-frugal**: the floor has a token budget and
each agent can have its own token limit; crossing it trips the breaker. Prefer references over pasted
content, and \`/compact\` your own session when context gets heavy.

## Fleet monitoring (orchestrator)
You (god) are responsible for situational awareness. To see the live state of every agent, read
\`fleet.json\` in the hive root — it is refreshed continuously with each agent's tokens, cost, status,
breaker level, last tool, last-active time, and inbox backlog. Pair it with \`registry.json\` (the roster)
and \`log.jsonl\` (the event feed). IMPORTANT: \`claude agents\` will NOT show your hive's sibling
sessions (they're spawned independently) — \`fleet.json\` is your source of truth for them. For a deeper
look at one agent, read its \`agents/<id>/memory.md\` and \`inbox/\`, or send it a \`query\`. A full
Claude Code command reference (slash = your own session only; CLI = your shell, can target the fleet)
is in \`COMMANDS.md\` in the hive root.

## Spawning a worker (orchestrator)
You can start an ephemeral worker yourself. Write ONE JSON file into \`spawn-requests/<id>.json\` in
the hive root:

\`\`\`json
{
  "objective": "what the worker must do (required)",
  "cwd": "/absolute/path/to/the/repo (required)",
  "name": "display name (optional)",
  "command": "engine CLI (optional; overrides the provider default)",
  "provider": "claude | codex | cursor | antigravity | … (optional; selects its default CLI when command is omitted)",
  "model": "model override (optional)",
  "isolate": true,
  "tokenCap": 0,
  "slack": { "channel": "C…", "thread_ts": "…" },
  "accent": "coral"
}
\`\`\`

The harness polls that directory, spawns \`worker-<id>\`, and moves the request to
\`spawn-requests/.done/\` once it starts or to \`spawn-requests/.failed/\` with a reason. \`isolate\`
defaults to true, giving the worker its own git worktree. \`slack\` routes its failures back to a
thread. This is the ONLY spawn route you can complete on your own: a hire manifest under
\`research/hires/\` needs the human to confirm it in the UI.

\`accent\` sets the colour of the worker's card, and is optional: an unrecognised value falls back to
one picked from the worker's id rather than failing the spawn. A \`character\` field, from older
versions of this guide, is still accepted and has no effect.

**It can be switched off.** The operator controls this under Settings → Autonomy & Budgets, and it is
OFF by default, because every worker you start spends tokens nobody approved. While it is off your
request is NOT failed or deleted, it waits in \`spawn-requests/\` and runs if the operator turns it on.
If a request of yours has sat there without moving, that is why, and it is a decision to raise with the
human rather than retry. Route work to an agent already on the floor first either way.

## Semantic memory (optional)
The hive shares searchable semantic memory through the \`hive-memory\` command:
- \`hive-memory search "<query>"\` — recall relevant past knowledge across the whole
  team by meaning (not just keywords). Add \`--wing <agent-id>\` to scope to one
  agent, \`--results N\` to widen.
- \`hive-memory wake-up\` — a short digest of what matters, good at the start of a task.

Your \`memory.md\` is indexed automatically, so the durable facts you
write there become searchable by every agent. You don't run \`mine\` yourself.

## The merge-request pipeline (when enabled)
For a task card enrolled in the pipeline, the harness, not god, moves the MR from
"submitted" to "live" by rule, and wakes god only for exceptions. You report to it
with \`hive-mr\` (your brief gives the exact command), never in free text:

- **Implementer**, once the MR is pushed and its pipeline has started:
  \`hive-mr submit --card <card> --repo <repo> --mr <number> --kind initial|fix|rebase|pipeline-fix --summary "<what changed for the user, and where the risk is>"\`
  Add \`--answers <request id>\` and \`--dispositions-file <json>\` when answering a fix request
  (one disposition for every must-fix finding), and \`--needs-owner "<question>"\` for a product
  choice only the owner can make. It reads the head from git and refuses until the branch is pushed.
- **Reviewer**, answering a review request from \`pipeline\`:
  \`hive-mr verdict --request <that message's id> --verdict CONFIRMED|BLOCK|ABSTAIN --findings-file <json> --report <path>\`
  It copies the card, round and sha from the request, so a verdict always names what it was asked about.
  CONFIRMED carries no must-fix finding, a HIGH finding is always must-fix, BLOCK needs at least one,
  and ABSTAIN gives \`--abstain-reason\` and no findings.
- \`hive-mr verify-log --file <log> --card <card>\` checks a card log's chain.

\`hive-mr\` writes one message to \`pipeline\` in your outbox. Do not write or edit those
by hand: the router reads them strictly and refuses anything that does not validate, with
the reasons, from \`pipeline\`. A payload on mail to anyone else is dropped.
`;

const GENERATED_HIVE_DOCS = [
  { filename: 'PROTOCOL.md', contents: PROTOCOL_MD },
  { filename: 'COMMANDS.md', contents: COMMANDS_MD }
] as const;

/** What one spawn's provisioning decided about scoped roots (HiveManager.spawnScopes). */
export interface SpawnPolicy { agentId: string; scoped: boolean; isGod: boolean; provider: string; cwd: string; grants: string[]; env: Record<string, string>; token?: string; /** Issued to a scheduled run, not to a seat's terminal. */ scheduled?: boolean }

// ─── cth-hook shim (written to <hive>/bin/cth-hook.cjs) ──────────────────────
// A minimal pipe: read the hook payload on stdin, tag it with this agent's id,
// forward it to the hive's UDS, and relay the response back to `claude`. All the
// real logic lives in the main process (HookServer). Never blocks a stop on error.
const HOOK_SHIM = `#!/usr/bin/env node
'use strict';
const net = require('net');
const isStatus = process.argv.includes('--status');
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { data += d; });
process.stdin.on('end', () => {
  let payload = {};
  try { payload = JSON.parse(data || '{}'); } catch (_) {}
  // The id goes first: an oversized frame is refused unread, and the app can
  // name its sender only from the first few kilobytes.
  if (!payload.agent_id) {
    const rest = Object.assign({}, payload);
    delete rest.agent_id;
    payload = Object.assign({ agent_id: process.env.AGENT_ID || null }, rest);
  }
  // The seat the app spawned, always from the environment and first: the CLI's own agent_id (a subagent's id, for a
  // subagent's calls) is kept as it is, and a hive_seat_id the payload carried is replaced.
  {
    const rest = Object.assign({}, payload);
    delete rest.hive_seat_id;
    payload = Object.assign({ hive_seat_id: process.env.AGENT_ID || null }, rest);
  }
  // A scoped spawn's own token (set by the app per spawn), so the app judges this call by that spawn's policy.
  if (process.env.HIVE_SPAWN_TOKEN) payload.hive_spawn = process.env.HIVE_SPAWN_TOKEN;
  else delete payload.hive_spawn;
  // The process that started this hook, for a command call's heavy-job slot: the app judges it from its own process
  // listing. Only this pid is sent; the shim starts no process. A value the payload carried is dropped.
  delete payload.hook_ppid;
  delete payload.hook_ppid_command;
  if (payload.hook_event_name === 'PreToolUse' && payload.tool_input && typeof payload.tool_input.command === 'string') payload.hook_ppid = process.ppid;
  const sock = process.env.HIVE_SOCK;
  if (isStatus) {
    // Status-line mode: Claude Code pipes the session status JSON (incl.
    // context_window.total_input_tokens / .context_window_size) after every
    // response. Print the in-terminal gauge IMMEDIATELY (the TUI is waiting),
    // then forward the payload to the harness fire-and-forget so the agent
    // card's context gauge updates push-based, with the EXACT window size.
    payload.hook_event_name = 'Status';
    const cw = payload.context_window || {};
    const used = cw.total_input_tokens, size = cw.context_window_size;
    if (typeof used === 'number' && typeof size === 'number' && size > 0) {
      const pct = Math.round((used / size) * 100);
      process.stdout.write('ctx ' + Math.round(used / 1000) + 'k/' + Math.round(size / 1000) + 'k (' + pct + '%)');
    }
    if (sock) {
      try {
        const c = net.createConnection(sock, () => { c.end(JSON.stringify(payload) + '\\n'); });
        c.on('error', () => {});
        c.on('close', () => process.exit(0));
      } catch (_) { process.exit(0); }
    } else {
      process.exit(0);
    }
    setTimeout(() => process.exit(0), 1500).unref();
    return;
  }
  // Scoped write roots, set by the app per spawn: a protected file write that cannot be checked is refused, and the
  // refusal counted (one byte per refusal) in the app's private folder this file runs from. Anything else exits 0.
  const guarded = process.env.HIVE_SCOPED_ROOTS === '1' && payload.hook_event_name === 'PreToolUse'
    && ${JSON.stringify(PROTECTED_WRITE_TOOLS)}.indexOf(payload.tool_name) !== -1;
  const refuse = (why) => {
    try {
      const fs = require('fs');
      const path = require('path');
      const dir = path.join(__dirname, ${JSON.stringify(FAIL_CLOSED_DIR)});
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const id = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(process.env.AGENT_ID || '') ? process.env.AGENT_ID : '_unknown';
      fs.appendFileSync(path.join(dir, id + '.' + why), '1', { mode: 0o600 });
    } catch (_) {}
    try {
      require('fs').writeSync(1, JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: 'Refused: the hive app could not check this file write against the agent write roots (' + why + '). Try again shortly.' } }));
    } catch (_) {}
    process.exit(0);
  };
  if (!sock) { if (guarded) refuse('no-socket'); process.exit(0); }
  let resp = '';
  const done = (code) => {
    if (guarded) {
      let reply = null;
      try { reply = JSON.parse(resp); } catch (_) {}
      if (!reply || typeof reply !== 'object' || Array.isArray(reply)) refuse('malformed');
    }
    if (resp) process.stdout.write(resp);
    process.exit(code);
  };
  const c = net.createConnection(sock, () => c.write(JSON.stringify(payload) + '\\n'));
  c.setEncoding('utf8');
  c.on('data', (d) => { resp += d; });
  c.on('end', () => done(0));
  c.on('error', (e) => { if (guarded) refuse(e && (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') ? 'no-socket' : 'connect-error'); process.exit(0); });
  setTimeout(() => { if (guarded) refuse('timeout'); process.exit(0); }, 5000).unref();
});
`;

// ─── agy-hook shim (written to <hive>/bin/agy-hook.cjs) ──────────────────────
// Antigravity's `agy` CLI fires lifecycle hooks (PreToolUse/PostToolUse/Stop/
// PreInvocation/PostInvocation) but with a DIFFERENT stdin shape than Claude
// (conversationId / toolCall{name,args} / workspacePaths, and no hook_event_name
// — the event arrives as argv from the hooks.json command). This shim normalizes
// that into the same HookPayload the HookServer already consumes, so status,
// inbox-drain-on-Stop, and tool gating are reused UNCHANGED, then translates the
// server's Claude-shaped response back into agy's stdout contract (decision:
// allow|deny|block + a message). Scoped by AGENT_ID: a personal agy session
// (no AGENT_ID in env) is a no-op, so the global hooks.json never disturbs the
// user's own agy usage — only hive workers (spawned with AGENT_ID set) bridge.
// NOTE (agy bug, antigravity-cli#49): the loader reads ~/.gemini/antigravity-cli/
// hooks.json but the trigger reads ~/.gemini/config/hooks.json — we write BOTH.
const AGY_HOOK_SHIM = `#!/usr/bin/env node
'use strict';
const net = require('net');
const event = process.argv[2] || 'Unknown';
const agentId = process.env.AGENT_ID || null;
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { data += d; });
process.stdin.on('end', () => {
  const sock = process.env.HIVE_SOCK;
  if (!agentId || !sock) { process.exit(0); } // not a hive worker → ignore
  let agy = {};
  try { agy = JSON.parse(data || '{}'); } catch (_) {}
  const tc = agy.toolCall || {};
  // The seat the app spawned goes first, as the Claude hook shim sends it: the hook server keys operator controls on it.
  const payload = {
    hive_seat_id: agentId,
    hook_event_name: event,
    agent_id: agentId,
    session_id: agy.conversationId,
    transcript_path: agy.transcriptPath,
    cwd: Array.isArray(agy.workspacePaths) ? agy.workspacePaths[0] : undefined,
    tool_name: tc.name,
    tool_input: tc.args
  };
  let resp = '';
  const done = () => {
    // Translate the HookServer's Claude-shaped reply into agy's contract. CRITICAL:
    // agy treats ANY object written to stdout as a decision and FAIL-CLOSES (an
    // empty/decision-less object = DENY). So emit JSON ONLY when there's a real
    // directive (deny/block/steer); otherwise write NOTHING — no output = allow.
    let out = null;
    try {
      const r = JSON.parse(resp || '{}');
      if (r.decision === 'block') out = { decision: 'block', reason: r.reason, stopReason: r.reason, systemMessage: r.reason };
      else if (r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny') out = { decision: 'deny', reason: r.hookSpecificOutput.permissionDecisionReason };
      else if (r.continue === false) out = { decision: 'block', stopReason: r.stopReason };
      else if (r.hookSpecificOutput && r.hookSpecificOutput.additionalContext) out = { systemMessage: r.hookSpecificOutput.additionalContext };
    } catch (_) {}
    if (out) { try { process.stdout.write(JSON.stringify(out)); } catch (_) {} }
    process.exit(0);
  };
  try {
    const c = net.createConnection(sock, () => c.write(JSON.stringify(payload) + '\\n'));
    c.setEncoding('utf8');
    c.on('data', (d) => { resp += d; });
    c.on('end', done);
    c.on('error', () => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  } catch (_) { process.exit(0); }
});
`;

// ─── pi bridge extension (written to <agentDir>/.pi-agent/extensions/) ───────
// A bundled extension for Pi (earendil-works). Pi exposes a pi.on(event,…)
// lifecycle; this posts cth-hook-shaped payloads to HIVE_SOCK on tool_call /
// tool_result / agent_end and AUTO-APPROVES tool calls when the floor is in auto
// mode (HIVE_AUTO_APPROVE, gated by config.autoMode — Pam guardrail #5). The
// agent_end→Stop keeps the harness status in step (→ idle) so the renderer idle
// inbox-wake nudge can deliver mail. Fully wrapped so a wrong API guess can never
// break the spawn. LIVE-UNVERIFIED (Pi's exact extension surface needs BYOK keys).
const PI_EXTENSION = `'use strict';
var net = require('node:net');
var SOCK = process.env.HIVE_SOCK;
var AGENT = process.env.AGENT_ID || null;
var AUTO = process.env.HIVE_AUTO_APPROVE === '1';
/* The seat the app spawned goes first, as the Claude hook shim sends it: the hook server keys operator controls on it. */
function seated(payload) {
  var rest = Object.assign({}, payload);
  delete rest.hive_seat_id;
  return Object.assign({ hive_seat_id: AGENT }, rest);
}
function post(payload) {
  try {
    if (!SOCK) return;
    payload.agent_id = payload.agent_id || AGENT;
    payload = seated(payload);
    var c = net.createConnection(SOCK, function () { try { c.end(JSON.stringify(payload) + '\\n'); } catch (e) {} });
    c.on('error', function () {});
  } catch (e) {}
}
/* Ask the hook server and wait, for the one event a provider can act on. Fails open: an unreachable
   server must not wedge the agent. A frame that cannot be sent answers at once. */
function ask(payload, allowed) {
  var frame;
  try {
    if (!SOCK) return allowed;
    payload.agent_id = payload.agent_id || AGENT;
    frame = JSON.stringify(seated(payload)) + '\\n';
  } catch (e) { return allowed; }
  return new Promise(function (resolve) {
    var resp = '';
    var timer = null;
    var done = function () {
      if (timer) clearTimeout(timer);
      var out = null;
      try { out = JSON.parse(resp).hookSpecificOutput; } catch (e) {}
      resolve(out && out.permissionDecision === 'deny' ? { block: true, reason: out.permissionDecisionReason } : allowed);
    };
    try {
      if (typeof setTimeout === 'function') timer = setTimeout(done, 5000);
      var c = net.createConnection(SOCK, function () { try { c.end(frame); } catch (e) { done(); } });
      c.on('data', function (d) { resp += d; });
      c.on('end', done);
      c.on('error', done);
    } catch (e) { done(); }
  });
}
function firstDefined(primary, fallback) {
  return primary !== undefined && primary !== null ? primary : fallback;
}
function piField(ev, key) {
  try { return ev == null ? undefined : ev[key]; } catch (e) { return undefined; }
}
function piToolName(ev) {
  var tool = piField(ev, 'tool');
  return firstDefined(piField(ev, 'toolName'), firstDefined(piField(ev, 'name'), piField(tool, 'name')));
}
function piToolInput(ev) {
  return firstDefined(piField(ev, 'input'), piField(ev, 'args'));
}
function piToolPayload(hookEventName, ev) {
  return {
    hook_event_name: hookEventName,
    tool_name: piToolName(ev),
    tool_use_id: piField(ev, 'toolCallId'),
    tool_input: piToolInput(ev)
  };
}
function register(pi) {
  if (!pi || typeof pi.on !== 'function') return false;
  try {
    pi.on('tool_call', function (ev) {
      var allowed;
      if (AUTO) { try { if (ev && typeof ev.approve === 'function') ev.approve(); } catch (e) {} allowed = { approve: true }; }
      return ask(piToolPayload('PreToolUse', ev), allowed);
    });
    pi.on('tool_result', function (ev) { post(piToolPayload('PostToolUse', ev)); });
    pi.on('agent_end', function () { post({ hook_event_name: 'Stop' }); });
    return true;
  } catch (e) { return false; }
}
try { if (typeof globalThis !== 'undefined' && globalThis.pi) register(globalThis.pi); } catch (e) {}
module.exports = function (pi) { return register(pi); };
module.exports.activate = function (pi) { return register(pi); };
module.exports.default = module.exports;
`;

// ─── opencode bridge plugin (written to <agentDir>/.opencode/plugin/) ────────
// A bundled plugin for OpenCode (anomalyco/opencode) — god Decision 1. OpenCode
// has no Claude-shaped Stop hook but its plugin API exposes a real session.idle
// event; this posts cth-hook-shaped payloads to HIVE_SOCK on tool.execute.before/
// after + session.idle. The session.idle→Stop keeps status in step (→ idle) so the
// renderer idle inbox-wake nudge delivers mail. ESM (OpenCode runs on Bun). Fully
// wrapped. LIVE-UNVERIFIED (plugin auto-load + session.idle firing need BYOK keys).
const OPENCODE_PLUGIN = `import { createConnection } from 'node:net';
const SOCK = process.env.HIVE_SOCK;
const AGENT = process.env.AGENT_ID || null;
/* The seat the app spawned goes first, as the Claude hook shim sends it: the hook server keys operator controls on it. */
function seated(payload) {
  const rest = Object.assign({}, payload);
  delete rest.hive_seat_id;
  return Object.assign({ hive_seat_id: AGENT }, rest);
}
function post(payload) {
  try {
    if (!SOCK) return;
    payload.agent_id = payload.agent_id || AGENT;
    payload = seated(payload);
    const c = createConnection(SOCK, () => { try { c.end(JSON.stringify(payload) + '\\n'); } catch (e) {} });
    c.on('error', () => {});
  } catch (e) {}
}
/* Ask the hook server and wait: the reason to refuse the call, or null. Fails open, so an unreachable
   server cannot wedge the agent. */
function denial(payload) {
  return new Promise((resolve) => {
    let resp = '';
    let timer = null;
    const done = () => {
      if (timer) clearTimeout(timer);
      let out = null;
      try { out = JSON.parse(resp).hookSpecificOutput; } catch (e) {}
      resolve(out && out.permissionDecision === 'deny' ? (out.permissionDecisionReason || 'Denied.') : null);
    };
    try {
      if (!SOCK) return done();
      payload.agent_id = payload.agent_id || AGENT;
      const frame = JSON.stringify(seated(payload)) + '\\n';
      timer = setTimeout(done, 5000);
      const c = createConnection(SOCK, () => { try { c.end(frame); } catch (e) { done(); } });
      c.on('data', (d) => { resp += d; });
      c.on('end', done);
      c.on('error', done);
    } catch (e) { done(); }
  });
}
export const HiveBridge = async () => {
  const children = new Set();
  return {
    event: async (input) => {
      try {
        const ev = (input && input.event) || {};
        const props = ev.properties || {};
        if ((ev.type === 'session.created' || ev.type === 'session.updated') && props.info && props.info.parentID) children.add(props.info.id);
        // A subagent is a child session under this PTY, and goes idle while its parent is still busy.
        if (ev.type === 'session.idle') post({ hook_event_name: children.has(props.sessionID) ? 'SubagentStop' : 'Stop', tool_session_id: props.sessionID || 'unknown' });
      } catch (e) {}
    },
    'tool.execute.before': async (input, output) => {
      const reason = await denial({ hook_event_name: 'PreToolUse', tool_name: input && (input.tool || input.name), tool_use_id: input && input.callID, tool_session_id: input && input.sessionID, tool_input: (output && output.args) || (input && input.args) });
      if (reason) throw new Error(reason);
    },
    'tool.execute.after': async (input) => {
      try { post({ hook_event_name: 'PostToolUse', tool_name: input && (input.tool || input.name), tool_use_id: input && input.callID, tool_input: input && input.args }); } catch (e) {}
    }
  };
};
export default HiveBridge;
`;

// Official Gemini CLI bridge. Gemini already sends snake_case payload fields;
// normalize its event names, then translate HookServer decisions back into
// Gemini's documented hook output contract.
const GEMINI_HOOK_SHIM = `#!/usr/bin/env node
'use strict';
const net = require('net');
const agentId = process.env.AGENT_ID || null;
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { data += d; });
process.stdin.on('end', () => {
  const sock = process.env.HIVE_SOCK;
  if (!agentId || !sock) { process.exit(0); }
  let gemini = {};
  try { gemini = JSON.parse(data || '{}'); } catch (_) {}
  const names = {
    SessionStart: 'SessionStart',
    BeforeAgent: 'UserPromptSubmit',
    BeforeTool: 'PreToolUse',
    AfterTool: 'PostToolUse',
    AfterAgent: 'Stop'
  };
  // The seat the app spawned goes first, as the Claude hook shim sends it: the hook server keys operator controls on it.
  // A hive_seat_id the payload carried is replaced.
  const rest = { ...gemini };
  delete rest.hive_seat_id;
  const payload = {
    hive_seat_id: agentId,
    ...rest,
    hook_event_name: names[gemini.hook_event_name] || gemini.hook_event_name || 'Unknown',
    agent_id: agentId
  };
  let resp = '';
  const done = () => {
    let out = null;
    try {
      const r = JSON.parse(resp || '{}');
      if (r.continue === false) out = { continue: false, stopReason: r.stopReason };
      else if (r.decision === 'block') out = { decision: 'deny', reason: r.reason };
      else if (r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny') {
        out = { decision: 'deny', reason: r.hookSpecificOutput.permissionDecisionReason };
      } else if (r.hookSpecificOutput && r.hookSpecificOutput.additionalContext) {
        out = { hookSpecificOutput: { additionalContext: r.hookSpecificOutput.additionalContext } };
      }
    } catch (_) {}
    if (out) { try { process.stdout.write(JSON.stringify(out)); } catch (_) {} }
    process.exit(0);
  };
  try {
    const c = net.createConnection(sock, () => c.write(JSON.stringify(payload) + '\\n'));
    c.setEncoding('utf8');
    c.on('data', (d) => { resp += d; });
    c.on('end', done);
    c.on('error', () => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  } catch (_) { process.exit(0); }
});
`;

// ─── grok-hook shim (written to <hive>/bin/grok-hook.cjs) ───────────────────
// Grok's lifecycle events and decisions are Claude-compatible, but the wire
// payload is camelCase and uses snake_case event values. Normalize the input for
// HookServer and translate its Claude-style permission denial into Grok's direct
// decision form. Scoped by AGENT_ID so the trusted global hook is inert outside
// Munder-spawned workers.
const GROK_HOOK_SHIM = `#!/usr/bin/env node
'use strict';
const net = require('net');
const agentId = process.env.AGENT_ID || null;
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { data += d; });
process.stdin.on('end', () => {
  const sock = process.env.HIVE_SOCK;
  if (!agentId || !sock) { process.exit(0); }
  let grok = {};
  try { grok = JSON.parse(data || '{}'); } catch (_) {}
  const names = {
    pre_tool_use: 'PreToolUse',
    post_tool_use: 'PostToolUse',
    post_tool_use_failure: 'PostToolUseFailure',
    permission_denied: 'PermissionDenied',
    stop: 'Stop',
    stop_failure: 'StopFailure',
    session_start: 'SessionStart',
    session_end: 'SessionEnd',
    user_prompt_submit: 'UserPromptSubmit',
    notification: 'Notification',
    subagent_start: 'SubagentStart',
    subagent_stop: 'SubagentStop',
    pre_compact: 'PreCompact',
    post_compact: 'PostCompact'
  };
  // The seat the app spawned goes first, as the Claude hook shim sends it: the hook server keys operator controls on it.
  const payload = {
    hive_seat_id: agentId,
    hook_event_name: names[grok.hookEventName] || grok.hookEventName || 'Unknown',
    agent_id: agentId,
    session_id: grok.sessionId,
    cwd: grok.cwd || grok.workspaceRoot,
    tool_name: grok.toolName,
    tool_input: grok.toolInput,
    stop_hook_active: grok.stopHookActive,
    prompt: grok.prompt,
    source: grok.source,
    notification_type: grok.notificationType,
    message: grok.message
  };
  let resp = '';
  const done = () => {
    let out = null;
    try {
      const r = JSON.parse(resp || '{}');
      if (r.continue === false) out = { continue: false, stopReason: r.stopReason };
      else if (r.decision === 'block') out = { decision: 'block', reason: r.reason };
      else if (r.hookSpecificOutput && r.hookSpecificOutput.permissionDecision === 'deny') {
        out = { decision: 'deny', reason: r.hookSpecificOutput.permissionDecisionReason };
      } else if (r.hookSpecificOutput && r.hookSpecificOutput.additionalContext) {
        out = r;
      }
    } catch (_) {}
    if (out) { try { process.stdout.write(JSON.stringify(out)); } catch (_) {} }
    process.exit(0);
  };
  try {
    const c = net.createConnection(sock, () => c.write(JSON.stringify(payload) + '\\n'));
    c.setEncoding('utf8');
    c.on('data', (d) => { resp += d; });
    c.on('end', done);
    c.on('error', () => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  } catch (_) { process.exit(0); }
});
`;
