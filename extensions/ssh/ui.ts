import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, Input, renderFakeCursor, truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import type { AuthPromptRequest, ConfirmHostKeyFn, PromptAuthFn } from "./transport.js";

export class MaskedSecretDialog implements Component {
	private readonly input = new Input();
	private _focused = false;
	private readonly title: string;
	private readonly description?: string;
	private readonly theme: Theme;
	private readonly tui: TUI;
	private readonly signal?: AbortSignal;
	private readonly onAbort?: () => void;
	private finished = false;

	constructor(
		title: string,
		description: string | undefined,
		theme: Theme,
		tui: TUI,
		done: (value: string | undefined) => void,
		signal?: AbortSignal,
	) {
		this.title = title;
		this.description = description;
		this.theme = theme;
		this.tui = tui;
		this.signal = signal;

		const finish = (val: string | undefined) => {
			if (this.finished) return;
			this.finished = true;
			this.cleanupSignal();
			done(val);
		};

		this.input.onSubmit = (val) => finish(val);
		this.input.onEscape = () => finish(undefined);

		if (signal) {
			if (signal.aborted) {
				queueMicrotask(() => finish(undefined));
			} else {
				this.onAbort = () => finish(undefined);
				signal.addEventListener("abort", this.onAbort, { once: true });
			}
		}
	}

	private cleanupSignal(): void {
		if (this.signal && this.onAbort) {
			this.signal.removeEventListener("abort", this.onAbort);
		}
	}

	dispose(): void {
		this.cleanupSignal();
	}

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		this._focused = value;
		this.input.focused = value;
	}

	handleInput(data: string): void {
		this.input.handleInput(data);
		this.tui.requestRender();
	}

	invalidate(): void {
		this.input.invalidate();
	}

	render(width: number): string[] {
		const safeWidth = Math.max(10, width);
		const rule = this.theme.fg("dim", "─".repeat(safeWidth));
		const lines: string[] = [rule, ""];

		lines.push(` ${this.theme.fg("accent", this.theme.bold(truncateToWidth(this.title, safeWidth - 2, "…")))}`);

		if (this.description) {
			for (const descLine of this.description.split(/\r?\n/)) {
				lines.push(` ${this.theme.fg("muted", truncateToWidth(descLine, safeWidth - 2, "…"))}`);
			}
		}

		lines.push("");

		const raw = this.input.getValue();
		const charCount = [...raw].length;
		const promptPrefix = " > ";
		const avail = Math.max(4, safeWidth - promptPrefix.length - 1);
		const masked = charCount > avail ? "•".repeat(avail) : "•".repeat(charCount);
		const marker = this._focused ? CURSOR_MARKER : "";
		const cursorChar = renderFakeCursor(" ");
		const inputDisplay =
			charCount === 0
				? `${promptPrefix}${marker}${cursorChar}${this.theme.fg("dim", "(hidden input)")}`
				: `${promptPrefix}${masked}${marker}${cursorChar}`;

		lines.push(truncateToWidth(inputDisplay, safeWidth, ""));
		lines.push("");
		lines.push(` ${this.theme.fg("dim", "enter submit  •  esc cancel")}`);
		lines.push(rule);
		return lines;
	}
}

export function createHostKeyConfirmer(ctx: ExtensionContext): ConfirmHostKeyFn | undefined {
	if (!ctx.hasUI) return undefined;
	return async (info) => {
		if (info.signal?.aborted) return false;
		return ctx.ui.confirm(
			"Verify SSH Host Key",
			`Authenticity of host '${info.alias}' (${info.hostname}:${info.port}) cannot be established.\n` +
				`${info.keyType} key fingerprint is ${info.fingerprint}.\n` +
				`Trust this host and add it to known_hosts?`,
			{ ...(info.signal ? { signal: info.signal } : {}), blockedKind: "permission" },
		);
	};
}

export function createAuthPrompter(ctx: ExtensionContext): PromptAuthFn | undefined {
	if (!ctx.hasUI) return undefined;
	return async (request: AuthPromptRequest): Promise<string | undefined> => {
		if (request.signal?.aborted) return undefined;
		const title = request.prompt;
		if (request.echo || typeof ctx.ui.custom !== "function") {
			return ctx.ui.input(title, request.description, {
				...(request.signal ? { signal: request.signal } : {}),
				blockedKind: "auth",
			});
		}

		return ctx.ui.custom<string | undefined>(
			(tui, theme, _keybindings, done) =>
				new MaskedSecretDialog(title, request.description, theme, tui, done, request.signal),
			{
				blocked: {
					kind: "auth",
					message: `Waiting for SSH authentication (${request.alias})`,
				},
			},
		);
	};
}
