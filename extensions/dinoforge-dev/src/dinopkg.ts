import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export type DinopkgTemplate = 'cpp-cmake' | 'rust' | 'go' | 'python';

export interface DinopkgConfig {
	dinopkgPath: string;
	hubUrl: string;
	publisherId: string;
	certPath: string;
	keyPath: string;
}

export interface ParsedDinopkgDiagnostic {
	file: string;
	lineZeroBased: number;
	colZeroBased: number;
	severity: 'error' | 'warning' | 'info';
	code?: string;
	message: string;
}

export interface PackageTomlCompletionSpec {
	label: string;
	kind: 'property' | 'struct' | 'enum' | 'snippet';
	detail: string;
	insertText: string;
	isSnippet: boolean;
}

const FORBIDDEN_SCRIPT_KEYS = new Set([
	'postinst',
	'preinst',
	'postrm',
	'prerm',
	'post_install',
	'pre_install',
	'post_remove',
	'pre_remove',
	'post_upgrade',
	'pre_upgrade',
	'install_script',
	'uninstall_script',
	'upgrade_script',
	'build_script',
	'exec_script',
	'script',
	'scripts',
	'hook',
	'hooks',
	'shell',
	'run',
	'command',
	'cmd',
]);

const REQUIRED_MANIFEST_KEYS = [
	'name',
	'version',
	'arch',
	'abi_version',
	'license',
	'description',
	'publisher_id',
];

const VALID_ARCHES = new Set(['aarch64', 'x86_64', 'any']);
const VALID_SHADER_STAGES = new Set(['compute', 'vertex', 'fragment', 'compositor', 'npu']);

export function resolveDinopkgBinary(configuredPath?: string): string {
	if (configuredPath && configuredPath.trim().length > 0 && fs.existsSync(configuredPath.trim())) {
		return configuredPath.trim();
	}
	for (const candidate of ['/bin/dinopkg', '/sdk/bin/dinopkg']) {
		if (fs.existsSync(candidate)) {
			return candidate;
		}
	}
	return 'dinopkg';
}

export function resolveDefaultCertPath(workspaceRoot: string, configuredCert?: string): string {
	if (configuredCert && configuredCert.trim().length > 0) {
		return configuredCert.trim();
	}
	const cfgDir = path.join(os.homedir(), '.config', 'dinopkg');
	for (const candidate of [
		path.join(workspaceRoot, 'cert.pem'),
		path.join(cfgDir, 'cert.pem'),
		path.join(cfgDir, 'publisher.cert'),
	]) {
		if (fs.existsSync(candidate)) {
			return candidate;
		}
	}
	return path.join(cfgDir, 'cert.pem');
}

export function resolveDefaultKeyPath(workspaceRoot: string, configuredKey?: string, certPath?: string): string {
	if (configuredKey && configuredKey.trim().length > 0) {
		return configuredKey.trim();
	}
	const cfgDir = path.join(os.homedir(), '.config', 'dinopkg');
	const isX509 = certPath ? /\.(crt|pem|cer)$/i.test(certPath) : false;
	const candidates = isX509
		? [
				path.join(workspaceRoot, 'publisher-x509.key'),
				path.join(cfgDir, 'publisher-x509.key'),
			]
		: [
				path.join(cfgDir, 'publisher.key'),
				path.join(cfgDir, 'publisher-x509.key'),
			];
	for (const candidate of candidates) {
		if (fs.existsSync(candidate)) {
			return candidate;
		}
	}
	return isX509 ? path.join(cfgDir, 'publisher-x509.key') : path.join(cfgDir, 'publisher.key');
}

export function buildInitArgs(
	template: DinopkgTemplate,
	name: string,
	parentDir: string,
	publisherId: string
): string[] {
	const args = ['init', template, name, '--dir', parentDir];
	if (publisherId.trim().length > 0) {
		args.push('--publisher', publisherId.trim());
	}
	args.push('--json');
	return args;
}

