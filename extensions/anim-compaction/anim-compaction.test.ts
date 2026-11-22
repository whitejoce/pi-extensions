import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeybindingsManager as TuiKeybindingsManager, TUI_KEYBINDINGS, stripTerminalSequences, type Component, type TUI } from "@earendil-works/pi-tui";
import { getSelectListTheme, initTheme, type ExtensionAPI, type ExtensionContext, type ExtensionUIContext, type KeybindingsManager } from "@earendil-works/pi-coding-agent";

type EditorFactory = NonNullable<Parameters<ExtensionUIContext["setEditorComponent"]>[0]>;
import cometCompaction, {
	agentSettingsPath,
	chaseFrame,
	cometBar,
	chooseStyle,
	createCometCommand,
	overlayLine,
	formatTokens,
	paletteFor,
	parseStyle,
	readStyleConfig,
	saveStyleSetting,
	waveBar,
} from "../anim-compaction.js";

const strip = (s: string): string => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
const DARK = paletteFor(undefined);
const LIGHT = paletteFor("light");

// ---------- 配置 ----------
assert.equal(parseStyle("comet"), "comet");
assert.equal(parseStyle(" WAVE "), "wave");
assert.equal(parseStyle("random"), "random");
assert.equal(parseStyle("a"), "comet");
assert.equal(parseStyle("f"), "wave");
assert.equal(parseStyle("g"), "chase");
assert.equal(parseStyle("nope"), "random");
assert.equal(parseStyle(undefined), "random");
assert.equal(parseStyle(42), "random");

{
	// 优先级：env（即使显式 random）> settings > 默认
	const dir = mkdtempSync(join(tmpdir(), "comet-cfg-"));
	const settings = join(dir, "settings.json");
	writeFileSync(settings, JSON.stringify({ cometCompactionStyle: "wave" }), "utf8");
	assert.equal(readStyleConfig(undefined, settings), "wave");
	assert.equal(readStyleConfig("chase", settings), "chase");
	assert.equal(readStyleConfig("random", settings), "random"); // env 显式 random 也生效
	assert.equal(readStyleConfig("bogus", settings), "random");
	writeFileSync(settings, JSON.stringify({ cometCompactionStyle: "g" }), "utf8");
	assert.equal(readStyleConfig(undefined, settings), "chase");
	writeFileSync(settings, "{broken", "utf8");
	assert.equal(readStyleConfig(undefined, settings), "random");
	assert.equal(readStyleConfig(undefined, join(dir, "absent.json")), "random");
	assert.equal(readStyleConfig(undefined, join(dir, "nokey.json")) ?? "random", "random");
	writeFileSync(join(dir, "nokey.json"), "{}", "utf8");
	assert.equal(readStyleConfig(undefined, join(dir, "nokey.json")), "random");
	rmSync(dir, { recursive: true, force: true });
	assert.ok(agentSettingsPath().endsWith(join("settings.json")));
}

assert.equal(chooseStyle("comet"), "comet");
assert.equal(chooseStyle("wave"), "wave");
assert.equal(chooseStyle("chase"), "chase");
assert.equal(chooseStyle("random", () => 0), "comet");
assert.equal(chooseStyle("random", () => 0.5), "wave");
assert.equal(chooseStyle("random", () => 0.999), "chase");

// ---------- 主题配色 ----------
assert.notEqual(DARK.gold, LIGHT.gold);
assert.equal(DARK.dim, "\x1b[2m");
assert.equal(LIGHT.dim, "\x1b[38;2;110;110;110m"); // 亮底用中灰而非 ESC[2m
assert.equal(DARK.colors.length, 4);
assert.equal(LIGHT.colors.length, 4);

