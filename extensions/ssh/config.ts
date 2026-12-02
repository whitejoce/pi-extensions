import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DEFAULT_CALL_OUTPUT_LIMIT, DEFAULT_TURN_OUTPUT_LIMIT } from "./output.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_EXEC_TIMEOUT_SEC = 30;
export const DEFAULT_CONNECT_TIMEOUT_SEC = 15;
export const DEFAULT_CONNECT_POLICY: ConnectPolicy = "authorized-only";

export type StrictHostKeyChecking = "yes" | "accept-new" | "ask" | "no";
export type ConnectPolicy = "authorized-only" | "prompt" | "any";

export interface HostOverrideConfig {
	hostname?: string;
	port?: number;
	user?: string;
	identityFile?: string | string[];
	proxyJump?: string;
	cwd?: string;
	requireApproval?: boolean;
	autoAuthorize?: boolean;
	strictHostKeyChecking?: StrictHostKeyChecking;
	connectTimeoutSec?: number;
}

export interface SshPluginConfig {
	defaultHost?: string;
	connectPolicy: ConnectPolicy;
	outputLimit: number;
	turnOutputLimit: number;
	defaultTimeoutSec: number;
	connectTimeoutSec: number;
	strictHostKeyChecking: StrictHostKeyChecking;
	hosts: Record<string, HostOverrideConfig>;
}

export interface RawSshPluginConfig {
	defaultHost?: string;
	connectPolicy?: ConnectPolicy;
	outputLimit?: number;
	turnOutputLimit?: number;
	defaultTimeoutSec?: number;
	connectTimeoutSec?: number;
	strictHostKeyChecking?: StrictHostKeyChecking;
	hosts?: Record<string, HostOverrideConfig>;
}

export interface ResolvedHostConfig {
	alias: string;
	hostname: string;
	port: number;
	username: string;
	identityFiles: string[];
	identitiesOnly: boolean;
	passwordAuthentication: boolean;
	kbdInteractiveAuthentication: boolean;
	proxyJump?: string;
	knownHostsFiles: string[];
	strictHostKeyChecking: StrictHostKeyChecking;
	connectTimeoutMs: number;
	cwd?: string;
	requireApproval: boolean;
	autoAuthorize: boolean;
}

export interface HostSummary {
	alias: string;
	source: "ssh-config" | "plugin-config" | "both";
	cwd?: string;
	requireApproval: boolean;
	autoAuthorize: boolean;
}

export function expandHome(filePath: string, homeDir = os.homedir()): string {
	if (!filePath) return filePath;
	if (filePath === "~") return homeDir;
	if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
		return path.join(homeDir, filePath.slice(2));
	}
	return filePath;
}

function readJsonFile(filePath: string): RawSshPluginConfig | null {
	try {
		if (!fs.existsSync(filePath)) return null;
		const raw = fs.readFileSync(filePath, "utf8");
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		return parsed as RawSshPluginConfig;
	} catch {
		return null;
	}
}

function normalizeStrictMode(val: unknown): StrictHostKeyChecking | undefined {
	if (typeof val !== "string") return undefined;
	const lower = val.trim().toLowerCase();
	if (lower === "yes" || lower === "accept-new" || lower === "ask" || lower === "no") {
		return lower;
	}
	return undefined;
}

function normalizeConnectPolicy(val: unknown): ConnectPolicy | undefined {
	if (typeof val !== "string") return undefined;
	const lower = val.trim().toLowerCase();
	if (lower === "authorized-only" || lower === "prompt" || lower === "any") {
		return lower;
	}
	return undefined;
}

function parseSshBool(val: string | undefined): boolean | undefined {
	if (typeof val !== "string") return undefined;
	const lower = val.trim().toLowerCase();
	if (lower === "yes" || lower === "true" || lower === "1") return true;
	if (lower === "no" || lower === "false" || lower === "0") return false;
	return undefined;
}

