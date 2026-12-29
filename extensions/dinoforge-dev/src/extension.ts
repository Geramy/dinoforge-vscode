import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
	buildCheckArgs,
	buildInitArgs,
	buildPackArgs,
	buildSubmitArgs,
	DinopkgConfig,
	DinopkgTemplate,
	ParsedDinopkgDiagnostic,
	parseDinopkgCheckDiagnostics,
	providePackageTomlCompletions,
	resolveDefaultCertPath,
	resolveDefaultKeyPath,
	resolveDinopkgBinary,
	validatePackageTomlText,
} from './dinopkg';
import {
	buildClangdFallbackFlags,
	buildCmakeConfigureArgs,
	buildNinjaArgs,
	buildToolchainTerminalEnv,
	collectCppSources,
	LOOM_TARGET_ISA,
	LoomTarget,
	parseLoomcDiagnosticsText,
	writeClangdWorkspaceFiles,
} from './toolchain';

function createToolExecution(
	command: string,
	args: string[],
	cwd?: string,
	env?: Record<string, string>
): vscode.ShellExecution | vscode.ProcessExecution {
	if (!fs.existsSync('/bin/sh') && typeof vscode.ProcessExecution === 'function') {
		const opts: vscode.ProcessExecutionOptions = {};
		if (cwd) opts.cwd = cwd;
		if (env) opts.env = env;
		return new vscode.ProcessExecution(command, args, opts);
	}
	const opts: vscode.ShellExecutionOptions = {};
	if (cwd) opts.cwd = cwd;
	if (env) opts.env = env;
	return new vscode.ShellExecution(command, args, opts);
}

async function executeTaskAndWait(task: vscode.Task): Promise<number | undefined> {
	return new Promise<number | undefined>((resolve) => {
		let settled = false;
		let listener: vscode.Disposable | undefined;
		let execPromise: Promise<vscode.TaskExecution>;
		const finish = (code: number | undefined): void => {
			if (settled) return;
			settled = true;
			listener?.dispose();
			resolve(code);
		};
		if (typeof vscode.tasks.onDidEndTaskProcess === 'function') {
			listener = vscode.tasks.onDidEndTaskProcess((ev) => {
				if (ev.execution.task === task || ev.execution.task.name === task.name) {
					finish(ev.exitCode);
				}
			});
		}
		execPromise = vscode.tasks.executeTask(task);
		void execPromise.then(
			() => {
				if (typeof vscode.tasks.onDidEndTaskProcess !== 'function') {
					finish(0);
				}
			},
			() => finish(1)
		);
	});
}

function getToolchainOptions() {
	const cfg = vscode.workspace.getConfiguration('dinoforge');
	const configuredShell = cfg.get<string>('shell.path', '/bin/sh');
	const defaultShell = fs.existsSync('/bin/sh') ? '/bin/sh' : '/bin/node';
	const shellPath = fs.existsSync(configuredShell) ? configuredShell : defaultShell;
	const defaultTriple = process.arch === 'x64' ? 'x86_64-unknown-dinoforge' : 'aarch64-unknown-dinoforge';
	return {
		clangPath: cfg.get<string>('clang.path', '/bin/clang++'),
		cCompilerPath: '/bin/clang',
		clangdPath: cfg.get<string>('clangd.path', '/bin/clangd'),
		cmakePath: cfg.get<string>('cmake.path', '/bin/cmake'),
		ninjaPath: cfg.get<string>('ninja.path', '/bin/ninja'),
		loomcPath: cfg.get<string>('loomc.path', '/bin/loomc'),
		shellPath,
		shellArgs: shellPath.endsWith('/node') ? ['-i'] : [],
		targetTriple: cfg.get<string>('clang.targetTriple', defaultTriple),
		sysroot: cfg.get<string>('sysroot', '/sdk/sysroot'),
	};
}

function getDinopkgConfig(): DinopkgConfig {
	const cfg = vscode.workspace.getConfiguration('dinoforge');
	return {
		dinopkgPath: resolveDinopkgBinary(cfg.get<string>('dinopkg.path', '/bin/dinopkg')),
		hubUrl: cfg.get<string>('dinopkg.hubUrl', 'https://hub.dinoforge.org'),
		publisherId: cfg.get<string>('dinopkg.publisherId', 'org.dinoforge.dev'),
		certPath: cfg.get<string>('dinopkg.certPath', ''),
		keyPath: cfg.get<string>('dinopkg.keyPath', ''),
	};
}

