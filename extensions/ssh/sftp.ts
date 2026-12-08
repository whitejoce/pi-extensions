import fs from "node:fs";
import path from "node:path";
import type {
	Ssh2Client as Client,
	Ssh2FileEntry as FileEntry,
	Ssh2SftpWrapper as SFTPWrapper,
	Ssh2Stats as Stats,
} from "./ssh2-types.js";

export const MAX_REPORTED_TRANSFER_FILES = 50;
export const DEFAULT_TRANSFER_TIMEOUT_SEC = 120;

export interface SftpProgressInfo {
	bytesTransferred: number;
	filesTransferred: number;
	currentFile?: string;
}

export interface SftpTransferOptions {
	recursive?: boolean;
	overwrite?: boolean;
	remoteCwd?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	onProgress?: (info: SftpProgressInfo) => void;
}

export interface SftpTransferResult {
	localPath: string;
	remotePath: string;
	filesTransferred: number;
	directoriesCreated: number;
	bytesTransferred: number;
	durationMs: number;
	files: string[];
	truncatedFiles: boolean;
	timedOut: boolean;
	aborted: boolean;
	connectionLost: boolean;
}

function isSftpNotFound(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const code = (err as { code?: unknown }).code;
	return code === 2 || code === "ENOENT";
}

function isSafeEntryName(name: string): boolean {
	if (!name || name === "." || name === "..") return false;
	return !name.includes("/") && !name.includes("\\") && !name.includes("\0");
}

function ensureLocalPathWithinRoot(rootAbs: string, candidateAbs: string): void {
	const rel = path.relative(rootAbs, candidateAbs);
	if (rel.startsWith("..") || path.isAbsolute(rel)) {
		throw new Error(`Refusing to write outside target directory: "${candidateAbs}"`);
	}
}

function normalizeRemoteInput(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.startsWith("~\\")) {
		return `~/${trimmed.slice(2).replace(/\\/g, "/")}`;
	}
	return trimmed;
}

function sftpRealpath(sftp: SFTPWrapper, target: string): Promise<string> {
	return new Promise((resolve, reject) => {
		sftp.realpath(target, (err, absPath) => {
			if (err) reject(err);
			else resolve(absPath);
		});
	});
}

function sftpStat(sftp: SFTPWrapper, target: string): Promise<Stats | null> {
	return new Promise((resolve, reject) => {
		sftp.stat(target, (err, stats) => {
			if (err) {
				if (isSftpNotFound(err)) resolve(null);
				else reject(err);
			} else {
				resolve(stats);
			}
		});
	});
}

function sftpLstat(sftp: SFTPWrapper, target: string): Promise<Stats | null> {
	return new Promise((resolve, reject) => {
		sftp.lstat(target, (err, stats) => {
			if (err) {
				if (isSftpNotFound(err)) resolve(null);
				else reject(err);
			} else {
				resolve(stats);
			}
		});
	});
}

function sftpMkdir(sftp: SFTPWrapper, target: string): Promise<void> {
	return new Promise((resolve, reject) => {
		sftp.mkdir(target, (err) => {
			if (err) reject(err);
			else resolve();
		});
	});
}

function sftpReaddir(sftp: SFTPWrapper, target: string): Promise<FileEntry[]> {
	return new Promise((resolve, reject) => {
		sftp.readdir(target, (err, list) => {
			if (err) reject(err);
			else resolve(list);
		});
	});
}

function sftpWriteEmptyFile(sftp: SFTPWrapper, remoteFile: string): Promise<void> {
	return new Promise((resolve, reject) => {
		sftp.open(remoteFile, "w", (openErr, handle) => {
			if (openErr) {
				reject(openErr);
				return;
			}
			sftp.close(handle, (closeErr) => {
				if (closeErr) reject(closeErr);
				else resolve();
			});
		});
	});
}

