import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_CALL_OUTPUT_LIMIT = 8 * 1024; // 8 KiB
export const DEFAULT_TURN_OUTPUT_LIMIT = 32 * 1024; // 32 KiB
const MIN_TRUNCATED_SLICE_BYTES = 512;

// Matches ANSI CSI, OSC, DCS, and 2-byte escape sequences.
const ANSI_ESCAPE_RE =
	// eslint-disable-next-line no-control-regex
	/\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|P[^\x1B]*\x1B\\|[@-Z\\-_])/g;

/**
 * Strip ANSI escape sequences and normalize line endings for clean LLM context.
 */
export function stripAnsi(input: string): string {
	if (!input) return "";
	let text = input.replace(ANSI_ESCAPE_RE, "");
	// Normalize CRLF -> LF, and handle bare CR (progress bars) by keeping the last segment per line.
	text = text.replace(/\r\n/g, "\n");
	if (text.includes("\r")) {
		text = text
			.split("\n")
			.map((line) => {
				if (!line.includes("\r")) return line;
				const parts = line.split("\r");
				for (let i = parts.length - 1; i >= 0; i--) {
					if (parts[i].length > 0) return parts[i];
				}
				return "";
			})
			.join("\n");
	}
	// Strip remaining non-printable control chars except \t and \n.
	// eslint-disable-next-line no-control-regex
	return text.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
}

function countLines(text: string): number {
	if (!text) return 0;
	let count = 1;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) count++;
	}
	if (text.endsWith("\n")) count--;
	return Math.max(count, 1);
}

/**
 * Slice a UTF-8 string from the start up to `maxBytes` without splitting multibyte characters.
 * Prefers breaking on a newline if one exists in the second half of the slice.
 */
function sliceHeadUtf8(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;

	let end = maxBytes;
	// Back up past UTF-8 continuation bytes (10xxxxxx) so we land on a character boundary.
	while (end > 0 && (buf[end] & 0xc0) === 0x80) {
		end--;
	}
	let sliced = buf.subarray(0, end).toString("utf8");
	const lastNewline = sliced.lastIndexOf("\n");
	if (lastNewline > sliced.length * 0.4) {
		sliced = sliced.slice(0, lastNewline);
	}
	return sliced;
}

/**
 * Slice a UTF-8 string from the end up to `maxBytes` without splitting multibyte characters.
 * Prefers breaking on a newline if one exists in the first half of the slice.
 */
function sliceTailUtf8(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;

	let start = buf.length - maxBytes;
	// Advance past UTF-8 continuation bytes (10xxxxxx) so we land on a character boundary.
	while (start < buf.length && (buf[start] & 0xc0) === 0x80) {
		start++;
	}
	let sliced = buf.subarray(start).toString("utf8");
	const firstNewline = sliced.indexOf("\n");
	if (firstNewline !== -1 && firstNewline < sliced.length * 0.5) {
		sliced = sliced.slice(firstNewline + 1);
	}
	return sliced;
}

export interface StoredOutputMeta {
	id: string;
	path: string;
	bytes: number;
	lines: number;
	host: string;
	command: string;
	createdAt: number;
}

export interface ProcessedOutput {
	output: string;
	truncated: boolean;
	turnBudgetExhausted: boolean;
	bytes: number;
	lines: number;
	outputId?: string;
	outputPath?: string;
}

export interface OutputPage {
	outputId: string;
	outputPath: string;
	host: string;
	command: string;
	totalLines: number;
	totalBytes: number;
	startLine: number;
	endLine: number;
	hasMore: boolean;
	truncated: boolean;
	content: string;
}

export interface OutputStoreOptions {
	callLimitBytes?: number;
	turnLimitBytes?: number;
	tempRootDir?: string;
}

export class OutputStore {
	private callLimitBytes: number;
	private turnLimitBytes: number;
	private turnBytesUsed = 0;
	private seq = 0;
	private tempDir: string | null = null;
	private readonly tempRootDir: string;
	private readonly records = new Map<string, StoredOutputMeta>();

