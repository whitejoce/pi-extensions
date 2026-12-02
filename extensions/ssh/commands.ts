import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { HostStateSnapshot, SSHRuntime } from "./runtime.js";
import { createAuthPrompter, createHostKeyConfirmer } from "./ui.js";

const SUBCOMMANDS = ["use", "list", "status", "disconnect", "local", "reload"] as const;

function statusBadge(status: HostStateSnapshot["status"] | "idle"): string {
	switch (status) {
		case "connected":
			return "● connected";
		case "connecting":
			return "◌ connecting";
		case "disconnected":
			return "○ disconnected";
		case "error":
			return "✕ error";
		default:
			return "○ idle";
	}
}

export function formatStatusBar(runtime: SSHRuntime, theme: ExtensionCommandContext["ui"]["theme"]): string | undefined {
	const defaultHost = runtime.getDefaultHost();
	const states = runtime.getAllHostStates();
	const activeState = defaultHost
		? states.find((s) => s.alias === defaultHost)
		: states.find((s) => s.status === "connected");

	if (!defaultHost && !activeState) {
		return undefined;
	}

	const hostName = defaultHost ?? activeState!.alias;
	const status = activeState?.status ?? "idle";
	const cwd = activeState?.cwd ?? runtime.getConfig().hosts[hostName]?.cwd;

	let dot: string;
	if (status === "connected") {
		dot = theme.fg("success", "●");
	} else if (status === "connecting") {
		dot = theme.fg("warning", "◌");
	} else if (status === "error") {
		dot = theme.fg("error", "✕");
	} else {
		dot = theme.fg("dim", "○");
	}

	const cwdPart = cwd ? theme.fg("dim", ` ${cwd}`) : "";
	const extraConnected = states.filter((s) => s.status === "connected" && s.alias !== hostName).length;
	const extraPart = extraConnected > 0 ? theme.fg("dim", ` (+${extraConnected})`) : "";

	return `${theme.fg("accent", `SSH: ${hostName}`)} ${dot}${cwdPart}${extraPart}`;
}

