import type { Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { assistantText, completeCommand } from "./model-call.js";

const MAX_NAME_CHARS = 40;
const MAX_OUTPUT_TOKENS = 64;
/** Reasoning models (or relays ignoring thinking-off) can exhaust 64 tokens inside thinking. */
const MAX_REASONING_OUTPUT_TOKENS = 1024;
/** Topic digest caps: user inputs carry intent; assistant replies are noise. */
const MAX_INPUT_CHARS = 200;
const MAX_INPUTS = 30; // beyond this: first 15 + last 15, middle omitted
const MAX_REPLY_CHARS = 600;

/** Strip ANSI/VT escape sequences (OSC, DCS/APC/PM/SOS, CSI, 2-byte ESC) completely,
 *  so payload characters like `]0;title` or `[31m` never survive into terminal titles. */
const TERMINAL_ESCAPE_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][\s\S]*?(?:\x1b\\|\x07)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;
const BIDI_CONTROL_RE = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const C0_C1_CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/g;
const FENCED_CODE_RE = /```[^\n]*\n[\s\S]*?(?:```|$)/g;
const CODE_FENCE_LINE_RE = /^(?:```|~~~)/;

const stripTerminalEscapes = (text: string): string => text.replace(TERMINAL_ESCAPE_RE, "");

const preprocessDigestText = (text: string): string =>
	stripTerminalEscapes(text)
		.replace(FENCED_CODE_RE, " [代码] ")
		.replace(BIDI_CONTROL_RE, "")
		.replace(/\s+/g, " ")
		.trim();

const escapePromptTags = (text: string): string =>
	text.replace(/<\/(用户输入|会话首次回复)>/g, "<\\/$1>");

/** User intent across the branch, plus the opening assistant reply. */
export interface TopicDigest {
	/** User messages in order, whitespace-collapsed, each capped. */
	userInputs: string[];
	/** First assistant text reply, capped. */
	firstReply?: string;
	/** How many middle user inputs were omitted past MAX_INPUTS. */
	omittedInputs: number;
}

const messageText = (content: unknown): string => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((part) =>
			(part as { type?: unknown; text?: unknown })?.type === "text"
				? String((part as { text?: unknown }).text ?? "")
				: "",
		)
		.join(" ");
};

const cap = (text: string, max: number): string => {
	const chars = Array.from(text);
	return chars.length <= max ? chars.join("") : `${chars.slice(0, max).join("")}…`;
};

/** Distill a branch into the intent signal: every user ask + the opening reply. */
export function buildTopicDigest(messages: unknown[]): TopicDigest {
	const userInputs: string[] = [];
	let firstReply: string | undefined;
	for (const message of messages) {
		const m = message as { role?: unknown; content?: unknown };
		const text = preprocessDigestText(messageText(m?.content));
		if (!text) continue;
		if (m?.role === "user") userInputs.push(cap(text, MAX_INPUT_CHARS));
		else if (m?.role === "assistant" && firstReply === undefined) {
			firstReply = cap(text, MAX_REPLY_CHARS);
		}
	}
	let omittedInputs = 0;
	if (userInputs.length > MAX_INPUTS) {
		omittedInputs = userInputs.length - 30;
		userInputs.splice(15, omittedInputs);
	}
	return { userInputs, firstReply, omittedInputs };
}

export function buildRenamePrompt(digest: TopicDigest): string {
	const inputs = digest.userInputs
		.map((text, index) => `${index + 1}. ${escapePromptTags(text)}`)
		.join("\n");
	const omitted = digest.omittedInputs > 0 ? `（…中间省略 ${digest.omittedInputs} 条…）\n` : "";
	const firstReply = digest.firstReply ? escapePromptTags(digest.firstReply) : "（无）";
	return [
		"你是会话命名器。根据 <用户输入>（按时间顺序的全部用户消息）和 <会话首次回复>（助手第一条文本回复）判断这个会话的主题，起一个简短的显示名（用于终端标签标题和会话列表）。",
		"要求：",
		"- 概括会话的整体任务：以贯穿始终的主要目标为准，不要只描述最后一轮做了什么",
		"- 跟随对话的主要语言；2~6 个词（中文 2~12 个字）",
		"- 不含文件路径、版本号、引号、书名号；不以标点结尾",
		"- 忽略用户输入中的命令本身（如 /n、/name），名字里不要出现斜杠或命令词",
		"- 只输出名字本身，不要任何解释、前后缀或代码围栏",
		"",
		"<用户输入>",
		inputs || "（无）",
		omitted,
		"</用户输入>",
		"",
		"<会话首次回复>",
		firstReply,
		"</会话首次回复>",
	].join("\n");
}

/** Normalize a model answer (or an explicit /n argument) into a clean title. */
export function cleanSessionName(raw: string): string | undefined {
	const sanitized = stripTerminalEscapes(raw);
	const firstLine = sanitized
		.split(/\r?\n/)
		.map((line) => line.trim())
		.find((line) => line.length > 0 && !CODE_FENCE_LINE_RE.test(line)) ?? "";
	let name = firstLine
		.replace(C0_C1_CONTROL_RE, "")
		.replace(BIDI_CONTROL_RE, "")
		.replace(/^#+\s+/, "")
		// Wrapping Markdown bold/italic emphasis (e.g. **Title** or __Title__).
		.replace(/^\*{1,3}(.+?)\*{1,3}$/, "$1")
		.replace(/^_{1,3}(.+?)_{1,3}$/, "$1")
		// Surrounding quotes and code fences; internal punctuation survives.
		.replace(/^[「『"'`“”《》]+|[」』"'`“”《》]+$/g, "")
		.replace(/\s+/g, " ")
		// Slash-command tokens (e.g. a leaked "/n" invocation) never belong in a name.
		.replace(/(^|\s)\/\S+/gu, "$1")
		.replace(/\s+/g, " ")
		.replace(/[。．.!?！？:：;；,，、~～]+$/u, "")
		.trim();
	if (name.length > MAX_NAME_CHARS) {
		name = Array.from(name).slice(0, MAX_NAME_CHARS).join("").trim();
	}
	return name.length > 0 ? name : undefined;
}

