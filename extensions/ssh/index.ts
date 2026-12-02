import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatStatusBar, registerSshCommands } from "./commands.js";
import { SSHRuntime } from "./runtime.js";
import { registerSshTools } from "./tools.js";

const STATUS_KEY = "ssh";

export default function piSshExtension(pi: ExtensionAPI) {
	pi.registerFlag("ssh", {
		description: "Default SSH host alias or user@host for ssh_exec",
		type: "string",
	});

	const runtime = new SSHRuntime({ cwd: process.cwd() });
	let latestCtx: ExtensionContext | undefined;

	const refreshStatus = (ctx?: ExtensionContext) => {
		const targetCtx = ctx ?? latestCtx;
		if (!targetCtx) return;
		const text = formatStatusBar(runtime, targetCtx.ui.theme);
		targetCtx.ui.setStatus(STATUS_KEY, text);
	};

	const unsubscribeState = runtime.onStateChange(() => {
		refreshStatus();
	});

	registerSshTools(pi, runtime);
	registerSshCommands(pi, runtime, (ctx) => {
		latestCtx = ctx;
		refreshStatus(ctx);
	});

	pi.on("session_start", (_event, ctx) => {
		latestCtx = ctx;
		runtime.reloadConfig(ctx.cwd);

		const flagHost = pi.getFlag("ssh");
		if (typeof flagHost === "string" && flagHost.trim()) {
			runtime.setDefaultHost(flagHost.trim());
		}

		refreshStatus(ctx);
	});

	pi.on("turn_start", () => {
		runtime.resetTurnBudget();
	});

	pi.on("before_agent_start", (event) => {
		const policy = runtime.getConnectPolicy();
		const defaultHost = runtime.getDefaultHost();
		const parts: string[] = [];

		if (policy === "any") {
			const configured = runtime.listConfiguredHosts();
			if (!defaultHost && configured.length === 0) return;

			if (defaultHost) {
				const snap = runtime.getHostState(defaultHost);
				const cwdPart = snap?.cwd ? ` (default cwd: ${snap.cwd})` : "";
				parts.push(`Active default SSH host for ssh_exec: "${defaultHost}"${cwdPart}.`);
			}
			if (configured.length > 0) {
				const aliases = configured.slice(0, 12).map((h) => h.alias).join(", ");
				parts.push(`Configured SSH hosts: ${aliases}.`);
			}
		} else {
			// Prompt Hygiene: never expose ~/.ssh/config inventory under authorized-only / prompt policies.
			const authorized = runtime.getAuthorizedHosts();
			const activeDefault = defaultHost && runtime.isHostAuthorized(defaultHost) ? defaultHost : undefined;
			if (!activeDefault && authorized.length === 0) return;

			if (activeDefault) {
				const snap = runtime.getHostState(activeDefault);
				const cwdPart = snap?.cwd ? ` (default cwd: ${snap.cwd})` : "";
				parts.push(`Active default SSH host for ssh_exec: "${activeDefault}"${cwdPart}.`);
			}
			const otherAuthorized = authorized.filter((alias) => alias !== activeDefault);
			if (otherAuthorized.length > 0) {
				parts.push(`Authorized SSH hosts: ${otherAuthorized.join(", ")}.`);
			}
			if (policy === "authorized-only") {
				parts.push("Only authorized hosts can be accessed (connectPolicy=authorized-only).");
			} else {
				parts.push("Connecting to any other host requires user confirmation (connectPolicy=prompt).");
			}
		}

		return {
			systemPrompt: `${event.systemPrompt}\n\n[SSH Runtime] ${parts.join(" ")}`,
		};
	});

	pi.on("session_shutdown", async () => {
		unsubscribeState();
		await runtime.dispose();
	});
}

export { SSHRuntime } from "./runtime.js";
export { OutputStore, stripAnsi } from "./output.js";
export {
	Ssh2Transport,
	SshConnectError,
	MemoryCredentialCache,
	buildRemoteCommand,
	verifyKnownHostKey,
} from "./transport.js";
export { runSftpUpload, runSftpDownload } from "./sftp.js";
export { loadPluginConfig, resolveHostConfig, discoverSshConfigHosts } from "./config.js";
