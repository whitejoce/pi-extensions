import type { BashOperations } from "@earendil-works/pi-coding-agent";
import { runProcess, type ExecOutcome } from "../run-script/process.js";
import { ProcessExecutionError, type ExecutionState } from "../run-script/execution.js";
import { assertNoLegacyInvocation, resolvePowerShell7 } from "../run-script/powershell.js";

const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;
/** Single-line setup keeps user script error line offsets at +1 instead of +7. */
const POWERSHELL_ENCODING_PREFIX = [
  "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
  "$OutputEncoding = [Console]::OutputEncoding",
  "if ($null -eq $env:PYTHONUTF8) { $env:PYTHONUTF8 = '1' }",
  "if ($null -eq $env:PYTHONIOENCODING) { $env:PYTHONIOENCODING = 'utf-8' }",
  "$ErrorActionPreference = 'Stop'",
  "if ($null -ne $PSStyle) { $PSStyle.OutputRendering = 'PlainText' }",
].join("; ");

/** Non-interactive defaults prevent pagers and credential GUI prompts from hanging tool calls. */
export const NON_INTERACTIVE_ENV_DEFAULTS: Readonly<Record<string, string>> = {
  GCM_INTERACTIVE: "never",
  GIT_TERMINAL_PROMPT: "0",
  GIT_PAGER: "",
  PAGER: "",
  GH_PAGER: "",
  GH_PROMPT_DISABLED: "1",
  AWS_PAGER: "",
  BAT_PAGER: "",
  PIP_NO_INPUT: "1",
  PIP_DISABLE_PIP_VERSION_CHECK: "1",
  PYTHONUNBUFFERED: "1",
  NO_COLOR: "1",
  npm_config_yes: "true",
  npm_config_update_notifier: "false",
  npm_config_fund: "false",
  npm_config_audit: "false",
  npm_config_progress: "false",
  PNPM_DISABLE_SELF_UPDATE_CHECK: "true",
  PNPM_UPDATE_NOTIFIER: "false",
  CARGO_TERM_PROGRESS_WHEN: "never",
  DEBIAN_FRONTEND: "noninteractive",
  TF_INPUT: "0",
  CLOUDSDK_CORE_DISABLE_PROMPTS: "1",
};

/** Merge non-interactive defaults without overriding caller-provided keys (case-insensitive on Windows). */
export function withNonInteractiveEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...baseEnv };
  const isWin = process.platform === "win32";
  const existing = new Set<string>();
  for (const key of Object.keys(merged)) existing.add(isWin ? key.toLowerCase() : key);
  for (const [key, value] of Object.entries(NON_INTERACTIVE_ENV_DEFAULTS)) {
    const lookup = isWin ? key.toLowerCase() : key;
    if (!existing.has(lookup)) {
      merged[key] = value;
      existing.add(lookup);
    }
  }
  return merged;
}

export interface PowerShellOperationsConfig {
  /** Apply non-interactive subprocess defaults (default true for agent tools; false for user `!`/`!!`). */
  nonInteractive?: boolean;
}

export function createPowerShellOperations(
  observe?: (state: ExecutionState) => void,
  complete?: (outcome: ExecOutcome) => void,
  config?: PowerShellOperationsConfig,
): BashOperations {
  const nonInteractive = config?.nonInteractive ?? true;
  return {
    async exec(command, cwd, options) {
      if (options.signal?.aborted) {
        return Promise.reject(new Error("aborted"));
      }

      const timeoutSeconds = options.timeout ?? DEFAULT_TIMEOUT_SECONDS;
      if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
        return Promise.reject(new Error("Invalid timeout: must be a finite positive number of seconds"));
      }
      if (timeoutSeconds > MAX_TIMEOUT_SECONDS) {
        return Promise.reject(new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`));
      }

      const baseEnv = options.env ?? process.env;
      const env = nonInteractive ? withNonInteractiveEnv(baseEnv) : baseEnv;
      const executable = await resolvePowerShell7(env, options.signal);
      const usesWsl = await assertNoLegacyInvocation(command, executable, env, options.signal);
      const script = `${POWERSHELL_ENCODING_PREFIX}\n${command}`;

      let result: ExecOutcome;
      try { result = await runProcess(executable,
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
        cwd, { env, signal: options.signal, timeoutMs: timeoutSeconds * 1000, onData: options.onData, windowsJob: !usesWsl,
          onState: observe, log: "lazy" }); }
      catch (error) {
        if (error instanceof ProcessExecutionError) complete?.(error.outcome as ExecOutcome);
        throw error;
      }
      complete?.(result);
      if (result.timedOut) throw new Error(`timeout:${timeoutSeconds}`);
      return { exitCode: result.exitCode };
    },
  };
}

