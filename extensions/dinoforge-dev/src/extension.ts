import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

type LoomTarget = 'rdna' | 'agx' | 'adreno' | 'maxwell';

const LOOM_TARGET_ISA: Record<LoomTarget, string> = {
	rdna: 'gfx1151',
	agx: 'apple-m5-max-gpu',
	adreno: 'adreno-830',
	maxwell: 'sm_53',
};

const LOOMC_DIAG_RE =
	/^([^:\s][^:]*):(\d+):(\d+):\s+(error|warning|info|note)(?:\[([A-Za-z0-9_-]+)\])?:\s+(.*)$/i;

export function activate(context: vscode.ExtensionContext): void {
	const diagnostics = vscode.languages.createDiagnosticCollection('loomc');
	const outputChannel = vscode.window.createOutputChannel('DinoForgeOS Toolchain');
	const svctlStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
	svctlStatusBar.command = 'dinoforge.inspectServices';
	svctlStatusBar.tooltip = 'Inspect DinoForgeOS system services via /bin/svctl';
	svctlStatusBar.text = '$(server-process) DinoForge: svctl';
	svctlStatusBar.show();

	context.subscriptions.push(diagnostics, outputChannel, svctlStatusBar);

	context.subscriptions.push(
		vscode.commands.registerCommand('dinoforge.compileLoom', async () => {
			const editor = vscode.window.activeTextEditor;
			if (!editor || !editor.document.fileName.endsWith('.loom')) {
				vscode.window.showWarningMessage('Open a .loom kernel or shader file to compile with loomc.');
				return;
			}
			const cfg = vscode.workspace.getConfiguration('dinoforge');
			const defaultTarget = cfg.get<LoomTarget>('loomc.defaultTarget', 'rdna');
			const picked = await vscode.window.showQuickPick<vscode.QuickPickItem & { target: LoomTarget }>(
				[
					{ label: 'AMD RDNA (gfx1151 / gfx1201)', description: '--target=rdna', target: 'rdna' },
					{ label: 'Apple M4/M5 AGX', description: '--target=agx', target: 'agx' },
					{ label: 'Qualcomm Adreno 810/830', description: '--target=adreno', target: 'adreno' },
					{ label: 'NVIDIA Maxwell GM20B (sm_53)', description: '--target=maxwell', target: 'maxwell' },
				],
				{
					placeHolder: `Select Loom GPU target (default: ${defaultTarget})`,
				}
			);
			const target = picked?.target ?? defaultTarget;
			await runLoomcDiagnostics(editor.document, target, diagnostics, outputChannel);
		}),

		vscode.commands.registerCommand('dinoforge.buildApp', async () => {
			const folder = vscode.workspace.workspaceFolders?.[0];
			if (!folder) {
				vscode.window.showWarningMessage('Open a DinoForgeOS workspace folder before building.');
				return;
			}
			const root = folder.uri.fsPath;
			const cfg = vscode.workspace.getConfiguration('dinoforge');
			const hasCargo = fs.existsSync(path.join(root, 'Cargo.toml'));
			if (hasCargo) {
				const task = new vscode.Task(
					{ type: 'dinoforge-cargo', command: 'build' },
					folder,
					'Cargo Build (DinoForgeOS)',
					'dinoforge-cargo',
					new vscode.ShellExecution('cargo', ['build']),
					'$dinoforge-cargo'
				);
				await vscode.tasks.executeTask(task);
				return;
			}

			const clang = cfg.get<string>('clang.path', '/bin/clang++');
			const triple = cfg.get<string>('clang.targetTriple', 'aarch64-unknown-dinoforge');
			const sysroot = cfg.get<string>('sysroot', '/sdk/sysroot');
			const activeFile = vscode.window.activeTextEditor?.document.fileName ?? 'src/main.cpp';
			const task = new vscode.Task(
				{ type: 'dinoforge-clang', sources: [activeFile], targetTriple: triple },
				folder,
				`clang++ (${triple})`,
				'dinoforge-clang',
				new vscode.ShellExecution(clang, [
					`-std=c++23`,
					`--target=${triple}`,
					`--sysroot=${sysroot}`,
					`-isystem`,
					`${sysroot}/include`,
					`-I/sdk/libdino/include`,
					`-Wall`,
					`-Wextra`,
					`-Werror`,
					activeFile,
					`-o`,
					path.join(root, 'build', 'app.elf'),
				]),
				'$dinoforge-clang'
			);
			await vscode.tasks.executeTask(task);
		}),

		vscode.commands.registerCommand('dinoforge.configureClangd', async () => {
			const folder = vscode.workspace.workspaceFolders?.[0];
			if (!folder) {
				vscode.window.showWarningMessage('Open a workspace folder to generate compile_commands.json.');
				return;
			}
			const generated = await generateCompileCommands(folder.uri.fsPath);
			vscode.window.showInformationMessage(
				`Configured DinoForgeOS clangd sysroot & wrote ${generated.entries} entries to ${generated.outFile}`
			);
		}),

		vscode.commands.registerCommand('dinoforge.inspectServices', async () => {
			await refreshSvctlStatus(svctlStatusBar, outputChannel, true);
		}),

		vscode.workspace.onDidSaveTextDocument(async (doc) => {
			if (doc.languageId === 'loom' || doc.fileName.endsWith('.loom')) {
				const target = vscode.workspace
					.getConfiguration('dinoforge')
					.get<LoomTarget>('loomc.defaultTarget', 'rdna');
				await runLoomcDiagnostics(doc, target, diagnostics, outputChannel);
			}
		}),

		vscode.tasks.registerTaskProvider('loomc', {
			provideTasks(): vscode.Task[] {
				const folder = vscode.workspace.workspaceFolders?.[0];
				if (!folder) {
					return [];
				}
				const loomc = vscode.workspace
					.getConfiguration('dinoforge')
					.get<string>('loomc.path', '/bin/loomc');
				const targets: LoomTarget[] = ['rdna', 'agx', 'adreno', 'maxwell'];
				return targets.map(
					(t) =>
						new vscode.Task(
							{ type: 'loomc', source: '${file}', target: t },
							folder,
							`loomc: compile active .loom (${t} / ${LOOM_TARGET_ISA[t]})`,
							'loomc',
							new vscode.ShellExecution(loomc, [
								`--target=${t}`,
								`--isa=${LOOM_TARGET_ISA[t]}`,
								'--diagnostics-format=lsp',
								'${file}',
							]),
							'$loomc'
						)
				);
			},
			resolveTask(task: vscode.Task): vscode.Task {
				return task;
			},
		})
	);

	void refreshSvctlStatus(svctlStatusBar, outputChannel, false);
}

