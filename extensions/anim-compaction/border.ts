import { CustomEditor, type CustomEditorOptions, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { EditorTheme, TUI } from "@earendil-works/pi-tui";
import { renderEmbeddedBorderLine, type CompactionBorderState } from "./render.js";

export type EmbeddedIndicator = Parameters<CustomEditor["setWorkingStatusIndicator"]>[0];

/**
 * CustomEditor subclass that replaces Pi's built-in `CompactionStatusIndicator`
 * inside the editor top border while preserving non-compaction indicators
 * (`working`, `retry`, `branchSummary`) and all CustomEditor behavior.
 */
export class AnimBorderEditor extends CustomEditor {
	private currentIndicator: EmbeddedIndicator;
	private compactionState: CompactionBorderState = {
		active: false,
		style: "comet",
		step: 0,
		elapsedMs: 0,
		msgCount: 0,
		info: {},
	};

	constructor(
		tui: TUI,
		theme: EditorTheme,
		keybindings: KeybindingsManager,
		options?: CustomEditorOptions,
	) {
		super(tui, theme, keybindings, { ...options, embedWorkingStatus: true });
	}

	setCompactionState(next: CompactionBorderState): void {
		this.compactionState = next;
		if (next.active && this.currentIndicator?.kind === "compaction") {
			(this.currentIndicator as unknown as { stop?: () => void }).stop?.();
		}
	}

	override setWorkingStatusIndicator(indicator: EmbeddedIndicator): void {
		this.currentIndicator = indicator;
		if (this.compactionState.active && indicator?.kind === "compaction") {
			// Stop Pi's built-in 80ms Loader timer so only anim-compaction drives redraws.
			(indicator as unknown as { stop?: () => void }).stop?.();
		}
		super.setWorkingStatusIndicator(indicator);
	}

	override renderTopBorder(width: number, hiddenLineCount: number): string {
		const replaceBuiltin =
			this.compactionState.active &&
			(!this.currentIndicator || this.currentIndicator.kind === "compaction");
		if (!replaceBuiltin || width <= 0) {
			return super.renderTopBorder(width, hiddenLineCount);
		}
		return renderEmbeddedBorderLine(this.borderColor, this.compactionState, width, hiddenLineCount);
	}
}
