import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const assert = require('node:assert');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const EXT_ROOT = path.resolve(__dirname, '..');

function loadExtensionWithMockVscode(workspaceRoot, overrides = {}) {
	const registeredCommands = new Map();
	const registeredTaskProviders = new Map();
	const registeredTerminalProfiles = new Map();
	const registeredCompletionProviders = [];
	const diagnosticCollections = new Map();
	const outputChannels = new Map();
	const configUpdates = [];
	const createdTerminals = [];
	const infoMessages = [];
	const errorMessages = [];
	const saveListeners = [];

	class Position {
		constructor(line, character) {
			this.line = line;
			this.character = character;
		}
	}
	class Range {
		constructor(sl, sc, el, ec) {
			this.startLine = sl;
			this.startCharacter = sc;
			this.endLine = el;
			this.endCharacter = ec;
		}
	}
	class Diagnostic {
		constructor(range, message, severity) {
			this.range = range;
			this.message = message;
			this.severity = severity;
		}
	}
	class SnippetString {
		constructor(value) {
			this.value = value ?? '';
		}
	}
	class CompletionItem {
		constructor(label, kind) {
			this.label = label;
			this.kind = kind;
		}
	}
	class ShellExecution {
		constructor(command, args, options) {
			this.command = command;
			this.args = args;
			this.options = options;
		}
	}
	class Task {
		constructor(definition, scope, name, source, execution, problemMatchers) {
			this.definition = definition;
			this.scope = scope;
			this.name = name;
			this.source = source;
			this.execution = execution;
			this.problemMatchers = Array.isArray(problemMatchers) ? problemMatchers : (problemMatchers ? [problemMatchers] : []);
		}
	}
	class TerminalProfile {
		constructor(options) {
			this.options = options;
		}
	}

	const quickPickQueue = [...(overrides.quickPickQueue ?? [])];
	const inputBoxQueue = [...(overrides.inputBoxQueue ?? [])];
	const configValues = overrides.configValues ?? {};

	const mockVscode = {
		Uri: {
			file: (p) => ({ scheme: 'file', path: p, fsPath: p, toString: () => `file://${p}` }),
			parse: (v) => ({ scheme: 'file', path: v, fsPath: v, toString: () => v }),
		},
		Position,
		Range,
		Diagnostic,
		SnippetString,
		CompletionItem,
		CompletionItemKind: {
			Text: 0,
			Method: 1,
			Function: 2,
			Field: 4,
			Property: 9,
			Value: 11,
			Enum: 12,
			Keyword: 13,
			Snippet: 14,
			Struct: 21,
		},
		DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
		StatusBarAlignment: { Left: 1, Right: 2 },
		ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
		ShellExecution,
		Task,
		TerminalProfile,
		languages: {
			createDiagnosticCollection: (name = 'default') => {
				const entries = new Map();
				const col = {
					entries,
					set(uri, diags) { entries.set(uri.fsPath, diags ?? []); },
					clear() { entries.clear(); },
					delete(uri) { entries.delete(uri.fsPath); },
					dispose() {},
				};
				diagnosticCollections.set(name, col);
				return col;
			},
			registerCompletionItemProvider: (selector, provider, ...triggers) => {
				registeredCompletionProviders.push({ selector, provider, triggers });
				return { dispose() {} };
			},
		},
		commands: {
			registerCommand: (id, cb) => {
				registeredCommands.set(id, cb);
				return { dispose() {} };
			},
		},
		window: {
			activeTextEditor: overrides.activeTextEditor,
			createOutputChannel: (name) => {
				const ch = {
					lines: [],
					append(v) { this.lines.push(v); },
					appendLine(v) { this.lines.push(`${v}\n`); },
					clear() { this.lines = []; },
					show() {},
					dispose() {},
				};
				outputChannels.set(name, ch);
				return ch;
			},
			createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, hide() {}, dispose() {} }),
			createTerminal: (opts) => {
				const t = { name: opts.name, options: opts, shown: false, show() { this.shown = true; }, sendText() {}, dispose() {} };
				createdTerminals.push(t);
				return t;
			},
			registerTerminalProfileProvider: (id, provider) => {
				registeredTerminalProfiles.set(id, provider);
				return { dispose() {} };
			},
			showWarningMessage: async () => undefined,
			showErrorMessage: async (msg) => { errorMessages.push(msg); return undefined; },
			showInformationMessage: async (msg) => { infoMessages.push(msg); return undefined; },
			showQuickPick: async () => quickPickQueue.shift(),
			showInputBox: async () => inputBoxQueue.shift(),
			setStatusBarMessage: () => ({ dispose() {} }),
		},
		workspace: {
			workspaceFolders: [{ uri: { scheme: 'file', path: workspaceRoot, fsPath: workspaceRoot }, name: 'test-ws', index: 0 }],
			getConfiguration: (section) => ({
				get: (key, defVal) => {
					const full = section ? `${section}.${key}` : key;
					return Object.prototype.hasOwnProperty.call(configValues, full) ? configValues[full] : defVal;
				},
				update: async (key, value, target) => {
					configUpdates.push({ section, key, value, target });
				},
			}),
			onDidSaveTextDocument: (cb) => {
				saveListeners.push(cb);
				return { dispose() {} };
			},
		},
		tasks: {
			registerTaskProvider: (type, provider) => {
				registeredTaskProviders.set(type, provider);
				return { dispose() {} };
			},
			executeTask: async (task) => ({ task, terminate() {} }),
		},
	};

	const origLoad = Module._load;
	Module._load = function (request, parent, isMain) {
		if (request === 'vscode') {
			return mockVscode;
		}
		return origLoad.apply(this, arguments);
	};

	try {
		const extPath = path.join(EXT_ROOT, 'out', 'extension.js');
		delete require.cache[require.resolve(extPath)];
		const ext = require(extPath);
		const context = { subscriptions: [], extensionPath: EXT_ROOT };
		ext.activate(context);
		return {
			ext,
			context,
			registeredCommands,
			registeredTaskProviders,
			registeredTerminalProfiles,
			registeredCompletionProviders,
			diagnosticCollections,
			outputChannels,
			configUpdates,
			createdTerminals,
			infoMessages,
			errorMessages,
			saveListeners,
		};
	} finally {
		Module._load = origLoad;
	}
}

