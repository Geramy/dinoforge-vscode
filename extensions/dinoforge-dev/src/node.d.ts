declare module 'child_process' {
	export interface ExecFileOptions {
		cwd?: string;
		env?: Record<string, string | undefined>;
	}
	export interface SpawnOptions {
		cwd?: string;
		env?: Record<string, string | undefined>;
	}
	export interface ReadableStreamLike {
		on(event: 'data', listener: (chunk: { toString(encoding?: string): string }) => void): this;
	}
	export interface ChildProcess {
		readonly stdout: ReadableStreamLike | null;
		readonly stderr: ReadableStreamLike | null;
		on(event: 'close', listener: (code: number | null) => void): this;
		on(event: 'error', listener: (err: Error) => void): this;
	}
	export function execFile(
		file: string,
		args: readonly string[],
		options: ExecFileOptions,
		callback: (error: Error | null, stdout: string, stderr: string) => void
	): void;
	export function execFile(
		file: string,
		args: readonly string[],
		callback: (error: Error | null, stdout: string, stderr: string) => void
	): void;
	export function spawn(
		command: string,
		args: readonly string[],
		options?: SpawnOptions
	): ChildProcess;
}

declare module 'fs' {
	export interface Dirent {
		readonly name: string;
		isDirectory(): boolean;
		isFile(): boolean;
	}
	export interface Stats {
		isDirectory(): boolean;
		isFile(): boolean;
	}
	export function existsSync(p: string): boolean;
	export function mkdirSync(p: string, options?: { recursive?: boolean }): void;
	export function readdirSync(p: string): string[];
	export function readdirSync(p: string, options: { withFileTypes: true }): Dirent[];
	export function readFileSync(p: string, encoding: 'utf8'): string;
	export function statSync(p: string): Stats;
	export function writeFileSync(p: string, data: string, encoding: 'utf8'): void;
}

declare module 'os' {
	export function homedir(): string;
}

declare module 'path' {
	export function basename(p: string): string;
	export function dirname(p: string): string;
	export function isAbsolute(p: string): boolean;
	export function join(...paths: string[]): string;
	export function relative(from: string, to: string): string;
	export function resolve(...paths: string[]): string;
}

declare const process: {
	readonly arch: string;
	readonly env: Record<string, string | undefined>;
};
