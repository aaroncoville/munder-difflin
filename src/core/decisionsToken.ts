/**
 * The decisions service's Slack bot token, read from the macOS login keychain (a generic password, service
 * KEYCHAIN_SERVICE, account KEYCHAIN_ACCOUNT) with /usr/bin/security, by absolute path, with no shell and a fixed
 * PATH. It is never kept in the app's settings, the hive or a file. Shared by the app and the hive CLI.
 */
import { execFile } from 'node:child_process';

export const KEYCHAIN_SERVICE = 'hush-house-decisions-slack';
export const KEYCHAIN_ACCOUNT = 'bot-token';

/** Runs a program by absolute path with no shell and returns its stdout, or null on any failure. */
export type RunFile = (file: string, args: string[], timeoutMs: number) => Promise<string | null>;

const runFile: RunFile = (file, args, timeoutMs) => new Promise((resolve) => {
  execFile(file, args, { timeout: timeoutMs, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } }, (err, stdout) => resolve(err ? null : String(stdout)));
});

/** The bot token from the login keychain, or null when there is none or it cannot be read (and on any platform but macOS). */
export async function readKeychainToken(run: RunFile = runFile, platform: string = process.platform): Promise<string | null> {
  if (platform !== 'darwin') return null;
  const out = await run('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', KEYCHAIN_ACCOUNT, '-w'], 5_000);
  const token = out?.trim();
  return token ? token : null;
}