export function buildCheckArgs(
	workspaceRoot: string,
	opts: { certPath?: string; hubUrl?: string; tier?: string; json?: boolean }
): string[] {
	const args = ['check', '--root', workspaceRoot];
	if (opts.certPath && opts.certPath.trim().length > 0 && fs.existsSync(opts.certPath.trim())) {
		args.push('--cert', opts.certPath.trim());
	}
	if (opts.hubUrl && opts.hubUrl.trim().length > 0) {
		args.push('--hub', opts.hubUrl.trim());
	}
	if (opts.tier && opts.tier.trim().length > 0) {
		args.push('--tier', opts.tier.trim());
	}
	if (opts.json !== false) {
		args.push('--json');
	}
	return args;
}

export function buildPackArgs(
	workspaceRoot: string,
	opts: { keyPath?: string; outPath?: string; json?: boolean }
): string[] {
	const args = ['pack', '--root', workspaceRoot];
	if (opts.keyPath && opts.keyPath.trim().length > 0 && fs.existsSync(opts.keyPath.trim())) {
		args.push('--key', opts.keyPath.trim());
	}
	if (opts.outPath && opts.outPath.trim().length > 0) {
		args.push('--out', opts.outPath.trim());
	}
	if (opts.json !== false) {
		args.push('--json');
	}
	return args;
}

export function buildSubmitArgs(
	artifactPath: string,
	opts: { certPath: string; keyPath?: string; hubUrl?: string; watch?: boolean }
): string[] {
	const args = ['submit', artifactPath, '--cert', opts.certPath];
	if (opts.keyPath && opts.keyPath.trim().length > 0 && fs.existsSync(opts.keyPath.trim())) {
		args.push('--key', opts.keyPath.trim());
	}
	if (opts.hubUrl && opts.hubUrl.trim().length > 0) {
		args.push('--hub', opts.hubUrl.trim());
	}
	if (opts.watch !== false) {
		args.push('--watch');
	}
	return args;
}