	constructor(options: OutputStoreOptions = {}) {
		this.callLimitBytes = options.callLimitBytes ?? DEFAULT_CALL_OUTPUT_LIMIT;
		this.turnLimitBytes = options.turnLimitBytes ?? DEFAULT_TURN_OUTPUT_LIMIT;
		this.tempRootDir = options.tempRootDir ?? os.tmpdir();
	}

	setLimits(options: { callLimitBytes?: number; turnLimitBytes?: number }): void {
		if (options.callLimitBytes !== undefined && options.callLimitBytes > 0) {
			this.callLimitBytes = options.callLimitBytes;
		}
		if (options.turnLimitBytes !== undefined && options.turnLimitBytes > 0) {
			this.turnLimitBytes = options.turnLimitBytes;
		}
	}

	resetTurn(): void {
		this.turnBytesUsed = 0;
	}

	getStats(): {
		turnBytesUsed: number;
		turnLimitBytes: number;
		callLimitBytes: number;
		storedCount: number;
		tempDir: string | null;
	} {
		return {
			turnBytesUsed: this.turnBytesUsed,
			turnLimitBytes: this.turnLimitBytes,
			callLimitBytes: this.callLimitBytes,
			storedCount: this.records.size,
			tempDir: this.tempDir,
		};
	}

	getRecord(outputId: string): StoredOutputMeta | undefined {
		return this.records.get(outputId);
	}

	private ensureTempDir(): string {
		if (!this.tempDir) {
			const suffix = crypto.randomBytes(6).toString("hex");
			const dir = path.join(this.tempRootDir, `pi-ssh-${process.pid}-${suffix}`);
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			this.tempDir = dir;
		}
		return this.tempDir;
	}

	private persist(text: string, meta: { host: string; command: string }): StoredOutputMeta {
		this.seq += 1;
		const id = `out_${String(this.seq).padStart(3, "0")}`;
		const dir = this.ensureTempDir();
		const filePath = path.join(dir, `${id}.log`);
		fs.writeFileSync(filePath, text, { encoding: "utf8", mode: 0o600 });
		try {
			fs.chmodSync(filePath, 0o600);
		} catch {
			// Best-effort on Windows where POSIX mode bits are advisory.
		}
		const record: StoredOutputMeta = {
			id,
			path: filePath,
			bytes: Buffer.byteLength(text, "utf8"),
			lines: countLines(text),
			host: meta.host,
			command: meta.command,
			createdAt: Date.now(),
		};
		this.records.set(id, record);
		return record;
	}

	process(
		rawOutput: string,
		options: {
			host: string;
			command: string;
			callLimitBytes?: number;
			stripAnsi?: boolean;
		},
	): ProcessedOutput {
		const cleaned = options.stripAnsi === false ? rawOutput : stripAnsi(rawOutput);
		const totalBytes = Buffer.byteLength(cleaned, "utf8");
		const totalLines = countLines(cleaned);

		if (totalBytes === 0) {
			return {
				output: "",
				truncated: false,
				turnBudgetExhausted: false,
				bytes: 0,
				lines: 0,
			};
		}

		const callLimit = Math.max(MIN_TRUNCATED_SLICE_BYTES, options.callLimitBytes ?? this.callLimitBytes);
		const remainingTurn = Math.max(0, this.turnLimitBytes - this.turnBytesUsed);
		const effectiveBudget = Math.min(callLimit, remainingTurn);

		if (totalBytes <= effectiveBudget) {
			this.turnBytesUsed += totalBytes;
			return {
				output: cleaned,
				truncated: false,
				turnBudgetExhausted: false,
				bytes: totalBytes,
				lines: totalLines,
			};
		}

		const record = this.persist(cleaned, { host: options.host, command: options.command });

		if (effectiveBudget < MIN_TRUNCATED_SLICE_BYTES) {
			const notice = `[turn output budget reached (${this.turnLimitBytes} bytes); full output (${totalBytes} bytes, ${totalLines} lines) saved as ${record.id}]`;
			return {
				output: notice,
				truncated: true,
				turnBudgetExhausted: true,
				bytes: totalBytes,
				lines: totalLines,
				outputId: record.id,
				outputPath: record.path,
			};
		}

		// Head (30%) + Tail (70%) split so errors and final output stay visible.
		const markerOverhead = 140;
		const contentBudget = Math.max(256, effectiveBudget - markerOverhead);
		const headBudget = Math.floor(contentBudget * 0.3);
		const tailBudget = contentBudget - headBudget;

		const head = sliceHeadUtf8(cleaned, headBudget);
		const tail = sliceTailUtf8(cleaned, tailBudget);
		const keptBytes = Buffer.byteLength(head, "utf8") + Buffer.byteLength(tail, "utf8");
		const omittedBytes = Math.max(0, totalBytes - keptBytes);
		const keptLines = countLines(head) + countLines(tail);
		const omittedLines = Math.max(0, totalLines - keptLines);

		const marker = `\n... [truncated ${omittedBytes} bytes (~${omittedLines} lines); full output: ${record.id}] ...\n`;
		const truncatedOutput = `${head}${marker}${tail}`;
		this.turnBytesUsed += Buffer.byteLength(truncatedOutput, "utf8");

		return {
			output: truncatedOutput,
			truncated: true,
			turnBudgetExhausted: remainingTurn <= callLimit,
			bytes: totalBytes,
			lines: totalLines,
			outputId: record.id,
			outputPath: record.path,
		};
	}