export function loadPluginConfig(options: { cwd?: string; homeDir?: string } = {}): SshPluginConfig {
	const homeDir = options.homeDir ?? os.homedir();
	const globalPath = path.join(homeDir, ".pi", "agent", "ssh.json");
	const projectPath = options.cwd ? path.join(options.cwd, ".pi", "ssh.json") : null;

	const globalCfg = readJsonFile(globalPath) ?? {};
	const projectCfg = projectPath ? (readJsonFile(projectPath) ?? {}) : {};

	const mergedHosts: Record<string, HostOverrideConfig> = {};
	for (const [alias, hostCfg] of Object.entries(globalCfg.hosts ?? {})) {
		mergedHosts[alias] = { ...hostCfg };
	}
	for (const [alias, hostCfg] of Object.entries(projectCfg.hosts ?? {})) {
		mergedHosts[alias] = { ...(mergedHosts[alias] ?? {}), ...hostCfg };
	}

	const outputLimit =
		typeof projectCfg.outputLimit === "number" && projectCfg.outputLimit > 0
			? projectCfg.outputLimit
			: typeof globalCfg.outputLimit === "number" && globalCfg.outputLimit > 0
				? globalCfg.outputLimit
				: DEFAULT_CALL_OUTPUT_LIMIT;

	const turnOutputLimit =
		typeof projectCfg.turnOutputLimit === "number" && projectCfg.turnOutputLimit > 0
			? projectCfg.turnOutputLimit
			: typeof globalCfg.turnOutputLimit === "number" && globalCfg.turnOutputLimit > 0
				? globalCfg.turnOutputLimit
				: DEFAULT_TURN_OUTPUT_LIMIT;

	const defaultTimeoutSec =
		typeof projectCfg.defaultTimeoutSec === "number" && projectCfg.defaultTimeoutSec > 0
			? projectCfg.defaultTimeoutSec
			: typeof globalCfg.defaultTimeoutSec === "number" && globalCfg.defaultTimeoutSec > 0
				? globalCfg.defaultTimeoutSec
				: DEFAULT_EXEC_TIMEOUT_SEC;

	const connectTimeoutSec =
		typeof projectCfg.connectTimeoutSec === "number" && projectCfg.connectTimeoutSec > 0
			? projectCfg.connectTimeoutSec
			: typeof globalCfg.connectTimeoutSec === "number" && globalCfg.connectTimeoutSec > 0
				? globalCfg.connectTimeoutSec
				: DEFAULT_CONNECT_TIMEOUT_SEC;

	const strictHostKeyChecking =
		normalizeStrictMode(projectCfg.strictHostKeyChecking) ??
		normalizeStrictMode(globalCfg.strictHostKeyChecking) ??
		"ask";

	const connectPolicy =
		normalizeConnectPolicy(projectCfg.connectPolicy) ??
		normalizeConnectPolicy(globalCfg.connectPolicy) ??
		DEFAULT_CONNECT_POLICY;

	return {
		defaultHost: projectCfg.defaultHost ?? globalCfg.defaultHost,
		connectPolicy,
		outputLimit,
		turnOutputLimit,
		defaultTimeoutSec,
		connectTimeoutSec,
		strictHostKeyChecking,
		hosts: mergedHosts,
	};
}

interface ParsedSshConfigBlock {
	patterns: string[];
	options: Map<string, string[]>;
}

function splitConfigLine(line: string): [string, string] | null {
	const trimmed = line.trim();
	if (!trimmed || trimmed.startsWith("#")) return null;
	const match = trimmed.match(/^([A-Za-z0-9_]+)(?:\s*=\s*|\s+)(.*)$/);
	if (!match) return null;
	const key = match[1].toLowerCase();
	let value = match[2].trim();
	if (
		(value.startsWith('"') && value.endsWith('"')) ||
		(value.startsWith("'") && value.endsWith("'"))
	) {
		value = value.slice(1, -1);
	}
	return [key, value];
}

export function matchSshPattern(pattern: string, host: string): boolean {
	const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
	return new RegExp(`^${escaped}$`).test(host);
}

function matchesHostPatterns(patterns: string[], host: string): boolean {
	let matched = false;
	for (const pat of patterns) {
		if (pat.startsWith("!")) {
			if (matchSshPattern(pat.slice(1), host)) return false;
		} else if (matchSshPattern(pat, host)) {
			matched = true;
		}
	}
	return matched;
}

