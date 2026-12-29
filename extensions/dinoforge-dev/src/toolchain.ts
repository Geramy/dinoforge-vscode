import * as fs from 'fs';
import * as path from 'path';

export type LoomTarget = 'rdna' | 'agx' | 'adreno' | 'maxwell';

export const LOOM_TARGET_ISA: Record<LoomTarget, string> = {
	rdna: 'gfx1151',
	agx: 'apple-m5-max-gpu',
	adreno: 'adreno-830',
	maxwell: 'sm_53',
};

export const LOOMC_DIAG_RE =
	/^([^:\s][^:]*):(\d+):(\d+):\s+(error|warning|info|note)(?:\[([A-Za-z0-9_-]+)\])?:\s+(.*)$/i;

export interface ParsedLoomDiagnostic {
	file: string;
	lineZeroBased: number;
	colZeroBased: number;
	severity: 'error' | 'warning' | 'info';
	code?: string;
	message: string;
}

export interface CompileCommandEntry {
	directory: string;
	command: string;
	file: string;
}

export interface ClangdConfigOptions {
	clangPath: string;
	cCompilerPath: string;
	targetTriple: string;
	sysroot: string;
}

export function parseLoomcDiagnosticsText(output: string): ParsedLoomDiagnostic[] {
	const items: ParsedLoomDiagnostic[] = [];
	for (const rawLine of output.split(/\r?\n/)) {
		const m = LOOMC_DIAG_RE.exec(rawLine.trim());
		if (!m) {
			continue;
		}
		const lineZeroBased = Math.max(0, Number.parseInt(m[2], 10) - 1);
		const colZeroBased = Math.max(0, Number.parseInt(m[3], 10) - 1);
		const sevWord = m[4].toLowerCase();
		const severity: 'error' | 'warning' | 'info' =
			sevWord === 'error' ? 'error' : sevWord === 'warning' ? 'warning' : 'info';
		items.push({
			file: m[1],
			lineZeroBased,
			colZeroBased,
			severity,
			code: m[5] || undefined,
			message: m[6],
		});
	}
	return items;
}

export function buildClangdFallbackFlags(sysroot: string, targetTriple: string): string[] {
	return [
		'-std=c++23',
		`--target=${targetTriple}`,
		`--sysroot=${sysroot}`,
		'-isystem',
		`${sysroot}/include`,
		'-isystem',
		`${sysroot}/include/c++/v1`,
		'-I/sdk/libdino/include',
		'-D__dinoforge__=1',
	];
}

export function buildClangdYaml(opts: ClangdConfigOptions): string {
	const flags = [
		...buildClangdFallbackFlags(opts.sysroot, opts.targetTriple),
		'-Wall',
		'-Wextra',
	];
	const formattedFlags = flags.map((f) => `    - ${JSON.stringify(f)}`).join('\n');
	return [
		'CompileFlags:',
		`  Compiler: ${opts.clangPath}`,
		'  Add:',
		formattedFlags,
		'Diagnostics:',
		'  UnusedIncludes: Strict',
		'',
	].join('\n');
}

export function buildCmakeConfigureArgs(
	workspaceRoot: string,
	buildDir: string,
	opts: ClangdConfigOptions
): string[] {
	const absBuildDir = path.isAbsolute(buildDir) ? buildDir : path.join(workspaceRoot, buildDir);
	return [
		'-DCMAKE_SYSTEM_NAME=DinoForge',
		'-G',
		'Ninja',
		'-S',
		workspaceRoot,
		'-B',
		absBuildDir,
		'-DCMAKE_EXPORT_COMPILE_COMMANDS=ON',
		`-DCMAKE_C_COMPILER=${opts.cCompilerPath}`,
		`-DCMAKE_CXX_COMPILER=${opts.clangPath}`,
		`-DCMAKE_C_COMPILER_TARGET=${opts.targetTriple}`,
		`-DCMAKE_CXX_COMPILER_TARGET=${opts.targetTriple}`,
		`-DCMAKE_SYSROOT=${opts.sysroot}`,
		'-DCMAKE_CXX_STANDARD=23',
		'-DCMAKE_CXX_STANDARD_REQUIRED=ON',
	];
}

export function buildNinjaArgs(workspaceRoot: string, buildDir: string, target?: string): string[] {
	const absBuildDir = path.isAbsolute(buildDir) ? buildDir : path.join(workspaceRoot, buildDir);
	const args = ['-C', absBuildDir];
	if (target && target.trim().length > 0) {
		args.push(target.trim());
	}
	return args;
}

export function buildToolchainTerminalEnv(sysroot: string): Record<string, string> {
	return {
		DINOFORGE_OS: '1',
		TERM: 'xterm-256color',
		PATH: '/bin:/apps/firefox:/apps',
		DINOFORGE_SYSROOT: sysroot,
		CC: '/bin/clang',
		CXX: '/bin/clang++',
		CMAKE_GENERATOR: 'Ninja',
	};
}

export function collectCppSources(root: string): string[] {
	const found: string[] = [];
	const skipDirs = new Set(['.git', 'target', 'node_modules', 'build', 'out']);
	const walk = (dir: string): void => {
		let names: string[];
		try {
			names = fs.readdirSync(dir);
		} catch {
			return;
		}
		for (const name of names) {
			if (skipDirs.has(name) || name === '.' || name === '..') {
				continue;
			}
			const full = path.join(dir, name);
			let isDir = false;
			try {
				isDir = fs.statSync(full).isDirectory();
			} catch {
				isDir = false;
			}
			if (isDir) {
				walk(full);
			} else if (/\.(c|cc|cpp|cxx)$/i.test(name)) {
				found.push(full);
			}
		}
	};
	walk(root);
	return found.sort();
}

export function writeClangdWorkspaceFiles(
	workspaceRoot: string,
	opts: ClangdConfigOptions
): { outFile: string; clangdFile: string; entries: number } {
	const sources = collectCppSources(workspaceRoot);
	const baseFlags = [
		`--target=${opts.targetTriple}`,
		`--sysroot=${opts.sysroot}`,
		'-isystem',
		`${opts.sysroot}/include`,
		'-isystem',
		`${opts.sysroot}/include/c++/v1`,
		'-I/sdk/libdino/include',
		'-D__dinoforge__=1',
		'-Wall',
		'-Wextra',
	];

	const entries: CompileCommandEntry[] = sources.map((file) => {
		const isC = file.endsWith('.c');
		const compiler = isC ? opts.cCompilerPath : opts.clangPath;
		const stdFlag = isC ? '-std=c23' : '-std=c++23';
		return {
			directory: workspaceRoot,
			command: [compiler, stdFlag, ...baseFlags, '-c', file].join(' '),
			file,
		};
	});

	const buildDir = path.join(workspaceRoot, 'build');
	fs.mkdirSync(buildDir, { recursive: true });
	const outFile = path.join(buildDir, 'compile_commands.json');
	fs.writeFileSync(outFile, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');

	const clangdFile = path.join(workspaceRoot, '.clangd');
	fs.writeFileSync(clangdFile, buildClangdYaml(opts), 'utf8');

	return { outFile, clangdFile, entries: entries.length };
}
