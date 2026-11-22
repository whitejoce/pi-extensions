import assert from "node:assert/strict";
import { compactExecutionText, executionText, type ExecutionState } from "./execution.js";

const base: ExecutionState = { id: "operation", startedAt: "2026-10-21T01:00:00Z", elapsedMs: 1234,
  phase: "finished", ownerPid: 123, cleanup: { requested: false, scope: "windows-job", result: "not_requested" } };
const render = (state: Partial<ExecutionState>) => executionText({ ...base, ...state });
const success = render({ status: "exited", exitCode: 0, outputLogPath: "C:\\logs\\中文.log" });
assert.match(success, /exited \(success, exit code 0\)/);
assert.match(success, /elapsed 1\.2s; owner PID 123/);
assert.match(success, /中文\.log/);
assert.doesNotMatch(success, /retrying|partial changes|timeout|cancelled/);
for (const exitCode of [1, 7, -1]) {
  const failure = render({ status: "exited", exitCode });
  assert.ok(failure.includes(`exited (failure, exit code ${exitCode})`));
  assert.match(failure, /partial changes/);
  assert.doesNotMatch(failure, /timeout|cancelled|Cancellation/);
}
for (const exitCode of [null, undefined]) {
  const unknown = render({ status: "exited", exitCode });
  assert.match(unknown, /result unknown, exit code unavailable/);
  assert.match(unknown, /success is unknown/);
}
const timedOut = render({ status: "timed_out", exitCode: 0 });
assert.match(timedOut, /timed_out \(exit code 0\)/);
assert.match(timedOut, /A timeout does not prove nothing ran/);
assert.doesNotMatch(timedOut, /success|Cancellation|was cancelled/);
const cancelled = render({ status: "cancelled", exitCode: null });
assert.match(cancelled, /Cancellation does not prove nothing ran/);
assert.doesNotMatch(cancelled, /timeout|success/);
assert.match(render({ status: "failed" }), /Execution failed; this status does not establish whether work ran/);
assert.match(render({ status: "stopped" }), /owner stopped/);
const running = render({ phase: "owner_started", ownerPid: undefined, warning: "observer warning" });
assert.match(running, /owner_started; observed elapsed/);
assert.match(running, /owner PID unavailable/);
assert.match(running, /warning: observer warning/);
assert.doesNotMatch(running, /success|failure|retrying/);
const compact = (state: Partial<ExecutionState>) => compactExecutionText({ ...base, ...state });
assert.equal(compact({ status: "exited", exitCode: 0, outputLogPath: "unused.log" }), "exit 0 · 1.2s");
assert.match(compact({ status: "timed_out" }), /partial changes/);
assert.match(compact({ status: "exited", exitCode: null }), /success is unknown/);
assert.match(compact({ status: "exited", exitCode: 0, cleanup: { requested: true, result: "unverified", scope: "windows-client-tree" } }), /Descendant state is unverified/);
console.log("execution summaries distinguish exit codes, unknown results and interruption reasons");