function resolveIncludePaths(includeExpr: string, baseDir: string, homeDir: string): string[] {
	const tokens = includeExpr.split(/\s+/).filter(Boolean);
	const results: string[] = [];

	for (const rawToken of tokens) {
		const expanded = expandHome(rawToken, homeDir);
		const full = path.isAbsolute(expanded) ? expanded : path.join(baseDir, expanded);

		if (full.includes("*") || full.includes("?")) {
			const dir = path.dirname(full);
			const filePat = path.basename(full);
			try {
				if (fs.existsSync(dir)) {
					for (const entry of fs.readdirSync(dir)) {
						if (matchSshPattern(filePat, entry)) {
							const candidate = path.join(dir, entry);
							if (fs.statSync(candidate).isFile()) {
								results.push(candidate);
							}
						}
					}
				}
			} catch {
				// Ignore unreadable include directories.
			}
		} else if (fs.existsSync(full)) {
			try {
				if (fs.statSync(full).isFile()) results.push(full);
			} catch {
				// Ignore unreadable files.
			}
		}
	}
	return results;
}

export function parseSshConfigContent(
	content: string,
	options: { baseDir?: string; homeDir?: string; visited?: Set<string> } = {},
): ParsedSshConfigBlock[] {
	const homeDir = options.homeDir ?? os.homedir();
	const baseDir = options.baseDir ?? path.join(homeDir, ".ssh");
	const visited = options.visited ?? new Set<string>();

	const blocks: ParsedSshConfigBlock[] = [];
	let currentBlock: ParsedSshConfigBlock = { patterns: ["*"], options: new Map() };
	let inExplicitBlock = false;

	for (const rawLine of content.split(/\r?\n/)) {
		const pair = splitConfigLine(rawLine);
		if (!pair) continue;
		const [key, value] = pair;

		if (key === "include") {
			for (const incPath of resolveIncludePaths(value, baseDir, homeDir)) {
				const normalized = path.resolve(incPath);
				if (visited.has(normalized)) continue;
				visited.add(normalized);
				try {
					const incContent = fs.readFileSync(normalized, "utf8");
					const subBlocks = parseSshConfigContent(incContent, {
						baseDir: path.dirname(normalized),
						homeDir,
						visited,
					});
					blocks.push(...subBlocks);
				} catch {
					// Ignore unreadable included files.
				}
			}
			continue;
		}

		if (key === "host") {
			if (inExplicitBlock || currentBlock.options.size > 0) {
				blocks.push(currentBlock);
			}
			const patterns = value.split(/\s+/).filter(Boolean);
			currentBlock = { patterns, options: new Map() };
			inExplicitBlock = true;
			continue;
		}

		if (key === "match") {
			// Skip Match blocks in the pure-TS fallback parser (ssh -G handles them natively).
			if (inExplicitBlock || currentBlock.options.size > 0) {
				blocks.push(currentBlock);
			}
			currentBlock = { patterns: [], options: new Map() };
			inExplicitBlock = true;
			continue;
		}

		const list = currentBlock.options.get(key) ?? [];
		list.push(value);
		currentBlock.options.set(key, list);
	}

	if (inExplicitBlock || currentBlock.options.size > 0) {
		blocks.push(currentBlock);
	}
	return blocks;
}

export function discoverSshConfigHosts(options: { sshConfigPath?: string; homeDir?: string } = {}): string[] {
	const homeDir = options.homeDir ?? os.homedir();
	const sshConfigPath = options.sshConfigPath ?? path.join(homeDir, ".ssh", "config");
	if (!fs.existsSync(sshConfigPath)) return [];

	try {
		const content = fs.readFileSync(sshConfigPath, "utf8");
		const visited = new Set<string>([path.resolve(sshConfigPath)]);
		const blocks = parseSshConfigContent(content, {
			baseDir: path.dirname(sshConfigPath),
			homeDir,
			visited,
		});

		const seen = new Set<string>();
		const hosts: string[] = [];
		for (const block of blocks) {
			for (const pat of block.patterns) {
				if (!pat || pat.startsWith("!") || pat.includes("*") || pat.includes("?")) continue;
				if (!seen.has(pat)) {
					seen.add(pat);
					hosts.push(pat);
				}
			}
		}
		return hosts;
	} catch {
		return [];
	}
}