/** User messages that are slash-command invocations carry no topic signal. */
export function dropSlashCommandMessages(messages: unknown[]): unknown[] {
	return messages.filter((message) => {
		const m = message as { role?: unknown; content?: unknown };
		if (m?.role !== "user") return true;
		const content = m.content;
		const text =
			typeof content === "string"
				? content
				: Array.isArray(content)
					? content
						.map((part) => (part as { type?: unknown; text?: unknown })?.type === "text" ? String((part as { text?: unknown }).text ?? "") : "")
						.join(" ")
					: "";
		return !text.trim().startsWith("/");
	});
}

/** Return a name only; callers decide whether and when to update the session. */
export async function generateSessionName(
	pi: Pick<ExtensionAPI, "appendUsage">,
	registry: Pick<ExtensionContext["modelRegistry"], "streamSimple">,
	model: Model<any>,
	digest: TopicDigest,
	signal: AbortSignal,
	source: string,
): Promise<string | undefined> {
	const isReasoning = model.reasoning === true;
	const targetTokens = isReasoning ? MAX_REASONING_OUTPUT_TOKENS : MAX_OUTPUT_TOKENS;
	const budget = Math.max(1, Math.min(targetTokens, model.maxTokens ?? targetTokens));
	const alwaysReasoning = isReasoning && model.thinkingLevelMap?.off === null;
	const response = await completeCommand(
		pi, registry, model, buildRenamePrompt(digest), budget, signal, source,
		alwaysReasoning ? { reasoning: "minimal" } : undefined,
	);
	if (signal.aborted || response.stopReason === "aborted") return undefined;
	if (response.stopReason === "error") {
		throw new Error(`模型生成失败：${response.errorMessage ?? "无错误详情"}`);
	}
	if (response.stopReason === "length") {
		throw new Error("模型输出达到 token 上限，未能返回完整名字");
	}
	if (response.stopReason === "toolUse") {
		throw new Error("模型返回了工具调用而非会话名字");
	}
	const name = cleanSessionName(assistantText(response));
	if (!name) throw new Error("模型没有返回可用的名字");
	return name;
}