export function registerSshCommands(
	pi: ExtensionAPI,
	runtime: SSHRuntime,
	refreshStatus: (ctx: ExtensionCommandContext) => void,
): void {
	const handleUse = async (host: string, ctx: ExtensionCommandContext) => {
		const alias = host.trim();
		if (!alias) {
			ctx.ui.notify("Usage: /ssh use <host>", "warning");
			return;
		}
		runtime.setDefaultHost(alias);
		refreshStatus(ctx);

		try {
			const snap = await runtime.connect(alias, {
				confirmHostKey: createHostKeyConfirmer(ctx),
				promptAuth: createAuthPrompter(ctx),
			});
			refreshStatus(ctx);
			const cwdInfo = snap.cwd ? ` (${snap.cwd})` : "";
			ctx.ui.notify(`SSH default host set to ${snap.alias}${cwdInfo} — connected`, "info");
		} catch (err) {
			refreshStatus(ctx);
			const msg = err instanceof Error ? err.message : String(err);
			ctx.ui.notify(`Default host set to ${alias}, but connect failed: ${msg}`, "warning");
		}
	};

	const handlePicker = async (ctx: ExtensionCommandContext) => {
		if (!ctx.hasUI) {
			handleList(ctx);
			return;
		}

		const configured = runtime.listConfiguredHosts();
		const stateMap = new Map(runtime.getAllHostStates().map((s) => [s.alias, s]));
		const defaultHost = runtime.getDefaultHost();

		const choices: Array<{ label: string; action: "use" | "local" | "custom"; host?: string }> = [];
		for (const item of configured) {
			const st = stateMap.get(item.alias);
			const mark = item.alias === defaultHost ? "★ " : "  ";
			const badge = statusBadge(st?.status ?? "idle");
			const cwdPart = item.cwd ? `  ${item.cwd}` : "";
			const approvalPart = item.requireApproval ? "  [approval]" : "";
			choices.push({
				label: `${mark}${item.alias}  (${badge})${cwdPart}${approvalPart}`,
				action: "use",
				host: item.alias,
			});
		}

		choices.push({ label: "  + Enter custom host (user@host)...", action: "custom" });
		if (defaultHost) {
			choices.push({ label: "  × Clear default SSH host (local mode)", action: "local" });
		}

		const selected = await ctx.ui.select(
			"Select SSH Host",
			choices.map((c) => c.label),
		);
		if (!selected) return;

		const picked = choices.find((c) => c.label === selected);
		if (!picked) return;

		if (picked.action === "local") {
			runtime.setDefaultHost(undefined);
			refreshStatus(ctx);
			ctx.ui.notify("Cleared default SSH host (local mode).", "info");
			return;
		}

		if (picked.action === "custom") {
			const target = await ctx.ui.input("SSH Target", "user@192.168.1.100 or alias");
			if (!target?.trim()) return;
			await handleUse(target.trim(), ctx);
			return;
		}

		if (picked.host) {
			await handleUse(picked.host, ctx);
		}
	};

	const handleList = (ctx: ExtensionCommandContext) => {
		const configured = runtime.listConfiguredHosts();
		const stateMap = new Map(runtime.getAllHostStates().map((s) => [s.alias, s]));
		const defaultHost = runtime.getDefaultHost();

		if (configured.length === 0) {
			ctx.ui.notify("No SSH hosts found in ~/.ssh/config or ssh.json. Use /ssh use user@host.", "info");
			return;
		}

		const lines = configured.map((h) => {
			const st = stateMap.get(h.alias);
			const star = h.alias === defaultHost ? "*" : " ";
			const badge = statusBadge(st?.status ?? "idle");
			const cwdPart = h.cwd ? ` cwd=${h.cwd}` : "";
			const authPart = runtime.isHostAuthorized(h.alias) ? " [authorized]" : "";
			const approvalPart = h.requireApproval ? " [approval]" : "";
			return `${star} ${h.alias} (${badge})${cwdPart}${authPart}${approvalPart}`;
		});
		ctx.ui.notify(`SSH Hosts:\n${lines.join("\n")}`, "info");
	};

	const handleStatus = (ctx: ExtensionCommandContext) => {
		const defaultHost = runtime.getDefaultHost();
		const states = runtime.getAllHostStates();
		const outStats = runtime.getOutputStats();
		const policy = runtime.getConnectPolicy();
		const authorized = runtime.getAuthorizedHosts();

		const lines: string[] = [
			`Default host: ${defaultHost ?? "(none — local)"}`,
			`Connect policy: ${policy} · Authorized hosts: ${authorized.length > 0 ? authorized.join(", ") : "(none)"}`,
			`Turn output budget: ${outStats.turnBytesUsed} / ${outStats.turnLimitBytes} B (per-call ${outStats.callLimitBytes} B, saved logs: ${outStats.storedCount})`,
		];

		if (states.length === 0) {
			lines.push("Active connections: none");
		} else {
			lines.push("Connections:");
			for (const s of states) {
				const target = s.hostname ? ` (${s.username ?? ""}@${s.hostname}:${s.port ?? 22})` : "";
				const cwdPart = s.cwd ? ` cwd=${s.cwd}` : "";
				const authPart = s.authorized ? " [authorized]" : " [revoked]";
				const errPart = s.lastError ? ` — ${s.lastError}` : "";
				lines.push(
					`  ${s.isDefault ? "*" : "-"} ${s.alias}${target}: ${statusBadge(s.status)}${cwdPart}${authPart}${errPart}`,
				);
			}
		}

		ctx.ui.notify(lines.join("\n"), "info");
	};

	pi.registerCommand("ssh", {
		description: "Manage SSH target host and connections (/ssh [use|list|status|disconnect|local|reload])",
		getArgumentCompletions(argumentPrefix) {
			const trimmedStart = argumentPrefix.trimStart();
			const parts = trimmedStart.split(/\s+/);
			const endsWithSpace = /\s$/.test(argumentPrefix);

			if (parts.length <= 1 && !endsWithSpace) {
				const prefix = parts[0] ?? "";
				return SUBCOMMANDS.filter((cmd) => cmd.startsWith(prefix)).map((cmd) => ({
					value: cmd,
					label: cmd,
				}));
			}

			const sub = parts[0]?.toLowerCase();
			if (sub === "use" || sub === "disconnect") {
				const hostPrefix = endsWithSpace ? "" : (parts[1] ?? "");
				const hosts =
					sub === "disconnect"
						? Array.from(
								new Set([
									...runtime.getAllHostStates().map((s) => s.alias),
									...runtime.getAuthorizedHosts(),
								]),
							)
						: runtime.listConfiguredHosts().map((h) => h.alias);
				return hosts
					.filter((h) => h.toLowerCase().startsWith(hostPrefix.toLowerCase()))
					.map((h) => ({
						value: `${sub} ${h}`,
						label: h,
					}));
			}

			return null;
		},

		async handler(args, ctx) {
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const sub = tokens[0]?.toLowerCase();

			if (!sub) {
				await handlePicker(ctx);
				return;
			}

			switch (sub) {
				case "use":
					await handleUse(tokens.slice(1).join(" "), ctx);
					return;
				case "list":
					handleList(ctx);
					return;
				case "status":
					handleStatus(ctx);
					return;
				case "disconnect": {
					const target = tokens[1];
					const closed = await runtime.disconnect(target);
					refreshStatus(ctx);
					if (closed.length > 0) {
						ctx.ui.notify(`Disconnected & revoked SSH authorization: ${closed.join(", ")}`, "info");
					} else {
						ctx.ui.notify(
							target ? `No active or authorized SSH host for "${target}".` : "No active or authorized SSH hosts.",
							"info",
						);
					}
					return;
				}
				case "local":
					runtime.setDefaultHost(undefined);
					refreshStatus(ctx);
					ctx.ui.notify("Cleared default SSH host (local mode).", "info");
					return;
				case "reload":
					runtime.reloadConfig(ctx.cwd);
					refreshStatus(ctx);
					ctx.ui.notify("Reloaded SSH configuration.", "info");
					return;
				default:
					// Shorthand: `/ssh dev` acts like `/ssh use dev`
					await handleUse(tokens[0], ctx);
			}
		},
	});
}
