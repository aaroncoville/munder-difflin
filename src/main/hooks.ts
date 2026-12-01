/**
 * HookServer — the bridge between `claude` lifecycle hooks and the harness.
 *
 * Each spawned agent is launched with `--settings` pointing its hooks at a tiny
 * shim (see HOOK_SHIM in hive.ts) that forwards the hook payload to the Unix
 * domain socket this server listens on. We then:
 *   - drive avatar state from PreToolUse/PostToolUse/Notification/etc., and
 *   - report lifecycle boundaries while renderer-side guarded queues deliver
 *     inbox work only after the session reaches a safe idle prompt.
 *
 * Runs in the Electron main process.
 */
import { createServer, createConnection, type Server, type Socket } from 'node:net';
import { existsSync, rmSync, statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { Notification, type WebContents } from 'electron';
import type { HiveManager } from './hive';
import { gateHeavyCall, settleHeavyCall, type HeavyJobLock } from '../core/heavyJob';
import type { HarnessConfig } from './config';
import type { ControlRegistry } from '../core/control';
import type { CircuitBreaker } from '../core/breaker';
import { estimateCostUsd } from '../core/pricing';
import { validateHookEvent } from '../shared/hookEvents';
import { frameIds } from '../core/usageEvents';
import { isProtectedWrite, refusedWrite, type RootsContext } from '../core/writeRoots';

/** Maximum JSON payload bytes in one newline-delimited hook frame. */
const MAX_HOOK_FRAME_BYTES = 256 * 1024;

interface HookPayload {
  /** Ownership probe from ensureListening(): answered with { pong, instance }, never a hook. */
  ping?: string;
  hook_event_name?: string;
  agent_id?: string | null;
  /** The seat the app spawned, added by the hook shim from its environment; agent_id is the CLI's own (a subagent's
   *  id for a subagent's calls). */
  hive_seat_id?: string | null;
  /** A scoped spawn's token, added by the shim from its environment: which spawn's policy judges this call. */
  hive_spawn?: string;
  session_id?: string;
  transcript_path?: string;
  /** Status-line payloads only: the session's live context accounting. */
  context_window?: { total_input_tokens?: number; context_window_size?: number };
  cwd?: string;
  tool_name?: string;
  tool_input?: unknown;
  tool_use_id?: string;
  /** The provider session a tool call or idle event belongs to, where one PTY runs several. Not
   *  session_id, which is the session the agent resumes. */
  tool_session_id?: string;
  stop_hook_active?: boolean;
  prompt?: string;
  source?: string;
  notification_type?: string;
  /** Notification hook text, e.g. "Claude is waiting for your input" (idle) vs a
   *  permission request. Used to tell "needs you" from "just done / lingering". */
  message?: string;
  /** CostSample payloads only (synthesized by the proxy-bridge sidecar for
   *  qwen). Raw token counts for one response, fed to the cost ledger. */
  model?: string;
  input?: number;
  output?: number;
  cache_read?: number;
  cache_creation?: number;
}

/** Live health of the hook socket — the ONE endpoint every lifecycle hook,
 *  proxy-bridge emit and cost sample travels through. When nothing accepts on
 *  it the shims' connect() fails and they exit 0 with empty stdout, which the
 *  CLI reads as "allow": the breaker is inert, fleet.json never appears, no cost
 *  is recorded — and until #277 nothing said so. The beat writes this into
 *  fleet.json so an operator (or god) can see it without a debugger. */
export interface HookSocketHealth {
  /** Who holds and who awaits the heavy-job slots; absent when no lock is wired. */
  heavyLock?: ReturnType<HeavyJobLock['status']>;
  /** HIVE_SOCK — where the shims connect. null while the hive has no root. */
  path: string | null;
  /** True only while our server is listening AND (POSIX) the path still
   *  resolves to the socket we bound — a socket FILE can exist while nothing
   *  accepts on it, so existence proves nothing. */
  listening: boolean;
  /** Epoch ms of the current bind; null when not listening. */
  since: number | null;
  /** The last bind/verify failure — 'EADDRINUSE', 'ENOENT', 'REPLACED',
   *  'NOROOT', … — or null when healthy. */
  lastError: string | null;
  /** Bind attempts since the last successful listen (0 when healthy). */
  attempts: number;
  /** Listeners this process had to abandon because a stranger took the path
   *  (see detach()) — a non-zero count is worth a look. */
  orphans: number;
  /** Where Claude and Codex hooks load from: ok only when the app's runtime folder is staged and verified. */
  runtime?: { configured: boolean; ok: boolean; reason?: string };
}

/** Back-off between automatic re-bind attempts after a failure. Once spent, the
 *  beat still calls ensureListening() on its own cadence, so the server never
 *  stops trying — it just stops toasting. */
const BIND_RETRY_MS = [500, 1_000, 2_000, 4_000, 8_000];

/** Identity of the socket FILE we bound — enough to tell, synchronously, whether
 *  the path still leads to it (APFS/NTFS never reuse inode numbers). */
interface FileMark { dev: number; ino: number }
const markOf = (p: string): FileMark | null => {
  try { const st = statSync(p); return { dev: st.dev, ino: st.ino }; } catch { return null; }
};
const sameMark = (a: FileMark | null, b: FileMark | null): boolean =>
  !!a && !!b && a.dev === b.dev && a.ino === b.ino;

/** Who answers at the path: nobody (missing, or a stale file from a crashed
 *  run), a stranger (another live instance — never touched), or us. */
type PathOwner = 'nobody' | 'other' | 'self';

/** The longest tool name kept as a seat's last tool. */
const LAST_TOOL_MAX = 80;

export class HookServer {
  private server: Server | null = null;
  /** This process's identity, echoed back by the ownership ping so a probe can
   *  tell "our listener" from "some other live instance" at the same path. */
  private readonly instanceId = randomUUID();
  /** This server's identity, as its ownership ping answers it. */
  instance(): string { return this.instanceId; }
  /** The socket FILE we bound (POSIX), so stop() and the beat can tell our
   *  socket from one another instance created at the same path (#277). */
  private mark: FileMark | null = null;
  private bound: { path: string; since: number } | null = null;
  /** Listeners abandoned because a stranger owns the path now. Closing one would
   *  make libuv unlink(2) the PATH — by name, not by inode — and take the
   *  stranger's live socket with it. Kept unref()ed until the process exits. */
  private orphans: Server[] = [];
  private lastError: string | null = null;
  private bindAttempts = 0;
  private binding = false;
  private retryTimer: NodeJS.Timeout | null = null;
  /** One toast per outage, not one per retry. */
  private alerted = false;
  /** Set by stop(): the beat must not re-bind while the hive is being moved or
   *  the app is quitting — only start() re-arms. */
  private stopped = false;
  /** agentId → the live session's transcript file, learned from hook payloads.
   *  Lets the harness read per-agent telemetry (e.g. current context size)
   *  even when several agents share one cwd. */
  private transcriptPaths = new Map<string, string>();
  /** agentId → the latest context-window accounting from the statusLine shim
   *  (current tokens + the REAL window size — 200k vs 1M, which nothing else
   *  exposes). The renderer already gets this pushed live on `hive:contextUpdate`;
   *  we also retain the last value here so a main-side read (the voice read-layer's
   *  get_agent_detail / list_agents) can report "how full is each agent's context"
   *  without depending on a renderer round-trip. */
  private contextById = new Map<string, { tokens: number; limit: number; ts: number }>();
  /** The goal last delivered to each agent's current session. Goals are durable
   *  roster state, so repeating an unchanged multi-kilobyte briefing on every
   *  prompt only bloats the transcript. One entry per agent is sufficient: an
   *  agent has one live session, and a new session id replaces the old entry. */
  private deliveredGoalByAgent = new Map<string, { sessionId: string | null; goal: string | null }>();

  constructor(
    private hive: HiveManager,
    private getWebContents: () => WebContents | null,
    private getConfig: () => HarnessConfig,
    /** #7C — operator control state. Optional so tests can omit it. */
    private control?: ControlRegistry,
    /** Circuit breaker (Lane A #6.6b) — fed the hook-derived signals (session id,
     *  repeated identical tool calls). Optional so the server still runs without it. */
    private breaker?: CircuitBreaker,
    /** Standing goal text for an agent (from the durable roster). Optional so
     *  tests can omit it; when set, injected at session start and when changed. */
    private getStandingGoal?: (agentId: string) => string | null,
    /** Optional observer of every hook boundary (agentId, event, message). The
     *  worker inbox-wake watchdog (workerWake.ts) feeds on this to learn when an
     *  agent is parked on a permission/HITL prompt so it never types into it. */
    private onEvent?: (agentId: string | undefined, event: string, message: string | undefined) => void
  ) {}

  /** Bind the hook socket. Asynchronous and safe to call repeatedly — a
   *  listening server is left alone. Before #277 this returned SILENTLY when the
   *  hive had no root yet, and left the outcome of listen() to a console.error
   *  nobody reads: either way the whole control plane could be dead for a
   *  session with nothing logged. Now every outcome is logged (console and the
   *  hive's log.jsonl), failures are retried, and the beat keeps verifying. */
  start(): void {
    this.stopped = false;
    void this.ensureListening();
  }

  /** The hook socket's live state — the beat writes it into fleet.json. */
  /** The runtime status, or nothing: health must never throw. */
  private runtimeHealth(): { runtime?: { configured: boolean; ok: boolean; reason?: string } } {
    try { return typeof this.hive.hookRuntimeStatus === 'function' ? { runtime: this.hive.hookRuntimeStatus() } : {}; } catch { return {}; }
  }

  health(): HookSocketHealth {
    const listening = !!this.server?.listening && this.bound !== null;
    return {
      ...(this.heavyLock ? { heavyLock: this.heavyLock.status() } : {}),
      path: this.hive.sockPath(),
      listening,
      since: listening && this.bound ? this.bound.since : null,
      lastError: this.lastError,
      attempts: this.bindAttempts,
      orphans: this.orphans.length,
      // Whether Claude and Codex hooks load from the app's own runtime folder; absent reads as no.
      ...this.runtimeHealth()
    };
  }

  /** Make sure something is listening at HIVE_SOCK, and that it is US. Called
   *  by start() and then from the beat. Three outcomes:
   *    - not bound (never, or the last bind failed) → bind, with back-off;
   *    - bound, but the path no longer leads to our socket → we are "listening"
   *      on an orphaned inode while every shim's connect() fails: log it as lost
   *      and re-bind — unless a LIVE server owns the path now, which is never
   *      stolen;
   *    - bound and verified → nothing to do. */
  async ensureListening(): Promise<HookSocketHealth> {
    if (this.stopped || this.binding) return this.health();
    const sock = this.hive.sockPath();
    if (!sock) {
      if (this.lastError !== 'NOROOT') {
        this.lastError = 'NOROOT';
        console.warn('[hive] hook socket not bound: the hive has no root yet (the beat will retry)');
      }
      return this.health();
    }
    if (this.server?.listening && this.bound) {
      // Cheap check first (POSIX): the file at the path is still the one we bound.
      if (this.mark && sameMark(this.mark, markOf(sock))) return this.health();
      // Definitive check: does connecting to the path reach US?
      const owner = await this.probe(sock);
      if (owner === 'self') { this.mark = markOf(sock); return this.health(); }
      const code = owner === 'other' ? 'REPLACED' : 'ENOENT';
      this.detach(owner === 'other');
      console.error(`[hive] hook socket LOST (${code}): ${sock} no longer reaches our listener — every hook has been allowed meanwhile`);
      this.hive.appendLog({ kind: 'hooks', state: 'lost', path: sock, code });
      if (owner === 'other') { this.bindAttempts += 1; this.fail(sock, 'EADDRINUSE', 'another process is listening there now'); return this.health(); }
    }
    await this.bind(sock);
    return this.health();
  }

  private async bind(sock: string): Promise<void> {
    this.binding = true;
    try {
      this.bindAttempts += 1;
      if (process.platform !== 'win32' && existsSync(sock)) {
        // A file left by a crashed run is normal and is cleared. A file a LIVE
        // stranger accepts on is theirs: report it, never steal it.
        if (await this.probe(sock) === 'other') { this.fail(sock, 'EADDRINUSE', 'another process is listening there'); return; }
        try { rmSync(sock); } catch { /* listen() below reports it */ }
      }
      const server = createServer((conn) => this.serve(conn));
      const outcome = new Promise<string | null>((resolve) => {
        server.once('listening', () => resolve(null));
        server.once('error', (e: NodeJS.ErrnoException) => resolve(e.code ?? e.message));
      });
      // listen() binds the path — and creates the socket file — synchronously;
      // only the 'listening' event is deferred. Publish the handle and record
      // which file is ours right here, before anything else can run: a caller
      // that looks straight after start() sees the server, and a file that
      // replaces ours later can never be mistaken for it.
      server.listen(sock);
      this.server = server;
      this.mark = process.platform === 'win32' ? null : markOf(sock);
      this.bound = { path: sock, since: Date.now() };
      const err = await outcome;
      if (this.server !== server) return; // stop() or a re-bind took this handle over meanwhile
      if (err !== null) {
        this.server = null;
        this.mark = null;
        this.bound = null;
        try { server.close(); } catch { /* noop */ }
        this.fail(sock, err, 'listen() failed');
        return;
      }
      server.on('error', (e) => console.error('[hive] hook server error:', e));
      this.lastError = null;
      this.bindAttempts = 0;
      this.alerted = false;
      console.log(`[hive] hook server listening on ${sock}`);
      this.hive.appendLog({ kind: 'hooks', state: 'listening', path: sock });
    } finally {
      this.binding = false;
    }
  }

  /** A bind (or verify) failed: say so where an operator can find it, schedule
   *  a retry, and — once the back-off is spent — toast once per outage. */
  private fail(sock: string, code: string, detail: string): void {
    this.lastError = code;
    console.error(`[hive] hook socket bind FAILED (${code}) at ${sock}: ${detail} — attempt ${this.bindAttempts}. Until this recovers every agent hook is ALLOWED and no cost is recorded.`);
    this.hive.appendLog({ kind: 'hooks', state: 'bind-failed', path: sock, code, attempt: this.bindAttempts });
    const i = Math.max(0, this.bindAttempts - 1);
    if (i < BIND_RETRY_MS.length) {
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => { this.retryTimer = null; void this.ensureListening(); }, BIND_RETRY_MS[i]);
      this.retryTimer.unref();
    } else if (!this.alerted) {
      this.alerted = true;
      this.notify('Hive hooks are down', `Nothing is listening at ${sock} (${code}). Every agent hook is being allowed and no cost is recorded until this recovers.`);
    }
  }

  /** One shim connection: a bounded, newline-delimited JSON frame in (#399),
   *  a JSON reply out. The ownership ping is answered here and never reaches
   *  handle(). */
  private serve(conn: Socket): void {
    let pending = Buffer.alloc(0);
    const rejectOversizedFrame = (bytes: number): void => {
      this.hive.appendLog({
        kind: 'hook-frame-rejected',
        reason: 'frame-too-large',
        bytes,
        limit: MAX_HOOK_FRAME_BYTES,
        // Who sent it, from the head of the message: ids only, never its content.
        ...frameIds(pending, (id) => { try { return Object.hasOwn(this.hive.registry().agents, id); } catch { return false; } }),
      });
      conn.destroy();
    };
    conn.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      const nl = pending.indexOf(0x0a);
      if (nl === -1) {
        if (pending.length > MAX_HOOK_FRAME_BYTES) rejectOversizedFrame(pending.length);
        return; // wait for the full line
      }
      // The byte limit covers the JSON payload and excludes its newline.
      if (nl > MAX_HOOK_FRAME_BYTES) {
        rejectOversizedFrame(nl);
        return;
      }
      // Hook shims send one newline-delimited request per connection and stop writing.
      // conn.end() below closes the connection after that single frame is handled.
      const frame = pending.subarray(0, nl).toString('utf8');
      let payload: HookPayload = {};
      try { payload = JSON.parse(frame); } catch { /* ignore */ }
      if (typeof payload.ping === 'string') { conn.end(JSON.stringify({ pong: payload.ping, instance: this.instanceId })); return; }
      let res: unknown = {};
      try { res = this.handle(payload); } catch { res = {}; }
      conn.end(JSON.stringify(res ?? {}));
    });
    conn.on('error', () => { /* shim hung up — ignore */ });
  }

  /** Connect to the path and ask who is there. */
  private probe(sock: string, timeoutMs = 750): Promise<PathOwner> {
    return new Promise((resolve) => {
      let settled = false;
      let connected = false;
      let data = '';
      const nonce = randomUUID();
      const finish = (v: PathOwner): void => {
        if (!settled) { settled = true; resolve(v); }
        try { c.destroy(); } catch { /* noop */ }
      };
      const c = createConnection(sock, () => { connected = true; c.write(JSON.stringify({ ping: nonce }) + '\n'); });
      c.setEncoding('utf8');
      c.on('data', (d) => { data += d; });
      c.on('end', () => {
        try {
          const r = JSON.parse(data) as { pong?: string; instance?: string };
          finish(r.pong === nonce && r.instance === this.instanceId ? 'self' : 'other');
        } catch { finish('other'); }
      });
      c.on('error', () => finish(connected ? 'other' : 'nobody'));
      setTimeout(() => finish(connected ? 'other' : 'nobody'), timeoutMs).unref();
    });
  }

  /** Let go of the current listener. Closing it is right ONLY while the path
   *  still leads to our socket (or to nothing): libuv unlink(2)s the path by NAME
   *  on close, so closing a listener whose path a live stranger has since bound
   *  deletes THEIR socket — the app is up, hooks.sock is gone, every hook
   *  allows, nothing is logged (#277). In that case the handle is abandoned
   *  instead: unreachable by path, one fd, reclaimed at exit. */
  private detach(orphan: boolean): void {
    const s = this.server;
    this.server = null;
    this.mark = null;
    this.bound = null;
    if (!s) return;
    if (orphan) {
      try { s.unref(); } catch { /* noop */ }
      this.orphans.push(s);
      return;
    }
    try { s.close(); } catch { /* noop */ }
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    // Synchronous (quit and relaunch paths cannot wait for a probe): the file
    // at the path is ours → close, and libuv removes it; missing → close, the
    // unlink is a no-op; a DIFFERENT file → someone else bound the path after
    // us, leave their socket alone and abandon ours.
    const sock = this.bound?.path ?? null;
    const now = sock && process.platform !== 'win32' ? markOf(sock) : null;
    const stranger = !!this.mark && !!now && !sameMark(this.mark, now);
    this.detach(stranger);
  }

  /** The transcript file of an agent's CURRENT session, if any hook has fired. */
  transcriptPath(agentId: string): string | undefined {
    return this.transcriptPaths.get(agentId);
  }

  /** The last tool each seat called, from its PreToolUse frames, by the seat the app spawned. */
  private lastToolBySeat = new Map<string, string>();

  /** Keeps the frame's tool as its seat's last: only for a seat the hive has registered; never from a frame whose
   *  token the app holds for another seat; and, for a seat the app holds a spawn token for (its real hooks always
   *  send it), only from a frame carrying that seat's own held token. The name is cut to LAST_TOOL_MAX. Seats removed
   *  from the hive are dropped, so the record is bounded by the roster. */
  private noteLastTool(seatId: string, p: HookPayload): void {
    try {
      const agents = this.hive.registry().agents;
      if (!Object.hasOwn(agents, seatId)) return;
      const policy = typeof p.hive_spawn === 'string' && p.hive_spawn ? this.hive.spawnPolicy(p.hive_spawn) : undefined;
      if (policy && policy.agentId !== seatId) return;
      // A seat the app holds a token for always sends it: a frame without that seat's own held token is not its hooks'.
      if (!policy && this.hive.seatHoldsSpawnToken(seatId)) return;
      this.lastToolBySeat.set(seatId, (p.tool_name as string).slice(0, LAST_TOOL_MAX));
      // A seat removed from the hive since leaves the record here: there is no other point where the server hears of it.
      for (const id of this.lastToolBySeat.keys()) if (!Object.hasOwn(agents, id)) this.lastToolBySeat.delete(id);
    } catch { /* display only: never in the way of the hook */ }
  }

  /** The last tool a seat called, as its hooks reported it (PreToolUse), or undefined before any call. Read by the
   *  fleet snapshot for a seat that reports no telemetry spans (Codex). */
  lastToolFor(seatId: string): string | undefined {
    return this.lastToolBySeat.get(seatId);
  }

  /** The latest context-window accounting for an agent (current tokens + the real
   *  window size), or undefined if no statusLine tick has fired for it yet. */
  contextFor(agentId: string): { tokens: number; limit: number; ts: number } | undefined {
    return this.contextById.get(agentId);
  }

  /** Limits concurrent heavy jobs across agents; null leaves every call alone. */
  private heavyLock: HeavyJobLock | null = null;
  setHeavyLock(lock: HeavyJobLock | null): void { this.heavyLock = lock; }

  /** Watches every hook for the scoped-write-roots dry run; it observes only and never changes the answer. */
  private writeObserver: ((agentId: string | undefined, event: string, p: HookPayload) => void) | null = null;
  setWriteObserver(fn: ((agentId: string | undefined, event: string, p: HookPayload) => void) | null): void { this.writeObserver = fn; }

  /** The roots a seat is held to when scoped roots are enforced for it; 'unchecked' for a seat whose writes are not
   *  checked; null for an id the app did not spawn. */
  private writeGate: ((seatId: string, spawnToken: unknown) => RootsContext | 'unchecked' | 'refuse' | null) | null = null;
  setWriteGate(fn: ((seatId: string, spawnToken: unknown) => RootsContext | 'unchecked' | 'refuse' | null) | null): void { this.writeGate = fn; }

  /** Why a file write must be refused under the seat's scoped roots, or null. The seat is the shim's hive_seat_id, never
   *  the CLI's agent_id, which for a subagent's calls is the subagent's own id. With scoped roots on, a protected write
   *  whose seat is missing or not one the app spawned is refused. The reason names the path's class, never the path. A
   *  check that fails is a refusal: the tool is one the OS sandbox does not hold. */
  private writeDenial(p: HookPayload): string | null {
    if (!this.writeGate || !isProtectedWrite(p.tool_name)) return null;
    const seat = typeof p.hive_seat_id === 'string' && p.hive_seat_id ? p.hive_seat_id : null;
    let cls: string | null;
    try {
      const ctx = seat ? this.writeGate(seat, p.hive_spawn) : null;
      if (ctx === 'unchecked') return null;
      if (ctx === 'refuse') return 'Refused by scoped write roots: this call could not be matched to the spawn of its agent.';
      if (!ctx) {
        if (this.getConfig().scopedRoots !== true) return null;
        return 'Refused by scoped write roots: the agent this call belongs to could not be identified.';
      }
      cls = refusedWrite(p.tool_name, p.tool_input, ctx, p.cwd);
    } catch { cls = 'unknown'; }
    return cls ? `Refused by scoped write roots: this agent may not write there (${cls}). Write in your own folder, evidence/ or your working folder.` : null;
  }

  /** A call from a scheduled run's CLI: its spawn token is one the app holds now as a scheduled run's, issued for the
   *  seat the call names. Any other token (made up, revoked when the run ended, or issued before a restart) is an
   *  unknown token, handled as before. The run is not the agent's interactive seat: the gates apply to it (halt, the operator's tool gate, the write check, the
   *  heavy-job lock, where it is a holder of its own), and nothing of the seat's state is read or changed: not its
   *  recorded session, steering, goal, mail line, notices, card events or breaker. */
  private handleScheduled(p: HookPayload, token: string): unknown {
    const seatId = (typeof p.hive_seat_id === 'string' && p.hive_seat_id) || p.agent_id || undefined;
    const event = p.hook_event_name ?? 'Unknown';
    // Named from a digest of the token, never the token itself, which is the run's credential.
    const holder = `${seatId ?? '_unknown'}~scheduled-${createHash('sha256').update(token).digest('hex').slice(0, 8)}`;
    if (this.heavyLock) settleHeavyCall(this.heavyLock, holder, event, p);
    if (seatId && this.control?.shouldHalt(seatId)) return { continue: false, stopReason: 'Halted by the operator from the floor.' };
    if (event !== 'PreToolUse') return {};
    const deny = (reason: string): unknown => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } });
    if (seatId && this.control) {
      const d = this.control.toolDecision(seatId, p.tool_name ?? '');
      if (d.deny) return deny(d.reason ?? 'Denied by operator.');
    }
    const refused = this.writeDenial(p);
    if (refused) return deny(refused);
    const heavy = this.heavyLock ? gateHeavyCall(this.heavyLock, holder, p) : null;
    return heavy ? deny(heavy) : {};
  }

  private handle(p: HookPayload): unknown {
    if (typeof p.hive_spawn === 'string' && p.hive_spawn) {
      const policy = this.hive.spawnPolicy(p.hive_spawn);
      const seat = (typeof p.hive_seat_id === 'string' && p.hive_seat_id) || p.agent_id;
      if (policy?.scheduled === true && policy.agentId === seat) return this.handleScheduled(p, p.hive_spawn);
    }
    const agentId = p.agent_id ?? undefined;
    // The operator's controls and the write-roots dry run are keyed on the seat the app spawned. For a subagent's calls
    // the CLI's agent_id is the subagent's own id, which the app never learns. A frame with no hive_seat_id (an older
    // shim) falls back to agent_id.
    const seatId = (typeof p.hive_seat_id === 'string' && p.hive_seat_id) || agentId;
    const event = p.hook_event_name ?? 'Unknown';
    this.onEvent?.(agentId, event, p.message);
    try { this.writeObserver?.(seatId, event, p); } catch { /* observation never blocks a hook */ }
    if (agentId && typeof p.transcript_path === 'string' && p.transcript_path) {
      this.transcriptPaths.set(agentId, p.transcript_path);
    }

    // Status-line payloads carry the session's EXACT context accounting —
    // current tokens AND the real window size (200k vs 1M, which nothing else
    // exposes). Forward to the renderer for the agent-card context gauge.
    // Handled FIRST and returned early: this is pure telemetry from the
    // statusLine shim, not a real hook boundary — it must never trip the
    // HALT gate or feed the breaker's loop detector below. The early return
    // also (deliberately) skips recordSession for status ticks: a statusLine
    // payload's session_id adds nothing the real hooks don't already record,
    // and telemetry should never write to the registry. transcript_path IS
    // still captured above, where every payload shape benefits from it.
    if (event === 'Status') {
      const cw = p.context_window;
      if (agentId && cw && typeof cw.total_input_tokens === 'number'
        && typeof cw.context_window_size === 'number' && cw.context_window_size > 0) {
        // Retain for main-side reads (voice get_agent_detail / list_agents) …
        this.contextById.set(agentId, {
          tokens: cw.total_input_tokens,
          limit: cw.context_window_size,
          ts: Date.now()
        });
        // … and forward live to the renderer's agent-card context gauge.
        this.getWebContents()?.send('hive:contextUpdate', {
          agentId,
          tokens: cw.total_input_tokens,
          limit: cw.context_window_size
        });
      }
      return {};
    }

    // Recorded before any gate: a call the operator or a gate refuses was still the seat's last tool call.
    if (event === 'PreToolUse' && seatId && typeof p.tool_name === 'string' && p.tool_name) this.noteLastTool(seatId, p);

    // Before every gate and early return below: a finished call must free its heavy-job slot even
    // when the agent is halted or the hook answers with queued context.
    if (agentId && this.heavyLock) settleHeavyCall(this.heavyLock, agentId, event, p);

    // 7C.3 — a graceful operator HALT overrides everything (incl. the inbox
    // drain below): stop the agent CLEANLY at this hook boundary rather than
    // killing the PTY. session_id is in the payload for a later --resume.
    if (seatId && this.control?.shouldHalt(seatId)) {
      this.emit(seatId, event, p);
      return { continue: false, stopReason: 'Halted by the operator from the floor.' };
    }

    // Capture the Claude Code session id for idempotent --resume + cost dedup
    // (Lane A #6.6a). Cheap: recordSession writes only when it changes.
    if (agentId && p.session_id) this.hive.recordSession(agentId, p.session_id);

    // CostSample — synthesized by the proxy-bridge sidecar (qwen) on every
    // response with usage. Persist it to the SAME cost ledger as Claude's OTel
    // path, keyed by the synthesized session_id, then return early so cost stays
    // OUT of the Claude-only OTel/breaker/drain paths below. `usd` is the fallback
    // per-model estimate (a local model normally costs ~$0, but the row keeps the
    // accounting schema uniform). Pure telemetry — never feeds the loop detector.
    if (event === 'CostSample') {
      if (agentId && p.session_id) {
        const input = p.input ?? 0;
        const output = p.output ?? 0;
        const cacheRead = p.cache_read ?? 0;
        const cacheCreation = p.cache_creation ?? 0;
        this.hive.appendCostLedger({
          agentId,
          sessionId: p.session_id,
          ts: Date.now(),
          input,
          output,
          cacheRead,
          cacheCreation,
          model: p.model ?? '',
          usd: estimateCostUsd(p.model, {
            inputTokens: input,
            outputTokens: output,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheCreation
          })
        });
      }
      return {};
    }

    // Feed the breaker its hook-derived loop signal: a tool that actually ran.
    // A repeated identical (name+input) PostToolUse is the runaway-loop tell.
    if (event === 'PostToolUse' && agentId) {
      this.breaker?.recordToolUse(agentId, p.tool_name, p.tool_input);
    }

    // A human just spoke to this agent (issue #376): stamp the third progress
    // clock the no-progress arm reads. A conversation is prose in, prose out —
    // no hive file changes, no tool spans — which the arm otherwise reads as
    // "generating tokens without coordinating". A runaway loop is ONE prompt
    // followed by many tool calls, so this clock goes stale exactly when it
    // should and blinds nothing.
    if (event === 'UserPromptSubmit' && agentId) {
      this.breaker?.recordUserPrompt(agentId);
      // A new turn reads the inbox, so the mail that woke it is not announced again on its first tool call.
      try { this.hive.clearMailLine?.(agentId); } catch { /* optional */ }
    }

    // Compaction exemption (issue #109): PreCompact opens it so the compaction
    // token burst can't trip the Δoutput arms; PostCompact — or any SessionStart,
    // since a fresh session makes in-flight compaction state moot — closes it
    // down to the trailing grace (a no-op when nothing was compacting).
    if (event === 'PreCompact' && agentId) this.breaker?.recordCompactStart(agentId);
    if ((event === 'PostCompact' || event === 'SessionStart') && agentId) {
      this.breaker?.recordCompactEnd(agentId);
    }

    if ((event === 'Stop' || event === 'SubagentStop') && agentId) {
      // The agent has no turn running until its next prompt — exempt the
      // breaker's no-progress arm: an idle, waiting
      // agent cannot loop (no tool calls land without a turn to run them in)
      // and burns no tokens, so any Δoutput the arm sees here is stale
      // usage-sample noise, not real generation.
      this.breaker?.recordStop(agentId);
      // The turn is over: mail it has not read is the idle wake's to announce, not a line in the next turn.
      if (event === 'Stop') { try { this.hive.clearMailLine?.(agentId); } catch { /* optional */ } }
      // Respect any upstream Stop hook that already re-entered this boundary.
      if (p.stop_hook_active) { this.emit(agentId, event, p); return {}; }
      // Never turn unread hive mail into a forced continuation at Stop. That old
      // path bypassed terminal-draft/HITL safety and could spend credits while a
      // user was answering a question. Inbox files remain durable; the renderer
      // wakes the agent later through its guarded idle-only delivery path.
      this.notify(agentId ?? 'Agent', 'finished — idle');
      this.emit(agentId, event, p);
      return {};
    }

    // 7C.1 — HITL gate: deny a tool call at the PreToolUse boundary when the
    // agent is paused or this tool is gated. Race-free (immediate return, no
    // renderer round-trip → can't hit the shim timeout). Slow human APPROVAL is
    // deliberately left to Claude's native permission prompt.
    if (event === 'PreToolUse' && seatId && this.control) {
      const d = this.control.toolDecision(seatId, p.tool_name ?? '');
      if (d.deny) {
        this.emitControl(seatId, p.tool_name, d.reason);
        this.emit(seatId, event, p);
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: d.reason ?? 'Denied by operator.'
          }
        };
      }
    }

    // Scoped write roots: a file write outside the seat's roots is refused here, before a heavy-job slot can be taken
    // for it. It is the hook's answer, so it holds in bypass mode too, where nothing prompts.
    if (event === 'PreToolUse') {
      const reason = this.writeDenial(p);
      if (reason) {
        const who = (typeof p.hive_seat_id === 'string' && p.hive_seat_id) || agentId;
        if (who) this.emitControl(who, p.tool_name, reason);
        this.emit(agentId, event, p);
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
      }
    }

    // After the approval gate above: a call it denies gets no PostToolUse, so a slot taken earlier
    // would stay held. Slow approval at Claude's own prompt comes after this hook, and a rejection
    // there is caught when the turn ends.
    if (event === 'PreToolUse' && agentId && this.heavyLock) {
      const reason = gateHeavyCall(this.heavyLock, agentId, p);
      if (reason) {
        this.emitControl(agentId, p.tool_name, reason);
        this.emit(agentId, event, p);
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
      }
    }

    // 7C.2 — mid-run steering: inject queued operator guidance as context on the
    // next eligible hook (no fragile typing into the TUI). Delivered once.
    // Merged with the roster line below so the two injections never displace each
    // other (only ONE additionalContext can be returned per hook).
    let steer: string | null = null;
    if ((event === 'UserPromptSubmit' || event === 'PostToolUse') && agentId && this.control) {
      steer = this.control.takeSteer(agentId) ?? null;
    }

    // Keep god's roster CURRENT. fleet.json is always fresh on disk, but god's
    // context is not: after a restart it resumes a transcript describing the old
    // floor and messages agents that are long gone. Push the live roster in as
    // additionalContext at the start of each session and on every prompt, so god
    // knows the floor all the time instead of only when it remembers to Read.
    // God-only and one line — every other agent is unaffected.
    const wantsRoster = (event === 'SessionStart' || event === 'UserPromptSubmit')
      && !!agentId && this.hive.isGod(agentId);
    // Hand the roster the LIVE context-window occupancy (contextById) so each
    // agent line can carry a `ctx NN%` — god then sees whose context is nearly
    // full when it routes work, instead of guessing from cumulative token spend.
    const roster = wantsRoster
      ? this.hive.rosterContext((id) => this.contextFor(id))
      : null;

    // Standing goal (hire Briefing) — durable roster field, re-read every cycle so
    // an Edit Agent save is picked up on the next UserPromptSubmit without
    // restarting the worker. Deliver it once at SessionStart, then only when its
    // value changes; repeating an unchanged briefing on every prompt can make it
    // one of the largest elements in a long transcript. Kept out of
    // --append-system-prompt (volatile-free cache invariant); lives on the live
    // hook channel instead.
    const wantsGoal = (event === 'SessionStart' || event === 'UserPromptSubmit') && !!agentId;
    const goalRaw = wantsGoal ? (this.getStandingGoal?.(agentId) ?? null) : null;
    let goal: string | null = null;
    if (wantsGoal) {
      const sessionId = p.session_id ?? null;
      const delivered = this.deliveredGoalByAgent.get(agentId);
      const newSession = !delivered || delivered.sessionId !== sessionId;
      const changed = !!delivered && delivered.sessionId === sessionId && delivered.goal !== goalRaw;
      if (event === 'SessionStart' || newSession || changed) {
        this.deliveredGoalByAgent.set(agentId, { sessionId, goal: goalRaw });
        if (goalRaw) {
          goal = `<goal>\n${goalRaw}\n</goal>`;
        } else if (changed && delivered?.goal) {
          // Silence would leave the old briefing alive in the model's context.
          // Explicitly revoke it when the operator clears the durable field.
          goal = '<goal>\n[Cleared by the operator. Stop following the previous standing goal.]\n</goal>';
        }
      }
    }

    // New hive mail during a turn: one line, count and sender ids only (mailLine.ts), on the next tool call, so a
    // reply reaches an agent mid-turn instead of when its turn ends. God has its own heartbeat path; an agent whose
    // delivery the operator paused is not told until it resumes. The line comes from the summary the app keeps as it
    // delivers, so this reads no folder and opens no file. Optional: nothing here may break the hook's reply.
    let mail: string | null = null;
    if (event === 'PostToolUse' && agentId) {
      try {
        if (!this.hive.isGod(agentId) && !this.control?.isAutoDeliveryPaused?.(agentId)) mail = this.hive.takeMailLine?.(agentId) ?? null;
      } catch { mail = null; }
    }

    if (steer || roster || goal || mail) {
      this.emit(agentId, event, p);
      return {
        hookSpecificOutput: {
          hookEventName: event,
          additionalContext: [roster, goal, steer, mail].filter(Boolean).join('\n\n')
        }
      };
    }

    // A Notification hook that means "the agent is blocked waiting for the user"
    // (idle prompt) deserves a desktop toast too — distinct from a permission
    // request, which surfaces natively in the agent's own Claude Code session
    // (approvable remotely via /remote-control).
    if (
      event === 'Notification' &&
      (p.notification_type === 'idle' ||
        (p.message ?? '').toLowerCase().includes('waiting for your input'))
    ) {
      this.notify(agentId ?? 'Agent', p.message ?? 'needs your attention');
    }

    // Forward everything else to the renderer so avatars reflect real activity.
    this.emit(agentId, event, p);
    return {};
  }

  /** Fire a native desktop notification — gated on the user's `notifications`
   *  setting. Only the OS toast is gated; the hive:hookEvent emit is always sent
   *  so avatars/UI stay live regardless. Best-effort: never throw into the hook. */
  private notify(title: string, body: string): void {
    if (!this.getConfig().notifications) return;
    try {
      if (!Notification.isSupported()) return;
      new Notification({ title, body }).show();
    } catch { /* notifications unsupported on this platform — ignore */ }
  }

  /** Tell the renderer a tool call was gated/denied (#7C.1) so it can surface it
   *  (toast / control strip) — distinct from the avatar hook stream. */
  private emitControl(agentId: string, tool: string | undefined, reason: string | undefined): void {
    this.getWebContents()?.send('control:approvalRequest', { agentId, tool, reason });
  }

  private emit(agentId: string | undefined, event: string, p: HookPayload, blocked = false): void {
    const payload = {
      agentId,
      event,
      tool: p.tool_name,
      notificationType: p.notification_type,
      source: p.source,
      message: p.message,
      blocked
    };
    if (!validateHookEvent(payload)) {
      console.warn('[hive] rejected invalid hook event:', event);
      return;
    }
    this.getWebContents()?.send('hive:hookEvent', payload);
  }
}