	readPage(
		outputId: string,
		options: { offset?: number; limit?: number; tail?: number; maxBytes?: number } = {},
	): OutputPage {
		const record = this.records.get(outputId);
		if (!record) {
			throw new Error(
				`Unknown outputId "${outputId}". Stored output IDs only live for the active process/session runtime (cleared on shutdown/resume). If the earlier ssh_exec result included an outputPath, check whether that local file still exists, or re-run the command with tighter filtering.`,
			);
		}

		const fullText = fs.readFileSync(record.path, "utf8");
		const allLines = fullText.split("\n");
		// Remove trailing empty element produced by final trailing newline.
		if (allLines.length > 0 && allLines[allLines.length - 1] === "") {
			allLines.pop();
		}
		const totalLines = allLines.length;
		const maxBytes = Math.max(MIN_TRUNCATED_SLICE_BYTES, options.maxBytes ?? this.callLimitBytes);

		let startIdx: number;
		let lineLimit: number;
		if (options.tail !== undefined && options.tail > 0) {
			lineLimit = Math.min(options.tail, totalLines);
			startIdx = Math.max(0, totalLines - lineLimit);
		} else {
			startIdx = Math.max(0, (options.offset ?? 1) - 1);
			lineLimit = Math.max(1, options.limit ?? 200);
		}

		const selected: string[] = [];
		let usedBytes = 0;
		let hitByteCap = false;
		const endCap = Math.min(totalLines, startIdx + lineLimit);

		for (let i = startIdx; i < endCap; i++) {
			const line = allLines[i];
			const lineBytes = Buffer.byteLength(line, "utf8") + (selected.length > 0 ? 1 : 0);
			if (selected.length > 0 && usedBytes + lineBytes > maxBytes) {
				hitByteCap = true;
				break;
			}
			if (selected.length === 0 && lineBytes > maxBytes) {
				selected.push(sliceHeadUtf8(line, maxBytes));
				usedBytes = maxBytes;
				hitByteCap = true;
				break;
			}
			selected.push(line);
			usedBytes += lineBytes;
		}

		const endIdx = startIdx + selected.length;
		const hasMore = endIdx < totalLines || hitByteCap;

		return {
			outputId: record.id,
			outputPath: record.path,
			host: record.host,
			command: record.command,
			totalLines,
			totalBytes: record.bytes,
			startLine: totalLines === 0 ? 0 : startIdx + 1,
			endLine: endIdx,
			hasMore,
			truncated: hitByteCap,
			content: selected.join("\n"),
		};
	}

	cleanup(): void {
		this.records.clear();
		this.turnBytesUsed = 0;
		if (this.tempDir) {
			try {
				fs.rmSync(this.tempDir, { recursive: true, force: true });
			} catch {
				// Ignore cleanup errors on shutdown.
			}
			this.tempDir = null;
		}
	}
}
