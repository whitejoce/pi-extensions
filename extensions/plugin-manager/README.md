# Plugin Manager

Use **`/plugins`** to manage custom extensions in the current Pi session. Edit Global defaults and Project choices in one table, then press **Ctrl+S** to save and apply them through Pi's native reload. Requires Pi 1.4.0 or later.

## Controls

| Key | Action |
| --- | --- |
| Up / Down, PageUp / PageDown | Select an extension. |
| Left / Right | Select the Global / Project column. |
| Tab / Shift+Tab | Alternate editable columns. |
| Enter / Space | Toggle the current choice On / Off. |
| Ctrl+R | Restore Project inheritance for a global extension. |
| Ctrl+S | Save pending choices from both columns, close the screen, and reload Pi resources. |
| Esc / Ctrl+C | Close and discard pending drafts. |

Type to search extension names and paths; Backspace edits the query. The row arrow identifies the extension; the current cell is bold and underlined. `*` marks an unsaved cell. Project-local extensions show `—` in Global.

## Global and Project

- **Global** changes the default for all projects. Existing project overrides are preserved. Other running sessions see changes when they reload or restart.
- **Project** chooses Inherit, On or Off. Inherit follows Global. On / Off remains an explicit override even when it currently matches Global.
- Enter on an inherited choice reverses its current result: inherited On becomes explicit Off, inherited Off becomes explicit On. Ctrl+R returns it to Inherit.
- Project-local extensions have Project On / Off only.
- Project writes require Pi's existing trust. An untrusted project's column is read-only; use `/trust` and reopen the manager to change it. Global defaults remain editable.

Project values use Pi's native diff colors: green when this project's final result matches Global, red when it differs. Global and project-local values use the normal foreground. Green expresses agreement, not enabled status. The explanation below the table shows the result, its cause and the source path.

Selections describe configuration, not proof that code loaded successfully or tools are active. Pi owns extension loading, tool activation, historical declarations and explicit CLI restrictions. The manager never calls `setActiveTools()`.

## Apply and failure handling

Ctrl+S applies all pending Global and Project cells. Configuration is resolved before writing to ensure the choices can be represented using Pi's native settings and that sibling extensions retain their choices. Broad patterns or unsupported package layouts may require editing through `pi config`; the manager reports the conflict instead of claiming a successful toggle.

The native settings files are:

- Global: `<agentDir>/settings.json`.
- Project: `<cwd>/.pi/settings.json`.

Discovery uses public `DefaultPackageManager.resolve()` and skips missing packages. Persistence uses public `SettingsManager` setters and `flush()`. A small adapter translates cells to native extension patterns and installed-package filters; no private Pi imports are used. Unrelated settings and other package resource filters are preserved.

External changes to extension/package configuration require reopening the manager. Saves are serialized and read back. Global and Project files are separate native writes, so a partial save is possible: the manager retains pending cells, reports the error and marks saved changes as requiring reload. It does not roll back or automatically retry. Close and reopen `/plugins` or inspect `pi config` if readback fails. Reload failure after a successful save leaves the saved choices in place; run `/reload` or restart Pi.

Reload is Pi's full resource reload, including extensions, skills, prompts, themes and context files. It triggers extension shutdown/start lifecycle; for example, read-before-write observations are cleared and files need a fresh `read`. Apply does not provide isolated hot reload of one extension.

## Commands

| Command | Action |
| --- | --- |
| `/plugins` | Open the management UI; in non-TUI modes, report selections without changing them. |
| `/plugins status` | Report configured choices and currently active tools. Read-only. |
| `/plugins reload` | Wait for idle and invoke Pi's public reload. |

Run **`pi config`** in a separate PowerShell terminal for Pi's built-in resource manager. It also manages skills, prompts and themes. Pi has no built-in `/config` slash command.

## Upgrade from the earlier manager

Mode Default / Auto, Save to and automatic tool completion have been removed. Pi 1.4.0 handles restored-session default tools itself. Existing native selections continue to apply. The obsolete `<agentDir>/plugin-manager.json` is ignored and left untouched, including malformed old preferences. No migration write is needed.

Built-ins, temporary CLI additions, skills, prompts, themes and MCP servers are outside this extension's managed table. Extension files from installed configured packages are included; package installation or updates are not performed by discovery.

## Checks

Existing regressions cover native configuration, explicit matching overrides, package deltas, stale-runtime handling and copies of historical sessions with networking disabled. Source session hashes are preserved and historical tools are never executed. Complex TUI interaction is manual: inspect arrow/cell focus, red/green contrast, inheritance explanations, Chinese and long paths, resizing, save errors and Apply closing before reload.

After updating this extension, restart Pi or run `/reload` before judging the new behavior.
