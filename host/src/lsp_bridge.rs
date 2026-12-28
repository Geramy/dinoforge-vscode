//! Language Server Protocol (`clangd`) & `loomc` diagnostics/task bridge for DinoForgeOS.
//!
//! Automatically wires `clangd` with `--query-driver=/bin/clang++` and DinoForgeOS sysroot
//! C++23 flags, builds `loomc` invocations for AMD RDNA, Apple AGX, Qualcomm Adreno, and
//! NVIDIA Maxwell targets, parses `loomc` compiler output into LSP `Diagnostic` items, and
//! serializes standard JSON-RPC 2.0 `textDocument/publishDiagnostics` notifications.

use alloc::collections::BTreeMap;
use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;

/// Target CPU ISA triple supported by DinoForgeOS's native `clang++` / `clangd` toolchain.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TargetArch {
    Aarch64,
    X86_64,
    Riscv64,
}

impl TargetArch {
    pub const fn triple(&self) -> &'static str {
        match self {
            Self::Aarch64 => "aarch64-unknown-dinoforge",
            Self::X86_64 => "x86_64-unknown-dinoforge",
            Self::Riscv64 => "riscv64-unknown-dinoforge",
        }
    }
}

/// GPU/accelerator target family supported by `/bin/loomc`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoomTarget {
    /// AMD RDNA 3 / 3.5 / 4 (`gfx1151`, `gfx1201`).
    Rdna,
    /// Apple Silicon M4 / M5 AGX (`apple-m5-max-gpu`).
    Agx,
    /// Qualcomm Adreno 810 / 830 (`adreno-810`, `adreno-830`).
    Adreno,
    /// NVIDIA Maxwell GM20B (`sm_53`, Nintendo Switch).
    Maxwell,
}

impl LoomTarget {
    pub const fn cli_flag(&self) -> &'static str {
        match self {
            Self::Rdna => "--target=rdna",
            Self::Agx => "--target=agx",
            Self::Adreno => "--target=adreno",
            Self::Maxwell => "--target=maxwell",
        }
    }

    pub const fn name(&self) -> &'static str {
        match self {
            Self::Rdna => "rdna",
            Self::Agx => "agx",
            Self::Adreno => "adreno",
            Self::Maxwell => "maxwell",
        }
    }

    pub const fn default_isa(&self) -> &'static str {
        match self {
            Self::Rdna => "gfx1151",
            Self::Agx => "apple-m5-max-gpu",
            Self::Adreno => "adreno-830",
            Self::Maxwell => "sm_53",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "rdna" | "rdna3" | "rdna3.5" | "rdna4" | "gfx1151" | "gfx1201" => Some(Self::Rdna),
            "agx" | "apple-agx" | "apple-m5-max-gpu" => Some(Self::Agx),
            "adreno" | "adreno-810" | "adreno-830" => Some(Self::Adreno),
            "maxwell" | "gm20b" | "sm_53" => Some(Self::Maxwell),
            _ => None,
        }
    }
}

/// Launch configuration for DinoForgeOS's native `clangd` C/C++23 language server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClangdConfig {
    pub binary_path: String,
    pub query_driver: String,
    pub sysroot: String,
    pub libdino_include: String,
    pub compile_commands_dir: String,
    pub cpp_standard: String,
    pub target_arch: TargetArch,
}

impl ClangdConfig {
    pub fn default_dinoforge(workspace_root: impl Into<String>, target_arch: TargetArch) -> Self {
        let root = workspace_root.into();
        let build_dir = format!("{}/build", root.trim_end_matches('/'));
        Self {
            binary_path: "/bin/clangd".to_string(),
            query_driver: "/bin/clang++".to_string(),
            sysroot: "/sdk/sysroot".to_string(),
            libdino_include: "/sdk/libdino/include".to_string(),
            compile_commands_dir: build_dir,
            cpp_standard: "c++23".to_string(),
            target_arch,
        }
    }

