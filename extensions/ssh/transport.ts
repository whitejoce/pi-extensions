import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import { matchSshPattern, type ResolvedHostConfig } from "./config.js";
import {
	runSftpDownload,
	runSftpUpload,
	type SftpTransferOptions,
	type SftpTransferResult,
} from "./sftp.js";
import type {
	Ssh2AuthHandler as AuthHandlerMiddleware,
	Ssh2AuthMethod as AnyAuthMethod,
	Ssh2Client as Client,
	Ssh2ClientChannel as ClientChannel,
	Ssh2ConnectConfig as ConnectConfig,
	Ssh2Module,
	Ssh2SftpWrapper as SFTPWrapper,
	Ssh2Utils,
} from "./ssh2-types.js";

export type { SftpProgressInfo, SftpTransferOptions, SftpTransferResult } from "./sftp.js";

export interface ExecOptions {
	cwd?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	onData?: (chunk: string) => void;
}

export interface ExecResult {
	exitCode: number | null;
	signal?: string;
	stdout: string;
	stderr: string;
	combined: string;
	durationMs: number;
	timedOut: boolean;
	aborted: boolean;
	connectionLost: boolean;
}

export interface HostKeyPromptInfo {
	alias: string;
	hostname: string;
	port: number;
	keyType: string;
	fingerprint: string;
	signal?: AbortSignal;
}

export type ConfirmHostKeyFn = (info: HostKeyPromptInfo) => Promise<boolean>;

export interface AuthPromptRequest {
	kind: "password" | "passphrase" | "keyboard-interactive";
	alias: string;
	hostname: string;
	port: number;
	username: string;
	prompt: string;
	description?: string;
	echo: boolean;
	attempt?: number;
	keyPath?: string;
	signal?: AbortSignal;
}

export type PromptAuthFn = (request: AuthPromptRequest) => Promise<string | undefined>;

export interface ConnectOptions {
	timeoutMs?: number;
	signal?: AbortSignal;
}

export type ConnectFailureReason =
	| "timeout"
	| "aborted"
	| "auth_failed"
	| "auth_cancelled"
	| "auth_timeout"
	| "host_key_rejected"
	| "closed_before_ready"
	| "network"
	| "unknown";

export type ConnectPhase = "init" | "jump" | "tcp" | "handshake" | "auth" | "channel";

export class SshConnectError extends Error {
	readonly reason: ConnectFailureReason;
	readonly retryable: boolean;
	readonly phase?: ConnectPhase;

	constructor(
		message: string,
		options: { reason: ConnectFailureReason; retryable: boolean; phase?: ConnectPhase; cause?: unknown },
	) {
		super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = "SshConnectError";
		this.reason = options.reason;
		this.retryable = options.retryable;
		this.phase = options.phase;
	}
}

export interface CredentialCache {
	getPassword(hostKey: string): string | undefined;
	setPassword(hostKey: string, password: string): void;
	deletePassword(hostKey: string): void;
	getPassphrase(keyPath: string): string | undefined;
	setPassphrase(keyPath: string, passphrase: string): void;
	deletePassphrase(keyPath: string): void;
	clearHost(hostKey: string): void;
	clearAll(): void;
}

export function formatCredentialHostKey(host: Pick<ResolvedHostConfig, "username" | "hostname" | "port">): string {
	return `${host.username}@${host.hostname}:${host.port}`;
}

/**
 * In-memory per-session credential cache (never persisted to disk).
 * Allows seamless reconnects within the same session without re-prompting.
 */
export class MemoryCredentialCache implements CredentialCache {
	private readonly passwords = new Map<string, string>();
	private readonly passphrases = new Map<string, string>();

	getPassword(hostKey: string): string | undefined {
		return this.passwords.get(hostKey);
	}

	setPassword(hostKey: string, password: string): void {
		this.passwords.set(hostKey, password);
	}

	deletePassword(hostKey: string): void {
		this.passwords.delete(hostKey);
	}

	getPassphrase(keyPath: string): string | undefined {
		return this.passphrases.get(path.resolve(keyPath));
	}

	setPassphrase(keyPath: string, passphrase: string): void {
		this.passphrases.set(path.resolve(keyPath), passphrase);
	}

	deletePassphrase(keyPath: string): void {
		this.passphrases.delete(path.resolve(keyPath));
	}

	clearHost(hostKey: string): void {
		this.passwords.delete(hostKey);
	}

	clearAll(): void {
		this.passwords.clear();
		this.passphrases.clear();
	}
}

export interface SSHTransport {
	connect(host: ResolvedHostConfig, options?: ConnectOptions): Promise<void>;
	exec(command: string, options?: ExecOptions): Promise<ExecResult>;
	upload?(localPath: string, remotePath: string, options?: SftpTransferOptions): Promise<SftpTransferResult>;
	download?(remotePath: string, localPath: string, options?: SftpTransferOptions): Promise<SftpTransferResult>;
	close(): Promise<void>;
	isConnected(): boolean;
	onDisconnect(listener: (reason?: string) => void): () => void;
}

/**
 * Thrown when opening an SSH exec channel fails before the remote command begins running.
 * Safe for the runtime to reconnect once and retry channel creation.
 */
export class PreExecChannelError extends Error {
	constructor(message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "PreExecChannelError";
	}
}