export function activate(context: vscode.ExtensionContext): void {
	const diagnostics = vscode.languages.createDiagnosticCollection('loomc');
	const dinopkgDiagnostics = vscode.languages.createDiagnosticCollection('dinopkg');
	const outputChannel = vscode.window.createOutputChannel('DinoForgeOS Toolchain');
	const dinopkgChannel = vscode.window.createOutputChannel('DinoPkg');
	const svctlStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
	svctlStatusBar.command = 'dinoforge.inspectServices';
	svctlStatusBar.tooltip = 'Inspect DinoForgeOS system services via /bin/svctl';
	svctlStatusBar.text = '$(server-process) DinoForge: svctl';
	svctlStatusBar.show();

	context.subscriptions.push(diagnostics, dinopkgDiagnostics, outputChannel, dinopkgChannel, svctlStatusBar);

	context.subscriptions.push(
		vscode.commands.registerCommand('dinoforge.compileLoom', async () => {
			const editor = vscode.window.activeTextEditor;
			if (!editor || !editor.document.fileName.endsWith('.loom')) {
				void vscode.window.showWarningMessage('Open a .loom kernel or shader file to compile with loomc.');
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

		vscode.commands.registerCommand('dinoforge.configureCMake', async () => {
			const folder = vscode.workspace.workspaceFolders?.[0];
			if (!folder) {
				void vscode.window.showWarningMessage('Open a workspace folder containing CMakeLists.txt.');
				return;
			}
			const opts = getToolchainOptions();
			const args = buildCmakeConfigureArgs(folder.uri.fsPath, 'build', opts);
			const task = new vscode.Task(
				{ type: 'dinoforge-cmake', command: 'configure', buildDir: 'build' },
				folder,
				'CMake Configure (Ninja / DinoForgeOS)',
				'dinoforge-cmake',
				createToolExecution(opts.cmakePath, args, folder.uri.fsPath, buildToolchainTerminalEnv(opts.sysroot)),
				'$dinoforge-cmake'
			);
			await vscode.tasks.executeTask(task);
		}),

		vscode.commands.registerCommand('dinoforge.buildApp', async () => {
			const folder = vscode.workspace.workspaceFolders?.[0];
			if (!folder) {
				void vscode.window.showWarningMessage('Open a DinoForgeOS workspace folder before building.');
				return;
			}
			const root = folder.uri.fsPath;
			const opts = getToolchainOptions();
			const toolEnv = buildToolchainTerminalEnv(opts.sysroot);

			if (fs.existsSync(path.join(root, 'CMakeLists.txt'))) {
				const buildNinja = path.join(root, 'build', 'build.ninja');
				if (!fs.existsSync(buildNinja)) {
					const cfgTask = new vscode.Task(
						{ type: 'dinoforge-cmake', command: 'configure', buildDir: 'build' },
						folder,
						'CMake Configure (Ninja)',
						'dinoforge-cmake',
						createToolExecution(opts.cmakePath, buildCmakeConfigureArgs(root, 'build', opts), root, toolEnv),
						'$dinoforge-cmake'
					);
					const cfgCode = await executeTaskAndWait(cfgTask);
					if (cfgCode !== undefined && cfgCode !== 0) {
						return;
					}
				}
				const ninjaTask = new vscode.Task(
					{ type: 'dinoforge-ninja', buildDir: 'build' },
					folder,
					'Ninja Build (DinoForgeOS)',
					'dinoforge-ninja',
					createToolExecution(opts.ninjaPath, buildNinjaArgs(root, 'build'), root, toolEnv),
					'$dinoforge-clang'
				);
				await executeTaskAndWait(ninjaTask);
				return;
			}

			if (fs.existsSync(path.join(root, 'Cargo.toml'))) {
				const task = new vscode.Task(
					{ type: 'dinoforge-cargo', command: 'build' },
					folder,
					'Cargo Build (DinoForgeOS)',
					'dinoforge-cargo',
					createToolExecution('cargo', ['build'], root, toolEnv),
					'$dinoforge-cargo'
				);
				await vscode.tasks.executeTask(task);
				return;
			}

			const activeFile = vscode.window.activeTextEditor?.document.fileName ?? 'src/main.cpp';
			const task = new vscode.Task(
				{ type: 'dinoforge-clang', sources: [activeFile], targetTriple: opts.targetTriple },
				folder,
				`clang++ (${opts.targetTriple})`,
				'dinoforge-clang',
				createToolExecution(
					opts.clangPath,
					[
						'-std=c++23',
						`--target=${opts.targetTriple}`,
						`--sysroot=${opts.sysroot}`,
						'-isystem',
						`${opts.sysroot}/include`,
						'-isystem',
						`${opts.sysroot}/include/c++/v1`,
						'-I/sdk/libdino/include',
						'-Wall',
						'-Wextra',
						'-Werror',
						activeFile,
						'-o',
						path.join(root, 'build', 'app.elf'),
					],
					root,
					toolEnv
				),
				'$dinoforge-clang'
			);
			await vscode.tasks.executeTask(task);
		}),

		vscode.commands.registerCommand('dinoforge.configureClangd', async () => {
			const folder = vscode.workspace.workspaceFolders?.[0];
			if (!folder) {
				void vscode.window.showWarningMessage('Open a workspace folder to generate compile_commands.json.');
				return;
			}
			const generated = await configureClangdForWorkspace(folder.uri.fsPath, outputChannel);
			void vscode.window.showInformationMessage(
				`Configured DinoForgeOS clangd (/bin/clangd -> /sdk/sysroot/include) & wrote ${generated.entries} entries to ${generated.outFile}`
			);
		}),

		vscode.commands.registerCommand('dinoforge.openToolchainTerminal', () => {
			const folder = vscode.workspace.workspaceFolders?.[0];
			const opts = getToolchainOptions();
			const terminal = vscode.window.createTerminal({
				name: 'DinoForgeOS Toolchain (dinoforge-pty)',
				shellPath: opts.shellPath,
				shellArgs: opts.shellArgs,
				cwd: folder?.uri.fsPath ?? '/workspace',
				env: buildToolchainTerminalEnv(opts.sysroot),
			});
			terminal.show();
		}),

		vscode.commands.registerCommand('dinoforge.inspectServices', async () => {
			await refreshSvctlStatus(svctlStatusBar, outputChannel, true);
		}),

		vscode.commands.registerCommand('dinoforge.dinopkg.newApp', async () => {
			await runDinopkgNewApp(dinopkgChannel);
		}),

		vscode.commands.registerCommand('dinoforge.dinopkg.check', async () => {
			const folder = vscode.workspace.workspaceFolders?.[0];
			if (!folder) {
				void vscode.window.showWarningMessage('Open a DinoPkg workspace folder containing Package.toml.');
				return;
			}
			await runDinopkgPreflightCheck(folder.uri.fsPath, dinopkgDiagnostics, dinopkgChannel, true);
		}),

		vscode.commands.registerCommand('dinoforge.dinopkg.pack', async () => {
			const folder = vscode.workspace.workspaceFolders?.[0];
			if (!folder) {
				void vscode.window.showWarningMessage('Open a DinoPkg workspace folder containing Package.toml.');
				return;
			}
			await runDinopkgPack(folder.uri.fsPath, dinopkgDiagnostics, dinopkgChannel);
		}),

		vscode.commands.registerCommand('dinoforge.dinopkg.submit', async () => {
			const folder = vscode.workspace.workspaceFolders?.[0];
			if (!folder) {
				void vscode.window.showWarningMessage('Open a DinoPkg workspace folder before submitting.');
				return;
			}
			await runDinopkgSubmit(folder.uri.fsPath, dinopkgDiagnostics, dinopkgChannel);
		}),

		vscode.commands.registerCommand('dinoforge.dinopkg.status', async () => {
			await runDinopkgStatus(dinopkgChannel);
		}),

		vscode.window.registerTerminalProfileProvider('dinoforge.toolchainTerminal', {
			provideTerminalProfile() {
				const folder = vscode.workspace.workspaceFolders?.[0];
				const opts = getToolchainOptions();
				return new vscode.TerminalProfile({
					name: 'DinoForgeOS Toolchain Shell',
					shellPath: opts.shellPath,
					shellArgs: opts.shellArgs,
					cwd: folder?.uri.fsPath ?? '/workspace',
					env: buildToolchainTerminalEnv(opts.sysroot),
				});
			},
		}),

		vscode.workspace.onDidSaveTextDocument(async (doc) => {
			if (doc.languageId === 'loom' || doc.fileName.endsWith('.loom')) {
				const target = vscode.workspace
					.getConfiguration('dinoforge')
					.get<LoomTarget>('loomc.defaultTarget', 'rdna');
				await runLoomcDiagnostics(doc, target, diagnostics, outputChannel);
			} else if (path.basename(doc.fileName) === 'Package.toml') {
				applyPackageTomlValidation(doc, dinopkgDiagnostics);
			}
		}),

		vscode.languages.registerCompletionItemProvider(
			[{ pattern: '**/Package.toml' }, { language: 'toml', pattern: '**/Package.toml' }],
			{
				provideCompletionItems(document: vscode.TextDocument, position: vscode.Position): vscode.CompletionItem[] {
					const lineText = typeof document.lineAt === 'function'
						? document.lineAt(position.line).text
						: (document.getText().split(/\r?\n/)[position.line] ?? '');
					const specs = providePackageTomlCompletions(document.getText(), lineText, position.line);
					return specs.map((spec) => {
						const kind =
							spec.kind === 'enum'
								? vscode.CompletionItemKind.Enum
								: spec.kind === 'struct'
									? vscode.CompletionItemKind.Struct
									: spec.kind === 'snippet'
										? vscode.CompletionItemKind.Snippet
										: vscode.CompletionItemKind.Property;
						const item = new vscode.CompletionItem(spec.label, kind);
						item.detail = spec.detail;
						item.insertText = spec.isSnippet ? new vscode.SnippetString(spec.insertText) : spec.insertText;
						return item;
					});
				},
			},
			'[',
			'.',
			'='
		),

		vscode.tasks.registerTaskProvider('dinopkg', {
			provideTasks(): vscode.Task[] {
				const folder = vscode.workspace.workspaceFolders?.[0];
				if (!folder) {
					return [];
				}
				const root = folder.uri.fsPath;
				const dpCfg = getDinopkgConfig();
				const certPath = resolveDefaultCertPath(root, dpCfg.certPath);
				const keyPath = resolveDefaultKeyPath(root, dpCfg.keyPath, certPath);
				return [
					new vscode.Task(
						{ type: 'dinopkg', command: 'check' },
						folder,
						'dinopkg: pre-flight check (Package.toml, elf_audit, W^X, loomc)',
						'dinopkg',
						createToolExecution(dpCfg.dinopkgPath, buildCheckArgs(root, { certPath, hubUrl: dpCfg.hubUrl, json: false }), root),
						'$dinopkg'
					),
					new vscode.Task(
						{ type: 'dinopkg', command: 'pack' },
						folder,
						'dinopkg: build .dpk archive',
						'dinopkg',
						createToolExecution(dpCfg.dinopkgPath, buildPackArgs(root, { keyPath, json: false }), root),
						'$dinopkg'
					),
					new vscode.Task(
						{ type: 'dinopkg', command: 'submit' },
						folder,
						'dinopkg: sign & submit to dinopkg-hub (--watch)',
						'dinopkg',
						createToolExecution(dpCfg.dinopkgPath, buildSubmitArgs(root, { certPath, keyPath, hubUrl: dpCfg.hubUrl, watch: true }), root),
						'$dinopkg'
					),
				];
			},
			resolveTask(task: vscode.Task): vscode.Task {
				return task;
			},
		}),

		vscode.tasks.registerTaskProvider('loomc', {
			provideTasks(): vscode.Task[] {
				const folder = vscode.workspace.workspaceFolders?.[0];
				if (!folder) {
					return [];
				}
				const opts = getToolchainOptions();
				const targets: LoomTarget[] = ['rdna', 'agx', 'adreno', 'maxwell'];
				return targets.map(
					(t) =>
						new vscode.Task(
							{ type: 'loomc', source: '${file}', target: t },
							folder,
							`loomc: compile active .loom (${t} / ${LOOM_TARGET_ISA[t]})`,
							'loomc',
							createToolExecution(opts.loomcPath, [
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
		}),

		vscode.tasks.registerTaskProvider('dinoforge-cmake', {
			provideTasks(): vscode.Task[] {
				const folder = vscode.workspace.workspaceFolders?.[0];
				if (!folder) {
					return [];
				}
				const opts = getToolchainOptions();
				const root = folder.uri.fsPath;
				return [
					new vscode.Task(
						{ type: 'dinoforge-cmake', command: 'configure', buildDir: 'build' },
						folder,
						'cmake: configure (Ninja + /sdk/sysroot)',
						'dinoforge-cmake',
						createToolExecution(opts.cmakePath, buildCmakeConfigureArgs(root, 'build', opts)),
						'$dinoforge-cmake'
					),
					new vscode.Task(
						{ type: 'dinoforge-cmake', command: 'build', buildDir: 'build' },
						folder,
						'cmake: build (build/)',
						'dinoforge-cmake',
						createToolExecution(opts.cmakePath, ['--build', path.join(root, 'build')]),
						'$dinoforge-clang'
					),
				];
			},
			resolveTask(task: vscode.Task): vscode.Task {
				const folder = vscode.workspace.workspaceFolders?.[0];
				if (!folder) {
					return task;
				}
				const opts = getToolchainOptions();
				const root = folder.uri.fsPath;
				const buildDir = String(task.definition['buildDir'] ?? 'build');
				const cmd = String(task.definition['command'] ?? 'configure');
				if (cmd === 'build') {
					return new vscode.Task(
						task.definition,
						folder,
						task.name || 'cmake: build',
						'dinoforge-cmake',
						createToolExecution(opts.cmakePath, ['--build', path.join(root, buildDir)]),
						'$dinoforge-clang'
					);
				}
				if (cmd === 'clean') {
					return new vscode.Task(
						task.definition,
						folder,
						task.name || 'cmake: clean',
						'dinoforge-cmake',
						createToolExecution(opts.cmakePath, ['--build', path.join(root, buildDir), '--target', 'clean']),
						'$dinoforge-cmake'
					);
				}
				return new vscode.Task(
					task.definition,
					folder,
					task.name || 'cmake: configure',
					'dinoforge-cmake',
					createToolExecution(opts.cmakePath, buildCmakeConfigureArgs(root, buildDir, opts)),
					'$dinoforge-cmake'
				);
			},
		}),

		vscode.tasks.registerTaskProvider('dinoforge-ninja', {
			provideTasks(): vscode.Task[] {
				const folder = vscode.workspace.workspaceFolders?.[0];
				if (!folder) {
					return [];
				}
				const opts = getToolchainOptions();
				return [
					new vscode.Task(
						{ type: 'dinoforge-ninja', buildDir: 'build' },
						folder,
						'ninja: build (build/)',
						'dinoforge-ninja',
						createToolExecution(opts.ninjaPath, buildNinjaArgs(folder.uri.fsPath, 'build')),
						'$dinoforge-clang'
					),
				];
			},
			resolveTask(task: vscode.Task): vscode.Task {
				const folder = vscode.workspace.workspaceFolders?.[0];
				if (!folder) {
					return task;
				}
				const opts = getToolchainOptions();
				const buildDir = String(task.definition['buildDir'] ?? 'build');
				const target = typeof task.definition['target'] === 'string' ? task.definition['target'] : undefined;
				return new vscode.Task(
					task.definition,
					folder,
					task.name || 'ninja: build',
					'dinoforge-ninja',
					createToolExecution(opts.ninjaPath, buildNinjaArgs(folder.uri.fsPath, buildDir, target)),
					'$dinoforge-clang'
				);
			},
		})
	);

	// Auto-configure clangd C++23 LSP if workspace has C/C++ files and lacks compile_commands.json
	const initialFolder = vscode.workspace.workspaceFolders?.[0];
	if (initialFolder) {
		const root = initialFolder.uri.fsPath;
		const compileDb = path.join(root, 'build', 'compile_commands.json');
		if (!fs.existsSync(compileDb) && (fs.existsSync(path.join(root, 'CMakeLists.txt')) || collectCppSources(root).length > 0)) {
			void configureClangdForWorkspace(root, outputChannel);
		}
		const mainCpp = path.join(root, 'src', 'main.cpp');
		if (fs.existsSync(mainCpp) && typeof vscode.workspace.openTextDocument === 'function' && typeof vscode.window.showTextDocument === 'function') {
			void Promise.resolve().then(async () => {
				try {
					if ((vscode.window.visibleTextEditors?.length ?? 0) === 0) {
						const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(mainCpp));
						await vscode.window.showTextDocument(doc, { preview: false });
					}
					if (typeof vscode.commands.executeCommand === 'function') {
						const autoBuild = vscode.workspace.getConfiguration('dinoforge').get<boolean>('autoBuildOnOpen', false);
						if (autoBuild && fs.existsSync(path.join(root, 'CMakeLists.txt'))) {
							await vscode.commands.executeCommand('dinoforge.buildApp');
						} else {
							await vscode.commands.executeCommand('dinoforge.openToolchainTerminal');
						}
					}
				} catch {
					// Headless / mock environment without UI editor APIs.
				}
			});
		}
	}

	void refreshSvctlStatus(svctlStatusBar, outputChannel, false);
}

async function configureClangdForWorkspace(
	workspaceRoot: string,
	output: vscode.OutputChannel
): Promise<{ outFile: string; clangdFile: string; entries: number }> {
	const opts = getToolchainOptions();
	const result = writeClangdWorkspaceFiles(workspaceRoot, opts);

	try {
		const clangdCfg = vscode.workspace.getConfiguration('clangd');
		await clangdCfg.update('path', opts.clangdPath, vscode.ConfigurationTarget.Workspace);
		await clangdCfg.update(
			'fallbackFlags',
			buildClangdFallbackFlags(opts.sysroot, opts.targetTriple),
			vscode.ConfigurationTarget.Workspace
		);
	} catch {
		// Workspace settings update is best-effort if no workspace settings file is writable.
	}

	output.appendLine(`[clangd] Configured ${result.clangdFile} & ${result.outFile} (${result.entries} entries)`);
	return result;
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
			const parsed = parseLoomcDiagnosticsText(combined).map((d) => {
				const severity =
					d.severity === 'error'
						? vscode.DiagnosticSeverity.Error
						: d.severity === 'warning'
							? vscode.DiagnosticSeverity.Warning
							: vscode.DiagnosticSeverity.Information;
				const range = new vscode.Range(d.lineZeroBased, d.colZeroBased, d.lineZeroBased, d.colZeroBased + 1);
				const diag = new vscode.Diagnostic(range, d.message, severity);
				diag.source = 'loomc';
				if (d.code) {
					diag.code = d.code;
				}
				return diag;
			});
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

async function refreshSvctlStatus(
	statusBar: vscode.StatusBarItem,
	output: vscode.OutputChannel,
	revealOutput: boolean
): Promise<void> {
	const svctl = vscode.workspace
		.getConfiguration('dinoforge')
		.get<string>('svctl.path', '/bin/svctl');

	return new Promise((resolve) => {
		cp.execFile(svctl, ['list'], (err, stdout, stderr) => {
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
			const unitRows = lines.filter((l) => /^\d+\s+\S+/.test(l));
			const running = lines.filter((l) => /\brunning\b/i.test(l)).length;
			const failed = lines.filter((l) => /\b(failed|degraded|crashed)\b/i.test(l)).length;
			const upCount = running > 0 ? running : unitRows.length;
			statusBar.text =
				failed > 0
					? `$(error) svctl: ${upCount} up / ${failed} degraded`
					: upCount > 0
						? `$(server-process) svctl: ${upCount} services`
						: '$(server-process) DinoForge: svctl';
			if (revealOutput) {
				output.appendLine('=== /bin/svctl list ===');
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

function applyPackageTomlValidation(
	doc: vscode.TextDocument,
	collection: vscode.DiagnosticCollection
): void {
	const parsed = validatePackageTomlText(doc.getText(), doc.fileName);
	collection.set(
		doc.uri,
		parsed.map((d) => toVscodeDiagnostic(d, 'dinopkg'))
	);
}

function toVscodeDiagnostic(d: ParsedDinopkgDiagnostic, source: string): vscode.Diagnostic {
	const severity =
		d.severity === 'error'
			? vscode.DiagnosticSeverity.Error
			: d.severity === 'warning'
				? vscode.DiagnosticSeverity.Warning
				: vscode.DiagnosticSeverity.Information;
	const range = new vscode.Range(d.lineZeroBased, d.colZeroBased, d.lineZeroBased, d.colZeroBased + 1);
	const diag = new vscode.Diagnostic(range, d.message, severity);
	diag.source = source;
	if (d.code) {
		diag.code = d.code;
	}
	return diag;
}

function publishDinopkgDiagnostics(
	workspaceRoot: string,
	outputText: string,
	collection: vscode.DiagnosticCollection
): number {
	collection.clear();
	const parsed = parseDinopkgCheckDiagnostics(outputText, workspaceRoot);
	const byFile = new Map<string, vscode.Diagnostic[]>();
	for (const d of parsed) {
		const list = byFile.get(d.file) ?? [];
		list.push(toVscodeDiagnostic(d, 'dinopkg'));
		byFile.set(d.file, list);
	}
	for (const [filePath, diags] of byFile.entries()) {
		collection.set(vscode.Uri.file(filePath), diags);
	}
	return parsed.length;
}

async function runDinopkgNewApp(output: vscode.OutputChannel): Promise<void> {
	const picked = await vscode.window.showQuickPick<vscode.QuickPickItem & { template: DinopkgTemplate }>(
		[
			{ label: 'C++23 + CMake + Loom', description: 'cpp-cmake (DinoForgePackage.cmake)', template: 'cpp-cmake' },
			{ label: 'Rust std + Loom', description: 'rust (aarch64 / x86_64)', template: 'rust' },
			{ label: 'Go (GOOS=dinoforge) + Loom', description: 'go', template: 'go' },
			{ label: 'Python 3.13 + dinoforge.loom', description: 'python', template: 'python' },
		],
		{ placeHolder: 'Select DinoForgeOS app template' }
	);
	if (!picked) {
		return;
	}
	const appName = await vscode.window.showInputBox({
		prompt: 'New DinoForgeOS application name',
		placeHolder: 'my-dino-app',
		validateInput: (val) =>
			/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(val) && !val.includes('..')
				? undefined
				: 'Use 1..128 alphanumeric, "-", "_", or "." characters without ".."',
	});
	if (!appName) {
		return;
	}
	const dpCfg = getDinopkgConfig();
	const publisher = await vscode.window.showInputBox({
		prompt: 'Publisher ID',
		value: dpCfg.publisherId,
	});
	const parentDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '/workspace';
	const args = buildInitArgs(picked.template, appName, parentDir, publisher ?? dpCfg.publisherId);
	output.appendLine(`[dinopkg] ${dpCfg.dinopkgPath} ${args.join(' ')}`);
	output.show(true);

	const res = await execDinopkgBuffered(dpCfg.dinopkgPath, args, parentDir);
	if (res.combined.length > 0) {
		output.appendLine(res.combined);
	}
	if (res.exitCode !== 0) {
		void vscode.window.showErrorMessage(`dinopkg init failed (exit ${res.exitCode})`);
		return;
	}
	const createdManifest = path.join(parentDir, appName, 'Package.toml');
	if (fs.existsSync(createdManifest) && typeof vscode.workspace.openTextDocument === 'function' && typeof vscode.window.showTextDocument === 'function') {
		try {
			const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(createdManifest));
			await vscode.window.showTextDocument(doc, { preview: false });
		} catch {
			// Ignore in headless test hosts.
		}
	}
	void vscode.window.showInformationMessage(`Created DinoPkg ${picked.template} app '${appName}'`);
}

async function runDinopkgPreflightCheck(
	workspaceRoot: string,
	collection: vscode.DiagnosticCollection,
	output: vscode.OutputChannel,
	revealOutput: boolean
): Promise<boolean> {
	const dpCfg = getDinopkgConfig();
	const manifestPath = path.join(workspaceRoot, 'Package.toml');
	if (fs.existsSync(manifestPath)) {
		const localDiags = validatePackageTomlText(fs.readFileSync(manifestPath, 'utf8'), manifestPath);
		if (localDiags.some((d) => d.severity === 'error')) {
			collection.clear();
			collection.set(
				vscode.Uri.file(manifestPath),
				localDiags.map((d) => toVscodeDiagnostic(d, 'dinopkg'))
			);
			output.appendLine(`[dinopkg check] Package.toml validation found ${localDiags.length} issue(s)`);
			if (revealOutput) output.show(true);
			return false;
		}
	}

	const certCandidate = resolveDefaultCertPath(workspaceRoot, dpCfg.certPath);
	const args = buildCheckArgs(workspaceRoot, {
		certPath: fs.existsSync(certCandidate) ? certCandidate : undefined,
		hubUrl: dpCfg.hubUrl,
		json: false,
	});
	output.appendLine(`[dinopkg] ${dpCfg.dinopkgPath} ${args.join(' ')}`);
	if (revealOutput) output.show(true);

	const res = await execDinopkgStreaming(dpCfg.dinopkgPath, args, workspaceRoot, output);
	const diagCount = publishDinopkgDiagnostics(workspaceRoot, res.combined, collection);
	if (res.exitCode === 0 && diagCount === 0) {
		vscode.window.setStatusBarMessage('$(check) dinopkg check passed', 4000);
		void vscode.window.showInformationMessage('DinoPkg pre-flight audit passed.');
		return true;
	}
	void vscode.window.showErrorMessage(`DinoPkg pre-flight audit failed (${diagCount} diagnostic(s)).`);
	return false;
}

async function runDinopkgPack(
	workspaceRoot: string,
	collection: vscode.DiagnosticCollection,
	output: vscode.OutputChannel
): Promise<string | undefined> {
	const ok = await runDinopkgPreflightCheck(workspaceRoot, collection, output, true);
	if (!ok) {
		return undefined;
	}
	const dpCfg = getDinopkgConfig();
	const certPath = resolveDefaultCertPath(workspaceRoot, dpCfg.certPath);
	const keyPath = resolveDefaultKeyPath(workspaceRoot, dpCfg.keyPath, certPath);
	const args = buildPackArgs(workspaceRoot, {
		keyPath: fs.existsSync(keyPath) ? keyPath : undefined,
		json: true,
	});
	output.appendLine(`[dinopkg] ${dpCfg.dinopkgPath} ${args.join(' ')}`);
	output.show(true);

	const res = await execDinopkgBuffered(dpCfg.dinopkgPath, args, workspaceRoot);
	if (res.combined.length > 0) {
		output.appendLine(res.combined);
	}
	if (res.exitCode !== 0) {
		publishDinopkgDiagnostics(workspaceRoot, res.combined, collection);
		void vscode.window.showErrorMessage(`dinopkg pack failed (exit ${res.exitCode})`);
		return undefined;
	}
	try {
		const parsed = JSON.parse(res.stdout) as { out_path?: string; archive_blake3?: string };
		if (parsed.out_path) {
			void vscode.window.showInformationMessage(
				`Built .dpk: ${path.basename(parsed.out_path)} (blake3=${String(parsed.archive_blake3 ?? '').slice(0, 16)})`
			);
			return parsed.out_path;
		}
	} catch {
		// Plain output fallback.
	}
	void vscode.window.showInformationMessage('Built .dpk package.');
	return workspaceRoot;
}

async function runDinopkgSubmit(
	workspaceRoot: string,
	collection: vscode.DiagnosticCollection,
	output: vscode.OutputChannel
): Promise<void> {
	const dpCfg = getDinopkgConfig();
	let certPath = resolveDefaultCertPath(workspaceRoot, dpCfg.certPath);
	if (!fs.existsSync(certPath)) {
		const entered = await vscode.window.showInputBox({
			prompt: 'Path to publisher X.509 cert (.pem/.crt) or publisher.cert',
			value: certPath,
		});
		if (!entered) {
			return;
		}
		certPath = entered;
	}

	const keyPath = resolveDefaultKeyPath(workspaceRoot, dpCfg.keyPath, certPath);
	const activeFile = vscode.window.activeTextEditor?.document.fileName;
	let artifact = workspaceRoot;
	if (activeFile && activeFile.endsWith('.dpk')) {
		artifact = activeFile;
	} else {
		const dpkFiles = fs
			.readdirSync(workspaceRoot)
			.filter((f) => f.endsWith('.dpk'))
			.sort();
		if (dpkFiles.length > 0) {
			artifact = path.join(workspaceRoot, dpkFiles[0]);
		}
	}

	const args = buildSubmitArgs(artifact, {
		certPath,
		keyPath: fs.existsSync(keyPath) ? keyPath : undefined,
		hubUrl: dpCfg.hubUrl,
		watch: true,
	});
	output.appendLine(`[dinopkg] ${dpCfg.dinopkgPath} ${args.join(' ')}`);
	output.show(true);

	const res = await execDinopkgStreaming(dpCfg.dinopkgPath, args, workspaceRoot, output);
	const diagCount = publishDinopkgDiagnostics(workspaceRoot, res.combined, collection);
	if (res.exitCode === 0) {
		vscode.window.setStatusBarMessage('$(check) dinopkg submit accepted', 5000);
		void vscode.window.showInformationMessage('DinoPkg submission accepted by hub.');
	} else {
		void vscode.window.showErrorMessage(`DinoPkg submission rejected/failed (${diagCount} diagnostic(s)).`);
	}
}

async function runDinopkgStatus(output: vscode.OutputChannel): Promise<void> {
	const subId = await vscode.window.showInputBox({
		prompt: 'DinoPkg submission ID',
		placeHolder: 'sub-...',
	});
	if (!subId) {
		return;
	}
	const dpCfg = getDinopkgConfig();
	const args = ['status', subId.trim(), '--hub', dpCfg.hubUrl];
	output.appendLine(`[dinopkg] ${dpCfg.dinopkgPath} ${args.join(' ')}`);
	output.show(true);
	await execDinopkgStreaming(dpCfg.dinopkgPath, args, undefined, output);
}

async function execDinopkgBuffered(
	bin: string,
	args: string[],
	cwd?: string
): Promise<{ exitCode: number; stdout: string; stderr: string; combined: string }> {
	return new Promise((resolve) => {
		cp.execFile(bin, args, { cwd }, (err, stdout, stderr) => {
			const combined = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
			resolve({
				exitCode: err ? 1 : 0,
				stdout: stdout ?? '',
				stderr: stderr ?? '',
				combined,
			});
		});
	});
}

async function execDinopkgStreaming(
	bin: string,
	args: string[],
	cwd: string | undefined,
	output: vscode.OutputChannel
): Promise<{ exitCode: number; combined: string }> {
	if (typeof cp.spawn !== 'function') {
		const buf = await execDinopkgBuffered(bin, args, cwd);
		if (buf.combined.length > 0) {
			output.appendLine(buf.combined);
		}
		return { exitCode: buf.exitCode, combined: buf.combined };
	}

	return new Promise((resolve) => {
		let combined = '';
		const child = cp.spawn(bin, args, { cwd });
		const handleChunk = (chunk: { toString(encoding?: string): string }): void => {
			const text = chunk.toString('utf8');
			combined += text;
			output.append(text);
		};
		child.stdout?.on('data', handleChunk);
		child.stderr?.on('data', handleChunk);
		child.on('error', (err) => {
			const msg = `[dinopkg] failed to execute ${bin}: ${err.message}`;
			combined += `\n${msg}`;
			output.appendLine(msg);
			resolve({ exitCode: 1, combined });
		});
		child.on('close', (code) => {
			resolve({ exitCode: code ?? 1, combined });
		});
	});
}