    /// Produces the exact CLI argument vector to launch `/bin/clangd`.
    pub fn build_argv(&self) -> Vec<String> {
        alloc::vec![
            format!("--query-driver={}", self.query_driver),
            format!("--compile-commands-dir={}", self.compile_commands_dir),
            "--background-index".to_string(),
            "--clang-tidy".to_string(),
            "--header-insertion=iwyu".to_string(),
            "--completion-style=detailed".to_string(),
            "--pch-storage=memory".to_string(),
        ]
    }

    /// Produces compiler fallback flags wired to DinoForgeOS's sysroot and C++23 ABI.
    pub fn build_fallback_flags(&self) -> Vec<String> {
        alloc::vec![
            format!("-std={}", self.cpp_standard),
            format!("--target={}", self.target_arch.triple()),
            format!("--sysroot={}", self.sysroot),
            "-isystem".to_string(),
            format!("{}/include", self.sysroot.trim_end_matches('/')),
            format!("-I{}", self.libdino_include),
            "-D__dinoforge__=1".to_string(),
            "-Wall".to_string(),
            "-Wextra".to_string(),
        ]
    }

    /// Generates a deterministic `compile_commands.json` document for a list of C/C++ files.
    pub fn generate_compile_commands_json(
        &self,
        workspace_root: &str,
        source_files: &[&str],
    ) -> String {
        let flags = self.build_fallback_flags().join(" ");
        let mut out = String::from("[\n");
        for (idx, file) in source_files.iter().enumerate() {
            let comma = if idx + 1 == source_files.len() {
                ""
            } else {
                ","
            };
            let compiler = if file.ends_with(".c") {
                "/bin/clang"
            } else {
                &self.query_driver
            };
            let std_flags = if file.ends_with(".c") {
                flags.replace(&format!("-std={}", self.cpp_standard), "-std=c23")
            } else {
                flags.clone()
            };
            out.push_str(&format!(
                "  {{\n    \"directory\": \"{}\",\n    \"command\": \"{} {} -c {}\",\n    \"file\": \"{}\"\n  }}{}\n",
                escape_json(workspace_root),
                escape_json(compiler),
                escape_json(&std_flags),
                escape_json(file),
                escape_json(file),
                comma
            ));
        }
        out.push(']');
        out
    }
}

/// LSP `DiagnosticSeverity` enum (exact 1..=4 numeric values from LSP 3.17 specification).
#[repr(u8)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiagnosticSeverity {
    Error = 1,
    Warning = 2,
    Information = 3,
    Hint = 4,
}

impl DiagnosticSeverity {
    pub fn parse(word: &str) -> Option<Self> {
        match word.trim().to_ascii_lowercase().as_str() {
            "error" | "fatal" | "fatal error" => Some(Self::Error),
            "warning" | "warn" => Some(Self::Warning),
            "info" | "information" | "note" => Some(Self::Information),
            "hint" | "help" => Some(Self::Hint),
            _ => None,
        }
    }
}

/// Normalized compiler diagnostic compatible with VS Code's LSP `Diagnostic` type.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Diagnostic {
    pub file: String,
    /// 1-based line number (matching compiler stderr output).
    pub line: u32,
    /// 1-based column number (matching compiler stderr output).
    pub column: u32,
    pub severity: DiagnosticSeverity,
    pub code: Option<String>,
    pub source: String,
    pub message: String,
}

impl Diagnostic {
    /// 0-based LSP line index.
    pub const fn lsp_line(&self) -> u32 {
        self.line.saturating_sub(1)
    }

    /// 0-based LSP character index.
    pub const fn lsp_character(&self) -> u32 {
        self.column.saturating_sub(1)
    }
}

