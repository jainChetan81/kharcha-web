// Runs every quality check at the same time. Each check is still its own npm script.
// Exit code 1 if one check or more fails. The output of each check prints when that check ends.
import { spawn } from "node:child_process";

const CHECKS = [
  "lint",
  "typecheck",
  "typecheck:tooling",
  "unused",
  "check:db",
  "check:format",
  "check:ai",
  "check:wealth",
  "check:parsers",
];

const run = (name: string) =>
  new Promise<boolean>((resolve) => {
    const started = performance.now();
    const chunks: Buffer[] = [];
    const child = spawn("npm", ["run", "--silent", name], { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
    const done = (ok: boolean, note = "") => {
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      const output = Buffer.concat(chunks).toString("utf8").trimEnd();
      console.log(`${ok ? "PASS" : "FAIL"} ${name} (${seconds}s)${note}${output ? `\n${output}` : ""}\n`);
      resolve(ok);
    };
    // A failed spawn emits "error" and then "close". Report one time, from "close".
    let spawnError = "";
    child.on("error", (error) => {
      spawnError = ` ${error.message}`;
    });
    child.on("close", (code) => done(code === 0, spawnError));
  });

const results = await Promise.all(CHECKS.map(run));
const failed = CHECKS.filter((_, index) => !results[index]);
if (failed.length > 0) {
  console.error(`Quality failed: ${failed.join(", ")}`);
  // exitCode, not exit(): the process ends after all output is written.
  process.exitCode = 1;
} else {
  console.log(`Quality passed: ${CHECKS.length} checks.`);
}