async function runLoomcDiagnostics(
	document: vscode.TextDocument,
	target: LoomTarget,
	collection: vscode.DiagnosticCollection,
	output: vscode.OutputChannel
): Promise<void> {
	const cfg = vscode.workspace.getConfiguration('dinoforge');
	const loomcPath = cfg.get<string>('loomc.path', '/bin/loomc');
	const args = [
		`--target=${target}`,
		`--isa=${LOOM_TARGET_ISA[target]}`,
		'--diagnostics-format=lsp',
		document.fileName,
	];

	output.appendLine(`[loomc] ${loomcPath} ${args.join(' ')}`);

	return new Promise((resolve) => {
		cp.execFile(loomcPath, args, { cwd: path.dirname(document.fileName) }, (err, stdout, stderr) => {
			const combined = `${stdout}\n${stderr}`.trim();
			if (combined.length > 0) {
				output.appendLine(combined);
			}
			const parsed = parseLoomcOutput(combined, document.uri);
			collection.set(document.uri, parsed);
			if (!err && parsed.length === 0) {
				vscode.window.setStatusBarMessage(
					`$(check) loomc (${target}): ${path.basename(document.fileName)} compiled cleanly`,
					4000
				);
			}
			resolve();
		});
	});
}

function parseLoomcOutput(stderr: string, fallbackUri: vscode.Uri): vscode.Diagnostic[] {
	const items: vscode.Diagnostic[] = [];
	for (const rawLine of stderr.split(/\r?\n/)) {
		const m = LOOMC_DIAG_RE.exec(rawLine.trim());
		if (!m) {
			continue;
		}
		const line = Math.max(0, Number.parseInt(m[2], 10) - 1);
		const col = Math.max(0, Number.parseInt(m[3], 10) - 1);
		const sevWord = m[4].toLowerCase();
		const severity =
			sevWord === 'error'
				? vscode.DiagnosticSeverity.Error
				: sevWord === 'warning'
					? vscode.DiagnosticSeverity.Warning
					: vscode.DiagnosticSeverity.Information;
		const range = new vscode.Range(line, col, line, col + 1);
		const diag = new vscode.Diagnostic(range, m[6], severity);
		diag.source = 'loomc';
		if (m[5]) {
			diag.code = m[5];
		}
		if (fallbackUri.fsPath.endsWith(m[1]) || m[1].length > 0) {
			items.push(diag);
		}
	}
	return items;
}