function sftpFastPut(
	sftp: SFTPWrapper,
	localFile: string,
	remoteFile: string,
	onStep: (totalTransferred: number) => void,
): Promise<void> {
	return new Promise((resolve, reject) => {
		sftp.fastPut(
			localFile,
			remoteFile,
			{
				step: (totalTransferred) => {
					onStep(totalTransferred);
				},
			},
			(err) => {
				if (err) reject(err);
				else resolve();
			},
		);
	});
}

function sftpFastGet(
	sftp: SFTPWrapper,
	remoteFile: string,
	localFile: string,
	onStep: (totalTransferred: number) => void,
): Promise<void> {
	return new Promise((resolve, reject) => {
		sftp.fastGet(
			remoteFile,
			localFile,
			{
				step: (totalTransferred) => {
					onStep(totalTransferred);
				},
			},
			(err) => {
				if (err) reject(err);
				else resolve();
			},
		);
	});
}

async function resolveRemotePath(
	sftp: SFTPWrapper,
	rawPath: string,
	remoteCwd?: string,
): Promise<string> {
	const normalizedInput = normalizeRemoteInput(rawPath);
	if (!normalizedInput) {
		throw new Error("Remote path cannot be empty.");
	}

	let cachedHome: string | undefined;
	const getHome = async (): Promise<string> => {
		if (cachedHome !== undefined) return cachedHome;
		cachedHome = await sftpRealpath(sftp, ".");
		return cachedHome;
	};

	if (normalizedInput === "~") {
		return getHome();
	}
	if (normalizedInput.startsWith("~/")) {
		const home = await getHome();
		return path.posix.normalize(path.posix.join(home, normalizedInput.slice(2)));
	}
	if (normalizedInput.startsWith("/")) {
		return path.posix.normalize(normalizedInput);
	}

	if (remoteCwd && remoteCwd.trim()) {
		const base = await resolveRemotePath(sftp, remoteCwd);
		return path.posix.resolve(base, normalizedInput);
	}

	const home = await getHome();
	return path.posix.resolve(home, normalizedInput);
}

async function ensureRemoteDir(sftp: SFTPWrapper, remoteDir: string): Promise<number> {
	const normalized = path.posix.normalize(remoteDir);
	if (!normalized || normalized === "/" || normalized === ".") {
		return 0;
	}

	const existing = await sftpStat(sftp, normalized);
	if (existing) {
		if (!existing.isDirectory()) {
			throw new Error(`Remote path "${normalized}" exists and is not a directory.`);
		}
		return 0;
	}

	const parent = path.posix.dirname(normalized);
	let created = 0;
	if (parent && parent !== normalized) {
		created += await ensureRemoteDir(sftp, parent);
	}

	try {
		await sftpMkdir(sftp, normalized);
		return created + 1;
	} catch (err) {
		const after = await sftpStat(sftp, normalized);
		if (after?.isDirectory()) {
			return created;
		}
		throw err;
	}
}

interface TransferLifecycle {
	timedOut: boolean;
	aborted: boolean;
	connectionLost: boolean;
	isInterrupted(): boolean;
	cleanup(): void;
}

function attachTransferLifecycle(
	client: Client,
	sftp: SFTPWrapper,
	options: { timeoutMs?: number; signal?: AbortSignal },
): TransferLifecycle {
	const state: TransferLifecycle = {
		timedOut: false,
		aborted: Boolean(options.signal?.aborted),
		connectionLost: false,
		isInterrupted() {
			return this.timedOut || this.aborted || this.connectionLost;
		},
		cleanup() {
			if (timer) clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			client.removeListener("close", onClientDisconnect);
			client.removeListener("error", onClientDisconnect);
		},
	};

	const closeSftp = () => {
		try {
			sftp.end();
		} catch {
			// ignore
		}
	};

	const onAbort = () => {
		if (state.isInterrupted()) return;
		state.aborted = true;
		closeSftp();
	};

	const onClientDisconnect = () => {
		if (state.isInterrupted()) return;
		state.connectionLost = true;
		closeSftp();
	};

	if (options.signal?.aborted) {
		closeSftp();
	} else {
		options.signal?.addEventListener("abort", onAbort, { once: true });
	}

	client.once("close", onClientDisconnect);
	client.once("error", onClientDisconnect);

	const timer =
		options.timeoutMs && options.timeoutMs > 0
			? setTimeout(() => {
					if (state.isInterrupted()) return;
					state.timedOut = true;
					closeSftp();
				}, options.timeoutMs)
			: undefined;

	return state;
}

