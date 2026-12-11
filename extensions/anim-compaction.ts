/**
 * anim-compaction.ts — 压缩期间的加载动画（彗星 / 均衡器 / 追逐点，可配置）
 *
 * 触发：session_before_compact（手动 /compact、阈值自动、溢出恢复）
 * 位置：优先通过 CustomEditor 子类（embedWorkingStatus: true）接管编辑器上边框，
 *       直接替换原生的 `CompactionStatusIndicator`（并停掉其 80ms 空转定时器）；
 *       若已有其他自定义编辑器，则回退到 `aboveEditor` widget。
 * 收尾：session_compact / session_compact_failed；agent_settled、session_start 与 session_shutdown 兜底
 *
 * 切换方式：/anim 命令 —— 不带参数弹出选择列表，带参数直接设值；选择后持久化写回
 * settings.json（保留其他键，损坏时拒绝写入）。也可直接改 settings.json。
 *
 * 动画样式（配置 cometCompactionStyle，或环境变量 PI_COMET_STYLE 覆盖）：
 *   "random"（默认）— 每次压缩随机选一种
 *   "comet"  / "a" — 16 格彗星条（金→珊瑚→蓝→青拖尾）
 *   "wave"   / "f" — 均衡器波形（▁▂▃▄▅▆▇ 起伏右移，越高越暖）
 *   "chase"  / "g" — 8 点追逐（金色头部 + 渐隐拖尾）
 */

