import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { FixedStyle } from "./settings.js";

const TRAIL = 8;
const MIN_BAR = 12;
const MAX_BAR = 16;
const COMPACT_BAR = 8;
const CHASE_DOTS = 8;
const ROT = ["-", "\\", "|", "/"] as const;
const LEVELS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;

export interface Palette {
	dim: string;
	gold: string;
	accent: string; // 标签内数字用（token 规模）：暗色取蓝，亮色取深蓝
	colors: readonly string[]; // 彗头 → 彗尾
	reset: string;
}

/** 暗色终端 = 原版亮色系；亮色终端 = 整体加深，暗淡改中灰 */
export function paletteFor(appearance: string | undefined): Palette {
	if (appearance === "light") {
		return {
			dim: "\x1b[38;2;110;110;110m",
			gold: "\x1b[38;2;168;118;16m",
			accent: "\x1b[38;2;28;102;140m",
			colors: [
				"\x1b[38;2;168;118;16m", // 琥珀
				"\x1b[38;2;190;74;56m", // 砖红
				"\x1b[38;2;28;102;140m", // 深蓝
				"\x1b[38;2;18;111;120m", // 深青
			],
			reset: "\x1b[0m",
		};
	}
	return {
		dim: "\x1b[2m",
		gold: "\x1b[38;2;241;190;88m",
		accent: "\x1b[38;2;77;154;191m",
		colors: [
			"\x1b[38;2;241;190;88m", // gold
			"\x1b[38;2;240;144;130m", // coral
			"\x1b[38;2;77;154;191m", // blue
			"\x1b[38;2;131;204;210m", // turquoise
		],
		reset: "\x1b[0m",
	};
}

/** 彗星条：游程编码合并同色转义段；周期 width + trail 无缝回绕 */
export function cometBar(step: number, width: number, pal: Palette): string {
	const cycle = width + TRAIL;
	const head = ((step % cycle) + cycle) % cycle;
	const segOf = (age: number): string =>
		age >= 0 && age < TRAIL ? (pal.colors[Math.min(Math.floor(age / 2), 3)] as string) : pal.dim;
	let bar = "";
	let i = 0;
	while (i < width) {
		const seg = segOf(head - i);
		const ch = seg === pal.dim ? "-" : "#";
		let n = 1;
		while (i + n < width && segOf(head - (i + n)) === seg) n++;
		bar += seg + ch.repeat(n) + pal.reset;
		i += n;
	}
	return bar;
}

/** 均衡器波形：高度沿三角波起伏并向右传播，越高越暖 */
export function waveBar(step: number, width: number, pal: Palette): string {
	const cells: string[] = [];
	for (let i = 0; i < width; i++) {
		const phase = (((step + i * 2) % 14) + 14) % 14;
		const h = phase < 7 ? phase : 13 - phase;
		cells.push((pal.colors[3 - Math.floor(h / 2)] as string) + LEVELS[h] + pal.reset);
	}
	return cells.join("");
}

/** 追逐点列：金色头部每帧右移一格，拖尾渐隐（珊瑚 • → 暗 • → 暗 ·） */
export function chaseFrame(step: number, dots: number, pal: Palette): string {
	const parts: string[] = [];
	for (let i = 0; i < dots; i++) {
		const age = (((step - i) % dots) + dots) % dots;
		if (age === 0) parts.push(`${pal.gold}●${pal.reset}`);
		else if (age === 1) parts.push(`${pal.colors[1]}•${pal.reset}`);
		else if (age === 2) parts.push(`${pal.dim}•${pal.reset}`);
		else parts.push(`${pal.dim}·${pal.reset}`);
	}
	return parts.join(" ");
}

/** 压缩附加信息：token 规模与触发原因（manual 不显示原因段） */
export interface CompactionInfo {
	tokens?: number;
	reason?: "manual" | "threshold" | "overflow";
}