async function generateCompileCommands(
	workspaceRoot: string
): Promise<{ outFile: string; entries: number }> {
	const cfg = vscode.workspace.getConfiguration('dinoforge');
	const clang = cfg.get<string>('clang.path', '/bin/clang++');
	const triple = cfg.get<string>('clang.targetTriple', 'aarch64-unknown-dinoforge');
	const sysroot = cfg.get<string>('sysroot', '/sdk/sysroot');

	const sources = collectCppSources(workspaceRoot);
	const baseFlags = [
		`--target=${triple}`,
		`--sysroot=${sysroot}`,
		'-isystem',
		`${sysroot}/include`,
		'-I/sdk/libdino/include',
		'-D__dinoforge__=1',
		'-Wall',
		'-Wextra',
	];

	const entries = sources.map((file) => {
		const isC = file.endsWith('.c');
		const compiler = isC ? '/bin/clang' : clang;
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
	return { outFile, entries: entries.length };
}

function collectCppSources(root: string): string[] {
	const found: string[] = [];
	const skipDirs = new Set(['.git', 'target', 'node_modules', 'build']);
	const walk = (dir: string): void => {
		let dirents: fs.Dirent[];
		try {
			dirents = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const d of dirents) {
			if (skipDirs.has(d.name)) {
				continue;
			}
			const full = path.join(dir, d.name);
			if (d.isDirectory()) {
				walk(full);
			} else if (/\.(c|cc|cpp|cxx)$/i.test(d.name)) {
				found.push(full);
			}
		}
	};
	walk(root);
	return found.sort();
}

async function refreshSvctlStatus(
	statusBar: vscode.StatusBarItem,
	output: vscode.OutputChannel,
	revealOutput: boolean
): Promise<void> {
	const svctl = vscode.workspace
		.getConfiguration('dinoforge')
		.get<string>('svctl.path', '/bin/svctl');

	return new Promise((resolve) => {
		cp.execFile(svctl, ['status'], (err, stdout, stderr) => {
			if (err) {
				statusBar.text = '$(warning) DinoForge: svctl offline';
				if (revealOutput) {
					output.appendLine(`[svctl] unavailable (${stderr || err.message})`);
					output.show(true);
				}
				resolve();
				return;
			}
			const lines = stdout
				.split(/\r?\n/)
				.map((l) => l.trim())
				.filter((l) => l.length > 0);
			const running = lines.filter((l) => /\brunning\b/i.test(l)).length;
			const failed = lines.filter((l) => /\b(failed|degraded|crashed)\b/i.test(l)).length;
			statusBar.text =
				failed > 0
					? `$(error) svctl: ${running} up / ${failed} degraded`
					: `$(server-process) svctl: ${running} services`;
			if (revealOutput) {
				output.appendLine('=== /bin/svctl status ===');
				output.appendLine(stdout.trim());
				output.show(true);
			}
			resolve();
		});
	});
}

export function deactivate(): void {
	// Subscriptions are disposed automatically by VS Code.
}