export function listConfiguredHosts(
	pluginConfig: SshPluginConfig,
	options: { sshConfigPath?: string; homeDir?: string } = {},
): HostSummary[] {
	const sshHosts = discoverSshConfigHosts(options);
	const sshSet = new Set(sshHosts);
	const pluginSet = new Set(Object.keys(pluginConfig.hosts));

	const allAliases: string[] = [];
	const seen = new Set<string>();
	for (const alias of [...sshHosts, ...Object.keys(pluginConfig.hosts)]) {
		if (!seen.has(alias)) {
			seen.add(alias);
			allAliases.push(alias);
		}
	}

	return allAliases.map((alias) => {
		const inSsh = sshSet.has(alias);
		const inPlugin = pluginSet.has(alias);
		const hostCfg = pluginConfig.hosts[alias];
		return {
			alias,
			source: inSsh && inPlugin ? "both" : inSsh ? "ssh-config" : "plugin-config",
			cwd: hostCfg?.cwd,
			requireApproval: Boolean(hostCfg?.requireApproval),
			autoAuthorize: Boolean(hostCfg?.autoAuthorize),
		};
	});
}

export function parseSshGOutput(stdout: string, homeDir = os.homedir()): {
	hostname?: string;
	port?: number;
	username?: string;
	identityFiles: string[];
	identitiesOnly: boolean;
	passwordAuthentication?: boolean;
	kbdInteractiveAuthentication?: boolean;
	proxyJump?: string;
	knownHostsFiles: string[];
	strictHostKeyChecking?: StrictHostKeyChecking;
	connectTimeoutSec?: number;
} {
	const identityFiles: string[] = [];
	const knownHostsFiles: string[] = [];
	let hostname: string | undefined;
	let port: number | undefined;
	let username: string | undefined;
	let identitiesOnly = false;
	let passwordAuthentication: boolean | undefined;
	let kbdInteractiveAuthentication: boolean | undefined;
	let proxyJump: string | undefined;
	let strictHostKeyChecking: StrictHostKeyChecking | undefined;
	let connectTimeoutSec: number | undefined;

	for (const rawLine of stdout.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		const spaceIdx = trimmed.indexOf(" ");
		if (spaceIdx === -1) continue;
		const key = trimmed.slice(0, spaceIdx).toLowerCase();
		const value = trimmed.slice(spaceIdx + 1).trim();
		if (!value) continue;

		switch (key) {
			case "hostname":
				hostname = value;
				break;
			case "port": {
				const parsed = Number.parseInt(value, 10);
				if (Number.isFinite(parsed) && parsed > 0) port = parsed;
				break;
			}
			case "user":
				username = value;
				break;
			case "identityfile":
				identityFiles.push(expandHome(value, homeDir));
				break;
			case "identitiesonly":
				identitiesOnly = parseSshBool(value) ?? false;
				break;
			case "passwordauthentication":
				passwordAuthentication = parseSshBool(value);
				break;
			case "kbdinteractiveauthentication":
			case "challengeresponseauthentication":
				if (kbdInteractiveAuthentication === undefined) {
					kbdInteractiveAuthentication = parseSshBool(value);
				}
				break;
			case "proxyjump":
				if (value.toLowerCase() !== "none") {
					proxyJump = value;
				}
				break;
			case "userknownhostsfile":
				for (const item of value.split(/\s+/)) {
					if (item && item.toLowerCase() !== "none") {
						knownHostsFiles.push(expandHome(item, homeDir));
					}
				}
				break;
			case "stricthostkeychecking":
				strictHostKeyChecking = normalizeStrictMode(value);
				break;
			case "connecttimeout": {
				const parsed = Number.parseInt(value, 10);
				if (Number.isFinite(parsed) && parsed > 0) connectTimeoutSec = parsed;
				break;
			}
		}
	}

	return {
		hostname,
		port,
		username,
		identityFiles,
		identitiesOnly,
		passwordAuthentication,
		kbdInteractiveAuthentication,
		proxyJump,
		knownHostsFiles,
		strictHostKeyChecking,
		connectTimeoutSec,
	};
}