export function shellQuotePosix(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Wrap a command with an explicit `cd` prefix without changing command precedence or heredoc syntax.
 * If `cd` fails, exits immediately without executing the command.
 */
export function buildRemoteCommand(command: string, cwd?: string): string {
	if (!cwd || !cwd.trim()) return command;
	const trimmed = cwd.trim();
	let cdTarget: string;
	if (trimmed === "~") {
		cdTarget = "~";
	} else if (trimmed.startsWith("~/")) {
		cdTarget = `~/${shellQuotePosix(trimmed.slice(2))}`;
	} else {
		cdTarget = shellQuotePosix(trimmed);
	}
	return `cd -- ${cdTarget} || exit $?\n${command}`;
}

export function parseHostKeyType(keyBlob: Buffer): string {
	if (keyBlob.length < 4) return "unknown";
	const len = keyBlob.readUInt32BE(0);
	if (len <= 0 || 4 + len > keyBlob.length) return "unknown";
	return keyBlob.subarray(4, 4 + len).toString("ascii");
}

export function formatHostKeyFingerprint(keyBlob: Buffer): string {
	const digest = crypto.createHash("sha256").update(keyBlob).digest("base64").replace(/=+$/, "");
	return `SHA256:${digest}`;
}

export function formatKnownHostsTarget(hostname: string, port: number): string {
	return port === 22 ? hostname : `[${hostname}]:${port}`;
}

function matchHashedKnownHost(pattern: string, target: string): boolean {
	// OpenSSH hashed host format: |1|<base64-salt>|<base64-hmac-sha1>
	if (!pattern.startsWith("|1|")) return false;
	const parts = pattern.split("|");
	if (parts.length !== 4) return false;
	const saltB64 = parts[2];
	const expectedHashB64 = parts[3];
	if (!saltB64 || !expectedHashB64) return false;

	try {
		const salt = Buffer.from(saltB64, "base64");
		const expected = Buffer.from(expectedHashB64, "base64");
		const actual = crypto.createHmac("sha1", salt).update(target, "utf8").digest();
		return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
	} catch {
		return false;
	}
}

function knownHostPatternMatches(hostField: string, targets: string[]): boolean {
	const patterns = hostField.split(",").filter(Boolean);
	let matched = false;

	for (const rawPattern of patterns) {
		if (rawPattern.startsWith("!")) {
			const negated = rawPattern.slice(1);
			if (targets.some((t) => matchSshPattern(negated, t))) {
				return false;
			}
			continue;
		}
		if (rawPattern.startsWith("|1|")) {
			if (targets.some((t) => matchHashedKnownHost(rawPattern, t))) {
				matched = true;
			}
		} else if (targets.some((t) => matchSshPattern(rawPattern, t))) {
			matched = true;
		}
	}

	return matched;
}

export type KnownHostsCheckResult =
	| { status: "match"; keyType: string; fingerprint: string }
	| { status: "unknown"; keyType: string; fingerprint: string }
	| { status: "mismatch"; keyType: string; fingerprint: string; file: string; line: number; expectedKeyType: string }
	| { status: "revoked"; keyType: string; fingerprint: string; file: string; line: number };

export function verifyKnownHostKey(
	hostname: string,
	port: number,
	keyBlob: Buffer,
	knownHostsFiles: string[],
): KnownHostsCheckResult {
	const keyType = parseHostKeyType(keyBlob);
	const keyB64 = keyBlob.toString("base64");
	const fingerprint = formatHostKeyFingerprint(keyBlob);

	const targets = port === 22 ? [hostname, `[${hostname}]:22`] : [`[${hostname}]:${port}`];
	let mismatch: { file: string; line: number; expectedKeyType: string } | null = null;

	for (const filePath of knownHostsFiles) {
		if (!fs.existsSync(filePath)) continue;
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf8");
		} catch {
			continue;
		}

		const lines = content.split(/\r?\n/);
		for (let i = 0; i < lines.length; i++) {
			const trimmed = lines[i].trim();
			if (!trimmed || trimmed.startsWith("#")) continue;

			const fields = trimmed.split(/\s+/);
			let marker: string | null = null;
			let idx = 0;
			if (fields[0]?.startsWith("@")) {
				marker = fields[0];
				idx = 1;
			}
			const hostField = fields[idx];
			const entryKeyType = fields[idx + 1];
			const entryKeyB64 = fields[idx + 2];
			if (!hostField || !entryKeyType || !entryKeyB64) continue;
			if (marker === "@cert-authority") continue;

			if (!knownHostPatternMatches(hostField, targets)) continue;

			if (marker === "@revoked") {
				if (entryKeyType === keyType && entryKeyB64 === keyB64) {
					return { status: "revoked", keyType, fingerprint, file: filePath, line: i + 1 };
				}
				continue;
			}

			if (entryKeyType === keyType && entryKeyB64 === keyB64) {
				return { status: "match", keyType, fingerprint };
			}

			if (!mismatch || entryKeyType === keyType) {
				mismatch = { file: filePath, line: i + 1, expectedKeyType: entryKeyType };
			}
		}
	}

	if (mismatch) {
		return {
			status: "mismatch",
			keyType,
			fingerprint,
			file: mismatch.file,
			line: mismatch.line,
			expectedKeyType: mismatch.expectedKeyType,
		};
	}

	return { status: "unknown", keyType, fingerprint };
}

export function appendKnownHostKey(
	knownHostsFile: string,
	hostname: string,
	port: number,
	keyBlob: Buffer,
): void {
	const keyType = parseHostKeyType(keyBlob);
	const keyB64 = keyBlob.toString("base64");
	const target = formatKnownHostsTarget(hostname, port);
	const line = `${target} ${keyType} ${keyB64}\n`;

	const dir = path.dirname(knownHostsFile);
	if (!fs.existsSync(dir)) {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	}
	fs.appendFileSync(knownHostsFile, line, { encoding: "utf8", mode: 0o600 });
}

function detectSshAgent(): string | undefined {
	if (process.env.SSH_AUTH_SOCK) {
		return process.env.SSH_AUTH_SOCK;
	}
	if (process.platform === "win32") {
		return "\\\\.\\pipe\\openssh-ssh-agent";
	}
	return undefined;
}

function probeSshAgent(agentPath: string): Promise<boolean> {
	if (agentPath === "pageant") return Promise.resolve(true);
	return new Promise((resolve) => {
		let settled = false;
		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			socket.destroy();
			resolve(ok);
		};
		const socket = net.connect(agentPath);
		const timer = setTimeout(() => finish(false), 200);
		socket.once("connect", () => finish(true));
		socket.once("error", () => finish(false));
	});
}

