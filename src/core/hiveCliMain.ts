/**
 * The `hive` command's entry point: runs runHiveCli (or, for `hive decisions`, runDecisionsCli) with this
 * process's arguments and environment. Built into a self-contained bundle (see electron.vite.config.ts) that
 * agents run through the hive's bin/hive launcher.
 */
import { isDecisionsCommand, runDecisionsCli } from './decisionsCli';
import { runHiveCli } from './hiveCli';

const io = {
  stdout: (text: string) => { process.stdout.write(text); },
  stderr: (text: string) => { process.stderr.write(text); }
};
const argv = process.argv.slice(2);

if (isDecisionsCommand(argv)) {
  void runDecisionsCli(argv, process.env, io).then((code) => { process.exitCode = code; });
} else {
  process.exitCode = runHiveCli(argv, process.env, io);
}