function parseFallbackSshConfig(
	alias: string,
	options: { sshConfigPath?: string; homeDir?: string } = {},
): ReturnType<typeof parseSshGOutput> {
	const homeDir = options.homeDir ?? os.homedir();
	const sshConfigPath = options.sshConfigPath ?? path.join(homeDir, ".ssh", "config");
	const result: ReturnType<typeof parseSshGOutput> = {
		identityFiles: [],
		identitiesOnly: false,
		knownHostsFiles: [],
	};
	if (!fs.existsSync(sshConfigPath)) return result;

	try {
		const content = fs.readFileSync(sshConfigPath, "utf8");
		const visited = new Set<string>([path.resolve(sshConfigPath)]);
		const blocks = parseSshConfigContent(content, {
			baseDir: path.dirname(sshConfigPath),
			homeDir,
			visited,
		});

		for (const block of blocks) {
			if (!matchesHostPatterns(block.patterns, alias)) continue;
			// OpenSSH first-match-wins for scalar options; accumulates IdentityFile.
			if (!result.hostname && block.options.has("hostname")) {
				result.hostname = block.options.get("hostname")![0];
			}
			if (result.port === undefined && block.options.has("port")) {
				const parsed = Number.parseInt(block.options.get("port")![0], 10);
				if (Number.isFinite(parsed) && parsed > 0) result.port = parsed;
			}
			if (!result.username && block.options.has("user")) {
				result.username = block.options.get("user")![0];
			}
			if (!result.proxyJump && block.options.has("proxyjump")) {
				const val = block.options.get("proxyjump")![0];
				if (val.toLowerCase() !== "none") result.proxyJump = val;
			}
			if (!result.identitiesOnly && block.options.has("identitiesonly")) {
				result.identitiesOnly = parseSshBool(block.options.get("identitiesonly")![0]) ?? false;
			}
			if (result.passwordAuthentication === undefined && block.options.has("passwordauthentication")) {
				result.passwordAuthentication = parseSshBool(block.options.get("passwordauthentication")![0]);
			}
			if (
				result.kbdInteractiveAuthentication === undefined &&
				block.options.has("kbdinteractiveauthentication")
			) {
				result.kbdInteractiveAuthentication = parseSshBool(
					block.options.get("kbdinteractiveauthentication")![0],
				);
			}
			if (!result.strictHostKeyChecking && block.options.has("stricthostkeychecking")) {
				result.strictHostKeyChecking = normalizeStrictMode(block.options.get("stricthostkeychecking")![0]);
			}
			if (result.connectTimeoutSec === undefined && block.options.has("connecttimeout")) {
				const parsed = Number.parseInt(block.options.get("connecttimeout")![0], 10);
				if (Number.isFinite(parsed) && parsed > 0) result.connectTimeoutSec = parsed;
			}
			for (const idFile of block.options.get("identityfile") ?? []) {
				result.identityFiles.push(expandHome(idFile, homeDir));
			}
			for (const khFile of block.options.get("userknownhostsfile") ?? []) {
				for (const item of khFile.split(/\s+/)) {
					if (item && item.toLowerCase() !== "none") {
						result.knownHostsFiles.push(expandHome(item, homeDir));
					}
				}
			}
		}
	} catch {
		// Fall through with defaults.
	}

	return result;
}

export function parseAdHocTarget(target: string): {
	username?: string;
	hostname: string;
	port?: number;
} {
	const trimmed = target.trim();
	let username: string | undefined;
	let hostPart = trimmed;

	const atIdx = trimmed.lastIndexOf("@");
	if (atIdx > 0) {
		username = trimmed.slice(0, atIdx);
		hostPart = trimmed.slice(atIdx + 1);
	}

	// Handle [ipv6]:port or host:port
	let hostname = hostPart;
	let port: number | undefined;
	const bracketMatch = hostPart.match(/^\[([^\]]+)\](?::(\d+))?$/);
	if (bracketMatch) {
		hostname = bracketMatch[1];
		if (bracketMatch[2]) port = Number.parseInt(bracketMatch[2], 10);
	} else {
		const colonIdx = hostPart.indexOf(":");
		if (colonIdx > 0 && colonIdx === hostPart.lastIndexOf(":")) {
			const maybePort = Number.parseInt(hostPart.slice(colonIdx + 1), 10);
			if (Number.isFinite(maybePort) && maybePort > 0 && maybePort <= 65535) {
				hostname = hostPart.slice(0, colonIdx);
				port = maybePort;
			}
		}
	}

	return { username, hostname, port };
}