interface LoadedPrivateKey {
	path: string;
	key: Buffer;
	encrypted: boolean;
}

let ssh2ModulePromise: Promise<Ssh2Module> | null = null;

async function loadSsh2(): Promise<Ssh2Module> {
	if (!ssh2ModulePromise) {
		ssh2ModulePromise = (async () => {
			let raw: unknown;
			try {
				const require = createRequire(import.meta.url);
				raw = require("ssh2");
			} catch (reqErr) {
				const code = (reqErr as NodeJS.ErrnoException | null)?.code;
				if (code === "ERR_REQUIRE_ESM") {
					const specifier: string = "ssh2";
					raw = await import(specifier);
				} else {
					throw reqErr;
				}
			}
			const mod = raw as ({ default?: Partial<Ssh2Module> } & Partial<Ssh2Module>) | null | undefined;
			const resolved =
				mod?.Client && mod?.utils?.parseKey
					? (mod as Ssh2Module)
					: mod?.default?.Client && mod?.default?.utils?.parseKey
						? (mod.default as Ssh2Module)
						: undefined;
			if (!resolved) {
				throw new Error('Loaded "ssh2" module does not export Client and utils.parseKey.');
			}
			return resolved;
		})().catch((err) => {
			ssh2ModulePromise = null;
			throw new SshConnectError(
				`Failed to load "ssh2" dependency: ${err instanceof Error ? err.message : String(err)}. Ensure package dependencies are installed.`,
				{ reason: "unknown", retryable: false, phase: "init", cause: err },
			);
		});
	}
	return ssh2ModulePromise;
}

function isEncryptedKeyError(err: Error): boolean {
	return /encrypt|passphrase|cipher|bad decrypt/i.test(err.message);
}

function isValidPrivateKey(parsed: ReturnType<Ssh2Utils["parseKey"]>): boolean {
	if (parsed instanceof Error) return false;
	if (Array.isArray(parsed)) {
		return parsed.some((entry) => typeof entry?.isPrivateKey === "function" && entry.isPrivateKey());
	}
	return typeof parsed?.isPrivateKey === "function" && parsed.isPrivateKey();
}

function loadReadablePrivateKeys(
	identityFiles: string[],
	ssh2Utils: Ssh2Utils,
): {
	unencrypted: LoadedPrivateKey[];
	encrypted: LoadedPrivateKey[];
} {
	const unencrypted: LoadedPrivateKey[] = [];
	const encrypted: LoadedPrivateKey[] = [];
	const seen = new Set<string>();
	for (const filePath of identityFiles) {
		const resolved = path.resolve(filePath);
		if (seen.has(resolved)) continue;
		seen.add(resolved);
		try {
			if (!fs.existsSync(resolved)) continue;
			if (!fs.statSync(resolved).isFile()) continue;
			const buf = fs.readFileSync(resolved);
			if (buf.length === 0) continue;

			const parsed = ssh2Utils.parseKey(buf);
			if (parsed instanceof Error) {
				if (isEncryptedKeyError(parsed)) {
					encrypted.push({ path: resolved, key: buf, encrypted: true });
				}
				continue;
			}
			if (isValidPrivateKey(parsed)) {
				unencrypted.push({ path: resolved, key: buf, encrypted: false });
			}
		} catch {
			// Skip unreadable keys.
		}
	}
	return { unencrypted, encrypted };
}

export interface Ssh2TransportOptions {
	confirmHostKey?: ConfirmHostKeyFn;
	promptAuth?: PromptAuthFn;
	credentialCache?: CredentialCache;
	resolveJumpHost?: (jumpTarget: string) => Promise<ResolvedHostConfig>;
}

const MAX_INTERACTIVE_AUTH_ATTEMPTS = 3;

function isTransientNetworkError(err: Error): boolean {
	const code = (err as NodeJS.ErrnoException).code;
	if (code === "ECONNRESET" || code === "EPIPE" || code === "ECONNABORTED") {
		return true;
	}
	return (
		/\b(ECONNRESET|EPIPE|ECONNABORTED|socket hang up|read ECONNRESET)\b/i.test(err.message) ||
		/connection lost before handshake|lost before handshake|unexpected eof/i.test(err.message)
	);
}

export class Ssh2Transport implements SSHTransport {
	private client: Client | null = null;
	private jumpClients: Client[] = [];
	private connected = false;
	private disconnectListeners = new Set<(reason?: string) => void>();
	private readonly confirmHostKey?: ConfirmHostKeyFn;
	private readonly promptAuth?: PromptAuthFn;
	private readonly credentialCache?: CredentialCache;
	private readonly resolveJumpHost?: (jumpTarget: string) => Promise<ResolvedHostConfig>;

	constructor(options: Ssh2TransportOptions = {}) {
		this.confirmHostKey = options.confirmHostKey;
		this.promptAuth = options.promptAuth;
		this.credentialCache = options.credentialCache;
		this.resolveJumpHost = options.resolveJumpHost;
	}

	isConnected(): boolean {
		return this.connected && this.client !== null;
	}

	onDisconnect(listener: (reason?: string) => void): () => void {
		this.disconnectListeners.add(listener);
		return () => {
			this.disconnectListeners.delete(listener);
		};
	}

	private notifyDisconnect(reason?: string): void {
		const wasConnected = this.connected;
		this.connected = false;
		if (!wasConnected) return;
		for (const listener of this.disconnectListeners) {
			try {
				listener(reason);
			} catch {
				// Isolate listener failures.
			}
		}
	}

