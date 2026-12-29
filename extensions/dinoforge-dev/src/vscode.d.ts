declare module 'vscode' {
	export interface Disposable {
		dispose(): void;
	}

	export interface Uri {
		readonly scheme: string;
		readonly path: string;
		readonly fsPath: string;
		toString(skipEncoding?: boolean): string;
	}

	export namespace Uri {
		export function file(path: string): Uri;
		export function parse(value: string): Uri;
	}

	export class Position {
		readonly line: number;
		readonly character: number;
		constructor(line: number, character: number);
	}

	export class Range {
		readonly startLine: number;
		readonly startCharacter: number;
		readonly endLine: number;
		readonly endCharacter: number;
		constructor(startLine: number, startCharacter: number, endLine: number, endCharacter: number);
	}

	export enum DiagnosticSeverity {
		Error = 0,
		Warning = 1,
		Information = 2,
		Hint = 3,
	}

	export class Diagnostic {
		source?: string;
		code?: string | number;
		constructor(range: Range, message: string, severity?: DiagnosticSeverity);
	}

	export interface DiagnosticCollection extends Disposable {
		set(uri: Uri, diagnostics: readonly Diagnostic[] | undefined): void;
		clear(): void;
		delete(uri: Uri): void;
	}

	export interface OutputChannel extends Disposable {
		append(value: string): void;
		appendLine(value: string): void;
		clear(): void;
		show(preserveFocus?: boolean): void;
	}

	export enum StatusBarAlignment {
		Left = 1,
		Right = 2,
	}

	export interface StatusBarItem extends Disposable {
		alignment: StatusBarAlignment;
		priority?: number;
		text: string;
		tooltip?: string;
		command?: string;
		show(): void;
		hide(): void;
	}

	export interface TextLine {
		readonly lineNumber: number;
		readonly text: string;
	}

	export interface TextDocument {
		readonly uri: Uri;
		readonly fileName: string;
		readonly languageId: string;
		readonly lineCount?: number;
		getText(): string;
		lineAt?(line: number): TextLine;
	}

	export interface TextEditor {
		readonly document: TextDocument;
	}

	export interface QuickPickItem {
		label: string;
		description?: string;
		detail?: string;
	}

	export interface QuickPickOptions {
		placeHolder?: string;
	}

	export interface InputBoxOptions {
		prompt?: string;
		placeHolder?: string;
		value?: string;
		validateInput?: (value: string) => string | undefined | null;
	}

	export enum CompletionItemKind {
		Text = 0,
		Method = 1,
		Function = 2,
		Field = 4,
		Property = 9,
		Value = 11,
		Enum = 12,
		Keyword = 13,
		Snippet = 14,
		Struct = 21,
	}

	export class SnippetString {
		value: string;
		constructor(value?: string);
	}

	export class CompletionItem {
		label: string;
		kind?: CompletionItemKind;
		detail?: string;
		documentation?: string;
		insertText?: string | SnippetString;
		constructor(label: string, kind?: CompletionItemKind);
	}

	export interface DocumentFilter {
		language?: string;
		scheme?: string;
		pattern?: string;
	}

	export type DocumentSelector = DocumentFilter | string | Array<DocumentFilter | string>;

	export interface CompletionItemProvider {
		provideCompletionItems(
			document: TextDocument,
			position: Position,
			token?: unknown,
			context?: unknown
		): CompletionItem[] | Promise<CompletionItem[]>;
	}

	export interface WorkspaceFolder {
		readonly uri: Uri;
		readonly name: string;
		readonly index: number;
	}

	export interface WorkspaceConfiguration {
		get<T>(section: string): T | undefined;
		get<T>(section: string, defaultValue: T): T;
		update(section: string, value: unknown, configurationTarget?: boolean | ConfigurationTarget): Promise<void>;
	}

	export enum ConfigurationTarget {
		Global = 1,
		Workspace = 2,
		WorkspaceFolder = 3,
	}

	export interface TerminalOptions {
		name?: string;
		shellPath?: string;
		shellArgs?: string[] | string;
		cwd?: string | Uri;
		env?: Record<string, string | null | undefined>;
	}

	export interface Terminal extends Disposable {
		readonly name: string;
		show(preserveFocus?: boolean): void;
		sendText(text: string, addNewLine?: boolean): void;
	}

	export class TerminalProfile {
		options: TerminalOptions;
		constructor(options: TerminalOptions);
	}

	export interface TerminalProfileProvider {
		provideTerminalProfile(token: unknown): TerminalProfile | Promise<TerminalProfile | undefined> | undefined;
	}

	export interface TaskDefinition {
		readonly type: string;
		[name: string]: unknown;
	}

	export interface ShellExecutionOptions {
		cwd?: string;
		env?: Record<string, string>;
	}

	export interface ProcessExecutionOptions {
		cwd?: string;
		env?: Record<string, string>;
	}

	export class ProcessExecution {
		readonly process: string;
		readonly args: string[];
		readonly options?: ProcessExecutionOptions;
		constructor(process: string, options?: ProcessExecutionOptions);
		constructor(process: string, args: string[], options?: ProcessExecutionOptions);
	}

	export class ShellExecution {
		readonly commandLine?: string;
		readonly command?: string;
		readonly args?: string[];
		readonly options?: ShellExecutionOptions;
		constructor(command: string, args: string[], options?: ShellExecutionOptions);
		constructor(commandLine: string, options?: ShellExecutionOptions);
	}

	export class Task {
		definition: TaskDefinition;
		scope: WorkspaceFolder;
		name: string;
		source: string;
		execution?: ShellExecution | ProcessExecution;
		problemMatchers: string[];
		constructor(
			taskDefinition: TaskDefinition,
			scope: WorkspaceFolder,
			name: string,
			source: string,
			execution?: ShellExecution | ProcessExecution,
			problemMatchers?: string | string[]
		);
	}

	export interface TaskExecution {
		readonly task: Task;
		terminate(): void;
	}

	export interface TaskProcessEndEvent {
		readonly execution: TaskExecution;
		readonly exitCode: number | undefined;
	}

	export interface TaskProvider {
		provideTasks(token?: unknown): Task[] | Promise<Task[]>;
		resolveTask(task: Task, token?: unknown): Task | Promise<Task | undefined> | undefined;
	}

	export interface ExtensionContext {
		readonly subscriptions: Disposable[];
		readonly extensionPath: string;
	}

	export namespace commands {
		export function registerCommand(command: string, callback: (...args: unknown[]) => unknown): Disposable;
		export function executeCommand<T = unknown>(command: string, ...rest: unknown[]): Promise<T>;
	}

	export namespace languages {
		export function createDiagnosticCollection(name?: string): DiagnosticCollection;
		export function registerCompletionItemProvider(
			selector: DocumentSelector,
			provider: CompletionItemProvider,
			...triggerCharacters: string[]
		): Disposable;
	}

	export namespace window {
		export const activeTextEditor: TextEditor | undefined;
		export const visibleTextEditors: readonly TextEditor[];
		export function showTextDocument(document: TextDocument, options?: { preview?: boolean; preserveFocus?: boolean }): Promise<TextEditor>;
		export function createOutputChannel(name: string): OutputChannel;
		export function createStatusBarItem(alignment?: StatusBarAlignment, priority?: number): StatusBarItem;
		export function createTerminal(options: TerminalOptions): Terminal;
		export function registerTerminalProfileProvider(id: string, provider: TerminalProfileProvider): Disposable;
		export function showWarningMessage(message: string): Promise<string | undefined>;
		export function showErrorMessage(message: string): Promise<string | undefined>;
		export function showInformationMessage(message: string): Promise<string | undefined>;
		export function showQuickPick<T extends QuickPickItem>(items: readonly T[], options?: QuickPickOptions): Promise<T | undefined>;
		export function showInputBox(options?: InputBoxOptions): Promise<string | undefined>;
		export function setStatusBarMessage(text: string, hideAfterTimeout?: number): Disposable;
	}

	export namespace workspace {
		export const workspaceFolders: readonly WorkspaceFolder[] | undefined;
		export function openTextDocument(uri: Uri): Promise<TextDocument>;
		export function getConfiguration(section?: string, scope?: Uri): WorkspaceConfiguration;
		export function onDidSaveTextDocument(listener: (e: TextDocument) => unknown): Disposable;
		export function onDidOpenTextDocument(listener: (e: TextDocument) => unknown): Disposable;
	}

	export namespace tasks {
		export function registerTaskProvider(type: string, provider: TaskProvider): Disposable;
		export function executeTask(task: Task): Promise<TaskExecution>;
		export function onDidEndTaskProcess(listener: (e: TaskProcessEndEvent) => unknown): Disposable;
	}
}