export function validatePackageTomlText(text: string, manifestFile = 'Package.toml'): ParsedDinopkgDiagnostic[] {
	const diags: ParsedDinopkgDiagnostic[] = [];
	const lines = text.split(/\r?\n/);
	const foundTopKeys = new Set<string>();
	let currentSection = '';

	for (let idx = 0; idx < lines.length; idx++) {
		const raw = lines[idx];
		const noComment = stripTomlComment(raw).trim();
		if (noComment.length === 0) {
			continue;
		}
		if (noComment.startsWith('[[')) {
			const end = noComment.indexOf(']]');
			if (end > 2) {
				currentSection = noComment.slice(2, end).trim();
			}
			continue;
		}
		if (noComment.startsWith('[')) {
			const end = noComment.indexOf(']');
			if (end > 1) {
				currentSection = noComment.slice(1, end).trim();
			}
			continue;
		}
		const eqIdx = noComment.indexOf('=');
		if (eqIdx <= 0) {
			continue;
		}
		const key = noComment.slice(0, eqIdx).trim();
		const val = noComment.slice(eqIdx + 1).trim();
		const lowerKey = key.toLowerCase();

		if (FORBIDDEN_SCRIPT_KEYS.has(lowerKey)) {
			diags.push({
				file: manifestFile,
				lineZeroBased: idx,
				colZeroBased: Math.max(0, raw.indexOf(key)),
				severity: 'error',
				code: 'FORBIDDEN_INSTALL_SCRIPT',
				message: `Imperative script/hook key '${key}' is forbidden in declarative Package.toml`,
			});
			continue;
		}

		if (currentSection === '') {
			foundTopKeys.add(key);
			if (key === 'arch') {
				const unquoted = unquoteTomlString(val);
				if (!VALID_ARCHES.has(unquoted)) {
					diags.push({
						file: manifestFile,
						lineZeroBased: idx,
						colZeroBased: Math.max(0, raw.indexOf(val)),
						severity: 'error',
						code: 'INVALID_ARCH',
						message: `Unsupported arch '${unquoted}' (expected aarch64, x86_64, or any)`,
					});
				}
			} else if (key === 'abi_version') {
				const parsed = Number.parseInt(val, 10);
				if (!Number.isFinite(parsed) || parsed < 1) {
					diags.push({
						file: manifestFile,
						lineZeroBased: idx,
						colZeroBased: Math.max(0, raw.indexOf(val)),
						severity: 'error',
						code: 'INVALID_ABI_VERSION',
						message: 'abi_version must be an integer >= 1',
					});
				}
			}
		} else if (currentSection === 'loom_shaders') {
			if (key === 'stage') {
				const stage = unquoteTomlString(val);
				if (!VALID_SHADER_STAGES.has(stage)) {
					diags.push({
						file: manifestFile,
						lineZeroBased: idx,
						colZeroBased: Math.max(0, raw.indexOf(val)),
						severity: 'error',
						code: 'INVALID_SHADER_STAGE',
						message: `Unsupported Loom shader stage '${stage}'`,
					});
				}
			} else if (key === 'source') {
				const src = unquoteTomlString(val);
				if (!src.endsWith('.loom') || src.includes('..') || src.startsWith('/')) {
					diags.push({
						file: manifestFile,
						lineZeroBased: idx,
						colZeroBased: Math.max(0, raw.indexOf(val)),
						severity: 'error',
						code: 'INVALID_SHADER_SOURCE',
						message: `Loom shader source '${src}' must be a relative .loom path inside the package`,
					});
				}
			}
		} else if ((currentSection === 'entrypoints' || currentSection === 'service_units') && key === 'exec') {
			const execRel = unquoteTomlString(val);
			if (execRel.length === 0 || execRel.startsWith('/') || execRel.includes('..')) {
				diags.push({
					file: manifestFile,
					lineZeroBased: idx,
					colZeroBased: Math.max(0, raw.indexOf(val)),
					severity: 'error',
					code: 'UNSAFE_EXEC_PATH',
					message: `Executable path '${execRel}' must be relative inside package root`,
				});
			}
		}
	}

	if (text.trim().length > 0) {
		const missing = REQUIRED_MANIFEST_KEYS.filter((k) => !foundTopKeys.has(k));
		if (missing.length > 0) {
			diags.push({
				file: manifestFile,
				lineZeroBased: 0,
				colZeroBased: 0,
				severity: 'warning',
				code: 'MISSING_REQUIRED_KEYS',
				message: `Missing required Package.toml keys: ${missing.join(', ')}`,
			});
		}
	}

	return diags;
}

