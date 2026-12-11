import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import {
  buildSessionContext,
  convertToLlm,
  serializeConversation,
  type ExtensionAPI,
  type ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";

import { withCommandLoader } from "./shared/command-loader.js";
import { assistantText, commandModel, commandOperation, completeCommand } from "./shared/model-call.js";
import { buildTopicDigest, dropSlashCommandMessages, generateSessionName } from "./shared/session-name.js";
import { ensureUsdSchema } from "./shared/usage.js";
export { recordSummaryUsage } from "./shared/model-call.js";

const MAX_FILENAME_BASE_LENGTH = 40;
// Input budgeting only: Pi may use more output room when the conversation is short.
const OUTPUT_TOKEN_RESERVE = 16_384;
const PROMPT_TOKEN_RESERVE = 4096;
const MAX_WRITE_ATTEMPTS = 10_000;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const CJK_CHAR = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/** Rough token estimate: CJK ≈ 1 token/char, everything else (English, code, whitespace) ≈ 4 chars/token. */
const estimateTokens = (text: string): number => {
  let cjkCount = 0;
  for (const char of text) {
    if (CJK_CHAR.test(char)) {
      cjkCount += 1;
    }
  }
  return Math.ceil(cjkCount + (text.length - cjkCount) / 4);
};

/** String.slice that drops a leading/trailing half of a surrogate pair left at the cut boundary. */
const sliceByChars = (text: string, start: number, end?: number): string => {
  let result = text.slice(start, end);
  if (result.length === 0) {
    return result;
  }
  const first = result.charCodeAt(0);
  if (first >= 0xdc00 && first <= 0xdfff) {
    result = result.slice(1);
  }
  const lastIndex = result.length - 1;
  const last = result.charCodeAt(lastIndex);
  if (last >= 0xd800 && last <= 0xdbff) {
    result = result.slice(0, lastIndex);
  }
  return result;
};

const sanitizeFilenameBase = (value: string): string => {
  const sanitized = value
    .normalize("NFKC")
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[. -]+|[. -]+$/g, "")
    .trim();

  let base = Array.from(sanitized || "模型输出").slice(0, MAX_FILENAME_BASE_LENGTH).join("").replace(/[. -]+$/g, "");
  if (!base) {
    base = "模型输出";
  }
  if (WINDOWS_RESERVED_NAME.test(base)) {
    base = `_${base}`;
  }
  return base;
};

const nextVersion = async (dir: string, base: string): Promise<number> => {
  const pattern = new RegExp(`^${escapeRegExp(base)}-v(\\d+)\\.md$`, "i");
  const entries = await readdir(dir, { withFileTypes: true });
  const versions = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name.match(pattern))
    .filter((match): match is RegExpMatchArray => match !== null)
    .map((match) => Number(match[1]))
    .filter((version) => Number.isFinite(version));

  return versions.length > 0 ? Math.max(...versions) + 1 : 1;
};

const writeVersionedMarkdown = async (dir: string, base: string, content: string, signal: AbortSignal): Promise<string> => {
  signal.throwIfAborted();
  let version = await nextVersion(dir, base);

  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1, version += 1) {
    signal.throwIfAborted();
    const filePath = join(dir, `${base}-v${version}.md`);
    try {
      await writeFile(filePath, content.endsWith("\n") ? content : `${content}\n`, {
        encoding: "utf8",
        flag: "wx",
      });
      return filePath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
  }

  throw new Error("无法分配可用的 Markdown 文件版本号");
};

const findLatestAssistantText = (messages: ReturnType<typeof buildSessionContext>["messages"]): string | undefined => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "assistant") {
      continue;
    }

    const text = assistantText(message);
    if (text.trim()) {
      return text.trimEnd();
    }
  }

  return undefined;
};

