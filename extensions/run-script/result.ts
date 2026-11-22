import { Type } from "typebox";
import type { TruncationResult } from "@earendil-works/pi-coding-agent";
import { executionSchema, type ExecutionState } from "./execution.js";

export type ShellKind = "powershell" | "bash" | "python";
export interface Diagnostic {
  line?: number;
  col?: number;
  message: string;
  severity?: "error" | "warning";
}
export interface RunScriptDetails {
  shell: ShellKind;
  scriptPath: string;
  checkPassed: boolean;
  checkOutput?: string;
  hint?: string;
  diagnostics?: Diagnostic[];
  warnings?: Diagnostic[];
  phase?: "blocked" | "syntax" | "execution";
  timedOut?: boolean;
  exitCode?: number | null;
  durationMs?: number;
  truncation?: TruncationResult;
  fullOutputPath?: string;
  logWarning?: string;
  execution?: ExecutionState;
  /** Bounded source captured for UI only; never reread a historical path. */
  scriptSource?: string;
  scriptSourceTruncated?: boolean;
  /** Presentation fields; structuredContent.output remains the complete text result. */
  displayOutput?: string;
  notices?: string[];
}

const diagnostic = Type.Object({
  line: Type.Optional(Type.Integer()),
  col: Type.Optional(Type.Integer()),
  message: Type.String(),
  severity: Type.Optional(Type.Union([Type.Literal("error"), Type.Literal("warning")])),
});
export const scriptOutputSchema = Type.Object({
  shell: Type.Union([Type.Literal("powershell"), Type.Literal("bash"), Type.Literal("python")]),
  phase: Type.Union([Type.Literal("blocked"), Type.Literal("syntax"), Type.Literal("execution")]),
  scriptPath: Type.String(),
  checkPassed: Type.Boolean(),
  ok: Type.Boolean({ description: "True only for a checked execution that exited successfully; nested error results may resolve without throwing." }),
  output: Type.String({ description: "Human-readable status, diagnostics and retained output, matching the text tool result." }),
  retained_output: Type.String({ description: "Retained combined stdout/stderr without the adapter status or advice; empty before execution." }),
  timedOut: Type.Boolean(),
  truncated: Type.Boolean(),
  exitCode: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  durationMs: Type.Optional(Type.Number()),
  fullOutputPath: Type.Optional(Type.String()),
  hint: Type.Optional(Type.String()),
  diagnostics: Type.Optional(Type.Array(diagnostic)),
  warnings: Type.Optional(Type.Array(diagnostic)),
  logWarning: Type.Optional(Type.String()),
  execution: Type.Optional(executionSchema),
});

const diagnosticOutput = (value: Diagnostic) => ({
  message: value.message,
  ...(value.line !== undefined ? { line: value.line } : {}),
  ...(value.col !== undefined ? { col: value.col } : {}),
  ...(value.severity ? { severity: value.severity } : {}),
});

/** Keep UI details separate from the stable, machine-readable tool contract. */
export function scriptResult(output: string, details: RunScriptDetails, isError = false) {
  return {
    content: [{ type: "text" as const, text: output }],
    details,
    isError,
    structuredContent: {
      shell: details.shell,
      phase: details.phase ?? (details.checkPassed ? "execution" : "syntax"),
      scriptPath: details.scriptPath,
      checkPassed: details.checkPassed,
      ok: !isError && details.checkPassed && details.exitCode === 0 && !details.timedOut &&
        (!details.execution?.status || details.execution.status === "exited"),
      output,
      retained_output: details.checkPassed ? details.displayOutput ?? "" : "",
      timedOut: details.timedOut ?? false,
      truncated: details.truncation?.truncated ?? false,
      ...(details.exitCode !== undefined ? { exitCode: details.exitCode } : {}),
      ...(details.durationMs !== undefined ? { durationMs: details.durationMs } : {}),
      ...(details.fullOutputPath ? { fullOutputPath: details.fullOutputPath } : {}),
      ...(details.hint ? { hint: details.hint } : {}),
      ...(details.diagnostics ? { diagnostics: details.diagnostics.map(diagnosticOutput) } : {}),
      ...(details.warnings ? { warnings: details.warnings.map(diagnosticOutput) } : {}),
      ...(details.logWarning ? { logWarning: details.logWarning } : {}),
      ...(details.execution ? { execution: details.execution } : {}),
    },
  };
}