export function parseDinopkgCheckDiagnostics(
	outputText: string,
	workspaceRoot: string
): ParsedDinopkgDiagnostic[] {
	const results: ParsedDinopkgDiagnostic[] = [];
	const manifestPath = path.join(workspaceRoot, 'Package.toml');
	const manifestText = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, 'utf8') : '';

	for (const rawLine of outputText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (line.length === 0) {
			continue;
		}

		// 1. Live streaming GateDiagnostic: `[Gate N] error|warning file:line [CODE] message`
		const gateDiagMatch =
			/^\[Gate\s+\d+\]\s+(error|warning|info)\s+([^:\s]+):(\d+)\s+\[([^\]]+)\]\s+(.*)$/i.exec(line);
		if (gateDiagMatch) {
			const sev = normalizeSeverity(gateDiagMatch[1]);
			const relFile = gateDiagMatch[2];
			const lineZeroBased = Math.max(0, Number.parseInt(gateDiagMatch[3], 10) - 1);
			results.push({
				file: resolveRelFile(workspaceRoot, relFile),
				lineZeroBased,
				colZeroBased: 0,
				severity: sev,
				code: gateDiagMatch[4],
				message: gateDiagMatch[5],
			});
			continue;
		}

		// 2. Gate rejection line: `[Gate N] REJECTED (name): reason`
		const gateRejMatch = /^\[Gate\s+(\d+)\]\s+REJECTED\s+\(([^)]+)\):\s+(.*)$/i.exec(line);
		if (gateRejMatch) {
			results.push({
				file: manifestPath,
				lineZeroBased: 0,
				colZeroBased: 0,
				severity: 'error',
				code: `GATE_${gateRejMatch[1]}_REJECTED`,
				message: `${gateRejMatch[2]}: ${gateRejMatch[3]}`,
			});
			continue;
		}

		// 3. Standard file:line:col severity: msg
		const fileLocMatch =
			/^([^:\s][^:]*):(\d+):(\d+):\s+(error|warning|info|note)(?:\[([A-Za-z0-9_-]+)\])?:\s+(.*)$/i.exec(line);
		if (fileLocMatch) {
			results.push({
				file: resolveRelFile(workspaceRoot, fileLocMatch[1]),
				lineZeroBased: Math.max(0, Number.parseInt(fileLocMatch[2], 10) - 1),
				colZeroBased: Math.max(0, Number.parseInt(fileLocMatch[3], 10) - 1),
				severity: normalizeSeverity(fileLocMatch[4]),
				code: fileLocMatch[5] || undefined,
				message: fileLocMatch[6],
			});
			continue;
		}

		// 4. `dinopkg check` capability mismatch: `error: check failed: capability mismatch in 'bin/app': ...`
		const capMatch = /capability mismatch in '([^']+)':\s*(.*)$/i.exec(line);
		if (capMatch) {
			const permLine = findLineMatching(manifestText, /^\s*\[permissions\./) ?? 0;
			results.push({
				file: manifestPath,
				lineZeroBased: permLine,
				colZeroBased: 0,
				severity: 'error',
				code: 'ELF_CAPABILITY_MISMATCH',
				message: `Capability mismatch in '${capMatch[1]}': ${capMatch[2]}`,
			});
			continue;
		}

		// 5. `dinopkg check` W^X violation
		const wxMatch = /W\^X violation in '([^']+)':\s*(.*)$/i.exec(line);
		if (wxMatch) {
			const execLine = findLineContaining(manifestText, wxMatch[1]) ?? 0;
			results.push({
				file: manifestPath,
				lineZeroBased: execLine,
				colZeroBased: 0,
				severity: 'error',
				code: 'WX_VIOLATION',
				message: `W^X violation in '${wxMatch[1]}': ${wxMatch[2]}`,
			});
			continue;
		}

		// 6. Forbidden install script in Package.toml
		const scriptMatch = /script\/hook key '([^']+)' is forbidden/i.exec(line);
		if (scriptMatch) {
			const keyLine = findLineMatching(manifestText, new RegExp(`^\\s*${escapeRegex(scriptMatch[1])}\\s*=`)) ?? 0;
			results.push({
				file: manifestPath,
				lineZeroBased: keyLine,
				colZeroBased: 0,
				severity: 'error',
				code: 'FORBIDDEN_INSTALL_SCRIPT',
				message: line.replace(/^error:\s*/i, ''),
			});
			continue;
		}

		// 7. Loom shader failure: `Loom shader validation failed: shaders/compute.loom ...: <msg>`
		const loomMatch = /Loom shader validation failed:\s*([^\s:\[]+\.loom)(?:\s+\[[^\]]+\])?:\s*(.*)$/i.exec(line);
		if (loomMatch) {
			results.push({
				file: resolveRelFile(workspaceRoot, loomMatch[1]),
				lineZeroBased: 0,
				colZeroBased: 0,
				severity: 'error',
				code: 'LOOM_SHADER_ERROR',
				message: loomMatch[2],
			});
			continue;
		}

		// 8. Generic CLI error fallback
		if (/^error:\s+/i.test(line)) {
			results.push({
				file: manifestPath,
				lineZeroBased: 0,
				colZeroBased: 0,
				severity: 'error',
				code: 'DINOPKG_ERROR',
				message: line.replace(/^error:\s+/i, ''),
			});
		}
	}

	return results;
}

