# AGENTS.md

## Scope

Rules for `~/.pi/agent`. A nearer applicable `AGENTS.md` overrides this file within its directory.

## Environment and Tools

- Do not treat session logs as current runtime state; re-check live state when needed.
- Ask before installing any software or dependency. Do not modify system environment variables, installed software, or other system-level/global settings without explicit approval.
- On Windows, use PowerShell 7 as the shell.
- prefer the following tools for their intended tasks:
  - `fd` for finding files and directories.
  - `rg` for text and file searches.
  - `jq` for JSON processing.
  - `7z` for archive operations.
  - `ffmpeg` for audio and video processing.
  - `gsudo` for UAC elevation when administrator privileges are required.
  - `git` for version control operations.
  - `jj` (jujutsu) is mid-migration; use it only on explicit request.
- When creating a git branch, prefix its name with `pi/` (e.g., `pi/feature-x`).
- For Scoop-managed tools, use `scoop list` to check whether they are installed.

## Directory Rules

- Before editing files under `~/.pi/agent/extensions`, read `~/.pi/agent/extensions/AGENTS.md`.

## Tool selection

1. Create or fully replace a file with the dedicated write-file tool.
2. Make localized changes with the edit/patch tool.
3. Use shell tools for execution, testing, building, searching, moving, and inspection.
4. Use `run-script`, when available in the current tool set, for multi-line scripts and any script containing quotes, regexes,
   non-ASCII text, or bash code that would otherwise be embedded in a PowerShell string
   (for example `wsl -- bash -c "..."`); it syntax-checks before executing and passes the
   script text verbatim with no quoting layers. Do not infer availability from session history.
   If it is unavailable, save the script with the dedicated write tool, explicitly syntax-check
   it using the selected interpreter, then execute it by file path. Do not inline a complex script
   or enable tools excluded by the current tool configuration. `/harness tools` diagnoses registration,
   active declarations and nested callability; nested callers can have additional restrictions.
   If the necessary file or shell tools are also unavailable, report the limitation.
5. Do not pass large file contents through shell arguments, heredocs, PowerShell
   here-strings, Base64, or one-line Python commands when a file-writing tool exists.
6. After writing, execute approved scripts by file path; use dedicated file tools for subsequent edits.
7. Separate system modifications, verification and temporary-file cleanup into independent calls.
   Emit heterogeneous inspection objects as JSON or separately formatted sections (`Format-List`
   or `Format-Table | Out-String`) instead of relying on mixed implicit tables.

## PowerShell and Encoding

- Use PowerShell 7. All commands must use PowerShell syntax; Bash heredocs are prohibited.
- The PowerShell adapter sets `$ErrorActionPreference = 'Stop'`; recoverable cmdlet errors require an explicit `-ErrorAction` choice or `try/catch`.
- For direct native-program calls, immediately save `$LASTEXITCODE`, accept only the codes documented
  for that operation, and `exit` with an unexpected code before continuing. A later successful statement
  can hide a native failure. For example, an `rg` search accepts 0 (matches) and 1 (no matches);
  unexpected codes must fail the call. Finish an intentionally accepted nonzero outcome with `exit 0`.
  `Start-Process -Wait -PassThru` exposes the child object's `ExitCode`; `$LASTEXITCODE` does not track it.
  The execution status `exited` means the owner exited; judge success using its exit code and the
  operation's verification results. No global native fail-fast or automatic script rewriting is enabled.
- The shell extension initializes PowerShell and Python standard streams as UTF-8 by default, so there is no need to repeatedly set environment variables for every Python command.
- Use UTF-8 for all text files. When reading or writing text in PowerShell, explicitly specify `-Encoding utf8` where needed.
- Never launch Windows PowerShell (`powershell.exe`); use pwsh 7+. Both shell tools validate Core 7+ even with `PI_POWERSHELL_EXE`. Scripts need no 5.1 compatibility. For elevation, use `Start-Process -FilePath pwsh -Verb RunAs -ArgumentList '-NoProfile -File "C:\path\script.ps1"'`: `-File` belongs in the child's arguments, not on `Start-Process`.
- Elevated child output is not automatically captured by the parent tool; when debugging, redirect output to a log and inspect the child exit code.
- Human approval waiting is different from execution time. Do not claim a UAC dialog was accepted,
  a child started or a privileged process stopped without evidence. Timeouts and cancellations may
  leave partial changes; verify current state before retrying. `/harness execution [id]` shows recorded
  owner-process observations, not live OS verification or control of elevated descendants.
- Model shell calls and run-script PowerShell snapshots with statically recognized RunAs/gsudo
  execution wait for permission-gate readiness before launch. Elevation always needs one-time
  readiness, including previously session-allowed commands. Issue elevation separately so a long
  script does not request UAC much later. Dynamic/internal elevation is not fully recognized;
  UAC startup and execution timeouts are not separated yet. Manual user !/!! policy is unchanged.
- Session approvals bind the session, working directory, tool, language and source digest;
  run-script also binds the physical script path, raw-byte version and WSL distribution.
  A different context requires confirmation, and session start/reload/shutdown clears grants.
- Shell tools run foreground work: ordinary Windows processes and descendants are owned by a kill-on-close Job, and timeout/cancellation ends that Job. Direct WSL calls use client-tree cleanup, which does not guarantee termination of every Linux descendant. For user-requested persistent background work, use a permanent script and an appropriate service/task rather than relying on a tool-launched child to survive.
- When running Python independently of the shell extension, or when troubleshooting encoding issues, use `python -X utf8`.
- `Out-File` and `Set-Content` cannot fix mojibake already produced upstream. Inspect the input file, subprocess stdout/stderr, the PowerShell pipeline, and the terminal rendering layer separately.
- Do not use `errors="ignore"`, blind transcoding, or automatic encoding detection to conceal encoding problems.

## Changes

- Investigate before editing. When behavior is unclear, read the nearest rules, documentation, source, or examples first.
- Only implement the requested change by default.
- Treat optional improvements, refactors, and generalizations as suggestions.
- An explicit user request to implement a specific change counts as approval.
- Before modifying functional code, state the modification plan, possible side effects, and meaningful alternatives.
- Ask for confirmation when the scope is ambiguous, the change is destructive, or materially different alternatives require a user decision.
- Functional code includes changes to runtime behavior, public interfaces, data writes, dependencies, migrations, production configuration, or business logic.
- Documentation, tests, explanatory configuration, non-destructive checks, and small formatting fixes may be changed directly unless they affect runtime behavior.
- Do not discard, revert, or replace unrelated uncommitted changes. Preserve them and edit around them.

## Terminology

Use these terms consistently when discussing Pi concepts. If an ambiguous Pi-related term affects implementation, ask for clarification.

- Pi: A minimal terminal coding harness extended through TypeScript extensions, skills, prompt templates, themes, and Pi packages.
- 扩展 (`Extensions`): TypeScript modules that change Pi behavior through the official extension API.
- 技能 (`Skills`): On-demand workflow packages with their own instructions and optional assets.
- 提示词模板 (`Prompt Templates`): Reusable Markdown prompts.
- 规则文件 (`Rule Files`): Startup context files such as `AGENTS.md` and `CLAUDE.md`.
- 会话 (`Sessions`): Saved conversation history with branching support.

## Priority

1. Current user instruction
2. Nearest applicable project or directory rule file
3. This file
4. Default Pi behavior