/// Parses `/bin/loomc` compiler output into structured LSP `Diagnostic` items.
///
/// Supports:
/// - `path/to/kernel.loom:12:5: error[E0104]: unknown intrinsic '@loom.bad'`
/// - `path/to/kernel.loom:12:5: warning: unused variable 'tid'`
/// - `path/to/kernel.loom:12: error: expected ';'`
/// - `[loomc] ERROR path/to/kernel.loom:7:14: unsupported target 'foo'`
/// - `loomc: error: failed to open input file`
pub fn parse_loomc_diagnostics(output: &str) -> Vec<Diagnostic> {
    let mut diagnostics = Vec::new();
    for raw_line in output.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(diag) = parse_bracketed_loomc_line(line)
            .or_else(|| parse_standard_diag_line(line))
            .or_else(|| parse_tool_level_error(line))
        {
            diagnostics.push(diag);
        }
    }
    diagnostics
}

fn parse_bracketed_loomc_line(line: &str) -> Option<Diagnostic> {
    let rest = line.strip_prefix("[loomc]")?.trim_start();
    let (sev_word, after_sev) = rest.split_once(char::is_whitespace)?;
    let severity = DiagnosticSeverity::parse(sev_word)?;
    let after_sev = after_sev.trim_start();
    let (loc_part, msg_part) = split_location_and_message(after_sev)?;
    let (file, line_no, col_no) = parse_file_line_col(loc_part)?;
    Some(Diagnostic {
        file: file.to_string(),
        line: line_no,
        column: col_no,
        severity,
        code: None,
        source: "loomc".to_string(),
        message: msg_part.trim().to_string(),
    })
}

fn parse_standard_diag_line(line: &str) -> Option<Diagnostic> {
    // Split `<file>:<line>[:<col>]: <severity>[<code>]: <message>`
    let (loc_part, remainder) = split_location_and_message(line)?;
    let (file, line_no, col_no) = parse_file_line_col(loc_part)?;
    let (sev_header, msg) = remainder.trim_start().split_once(':')?;
    let (sev_word, code) = parse_severity_and_code(sev_header.trim());
    let severity = DiagnosticSeverity::parse(sev_word)?;
    Some(Diagnostic {
        file: file.to_string(),
        line: line_no,
        column: col_no,
        severity,
        code,
        source: "loomc".to_string(),
        message: msg.trim().to_string(),
    })
}

fn parse_tool_level_error(line: &str) -> Option<Diagnostic> {
    let rest = line.strip_prefix("loomc:")?.trim_start();
    let (sev_header, msg) = rest.split_once(':')?;
    let (sev_word, code) = parse_severity_and_code(sev_header.trim());
    let severity = DiagnosticSeverity::parse(sev_word)?;
    Some(Diagnostic {
        file: String::new(),
        line: 1,
        column: 1,
        severity,
        code,
        source: "loomc".to_string(),
        message: msg.trim().to_string(),
    })
}

fn split_location_and_message(line: &str) -> Option<(&str, &str)> {
    // Find `:<digits>:` or `:<digits>:<digits>:` boundary followed by space.
    let bytes = line.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i] == b':' {
            let after = &line[i + 1..];
            if after.starts_with(' ') || after.starts_with('\t') {
                let candidate = &line[..i];
                if parse_file_line_col(candidate).is_some() {
                    return Some((candidate, after.trim_start()));
                }
            }
        }
    }
    None
}

fn parse_file_line_col(loc: &str) -> Option<(&str, u32, u32)> {
    let (prefix, last) = loc.rsplit_once(':')?;
    let last_num = last.parse::<u32>().ok()?;
    if let Some((file_part, mid)) = prefix.rsplit_once(':') {
        if let Ok(line_num) = mid.parse::<u32>() {
            if !file_part.is_empty() {
                return Some((file_part, line_num, last_num));
            }
        }
    }
    if !prefix.is_empty() {
        return Some((prefix, last_num, 1));
    }
    None
}

fn parse_severity_and_code(header: &str) -> (&str, Option<String>) {
    if let Some(lb) = header.find('[') {
        if let Some(rb) = header.rfind(']') {
            if rb > lb {
                let sev = header[..lb].trim();
                let code = header[lb + 1..rb].trim();
                if !code.is_empty() {
                    return (sev, Some(code.to_string()));
                }
            }
        }
    }
    (header, None)
}