export function providePackageTomlCompletions(
	documentText: string,
	lineText: string,
	lineZeroBased: number
): PackageTomlCompletionSpec[] {
	const beforeCursor = lineText.trim();
	const section = detectCurrentTomlSection(documentText, lineZeroBased);

	if (/^arch\s*=/.test(beforeCursor)) {
		return ['aarch64', 'x86_64', 'any'].map((v) => ({
			label: `"${v}"`,
			kind: 'enum',
			detail: 'Target architecture',
			insertText: `"${v}"`,
			isSnippet: false,
		}));
	}
	if (section === 'loom_shaders' && /^stage\s*=/.test(beforeCursor)) {
		return ['compute', 'vertex', 'fragment', 'compositor', 'npu'].map((v) => ({
			label: `"${v}"`,
			kind: 'enum',
			detail: 'Loom shader pipeline stage',
			insertText: `"${v}"`,
			isSnippet: false,
		}));
	}
	if (section === 'service_units' && /^power_class\s*=/.test(beforeCursor)) {
		return ['critical', 'interactive', 'background', 'opportunistic'].map((v) => ({
			label: `"${v}"`,
			kind: 'enum',
			detail: 'Service power policy class',
			insertText: `"${v}"`,
			isSnippet: false,
		}));
	}
	if (section === 'service_units' && /^restart_policy\s*=/.test(beforeCursor)) {
		return ['always', 'on_failure', 'never'].map((v) => ({
			label: `"${v}"`,
			kind: 'enum',
			detail: 'Service restart policy',
			insertText: `"${v}"`,
			isSnippet: false,
		}));
	}
	if (section === 'service_units' && /^visibility\s*=/.test(beforeCursor)) {
		return ['system_only', 'user_isolated', 'same_publisher', 'cross_user_prompt'].map((v) => ({
			label: `"${v}"`,
			kind: 'enum',
			detail: 'Service IPC visibility policy',
			insertText: `"${v}"`,
			isSnippet: false,
		}));
	}

	if (beforeCursor.startsWith('[') || section === '') {
		const topKeys: PackageTomlCompletionSpec[] = [
			{ label: 'name', kind: 'property', detail: 'Package identifier', insertText: 'name = "${1:my-app}"', isSnippet: true },
			{ label: 'version', kind: 'property', detail: 'SemVer version', insertText: 'version = "${1:0.1.0}"', isSnippet: true },
			{ label: 'arch', kind: 'property', detail: 'Target architecture (aarch64|x86_64|any)', insertText: 'arch = "${1|aarch64,x86_64,any|}"', isSnippet: true },
			{ label: 'abi_version', kind: 'property', detail: 'DinoForgeOS ABI version (>= 1)', insertText: 'abi_version = 1', isSnippet: false },
			{ label: 'license', kind: 'property', detail: 'SPDX license', insertText: 'license = "${1:MIT}"', isSnippet: true },
			{ label: 'description', kind: 'property', detail: 'Package description', insertText: 'description = "${1:DinoForgeOS application}"', isSnippet: true },
			{ label: 'publisher_id', kind: 'property', detail: 'Reverse-DNS publisher ID', insertText: 'publisher_id = "${1:org.dinoforge.dev}"', isSnippet: true },
			{ label: 'provides', kind: 'property', detail: 'Virtual packages/capabilities provided', insertText: 'provides = ["${1:cap}"]', isSnippet: true },
			{ label: '[permissions.net]', kind: 'struct', detail: 'Declarative network permissions', insertText: '[permissions.net]\nallow = ${1|true,false|}\noutbound_ports = [${2:443}]\nallow_hosts = ["${3:hub.dinoforge.org}"]', isSnippet: true },
			{ label: '[permissions.fs]', kind: 'struct', detail: 'Declarative filesystem sandbox paths', insertText: '[permissions.fs]\nread_paths = ["${1:/workspace}"]\nwrite_paths = ["${2:/tmp}"]\nmax_vmo_mib = ${3:256}', isSnippet: true },
			{ label: '[permissions.device]', kind: 'struct', detail: 'Hardware device access (gpu0, cam0, etc.)', insertText: '[permissions.device]\nallow_devices = ["${1:gpu0}"]', isSnippet: true },
			{ label: '[permissions.ipc]', kind: 'struct', detail: 'Requested/exposed IPC services', insertText: '[permissions.ipc]\nrequested_services = ["${1:fs}", "${2:gpu}"]', isSnippet: true },
			{ label: '[[loom_shaders]]', kind: 'struct', detail: 'Loom shader for install-time GPU specialization', insertText: '[[loom_shaders]]\nname = "${1:compute}"\nsource = "${2:shaders/compute.loom}"\nstage = "${3|compute,vertex,fragment,compositor,npu|}"\nentry = "${4:vec_add}"', isSnippet: true },
			{ label: '[[entrypoints]]', kind: 'struct', detail: 'Application launcher entrypoint', insertText: '[[entrypoints]]\nid = "${1:org.dinoforge.app}"\nname = "${2:My App}"\nexec = "${3:bin/app}"\ncategory = "${4:utilities}"\npin_dock = ${5|false,true|}', isSnippet: true },
			{ label: '[[service_units]]', kind: 'struct', detail: 'Declarative service unit', insertText: '[[service_units]]\nname = "${1:my-service}"\nexec = "${2:bin/service}"\npower_class = "${3|interactive,background,critical,opportunistic|}"\nrestart_policy = "${4|on_failure,always,never|}"', isSnippet: true },
		];
		return topKeys;
	}

	if (section === 'permissions.net') {
		return [
			{ label: 'allow', kind: 'property', detail: 'Allow outbound/listen networking', insertText: 'allow = ${1|true,false|}', isSnippet: true },
			{ label: 'outbound_ports', kind: 'property', detail: 'Allowed outbound TCP/UDP ports', insertText: 'outbound_ports = [${1:443}]', isSnippet: true },
			{ label: 'listen_ports', kind: 'property', detail: 'Allowed listening ports', insertText: 'listen_ports = [${1:8080}]', isSnippet: true },
			{ label: 'allow_hosts', kind: 'property', detail: 'Allowed remote hostnames', insertText: 'allow_hosts = ["${1:api.example.org}"]', isSnippet: true },
		];
	}
	if (section === 'permissions.fs') {
		return [
			{ label: 'read_paths', kind: 'property', detail: 'Allowed read-only filesystem paths', insertText: 'read_paths = ["${1:/workspace}"]', isSnippet: true },
			{ label: 'write_paths', kind: 'property', detail: 'Allowed writable filesystem paths', insertText: 'write_paths = ["${1:/tmp}"]', isSnippet: true },
			{ label: 'max_vmo_mib', kind: 'property', detail: 'Maximum VMO memory budget in MiB', insertText: 'max_vmo_mib = ${1:256}', isSnippet: true },
		];
	}
	if (section === 'permissions.device') {
		return [
			{ label: 'allow_devices', kind: 'property', detail: 'Allowed device nodes (e.g. gpu0, audio0)', insertText: 'allow_devices = ["${1:gpu0}"]', isSnippet: true },
		];
	}
	if (section === 'permissions.ipc') {
		return [
			{ label: 'requested_services', kind: 'property', detail: 'OS/IPC services requested', insertText: 'requested_services = ["${1:fs}", "${2:gpu}"]', isSnippet: true },
			{ label: 'exposed_services', kind: 'property', detail: 'IPC services exposed by this package', insertText: 'exposed_services = ["${1:org.example.svc}"]', isSnippet: true },
		];
	}
	if (section === 'loom_shaders') {
		return [
			{ label: 'name', kind: 'property', detail: 'Shader identifier', insertText: 'name = "${1:compute}"', isSnippet: true },
			{ label: 'source', kind: 'property', detail: 'Relative path to .loom source', insertText: 'source = "${1:shaders/compute.loom}"', isSnippet: true },
			{ label: 'stage', kind: 'property', detail: 'Pipeline stage', insertText: 'stage = "${1|compute,vertex,fragment,compositor,npu|}"', isSnippet: true },
			{ label: 'entry', kind: 'property', detail: '@kernel entry function name', insertText: 'entry = "${1:vec_add}"', isSnippet: true },
		];
	}
	if (section === 'entrypoints') {
		return [
			{ label: 'id', kind: 'property', detail: 'App ID', insertText: 'id = "${1:org.dinoforge.app}"', isSnippet: true },
			{ label: 'name', kind: 'property', detail: 'Display name', insertText: 'name = "${1:My App}"', isSnippet: true },
			{ label: 'exec', kind: 'property', detail: 'Relative executable path', insertText: 'exec = "${1:bin/app}"', isSnippet: true },
			{ label: 'args', kind: 'property', detail: 'Default CLI arguments', insertText: 'args = []', isSnippet: false },
			{ label: 'category', kind: 'property', detail: 'Launcher category', insertText: 'category = "${1:utilities}"', isSnippet: true },
			{ label: 'icon', kind: 'property', detail: 'Relative icon asset path', insertText: 'icon = "${1:assets/icon.png}"', isSnippet: true },
			{ label: 'pin_dock', kind: 'property', detail: 'Pin app to DinoForgeOS dock', insertText: 'pin_dock = ${1|false,true|}', isSnippet: true },
		];
	}
	if (section === 'service_units') {
		return [
			{ label: 'name', kind: 'property', detail: 'Service unit name', insertText: 'name = "${1:service}"', isSnippet: true },
			{ label: 'service_id', kind: 'property', detail: 'Optional reverse-DNS service ID', insertText: 'service_id = "${1:org.dinoforge.svc}"', isSnippet: true },
			{ label: 'exec', kind: 'property', detail: 'Relative executable path', insertText: 'exec = "${1:bin/service}"', isSnippet: true },
			{ label: 'power_class', kind: 'property', detail: 'Power policy class', insertText: 'power_class = "${1|interactive,background,critical,opportunistic|}"', isSnippet: true },
			{ label: 'restart_policy', kind: 'property', detail: 'Restart policy', insertText: 'restart_policy = "${1|on_failure,always,never|}"', isSnippet: true },
			{ label: 'visibility', kind: 'property', detail: 'IPC isolation policy', insertText: 'visibility = "${1|user_isolated,system_only,same_publisher,cross_user_prompt|}"', isSnippet: true },
			{ label: 'cpu_quota_pct', kind: 'property', detail: 'CPU quota (1..=100)', insertText: 'cpu_quota_pct = ${1:100}', isSnippet: true },
		];
	}

	return [];
}