function recordFile(files: string[], entry: string): boolean {
	if (files.length < MAX_REPORTED_TRANSFER_FILES) {
		files.push(entry);
		return false;
	}
	return true;
}

export async function runSftpUpload(
	client: Client,
	sftp: SFTPWrapper,
	localPath: string,
	remotePath: string,
	options: SftpTransferOptions = {},
): Promise<SftpTransferResult> {
	const startedAt = Date.now();
	const localAbs = path.resolve(localPath);
	const recursive = options.recursive ?? false;
	const overwrite = options.overwrite ?? false;

	let localStat: fs.Stats;
	try {
		localStat = fs.statSync(localAbs);
	} catch {
		throw new Error(`Local path not found: "${localAbs}"`);
	}

	if (!localStat.isFile() && !localStat.isDirectory()) {
		throw new Error(`Local path "${localAbs}" is neither a regular file nor a directory.`);
	}

	if (localStat.isDirectory() && !recursive) {
		throw new Error(`Local path "${localAbs}" is a directory. Pass recursive=true to upload directories.`);
	}

	const lifecycle = attachTransferLifecycle(client, sftp, {
		timeoutMs: options.timeoutMs,
		signal: options.signal,
	});

	let finalRemotePath = remotePath;
	let filesTransferred = 0;
	let directoriesCreated = 0;
	let bytesTransferred = 0;
	const files: string[] = [];
	let truncatedFiles = false;

	const buildResult = (): SftpTransferResult => ({
		localPath: localAbs,
		remotePath: finalRemotePath,
		filesTransferred,
		directoriesCreated,
		bytesTransferred,
		durationMs: Date.now() - startedAt,
		files,
		truncatedFiles,
		timedOut: lifecycle.timedOut,
		aborted: lifecycle.aborted,
		connectionLost: lifecycle.connectionLost,
	});

	try {
		if (lifecycle.isInterrupted()) return buildResult();

		const remoteHasTrailingSlash = remotePath.trim().endsWith("/") || remotePath.trim().endsWith("\\");
		const resolvedRemote = await resolveRemotePath(sftp, remotePath, options.remoteCwd);
		finalRemotePath = resolvedRemote;

		const uploadSingleFile = async (srcFile: string, dstFile: string, displayLabel: string) => {
			if (lifecycle.isInterrupted()) return;

			if (!overwrite) {
				const existing = await sftpStat(sftp, dstFile);
				if (existing) {
					throw new Error(`Remote file already exists: "${dstFile}" (set overwrite=true to replace).`);
				}
			}

			const fileStat = fs.statSync(srcFile);
			const parentDir = path.posix.dirname(dstFile);
			directoriesCreated += await ensureRemoteDir(sftp, parentDir);

			if (lifecycle.isInterrupted()) return;

			if (fileStat.size === 0) {
				await sftpWriteEmptyFile(sftp, dstFile);
			} else {
				const baseBytes = bytesTransferred;
				await sftpFastPut(sftp, srcFile, dstFile, (fileTransferred) => {
					options.onProgress?.({
						bytesTransferred: baseBytes + fileTransferred,
						filesTransferred,
						currentFile: displayLabel,
					});
				});
			}

			bytesTransferred += fileStat.size;
			filesTransferred += 1;
			if (recordFile(files, displayLabel)) {
				truncatedFiles = true;
			}
			options.onProgress?.({
				bytesTransferred,
				filesTransferred,
				currentFile: displayLabel,
			});
		};

		if (localStat.isFile()) {
			const existingRemote = await sftpStat(sftp, resolvedRemote);
			if (remoteHasTrailingSlash || existingRemote?.isDirectory()) {
				finalRemotePath = path.posix.join(resolvedRemote, path.basename(localAbs));
			}
			await uploadSingleFile(localAbs, finalRemotePath, finalRemotePath);
			return buildResult();
		}

		// Directory upload (recursive === true)
		directoriesCreated += await ensureRemoteDir(sftp, resolvedRemote);
		const visitedRealDirs = new Set<string>();

		const walkUpload = async (srcDir: string, dstDir: string, relPrefix: string) => {
			if (lifecycle.isInterrupted()) return;
			const realDir = fs.realpathSync(srcDir);
			if (visitedRealDirs.has(realDir)) return;
			visitedRealDirs.add(realDir);

			const entries = fs.readdirSync(srcDir, { withFileTypes: true });
			entries.sort((a, b) => a.name.localeCompare(b.name));

			for (const entry of entries) {
				if (lifecycle.isInterrupted()) return;
				if (!isSafeEntryName(entry.name)) continue;

				const srcChild = path.join(srcDir, entry.name);
				const dstChild = path.posix.join(dstDir, entry.name);
				const relChild = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

				let childStat: fs.Stats;
				try {
					childStat = fs.statSync(srcChild);
				} catch {
					// Skip broken symlinks.
					continue;
				}

				if (childStat.isDirectory()) {
					directoriesCreated += await ensureRemoteDir(sftp, dstChild);
					await walkUpload(srcChild, dstChild, relChild);
				} else if (childStat.isFile()) {
					await uploadSingleFile(srcChild, dstChild, relChild);
				}
			}
		};

		await walkUpload(localAbs, resolvedRemote, "");
		return buildResult();
	} catch (err) {
		if (lifecycle.isInterrupted()) {
			return buildResult();
		}
		throw err;
	} finally {
		lifecycle.cleanup();
	}
}