/// Serializes diagnostics for `uri` into a standard LSP `textDocument/publishDiagnostics` message.
pub fn format_publish_diagnostics_notification(uri: &str, diagnostics: &[Diagnostic]) -> String {
    let mut items = String::new();
    for (idx, d) in diagnostics.iter().enumerate() {
        if idx > 0 {
            items.push(',');
        }
        let line = d.lsp_line();
        let col = d.lsp_character();
        let end_col = col.saturating_add(1);
        let code_field = match &d.code {
            Some(c) => format!(",\"code\":\"{}\"", escape_json(c)),
            None => String::new(),
        };
        items.push_str(&format!(
            "{{\"range\":{{\"start\":{{\"line\":{line},\"character\":{col}}},\"end\":{{\"line\":{line},\"character\":{end_col}}}}},\"severity\":{}{code_field},\"source\":\"{}\",\"message\":\"{}\"}}",
            d.severity as u8,
            escape_json(&d.source),
            escape_json(&d.message),
        ));
    }
    format!(
        "{{\"jsonrpc\":\"2.0\",\"method\":\"textDocument/publishDiagnostics\",\"params\":{{\"uri\":\"{}\",\"diagnostics\":[{items}]}}}}",
        escape_json(uri)
    )
}

/// Unified LSP + Loom compiler coordinator inside `dinoforge-vscode-host`.
pub struct LspBridge {
    clangd: ClangdConfig,
    loomc_path: String,
    diagnostics_by_file: BTreeMap<String, Vec<Diagnostic>>,
}

impl LspBridge {
    pub fn new(workspace_root: impl Into<String>, target_arch: TargetArch) -> Self {
        Self {
            clangd: ClangdConfig::default_dinoforge(workspace_root, target_arch),
            loomc_path: "/bin/loomc".to_string(),
            diagnostics_by_file: BTreeMap::new(),
        }
    }

    pub fn clangd_config(&self) -> &ClangdConfig {
        &self.clangd
    }

    pub fn clangd_config_mut(&mut self) -> &mut ClangdConfig {
        &mut self.clangd
    }

    pub fn loomc_path(&self) -> &str {
        &self.loomc_path
    }

    /// Constructs the `/bin/loomc` command invocation `(program, argv)` for a `.loom` source.
    pub fn build_loomc_command(
        &self,
        source_path: &str,
        target: LoomTarget,
        output_path: Option<&str>,
    ) -> (String, Vec<String>) {
        let mut argv = alloc::vec![
            target.cli_flag().to_string(),
            format!("--isa={}", target.default_isa()),
            "--diagnostics-format=lsp".to_string(),
            source_path.to_string(),
        ];
        if let Some(out) = output_path {
            argv.push("-o".to_string());
            argv.push(out.to_string());
        }
        (self.loomc_path.clone(), argv)
    }

    /// Parses `loomc` output, updates per-file diagnostic state, and returns the parsed items.
    pub fn ingest_loomc_output(&mut self, output: &str) -> Vec<Diagnostic> {
        let parsed = parse_loomc_diagnostics(output);
        for diag in &parsed {
            self.diagnostics_by_file
                .entry(diag.file.clone())
                .or_default()
                .push(diag.clone());
        }
        parsed
    }

    /// Clears stored diagnostics for `file` before a fresh compile pass.
    pub fn clear_file_diagnostics(&mut self, file: &str) {
        self.diagnostics_by_file.remove(file);
    }

    /// Returns stored diagnostics for `file`.
    pub fn diagnostics_for(&self, file: &str) -> &[Diagnostic] {
        self.diagnostics_by_file
            .get(file)
            .map(|v| v.as_slice())
            .unwrap_or(&[])
    }
}

fn escape_json(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out
}
