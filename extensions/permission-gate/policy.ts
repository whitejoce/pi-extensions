import { basename, isAbsolute, resolve } from "node:path";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";

/** Rule severity drives dialog color and icon; both levels still require explicit approval. */
export type GateSeverity = "high" | "medium";

export interface DangerousCommandInfo {
  label: string;
  /** Chinese label shown in the dialog title. */
  zh: string;
  severity: GateSeverity;
  /** One-line consequence shown under the command. */
  consequence: string;
  /** First match span (offsets into the command) highlighted in the preview. */
  index: number;
  end: number;
  /** Whether a filesystem target may be extractable for the info line. */
  extractTarget: boolean;
}

interface DangerousRule {
  label: string;
  zh: string;
  severity: GateSeverity;
  consequence: string;
  /** Extract the deletion target for the info line when this rule matches. */
  extractTarget?: boolean;
  pattern: RegExp;
}

const DELETION_CONSEQUENCE = "目录及全部内容将被永久删除，回收站不保留，不可撤销";

/** Matches within one statement/pipeline stage (allows PowerShell backtick line continuation,
 *  never crosses `;`, `|`, `&`, or bare newlines). */
const SAME_CMD = "(?:`(?:\\r?\\n)|[^\\r\\n;|&])*";

const DANGEROUS_COMMAND_RULES: DangerousRule[] = [
  { label: "recursive deletion", zh: "递归删除", severity: "high", consequence: DELETION_CONSEQUENCE, extractTarget: true,
    pattern: new RegExp(`\\b(?:remove-item|rm|ri|rmdir|rd|del|erase)\\b${SAME_CMD}\\s-(?:r(?:e(?:c(?:u(?:r(?:s(?:e)?)?)?)?)?)?)\\b`, "i") },
  { label: "forced wildcard deletion", zh: "强制通配符删除", severity: "high",
    consequence: "通配符匹配的所有文件将被强制删除（含只读/隐藏），不可撤销",
    pattern: new RegExp(`\\b(?:remove-item|rm|ri|rmdir|rd|del|erase)\\b${SAME_CMD}(?:\\*|\\?)${SAME_CMD}\\s-(?:fo(?:r(?:c(?:e)?)?)?)\\b`, "i") },
  { label: "cmd recursive deletion", zh: "cmd 递归删除", severity: "high", consequence: DELETION_CONSEQUENCE, extractTarget: true,
    pattern: new RegExp(`\\b(?:cmd(?:\\.exe)?\\s+\\/c\\s+)?(?:rd|rmdir)\\b${SAME_CMD}\\/(?:s|q)\\b`, "i") },
  // cmd `del /s`: require the /s flag to stand alone so Windows paths like `C:/src` don't match.
  { label: "cmd recursive file deletion", zh: "cmd 递归文件删除", severity: "high", consequence: DELETION_CONSEQUENCE, extractTarget: true,
    pattern: new RegExp(`\\b(?:cmd(?:\\.exe)?\\s+\\/c\\s+)?del\\b${SAME_CMD}\\/s(?![\\w])`, "i") },
  { label: "Unix recursive deletion", zh: "rm 递归删除", severity: "high", consequence: DELETION_CONSEQUENCE, extractTarget: true,
    pattern: /\brm\s+(?:-[a-z]*r[a-z]*f?|--recursive)\b/i },
  { label: "remote script execution", zh: "远程脚本执行", severity: "high",
    consequence: "直接下载并执行远程代码，存在恶意代码执行风险",
    pattern: /\b(?:irm|iwr|invoke-restmethod|invoke-webrequest|curl|wget)\b(?:`(?:\r?\n)|[^\r\n;&])*?\|\s*(?:iex|invoke-expression|pwsh(?:\.exe)?|powershell(?:\.exe)?|sh|bash)\b|\b(?:iex|invoke-expression)\b[^\r\n;|&]*\b(?:irm|iwr|invoke-restmethod|invoke-webrequest|downloadstring)\b/i },
  { label: "Git clean", zh: "Git 清理", severity: "medium",
    consequence: "未跟踪的文件/目录将被删除（-x 连已忽略文件也删），不可撤销",
    pattern: new RegExp(`\\bgit\\s+clean\\b${SAME_CMD}-[a-z]*f`, "i") },
  { label: "Git hard reset", zh: "Git 强制重置", severity: "medium",
    consequence: "未提交的修改与暂存内容将被永久丢弃，不可撤销",
    pattern: new RegExp(`\\bgit\\s+reset\\b${SAME_CMD}--hard\\b`, "i") },
  { label: "Git force push", zh: "Git 强制推送", severity: "medium",
    consequence: "远程分支历史将被覆盖，他人提交可能丢失",
    pattern: new RegExp(`\\bgit\\s+push\\b${SAME_CMD}(?:\\s--force(?![-\\w])|\\s-[a-z]*f\\b)`, "i") },
  { label: "Git discard changes", zh: "Git 丢弃工作区修改", severity: "medium",
    consequence: "工作区未提交的本地修改将被覆盖丢弃，不可撤销",
    pattern: new RegExp(
      `\\b[Gg][Ii][Tt]\\s+[Cc][Hh][Ee][Cc][Kk][Oo][Uu][Tt]\\b${SAME_CMD}\\s--\\s+\\S+|` +
      `\\b[Gg][Ii][Tt]\\s+[Rr][Ee][Ss][Tt][Oo][Rr][Ee]\\b(?!${SAME_CMD}(?:\\s--staged\\b|\\s-S\\b)(?!${SAME_CMD}(?:\\s--worktree\\b|\\s-W\\b)))${SAME_CMD}\\s+(?!-)\\S+`,
    ) },
  { label: "Git force branch deletion", zh: "Git 强制删除分支", severity: "medium",
    consequence: "分支将被强制删除，未合并的提交可能难以找回",
    pattern: new RegExp(`\\b[Gg][Ii][Tt]\\s+[Bb][Rr][Aa][Nn][Cc][Hh]\\b${SAME_CMD}\\s-[a-zA-Z]*D\\b`) },
  { label: "Git stash deletion", zh: "Git 删除暂存记录", severity: "medium",
    consequence: "暂存的修改将被永久删除，难以恢复",
    pattern: /\bgit\s+stash\s+(?:drop|clear)\b/i },
  { label: "Python recursive deletion", zh: "shutil.rmtree 递归删除", severity: "high", consequence: DELETION_CONSEQUENCE,
    pattern: /\bshutil\s*\.\s*rmtree\s*\(/i },
  { label: "disk formatting", zh: "磁盘格式化", severity: "high",
    consequence: "磁盘/分区将被清空，所有数据不可恢复",
    pattern: /\b(?:format-volume|clear-disk|remove-partition|diskpart)\b/i },
  { label: "system shutdown/restart", zh: "系统关机或重启", severity: "high",
    consequence: "主机将立即关机或重启，所有运行中任务将中断",
    pattern: new RegExp(`\\b(?:stop-computer|restart-computer)\\b|\\bshutdown(?:\\.exe)?\\b${SAME_CMD}(?:\\s\\/[srph]\\b|\\s-[rhP]\\b|\\s(?:now|halt|poweroff|reboot)\\b)`, "i") },
];

/** Exact basenames that must never be read/written/edited by model tools. */
const SENSITIVE_BASENAMES = new Set([
  "auth.json",
  "web_search_auth.json",
  ".git-credentials",
  ".netrc",
  "_netrc",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
]);

/** Non-secret files inside ~/.ssh that remain safe to inspect. */
const SAFE_SSH_BASENAMES = new Set(["config", "known_hosts", "authorized_keys"]);

/** Safe templates are useful project documentation, not runtime credentials. */
const SAFE_ENV_BASENAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
]);

const SENSITIVE_SHELL_OPERATIONS = /\b(?:get-content|gc|cat|type|more|select-string|sls|rg|grep|findstr|set-content|sc|out-file|add-content|ac|remove-item|ri|rmdir|rd|del|erase|rm|copy-item|cp|copy|move-item|mv|move|open|read_text|read_bytes|write_text|write_bytes|readFile|writeFile|ReadAllText|ReadAllBytes|WriteAllText|WriteAllBytes)\b/i;
const REDIRECTION = /(?:^|\s)(?:\d?>|<)\s*/;

/**
 * Find path-like occurrences without treating ordinary names such as `my.env`
 * or `my-auth.json` as the protected basenames.
 */
const ENV_REFERENCE = /(?<![\w.-])(?:(?:[A-Za-z]:|~|\.{1,2})[\\/]|[\w .-]+[\\/])*\.env(?:\.[\w.-]+)?/gi;
const AUTH_REFERENCE = /(?<![\w.-])(?:(?:[A-Za-z]:|~|\.{1,2})[\\/]|[\w .-]+[\\/])*(?:auth\.json|web_search_auth\.json|\.git-credentials|\.netrc|_netrc|id_rsa|id_ed25519|id_ecdsa|id_dsa)(?![\w.-])/gi;
const HOME_NPMRC_REFERENCE = /(?<![\w.-])(?:~|%USERPROFILE%|\$HOME|\$env:USERPROFILE|\$\{HOME\}|[A-Za-z]:[\\/]Users[\\/][^\\/\s"'`]+)[\\/]\.npmrc(?![\w.-])/gi;
const AWS_CRED_REFERENCE = /(?<![\w.-])(?:(?:[A-Za-z]:|~|%USERPROFILE%|\$HOME|\$env:USERPROFILE|\.{1,2})[\\/]|[\w .-]+[\\/])*\.aws[\\/]credentials(?![\w.-])/gi;
const SSH_KEY_REFERENCE = /(?<![\w.-])(?:(?:[A-Za-z]:|~|%USERPROFILE%|\$HOME|\$env:USERPROFILE|\.{1,2})[\\/]|[\w .-]+[\\/])*\.ssh[\\/][\w.-]+/gi;

export function detectDangerousCommands(command: string): DangerousCommandInfo[] {
  const results: DangerousCommandInfo[] = [];
  for (const rule of DANGEROUS_COMMAND_RULES) {
    const match = rule.pattern.exec(command);
    if (!match) continue;
    const index = match.index ?? 0;
    results.push({
      label: rule.label,
      zh: rule.zh,
      severity: rule.severity,
      consequence: rule.consequence,
      index,
      end: index + match[0].length,
      extractTarget: rule.extractTarget === true,
    });
  }
  return results;
}

/** Compatibility helper for callers interested only in the first rule. */
export function detectDangerousCommandInfo(command: string): DangerousCommandInfo | undefined {
  return detectDangerousCommands(command)[0];
}

export function detectDangerousCommand(command: string): string | undefined {
  return detectDangerousCommandInfo(command)?.label;
}

// ---------- 确认框预览模型 ----------

export interface CommandPreviewLine {
  text: string;
  /** Offsets into the original command, so a danger span can be intersected per line. */
  start: number;
  end: number;
}

export interface CommandPreview {
  lines: CommandPreviewLine[];
  totalLines: number;
  bytes: number;
  truncated: boolean;
  multi: boolean;
}

/** Keep at most `maxLines` lines (leading/trailing blank lines dropped); the info line
 * carries the full line/byte count instead of growing the dialog. */
export function buildCommandPreview(command: string, maxLines = 3): CommandPreview {
  const rawLines: Array<{ text: string; start: number }> = [];
  let offset = 0;
  for (const raw of command.split("\n")) {
    const text = raw.replace(/\r$/, "").replace(/\s+$/, "");
    rawLines.push({ text, start: offset });
    offset += raw.length + 1;
  }
  let first = 0;
  let last = rawLines.length - 1;
  while (first <= last && rawLines[first]!.text === "") first++;
  while (last >= first && rawLines[last]!.text === "") last--;
  const kept = rawLines.slice(first, last + 1);
  const shown = kept.slice(0, Math.max(1, maxLines));
  return {
    lines: shown.map((line) => ({ text: line.text, start: line.start, end: line.start + line.text.length })),
    totalLines: kept.length,
    bytes: Buffer.byteLength(command, "utf8"),
    truncated: kept.length > shown.length,
    multi: kept.length > 1,
  };
}

// ---------- 目标路径提取（信息行用，仅启发式） ----------

const DELETION_VERB = /^(?:remove-item|ri|rmdir|rd|rm|del|erase)$/i;
/** 路径里不可能出现、或意味着这是一个无法可靠解析的脚本片段（如 `};`、带内嵌引号/变量的参数）。
 * 提示行宁缺毋滥：拿不准就不显示目标，绝不显示错误的目标。 */
const UNSAFE_TARGET_CHARS = /[;{}()|&<>=`"'\$]/;

/** Resolve the first non-flag operand after a deletion verb against `cwd`.
 * Best-effort display hint for the info line; undefined when nothing convincing is found. */
export function deletionTargetPath(command: string, cwd: string | undefined): string | undefined {
  if (!cwd) return undefined;
  try {
    const tokens = command.split(/\s+/).filter(Boolean);
    const verbIndex = tokens.findIndex((token) => DELETION_VERB.test(token));
    if (verbIndex === -1) return undefined;
    for (let i = verbIndex + 1; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (/[;|&]/.test(token)) return undefined; // 语句边界：后面的 token 属于别的命令
      if (token.startsWith("-") || token.startsWith("/")) continue; // flags
      if (UNSAFE_TARGET_CHARS.test(token)) continue; // 脚本结构碎片 / 变量 / 破碎的引号参数
      if (!token) continue;
      return abbreviatePath(resolvePath(token, cwd));
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Middle-abbreviate a long absolute path: keep the head and the discriminating tail. */
export function abbreviatePath(path: string, max = 48): string {
  if (path.length <= max) return path;
  const head = path.slice(0, 14);
  const tail = path.slice(Math.max(head.length + 1, path.length - (max - head.length - 1)));
  return `${head}…${tail}`;
}

function expandHome(path: string): string {
  return path.replace(/^~(?=$|[\\/])/, homedir());
}

function resolvePath(path: string, cwd: string): string {
  const expanded = expandHome(path.trim());
  return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
}

function isEnvBasename(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === ".env" || (lower.startsWith(".env.") && !SAFE_ENV_BASENAMES.has(lower));
}

function sensitiveQualifiedPath(resolvedPath: string): string | undefined {
  const normalized = resolvedPath.replace(/\\/g, "/");
  const homeNormalized = resolve(homedir()).replace(/\\/g, "/");
  const isWin = process.platform === "win32";
  const cmpPath = isWin ? normalized.toLowerCase() : normalized;
  const cmpHome = isWin ? homeNormalized.toLowerCase() : homeNormalized;
  if (cmpPath === `${cmpHome}/.npmrc`) return ".npmrc";
  if (/(?:^|\/)\.aws\/credentials$/i.test(normalized)) return ".aws/credentials";
  const sshMatch = /(?:^|\/)\.ssh\/([^/]+)$/i.exec(normalized);
  if (sshMatch) {
    const file = sshMatch[1]!;
    const lower = file.toLowerCase();
    if (!SAFE_SSH_BASENAMES.has(lower) && !lower.endsWith(".pub")) return `.ssh/${file}`;
  }
  return undefined;
}

export function sensitivePathLabel(path: string, cwd: string): string | undefined {
  if (!path.trim()) return undefined;

  try {
    const abs = resolvePath(path, cwd);
    const name = basename(abs);
    const lower = name.toLowerCase();
    if (SENSITIVE_BASENAMES.has(lower) || isEnvBasename(name)) return name;
    const qualified = sensitiveQualifiedPath(abs);
    if (qualified) return qualified;

    // Resolve existing symbolic links for file tools; missing targets are checked by name only.
    const actual = realpathSync.native(abs);
    const actualName = basename(actual);
    if (SENSITIVE_BASENAMES.has(actualName.toLowerCase()) || isEnvBasename(actualName)) {
      return actualName;
    }
    const actualQualified = sensitiveQualifiedPath(actual);
    if (actualQualified) return actualQualified;
  } catch {
    // Fall through to basename-only checks on missing or unresolvable inputs.
  }

  const expanded = expandHome(path.trim());
  const rawName = basename(expanded);
  if (SENSITIVE_BASENAMES.has(rawName.toLowerCase()) || isEnvBasename(rawName)) {
    return rawName;
  }
  return sensitiveQualifiedPath(expanded);
}

function labelForReference(reference: string): string | undefined {
  const normalized = reference.replace(/\\/g, "/");
  const name = basename(normalized);
  const lower = name.toLowerCase();
  if (SENSITIVE_BASENAMES.has(lower)) return name;
  if (isEnvBasename(name)) return name;
  if (lower === ".npmrc") return ".npmrc";
  if (/(?:^|\/)\.aws\/credentials$/i.test(normalized)) return ".aws/credentials";
  const sshMatch = /(?:^|\/)\.ssh\/([^/]+)$/i.exec(normalized);
  if (sshMatch) {
    const file = sshMatch[1]!;
    const fileLower = file.toLowerCase();
    if (!SAFE_SSH_BASENAMES.has(fileLower) && !fileLower.endsWith(".pub")) return `.ssh/${file}`;
  }
  return undefined;
}

function findSensitiveReference(command: string): string | undefined {
  for (const pattern of [ENV_REFERENCE, AUTH_REFERENCE, HOME_NPMRC_REFERENCE, AWS_CRED_REFERENCE, SSH_KEY_REFERENCE]) {
    pattern.lastIndex = 0;
    for (const match of command.matchAll(pattern)) {
      const index = match.index ?? 0;
      const previous = command[index - 1];
      const beforePrevious = command[index - 2];

      // An explicitly excluded ripgrep glob such as `!.env` does not target the file.
      if (previous === "!") continue;
      // Do not treat an escaped dot in a search expression such as `\\.env` as a path.
      if (previous === "\\" && (beforePrevious === "'" || beforePrevious === '"')) continue;

      const label = labelForReference(match[0]);
      if (label) return label;
    }
  }
  return undefined;
}

/**
 * Detect high-confidence shell access to a protected path.
 * Merely mentioning a filename in prose, documentation, or an exclusion glob
 * is allowed. Shell indirection and encoded scripts remain outside this heuristic.
 */
export function detectSensitiveShellAccess(command: string): string | undefined {
  if (!SENSITIVE_SHELL_OPERATIONS.test(command) && !REDIRECTION.test(command)) {
    return undefined;
  }
  return findSensitiveReference(command);
}

/** Used by grep's glob argument, where the glob itself is the target selector. */
export function detectSensitiveGlob(glob: string): string | undefined {
  return findSensitiveReference(glob);
}
