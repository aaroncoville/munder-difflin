/**
 * Runs the decisions service (src/core/decisions.ts) on a timer in the main process.
 *
 * It is off unless the `decisionsEnabled` setting is on and both `decisionsSlackChannel` and
 * `decisionsSlackUserId` are set. Its Slack bot token is its own, separate from the Slack trigger's, and is
 * never kept in the app's settings: it is read from the macOS login keychain (a generic password, service
 * KEYCHAIN_SERVICE, account KEYCHAIN_ACCOUNT) when the service starts. With no token there, the service does
 * nothing and says so once.
 *
 * Deliberately free of any `electron` import so it can be tested as a plain Node module.
 */
import { DecisionsService, type DecisionsSlack, type OpenAsk } from '../core/decisions';
import { readKeychainToken } from '../core/decisionsToken';
import { decisionsStatePath } from '../core/decisionsState';
import { dirname } from 'node:path';

export { KEYCHAIN_ACCOUNT, KEYCHAIN_SERVICE, readKeychainToken, type RunFile } from '../core/decisionsToken';
export const DECISIONS_INTERVAL_MS = 30_000;
/** How long one ledger write waits for the lock. The service runs on the app's main thread, where a wait blocks
 *  every window, so it waits as briefly as the app's own task writes and tries again on the next pass. */
export const DECISIONS_LEDGER_WAIT_MS = 250;
/** How long stop() waits for a running pass before it gives up. A pass makes at most a few bounded Slack calls. */
export const DECISIONS_STOP_BOUND_MS = 15_000;

export interface DecisionsSettings {
  decisionsEnabled?: boolean;
  decisionsSlackChannel?: string;
  decisionsSlackUserId?: string;
}

/** `stopped`: a stop() came while start() was still on its way, and the start was dropped. */
export type DecisionsHostState = 'off' | 'incomplete' | 'no-hive' | 'no-token' | 'running' | 'busy' | 'stopped';

export interface DecisionsHostDeps {
  settings: () => DecisionsSettings;
  /** `<hive>/tasks.json`, or null with no hive. */
  ledgerPath: () => string | null;
  /** The app's data folder, where each hive's record (decisionsState.ts) lives. */
  dataDir: () => string;
  readToken?: () => Promise<string | null>;
  makeSlack: (token: string) => DecisionsSlack;
  onAnswered?: (ask: OpenAsk, answer: string) => void;
  log?: (event: Record<string, unknown>) => void;
  intervalMs?: number;
  /** The default bound for stop(). Default DECISIONS_STOP_BOUND_MS. */
  stopBoundMs?: number;
}

export class DecisionsHost {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** The pass in progress, if any. */
  private current: Promise<void> | null = null;
  private service: DecisionsService | null = null;
  /** The service a stop() is draining: it runs no pass, but still tells the listener which threads are its own. */
  private draining: DecisionsService | null = null;
  /** Bumped by every stop(). A start() that sees it change while it awaits drops what it was starting. */
  private generation = 0;

  /** True while a pass is running. */
  get running(): boolean { return this.current !== null; }

  constructor(private readonly deps: DecisionsHostDeps) {}

  /**
   * (Re)starts from the current settings and keychain, and says what it is doing. When a pass from before is still
   * running past stop()'s bound, it says `busy` and waits for that pass to end before it goes on. A stop() made at
   * any point before the service is set up cancels the start.
   */
  async start(): Promise<DecisionsHostState> {
    const stopped = this.stop();
    const generation = this.generation;
    const cancelled = (): boolean => generation !== this.generation;
    if (!(await stopped)) {
      this.say('busy');
      while (this.current) await this.current;
    }
    const s = this.deps.settings();
    if (s.decisionsEnabled !== true) return 'off';
    const channel = s.decisionsSlackChannel?.trim();
    const userId = s.decisionsSlackUserId?.trim();
    if (!channel || !userId) return this.say('incomplete');
    const ledgerPath = this.deps.ledgerPath();
    if (!ledgerPath) return this.say('no-hive');
    const token = await (this.deps.readToken ?? (() => readKeychainToken()))();
    if (cancelled()) return 'stopped';
    if (!token) return this.say('no-token');
    this.service = new DecisionsService({
      ledgerPath, channel, userId, statePath: decisionsStatePath(this.deps.dataDir(), dirname(ledgerPath)), slack: this.deps.makeSlack(token), onAnswered: this.deps.onAnswered, log: this.deps.log,
      ledger: { waitMs: DECISIONS_LEDGER_WAIT_MS },
    });
    this.timer = setInterval(() => { void this.tick(); }, this.deps.intervalMs ?? DECISIONS_INTERVAL_MS);
    this.timer.unref?.();
    void this.tick();
    return this.say('running');
  }

  /** True for a thread the running service, or the one being stopped, has verified as its own; false while it is off. */
  skipsThread(channel: string, threadTs: string): boolean {
    return (this.service ?? this.draining)?.skipsThread(channel, threadTs) ?? false;
  }

  /**
   * Stops the service: no pass starts after this is called, a start() still on its way is cancelled, and the
   * returned promise resolves once none is running. True when the service is stopped; false when a pass was still
   * running after `boundMs`, in which case no further pass starts but the running one may still write. Anything that
   * must not run beside a pass (moving the hive, quitting) awaits this first.
   */
  async stop(boundMs = this.deps.stopBoundMs ?? DECISIONS_STOP_BOUND_MS): Promise<boolean> {
    this.generation++;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    // Until the pass has drained (or the bound runs out), replies in the service's threads are still its own.
    const draining = this.service ?? this.draining;
    this.draining = draining;
    this.service = null;
    const current = this.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (!current) return true;
      const bound = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), boundMs); });
      return await Promise.race([current.then(() => true, () => true), bound]);
    } finally {
      clearTimeout(timer);
      if (this.draining === draining) this.draining = null;
    }
  }

  /** One pass, unless one is already running or the service is stopped. */
  async tick(): Promise<void> {
    const service = this.service;
    if (!service || this.current) return;
    const run = (async () => { try { await service.pass(); } catch { /* a pass never throws; a stop must not hang on one */ } })();
    this.current = run;
    try { await run; } finally { if (this.current === run) this.current = null; }
  }

  private say(state: DecisionsHostState): DecisionsHostState {
    try { this.deps.log?.({ kind: 'decisions', event: 'host', state }); } catch { /* logging never stops the host */ }
    return state;
  }
}