function validateHostIdentifier(target: string): void {
	const trimmed = target.trim();
	if (!trimmed) {
		throw new Error("SSH host cannot be empty.");
	}
	if (trimmed.startsWith("-")) {
		throw new Error(`Invalid SSH host "${trimmed}": host names cannot start with "-".`);
	}
	// eslint-disable-next-line no-control-regex
	if (/[\s\x00-\x1F\x7F]/.test(trimmed)) {
		throw new Error(`Invalid SSH host "${trimmed}": host names cannot contain whitespace or control characters.`);
	}
}

export async function resolveHostConfig(
	aliasOrTarget: string,
	pluginConfig: SshPluginConfig,
	options: { sshConfigPath?: string; homeDir?: string; useSshG?: boolean } = {},
): Promise<ResolvedHostConfig> {
	validateHostIdentifier(aliasOrTarget);
	const alias = aliasOrTarget.trim();
	const homeDir = options.homeDir ?? os.homedir();
	const adHoc = parseAdHocTarget(alias);
	const hostOverride = pluginConfig.hosts[alias];

	// Query `ssh -G` when enabled (default true) for full OpenSSH config compatibility.
	let sshParsed: ReturnType<typeof parseSshGOutput> | null = null;
	if (options.useSshG !== false) {
		try {
			const sshTarget = adHoc.port ? `${adHoc.username ? `${adHoc.username}@` : ""}${adHoc.hostname}` : alias;
			const args = ["-G"];
			if (options.sshConfigPath) {
				args.push("-F", options.sshConfigPath);
			}
			args.push("--", sshTarget);
			const { stdout } = await execFileAsync("ssh", args, {
				timeout: 5000,
				windowsHide: true,
			});
			sshParsed = parseSshGOutput(stdout, homeDir);
		} catch {
			sshParsed = null;
		}
	}

	if (!sshParsed) {
		sshParsed = parseFallbackSshConfig(adHoc.hostname, {
			sshConfigPath: options.sshConfigPath,
			homeDir,
		});
	}

	const defaultIdentityFiles = [
		path.join(homeDir, ".ssh", "id_ed25519"),
		path.join(homeDir, ".ssh", "id_ecdsa"),
		path.join(homeDir, ".ssh", "id_rsa"),
	];

	const overrideIdentities = hostOverride?.identityFile
		? (Array.isArray(hostOverride.identityFile) ? hostOverride.identityFile : [hostOverride.identityFile]).map((p) =>
				expandHome(p, homeDir),
			)
		: [];

	const identityFiles = Array.from(
		new Set([
			...overrideIdentities,
			...(sshParsed.identityFiles.length > 0 ? sshParsed.identityFiles : defaultIdentityFiles),
		]),
	);

	const knownHostsFiles =
		sshParsed.knownHostsFiles.length > 0
			? Array.from(new Set(sshParsed.knownHostsFiles))
			: [path.join(homeDir, ".ssh", "known_hosts")];

	const hostname = hostOverride?.hostname ?? sshParsed.hostname ?? adHoc.hostname;
	const port = hostOverride?.port ?? adHoc.port ?? sshParsed.port ?? 22;
	const username =
		hostOverride?.user ?? adHoc.username ?? sshParsed.username ?? os.userInfo().username;
	const proxyJump = hostOverride?.proxyJump ?? sshParsed.proxyJump;
	const strictHostKeyChecking =
		hostOverride?.strictHostKeyChecking ??
		pluginConfig.strictHostKeyChecking ??
		sshParsed.strictHostKeyChecking ??
		"ask";
	const connectTimeoutSec =
		hostOverride?.connectTimeoutSec ?? sshParsed.connectTimeoutSec ?? pluginConfig.connectTimeoutSec;

	return {
		alias,
		hostname,
		port,
		username,
		identityFiles,
		identitiesOnly: sshParsed.identitiesOnly,
		passwordAuthentication: sshParsed.passwordAuthentication ?? true,
		kbdInteractiveAuthentication: sshParsed.kbdInteractiveAuthentication ?? true,
		proxyJump,
		knownHostsFiles,
		strictHostKeyChecking,
		connectTimeoutMs: Math.max(1000, connectTimeoutSec * 1000),
		cwd: hostOverride?.cwd,
		requireApproval: Boolean(hostOverride?.requireApproval),
		autoAuthorize: Boolean(hostOverride?.autoAuthorize),
	};
}