import type { ExtensionAPI, ExtensionContext, ExtensionUIContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";

type EditorFactory = NonNullable<Parameters<ExtensionUIContext["setEditorComponent"]>[0]>;
import { performance } from "node:perf_hooks";
import { AnimBorderEditor } from "./anim-compaction/border.js";
import {
	overlayLine,
	paletteFor,
	type CompactionInfo,
} from "./anim-compaction/render.js";
import {
	agentSettingsPath,
	chooseStyle,
	parseStyle,
	readStyleConfig,
	saveStyleSetting,
	type AnimStyle,
	type FixedStyle,
} from "./anim-compaction/settings.js";

export {
	chaseFrame,
	cometBar,
	formatTokens,
	overlayLine,
	paletteFor,
	waveBar,
	type CompactionBorderState,
	type CompactionInfo,
	type Palette,
} from "./anim-compaction/render.js";
export {
	agentSettingsPath,
	chooseStyle,
	parseStyle,
	readStyleConfig,
	saveStyleSetting,
	type AnimStyle,
	type FixedStyle,
} from "./anim-compaction/settings.js";

const WIDGET_KEY = "anim-compaction";
const TICK_MS = 50;

// ---------- 兜底 widget 组件（当已有其他自定义编辑器时使用） ----------

class CometWidget implements Component {
	private readonly tui: TUI;
	private readonly appearance: string | undefined;
	private readonly style: FixedStyle;
	private readonly msgCount: number;
	private readonly info: CompactionInfo;
	private step = 0;
	private timer: ReturnType<typeof setInterval> | null = null;
	private readonly startedAt = performance.now();

	constructor(tui: TUI, appearance: string | undefined, style: FixedStyle, msgCount: number, info: CompactionInfo) {
		this.tui = tui;
		this.appearance = appearance;
		this.style = style;
		this.msgCount = msgCount;
		this.info = info;
		this.timer = setInterval(() => {
			try {
				this.step++;
				this.tui.requestRender();
			} catch {
				this.dispose();
			}
		}, TICK_MS);
		this.timer.unref?.();
	}

	render(width: number): string[] {
		return [
			overlayLine(
				this.style,
				this.step,
				performance.now() - this.startedAt,
				width,
				this.msgCount,
				paletteFor(this.appearance),
				this.info,
			),
		];
	}

	invalidate(): void {}

	dispose(): void {
		if (this.timer !== null) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}
}

// ---------- /anim 命令：选择列表 / 直接设值，持久化到 settings.json ----------

type MinimalCmdCtx = { ui: Pick<ExtensionUIContext, "select" | "notify"> };

const STYLE_MENU: readonly { value: AnimStyle; label: string }[] = [
	{ value: "random", label: "Random — 每次压缩随机换一种" },
	{ value: "comet", label: "Comet — 彗星  ----######" },
	{ value: "wave", label: "Wave — 均衡器  ▁▃▅▇▆▄▂" },
	{ value: "chase", label: "Chase — 追逐  ● • • · · ·" },
];

/** 命令工厂（env/路径可注入便于测试）：/anim [random|comet|wave|chase]，无参数弹选择列表 */
export function createCometCommand(
	inject: { env?: () => string | undefined; settingsPath?: () => string } = {},
): { description: string; handler: (args: string, ctx: MinimalCmdCtx) => Promise<void> } {
	const env = inject.env ?? (() => process.env.PI_COMET_STYLE);
	const settingsPath = inject.settingsPath ?? agentSettingsPath;
	return {
		description: "压缩动画样式：/anim [random|comet|wave|chase]，不带参数弹选择列表",
		handler: async (args: string, ctx: MinimalCmdCtx) => {
			if ((env() ?? "").trim() !== "") {
				ctx.ui.notify(`环境变量 PI_COMET_STYLE=${env()} 覆盖中，写入 settings 不生效`, "warning");
			}
			let picked: AnimStyle | undefined;
			if (args.trim() !== "") {
				const v = args.trim().toLowerCase();
				picked = parseStyle(v);
				if (!["random", "comet", "wave", "chase", "a", "f", "g"].includes(v)) {
					ctx.ui.notify(`无效样式 "${args.trim()}"，已回退 ${picked}`, "warning");
				}
			} else {
				const current = readStyleConfig(env(), settingsPath());
				const options = STYLE_MENU.map((s) => `${s.value === current ? "✓ " : "  "}${s.label}`);
				const choice = await ctx.ui.select("压缩动画样式", options);
				if (choice === undefined) return; // Esc 取消
				picked = STYLE_MENU[options.indexOf(choice)]?.value ?? "random";
			}
			const result = await saveStyleSetting(picked, settingsPath());
			if (!result.ok) {
				ctx.ui.notify(result.error ?? "写入失败", "error");
				return;
			}
			ctx.ui.notify(`压缩动画已设为：${picked}`, "info");
		},
	};
}

function interruptKeyLabel(keybindings: KeybindingsManager | undefined): string {
	const keys = keybindings?.getKeys("app.interrupt") ?? [];
	if (keys.length === 0) return "esc";
	return keys
		.map((k) =>
			k
				.split("+")
				.map((part) => (process.platform === "darwin" && part.toLowerCase() === "alt" ? "option" : part))
				.join("+"),
		)
		.join("/");
}

export default function (pi: ExtensionAPI) {
	let shown = false;
	let widgetShown = false;
	let installedFactory: EditorFactory | undefined;
	let installedEditor: AnimBorderEditor | undefined;
	let installedTui: TUI | undefined;
	let installedKeybindings: KeybindingsManager | undefined;
	let borderTimer: ReturnType<typeof setInterval> | null = null;
	let activeCtx: ExtensionContext | undefined;
	let activeStyle: FixedStyle = "comet";
	let activeMsgCount = 0;
	let activeInfo: CompactionInfo = {};
	let activeStep = 0;
	let activeStartedAt = 0;

	pi.registerCommand("anim", createCometCommand());

	const syncBorder = () => {
		if (!installedEditor) return;
		installedEditor.setCompactionState({
			active: shown && !widgetShown,
			style: activeStyle,
			step: activeStep,
			elapsedMs: shown ? performance.now() - activeStartedAt : 0,
			msgCount: activeMsgCount,
			info: activeInfo,
			appearance: activeCtx?.ui.theme?.appearance,
			cancelKey: interruptKeyLabel(installedKeybindings),
		});
	};

	const ensureEditorInstalled = (ctx: ExtensionContext) => {
		if (ctx.mode !== "tui") return;
		if (typeof ctx.ui.setEditorComponent !== "function" || typeof ctx.ui.getEditorComponent !== "function") return;
		if (installedFactory && ctx.ui.getEditorComponent() === installedFactory) return;
		if (ctx.ui.getEditorComponent() !== undefined) return;
		const factory: EditorFactory = (tui, editorTheme, keybindings) => {
			const editor = new AnimBorderEditor(tui, editorTheme, keybindings);
			installedEditor = editor;
			installedTui = tui;
			installedKeybindings = keybindings;
			syncBorder();
			return editor;
		};
		installedFactory = factory;
		ctx.ui.setEditorComponent(factory);
	};

	const clearBorderTimer = () => {
		if (borderTimer !== null) {
			clearInterval(borderTimer);
			borderTimer = null;
		}
	};

	const start = (ctx: ExtensionContext, msgCount: number, info: CompactionInfo) => {
		if (ctx.mode !== "tui" || shown) return;
		shown = true;
		activeCtx = ctx;
		const configured = readStyleConfig(process.env.PI_COMET_STYLE, agentSettingsPath());
		activeStyle = chooseStyle(configured);
		activeMsgCount = msgCount;
		activeInfo = info;
		activeStep = 0;
		activeStartedAt = performance.now();

		const usingBorder =
			installedFactory !== undefined &&
			installedEditor !== undefined &&
			installedTui !== undefined &&
			ctx.ui.getEditorComponent?.() === installedFactory;

		if (usingBorder) {
			widgetShown = false;
			syncBorder();
			installedTui!.requestRender();
			borderTimer = setInterval(() => {
				try {
					activeStep++;
					syncBorder();
					installedTui?.requestRender();
				} catch {
					clearBorderTimer();
				}
			}, TICK_MS);
			borderTimer.unref?.();
			return;
		}

		// 若有其他自定义编辑器占用了槽位或缺少编辑器接口，回退到 aboveEditor widget。
		widgetShown = true;
		const style = activeStyle;
		const appearance = ctx.ui.theme?.appearance;
		ctx.ui.setWidget(
			WIDGET_KEY,
			(tui: TUI) => new CometWidget(tui, appearance, style, msgCount, info),
			{ placement: "aboveEditor" },
		);
	};

	const stop = (ctx: ExtensionContext) => {
		if (!shown) return;
		shown = false;
		clearBorderTimer();
		if (widgetShown) {
			widgetShown = false;
			ctx.ui.setWidget(WIDGET_KEY, undefined);
		}
		if (installedEditor) {
			syncBorder();
			installedTui?.requestRender();
		}
	};

	pi.on("session_start", async (_event, ctx) => {
		activeCtx = ctx;
		stop(ctx);
		ensureEditorInstalled(ctx);
	});
	pi.on("session_before_compact", async (event, ctx) => {
		const prep = event.preparation;
		start(ctx, prep?.messagesToSummarize?.length ?? 0, {
			tokens: prep?.tokensBefore,
			reason: event.reason,
		});
	});
	pi.on("session_compact", async (_event, ctx) => stop(ctx));
	pi.on("session_compact_failed", async (_event, ctx) => stop(ctx));
	// 安全网：其他扩展取消压缩时（两个结束事件都不发）由 agent 收束兜底
	pi.on("agent_settled", async (_event, ctx) => stop(ctx));
	pi.on("session_shutdown", async (_event, ctx) => {
		stop(ctx);
		if (installedFactory && ctx.mode === "tui" && ctx.ui.getEditorComponent?.() === installedFactory) {
			ctx.ui.setEditorComponent(undefined);
		}
		installedFactory = undefined;
		installedEditor = undefined;
		installedTui = undefined;
		installedKeybindings = undefined;
		activeCtx = undefined;
	});
}
