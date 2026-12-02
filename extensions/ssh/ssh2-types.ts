import type { Duplex } from "node:stream";

export interface Ssh2ParsedKey {
	isPrivateKey?(): boolean;
}

export interface Ssh2Utils {
	parseKey(data: Buffer | string, passphrase?: Buffer | string): Ssh2ParsedKey | Ssh2ParsedKey[] | Error;
}

export interface Ssh2Stats {
	size: number;
	isDirectory(): boolean;
	isFile(): boolean;
	isSymbolicLink(): boolean;
}

export interface Ssh2FileEntry {
	filename: string;
}

export interface Ssh2TransferStepOptions {
	step?: (totalTransferred: number, chunk: number, total: number) => void;
}

export interface Ssh2SftpWrapper {
	realpath(path: string, callback: (err: Error | null | undefined, absPath: string) => void): void;
	stat(path: string, callback: (err: Error | null | undefined, stats: Ssh2Stats) => void): void;
	lstat(path: string, callback: (err: Error | null | undefined, stats: Ssh2Stats) => void): void;
	mkdir(path: string, callback: (err?: Error | null) => void): void;
	readdir(location: string, callback: (err: Error | null | undefined, list: Ssh2FileEntry[]) => void): void;
	open(
		filename: string,
		flags: string,
		callback: (err: Error | null | undefined, handle: Buffer) => void,
	): void;
	close(handle: Buffer, callback: (err?: Error | null) => void): void;
	fastPut(
		localPath: string,
		remotePath: string,
		options: Ssh2TransferStepOptions,
		callback: (err?: Error | null) => void,
	): void;
	fastGet(
		remotePath: string,
		localPath: string,
		options: Ssh2TransferStepOptions,
		callback: (err?: Error | null) => void,
	): void;
	end(): void;
}

export interface Ssh2ClientChannel {
	stderr: {
		on(event: "data", listener: (data: Buffer) => void): unknown;
	};
	on(event: "data", listener: (data: Buffer) => void): this;
	on(event: "exit" | "close", listener: (code: number | null, signalName?: string) => void): this;
	on(event: "error", listener: (err: Error) => void): this;
	signal(signalName: string): boolean;
	close(): boolean;
}

export type Ssh2AuthMethod =
	| { type: "none"; username: string }
	| { type: "agent"; username: string; agent: string }
	| { type: "publickey"; username: string; key: Buffer; passphrase?: string }
	| { type: "password"; username: string; password: string }
	| {
			type: "keyboard-interactive";
			username: string;
			prompt: (
				name: string,
				instructions: string,
				lang: string,
				prompts: Array<{ prompt: string; echo?: boolean }>,
				finish: (responses: string[]) => void,
			) => void;
	  };

export type Ssh2AuthHandler = (
	authsLeft: string[],
	partialSuccess: boolean,
	next: (auth: Ssh2AuthMethod) => void,
) => void;

export interface Ssh2ConnectConfig {
	host?: string;
	port?: number;
	username?: string;
	sock?: Duplex;
	readyTimeout?: number;
	keepaliveInterval?: number;
	keepaliveCountMax?: number;
	authHandler?: Ssh2AuthHandler;
	hostVerifier?: (key: Buffer, verify: (valid: boolean) => void) => void;
}

export interface Ssh2Client {
	connect(config: Ssh2ConnectConfig): this;
	end(): this;
	exec(command: string, callback: (err: Error | undefined, channel: Ssh2ClientChannel) => void): boolean;
	sftp(callback: (err: Error | undefined, sftp: Ssh2SftpWrapper) => void): boolean;
	forwardOut(
		srcIP: string,
		srcPort: number,
		dstIP: string,
		dstPort: number,
		callback: (err: Error | undefined, stream: Duplex) => void,
	): boolean;
	on(event: "close" | "end", listener: () => void): this;
	on(event: "error", listener: (err: Error) => void): this;
	once(event: "ready" | "close", listener: () => void): this;
	once(event: "error", listener: (err: Error) => void): this;
	removeListener(event: string, listener: (...args: any[]) => void): this;
}

export interface Ssh2ClientConstructor {
	new (): Ssh2Client;
}

export interface Ssh2Module {
	Client: Ssh2ClientConstructor;
	utils: Ssh2Utils;
}