async function runTests() {
	// 1. Validate package.json, TextMate grammar, and language-configuration.json
	const pkg = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'package.json'), 'utf8'));
	const langCfg = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'language-configuration.json'), 'utf8'));
	const loomGrammar = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'syntaxes', 'loom.tmLanguage.json'), 'utf8'));

	assert.strictEqual(pkg.name, 'dinoforge-dev');
	assert.strictEqual(pkg.main, './out/extension.js');
	assert.ok(pkg.contributes.languages.some((l) => l.id === 'loom' && l.extensions.includes('.loom')));
	assert.ok(pkg.contributes.grammars.some((g) => g.language === 'loom' && g.scopeName === 'source.loom'));
	assert.strictEqual(pkg.contributes.configurationDefaults['clangd.path'], '/bin/clangd');
	assert.ok(pkg.contributes.configurationDefaults['clangd.fallbackFlags'].includes('/sdk/sysroot/include'));
	assert.strictEqual(loomGrammar.scopeName, 'source.loom');
	assert.ok(Array.isArray(langCfg.brackets) && langCfg.brackets.length >= 3);

	// Check problem matchers against realistic tool outputs
	const matchers = new Map(pkg.contributes.problemMatchers.map((m) => [m.name, m]));
	const loomRe = new RegExp(matchers.get('loomc').pattern.regexp);
	const loomMatch = loomRe.exec('shaders/blur.loom:14:9: error[L0042]: unknown @loom.barrier intrinsic');
	assert.ok(loomMatch, 'loomc problemMatcher should match');
	assert.strictEqual(loomMatch[1], 'shaders/blur.loom');
	assert.strictEqual(loomMatch[2], '14');
	assert.strictEqual(loomMatch[5], 'L0042');

	const clangRe = new RegExp(matchers.get('dinoforge-clang').pattern.regexp);
	const clangMatch = clangRe.exec('src/main.cpp:27:5: error: use of undeclared identifier');
	assert.ok(clangMatch, 'dinoforge-clang problemMatcher should match');
	assert.strictEqual(clangMatch[1], 'src/main.cpp');
	assert.strictEqual(clangMatch[4], 'error');

	const cmakeRe = new RegExp(matchers.get('dinoforge-cmake').pattern[0].regexp);
	const cmakeMatch = cmakeRe.exec('CMake Error at CMakeLists.txt:12 (find_package):');
	assert.ok(cmakeMatch, 'dinoforge-cmake problemMatcher should match');
	assert.strictEqual(cmakeMatch[2], 'CMakeLists.txt');
	assert.strictEqual(cmakeMatch[3], '12');

	// 2. Test compiled toolchain helpers
	const toolchain = require(path.join(EXT_ROOT, 'out', 'toolchain.js'));
	const parsedDiags = toolchain.parseLoomcDiagnosticsText(
		'kernel.loom:3:12: warning[W10]: unused buffer\nkernel.loom:9:1: error: syntax error\n'
	);
	assert.strictEqual(parsedDiags.length, 2);
	assert.strictEqual(parsedDiags[0].lineZeroBased, 2);
	assert.strictEqual(parsedDiags[0].colZeroBased, 11);
	assert.strictEqual(parsedDiags[0].severity, 'warning');
	assert.strictEqual(parsedDiags[0].code, 'W10');
	assert.strictEqual(parsedDiags[1].severity, 'error');

	// 3. Test extension activation & commands/tasks/clangd/terminal in temp workspace
	const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'dinoforge-dev-test-'));
	try {
		fs.mkdirSync(path.join(tmpWs, 'src'), { recursive: true });
		fs.writeFileSync(path.join(tmpWs, 'src', 'app.cpp'), 'int main() { return 0; }\n', 'utf8');
		fs.writeFileSync(path.join(tmpWs, 'src', 'util.c'), 'int util(void) { return 1; }\n', 'utf8');
		fs.writeFileSync(path.join(tmpWs, 'CMakeLists.txt'), 'cmake_minimum_required(VERSION 3.25)\nproject(app)\n', 'utf8');

		const host = loadExtensionWithMockVscode(tmpWs);

		for (const cmd of [
			'dinoforge.compileLoom',
			'dinoforge.buildApp',
			'dinoforge.configureClangd',
			'dinoforge.configureCMake',
			'dinoforge.openToolchainTerminal',
			'dinoforge.inspectServices',
		]) {
			assert.ok(host.registeredCommands.has(cmd), `Missing registered command: ${cmd}`);
		}

		for (const tp of ['loomc', 'dinoforge-cmake', 'dinoforge-ninja']) {
			assert.ok(host.registeredTaskProviders.has(tp), `Missing task provider: ${tp}`);
		}

		const loomTasks = host.registeredTaskProviders.get('loomc').provideTasks();
		assert.strictEqual(loomTasks.length, 4);
		assert.strictEqual(loomTasks[0].execution.command, '/bin/loomc');

		const cmakeTasks = host.registeredTaskProviders.get('dinoforge-cmake').provideTasks();
		assert.strictEqual(cmakeTasks.length, 2);
		assert.strictEqual(cmakeTasks[0].execution.command, '/bin/cmake');
		assert.ok(cmakeTasks[0].execution.args.includes('Ninja'));
		assert.ok(cmakeTasks[0].execution.args.includes('-DCMAKE_SYSROOT=/sdk/sysroot'));

		const ninjaTasks = host.registeredTaskProviders.get('dinoforge-ninja').provideTasks();
		assert.strictEqual(ninjaTasks.length, 1);
		assert.strictEqual(ninjaTasks[0].execution.command, '/bin/ninja');

		// Test integrated terminal profile provider & command
		const profileProvider = host.registeredTerminalProfiles.get('dinoforge.toolchainTerminal');
		assert.ok(profileProvider, 'Missing terminal profile provider');
		const profile = profileProvider.provideTerminalProfile({});
		assert.strictEqual(profile.options.shellPath, '/bin/sh');
		assert.strictEqual(profile.options.env.DINOFORGE_OS, '1');

		host.registeredCommands.get('dinoforge.openToolchainTerminal')();
		assert.strictEqual(host.createdTerminals.length, 1);
		assert.strictEqual(host.createdTerminals[0].shown, true);

		// Test clangd auto-configuration command
		await host.registeredCommands.get('dinoforge.configureClangd')();
		const compileDbPath = path.join(tmpWs, 'build', 'compile_commands.json');
		const clangdYamlPath = path.join(tmpWs, '.clangd');
		assert.ok(fs.existsSync(compileDbPath), 'compile_commands.json should be created');
		assert.ok(fs.existsSync(clangdYamlPath), '.clangd should be created');
		const entries = JSON.parse(fs.readFileSync(compileDbPath, 'utf8'));
		assert.strictEqual(entries.length, 2);
		assert.ok(entries.some((e) => e.command.includes('/bin/clang++') && e.command.includes('-std=c++23') && e.command.includes('/sdk/sysroot/include')));
		assert.ok(entries.some((e) => e.command.includes('/bin/clang') && e.command.includes('-std=c23')));
		assert.ok(host.configUpdates.some((u) => u.section === 'clangd' && u.key === 'path' && u.value === '/bin/clangd'));

		console.log('DINOFORGE_DEV_EXTENSION_TESTS_OK', {
			commands: host.registeredCommands.size,
			taskProviders: host.registeredTaskProviders.size,
			compileCommandsEntries: entries.length,
		});
	} finally {
		fs.rmSync(tmpWs, { recursive: true, force: true });
	}

	// 4. Test DinoPkg schema, autocomplete, Problems-panel diagnostics, New App, Pack, & Submit streaming
	const pkgSchema = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'schemas', 'package.schema.json'), 'utf8'));
	assert.strictEqual(pkgSchema.title, 'DinoForgeOS Package.toml Manifest');
	assert.ok(pkgSchema.required.includes('publisher_id'));
	assert.ok(pkg.contributes.jsonValidation.some((v) => v.fileMatch === 'Package.toml' && v.url === './schemas/package.schema.json'));

	const dinopkgMatcher = matchers.get('dinopkg');
	assert.ok(dinopkgMatcher, 'dinopkg problemMatcher should exist');
	const dpMatch = new RegExp(dinopkgMatcher.pattern.regexp).exec('[Gate 2] error bin/app:12 [WX_VIOLATION] PT_LOAD PF_W|PF_X forbidden');
	assert.ok(dpMatch, 'dinopkg problemMatcher should match live gate diagnostic');
	assert.strictEqual(dpMatch[2], 'bin/app');
	assert.strictEqual(dpMatch[3], '12');
	assert.strictEqual(dpMatch[4], 'WX_VIOLATION');

	const dinopkgMod = require(path.join(EXT_ROOT, 'out', 'dinopkg.js'));
	const badTomlDiags = dinopkgMod.validatePackageTomlText(
		'name = "demo"\nversion = "0.1.0"\narch = "mips64"\nabi_version = 1\nlicense = "MIT"\ndescription = "d"\npublisher_id = "org.dinoforge"\npostinst = "echo pwn"\n'
	);
	assert.ok(badTomlDiags.some((d) => d.code === 'FORBIDDEN_INSTALL_SCRIPT'));
	assert.ok(badTomlDiags.some((d) => d.code === 'INVALID_ARCH'));

	const stageCompletions = dinopkgMod.providePackageTomlCompletions(
		'name = "demo"\n[[loom_shaders]]\nstage = ',
		'stage = ',
		2
	);
	assert.ok(stageCompletions.some((c) => c.label === '"compute"'));
	assert.ok(stageCompletions.some((c) => c.label === '"npu"'));

	const tmpDpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'dinoforge-dev-dinopkg-'));
	try {
		const mockBin = path.join(tmpDpWs, 'mock-dinopkg');
		const certFile = path.join(tmpDpWs, 'user.crt');
		const keyFile = path.join(tmpDpWs, 'user.key');
		fs.writeFileSync(certFile, '-----BEGIN CERTIFICATE-----\nMOCK\n-----END CERTIFICATE-----\n', 'utf8');
		fs.writeFileSync(keyFile, '-----BEGIN EC PRIVATE KEY-----\nMOCK\n-----END EC PRIVATE KEY-----\n', 'utf8');
		fs.writeFileSync(
			path.join(tmpDpWs, 'Package.toml'),
			'name = "demo"\nversion = "0.1.0"\narch = "aarch64"\nabi_version = 1\nlicense = "MIT"\ndescription = "Demo"\npublisher_id = "org.dinoforge.dev"\n\n[permissions.fs]\nread_paths = ["/workspace"]\n',
			'utf8'
		);
		fs.writeFileSync(path.join(tmpDpWs, 'demo-0.1.0-aarch64.dpk'), 'DPK1', 'utf8');

		// Mock dinopkg executable supporting init, check (fail on BAD_CAP, pass otherwise), pack, submit --watch
		fs.writeFileSync(
			mockBin,
			`#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const sub = args[0];
if (sub === 'init') {
  const dirIdx = args.indexOf('--dir');
  const outRoot = path.join(args[dirIdx + 1], args[2]);
  fs.mkdirSync(outRoot, { recursive: true });
  fs.writeFileSync(path.join(outRoot, 'Package.toml'), 'name = "' + args[2] + '"\\n');
  console.log(JSON.stringify({ template: args[1], name: args[2], project_dir: outRoot }));
  process.exit(0);
}
if (sub === 'check') {
  if (fs.existsSync(path.join(process.cwd(), 'TRIGGER_CAP_FAIL'))) {
    console.error("error: check failed: capability mismatch in 'bin/app': binary uses undeclared capabilities [CAP_NET] missing from Package.toml [permissions]");
    process.exit(1);
  }
  console.log('PASS check: demo 0.1.0 (aarch64)');
  process.exit(0);
}
if (sub === 'pack') {
  console.log(JSON.stringify({ out_path: path.join(process.cwd(), 'demo-0.1.0-aarch64.dpk'), archive_blake3: '0123456789abcdef0123456789abcdef' }));
  process.exit(0);
}
if (sub === 'submit') {
  console.log('[Gate 1] PASSED (signature): ok');
  console.log('[Gate 6] PASSED (transparency_log): ok');
  process.exit(0);
}
process.exit(0);
`,
			{ mode: 0o755 }
		);

		const dpHost = loadExtensionWithMockVscode(tmpDpWs, {
			quickPickQueue: [{ label: 'Rust std + Loom', template: 'rust' }],
			inputBoxQueue: ['my-new-app', 'org.dinoforge.dev'],
			configValues: {
				'dinoforge.dinopkg.path': mockBin,
				'dinoforge.dinopkg.certPath': certFile,
				'dinoforge.dinopkg.keyPath': keyFile,
				'dinoforge.dinopkg.hubUrl': 'http://127.0.0.1:9999',
			},
		});

		for (const cmd of [
			'dinoforge.dinopkg.newApp',
			'dinoforge.dinopkg.check',
			'dinoforge.dinopkg.pack',
			'dinoforge.dinopkg.submit',
			'dinoforge.dinopkg.status',
		]) {
			assert.ok(dpHost.registeredCommands.has(cmd), `Missing DinoPkg command: ${cmd}`);
		}
		assert.ok(dpHost.registeredTaskProviders.has('dinopkg'), 'Missing dinopkg task provider');
		assert.strictEqual(dpHost.registeredTaskProviders.get('dinopkg').provideTasks().length, 3);
		assert.strictEqual(dpHost.registeredCompletionProviders.length, 1);

		const completionItems = dpHost.registeredCompletionProviders[0].provider.provideCompletionItems(
			{ getText: () => 'name = "demo"\narch = ', lineAt: () => ({ text: 'arch = ' }) },
			{ line: 1, character: 7 }
		);
		assert.ok(completionItems.some((i) => i.label === '"aarch64"'));

		// Test New App
		await dpHost.registeredCommands.get('dinoforge.dinopkg.newApp')();
		assert.ok(fs.existsSync(path.join(tmpDpWs, 'my-new-app', 'Package.toml')));

		// Test Pre-Flight Audit failure populates Problems-panel DiagnosticCollection
		fs.writeFileSync(path.join(tmpDpWs, 'TRIGGER_CAP_FAIL'), '1', 'utf8');
		await dpHost.registeredCommands.get('dinoforge.dinopkg.check')();
		const dpCol = dpHost.diagnosticCollections.get('dinopkg');
		const manifestDiags = dpCol.entries.get(path.join(tmpDpWs, 'Package.toml')) ?? [];
		assert.strictEqual(manifestDiags.length, 1);
		assert.strictEqual(manifestDiags[0].code, 'ELF_CAPABILITY_MISMATCH');

		// Test Pre-Flight Audit pass + Build .dpk + Sign & Submit live streaming
		fs.unlinkSync(path.join(tmpDpWs, 'TRIGGER_CAP_FAIL'));
		await dpHost.registeredCommands.get('dinoforge.dinopkg.pack')();
		assert.ok(dpHost.infoMessages.some((m) => m.includes('Built .dpk: demo-0.1.0-aarch64.dpk')));

		await dpHost.registeredCommands.get('dinoforge.dinopkg.submit')();
		const dpOut = dpHost.outputChannels.get('DinoPkg').lines.join('');
		assert.ok(dpOut.includes('[Gate 1] PASSED (signature)'));
		assert.ok(dpOut.includes('[Gate 6] PASSED (transparency_log)'));
		assert.ok(dpHost.infoMessages.some((m) => m.includes('DinoPkg submission accepted by hub')));

		console.log('DINOFORGE_DEV_DINOPKG_TESTS_OK', {
			commands: dpHost.registeredCommands.size,
			taskProviders: dpHost.registeredTaskProviders.size,
		});
	} finally {
		fs.rmSync(tmpDpWs, { recursive: true, force: true });
	}
}

runTests().catch((err) => {
	console.error(err);
	process.exit(1);
});