function detectCurrentTomlSection(text: string, lineZeroBased: number): string {
	const lines = text.split(/\r?\n/);
	let section = '';
	const limit = Math.min(lineZeroBased, lines.length - 1);
	for (let i = 0; i <= limit; i++) {
		const cleaned = stripTomlComment(lines[i]).trim();
		if (cleaned.startsWith('[[')) {
			const end = cleaned.indexOf(']]');
			if (end > 2) {
				section = cleaned.slice(2, end).trim();
			}
		} else if (cleaned.startsWith('[')) {
			const end = cleaned.indexOf(']');
			if (end > 1) {
				section = cleaned.slice(1, end).trim();
			}
		}
	}
	return section;
}

function stripTomlComment(line: string): string {
	let inDouble = false;
	let inSingle = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (ch === '"' && !inSingle && line[i - 1] !== '\\') {
			inDouble = !inDouble;
		} else if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
		} else if (ch === '#' && !inDouble && !inSingle) {
			return line.slice(0, i);
		}
	}
	return line;
}

function unquoteTomlString(raw: string): string {
	if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
		return raw.slice(1, -1);
	}
	return raw;
}

function resolveRelFile(workspaceRoot: string, rawPath: string): string {
	if (path.isAbsolute(rawPath)) {
		return rawPath;
	}
	return path.join(workspaceRoot, rawPath);
}

function normalizeSeverity(word: string): 'error' | 'warning' | 'info' {
	const lower = word.toLowerCase();
	if (lower === 'error') {
		return 'error';
	}
	if (lower === 'warning') {
		return 'warning';
	}
	return 'info';
}

function findLineMatching(text: string, re: RegExp): number | undefined {
	const lines = text.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		if (re.test(lines[i])) {
			return i;
		}
	}
	return undefined;
}

function findLineContaining(text: string, needle: string): number | undefined {
	const lines = text.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		if (lines[i].includes(needle)) {
			return i;
		}
	}
	return undefined;
}

function escapeRegex(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