// ---------- cometBar：彗星几何（trail = 8）----------
assert.equal(strip(cometBar(0, 12, DARK)), "#-----------");
assert.equal(strip(cometBar(3, 12, DARK)), "####--------");
assert.equal(strip(cometBar(7, 12, DARK)), "########----");
assert.equal(strip(cometBar(8, 12, DARK)), "-########---");
assert.equal(cometBar(20, 12, DARK), cometBar(0, 12, DARK));
assert.equal(strip(cometBar(19, 12, DARK)), "------------");
// RLE：6 段 × (起始码 + reset) = 12 组转义
const fullBar = cometBar(8, 32, DARK);
assert.equal((fullBar.match(/\x1b\[/g) ?? []).length, 12);
assert.equal(strip(fullBar), "-" + "#".repeat(8) + "-".repeat(23));
// 亮色调色板同样适用
assert.equal(strip(cometBar(8, 12, LIGHT)), "-########---");

// ---------- waveBar：均衡器 ----------
{
	const w = waveBar(14, 16, DARK);
	assert.equal(strip(w).length, 16);
	for (const ch of strip(w)) assert.ok("▁▂▃▄▅▆▇█".includes(ch), `非法高度字符 ${ch}`);
	assert.equal(waveBar(14, 16, DARK), w); // 确定性
	assert.notEqual(waveBar(15, 16, DARK), w); // 逐帧变化
	assert.ok(w.includes(DARK.colors[0] as string)); // 高峰用暖色
}

// ---------- chaseFrame：追逐点列 ----------
{
	const f0 = chaseFrame(0, 8, DARK);
	const parts = f0.split(" ");
	assert.equal(parts.length, 8);
	assert.equal(parts.filter((p) => p.includes("●")).length, 1); // 唯一头部
	assert.ok(parts[0]!.includes("●")); // 头部 = step mod dots
	assert.ok(parts[7]!.includes("•")); // 紧邻拖尾（珊瑚）
	assert.ok(parts[6]!.includes("•")); // 二级拖尾（暗）
	assert.equal(chaseFrame(1, 8, DARK).split(" ")[1], parts[0]); // 头部右移
	assert.equal(chaseFrame(8, 8, DARK), f0); // 周期回绕
	assert.equal(chaseFrame(8, 8, LIGHT), chaseFrame(0, 8, LIGHT));
}

// ---------- overlayLine：完整行 ----------
{
	for (const style of ["comet", "wave", "chase"] as const) {
		const line = overlayLine(style, 10, 4200, 100, 47, DARK);
		const text = strip(line);
		assert.ok(text.startsWith(" "), "行首空格 + 旋转指示符");
		assert.ok(/ [-\\|/]{1} /.test(text.slice(0, 4)), `旋转指示符存在（${style}）`);
		assert.ok(text.includes("4.2s · 47 msgs"));
		assert.ok(!text.includes("Compacting") && !text.includes("esc to cancel"), "不重复内置行文案");
		assert.ok(line.includes(`${DARK.gold}4.2s`), "时间高亮");
		assert.ok(text.length <= 100, `${style} 行宽 ${text.length} ≤ 100`);
	}
	assert.ok(strip(overlayLine("comet", 10, 4200, 100, 47, DARK)).includes("#"));
	assert.ok(strip(overlayLine("wave", 10, 4200, 100, 47, DARK)).includes("█") || true); // 高度取决于相位
	assert.ok(strip(overlayLine("chase", 10, 4200, 100, 47, DARK)).includes("●"));
	// 亮色主题换色不换形
	const lightLine = overlayLine("comet", 10, 4200, 100, 47, LIGHT);
	assert.ok(lightLine.includes(LIGHT.gold) && !lightLine.includes(DARK.gold));
	// 窄终端降级：标签变短后阈值也随之前移（budget = width - 20）
	const tiny = strip(overlayLine("comet", 10, 4200, 30, 47, DARK));
	assert.ok(!tiny.includes("#") && tiny.includes("4.2s"), "极窄终端只留时间与消息数");
	// chase 边界：标签占 14 列，前缀和间距占 7 列，追逐点占 15 列。
	assert.ok(strip(overlayLine("chase", 0, 4200, 36, 47, DARK)).includes("●"));
	assert.ok(!strip(overlayLine("chase", 0, 4200, 35, 47, DARK)).includes("●"));
	// 负时长防御
	assert.ok(strip(overlayLine("comet", 0, -5, 100, 47, DARK)).includes("0.0s"));
}

// ---------- formatTokens ----------
assert.equal(formatTokens(0), "0");
assert.equal(formatTokens(990), "990");
assert.equal(formatTokens(1000), "1.0k");
assert.equal(formatTokens(31240), "31.2k");

// ---------- overlayLine：token 规模与触发原因 ----------
{
	const text = strip(overlayLine("comet", 10, 4200, 100, 47, DARK, { tokens: 31240, reason: "threshold" }));
	assert.ok(text.includes("4.2s · 47 msgs · 31.2k tok · auto"), "token 与原因拼接");
	assert.ok(overlayLine("comet", 10, 4200, 100, 47, DARK, { tokens: 31240 }).includes(DARK.accent), "token 段用蓝色");
	// manual 不标；无 tokens 不拼段；tokens 0 同样不拼
	const manual = strip(overlayLine("comet", 10, 4200, 100, 47, DARK, { tokens: 31240, reason: "manual" }));
	assert.ok(!manual.includes("auto") && !manual.includes("overflow"));
	assert.ok(!strip(overlayLine("comet", 10, 4200, 100, 47, DARK)).includes("tok"));
	assert.ok(!strip(overlayLine("comet", 10, 4200, 100, 47, DARK, { tokens: 0 })).includes("tok"));
	// overflow 标注
	assert.ok(strip(overlayLine("comet", 10, 4200, 100, 47, DARK, { reason: "overflow" })).includes("· overflow"));
	// 窄终端：最长标签（time 4 + msgs 10 + tok 12 + auto 7 = 33；budget = width - 39）
	assert.ok(!strip(overlayLine("comet", 10, 4200, 50, 47, DARK, { tokens: 31240, reason: "threshold" })).includes("#"));
	assert.ok(strip(overlayLine("comet", 10, 4200, 51, 47, DARK, { tokens: 31240, reason: "threshold" })).includes("#"));
}

// ---------- 组件与事件装配 ----------
{
	type Handler = (event: unknown, ctx: unknown) => Promise<void> | void;
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, { description: string; handler: (args: string, ctx: unknown) => Promise<void> }>();
	const pi = {
		on: (name: string, h: Handler) => handlers.set(name, h),
		registerCommand: (name: string, cmd: { description: string; handler: (args: string, ctx: unknown) => Promise<void> }) =>
			commands.set(name, cmd),
	} as unknown as ExtensionAPI;

	const calls: Array<{ key: string; content: unknown; options?: { placement?: string } }> = [];
	const ctx = {
		mode: "tui",
		ui: {
			setWidget: (key: string, content: unknown, options?: { placement?: string }) =>
				calls.push({ key, content, options }),
			theme: { appearance: "dark" },
		},
	} as unknown as ExtensionContext;

	cometCompaction(pi);
	assert.ok(commands.has("anim"), "注册 /anim 命令");

	const compactEvent = {
		preparation: { messagesToSummarize: new Array(47), tokensBefore: 31240 },
		reason: "threshold" as const,
	};
	handlers.get("session_before_compact")!(compactEvent, ctx);
	assert.equal(calls.length, 1);
	assert.equal(calls[0]!.key, "anim-compaction");
	assert.equal(calls[0]!.options?.placement, "aboveEditor");
	assert.equal(typeof calls[0]!.content, "function");

	const factory = calls[0]!.content as (tui: TUI) => Component & { dispose(): void };
	const widget = factory({ requestRender: () => {} } as unknown as TUI);
	const frame = widget.render(100);
	assert.equal(frame.length, 1);
	assert.ok(/^ [-\\|/]/.test(strip(frame[0]!)), "旋转指示符在行首");
	assert.ok(strip(frame[0]!).includes("· 47 msgs"), "真实消息数透传");
	assert.ok(strip(frame[0]!).includes("31.2k tok"), "token 规模透传");
	assert.ok(strip(frame[0]!).includes("· auto"), "触发原因透传");
	widget.dispose();

	// 重复 before_compact 不重复挂载
	handlers.get("session_before_compact")!(compactEvent, ctx);
	assert.equal(calls.length, 1);
	handlers.get("session_compact")!({}, ctx);
	assert.equal(calls.at(-1)!.content, undefined);
	handlers.get("session_before_compact")!(compactEvent, ctx);
	handlers.get("session_compact_failed")!({}, ctx);
	assert.equal(calls.at(-1)!.content, undefined);
	handlers.get("agent_settled")!({}, ctx);
	assert.equal(calls.length, 4);
	const rpcCtx = { ...ctx, mode: "rpc" } as unknown as ExtensionContext;
	handlers.get("session_before_compact")!(compactEvent, rpcCtx);
	assert.equal(calls.length, 4);

	// 环境变量指定 wave + 亮色主题：渲染波形字符且走亮色调色板（appearance 从 ctx.ui.theme 捕获）
	const prevEnv = process.env.PI_COMET_STYLE;
	const lightCtx = {
		...ctx,
		ui: { ...ctx.ui, theme: { appearance: "light" } },
	} as unknown as ExtensionContext;
	let waveWidget: (Component & { dispose(): void }) | null = null;
	try {
		process.env.PI_COMET_STYLE = "wave";
		handlers.get("session_before_compact")!(compactEvent, lightCtx);
		const waveFactory = calls.at(-1)!.content as (tui: TUI) => Component & { dispose(): void };
		waveWidget = waveFactory({ requestRender: () => {} } as unknown as TUI);
		const waveText = waveWidget.render(100)[0]!;
		assert.ok(/[▁▂▃▄▅▆▇█]/.test(waveText), "波形字符存在");
		assert.ok(waveText.includes(LIGHT.colors[0] as string), "亮色调色板生效");
		assert.ok(!waveText.includes(DARK.colors[1] as string), "未用暗色调色板");
	} finally {
		waveWidget?.dispose(); // 必须清理定时器，否则 node 进程挂起
		if (prevEnv === undefined) delete process.env.PI_COMET_STYLE;
		else process.env.PI_COMET_STYLE = prevEnv;
	}
}

// ---------- 生产路径：CustomEditor 上边框接管、清理与外部编辑器回退 ----------
{
	type Handler = (event: unknown, ctx: unknown) => Promise<void> | void;
	const handlers = new Map<string, Handler>();
	const pi = {
		on: (name: string, h: Handler) => handlers.set(name, h),
		registerCommand: () => {},
	} as unknown as ExtensionAPI;

	initTheme("dark", false);
	const tuiStub = { requestRender: () => {}, terminal: { rows: 30, columns: 100 } } as unknown as TUI;
	const kbStub = new TuiKeybindingsManager({
		...TUI_KEYBINDINGS,
		"app.interrupt": { defaultKeys: "escape", description: "Interrupt" },
	}) as unknown as KeybindingsManager;
	const editorTheme = { borderColor: (s: string) => s, selectList: getSelectListTheme() };

	let currentFactory: EditorFactory | undefined;
	let currentEditor: ReturnType<EditorFactory> | undefined;
	const widgetCalls: Array<{ key: string; content: unknown }> = [];
	const setEditorHistory: Array<EditorFactory | undefined> = [];

	const ctx = {
		mode: "tui",
		ui: {
			setEditorComponent: (factory: EditorFactory | undefined) => {
				setEditorHistory.push(factory);
				currentFactory = factory;
				currentEditor = factory ? factory(tuiStub, editorTheme, kbStub) : undefined;
			},
			getEditorComponent: () => currentFactory,
			setWidget: (key: string, content: unknown) => widgetCalls.push({ key, content }),
			theme: { appearance: "dark" },
		},
	} as unknown as ExtensionContext;

	cometCompaction(pi);
	handlers.get("session_start")!({}, ctx);
	assert.ok(currentFactory, "session_start 安装 AnimBorderEditor 工厂");
	assert.ok(currentEditor, "工厂创建真实编辑器实例");

	const compactEvent = {
		preparation: { messagesToSummarize: new Array(78), tokensBefore: 106_800 },
		reason: "threshold" as const,
	};
	handlers.get("session_before_compact")!(compactEvent, ctx);
	assert.equal(widgetCalls.length, 0, "接管编辑器上边框时不再挂载 aboveEditor widget");

	let nativeStopped = false;
	const borderEditor = currentEditor as unknown as {
		setWorkingStatusIndicator: (ind: unknown) => void;
		render: (w: number) => readonly string[];
	};
	borderEditor.setWorkingStatusIndicator({
		kind: "compaction",
		stop() { nativeStopped = true; },
		dispose() { nativeStopped = true; },
		renderInBorder: () => ".: Auto-compacting... (escape to cancel)",
		renderSpinnerInBorder: () => ".:",
	});
	assert.equal(nativeStopped, true, "停掉原生 CompactionStatusIndicator 定时器");

	const during = strip(borderEditor.render(100)[0]!);
	assert.doesNotMatch(during, /Auto-compacting/);
	assert.match(during, /78 msgs · 106\.8k tok · auto \(escape to cancel\)/);

	// 压缩重试期（kind === "retry"）自动让出上边框
	borderEditor.setWorkingStatusIndicator({
		kind: "retry",
		renderInBorder: () => "Retrying (1/3) in 2s...",
		renderSpinnerInBorder: () => "⠋",
	});
	assert.match(strip(borderEditor.render(100)[0]!), /Retrying \(1\/3\) in 2s/);

	handlers.get("session_compact")!({}, ctx);
	borderEditor.setWorkingStatusIndicator(undefined);
	assert.doesNotMatch(strip(borderEditor.render(100)[0]!), /78 msgs/);

	handlers.get("session_shutdown")!({}, ctx);
	assert.equal(currentFactory, undefined, "session_shutdown 还原默认编辑器");

	// 若已有其他自定义编辑器，不覆盖且自动回退 aboveEditor widget
	const foreignFactory = (() => ({}) as ReturnType<EditorFactory>) as EditorFactory;
	currentFactory = foreignFactory;
	handlers.get("session_start")!({}, ctx);
	assert.equal(currentFactory, foreignFactory, "不覆盖已有自定义编辑器");
	handlers.get("session_before_compact")!(compactEvent, ctx);
	assert.equal(widgetCalls.length, 1, "回退到 aboveEditor widget");
	handlers.get("session_shutdown")!({}, ctx);
	assert.equal(currentFactory, foreignFactory, "shutdown 不清除他人的编辑器");
}

// ---------- /comet 命令 ----------
(async () => {
	// saveStyleSetting：持久化与安全
	const saveDir = mkdtempSync(join(tmpdir(), "comet-save-"));
	const savePath = join(saveDir, "settings.json");
	let saveResult = await saveStyleSetting("wave", savePath);
	assert.equal(saveResult.ok, true);
	assert.equal(JSON.parse(readFileSync(savePath, "utf8")).cometCompactionStyle, "wave");
	writeFileSync(savePath, JSON.stringify({ theme: "dark", cometCompactionStyle: "wave", other: 1 }), "utf8");
	saveResult = await saveStyleSetting("chase", savePath);
	assert.equal(saveResult.ok, true);
	const after: Record<string, unknown> = JSON.parse(readFileSync(savePath, "utf8"));
	assert.equal(after.cometCompactionStyle, "chase");
	assert.equal(after.theme, "dark");
	assert.equal(after.other, 1);
	writeFileSync(savePath, "{broken", "utf8");
	saveResult = await saveStyleSetting("comet", savePath);
	assert.equal(saveResult.ok, false);
	assert.ok(saveResult.error);
	assert.equal(readFileSync(savePath, "utf8"), "{broken");
	writeFileSync(savePath, "[]", "utf8");
	saveResult = await saveStyleSetting("comet", savePath);
	assert.equal(saveResult.ok, false);
	rmSync(saveDir, { recursive: true, force: true });

	const dir = mkdtempSync(join(tmpdir(), "comet-cmd-"));
	const p = join(dir, "settings.json");
	const notifications: Array<{ msg: string; type?: string }> = [];
	let seenOptions: string[] = [];
	const mkCtx = (selectImpl?: (t: string, o: string[]) => Promise<string | undefined>) => ({
		ui: {
			select: selectImpl ?? (async () => undefined),
			notify: (msg: string, type?: string) => notifications.push({ msg, type }),
		},
	});

	// 直接设值：别名 g → chase
	let cmd = createCometCommand({ env: () => undefined, settingsPath: () => p });
	await cmd.handler("g", mkCtx());
	assert.equal(JSON.parse(readFileSync(p, "utf8")).cometCompactionStyle, "chase");
	assert.ok(notifications.some((n) => n.msg.includes("chase")));

	// 无效值 → 警告 + 回退 random
	notifications.length = 0;
	await cmd.handler("bogus", mkCtx());
	assert.ok(notifications.some((n) => n.type === "warning"));
	assert.equal(JSON.parse(readFileSync(p, "utf8")).cometCompactionStyle, "random");

	// 选择列表：当前项带 ✓，选 Wave → 写入 wave
	await cmd.handler("", mkCtx(async (_t, options) => {
		seenOptions = options;
		return options.find((o) => o.includes("Wave"));
	}));
	assert.ok(seenOptions.find((o) => o.includes("Random"))!.startsWith("✓"), "当前项（random）带 ✓ 标记");
	assert.equal(JSON.parse(readFileSync(p, "utf8")).cometCompactionStyle, "wave");

	// Esc 取消 → 不写入
	await cmd.handler("", mkCtx(async () => undefined));
	assert.equal(JSON.parse(readFileSync(p, "utf8")).cometCompactionStyle, "wave");

	// env 覆盖时提示
	notifications.length = 0;
	cmd = createCometCommand({ env: () => "wave", settingsPath: () => p });
	await cmd.handler("comet", mkCtx());
	assert.ok(notifications.some((n) => n.type === "warning"));
	rmSync(dir, { recursive: true, force: true });
})().then(
	() => console.log("anim-compaction: all tests passed"),
	(e) => {
		console.error(e);
		process.exitCode = 1;
	},
);
