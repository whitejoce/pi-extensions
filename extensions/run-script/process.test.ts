import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupStaleLogs, runProcess, shutdownProcesses } from "./process.js";
import { ProcessExecutionError, type ExecutionState } from "./execution.js";

const dir = mkdtempSync(join(tmpdir(), "pi-process-test-"));
const run = (source: string, options: Partial<Parameters<typeof runProcess>[3]> = {}) =>
  runProcess(process.execPath, ["-e", source], dir, { timeoutMs: 10000, ...options });
try {
  // Supply Windows command-line edge cases through actual argv (not a shell).
  const quoted = await runProcess(process.execPath, ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "a b", "x\"y", "c:\\tail\\", "中文"], dir, { timeoutMs: 10000 });
  assert.equal(quoted.exitCode, 0, quoted.output);
  assert.deepEqual(JSON.parse(quoted.output.trim()), ["a b", "x\"y", "c:\\tail\\", "中文"]);

  const full = await run("console.log('complete-log');", { log: true });
  assert.equal(full.exitCode, 0, full.output);
  assert.ok(full.logPath);
  assert.match(readFileSync(full.logPath, "utf8"), /complete-log/);
  const rawProgress = "ordinary\r\n\x1b[32mcolored中文\r\x1b[0m\nDownload: [#a12b 1MiB/2MiB(50%) CN:1 DL:1MiB ETA:1s]\r" +
    "Download: [#a12b 2MiB/2MiB(100%) CN:1 DL:1MiB ETA:0s]\r\ndone\r\n";
  const updates: string[] = [];
  const presented = await run(`process.stdout.write(${JSON.stringify(rawProgress)})`, {
    compactOutput: true, log: true, onUpdate: text => updates.push(text),
  });
  assert.equal(presented.output, rawProgress, "raw retained output remains byte-for-byte equivalent UTF-8 text");
  assert.equal(readFileSync(presented.logPath!, "utf8"), rawProgress, "disk log keeps intermediate progress and CR");
  assert.equal(presented.displayOutput, "ordinary\n\x1b[32mcolored中文\x1b[0m\nDownload: [#a12b 2MiB/2MiB(100%) CN:1 DL:1MiB ETA:0s]\ndone\n");
  assert.equal(updates.at(-1), presented.displayOutput);
  assert.equal(presented.displayTailDropped, false);
  const unchanged = await run(`process.stdout.write(${JSON.stringify(rawProgress)})`);
  assert.equal(unchanged.output, rawProgress);
  assert.equal(unchanged.displayOutput, undefined, "shared shell/checker paths do not opt into presentation changes");
  const cap = await run("console.log('x'.repeat(3000));console.log('TAIL');", { log: true, maxLogBytes: 1024 });
  assert.equal(cap.exitCode, 0, cap.output);
  assert.equal(cap.logPath, undefined);
  assert.match(cap.logWarning!, /exceeded/);
  assert.match(cap.output, /TAIL/);
  const disk = await run("console.log('still-completed');", { log: true, logDirectory: join(dir, "missing") });
  assert.equal(disk.exitCode, 0, disk.output);
  assert.equal(disk.logPath, undefined);
  assert.match(disk.logWarning!, /unavailable/);
  assert.match(disk.output, /still-completed/);

  // Lazy logging: small clean runs skip disk allocation; overflow spills full output cleanly.
  const lazyDir = mkdtempSync(join(dir, "lazy-"));
  const lazySmall = await run("console.log('small-ok');", { log: "lazy", lazyLogThresholdBytes: 1024, logDirectory: lazyDir });
  assert.equal(lazySmall.exitCode, 0);
  assert.equal(lazySmall.logPath, undefined, "small lazy run creates no temp log file");
  const lazyBig = await run("console.log('A'.repeat(1500));console.log('END');", { log: "lazy", lazyLogThresholdBytes: 1024, logDirectory: lazyDir });
  assert.equal(lazyBig.exitCode, 0);
  assert.ok(lazyBig.logPath, "overflowing lazy run spills to disk");
  const spilled = readFileSync(lazyBig.logPath!, "utf8");
  assert.ok(spilled.includes("A".repeat(1500)) && spilled.includes("END"), "lazy spill retains initial bytes before threshold");

  // Stale log cleanup removes old pi-run-script-*.log files while keeping recent and unrelated files.
  const staleLog = join(lazyDir, "pi-run-script-old.log");
  const freshLog = join(lazyDir, "pi-run-script-fresh.log");
  const unrelated = join(lazyDir, "other.log");
  writeFileSync(staleLog, "old");
  writeFileSync(freshLog, "fresh");
  writeFileSync(unrelated, "keep");
  const ancient = new Date(Date.now() - 48 * 60 * 60 * 1000);
  utimesSync(staleLog, ancient, ancient);
  utimesSync(unrelated, ancient, ancient);
  await cleanupStaleLogs(lazyDir, 24 * 60 * 60 * 1000);
  assert.equal(existsSync(staleLog), false, "stale log removed");
  assert.equal(existsSync(freshLog), true, "fresh log retained");
  assert.equal(existsSync(unrelated), true, "unrelated file retained");

  if (process.platform === "win32") {
    const marker = join(dir, "orphan.txt");
    const descendant = `setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'escaped'),3500)`;
    // The root exits immediately, before cancellation. Its child retains output
    // handles and stays owned by the runner's Job rather than the dead root PID.
    const parent = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{detached:true,stdio:['ignore','inherit','inherit']}).unref();console.log('root-exited:'+process.pid);process.exit(0)`;
    // Job runner startup can exceed 2.5 s on Windows. Cancel only after the
    // payload reports readiness and its root PID has actually exited.
    const controller = new AbortController();
    let ready: (pid: number) => void = () => {};
    const started = new Promise<number>(resolve => { ready = resolve; });
    const settled = run(parent, { timeoutMs: 10000, signal: controller.signal,
      onUpdate: text => { const match = /root-exited:(\d+)/.exec(text); if (match) ready(Number(match[1])); },
    }).then(result => ({ result, error: undefined }), error => ({ result: undefined, error }));
    const pid = await Promise.race([started, settled.then(outcome => {
      throw outcome.error ?? new Error(`Parent finished before readiness: ${outcome.result?.output}`);
    })]);
    const deadline = Date.now() + 2000;
    let rootExited = false;
    while (Date.now() < deadline) {
      try { process.kill(pid, 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        rootExited = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    controller.abort();
    const outcome = await settled;
    assert.equal(rootExited, true, "root process exited before cancellation");
    assert.ok(outcome.error instanceof ProcessExecutionError);
    assert.equal(outcome.error.outcome.execution.status, "cancelled");
    assert.match(outcome.error.outcome.output, /root-exited/);
    await new Promise(resolve => setTimeout(resolve, 4000));
    assert.equal(existsSync(marker), false, "child cannot outlive cancellation after its root exited");
  }
  const cancelled = new AbortController();
  const states: ExecutionState[] = [];
  const pending = run("console.log('abort-ready');setTimeout(()=>{},10000)", {
    log: true, onState: value => states.push(value),
    signal: cancelled.signal, onUpdate: text => { if (text.includes("abort-ready")) cancelled.abort(); },
  });
  await assert.rejects(pending, error => {
    assert.ok(error instanceof ProcessExecutionError);
    const outcome = error.outcome as Awaited<ReturnType<typeof runProcess>>;
    assert.match(error.message, /aborted/);
    assert.equal(outcome.execution.status, "cancelled");
    assert.equal(outcome.execution.cleanup.result, "owner_exited");
    assert.ok(outcome.execution.ownerPid);
    assert.match(readFileSync(outcome.logPath!, "utf8"), /abort-ready/);
    return true;
  });
  assert.equal(states[0].phase, "starting");
  assert.ok(states.some(s => s.phase === "stopping"));
  assert.equal(states.at(-1)!.phase, "finished");
  assert.equal(new Set(states.map(s => s.id)).size, 1);
  assert.ok(states.at(-1)!.finishedAt);
  const observerFailure = await run("console.log('observer-independent')", { onState() { throw new Error("observer failure"); } });
  assert.equal(observerFailure.exitCode, 0);
  assert.match(observerFailure.execution.warning!, /observer failed/);
  let ready: () => void = () => {};
  const started = new Promise<void>(resolve => { ready = resolve; });
  const owned = run("console.log('shutdown-ready');setTimeout(()=>{},10000)", {
    onUpdate: text => { if (text.includes("shutdown-ready")) ready(); },
  });
  await started;
  await Promise.all([shutdownProcesses(), shutdownProcesses()]);
  const shutdownResult = await owned;
  assert.notEqual(shutdownResult.exitCode, 0, "shutdown joined and terminated owned work");
  console.log("managed process and bounded log tests passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