	async connect(host: ResolvedHostConfig, options: ConnectOptions = {}): Promise<void> {
		await this.close();

		if (options.signal?.aborted) {
			throw new SshConnectError(`SSH connect to ${host.alias} (${host.hostname}:${host.port}) aborted.`, {
				reason: "aborted",
				retryable: false,
				phase: "init",
			});
		}

		let sock: Duplex | undefined;
		const jumpClients: Client[] = [];

		try {
			if (host.proxyJump && host.proxyJump.trim()) {
				const hops = host.proxyJump
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean);

				if (hops.length > 0) {
					if (!this.resolveJumpHost) {
						throw new SshConnectError(
							`Host "${host.alias}" requires ProxyJump (${host.proxyJump}), but no jump host resolver is configured.`,
							{ reason: "unknown", retryable: false, phase: "jump" },
						);
					}

					let currentSock: Duplex | undefined;
					for (let i = 0; i < hops.length; i++) {
						const hopConfig = await this.resolveJumpHost(hops[i]);
						const jumpClient = await this.connectSingleClient(hopConfig, currentSock, options);
						jumpClients.push(jumpClient);

						const nextTarget =
							i + 1 < hops.length ? await this.resolveJumpHost(hops[i + 1]) : host;
						currentSock = await new Promise<Duplex>((resolve, reject) => {
							jumpClient.forwardOut(
								"127.0.0.1",
								0,
								nextTarget.hostname,
								nextTarget.port,
								(err, stream) => {
									if (err) {
										reject(
											new SshConnectError(
												`ProxyJump forwardOut to ${nextTarget.hostname}:${nextTarget.port} failed: ${err.message}`,
												{
													reason: "network",
													retryable: isTransientNetworkError(err),
													phase: "jump",
													cause: err,
												},
											),
										);
									} else {
										resolve(stream);
									}
								},
							);
						});
					}
					sock = currentSock;
				}
			}

			const client = await this.connectSingleClient(host, sock, options);
			this.client = client;
			this.jumpClients = jumpClients;
			this.connected = true;

			client.on("close", () => {
				this.client = null;
				this.cleanupJumpClients();
				this.notifyDisconnect("connection closed");
			});

			client.on("end", () => {
				this.notifyDisconnect("connection ended");
			});

			client.on("error", (err) => {
				this.notifyDisconnect(err.message);
			});
		} catch (err) {
			for (const jc of jumpClients) {
				try {
					jc.end();
				} catch {
					// ignore
				}
			}
			throw err;
		}
	}

	private async connectSingleClient(
		host: ResolvedHostConfig,
		sock?: Duplex,
		options: ConnectOptions = {},
	): Promise<Client> {
		const { Client: Ssh2ClientCtor, utils: ssh2Utils } = await loadSsh2();
		const { unencrypted: unencryptedKeys, encrypted: encryptedKeys } = loadReadablePrivateKeys(
			host.identityFiles,
			ssh2Utils,
		);
		const candidateAgent = host.identitiesOnly ? undefined : detectSshAgent();
		const agent = candidateAgent && (await probeSshAgent(candidateAgent)) ? candidateAgent : undefined;
		const credKey = formatCredentialHostKey(host);

		const effectiveTimeoutMs =
			options.timeoutMs && options.timeoutMs > 0
				? Math.min(host.connectTimeoutMs, options.timeoutMs)
				: host.connectTimeoutMs;

		return new Promise((resolve, reject) => {
			if (options.signal?.aborted) {
				reject(
					new SshConnectError(`SSH connect to ${host.alias} (${host.hostname}:${host.port}) aborted.`, {
						reason: "aborted",
						retryable: false,
						phase: "init",
					}),
				);
				return;
			}

			const client = new Ssh2ClientCtor();
			const promptAbort = new AbortController();

			let settled = false;
			let phase: ConnectPhase = sock ? "handshake" : "tcp";
			let hostKeyRejectReason: string | null = null;
			let userCancelledAuth = false;
			let waitingForInteractiveAuth = false;

			// Pausable handshake timeout so interactive prompts (host key / password / passphrase)
			// never trigger a false handshake timeout while waiting on the user.
			let remainingTimeoutMs = effectiveTimeoutMs;
			let timeoutStartedAt = 0;
			let handshakeTimer: ReturnType<typeof setTimeout> | undefined;

			const clearHandshakeTimer = () => {
				if (handshakeTimer) {
					clearTimeout(handshakeTimer);
					handshakeTimer = undefined;
				}
			};

			const startHandshakeTimer = () => {
				clearHandshakeTimer();
				if (settled || remainingTimeoutMs <= 0) return;
				timeoutStartedAt = Date.now();
				handshakeTimer = setTimeout(() => {
					const timeoutSecLabel =
						effectiveTimeoutMs >= 1000
							? `${Math.round((effectiveTimeoutMs / 1000) * 10) / 10}s`
							: `${effectiveTimeoutMs}ms`;
					finishReject(
						new SshConnectError(
							`SSH connect to ${host.alias} (${host.hostname}:${host.port}) timed out after ${timeoutSecLabel}.`,
							{ reason: "timeout", retryable: false, phase },
						),
					);
				}, remainingTimeoutMs);
			};

			const pauseHandshakeTimer = () => {
				if (!handshakeTimer) return;
				const elapsed = Date.now() - timeoutStartedAt;
				remainingTimeoutMs = Math.max(Math.min(effectiveTimeoutMs, 5_000), remainingTimeoutMs - elapsed);
				clearHandshakeTimer();
			};

			const resumeHandshakeTimer = () => {
				if (settled) return;
				remainingTimeoutMs = Math.max(Math.min(effectiveTimeoutMs, 5_000), remainingTimeoutMs);
				startHandshakeTimer();
			};

			const onExternalAbort = () => {
				finishReject(
					new SshConnectError(`SSH connect to ${host.alias} (${host.hostname}:${host.port}) aborted.`, {
						reason: "aborted",
						retryable: false,
						phase,
					}),
				);
			};

			options.signal?.addEventListener("abort", onExternalAbort, { once: true });

			const cleanupConnect = () => {
				clearHandshakeTimer();
				options.signal?.removeEventListener("abort", onExternalAbort);
				if (!promptAbort.signal.aborted) {
					promptAbort.abort();
				}
			};

			const finishReject = (err: Error) => {
				if (settled) return;
				settled = true;
				cleanupConnect();
				// Keep a no-op error listener on the dying client so late ssh2 teardown
				// errors (e.g. "Connection lost before handshake" after ECONNRESET) never
				// escape as unhandled EventEmitter 'error' exceptions.
				try {
					client.end();
				} catch {
					// ignore
				}
				reject(err);
			};

			// Authentication state tracked across ssh2 authHandler callbacks.
			let agentTried = false;
			let unencryptedIdx = 0;
			let encryptedIdx = 0;
			let noneTried = false;
			let triedCachedPassword = false;
			let passwordAttempts = 0;
			let kbdAttempts = 0;
			let pendingPassword: { value: string; fromCache: boolean } | undefined;
			let pendingPassphrase: { keyPath: string; value: string; fromCache: boolean } | undefined;
			const triedMethods: string[] = [];
			const skippedEncryptedKeys: string[] = [];
			let lastAuthsLeft: string[] | null = null;

			const finishResolve = () => {
				if (settled) return;
				settled = true;
				cleanupConnect();
				if (pendingPassword && !pendingPassword.fromCache) {
					this.credentialCache?.setPassword(credKey, pendingPassword.value);
				}
				if (pendingPassphrase && !pendingPassphrase.fromCache) {
					this.credentialCache?.setPassphrase(pendingPassphrase.keyPath, pendingPassphrase.value);
				}
				resolve(client);
			};

			const formatAuthFailure = (baseMessage: string): string => {
				const hints: string[] = [];
				if (triedMethods.length > 0) {
					hints.push(`tried: ${Array.from(new Set(triedMethods)).join(", ")}`);
				} else {
					hints.push("no usable SSH keys found");
				}
				if (!host.identitiesOnly && !agent) {
					hints.push("ssh-agent unavailable");
				}
				if (skippedEncryptedKeys.length > 0) {
					hints.push(`encrypted key(s) skipped: ${skippedEncryptedKeys.join(", ")}`);
				}
				if (lastAuthsLeft && lastAuthsLeft.length > 0) {
					hints.push(`server accepts: ${lastAuthsLeft.join(", ")}`);
				}
				const serverAllowsInteractive =
					!lastAuthsLeft ||
					lastAuthsLeft.includes("password") ||
					lastAuthsLeft.includes("keyboard-interactive");
				if (!this.promptAuth && serverAllowsInteractive) {
					hints.push("interactive password prompt unavailable in non-interactive mode");
				}
				return `SSH connect to ${host.alias} (${host.hostname}:${host.port}) failed: ${baseMessage} (${hints.join("; ")}).`;
			};

			const onConnectError = (err: Error) => {
				if (settled) return;
				if (hostKeyRejectReason) {
					finishReject(
						new SshConnectError(hostKeyRejectReason, {
							reason: "host_key_rejected",
							retryable: false,
							phase: "handshake",
							cause: err,
						}),
					);
					return;
				}
				if (userCancelledAuth) {
					finishReject(
						new SshConnectError(
							`SSH authentication to ${host.alias} (${host.hostname}:${host.port}) cancelled by user.`,
							{ reason: "auth_cancelled", retryable: false, phase: "auth", cause: err },
						),
					);
					return;
				}
				const errWithLevel = err as Error & { level?: string };
				if (errWithLevel.level === "client-authentication") {
					if (pendingPassword?.fromCache) {
						this.credentialCache?.deletePassword(credKey);
					}
					finishReject(
						new SshConnectError(formatAuthFailure(err.message), {
							reason: "auth_failed",
							retryable: false,
							phase: "auth",
							cause: err,
						}),
					);
					return;
				}
				const inferredPhase: ConnectPhase =
					errWithLevel.level === "client-socket"
						? "tcp"
						: errWithLevel.level === "client-ssh" ||
								errWithLevel.level === "protocol" ||
								/handshake/i.test(err.message)
							? "handshake"
							: phase;
				finishReject(
					new SshConnectError(
						`SSH connect to ${host.alias} (${host.hostname}:${host.port}) failed: ${err.message}`,
						{
							reason: "network",
							retryable: !waitingForInteractiveAuth && isTransientNetworkError(err),
							phase: inferredPhase,
							cause: err,
						},
					),
				);
			};

			client.once("ready", () => {
				client.removeListener("error", onConnectError);
				finishResolve();
			});
			client.on("error", onConnectError);
			client.once("close", () => {
				if (!settled) {
					if (userCancelledAuth) {
						finishReject(
							new SshConnectError(
								`SSH authentication to ${host.alias} (${host.hostname}:${host.port}) cancelled by user.`,
								{ reason: "auth_cancelled", retryable: false, phase: "auth" },
							),
						);
						return;
					}
					if (hostKeyRejectReason) {
						finishReject(
							new SshConnectError(hostKeyRejectReason, {
								reason: "host_key_rejected",
								retryable: false,
								phase: "handshake",
							}),
						);
						return;
					}
					if (waitingForInteractiveAuth) {
						finishReject(
							new SshConnectError(
								`SSH connection to ${host.alias} (${host.hostname}:${host.port}) closed by server while waiting for interactive authentication (e.g. sshd LoginGraceTime expired).`,
								{ reason: "auth_timeout", retryable: false, phase: "auth" },
							),
						);
						return;
					}
					finishReject(
						new SshConnectError(
							`SSH connection to ${host.alias} (${host.hostname}:${host.port}) closed before ready.`,
							{ reason: "closed_before_ready", retryable: true, phase },
						),
					);
				}
			});

			const stopAuth = (next: (auth: AnyAuthMethod) => void) => {
				// ssh2 expects boolean `false` at runtime to terminate auth attempts cleanly.
				(next as unknown as (auth: false) => void)(false);
			};

			const promptEncryptedKey = async (
				keyEntry: LoadedPrivateKey,
				next: (auth: AnyAuthMethod) => void,
			) => {
				const promptFn = this.promptAuth;
				if (!promptFn) {
					skippedEncryptedKeys.push(path.basename(keyEntry.path));
					return false;
				}

				for (let attempt = 1; attempt <= MAX_INTERACTIVE_AUTH_ATTEMPTS; attempt++) {
					if (settled) return true;
					pauseHandshakeTimer();
					waitingForInteractiveAuth = true;
					let passphrase: string | undefined;
					try {
						passphrase = await promptFn({
							kind: "passphrase",
							alias: host.alias,
							hostname: host.hostname,
							port: host.port,
							username: host.username,
							prompt: `Passphrase for key ${path.basename(keyEntry.path)}`,
							description:
								attempt > 1
									? `Incorrect passphrase for ${keyEntry.path}, please try again (Esc to skip key).`
									: `Enter passphrase for encrypted key ${keyEntry.path} (Esc to skip key).`,
							echo: false,
							attempt,
							keyPath: keyEntry.path,
							signal: promptAbort.signal,
						});
					} finally {
						waitingForInteractiveAuth = false;
						resumeHandshakeTimer();
					}

					if (settled) return true;
					if (passphrase === undefined) {
						skippedEncryptedKeys.push(path.basename(keyEntry.path));
						return false;
					}

					const parsed = ssh2Utils.parseKey(keyEntry.key, passphrase);
					if (isValidPrivateKey(parsed)) {
						pendingPassphrase = { keyPath: keyEntry.path, value: passphrase, fromCache: false };
						triedMethods.push(`publickey (${path.basename(keyEntry.path)})`);
						next({
							type: "publickey",
							username: host.username,
							key: keyEntry.key,
							passphrase,
						});
						return true;
					}
				}

				skippedEncryptedKeys.push(path.basename(keyEntry.path));
				return false;
			};

			const authHandler: AuthHandlerMiddleware = (authsLeft, partialSuccess, next) => {
				if (settled) return;
				phase = "auth";
				if (Array.isArray(authsLeft)) {
					lastAuthsLeft = authsLeft;
				}

				// If a previously attempted cached password was rejected by the server, evict it immediately.
				if (pendingPassword) {
					if (pendingPassword.fromCache) {
						this.credentialCache?.deletePassword(credKey);
					}
					pendingPassword = undefined;
				}
				if (pendingPassphrase && !partialSuccess) {
					pendingPassphrase = undefined;
				}

				const serverAllows = (method: string) =>
					!Array.isArray(authsLeft) || authsLeft.includes(method as (typeof authsLeft)[number]);

				// 1. SSH agent
				if (!agentTried && agent && serverAllows("publickey")) {
					agentTried = true;
					triedMethods.push("agent");
					return next({
						type: "agent",
						username: host.username,
						agent,
					});
				}

				// 2. Unencrypted private keys
				if (unencryptedIdx < unencryptedKeys.length && serverAllows("publickey")) {
					const k = unencryptedKeys[unencryptedIdx++];
					triedMethods.push(`publickey (${path.basename(k.path)})`);
					return next({
						type: "publickey",
						username: host.username,
						key: k.key,
					});
				}

				// 3. Probe `none` if we haven't queried server's allowed methods yet.
				if (!noneTried && !Array.isArray(authsLeft)) {
					noneTried = true;
					return next({
						type: "none",
						username: host.username,
					});
				}

				// 4. Encrypted private keys (try cached passphrase first, then interactive prompt)
				if (encryptedIdx < encryptedKeys.length && serverAllows("publickey")) {
					const k = encryptedKeys[encryptedIdx++];
					const cachedPass = this.credentialCache?.getPassphrase(k.path);
					if (cachedPass !== undefined) {
						const parsed = ssh2Utils.parseKey(k.key, cachedPass);
						if (isValidPrivateKey(parsed)) {
							pendingPassphrase = { keyPath: k.path, value: cachedPass, fromCache: true };
							triedMethods.push(`publickey (${path.basename(k.path)}, cached)`);
							return next({
								type: "publickey",
								username: host.username,
								key: k.key,
								passphrase: cachedPass,
							});
						}
						this.credentialCache?.deletePassphrase(k.path);
					}

					if (!this.promptAuth) {
						skippedEncryptedKeys.push(path.basename(k.path));
						// Continue checking remaining encrypted keys (some may have cached passphrases).
						return authHandler(authsLeft, partialSuccess, next);
					}

					void promptEncryptedKey(k, next).then((sent) => {
						if (!sent && !settled) {
							// Re-enter auth flow to try remaining encrypted keys or password/kbd-interactive.
							authHandler(authsLeft, partialSuccess, next);
						}
					});
					return;
				}

				// 5a. Cached per-session password authentication (seamless reconnect without re-prompting)
				if (!triedCachedPassword && host.passwordAuthentication && serverAllows("password")) {
					const cachedPw = this.credentialCache?.getPassword(credKey);
					if (cachedPw !== undefined) {
						triedCachedPassword = true;
						pendingPassword = { value: cachedPw, fromCache: true };
						triedMethods.push("password (cached)");
						return next({
							type: "password",
							username: host.username,
							password: cachedPw,
						});
					}
				}

				// 5b. Password authentication (interactive prompt)
				if (
					this.promptAuth &&
					host.passwordAuthentication &&
					serverAllows("password") &&
					passwordAttempts < MAX_INTERACTIVE_AUTH_ATTEMPTS
				) {
					passwordAttempts += 1;
					const attempt = passwordAttempts;
					const promptFn = this.promptAuth;
					pauseHandshakeTimer();
					waitingForInteractiveAuth = true;
					void promptFn({
						kind: "password",
						alias: host.alias,
						hostname: host.hostname,
						port: host.port,
						username: host.username,
						prompt: `Password for ${host.username}@${host.hostname}`,
						description:
							attempt > 1
								? "Permission denied, please try again."
								: `Authenticate to ${host.alias} (${host.hostname}:${host.port})`,
						echo: false,
						attempt,
						signal: promptAbort.signal,
					})
						.then((password) => {
							waitingForInteractiveAuth = false;
							resumeHandshakeTimer();
							if (settled) return;
							if (password === undefined) {
								userCancelledAuth = true;
								stopAuth(next);
								return;
							}
							pendingPassword = { value: password, fromCache: false };
							triedMethods.push("password");
							next({
								type: "password",
								username: host.username,
								password,
							});
						})
						.catch(() => {
							waitingForInteractiveAuth = false;
							resumeHandshakeTimer();
							if (settled) return;
							userCancelledAuth = true;
							stopAuth(next);
						});
					return;
				}

				// 6. Keyboard-interactive authentication (PAM password / 2FA / OTP)
				// Avoid prompting 3 extra times if password auth already failed (unless partialSuccess requires a 2nd factor).
				if (
					this.promptAuth &&
					host.kbdInteractiveAuthentication &&
					serverAllows("keyboard-interactive") &&
					(passwordAttempts === 0 || partialSuccess) &&
					kbdAttempts < MAX_INTERACTIVE_AUTH_ATTEMPTS
				) {
					kbdAttempts += 1;
					const attempt = kbdAttempts;
					const promptFn = this.promptAuth;
					triedMethods.push("keyboard-interactive");
					return next({
						type: "keyboard-interactive",
						username: host.username,
						prompt: (name, instructions, _lang, prompts, finish) => {
							if (settled) return;
							if (prompts.length === 0) {
								finish([]);
								return;
							}
							void (async () => {
								const answers: string[] = [];
								pauseHandshakeTimer();
								waitingForInteractiveAuth = true;
								try {
									for (const item of prompts) {
										if (settled) return;
										const descParts = [name?.trim(), instructions?.trim()].filter(Boolean);
										if (attempt > 1 && descParts.length === 0) {
											descParts.push("Authentication failed, please try again.");
										}
										const answer = await promptFn({
											kind: "keyboard-interactive",
											alias: host.alias,
											hostname: host.hostname,
											port: host.port,
											username: host.username,
											prompt: item.prompt.trim() || `Response for ${host.username}@${host.hostname}`,
											description:
												descParts.length > 0
													? descParts.join("\n")
													: `Authenticate to ${host.alias} (${host.hostname}:${host.port})`,
											echo: Boolean(item.echo),
											attempt,
											signal: promptAbort.signal,
										});
										if (settled) return;
										if (answer === undefined) {
											userCancelledAuth = true;
											finish([]);
											client.end();
											return;
										}
										answers.push(answer);
									}
									finish(answers);
								} catch {
									if (!settled) {
										userCancelledAuth = true;
										finish([]);
										client.end();
									}
								} finally {
									waitingForInteractiveAuth = false;
									resumeHandshakeTimer();
								}
							})();
						},
					});
				}

				// 7. No remaining authentication methods.
				stopAuth(next);
			};

			const connectConfig: ConnectConfig = {
				host: host.hostname,
				port: host.port,
				username: host.username,
				sock,
				readyTimeout: 0,
				keepaliveInterval: 15_000,
				keepaliveCountMax: 3,
				authHandler,
				hostVerifier: (key: Buffer, verify: (valid: boolean) => void) => {
					phase = "handshake";
					pauseHandshakeTimer();
					void this.verifyHostKey(host, key, promptAbort.signal)
						.then((result) => {
							resumeHandshakeTimer();
							if (!result.accepted) {
								hostKeyRejectReason = result.reason ?? "Host key verification failed.";
							}
							verify(result.accepted);
						})
						.catch((err) => {
							resumeHandshakeTimer();
							hostKeyRejectReason = err instanceof Error ? err.message : String(err);
							verify(false);
						});
				},
			};

			startHandshakeTimer();
			client.connect(connectConfig);
		});
	}

	private async verifyHostKey(
		host: ResolvedHostConfig,
		keyBlob: Buffer,
		signal?: AbortSignal,
	): Promise<{ accepted: boolean; reason?: string }> {
		const check = verifyKnownHostKey(host.hostname, host.port, keyBlob, host.knownHostsFiles);
		if (check.status === "match") {
			return { accepted: true };
		}

		if (check.status === "revoked") {
			return {
				accepted: false,
				reason: `Host key for ${host.alias} (${host.hostname}:${host.port}) is REVOKED (${check.keyType} ${check.fingerprint}, see ${check.file}:${check.line}).`,
			};
		}

		if (check.status === "mismatch") {
			return {
				accepted: false,
				reason:
					`REMOTE HOST IDENTIFICATION HAS CHANGED for ${host.alias} (${host.hostname}:${host.port})! ` +
					`Presented ${check.keyType} ${check.fingerprint}, does not match ${check.file}:${check.line} (${check.expectedKeyType}). ` +
					`Refusing connection to protect against MITM.`,
			};
		}

		// Unknown host
		const mode = host.strictHostKeyChecking;
		if (mode === "no") {
			return { accepted: true };
		}

		if (mode === "accept-new") {
			const targetFile = host.knownHostsFiles[0];
			if (targetFile) {
				try {
					appendKnownHostKey(targetFile, host.hostname, host.port, keyBlob);
				} catch {
					// Still accept for this session if known_hosts is read-only.
				}
			}
			return { accepted: true };
		}

		if (mode === "ask" && this.confirmHostKey) {
			const approved = await this.confirmHostKey({
				alias: host.alias,
				hostname: host.hostname,
				port: host.port,
				keyType: check.keyType,
				fingerprint: check.fingerprint,
				signal,
			});
			if (approved) {
				const targetFile = host.knownHostsFiles[0];
				if (targetFile) {
					try {
						appendKnownHostKey(targetFile, host.hostname, host.port, keyBlob);
					} catch {
						// Ignore write failure after user confirmation.
					}
				}
				return { accepted: true };
			}
			return {
				accepted: false,
				reason: `Host key for ${host.alias} (${check.keyType} ${check.fingerprint}) was rejected by user.`,
			};
		}

		return {
			accepted: false,
			reason:
				`Unknown SSH host key for ${host.alias} (${host.hostname}:${host.port}): ${check.keyType} ${check.fingerprint}. ` +
				`Verify and add it with "ssh ${host.alias}" or set strictHostKeyChecking="accept-new" in ssh.json.`,
		};
	}

	async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
		if (!this.client || !this.connected) {
			throw new PreExecChannelError("SSH transport is not connected.");
		}
		const client = this.client;
		const remoteCmd = buildRemoteCommand(command, options.cwd);
		const startedAt = Date.now();

		return new Promise<ExecResult>((resolve, reject) => {
			if (options.signal?.aborted) {
				resolve({
					exitCode: null,
					stdout: "",
					stderr: "",
					combined: "",
					durationMs: 0,
					timedOut: false,
					aborted: true,
					connectionLost: false,
				});
				return;
			}

			client.exec(remoteCmd, (err, stream: ClientChannel) => {
				if (err) {
					reject(new PreExecChannelError(`Failed to open SSH exec channel: ${err.message}`, { cause: err }));
					return;
				}

				const stdoutChunks: Buffer[] = [];
				const stderrChunks: Buffer[] = [];
				const combinedChunks: Buffer[] = [];

				let settled = false;
				let timedOut = false;
				let aborted = false;
				let sawExit = false;
				let exitCode: number | null = null;
				let exitSignal: string | undefined;

				const cleanupListeners = () => {
					if (timer) clearTimeout(timer);
					options.signal?.removeEventListener("abort", onAbort);
					client.removeListener("close", onClientClose);
					client.removeListener("error", onClientError);
				};

				const finish = (connectionLost: boolean) => {
					if (settled) return;
					settled = true;
					cleanupListeners();
					resolve({
						exitCode,
						signal: exitSignal,
						stdout: Buffer.concat(stdoutChunks).toString("utf8"),
						stderr: Buffer.concat(stderrChunks).toString("utf8"),
						combined: Buffer.concat(combinedChunks).toString("utf8"),
						durationMs: Date.now() - startedAt,
						timedOut,
						aborted,
						connectionLost,
					});
				};

				const terminateStream = () => {
					try {
						stream.signal("INT");
					} catch {
						// Ignore if server doesn't support signal.
					}
					try {
						stream.close();
					} catch {
						// Ignore close errors.
					}
				};

				const timer =
					options.timeoutMs && options.timeoutMs > 0
						? setTimeout(() => {
								timedOut = true;
								terminateStream();
								// Guarantee settlement even if remote ignores close.
								setTimeout(() => finish(false), 1500).unref();
							}, options.timeoutMs)
						: undefined;

				const onAbort = () => {
					aborted = true;
					terminateStream();
					setTimeout(() => finish(false), 1000).unref();
				};
				options.signal?.addEventListener("abort", onAbort, { once: true });

				const onClientClose = () => {
					if (!sawExit && !timedOut && !aborted) {
						finish(true);
					}
				};
				const onClientError = () => {
					if (!sawExit && !timedOut && !aborted) {
						finish(true);
					}
				};
				client.once("close", onClientClose);
				client.once("error", onClientError);

				stream.on("data", (data: Buffer) => {
					stdoutChunks.push(data);
					combinedChunks.push(data);
					options.onData?.(data.toString("utf8"));
				});

				stream.stderr.on("data", (data: Buffer) => {
					stderrChunks.push(data);
					combinedChunks.push(data);
					options.onData?.(data.toString("utf8"));
				});

				stream.on("exit", (code: number | null, signalName?: string) => {
					sawExit = true;
					exitCode = code ?? null;
					exitSignal = signalName || undefined;
				});

				stream.on("close", (code: number | null, signalName?: string) => {
					if (!sawExit) {
						if (code !== undefined) exitCode = code;
						if (signalName) exitSignal = signalName;
					}
					const lost = !sawExit && exitCode === null && !timedOut && !aborted && !this.connected;
					finish(lost);
				});

				stream.on("error", () => {
					finish(!sawExit && !timedOut && !aborted);
				});
			});
		});
	}

	private openSftp(client: Client): Promise<SFTPWrapper> {
		return new Promise<SFTPWrapper>((resolve, reject) => {
			client.sftp((err, sftp) => {
				if (err) {
					reject(new PreExecChannelError(`Failed to open SFTP subsystem: ${err.message}`, { cause: err }));
				} else {
					resolve(sftp);
				}
			});
		});
	}

	async upload(
		localPath: string,
		remotePath: string,
		options: SftpTransferOptions = {},
	): Promise<SftpTransferResult> {
		if (!this.client || !this.connected) {
			throw new PreExecChannelError("SSH transport is not connected.");
		}
		const client = this.client;
		const sftp = await this.openSftp(client);
		try {
			return await runSftpUpload(client, sftp, localPath, remotePath, options);
		} finally {
			try {
				sftp.end();
			} catch {
				// ignore
			}
		}
	}

	async download(
		remotePath: string,
		localPath: string,
		options: SftpTransferOptions = {},
	): Promise<SftpTransferResult> {
		if (!this.client || !this.connected) {
			throw new PreExecChannelError("SSH transport is not connected.");
		}
		const client = this.client;
		const sftp = await this.openSftp(client);
		try {
			return await runSftpDownload(client, sftp, remotePath, localPath, options);
		} finally {
			try {
				sftp.end();
			} catch {
				// ignore
			}
		}
	}

	private cleanupJumpClients(): void {
		for (const jc of this.jumpClients) {
			try {
				jc.end();
			} catch {
				// ignore
			}
		}
		this.jumpClients = [];
	}

	async close(): Promise<void> {
		this.connected = false;
		if (this.client) {
			const c = this.client;
			this.client = null;
			try {
				c.end();
			} catch {
				// ignore
			}
		}
		this.cleanupJumpClients();
	}
}