export async function runSftpDownload(
	client: Client,
	sftp: SFTPWrapper,
	remotePath: string,
	localPath: string,
	options: SftpTransferOptions = {},
): Promise<SftpTransferResult> {
	const startedAt = Date.now();
	const recursive = options.recursive ?? false;
	const overwrite = options.overwrite ?? false;
	const localHasTrailingSep = localPath.trim().endsWith("/") || localPath.trim().endsWith("\\");
	let finalLocalPath = path.resolve(localPath);

	const lifecycle = attachTransferLifecycle(client, sftp, {
		timeoutMs: options.timeoutMs,
		signal: options.signal,
	});

	let finalRemotePath = remotePath;
	let filesTransferred = 0;
	let directoriesCreated = 0;
	let bytesTransferred = 0;
	const files: string[] = [];
	let truncatedFiles = false;

	const buildResult = (): SftpTransferResult => ({
		localPath: finalLocalPath,
		remotePath: finalRemotePath,
		filesTransferred,
		directoriesCreated,
		bytesTransferred,
		durationMs: Date.now() - startedAt,
		files,
		truncatedFiles,
		timedOut: lifecycle.timedOut,
		aborted: lifecycle.aborted,
		connectionLost: lifecycle.connectionLost,
	});

	try {
		if (lifecycle.isInterrupted()) return buildResult();

		const resolvedRemote = await resolveRemotePath(sftp, remotePath, options.remoteCwd);
		finalRemotePath = resolvedRemote;

		const remoteStat = await sftpStat(sftp, resolvedRemote);
		if (!remoteStat) {
			throw new Error(`Remote path not found: "${resolvedRemote}"`);
		}

		const ensureLocalDir = (dirPath: string) => {
			if (!fs.existsSync(dirPath)) {
				fs.mkdirSync(dirPath, { recursive: true });
				directoriesCreated += 1;
			} else if (!fs.statSync(dirPath).isDirectory()) {
				throw new Error(`Local path "${dirPath}" exists and is not a directory.`);
			}
		};

		const downloadSingleFile = async (
			srcRemoteFile: string,
			dstLocalFile: string,
			remoteSize: number,
			displayLabel: string,
		) => {
			if (lifecycle.isInterrupted()) return;

			if (!overwrite && fs.existsSync(dstLocalFile)) {
				throw new Error(`Local file already exists: "${dstLocalFile}" (set overwrite=true to replace).`);
			}

			ensureLocalDir(path.dirname(dstLocalFile));
			if (lifecycle.isInterrupted()) return;

			if (remoteSize === 0) {
				fs.writeFileSync(dstLocalFile, Buffer.alloc(0));
			} else {
				const baseBytes = bytesTransferred;
				await sftpFastGet(sftp, srcRemoteFile, dstLocalFile, (fileTransferred) => {
					options.onProgress?.({
						bytesTransferred: baseBytes + fileTransferred,
						filesTransferred,
						currentFile: displayLabel,
					});
				});
			}

			const actualSize = fs.existsSync(dstLocalFile) ? fs.statSync(dstLocalFile).size : remoteSize;
			bytesTransferred += actualSize;
			filesTransferred += 1;
			if (recordFile(files, displayLabel)) {
				truncatedFiles = true;
			}
			options.onProgress?.({
				bytesTransferred,
				filesTransferred,
				currentFile: displayLabel,
			});
		};

		if (remoteStat.isFile()) {
			const localExists = fs.existsSync(finalLocalPath);
			if (localHasTrailingSep || (localExists && fs.statSync(finalLocalPath).isDirectory())) {
				const baseName = path.posix.basename(resolvedRemote);
				if (!isSafeEntryName(baseName)) {
					throw new Error(`Unsafe remote filename: "${baseName}"`);
				}
				finalLocalPath = path.join(finalLocalPath, baseName);
			}

			await downloadSingleFile(resolvedRemote, finalLocalPath, remoteStat.size, finalLocalPath);
			return buildResult();
		}

		if (!remoteStat.isDirectory()) {
			throw new Error(`Remote path "${resolvedRemote}" is neither a regular file nor a directory.`);
		}

		if (!recursive) {
			throw new Error(`Remote path "${resolvedRemote}" is a directory. Pass recursive=true to download directories.`);
		}

		ensureLocalDir(finalLocalPath);
		const visitedRemoteRealDirs = new Set<string>();

		const walkDownload = async (srcDir: string, dstDir: string, relPrefix: string) => {
			if (lifecycle.isInterrupted()) return;

			let realSrcDir = srcDir;
			try {
				realSrcDir = await sftpRealpath(sftp, srcDir);
			} catch {
				// Fallback to logical path if realpath fails.
			}
			if (visitedRemoteRealDirs.has(realSrcDir)) return;
			visitedRemoteRealDirs.add(realSrcDir);

			const entries = await sftpReaddir(sftp, srcDir);
			entries.sort((a, b) => a.filename.localeCompare(b.filename));

			for (const entry of entries) {
				if (lifecycle.isInterrupted()) return;
				if (!isSafeEntryName(entry.filename)) continue;

				const srcChild = path.posix.join(srcDir, entry.filename);
				const dstChild = path.join(dstDir, entry.filename);
				ensureLocalPathWithinRoot(finalLocalPath, dstChild);

				const relChild = relPrefix ? `${relPrefix}/${entry.filename}` : entry.filename;

				// Check lstat first to avoid following arbitrary symlinks outside the remote tree.
				const childLstat = await sftpLstat(sftp, srcChild);
				if (!childLstat) continue;
				if (childLstat.isSymbolicLink()) continue;

				if (childLstat.isDirectory()) {
					ensureLocalDir(dstChild);
					await walkDownload(srcChild, dstChild, relChild);
				} else if (childLstat.isFile()) {
					await downloadSingleFile(srcChild, dstChild, childLstat.size, relChild);
				}
			}
		};

		await walkDownload(resolvedRemote, finalLocalPath, "");
		return buildResult();
	} catch (err) {
		if (lifecycle.isInterrupted()) {
			return buildResult();
		}
		throw err;
	} finally {
		lifecycle.cleanup();
	}
}
