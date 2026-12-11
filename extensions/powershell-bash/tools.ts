import { Type } from "typebox";
import { createBashToolDefinition, createPowerShellToolDefinition, truncateTail, type ExtensionAPI, type AgentToolResult } from "@earendil-works/pi-coding-agent";
import { createPowerShellOperations } from "./operations.js";
import { executionSchema, compactExecutionText, type ExecutionState } from "../run-script/execution.js";
import type { ExecOutcome } from "../run-script/process.js";
import { executionObserver } from "../shared/harness-diagnostics.js";

export function shellFailureOutput(outcome: Pick<ExecOutcome, "output" | "tailDropped" | "exitCode" | "logPath" | "logWarning">, fallback: string, elapsedMs: number) {
  const retained = truncateTail(outcome.output);
  const truncated = outcome.tailDropped || retained.truncated;
  return { output: retained.content || fallback, truncated, exit_code: outcome.exitCode,
    ...(truncated && outcome.logPath ? { full_output_path: outcome.logPath } : {}),
    ...(truncated && !outcome.logPath && outcome.logWarning ? { full_output_error: outcome.logWarning } : {}),
    wall_time_seconds: elapsedMs / 1000 };
}

export function observedShell(cwd: string, name: "bash" | "powershell", pi: ExtensionAPI) {
  const factory = name === "bash" ? createBashToolDefinition : createPowerShellToolDefinition;
  const base = factory(cwd);
  return {
    ...base,
    outputSchema: Type.Intersect([base.outputSchema!, Type.Object({ execution: Type.Optional(executionSchema) })]),
    async execute(id: string, input: Parameters<typeof base.execute>[1], signal: AbortSignal | undefined,
      onUpdate: Parameters<typeof base.execute>[3], ctx: Parameters<typeof base.execute>[4]) {
      let state: ExecutionState | undefined;
      let outcome: ExecOutcome | undefined;
      const record = executionObserver(pi, ctx, name, id);
      const withState = <T extends { content: AgentToolResult<unknown>["content"]; details?: unknown; structuredContent?: unknown }>(result: T, final = false) => {
        if (!state) return result;
        // Native nonzero results already carry an exit-code suffix. Replace only
        // that adapter-added suffix; retain all actual command output.
        const nativeStatus = final && state.status === "exited" && typeof state.exitCode === "number" && state.exitCode !== 0
          ? `Command exited with code ${state.exitCode}` : undefined;
        const suffix = `\n\n${nativeStatus}`;
        const content = result.content.map(part => part.type === "text" && nativeStatus
          ? { ...part, text: part.text === nativeStatus ? "" : part.text.endsWith(suffix) ? part.text.slice(0, -suffix.length) : part.text }
          : part).filter(part => part.type !== "text" || part.text !== "");
        return {
          ...result,
          content: [...content, { type: "text" as const, text: compactExecutionText(state) }],
          details: { ...(result.details as object | undefined), execution: state },
          ...(result.structuredContent ? { structuredContent: { ...result.structuredContent as object, execution: state } } : {}),
        };
      };
      const operations = createPowerShellOperations(value => {
        state = value; record(value);
        if (!signal?.aborted) onUpdate?.(withState({ content: [], details: {} }));
      }, value => { outcome = value; });
      const native = factory(ctx?.cwd ?? cwd, { operations });
      try {
        const result = await native.execute(id, input, signal, value => onUpdate?.(withState(value)), ctx);
        return withState(result, true);
      } catch (error) {
        // Keep Pi cancellation semantics; the terminal state is already in the session audit.
        if (signal?.aborted || !state || !outcome) throw error;
        const text = error instanceof Error ? error.message : String(error);
        const structuredContent = shellFailureOutput(outcome, text, state.elapsedMs);
        // Pi includes its retained output in timeout and missing-exit-code errors.
        // Other execution errors may contain only the exception message.
        const visible = structuredContent.output !== text && !outcome.timedOut && outcome.execution.status === "failed"
          ? structuredContent.output + "\n\n" + text : text;
        return withState({ content: [{ type: "text" as const, text: visible }],
          details: structuredContent.full_output_error ? { fullOutputError: structuredContent.full_output_error } : {},
          isError: true, structuredContent });
      }
    },
  };
}