/** token 数格式化：31240 → "31.2k"，990 → "990" */
export function formatTokens(n: number): string {
	return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`;
}

function fitLine(line: string, width: number, pal: Palette): string {
	const clipped = truncateToWidth(line, Math.max(0, Math.floor(width)), "");
	return clipped.endsWith(pal.reset) ? clipped : `${clipped}${pal.reset}`;
}

/** 完整行（widget 兜底用）：旋转指示符 + 动画 + 标签 */
export function overlayLine(
	style: FixedStyle,
	step: number,
	elapsedMs: number,
	width: number,
	msgCount: number,
	pal: Palette,
	info?: CompactionInfo,
): string {
	const time = `${(Math.max(0, elapsedMs) / 1000).toFixed(1)}s`;
	const tokSeg = info?.tokens !== undefined && info.tokens > 0 ? ` · ${formatTokens(info.tokens)} tok` : "";
	const reasonSeg = info?.reason === "threshold" ? " · auto" : info?.reason === "overflow" ? " · overflow" : "";
	const label =
		`${pal.gold}${time}${pal.reset}${pal.dim} · ${msgCount} msgs` +
		`${tokSeg ? `${pal.reset}${pal.accent}${tokSeg}` : ""}` +
		`${reasonSeg ? `${pal.reset}${pal.dim}${reasonSeg}` : ""}${pal.reset}`;
	const rot = ROT[((step % ROT.length) + ROT.length) % ROT.length] as string;
	const labelVisible = time.length + ` · ${msgCount} msgs`.length + tokSeg.length + reasonSeg.length;
	const pad = style === "chase" ? 3 : 2;
	const budget = width - labelVisible - 4 - pad;
	if (budget < (style === "chase" ? CHASE_DOTS * 2 - 1 : MIN_BAR)) {
		return fitLine(` ${rot}  ${label}`, width, pal);
	}
	const anim =
		style === "wave"
			? waveBar(step, Math.min(MAX_BAR, budget), pal)
			: style === "chase"
				? chaseFrame(step, CHASE_DOTS, pal)
				: cometBar(step, Math.min(MAX_BAR, budget), pal);
	return fitLine(` ${rot}  ${anim}${" ".repeat(pad)}${label}`, width, pal);
}

export interface CompactionBorderState {
	active: boolean;
	style: FixedStyle;
	step: number;
	elapsedMs: number;
	msgCount: number;
	info: CompactionInfo;
	appearance?: string;
	cancelKey?: string;
}

function animSegment(style: FixedStyle, step: number, barWidth: number, dots: number, pal: Palette): string {
	if (style === "wave") return waveBar(step, barWidth, pal);
	if (style === "chase") return chaseFrame(step, dots, pal);
	return cometBar(step, barWidth, pal);
}

/** Build the status snippet placed inside the editor's top border. */
export function buildBorderStatus(state: CompactionBorderState, maxWidth: number): string {
	if (maxWidth <= 0) return "";
	const pal = paletteFor(state.appearance);
	const rot = ROT[((state.step % ROT.length) + ROT.length) % ROT.length] as string;
	const time = `${(Math.max(0, state.elapsedMs) / 1000).toFixed(1)}s`;
	const tokSeg = state.info.tokens !== undefined && state.info.tokens > 0 ? ` · ${formatTokens(state.info.tokens)} tok` : "";
	const reasonSeg = state.info.reason === "threshold" ? " · auto" : state.info.reason === "overflow" ? " · overflow" : "";
	const cancelText = state.cancelKey ? ` (${state.cancelKey} to cancel)` : "";

	const fullLabel =
		`${pal.gold}${time}${pal.reset}${pal.dim} · ${state.msgCount} msgs` +
		`${tokSeg ? `${pal.reset}${pal.accent}${tokSeg}` : ""}` +
		`${reasonSeg ? `${pal.reset}${pal.dim}${reasonSeg}` : ""}${pal.reset}`;
	const fullLabelWidth = time.length + ` · ${state.msgCount} msgs`.length + tokSeg.length + reasonSeg.length;

	const tryWithLabel = (label: string, labelW: number, minBar: number, dots: number): string | undefined => {
		const fixedPrefix = `${rot}  `;
		const gap = state.style === "chase" ? 3 : 2;
		const animMin = state.style === "chase" ? dots * 2 - 1 : minBar;
		const animBudget = maxWidth - 3 - gap - labelW;
		if (animBudget < animMin) return undefined;
		const anim = animSegment(state.style, state.step, Math.min(MAX_BAR, animBudget), dots, pal);
		return `${fixedPrefix}${anim}${" ".repeat(gap)}${label}`;
	};

	if (cancelText) {
		const withCancel = `${fullLabel}${pal.dim}${cancelText}${pal.reset}`;
		const candidate = tryWithLabel(withCancel, fullLabelWidth + cancelText.length, MIN_BAR, CHASE_DOTS);
		if (candidate) return fitLine(candidate, maxWidth, pal);
	}

	const fullAnim = tryWithLabel(fullLabel, fullLabelWidth, MIN_BAR, CHASE_DOTS);
	if (fullAnim) return fitLine(fullAnim, maxWidth, pal);

	const compactFull = tryWithLabel(fullLabel, fullLabelWidth, COMPACT_BAR, 4);
	if (compactFull) return fitLine(compactFull, maxWidth, pal);

	const msgsLabel = `${pal.gold}${time}${pal.reset}${pal.dim} · ${state.msgCount} msgs${pal.reset}`;
	const msgsWidth = time.length + ` · ${state.msgCount} msgs`.length;
	const compactMsgs = tryWithLabel(msgsLabel, msgsWidth, COMPACT_BAR, 4);
	if (compactMsgs) return fitLine(compactMsgs, maxWidth, pal);

	if (3 + msgsWidth <= maxWidth) return fitLine(`${rot}  ${msgsLabel}`, maxWidth, pal);

	const shortText = `${rot}  ${pal.gold}${time}${pal.reset}${pal.dim}${cancelText}${pal.reset}`;
	if (3 + time.length + cancelText.length <= maxWidth) return fitLine(shortText, maxWidth, pal);

	const spinnerAndTime = `${rot} ${pal.gold}${time}${pal.reset}`;
	if (2 + time.length <= maxWidth) return fitLine(spinnerAndTime, maxWidth, pal);

	return fitLine(`${pal.gold}${rot}${pal.reset}`, maxWidth, pal);
}

/** Compose the editor's top border line, mirroring CustomEditor's border geometry and `↑ N more` overflow badge. */
export function renderEmbeddedBorderLine(
	borderColor: (text: string) => string,
	state: CompactionBorderState,
	width: number,
	hiddenLineCount: number,
): string {
	if (width <= 0) return "";
	const overflowLabel = hiddenLineCount > 0 ? ` ↑ ${hiddenLineCount} more ` : undefined;
	const overflowLabelWidth = overflowLabel ? visibleWidth(overflowLabel) : 0;
	const overflowStart = Math.floor((width - overflowLabelWidth) / 2);

	const overflowBudget = overflowLabel ? overflowStart - 5 : width - 5;
	let status = buildBorderStatus(state, Math.max(1, overflowLabel && overflowBudget >= 1 ? overflowBudget : width - 5));
	let statusWidth = visibleWidth(status);

	const canFitOverflow = () =>
		overflowLabel !== undefined && overflowLabelWidth + 2 <= width && overflowStart - (3 + statusWidth + 1) >= 1;

	if (overflowLabel && !canFitOverflow()) {
		const pal = paletteFor(state.appearance);
		const rot = ROT[((state.step % ROT.length) + ROT.length) % ROT.length] as string;
		status = `${pal.gold}${rot}${pal.reset}`;
		statusWidth = visibleWidth(status);
	}

	if (canFitOverflow()) {
		const leftBlockWidth = 3 + statusWidth + 1;
		return (
			borderColor("── ") +
			status +
			borderColor(
				` ${"─".repeat(overflowStart - leftBlockWidth)}${overflowLabel}${"─".repeat(width - overflowStart - overflowLabelWidth)}`,
			)
		);
	}

	if (width >= statusWidth + 5) {
		return borderColor("── ") + status + borderColor(` ${"─".repeat(width - statusWidth - 4)}`);
	}

	status = buildBorderStatus(state, Math.max(1, width - 2));
	statusWidth = visibleWidth(status);
	const prefixWidth = Math.min(3, Math.max(0, width - statusWidth));
	return (
		borderColor("─".repeat(prefixWidth)) +
		status +
		borderColor("─".repeat(Math.max(0, width - prefixWidth - statusWidth)))
	);
}
