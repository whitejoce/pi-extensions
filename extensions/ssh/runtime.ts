import path from "node:path";
import {
	expandHome,
	listConfiguredHosts,
	loadPluginConfig,
	resolveHostConfig,
	type ConnectPolicy,
	type HostSummary,
	type ResolvedHostConfig,
	type SshPluginConfig,
} from "./config.js";
import { OutputStore, type OutputPage, type ProcessedOutput } from "./output.js";
import {
	DEFAULT_TRANSFER_TIMEOUT_SEC,
	type SftpProgressInfo,
	type SftpTransferResult,
} from "./sftp.js";
import {
	MemoryCredentialCache,
	PreExecChannelError,
	Ssh2Transport,
	SshConnectError,
	formatCredentialHostKey,
	type ConfirmHostKeyFn,
	type ConnectFailureReason,
	type ConnectPhase,
	type CredentialCache,
	type ExecResult,
	type PromptAuthFn,
	type SSHTransport,
} from "./transport.js";

export type ConnectionStatus = "idle" | "connecting" | "connected" | "disconnected" | "error";

export interface HostStateSnapshot {
	alias: string;
	hostname?: string;
	port?: number;
	username?: string;
	cwd?: string;
	status: ConnectionStatus;
	lastUsed: number;
	lastError?: string;
	activeChannels: number;
	requireApproval: boolean;
	authorized: boolean;
	isDefault: boolean;
}

interface InternalHostState {
	alias: string;
	cwd?: string;
	config?: ResolvedHostConfig;
	transport?: SSHTransport;
	unsubscribeDisconnect?: () => void;
	status: ConnectionStatus;
	lastUsed: number;
	lastError?: string;
	activeChannels: number;
	connectPromise?: Promise<void>;
}

export interface RunCommandRequest {
	host?: string;
	command: string;
	cwd?: string;
	timeoutSec?: number;
	signal?: AbortSignal;
	onData?: (chunk: string) => void;
	confirmHostKey?: ConfirmHostKeyFn;
	promptAuth?: PromptAuthFn;
	confirmConnect?: (info: { host: string }) => Promise<boolean>;
	confirmApproval?: (info: { host: string; command: string; cwd?: string }) => Promise<boolean>;
}

export type RunCommandStatus =
	| "ok"
	| "nonzero"
	| "timeout"
	| "aborted"
	| "connection_lost"
	| "denied"
	| "connect_failed";

export interface RunCommandResponse {
	host: string;
	cwd?: string;
	status: RunCommandStatus;
	exitCode: number | null;
	signal?: string;
	durationMs: number;
	output: ProcessedOutput;
	message?: string;
	connectReason?: ConnectFailureReason;
	connectPhase?: ConnectPhase;
	retryable?: boolean;
}

export type TransferStatus =
	| "ok"
	| "timeout"
	| "aborted"
	| "connection_lost"
	| "denied"
	| "connect_failed"
	| "error";

export interface TransferFileRequest {
	host?: string;
	localPath: string;
	remotePath: string;
	localCwd?: string;
	recursive?: boolean;
	overwrite?: boolean;
	timeoutSec?: number;
	signal?: AbortSignal;
	onProgress?: (info: SftpProgressInfo) => void;
	confirmHostKey?: ConfirmHostKeyFn;
	promptAuth?: PromptAuthFn;
	confirmConnect?: (info: { host: string }) => Promise<boolean>;
	confirmApproval?: (info: { host: string; command: string; cwd?: string }) => Promise<boolean>;
}

export interface TransferFileResponse {
	host: string;
	direction: "upload" | "download";
	status: TransferStatus;
	localPath: string;
	remotePath: string;
	filesTransferred: number;
	directoriesCreated: number;
	bytesTransferred: number;
	durationMs: number;
	files: string[];
	truncatedFiles: boolean;
	message?: string;
	connectReason?: ConnectFailureReason;
	connectPhase?: ConnectPhase;
	retryable?: boolean;
}

