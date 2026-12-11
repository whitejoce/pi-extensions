import { cleanupStaleLogs, shutdownProcesses } from "./run-script/process.js";
import {
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { createPowerShellOperations } from "./powershell-bash/operations.js";
import { observedShell } from "./powershell-bash/tools.js";
import { executionObserver, executionGuidelines, registerHarnessDiagnostics } from "./shared/harness-diagnostics.js";
import { executionText, type ExecutionState } from "./run-script/execution.js";

export default function (pi: ExtensionAPI) {
  registerHarnessDiagnostics(pi);
  pi.on("session_shutdown", () => shutdownProcesses());

  let cleanedStaleLogs = false;
  pi.on("session_start", (_event, ctx) => {
    if (!cleanedStaleLogs) {
      cleanedStaleLogs = true;
      void cleanupStaleLogs();
    }
    const tools = [observedShell(ctx.cwd, "bash", pi), observedShell(ctx.cwd, "powershell", pi)];
    for (const tool of tools) pi.registerTool({
      ...tool,
      // Keep native powershell opt-in through --tools/defaultTools/setActiveTools.
      ...(tool.name === "powershell" ? { defaultActive: false } : {}),
      label: "PowerShell",
      description:
        "Execute PowerShell Core 7+ on Windows (also under the bash tool name). Explicit legacy PowerShell targets are blocked; dynamic invocation is not sandboxed. UTF-8 output streams with a 2000-line/50KB display limit and a log when truncated. Python inherits UTF-8 defaults when unset. Default timeout: 120s. Ordinary Windows descendants use a kill-on-close Job; direct WSL calls use client-tree cleanup. Full process observations remain in execution metadata.",
      promptSnippet:
        "Execute PowerShell commands on Windows (Get-ChildItem, Select-String, Remove-Item, git, npm, etc.)",
      promptGuidelines: [
        `Use ${tool.name} to run shell commands through validated PowerShell Core 7+; Windows PowerShell 5.1 is unsupported.`,
        "Use PowerShell syntax and cmdlets when shell behavior matters; common aliases such as ls, cat, rm, cp, mv, and mkdir are available.",
        "Prefer rg and rg --files for text and file search; use PowerShell cmdlets when appropriate.",
        "Specify -Encoding utf8 when writing text with Out-File or Set-Content.",
        "Python commands inherit UTF-8 defaults via PYTHONUTF8 and PYTHONIOENCODING when those variables are unset; override them only for an explicit compatibility requirement.",
        "Non-terminating cmdlet errors stop the command with a failing exit code; pass an explicit -ErrorAction such as SilentlyContinue when partial results are intended.",
        ...executionGuidelines,
      ],
    });
  });

  pi.on("user_bash", (_event, ctx) => {
    const record = executionObserver(pi, ctx, "user_bash");
    let final: ExecutionState | undefined;
    return { operations: createPowerShellOperations(state => { final = state; record(state); }, () => {
      if (final?.status && final.status !== "exited") ctx?.ui?.notify(executionText(final), "warning");
    }, { nonInteractive: false }) };
  });
}
