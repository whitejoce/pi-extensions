# AGENTS.md

## Scope & Priority

Rules for `~/.pi/agent`. Priority order: (1) current user instruction, (2) nearest applicable directory rule file, (3) this file, (4) default Pi behavior.
- Before editing files under `~/.pi/agent/extensions`, read `~/.pi/agent/extensions/AGENTS.md`.

## Environment
- Prefer the following tools for their intended tasks when available (check installed Scoop packages with `scoop list`):
  - `fd` (find files and directories).
  - `rg` (search file contents).
  - `jq` (process JSON).
  - `7z` (create and extract archives).
  - `ffmpeg` (process audio and video).
  - `gsudo` (UAC elevation).
  - `git` (VCS; `jj` is mid-migration—use only on explicit request).

## System Boundaries
- Never treat session logs or `/harness execution [id]` history as live OS state; re-check actual runtime state when needed.
- Ask before installing software/dependencies or modifying system environment variables, installed software, or global settings.
- Use PowerShell 7 (`pwsh`) on Windows; never launch `powershell.exe` (no 5.1 compatibility needed) and never use Bash heredocs.

- Prefix new git branches with `pi/` (e.g., `pi/feature-x`).

## Tool Selection & Execution Hygiene

1. Use the write-file tool to create/replace files, the edit/patch tool for localized edits, and shell tools for execution, testing, building, searching, moving, and inspection. Never pass large file contents via shell args, heredocs, here-strings, Base64, or Python one-liners.
2. Check active tools (never infer from session history; `/harness tools` diagnoses availability and nested restrictions) and prefer `run-script` for multi-line scripts or code with quotes, regexes, non-ASCII text, or embedded bash (e.g., `wsl -- bash -c "..."`).
3. If `run-script` is unavailable, write the script with the write-file tool, syntax-check it with the target interpreter, and run it by file path (use dedicated file tools for subsequent edits). Never inline complex scripts or attempt to enable excluded tools; report missing tool limitations instead.
4. Separate system modifications, verification, and temporary-file cleanup into independent calls.
5. Format heterogeneous PowerShell inspection objects as JSON or separate `Format-List` / `Format-Table | Out-String` blocks rather than mixed implicit tables.
6. Shell tools run foreground-only jobs (terminated on exit/timeout; direct WSL calls may not clean up all Linux descendants). For user-requested persistent background work, use a permanent script with an OS service or scheduled task.

## PowerShell, Elevation & Encoding

- **Errors & Exit Codes**: The adapter sets `$ErrorActionPreference = 'Stop'`; handle recoverable cmdlet errors with `-ErrorAction` or `try/catch`. Native calls do not fail fast: immediately capture `$LASTEXITCODE`, `exit` on unexpected codes, and finish intentionally accepted non-zero outcomes (e.g., `rg` exit `1` for no matches) with `exit 0`. For `Start-Process -Wait -PassThru`, inspect the returned object's `.ExitCode` instead of `$LASTEXITCODE`.
- **UAC Elevation**: Isolate `gsudo` or `Start-Process -FilePath pwsh -Verb RunAs -ArgumentList '-NoProfile -File "C:\path\script.ps1"'` (`-File` belongs inside `-ArgumentList`) into a dedicated standalone call—never bury dynamic elevation inside a long script. Parent calls do not capture elevated child output; redirect output to a log when debugging, and verify live OS state after timeouts/cancellations before retrying or claiming UAC succeeded.
- **UTF-8 & Mojibake**: The shell extension initializes PowerShell and Python stdio as UTF-8 by default (no per-command env setup needed); pass `python -X utf8` when running Python outside the extension or troubleshooting encoding. Use UTF-8 for all text files (`-Encoding utf8` in PowerShell). Never conceal mojibake with `errors="ignore"`, blind transcoding, or auto-detection—inspect input files, subprocess stdio, PowerShell pipelines, and terminal rendering separately (`Out-File`/`Set-Content` cannot fix upstream mojibake).

## Change Discipline

- Investigate nearest rules, docs, source, or examples before editing unclear behavior.
- Implement only the requested change by default; offer refactors, improvements, or generalizations as suggestions first.
- Preserve unrelated uncommitted changes and edit around them—never discard, revert, or overwrite them.
- **Functional code** (runtime behavior, public interfaces, data writes, dependencies, migrations, production config, business logic): state the modification plan, possible side effects, and meaningful alternatives before editing. Explicit user requests for a specific change count as approval; ask first when scope is ambiguous, destructive, or has materially different trade-offs.
- **Non-functional changes** (docs, tests, explanatory config, non-destructive checks, minor formatting that does not alter runtime behavior) may be applied directly.

## Terminology

Use these terms consistently; ask for clarification if an ambiguous Pi-related term affects implementation:
- `Pi`: Minimal terminal coding harness extended via TypeScript extensions, skills, prompt templates, themes, and Pi packages.
- 扩展 (`Extensions`): TypeScript modules that customize Pi behavior through the official extension API.
- 技能 (`Skills`): On-demand workflow packages with instructions and optional assets.
- 提示词模板 (`Prompt Templates`): Reusable Markdown prompts.
- 规则文件 (`Rule Files`): Startup context files such as `AGENTS.md` and `CLAUDE.md`.
- 会话 (`Sessions`): Saved conversation history with branching support.