export interface SSHRuntimeOptions {
	cwd?: string;
	homeDir?: string;
	sshConfigPath?: string;
	useSshG?: boolean;
	pluginConfig?: SshPluginConfig;
	outputStore?: OutputStore;
	credentialCache?: CredentialCache;
	connectRetryDelayMs?: number;
	maxConnectTransientRetries?: number;
	transportFactory?: (deps: {
		confirmHostKey?: ConfirmHostKeyFn;
		promptAuth?: PromptAuthFn;
		credentialCache: CredentialCache;
		resolveJumpHost: (jumpTarget: string) => Promise<ResolvedHostConfig>;
	}) => SSHTransport;
}

function delayAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("aborted"));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(new Error("aborted"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export class SSHRuntime {
	private pluginConfig: SshPluginConfig;
	private defaultHost: string | undefined;
	private readonly hosts = new Map<string, InternalHostState>();
	private readonly authorizedHosts = new Set<string>();
	private configAutoAuthorized = new Set<string>();
	private readonly outputStore: OutputStore;
	private readonly credentialCache: CredentialCache;
	private readonly stateListeners = new Set<() => void>();
	private readonly cwd?: string;
	private readonly homeDir?: string;
	private readonly sshConfigPath?: string;
	private readonly useSshG?: boolean;
	private readonly connectRetryDelayMs: number;
	private readonly maxConnectTransientRetries: number;
	private readonly transportFactory: NonNullable<SSHRuntimeOptions["transportFactory"]>;

	constructor(options: SSHRuntimeOptions = {}) {
		this.cwd = options.cwd;
		this.homeDir = options.homeDir;
		this.sshConfigPath = options.sshConfigPath;
		this.useSshG = options.useSshG;
		this.connectRetryDelayMs = options.connectRetryDelayMs ?? 250;
		this.maxConnectTransientRetries = options.maxConnectTransientRetries ?? 1;
		this.pluginConfig =
			options.pluginConfig ?? loadPluginConfig({ cwd: options.cwd, homeDir: options.homeDir });
		this.defaultHost = this.pluginConfig.defaultHost?.trim() || undefined;
		if (this.defaultHost) {
			this.authorizedHosts.add(this.defaultHost);
		}
		this.syncAutoAuthorizedFromConfig();
		this.outputStore =
			options.outputStore ??
			new OutputStore({
				callLimitBytes: this.pluginConfig.outputLimit,
				turnLimitBytes: this.pluginConfig.turnOutputLimit,
			});
		this.credentialCache = options.credentialCache ?? new MemoryCredentialCache();
		this.transportFactory =
			options.transportFactory ??
			((deps) =>
				new Ssh2Transport({
					confirmHostKey: deps.confirmHostKey,
					promptAuth: deps.promptAuth,
					credentialCache: deps.credentialCache,
					resolveJumpHost: deps.resolveJumpHost,
				}));
	}

	private syncAutoAuthorizedFromConfig(): void {
		const nextAuto = new Set<string>();
		for (const [alias, cfg] of Object.entries(this.pluginConfig.hosts)) {
			if (cfg?.autoAuthorize) {
				nextAuto.add(alias);
			}
		}
		for (const prev of this.configAutoAuthorized) {
			if (!nextAuto.has(prev) && prev !== this.defaultHost) {
				this.authorizedHosts.delete(prev);
			}
		}
		for (const alias of nextAuto) {
			this.authorizedHosts.add(alias);
		}
		this.configAutoAuthorized = nextAuto;
	}

	onStateChange(listener: () => void): () => void {
		this.stateListeners.add(listener);
		return () => {
			this.stateListeners.delete(listener);
		};
	}

	private emitStateChange(): void {
		for (const listener of this.stateListeners) {
			try {
				listener();
			} catch {
				// Isolate UI listener errors.
			}
		}
	}

	reloadConfig(cwd?: string): void {
		this.pluginConfig = loadPluginConfig({ cwd: cwd ?? this.cwd, homeDir: this.homeDir });
		this.outputStore.setLimits({
			callLimitBytes: this.pluginConfig.outputLimit,
			turnLimitBytes: this.pluginConfig.turnOutputLimit,
		});
		if (!this.defaultHost && this.pluginConfig.defaultHost?.trim()) {
			this.defaultHost = this.pluginConfig.defaultHost.trim();
			this.authorizedHosts.add(this.defaultHost);
		}
		this.syncAutoAuthorizedFromConfig();
		this.emitStateChange();
	}

	getConfig(): SshPluginConfig {
		return this.pluginConfig;
	}

	getConnectPolicy(): ConnectPolicy {
		return this.pluginConfig.connectPolicy;
	}

	getAuthorizedHosts(): string[] {
		return Array.from(this.authorizedHosts);
	}

	isHostAuthorized(alias: string): boolean {
		const normalized = alias.trim();
		return Boolean(normalized && this.authorizedHosts.has(normalized));
	}

	authorizeHost(alias: string): void {
		const normalized = alias.trim();
		if (!normalized) return;
		if (!this.authorizedHosts.has(normalized)) {
			this.authorizedHosts.add(normalized);
			this.emitStateChange();
		}
	}

	revokeHost(alias: string): void {
		const normalized = alias.trim();
		if (!normalized) return;
		if (this.authorizedHosts.delete(normalized)) {
			this.emitStateChange();
		}
	}

	getDefaultHost(): string | undefined {
		return this.defaultHost;
	}

	setDefaultHost(alias: string | undefined): void {
		const normalized = alias?.trim() || undefined;
		this.defaultHost = normalized;
		if (normalized) {
			this.authorizedHosts.add(normalized);
			if (!this.hosts.has(normalized)) {
				this.hosts.set(normalized, {
					alias: normalized,
					cwd: this.pluginConfig.hosts[normalized]?.cwd,
					status: "idle",
					lastUsed: Date.now(),
					activeChannels: 0,
				});
			}
		}
		this.emitStateChange();
	}

	listConfiguredHosts(): HostSummary[] {
		return listConfiguredHosts(this.pluginConfig, {
			sshConfigPath: this.sshConfigPath,
			homeDir: this.homeDir,
		});
	}

	getHostState(alias: string): HostStateSnapshot | undefined {
		const state = this.hosts.get(alias);
		if (!state) return undefined;
		return this.toSnapshot(state);
	}

	getAllHostStates(): HostStateSnapshot[] {
		return Array.from(this.hosts.values()).map((s) => this.toSnapshot(s));
	}

	private toSnapshot(state: InternalHostState): HostStateSnapshot {
		return {
			alias: state.alias,
			hostname: state.config?.hostname,
			port: state.config?.port,
			username: state.config?.username,
			cwd: state.cwd ?? state.config?.cwd ?? this.pluginConfig.hosts[state.alias]?.cwd,
			status: state.status,
			lastUsed: state.lastUsed,
			lastError: state.lastError,
			activeChannels: state.activeChannels,
			requireApproval:
				state.config?.requireApproval ?? Boolean(this.pluginConfig.hosts[state.alias]?.requireApproval),
			authorized: this.authorizedHosts.has(state.alias),
			isDefault: state.alias === this.defaultHost,
		};
	}

	resetTurnBudget(): void {
		this.outputStore.resetTurn();
	}

	getOutputStats() {
		return this.outputStore.getStats();
	}

	readStoredOutput(
		outputId: string,
		options?: { offset?: number; limit?: number; tail?: number; maxBytes?: number },
	): OutputPage {
		return this.outputStore.readPage(outputId, options);
	}

	async resolveHost(alias: string): Promise<ResolvedHostConfig> {
		return resolveHostConfig(alias, this.pluginConfig, {
			sshConfigPath: this.sshConfigPath,
			homeDir: this.homeDir,
			useSshG: this.useSshG,
		});
	}

	private getOrCreateState(alias: string): InternalHostState {
		let state = this.hosts.get(alias);
		if (!state) {
			state = {
				alias,
				cwd: this.pluginConfig.hosts[alias]?.cwd,
				status: "idle",
				lastUsed: Date.now(),
				activeChannels: 0,
			};
			this.hosts.set(alias, state);
		}
		return state;
	}

	private resolveTargetHost(requestedHost?: string): string {
		const targetHost = requestedHost?.trim() || this.defaultHost;
		if (!targetHost) {
			const policy = this.pluginConfig.connectPolicy;
			if (policy !== "any") {
				const authorized = this.getAuthorizedHosts();
				const hint =
					authorized.length > 0
						? ` Authorized hosts in this session: ${authorized.join(", ")}. Pass host="..." or ask the user to run /ssh use <host>.`
						: ` No SSH host is authorized in this session (connectPolicy="${policy}"). Ask the user to run /ssh use <host>.`;
				throw new Error(`No SSH host specified and no default host is active.${hint}`);
			}

			const configured = this.listConfiguredHosts().map((h) => h.alias);
			const hint =
				configured.length > 0
					? ` Available hosts: ${configured.slice(0, 10).join(", ")}. Pass host="..." or run /ssh use <host>.`
					: ` Pass host="user@hostname" or configure hosts in ~/.ssh/config or ~/.pi/agent/ssh.json.`;
			throw new Error(`No SSH host specified and no default host is active.${hint}`);
		}
		return targetHost;
	}

	private async ensureHostAuthorized(
		targetHost: string,
		confirmConnect?: (info: { host: string }) => Promise<boolean>,
	): Promise<{ allowed: true } | { allowed: false; message: string }> {
		const policy = this.pluginConfig.connectPolicy;
		if (policy === "any" || this.authorizedHosts.has(targetHost)) {
			return { allowed: true };
		}

		if (policy === "prompt") {
			if (!confirmConnect) {
				return {
					allowed: false,
					message: `SSH host "${targetHost}" is not authorized and connectPolicy="prompt" requires interactive confirmation, which is unavailable in non-interactive mode. Ask the user to run /ssh use ${targetHost}.`,
				};
			}
			const approved = await confirmConnect({ host: targetHost });
			if (approved) {
				this.authorizeHost(targetHost);
				return { allowed: true };
			}
			return {
				allowed: false,
				message: `Connection to SSH host "${targetHost}" was denied by user.`,
			};
		}

		return {
			allowed: false,
			message: `SSH host "${targetHost}" is not authorized in this session (connectPolicy="authorized-only"). Ask the user to run /ssh use ${targetHost} to authorize and connect it.`,
		};
	}

	private resolveLocalPath(rawPath: string, localCwd?: string): string {
		const trimmed = rawPath.trim();
		if (!trimmed) {
			throw new Error("Local path cannot be empty.");
		}
		const expanded = expandHome(trimmed, this.homeDir);
		if (path.isAbsolute(expanded)) {
			return path.normalize(expanded);
		}
		const baseDir = localCwd ?? this.cwd ?? process.cwd();
		return path.resolve(baseDir, expanded);
	}

	async connect(
		alias: string,
		options: {
			confirmHostKey?: ConfirmHostKeyFn;
			promptAuth?: PromptAuthFn;
			forceReconnect?: boolean;
			timeoutMs?: number;
			signal?: AbortSignal;
		} = {},
	): Promise<HostStateSnapshot> {
		const resolvedAlias = alias.trim();
		const state = this.getOrCreateState(resolvedAlias);

		if (!options.forceReconnect && state.transport?.isConnected() && state.status === "connected") {
			state.lastUsed = Date.now();
			return this.toSnapshot(state);
		}

		if (!options.forceReconnect && state.connectPromise) {
			await state.connectPromise;
			return this.toSnapshot(state);
		}

		const connectWork = (async () => {
			if (state.transport) {
				state.unsubscribeDisconnect?.();
				state.unsubscribeDisconnect = undefined;
				try {
					await state.transport.close();
				} catch {
					// ignore
				}
				state.transport = undefined;
			}

			state.status = "connecting";
			state.lastError = undefined;
			this.emitStateChange();

			try {
				const resolved = await this.resolveHost(resolvedAlias);
				state.config = resolved;
				if (!state.cwd && resolved.cwd) {
					state.cwd = resolved.cwd;
				}

				const maxAttempts = 1 + Math.max(0, this.maxConnectTransientRetries);
				let lastError: unknown;
				let connectedTransport: SSHTransport | undefined;

				for (let attempt = 1; attempt <= maxAttempts; attempt++) {
					const transport = this.transportFactory({
						confirmHostKey: options.confirmHostKey,
						promptAuth: options.promptAuth,
						credentialCache: this.credentialCache,
						resolveJumpHost: (jumpTarget) => this.resolveHost(jumpTarget),
					});

					try {
						await transport.connect(resolved, {
							timeoutMs: options.timeoutMs,
							signal: options.signal,
						});
						connectedTransport = transport;
						break;
					} catch (err) {
						try {
							await transport.close();
						} catch {
							// ignore
						}
						lastError = err;
						const canRetry =
							attempt < maxAttempts &&
							err instanceof SshConnectError &&
							err.retryable &&
							!options.signal?.aborted;
						if (!canRetry) {
							throw err;
						}
						try {
							await delayAbortable(this.connectRetryDelayMs * attempt, options.signal);
						} catch {
							throw new SshConnectError(
								`SSH connect to ${resolved.alias} (${resolved.hostname}:${resolved.port}) aborted.`,
								{ reason: "aborted", retryable: false },
							);
						}
					}
				}

				if (!connectedTransport) {
					throw lastError ?? new Error(`Failed to connect to ${resolvedAlias}`);
				}

				state.transport = connectedTransport;
				state.status = "connected";
				state.lastUsed = Date.now();
				state.lastError = undefined;

				state.unsubscribeDisconnect = connectedTransport.onDisconnect((reason) => {
					if (state.transport === connectedTransport) {
						state.status = "disconnected";
						state.lastError = reason;
						this.emitStateChange();
					}
				});

				this.emitStateChange();
			} catch (err) {
				state.status = "error";
				state.lastError = err instanceof Error ? err.message : String(err);
				state.transport = undefined;
				this.emitStateChange();
				throw err;
			}
		})();

		state.connectPromise = connectWork;
		try {
			await connectWork;
		} finally {
			if (state.connectPromise === connectWork) {
				state.connectPromise = undefined;
			}
		}

		return this.toSnapshot(state);
	}

	private buildConnectFailureExecResponse(
		targetHost: string,
		cwd: string | undefined,
		command: string,
		startedAt: number,
		err: unknown,
		signal?: AbortSignal,
	): RunCommandResponse {
		const durationMs = Date.now() - startedAt;
		const emptyOut = this.outputStore.process("", { host: targetHost, command });

		if ((err instanceof SshConnectError && err.reason === "aborted") || signal?.aborted) {
			return {
				host: targetHost,
				cwd,
				status: "aborted",
				exitCode: null,
				durationMs,
				output: emptyOut,
				message: err instanceof Error ? err.message : "SSH connection aborted by caller.",
				connectReason: "aborted",
				...(err instanceof SshConnectError && err.phase ? { connectPhase: err.phase } : {}),
				retryable: false,
			};
		}

		if (err instanceof SshConnectError) {
			return {
				host: targetHost,
				cwd,
				status: "connect_failed",
				exitCode: null,
				durationMs,
				output: emptyOut,
				message: err.message,
				connectReason: err.reason,
				...(err.phase ? { connectPhase: err.phase } : {}),
				retryable: err.retryable,
			};
		}

		return {
			host: targetHost,
			cwd,
			status: "connect_failed",
			exitCode: null,
			durationMs,
			output: emptyOut,
			message: err instanceof Error ? err.message : String(err),
			connectReason: "unknown",
			retryable: false,
		};
	}

	async exec(request: RunCommandRequest): Promise<RunCommandResponse> {
		const startedAt = Date.now();
		const targetHost = this.resolveTargetHost(request.host);

		// Enforce session host authorization BEFORE resolving config, creating state, or connecting.
		const authCheck = await this.ensureHostAuthorized(targetHost, request.confirmConnect);
		if (!authCheck.allowed) {
			return {
				host: targetHost,
				cwd: request.cwd?.trim() || undefined,
				status: "denied",
				exitCode: null,
				durationMs: 0,
				output: this.outputStore.process("", { host: targetHost, command: request.command }),
				message: authCheck.message,
			};
		}

		const state = this.getOrCreateState(targetHost);
		const resolvedConfig = state.config ?? (await this.resolveHost(targetHost));
		state.config = resolvedConfig;
		const effectiveCwd = request.cwd?.trim() || state.cwd || resolvedConfig.cwd;

		// Enforce host-level approval policy in Runtime (never delegated to prompt only).
		if (resolvedConfig.requireApproval) {
			const approved = request.confirmApproval
				? await request.confirmApproval({
						host: targetHost,
						command: request.command,
						cwd: effectiveCwd,
					})
				: false;
			if (!approved) {
				return {
					host: targetHost,
					cwd: effectiveCwd,
					status: "denied",
					exitCode: null,
					durationMs: 0,
					output: this.outputStore.process("", { host: targetHost, command: request.command }),
					message: request.confirmApproval
						? `Execution on "${targetHost}" was denied by user.`
						: `Host "${targetHost}" requires interactive approval (requireApproval=true), which is unavailable in non-interactive mode.`,
				};
			}
		}

		const timeoutMs =
			request.timeoutSec !== undefined && request.timeoutSec > 0
				? Math.round(request.timeoutSec * 1000)
				: this.pluginConfig.defaultTimeoutSec * 1000;

		const connectTimeoutMs =
			request.timeoutSec !== undefined && request.timeoutSec > 0
				? Math.min(resolvedConfig.connectTimeoutMs, timeoutMs)
				: undefined;

		try {
			await this.connect(targetHost, {
				confirmHostKey: request.confirmHostKey,
				promptAuth: request.promptAuth,
				timeoutMs: connectTimeoutMs,
				signal: request.signal,
			});
		} catch (err) {
			return this.buildConnectFailureExecResponse(
				targetHost,
				effectiveCwd,
				request.command,
				startedAt,
				err,
				request.signal,
			);
		}

		const runOnce = async (): Promise<ExecResult> => {
			if (!state.transport || !state.transport.isConnected()) {
				throw new PreExecChannelError("SSH connection is not active.");
			}
			state.activeChannels += 1;
			state.lastUsed = Date.now();
			this.emitStateChange();
			try {
				return await state.transport.exec(request.command, {
					cwd: effectiveCwd,
					timeoutMs,
					signal: request.signal,
					onData: request.onData,
				});
			} finally {
				state.activeChannels = Math.max(0, state.activeChannels - 1);
				state.lastUsed = Date.now();
				this.emitStateChange();
			}
		};

		let result: ExecResult;
		try {
			result = await runOnce();
		} catch (err) {
			// Safe single reconnect ONLY when channel failed before remote execution began.
			if (err instanceof PreExecChannelError && !request.signal?.aborted) {
				try {
					await this.connect(targetHost, {
						confirmHostKey: request.confirmHostKey,
						promptAuth: request.promptAuth,
						forceReconnect: true,
						timeoutMs: connectTimeoutMs,
						signal: request.signal,
					});
				} catch (connectErr) {
					return this.buildConnectFailureExecResponse(
						targetHost,
						effectiveCwd,
						request.command,
						startedAt,
						connectErr,
						request.signal,
					);
				}
				result = await runOnce();
			} else {
				throw err;
			}
		}

		// Mid-execution connection drop: NEVER auto-retry because side effects are unknown!
		if (result.connectionLost) {
			state.status = "disconnected";
			state.lastError = "Connection dropped during command execution";
			this.emitStateChange();
		}

		const processed = this.outputStore.process(result.combined, {
			host: targetHost,
			command: request.command,
		});

		let status: RunCommandStatus;
		let message: string | undefined;
		if (result.aborted) {
			status = "aborted";
			message = "Command aborted by caller.";
		} else if (result.timedOut) {
			status = "timeout";
			message = `Command timed out after ${Math.round(timeoutMs / 1000)}s.`;
		} else if (result.connectionLost) {
			status = "connection_lost";
			message =
				"SSH connection dropped while the command was running. Execution outcome is UNKNOWN — do not blindly re-run non-idempotent commands before verifying remote state.";
		} else if (result.exitCode === 0) {
			status = "ok";
		} else {
			status = "nonzero";
		}

		return {
			host: targetHost,
			cwd: effectiveCwd,
			status,
			exitCode: result.exitCode,
			signal: result.signal,
			durationMs: result.durationMs,
			output: processed,
			message,
		};
	}

	async upload(request: TransferFileRequest): Promise<TransferFileResponse> {
		return this.transfer("upload", request);
	}

	async download(request: TransferFileRequest): Promise<TransferFileResponse> {
		return this.transfer("download", request);
	}

	private async transfer(
		direction: "upload" | "download",
		request: TransferFileRequest,
	): Promise<TransferFileResponse> {
		const startedAt = Date.now();
		const targetHost = this.resolveTargetHost(request.host);
		const resolvedLocalPath = this.resolveLocalPath(request.localPath, request.localCwd);
		const remotePathInput = request.remotePath.trim();
		if (!remotePathInput) {
			throw new Error("Remote path cannot be empty.");
		}

		// Enforce session host authorization BEFORE resolving config, creating state, or connecting.
		const authCheck = await this.ensureHostAuthorized(targetHost, request.confirmConnect);
		if (!authCheck.allowed) {
			return {
				host: targetHost,
				direction,
				status: "denied",
				localPath: resolvedLocalPath,
				remotePath: remotePathInput,
				filesTransferred: 0,
				directoriesCreated: 0,
				bytesTransferred: 0,
				durationMs: 0,
				files: [],
				truncatedFiles: false,
				message: authCheck.message,
			};
		}

		const state = this.getOrCreateState(targetHost);
		const resolvedConfig = state.config ?? (await this.resolveHost(targetHost));
		state.config = resolvedConfig;
		const effectiveCwd = state.cwd || resolvedConfig.cwd;

		// Enforce host-level approval policy in Runtime for file transfers too.
		if (resolvedConfig.requireApproval) {
			const summary =
				direction === "upload"
					? `sftp upload${request.recursive ? " (recursive)" : ""}: ${resolvedLocalPath} -> ${remotePathInput}`
					: `sftp download${request.recursive ? " (recursive)" : ""}: ${remotePathInput} -> ${resolvedLocalPath}`;
			const approved = request.confirmApproval
				? await request.confirmApproval({
						host: targetHost,
						command: summary,
						cwd: effectiveCwd,
					})
				: false;
			if (!approved) {
				return {
					host: targetHost,
					direction,
					status: "denied",
					localPath: resolvedLocalPath,
					remotePath: remotePathInput,
					filesTransferred: 0,
					directoriesCreated: 0,
					bytesTransferred: 0,
					durationMs: 0,
					files: [],
					truncatedFiles: false,
					message: request.confirmApproval
						? `SFTP ${direction} on "${targetHost}" was denied by user.`
						: `Host "${targetHost}" requires interactive approval (requireApproval=true), which is unavailable in non-interactive mode.`,
				};
			}
		}

		const timeoutMs =
			request.timeoutSec !== undefined && request.timeoutSec > 0
				? Math.round(request.timeoutSec * 1000)
				: DEFAULT_TRANSFER_TIMEOUT_SEC * 1000;

		const connectTimeoutMs =
			request.timeoutSec !== undefined && request.timeoutSec > 0
				? Math.min(resolvedConfig.connectTimeoutMs, timeoutMs)
				: undefined;

		const makeConnectFailure = (err: unknown): TransferFileResponse => {
			const isAborted = (err instanceof SshConnectError && err.reason === "aborted") || Boolean(request.signal?.aborted);
			return {
				host: targetHost,
				direction,
				status: isAborted ? "aborted" : "connect_failed",
				localPath: resolvedLocalPath,
				remotePath: remotePathInput,
				filesTransferred: 0,
				directoriesCreated: 0,
				bytesTransferred: 0,
				durationMs: Date.now() - startedAt,
				files: [],
				truncatedFiles: false,
				message: err instanceof Error ? err.message : String(err),
				connectReason: err instanceof SshConnectError ? err.reason : isAborted ? "aborted" : "unknown",
				...(err instanceof SshConnectError && err.phase ? { connectPhase: err.phase } : {}),
				retryable: err instanceof SshConnectError ? err.retryable : false,
			};
		};

		try {
			await this.connect(targetHost, {
				confirmHostKey: request.confirmHostKey,
				promptAuth: request.promptAuth,
				timeoutMs: connectTimeoutMs,
				signal: request.signal,
			});
		} catch (err) {
			return makeConnectFailure(err);
		}

		const runOnce = async (): Promise<SftpTransferResult> => {
			if (!state.transport || !state.transport.isConnected()) {
				throw new PreExecChannelError("SSH connection is not active.");
			}
			const transferMethod =
				direction === "upload" ? state.transport.upload?.bind(state.transport) : state.transport.download?.bind(state.transport);
			if (!transferMethod) {
				throw new Error(`SSH transport does not support SFTP ${direction}.`);
			}

			state.activeChannels += 1;
			state.lastUsed = Date.now();
			this.emitStateChange();
			try {
				if (direction === "upload") {
					return await state.transport.upload!(resolvedLocalPath, remotePathInput, {
						recursive: request.recursive,
						overwrite: request.overwrite,
						remoteCwd: effectiveCwd,
						timeoutMs,
						signal: request.signal,
						onProgress: request.onProgress,
					});
				}
				return await state.transport.download!(remotePathInput, resolvedLocalPath, {
					recursive: request.recursive,
					overwrite: request.overwrite,
					remoteCwd: effectiveCwd,
					timeoutMs,
					signal: request.signal,
					onProgress: request.onProgress,
				});
			} finally {
				state.activeChannels = Math.max(0, state.activeChannels - 1);
				state.lastUsed = Date.now();
				this.emitStateChange();
			}
		};

		let result: SftpTransferResult;
		try {
			try {
				result = await runOnce();
			} catch (err) {
				if (err instanceof PreExecChannelError && !request.signal?.aborted) {
					try {
						await this.connect(targetHost, {
							confirmHostKey: request.confirmHostKey,
							promptAuth: request.promptAuth,
							forceReconnect: true,
							timeoutMs: connectTimeoutMs,
							signal: request.signal,
						});
					} catch (connectErr) {
						return makeConnectFailure(connectErr);
					}
					result = await runOnce();
				} else {
					throw err;
				}
			}
		} catch (err) {
			return {
				host: targetHost,
				direction,
				status: "error",
				localPath: resolvedLocalPath,
				remotePath: remotePathInput,
				filesTransferred: 0,
				directoriesCreated: 0,
				bytesTransferred: 0,
				durationMs: Date.now() - startedAt,
				files: [],
				truncatedFiles: false,
				message: err instanceof Error ? err.message : String(err),
			};
		}

		if (result.connectionLost) {
			state.status = "disconnected";
			state.lastError = `Connection dropped during SFTP ${direction}`;
			this.emitStateChange();
		}

		let status: TransferStatus = "ok";
		let message: string | undefined;
		if (result.aborted) {
			status = "aborted";
			message = `SFTP ${direction} aborted by caller.`;
		} else if (result.timedOut) {
			status = "timeout";
			message = `SFTP ${direction} timed out after ${Math.round(timeoutMs / 1000)}s.`;
		} else if (result.connectionLost) {
			status = "connection_lost";
			message = `SSH connection dropped during SFTP ${direction}. Partial files may exist at destination — verify state before retrying.`;
		}

		return {
			host: targetHost,
			direction,
			status,
			localPath: result.localPath,
			remotePath: result.remotePath,
			filesTransferred: result.filesTransferred,
			directoriesCreated: result.directoriesCreated,
			bytesTransferred: result.bytesTransferred,
			durationMs: result.durationMs,
			files: result.files,
			truncatedFiles: result.truncatedFiles,
			message,
		};
	}

	async disconnect(alias?: string): Promise<string[]> {
		const disconnected: string[] = [];
		const trimmedAlias = alias?.trim();
		const targets = trimmedAlias
			? [trimmedAlias]
			: Array.from(new Set([...this.hosts.keys(), ...this.authorizedHosts]));

		for (const name of targets) {
			const wasAuthorized = this.authorizedHosts.delete(name);
			const state = this.hosts.get(name);
			if (!state) {
				if (wasAuthorized) {
					disconnected.push(name);
				}
				continue;
			}
			const hadTransport = Boolean(state.transport);
			state.unsubscribeDisconnect?.();
			state.unsubscribeDisconnect = undefined;
			if (state.transport) {
				try {
					await state.transport.close();
				} catch {
					// ignore
				}
				state.transport = undefined;
			}
			if (state.config) {
				this.credentialCache.clearHost(formatCredentialHostKey(state.config));
			}
			if (hadTransport || wasAuthorized || state.status === "connected" || state.status === "connecting") {
				disconnected.push(name);
			}
			state.status = "disconnected";
			state.activeChannels = 0;
		}

		if (!trimmedAlias) {
			this.authorizedHosts.clear();
			this.credentialCache.clearAll();
		}

		this.emitStateChange();
		return disconnected;
	}

	async dispose(): Promise<void> {
		await this.disconnect();
		this.authorizedHosts.clear();
		this.credentialCache.clearAll();
		this.outputStore.cleanup();
		this.hosts.clear();
		this.emitStateChange();
	}
}
