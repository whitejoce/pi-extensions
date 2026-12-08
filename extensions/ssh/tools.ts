import { defineTool, type ExtensionAPI, type Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { OutputPage } from "./output.js";
import type { RunCommandResponse, SSHRuntime, TransferFileResponse } from "./runtime.js";
import { createAuthPrompter, createHostKeyConfirmer } from "./ui.js";

const SshExecParams = Type.Object({
	host: Type.Optional(
		Type.String({
			description: "Authorized SSH host alias or target. Uses the active default host if omitted.",
		}),
	),
	command: Type.String({
		description: "Shell command to execute on the remote host.",
	}),
	cwd: Type.Optional(
		Type.String({
			description: "Remote working directory override for this command.",
		}),
	),
	timeout: Type.Optional(
		Type.Number({
			description:
				"Timeout in seconds (default: 30). Enforces command execution timeout and also caps SSH connect timeout for this call (paused during interactive auth prompts).",
			minimum: 1,
		}),
	),
});

const SshExecOutputSchema = Type.Object({
	host: Type.String(),
	cwd: Type.Optional(Type.String()),
	status: Type.Union([
		Type.Literal("ok"),
		Type.Literal("nonzero"),
		Type.Literal("timeout"),
		Type.Literal("aborted"),
		Type.Literal("connection_lost"),
		Type.Literal("denied"),
		Type.Literal("connect_failed"),
		Type.Literal("error"),
	]),
	exit: Type.Union([Type.Number(), Type.Null()]),
	signal: Type.Optional(Type.String()),
	durationMs: Type.Number(),
	output: Type.String(),
	truncated: Type.Boolean(),
	bytes: Type.Number(),
	outputId: Type.Optional(Type.String()),
	outputPath: Type.Optional(Type.String()),
	message: Type.Optional(Type.String()),
	connectReason: Type.Optional(Type.String()),
	connectPhase: Type.Optional(Type.String()),
	retryable: Type.Optional(Type.Boolean()),
});

const SshOutputParams = Type.Object({
	outputId: Type.String({
		description: "Output ID returned by a truncated ssh_exec call (e.g. out_001).",
	}),
	offset: Type.Optional(
		Type.Number({
			description: "1-based starting line number (default: 1).",
			minimum: 1,
		}),
	),
	limit: Type.Optional(
		Type.Number({
			description: "Maximum lines to return (default: 200).",
			minimum: 1,
		}),
	),
	tail: Type.Optional(
		Type.Number({
			description: "Read the last N lines instead of starting at offset.",
			minimum: 1,
		}),
	),
});

const SshOutputSchema = Type.Object({
	outputId: Type.String(),
	outputPath: Type.String(),
	host: Type.String(),
	totalLines: Type.Number(),
	totalBytes: Type.Number(),
	startLine: Type.Number(),
	endLine: Type.Number(),
	hasMore: Type.Boolean(),
	truncated: Type.Boolean(),
	content: Type.String(),
});

const SshUploadParams = Type.Object({
	host: Type.Optional(
		Type.String({
			description: "Authorized SSH host alias or target. Uses the active default host if omitted.",
		}),
	),
	localPath: Type.String({
		description: "Local file or directory path to upload (relative paths resolve against the current working directory).",
	}),
	remotePath: Type.String({
		description:
			"Remote destination file or directory path (supports ~/ and relative paths against the host default cwd/home; if an existing directory is given for a single file, places the file inside it).",
	}),
	recursive: Type.Optional(
		Type.Boolean({
			description: "Required (true) when uploading a directory recursively (default: false).",
		}),
	),
	overwrite: Type.Optional(
		Type.Boolean({
			description: "Overwrite existing remote files (default: false). Set true to replace existing destination files.",
		}),
	),
	timeout: Type.Optional(
		Type.Number({
			description: "Transfer timeout in seconds (default: 120). Also caps SSH connect timeout for this call.",
			minimum: 1,
		}),
	),
});

const SshDownloadParams = Type.Object({
	host: Type.Optional(
		Type.String({
			description: "Authorized SSH host alias or target. Uses the active default host if omitted.",
		}),
	),
	remotePath: Type.String({
		description: "Remote file or directory path to download (supports ~/ and relative paths against the host default cwd/home).",
	}),
	localPath: Type.String({
		description:
			"Local destination file or directory path (relative paths resolve against the current working directory; if an existing directory is given for a single file, places the file inside it).",
	}),
	recursive: Type.Optional(
		Type.Boolean({
			description: "Required (true) when downloading a directory recursively (default: false).",
		}),
	),
	overwrite: Type.Optional(
		Type.Boolean({
			description: "Overwrite existing local files (default: false). Set true to replace existing destination files.",
		}),
	),
	timeout: Type.Optional(
		Type.Number({
			description: "Transfer timeout in seconds (default: 120). Also caps SSH connect timeout for this call.",
			minimum: 1,
		}),
	),
});

const SshTransferOutputSchema = Type.Object({
	host: Type.String(),
	direction: Type.Union([Type.Literal("upload"), Type.Literal("download")]),
	status: Type.Union([
		Type.Literal("ok"),
		Type.Literal("timeout"),
		Type.Literal("aborted"),
		Type.Literal("connection_lost"),
		Type.Literal("denied"),
		Type.Literal("connect_failed"),
		Type.Literal("error"),
	]),
	localPath: Type.String(),
	remotePath: Type.String(),
	filesTransferred: Type.Number(),
	directoriesCreated: Type.Number(),
	bytesTransferred: Type.Number(),
	durationMs: Type.Number(),
	files: Type.Array(Type.String()),
	truncatedFiles: Type.Boolean(),
	message: Type.Optional(Type.String()),
	connectReason: Type.Optional(Type.String()),
	connectPhase: Type.Optional(Type.String()),
	retryable: Type.Optional(Type.Boolean()),
});

export interface SshExecDetails {
	host: string;
	command: string;
	cwd?: string;
	status: RunCommandResponse["status"] | "error";
	exitCode: number | null;
	signal?: string;
	durationMs: number;
	bytes: number;
	lines: number;
	truncated: boolean;
	outputId?: string;
	outputPath?: string;
	preview?: string;
	message?: string;
	connectReason?: string;
	connectPhase?: string;
	retryable?: boolean;
}

export interface SshOutputDetails {
	outputId: string;
	host?: string;
	startLine?: number;
	endLine?: number;
	totalLines?: number;
	hasMore?: boolean;
	error?: string;
}

export interface SshTransferDetails {
	host: string;
	direction: "upload" | "download";
	status: TransferFileResponse["status"];
	localPath: string;
	remotePath: string;
	filesTransferred: number;
	directoriesCreated: number;
	bytesTransferred: number;
	durationMs: number;
	files?: string[];
	truncatedFiles?: boolean;
	message?: string;
	connectReason?: string;
	connectPhase?: string;
	retryable?: boolean;
}

export function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export function formatExecModelText(res: RunCommandResponse): string {
	const out = res.output.output.trimEnd();
	const connectTag = `connect_failed${res.connectReason ? `:${res.connectReason}` : ""}${res.connectPhase ? `@${res.connectPhase}` : ""}`;
	const exitLabel =
		res.status === "connect_failed"
			? connectTag
			: res.exitCode !== null
				? res.signal
					? `exit ${res.exitCode} (signal ${res.signal})`
					: `exit ${res.exitCode}`
				: res.signal
					? `signal ${res.signal}`
					: res.status;

	// Ultra-compact form for clean exit 0 with empty output.
	if (res.status === "ok" && !out) {
		return `[${res.host}] ${exitLabel} · ${res.durationMs}ms`;
	}

	const metaParts: string[] = [res.host, exitLabel, `${res.durationMs}ms`];
	if (res.status === "connect_failed" && res.retryable) {
		metaParts.push("retryable");
	}
	if (res.output.truncated) {
		metaParts.push(`truncated (${res.output.bytes} bytes)`);
		if (res.output.outputId) metaParts.push(`outputId=${res.output.outputId}`);
		if (res.output.outputPath) metaParts.push(`file=${res.output.outputPath}`);
	}

	const sections: string[] = [];
	if (res.message) sections.push(res.message);
	if (out) sections.push(out);
	sections.push(`[${metaParts.join(" · ")}]`);
	return sections.join("\n\n");
}

function formatOutputPageModelText(page: OutputPage): string {
	const header = `[${page.outputId} · ${page.host} · lines ${page.startLine}-${page.endLine}/${page.totalLines}${page.hasMore ? " · more available" : ""}]`;
	return page.content ? `${header}\n${page.content}` : `${header}\n(empty)`;
}

export function formatTransferModelText(res: TransferFileResponse): string {
	const verb = res.direction === "upload" ? "Uploaded" : "Downloaded";
	const arrow = res.direction === "upload" ? `${res.localPath} -> ${res.remotePath}` : `${res.remotePath} -> ${res.localPath}`;

	if (res.status === "ok") {
		const summary = `${verb} ${res.filesTransferred} file${res.filesTransferred === 1 ? "" : "s"} (${formatBytes(res.bytesTransferred)})`;
		const dirNote = res.directoriesCreated > 0 ? `, created ${res.directoriesCreated} dir${res.directoriesCreated === 1 ? "" : "s"}` : "";
		const lines = [`${summary}${dirNote}: ${arrow}`];
		if (res.files.length > 1) {
			const preview = res.files.slice(0, 10).map((f) => `  - ${f}`);
			if (res.files.length > 10 || res.truncatedFiles) {
				preview.push(`  - ... (${res.filesTransferred} total files)`);
			}
			lines.push(preview.join("\n"));
		}
		lines.push(`[${res.host} · sftp ${res.direction} · ${res.durationMs}ms]`);
		return lines.join("\n");
	}

	const statusTag =
		res.status === "connect_failed"
			? `connect_failed${res.connectReason ? `:${res.connectReason}` : ""}${res.connectPhase ? `@${res.connectPhase}` : ""}`
			: res.status;
	const meta = [res.host, `sftp ${res.direction}`, statusTag, `${res.durationMs}ms`];
	if (res.retryable) meta.push("retryable");
	const parts: string[] = [];
	if (res.message) parts.push(res.message);
	if (res.filesTransferred > 0) {
		parts.push(`Partial progress before failure: ${res.filesTransferred} file(s), ${formatBytes(res.bytesTransferred)}.`);
	}
	parts.push(`[${meta.join(" · ")}]`);
	return parts.join("\n");
}

function toStructuredExec(res: RunCommandResponse) {
	return {
		host: res.host,
		...(res.cwd ? { cwd: res.cwd } : {}),
		status: res.status,
		exit: res.exitCode,
		...(res.signal ? { signal: res.signal } : {}),
		durationMs: res.durationMs,
		output: res.output.output,
		truncated: res.output.truncated,
		bytes: res.output.bytes,
		...(res.output.outputId ? { outputId: res.output.outputId } : {}),
		...(res.output.outputPath ? { outputPath: res.output.outputPath } : {}),
		...(res.message ? { message: res.message } : {}),
		...(res.connectReason ? { connectReason: res.connectReason } : {}),
		...(res.connectPhase ? { connectPhase: res.connectPhase } : {}),
		...(res.retryable !== undefined ? { retryable: res.retryable } : {}),
	};
}

function toStructuredTransfer(res: TransferFileResponse) {
	return {
		host: res.host,
		direction: res.direction,
		status: res.status,
		localPath: res.localPath,
		remotePath: res.remotePath,
		filesTransferred: res.filesTransferred,
		directoriesCreated: res.directoriesCreated,
		bytesTransferred: res.bytesTransferred,
		durationMs: res.durationMs,
		files: res.files,
		truncatedFiles: res.truncatedFiles,
		...(res.message ? { message: res.message } : {}),
		...(res.connectReason ? { connectReason: res.connectReason } : {}),
		...(res.connectPhase ? { connectPhase: res.connectPhase } : {}),
		...(res.retryable !== undefined ? { retryable: res.retryable } : {}),
	};
}

function extractRenderBodyFromContent(
	content: ReadonlyArray<{ type: string; text?: string }>,
	message?: string,
): string {
	const first = content[0];
	if (!first || first.type !== "text" || typeof first.text !== "string") return "";
	let text = first.text.trimEnd();
	if (!text) return "";
	// Strip the trailing `[host · exit ...]` metadata footer line if present.
	const lastNewline = text.lastIndexOf("\n");
	if (lastNewline >= 0) {
		const tailLine = text.slice(lastNewline + 1);
		if (tailLine.startsWith("[") && tailLine.endsWith("]")) {
			text = text.slice(0, lastNewline).trimEnd();
		}
	} else if (text.startsWith("[") && text.endsWith("]")) {
		return "";
	}
	if (message && text.startsWith(message)) {
		text = text.slice(message.length).trimStart();
	}
	return text;
}

function truncateLine(text: string, maxLen: number): string {
	const oneLine = text.replace(/\s+/g, " ").trim();
	return oneLine.length <= maxLen ? oneLine : `${oneLine.slice(0, maxLen - 1)}…`;
}

export function registerSshTools(pi: ExtensionAPI, runtime: SSHRuntime): void {
	const createConnectConfirmer = (
		ctx: { hasUI: boolean; ui: { confirm: (title: string, message: string, opts?: { signal?: AbortSignal }) => Promise<boolean> } },
		signal?: AbortSignal,
	) =>
		ctx.hasUI
			? async (info: { host: string }) =>
					ctx.ui.confirm(
						`Allow SSH connection to ${info.host}?`,
						`Authorize "${info.host}" for SSH commands and file transfers in this session?`,
						signal ? { signal } : undefined,
					)
			: undefined;

	const sshExecTool = defineTool<typeof SshExecParams, SshExecDetails>({
		name: "ssh_exec",
		label: "SSH Exec",
		description:
			"Execute a shell command on a remote host over a pooled persistent SSH connection. Connection reuse, host resolution (~/.ssh/config), timeouts (covering exec and capping connect), and output budgeting are managed automatically.",
		promptSnippet: "Run a command on a remote SSH host (auto-connect, pooled channels, bounded output).",
		promptGuidelines: [
			"Use ssh_exec for remote server operations; do not manually manage SSH sessions.",
			"When ssh_exec returns truncated output with an outputId, call ssh_output to inspect specific lines instead of re-running the command.",
			"If ssh_exec returns status='connection_lost', verify remote state before re-running non-idempotent commands.",
			"If ssh_exec returns status='connect_failed', check message/connectReason (only transient errors with retryable=true are safe to retry immediately).",
			"If ssh_exec returns status='denied' because a host is not authorized, do not probe other hosts; ask the user to authorize it via /ssh use <host>.",
			"Use ssh_upload / ssh_download for binary or multi-file transfers instead of base64/heredoc hacks in ssh_exec.",
		],
		parameters: SshExecParams,
		outputSchema: SshExecOutputSchema,
		executionMode: "parallel",
		annotations: {
			readOnlyHint: false,
			destructiveHint: true,
			openWorldHint: true,
		},

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			let streamedBytes = 0;
			let lastStreamUpdate = 0;

			try {
				const response = await runtime.exec({
					host: params.host,
					command: params.command,
					cwd: params.cwd,
					timeoutSec: params.timeout,
					signal,
					onData: onUpdate
						? (chunk) => {
								streamedBytes += Buffer.byteLength(chunk, "utf8");
								const now = Date.now();
								if (now - lastStreamUpdate >= 250) {
									lastStreamUpdate = now;
									onUpdate({
										content: [
											{
												type: "text",
												text: `Running on ${params.host ?? runtime.getDefaultHost() ?? "remote"} (${streamedBytes} bytes)...`,
											},
										],
										details: {
											host: params.host ?? runtime.getDefaultHost() ?? "remote",
											command: params.command,
											cwd: params.cwd,
											status: "ok",
											exitCode: null,
											durationMs: 0,
											bytes: streamedBytes,
											lines: 0,
											truncated: false,
											preview: chunk.slice(-300),
										},
									});
								}
							}
						: undefined,
					confirmHostKey: createHostKeyConfirmer(ctx),
					promptAuth: createAuthPrompter(ctx),
					confirmConnect: createConnectConfirmer(ctx, signal),
					confirmApproval: ctx.hasUI
						? async (info) =>
								ctx.ui.confirm(
									`Approve SSH command on ${info.host}`,
									`${info.cwd ? `cwd: ${info.cwd}\n` : ""}command: ${info.command}`,
									signal ? { signal } : undefined,
								)
						: undefined,
				});

				const text = formatExecModelText(response);
				const details: SshExecDetails = {
					host: response.host,
					command: truncateLine(params.command, 240),
					cwd: response.cwd,
					status: response.status,
					exitCode: response.exitCode,
					signal: response.signal,
					durationMs: response.durationMs,
					bytes: response.output.bytes,
					lines: response.output.lines,
					truncated: response.output.truncated,
					outputId: response.output.outputId,
					outputPath: response.output.outputPath,
					message: response.message,
					connectReason: response.connectReason,
					connectPhase: response.connectPhase,
					retryable: response.retryable,
				};

				const isError =
					response.status === "timeout" ||
					response.status === "aborted" ||
					response.status === "connection_lost" ||
					response.status === "denied" ||
					response.status === "connect_failed";

				return {
					content: [{ type: "text", text }],
					details,
					structuredContent: toStructuredExec(response),
					isError,
				};
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				const hostLabel = params.host?.trim() || runtime.getDefaultHost() || "(unset)";
				return {
					content: [{ type: "text", text: `ssh_exec failed (${hostLabel}): ${message}` }],
					details: {
						host: hostLabel,
						command: truncateLine(params.command, 240),
						cwd: params.cwd,
						status: "error",
						exitCode: null,
						durationMs: 0,
						bytes: 0,
						lines: 0,
						truncated: false,
						message,
					},
					structuredContent: {
						host: hostLabel,
						...(params.cwd ? { cwd: params.cwd } : {}),
						status: "error" as const,
						exit: null,
						durationMs: 0,
						output: "",
						truncated: false,
						bytes: 0,
						message,
					},
					isError: true,
				};
			}
		},

		renderCall(args, theme: Theme) {
			const host = args.host ?? runtime.getDefaultHost() ?? "default";
			const title =
				theme.fg("toolTitle", theme.bold("ssh_exec")) +
				theme.fg("dim", " · ") +
				theme.fg("accent", host) +
				theme.fg("dim", " · ") +
				theme.fg("muted", truncateLine(args.command, 80));
			return new Text(title, 0, 0);
		},

		renderResult(result, { expanded, isPartial }, theme: Theme) {
			const d = result.details as SshExecDetails | undefined;
			if (!d) {
				const first = result.content[0];
				return new Text(first?.type === "text" ? first.text : "", 0, 0);
			}
			if (isPartial) {
				return new Text(theme.fg("warning", `Running on ${d.host} (${d.bytes} B)...`), 0, 0);
			}

			const lines: string[] = [];
			if (
				d.status === "error" ||
				d.status === "denied" ||
				d.status === "connection_lost" ||
				d.status === "connect_failed"
			) {
				const statusLabel =
					d.status === "connect_failed"
						? `connect_failed${d.connectReason ? `:${d.connectReason}` : ""}${d.connectPhase ? `@${d.connectPhase}` : ""}`
						: d.status;
				lines.push(theme.fg("error", `${statusLabel}: ${d.message ?? "failed"}`));
			} else {
				const exitTone = d.status === "ok" ? "success" : d.status === "timeout" ? "warning" : "error";
				const exitText =
					d.exitCode !== null
						? d.signal
							? `exit ${d.exitCode} (signal ${d.signal})`
							: `exit ${d.exitCode}`
						: d.signal
							? `signal ${d.signal}`
							: d.status;
				let meta = `${theme.fg(exitTone, exitText)} ${theme.fg("dim", `· ${d.durationMs}ms`)}`;
				if (d.truncated && d.outputId) {
					meta += theme.fg("warning", ` · truncated (${d.outputId}, ${d.bytes} B)`);
				}
				lines.push(meta);
			}

			const body = (
				typeof d.preview === "string"
					? d.preview
					: extractRenderBodyFromContent(result.content, d.message)
			).trimEnd();
			if (body) {
				const bodyLines = body.split("\n");
				const maxPreviewLines = expanded ? 60 : 6;
				const shown = bodyLines.slice(0, maxPreviewLines);
				for (const line of shown) {
					lines.push(theme.fg("toolOutput", line));
				}
				if (bodyLines.length > maxPreviewLines) {
					lines.push(theme.fg("dim", `... (${bodyLines.length - maxPreviewLines} more lines)`));
				}
			}

			return new Text(lines.join("\n"), 0, 0);
		},
	});

	const sshOutputTool = defineTool<typeof SshOutputParams, SshOutputDetails>({
		name: "ssh_output",
		label: "SSH Output",
		description:
			"Read paginated slices from a full remote command log saved by a truncated ssh_exec call.",
		promptSnippet: "Paginate full saved output from a truncated ssh_exec outputId.",
		parameters: SshOutputParams,
		outputSchema: SshOutputSchema,
		executionMode: "parallel",
		annotations: {
			readOnlyHint: true,
			idempotentHint: true,
			openWorldHint: false,
		},

		async execute(_toolCallId, params) {
			try {
				const page = runtime.readStoredOutput(params.outputId, {
					offset: params.offset,
					limit: params.limit,
					tail: params.tail,
				});
				return {
					content: [{ type: "text", text: formatOutputPageModelText(page) }],
					details: {
						outputId: page.outputId,
						host: page.host,
						startLine: page.startLine,
						endLine: page.endLine,
						totalLines: page.totalLines,
						hasMore: page.hasMore,
					},
					structuredContent: {
						outputId: page.outputId,
						outputPath: page.outputPath,
						host: page.host,
						totalLines: page.totalLines,
						totalBytes: page.totalBytes,
						startLine: page.startLine,
						endLine: page.endLine,
						hasMore: page.hasMore,
						truncated: page.truncated,
						content: page.content,
					},
				};
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return {
					content: [{ type: "text", text: message }],
					details: {
						outputId: params.outputId,
						error: message,
					},
					isError: true,
				};
			}
		},

		renderCall(args, theme: Theme) {
			const range = args.tail
				? `tail=${args.tail}`
				: `lines ${args.offset ?? 1}+${args.limit ?? 200}`;
			return new Text(
				theme.fg("toolTitle", theme.bold("ssh_output")) +
					theme.fg("dim", " · ") +
					theme.fg("accent", args.outputId) +
					theme.fg("dim", ` (${range})`),
				0,
				0,
			);
		},

		renderResult(result, _options, theme: Theme) {
			const d = result.details as SshOutputDetails | undefined;
			if (!d) return new Text("", 0, 0);
			if (d.error) return new Text(theme.fg("error", d.error), 0, 0);
			return new Text(
				theme.fg("dim", `${d.outputId} · lines ${d.startLine}-${d.endLine}/${d.totalLines}`),
				0,
				0,
			);
		},
	});

	const renderTransferResult = (
		result: {
			content: ReadonlyArray<{ type: string; text?: string }>;
			details?: SshTransferDetails;
		},
		{ isPartial }: { expanded: boolean; isPartial: boolean },
		theme: Theme,
	) => {
		const d = result.details;
		if (!d) {
			const first = result.content[0];
			return new Text(first?.type === "text" && typeof first.text === "string" ? first.text : "", 0, 0);
		}
		const actionVerb = d.direction === "upload" ? "Uploading" : "Downloading";
		if (isPartial) {
			return new Text(
				theme.fg(
					"warning",
					`${actionVerb} (${d.host}): ${d.filesTransferred} file(s), ${formatBytes(d.bytesTransferred)}...`,
				),
				0,
				0,
			);
		}
		if (d.status !== "ok") {
			const statusLabel =
				d.status === "connect_failed"
					? `connect_failed${d.connectReason ? `:${d.connectReason}` : ""}${d.connectPhase ? `@${d.connectPhase}` : ""}`
					: d.status;
			return new Text(theme.fg("error", `${statusLabel}: ${d.message ?? "transfer failed"}`), 0, 0);
		}
		const doneVerb = d.direction === "upload" ? "uploaded" : "downloaded";
		return new Text(
			`${theme.fg("success", `${doneVerb} ${d.filesTransferred} file${d.filesTransferred === 1 ? "" : "s"}`)} ` +
				theme.fg("dim", `(${formatBytes(d.bytesTransferred)}) · ${d.durationMs}ms`),
			0,
			0,
		);
	};

	const sshUploadTool = defineTool<typeof SshUploadParams, SshTransferDetails>({
		name: "ssh_upload",
		label: "SSH Upload",
		description:
			"Upload a local file or directory to a remote host via SFTP over the pooled SSH connection (no separate authentication needed when already connected).",
		promptSnippet: "Upload local file(s) or directory to remote SSH host over SFTP.",
		parameters: SshUploadParams,
		outputSchema: SshTransferOutputSchema,
		executionMode: "parallel",
		annotations: {
			readOnlyHint: false,
			destructiveHint: true,
			openWorldHint: true,
		},

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			let lastProgressUpdate = 0;
			const hostLabel = params.host?.trim() || runtime.getDefaultHost() || "(unset)";

			try {
				const response = await runtime.upload({
					host: params.host,
					localPath: params.localPath,
					remotePath: params.remotePath,
					localCwd: ctx.cwd,
					recursive: params.recursive,
					overwrite: params.overwrite,
					timeoutSec: params.timeout,
					signal,
					onProgress: onUpdate
						? (info) => {
								const now = Date.now();
								if (now - lastProgressUpdate >= 250) {
									lastProgressUpdate = now;
									onUpdate({
										content: [
											{
												type: "text",
												text: `Uploading to ${hostLabel}: ${info.filesTransferred} file(s), ${formatBytes(info.bytesTransferred)}...`,
											},
										],
										details: {
											host: hostLabel,
											direction: "upload",
											status: "ok",
											localPath: params.localPath,
											remotePath: params.remotePath,
											filesTransferred: info.filesTransferred,
											directoriesCreated: 0,
											bytesTransferred: info.bytesTransferred,
											durationMs: 0,
										},
									});
								}
							}
						: undefined,
					confirmHostKey: createHostKeyConfirmer(ctx),
					promptAuth: createAuthPrompter(ctx),
					confirmConnect: createConnectConfirmer(ctx, signal),
					confirmApproval: ctx.hasUI
						? async (info) =>
								ctx.ui.confirm(
									`Approve SFTP upload to ${info.host}`,
									info.command,
									signal ? { signal } : undefined,
								)
						: undefined,
				});

				return {
					content: [{ type: "text", text: formatTransferModelText(response) }],
					details: {
						host: response.host,
						direction: response.direction,
						status: response.status,
						localPath: response.localPath,
						remotePath: response.remotePath,
						filesTransferred: response.filesTransferred,
						directoriesCreated: response.directoriesCreated,
						bytesTransferred: response.bytesTransferred,
						durationMs: response.durationMs,
						files: response.files,
						truncatedFiles: response.truncatedFiles,
						message: response.message,
						connectReason: response.connectReason,
						connectPhase: response.connectPhase,
						retryable: response.retryable,
					},
					structuredContent: toStructuredTransfer(response),
					isError: response.status !== "ok",
				};
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				const failed: TransferFileResponse = {
					host: hostLabel,
					direction: "upload",
					status: "error",
					localPath: params.localPath,
					remotePath: params.remotePath,
					filesTransferred: 0,
					directoriesCreated: 0,
					bytesTransferred: 0,
					durationMs: 0,
					files: [],
					truncatedFiles: false,
					message,
				};
				return {
					content: [{ type: "text", text: `ssh_upload failed (${hostLabel}): ${message}` }],
					details: failed,
					structuredContent: toStructuredTransfer(failed),
					isError: true,
				};
			}
		},

		renderCall(args, theme: Theme) {
			const host = args.host ?? runtime.getDefaultHost() ?? "default";
			const desc = truncateLine(`${args.localPath} -> ${args.remotePath}`, 80);
			return new Text(
				theme.fg("toolTitle", theme.bold("ssh_upload")) +
					theme.fg("dim", " · ") +
					theme.fg("accent", host) +
					theme.fg("dim", " · ") +
					theme.fg("muted", desc),
				0,
				0,
			);
		},

		renderResult(result, options, theme: Theme) {
			return renderTransferResult(result, options, theme);
		},
	});

	const sshDownloadTool = defineTool<typeof SshDownloadParams, SshTransferDetails>({
		name: "ssh_download",
		label: "SSH Download",
		description:
			"Download a remote file or directory to the local machine via SFTP over the pooled SSH connection.",
		promptSnippet: "Download remote file(s) or directory from SSH host over SFTP.",
		parameters: SshDownloadParams,
		outputSchema: SshTransferOutputSchema,
		executionMode: "parallel",
		annotations: {
			readOnlyHint: false,
			destructiveHint: false,
			openWorldHint: true,
		},

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			let lastProgressUpdate = 0;
			const hostLabel = params.host?.trim() || runtime.getDefaultHost() || "(unset)";

			try {
				const response = await runtime.download({
					host: params.host,
					remotePath: params.remotePath,
					localPath: params.localPath,
					localCwd: ctx.cwd,
					recursive: params.recursive,
					overwrite: params.overwrite,
					timeoutSec: params.timeout,
					signal,
					onProgress: onUpdate
						? (info) => {
								const now = Date.now();
								if (now - lastProgressUpdate >= 250) {
									lastProgressUpdate = now;
									onUpdate({
										content: [
											{
												type: "text",
												text: `Downloading from ${hostLabel}: ${info.filesTransferred} file(s), ${formatBytes(info.bytesTransferred)}...`,
											},
										],
										details: {
											host: hostLabel,
											direction: "download",
											status: "ok",
											localPath: params.localPath,
											remotePath: params.remotePath,
											filesTransferred: info.filesTransferred,
											directoriesCreated: 0,
											bytesTransferred: info.bytesTransferred,
											durationMs: 0,
										},
									});
								}
							}
						: undefined,
					confirmHostKey: createHostKeyConfirmer(ctx),
					promptAuth: createAuthPrompter(ctx),
					confirmConnect: createConnectConfirmer(ctx, signal),
					confirmApproval: ctx.hasUI
						? async (info) =>
								ctx.ui.confirm(
									`Approve SFTP download from ${info.host}`,
									info.command,
									signal ? { signal } : undefined,
								)
						: undefined,
				});

				return {
					content: [{ type: "text", text: formatTransferModelText(response) }],
					details: {
						host: response.host,
						direction: response.direction,
						status: response.status,
						localPath: response.localPath,
						remotePath: response.remotePath,
						filesTransferred: response.filesTransferred,
						directoriesCreated: response.directoriesCreated,
						bytesTransferred: response.bytesTransferred,
						durationMs: response.durationMs,
						files: response.files,
						truncatedFiles: response.truncatedFiles,
						message: response.message,
						connectReason: response.connectReason,
						connectPhase: response.connectPhase,
						retryable: response.retryable,
					},
					structuredContent: toStructuredTransfer(response),
					isError: response.status !== "ok",
				};
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				const failed: TransferFileResponse = {
					host: hostLabel,
					direction: "download",
					status: "error",
					localPath: params.localPath,
					remotePath: params.remotePath,
					filesTransferred: 0,
					directoriesCreated: 0,
					bytesTransferred: 0,
					durationMs: 0,
					files: [],
					truncatedFiles: false,
					message,
				};
				return {
					content: [{ type: "text", text: `ssh_download failed (${hostLabel}): ${message}` }],
					details: failed,
					structuredContent: toStructuredTransfer(failed),
					isError: true,
				};
			}
		},

		renderCall(args, theme: Theme) {
			const host = args.host ?? runtime.getDefaultHost() ?? "default";
			const desc = truncateLine(`${args.remotePath} -> ${args.localPath}`, 80);
			return new Text(
				theme.fg("toolTitle", theme.bold("ssh_download")) +
					theme.fg("dim", " · ") +
					theme.fg("accent", host) +
					theme.fg("dim", " · ") +
					theme.fg("muted", desc),
				0,
				0,
			);
		},

		renderResult(result, options, theme: Theme) {
			return renderTransferResult(result, options, theme);
		},
	});

	pi.registerTool(sshExecTool);
	pi.registerTool(sshOutputTool);
	pi.registerTool(sshUploadTool);
	pi.registerTool(sshDownloadTool);
}