/** Only generated documents receive a fixed heading; saving a reply preserves its text. */
const withDocumentTitle = (content: string, title: string): string => {
  const heading = `# ${title.replace(/\s+/g, " ").trim()}`;
  return /^#[ \t]+[^\r\n]*(?:\r?\n|$)/.test(content)
    ? content.replace(/^#[ \t]+[^\r\n]*/, () => heading)
    : `${heading}\n\n${content}`;
};

type SummaryMode =
  | { mode: "save" }
  | { mode: "generate"; instructions?: string };

const parseMode = (args: string): SummaryMode => {
  const trimmed = args.trim();
  // 无参数：直接保存最近一次助手回复；有参数：作为生成要求交给当前模型。
  if (!trimmed) return { mode: "save" };
  return { mode: "generate", instructions: trimmed };
};

const buildDocumentPrompt = (conversationText: string, title: string, instructions?: string): string =>
  [
    "你是当前 Pi 会话使用的文档整理模型。请把下面当前分支的会话内容整理成一份完整、可独立阅读的 Markdown 文档。",
    "这不是简短概况：应保留对读者有价值的结论、解释、步骤、代码或配置示例、命令、路径、关键决策、验证结果、限制和后续事项。",
    "根据实际内容组织章节，删除无意义的往返对话和重复信息，但不要遗漏完成任务所需的重要细节，也不要编造未发生的操作。",
    "只输出 Markdown 正文，不要 JSON，不要在整篇文档外包裹代码围栏，不要解释你正在整理文档。",
    `第一行使用给定的一级标题：${JSON.stringify(`# ${title.replace(/\s+/g, " ").trim()}`)}。保留该标题，不要另起名字。`,
    instructions ? `用户附加整理要求：${instructions}` : undefined,
    "",
    "<session>",
    conversationText,
    "</session>",
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");

type PreparedConversation = {
  text: string;
  truncated: boolean;
  estimatedTokens: number;
  inputTokenBudget: number;
};

const prepareConversation = (conversationText: string, model: Model<any>, outputTokens: number): PreparedConversation => {
  const estimatedTokens = estimateTokens(conversationText);
  const inputTokenBudget = Math.max(1024, model.contextWindow - outputTokens - PROMPT_TOKEN_RESERVE);

  if (estimatedTokens <= inputTokenBudget) {
    return { text: conversationText, truncated: false, estimatedTokens, inputTokenBudget };
  }

  const marker = "\n\n[较早的会话内容因文档生成请求的上下文限制已截断]\n\n";
  // Convert the token budget to a character budget proportionally; the estimate is roughly linear in length.
  const maxChars = Math.max(
    0,
    Math.floor((conversationText.length * inputTokenBudget) / estimatedTokens) - marker.length,
  );
  const headChars = Math.floor(maxChars * 0.2);
  const tailChars = maxChars - headChars;

  return {
    text: `${sliceByChars(conversationText, 0, headChars)}${marker}${tailChars > 0 ? sliceByChars(conversationText, -tailChars) : ""}`,
    truncated: true,
    estimatedTokens,
    inputTokenBudget,
  };
};

const generateDocument = async (
  conversationText: string,
  title: string,
  instructions: string | undefined,
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  signal: AbortSignal,
): Promise<string | undefined> => {
  const model = commandModel(ctx);
  if (!model) {
    ctx.ui.notify("/summary 未找到当前模型，无法生成文档", "warning");
    return undefined;
  }

  // Pi clamps the model's output allowance to the actual request's context room.
  const maxTokens = Math.max(1, model.maxTokens);
  const prepared = prepareConversation(conversationText, model, Math.min(OUTPUT_TOKEN_RESERVE, maxTokens));
  if (prepared.truncated) {
    ctx.ui.notify(
      `/summary 会话约 ${prepared.estimatedTokens} tokens，超过生成输入预算 ${prepared.inputTokenBudget}，已保留开头和最近内容`,
      "warning",
    );
  }

  ctx.ui.notify(`/summary 正在使用 ${model.provider}/${model.id} 生成完整 Markdown 文档...`, "info");

  const response = await completeCommand(pi, ctx.modelRegistry, model, buildDocumentPrompt(prepared.text, title, instructions), maxTokens, signal);
  if (signal.aborted || response.stopReason === "aborted") return undefined;
  if (response.stopReason === "error") {
    throw new Error(`模型生成失败（${response.stopReason}）：${response.errorMessage ?? "无错误详情"}`);
  }

  const text = assistantText(response).trim();
  if (!text) {
    throw new Error("当前模型没有返回可保存的 Markdown 文本");
  }
  if (response.stopReason === "length") {
    ctx.ui.notify("/summary 模型输出达到 maxTokens 上限，保存的文档可能不完整", "warning");
  }
  return withDocumentTitle(text, title);
};

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => ensureUsdSchema(pi, ctx));
  const operation = commandOperation(pi, "/summary 正在处理，请先等待或按 Esc 取消后再切换会话/分支");
  pi.registerCommand("summary", {
    description: "无参数保存最近一次助手回复；/summary [要求] 用当前模型生成完整会话文档",
    handler: async (args, ctx) => {
      await ctx.waitForIdle();
      if (operation.isPending()) {
        ctx.ui.notify("/summary 正在处理，请先等待或按 Esc 取消", "warning");
        return;
      }

      try {
        const requested = parseMode(args);
        const sessionContext = buildSessionContext(ctx.sessionManager.getEntries(), ctx.sessionManager.getLeafId());
        let savedReply: string | undefined;
        let conversationText = "";
        if (requested.mode === "save") {
          savedReply = findLatestAssistantText(sessionContext.messages);
          if (!savedReply) {
            ctx.ui.notify("/summary 当前分支没有可保存的助手文本回复", "warning");
            return;
          }
        } else {
          conversationText = serializeConversation(convertToLlm(sessionContext.messages));
          if (!conversationText.trim()) {
            ctx.ui.notify("/summary 当前分支没有可生成文档的会话内容", "warning");
            return;
          }
        }

        const existingName = pi.getSessionName();
        const controller = operation.begin(requested.mode === "generate" ? 300_000 : 60_000);
        type PreparedDocument = { title: string; content: string };
        const prepareDocument = async (): Promise<PreparedDocument | undefined> => {
          let title = existingName;
          if (!title) {
            const digest = buildTopicDigest(dropSlashCommandMessages(sessionContext.messages));
            if (digest.userInputs.length === 0 && !digest.firstReply) {
              throw new Error("当前分支没有可命名的会话内容");
            }
            const model = commandModel(ctx, sessionContext.model);
            if (!model) throw new Error("未找到当前模型，无法生成标题");
            ctx.ui.notify(`/summary 正在用 ${model.provider}/${model.id} 生成标题...`, "info");
            title = await generateSessionName(pi, ctx.modelRegistry, model, digest, controller.signal, "auto-summary");
            if (!title || controller.signal.aborted) return undefined;
          }
          const content = requested.mode === "save"
            ? savedReply
            : await generateDocument(conversationText, title, requested.instructions, ctx, pi, controller.signal);
          return content ? { title, content } : undefined;
        };
        try {
          const prepared = ctx.mode === "tui" && (!existingName || requested.mode === "generate")
            ? await withCommandLoader(ctx, requested.mode === "save" ? "生成标题并保存回复" : "生成标题与会话文档",
              controller, prepareDocument)
            : await prepareDocument();
          if (operation.didTimeout(controller)) {
            ctx.ui.notify("/summary 请求超时，已取消", "warning");
            return;
          }
          if (controller.signal.aborted || !prepared) {
            ctx.ui.notify("/summary 已取消", "info");
            return;
          }
          const base = sanitizeFilenameBase(prepared.title);
          const filePath = await writeVersionedMarkdown(ctx.cwd, base, prepared.content, controller.signal);
          // Persist a generated name only after a successful save. Preserve a
          // name supplied by another command while the request was pending.
          if (!existingName && !controller.signal.aborted && !pi.getSessionName()) {
            pi.setSessionName(prepared.title);
          }
          ctx.ui.notify(`${requested.mode === "save" ? "已保存最近一次助手回复" : "已生成完整 Markdown 文档"}：${filePath}`, "info");
        } catch (error) {
          if (operation.didTimeout(controller)) {
            ctx.ui.notify("/summary 请求超时，已取消", "warning");
            return;
          }
          if (!controller.signal.aborted) throw error;
          ctx.ui.notify("/summary 已取消", "info");
          return;
        } finally {
          operation.finish(controller);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui.notify(`/summary 失败：${message}`, "error");
      }
    },
  });
}
