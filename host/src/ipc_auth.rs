//! Cryptographic session IPC authentication, Gecko/Loom WebView profile configuration,
//! and kernel `PendingConsentQueue` guard models for `dinoforge-vscode-host`.

use alloc::collections::BTreeMap;
use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;

/// Canonical DinoForgeOS syscall numbers mirrored from `runtime/abi`.
pub const SYS_PERM_REQUEST: u64 = 104;
pub const SYS_PERM_CHECK: u64 = 105;
pub const SYS_GETRANDOM: u64 = 121;

pub const PERM_KIND_DEVICE: u32 = 1;
pub const PERM_KIND_NET: u32 = 2;
pub const PERM_KIND_PATH: u32 = 3;

/// 256-bit cryptographic per-session IPC token (populated via kernel `DF_SYS_GETRANDOM`).
#[derive(Clone, PartialEq, Eq)]
pub struct SessionToken {
    raw: [u8; 32],
    hex: String,
}

impl SessionToken {
    /// Constructs a `SessionToken` from 32 cryptographic random bytes.
    /// Rejects all-zero entropy so an uninitialized RNG buffer can never become a live token.
    pub fn from_entropy(entropy: &[u8; 32]) -> Option<Self> {
        let non_zero = entropy.iter().fold(0u8, |acc, &b| acc | b);
        if non_zero == 0 {
            return None;
        }
        let hex = encode_hex_32(entropy);
        Some(Self {
            raw: *entropy,
            hex,
        })
    }

    pub fn raw_bytes(&self) -> &[u8; 32] {
        &self.raw
    }

    pub fn as_hex(&self) -> &str {
        &self.hex
    }

    /// Constant-time token verification against a candidate hex string.
    pub fn matches_constant_time(&self, candidate: &str) -> bool {
        constant_time_eq(self.hex.as_bytes(), candidate.as_bytes())
    }
}

/// Constant-time byte slice equality check.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Encodes 32 raw entropy bytes into 64 lowercase hexadecimal ASCII characters.
pub fn encode_hex_32(bytes: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// HTTP authorization outcome for local VS Code workbench & Extension Host requests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthDecision {
    Authorized = 200,
    Unauthorized = 401,
    Forbidden = 403,
}

/// Extracts `tkn=<val>` from a URL path + query string (e.g. `/?tkn=...` or `/api/ping?a=1&tkn=...`).
pub fn extract_tkn_query_param(request_target: &str) -> Option<&str> {
    let (_, query) = request_target.split_once('?')?;
    let query_no_frag = query.split('#').next().unwrap_or(query);
    for pair in query_no_frag.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "tkn" && !v.is_empty() {
                return Some(v);
            }
        }
    }
    None
}

/// Extracts a `Bearer <token>` credential from an HTTP `Authorization` header value.
pub fn extract_bearer_token(auth_header: &str) -> Option<&str> {
    let trimmed = auth_header.trim();
    let (scheme, cred) = trimmed.split_once(' ')?;
    if scheme.eq_ignore_ascii_case("bearer") {
        let tok = cred.trim();
        if !tok.is_empty() {
            return Some(tok);
        }
    }
    None
}

/// Validates an incoming HTTP/WebSocket upgrade request against the expected session IPC token.
/// Missing credentials produce `401 Unauthorized`; mismatched/invalid credentials produce `403 Forbidden`.
pub fn validate_http_request_auth(
    expected_hex: &str,
    request_target: &str,
    auth_header: Option<&str>,
    x_token_header: Option<&str>,
) -> AuthDecision {
    let mut saw_candidate = false;

    if let Some(qtok) = extract_tkn_query_param(request_target) {
        saw_candidate = true;
        if constant_time_eq(expected_hex.as_bytes(), qtok.as_bytes()) {
            return AuthDecision::Authorized;
        }
    }

    if let Some(hdr) = auth_header {
        if let Some(btok) = extract_bearer_token(hdr) {
            saw_candidate = true;
            if constant_time_eq(expected_hex.as_bytes(), btok.as_bytes()) {
                return AuthDecision::Authorized;
            }
        } else if !hdr.trim().is_empty() {
            saw_candidate = true;
        }
    }

    if let Some(xtok) = x_token_header {
        let t = x_token_header.map(|_| xtok.trim()).unwrap_or("");
        if !t.is_empty() {
            saw_candidate = true;
            if constant_time_eq(expected_hex.as_bytes(), t.as_bytes()) {
                return AuthDecision::Authorized;
            }
        }
    }

    if saw_candidate {
        AuthDecision::Forbidden
    } else {
        AuthDecision::Unauthorized
    }
}

/// Launch configuration for embedding compiled `/apps/firefox/libxul.so` (Gecko + WebRender-on-Loom).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GeckoEmbedConfig {
    pub xul_lib_path: String,
    pub nspr_lib_path: String,
    pub firefox_exe_path: String,
    pub profile_dir: String,
    pub workbench_url: String,
}

impl GeckoEmbedConfig {
    pub fn new(profile_dir: impl Into<String>, loopback_port: u16, ipc_token: &str) -> Self {
        Self {
            xul_lib_path: "/apps/firefox/libxul.so".to_string(),
            nspr_lib_path: "/apps/firefox/libnspr4.so".to_string(),
            firefox_exe_path: "/apps/firefox/firefox".to_string(),
            profile_dir: profile_dir.into(),
            workbench_url: format!("http://127.0.0.1:{loopback_port}/?tkn={ipc_token}"),
        }
    }

    /// Generates `user.js` configuring single-process Gecko + WebRender-on-Loom in chromeless WebView mode.
    pub fn render_user_js(&self) -> String {
        let escaped_url = self.workbench_url.replace('\\', "\\\\").replace('"', "\\\"");
        format!(
            concat!(
                "// DinoForgeOS VS Code Embedded Gecko + WebRender-on-Loom WebView prefs\n",
                "user_pref(\"gfx.webrender.all\", true);\n",
                "user_pref(\"gfx.webrender.enabled\", true);\n",
                "user_pref(\"layers.acceleration.force-enabled\", true);\n",
                "user_pref(\"browser.shell.checkDefaultBrowser\", false);\n",
                "user_pref(\"browser.startup.page\", 1);\n",
                "user_pref(\"browser.startup.homepage\", \"{}\");\n",
                "user_pref(\"toolkit.legacyUserProfileCustomizations.stylesheets\", true);\n",
                "user_pref(\"browser.startup.homepage_override.mstone\", \"ignore\");\n",
                "user_pref(\"startup.homepage_override_url\", \"\");\n",
                "user_pref(\"startup.homepage_welcome_url\", \"\");\n",
                "user_pref(\"browser.aboutwelcome.enabled\", false);\n",
                "user_pref(\"browser.sessionstore.resume_from_crash\", false);\n",
                "user_pref(\"datareporting.healthreport.uploadEnabled\", false);\n",
                "user_pref(\"app.normandy.enabled\", false);\n",
                "user_pref(\"app.update.enabled\", false);\n",
                "user_pref(\"app.update.auto\", false);\n",
                "user_pref(\"network.captive-portal-service.enabled\", false);\n",
                "user_pref(\"network.connectivity-service.enabled\", false);\n",
                "user_pref(\"network.trr.mode\", 0);\n",
                "user_pref(\"network.proxy.type\", 0);\n",
                "user_pref(\"browser.tabs.remote.autostart\", false);\n",
                "user_pref(\"browser.tabs.remote.autostart.2\", false);\n",
                "user_pref(\"fission.autostart\", false);\n",
                "user_pref(\"dom.ipc.processPrelaunch.enabled\", false);\n",
                "user_pref(\"network.process.enabled\", false);\n",
                "user_pref(\"media.rdd-process.enabled\", false);\n",
                "user_pref(\"layers.gpu-process.enabled\", false);\n",
                "user_pref(\"extensions.webextensions.remote\", false);\n",
                "user_pref(\"dom.ipc.processCount\", 1);\n",
                "user_pref(\"security.sandbox.content.level\", 0);\n",
                "user_pref(\"gfx.e10s.font-list.shared\", false);\n",
                "user_pref(\"font.name.monospace.x-western\", \"DejaVu Sans Mono\");\n",
                "user_pref(\"font.name.monospace.x-unicode\", \"DejaVu Sans Mono\");\n",
                "user_pref(\"font.name-list.monospace.x-western\", \"DejaVu Sans Mono\");\n",
                "user_pref(\"font.name-list.monospace.x-unicode\", \"DejaVu Sans Mono\");\n",
                "user_pref(\"layout.css.stylo-threads\", 1);\n",
                "user_pref(\"toolkit.telemetry.enabled\", false);\n"
            ),
            escaped_url
        )
    }

    /// Builds argv for `XRE_main` running Gecko in chromeless kiosk WebView mode against the local server.
    pub fn build_xre_argv(&self) -> Vec<String> {
        alloc::vec![
            self.firefox_exe_path.clone(),
            "--kiosk".to_string(),
            "--no-remote".to_string(),
            "-profile".to_string(),
            self.profile_dir.clone(),
            self.workbench_url.clone(),
        ]
    }
}

/// Capability category gated by kernel `PendingConsentQueue`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum ConsentScope {
    WorkspacePath,
    NetworkHost,
    ToolchainSpawn,
}

impl ConsentScope {
    pub const fn perm_kind(&self) -> u32 {
        match self {
            Self::WorkspacePath | Self::ToolchainSpawn => PERM_KIND_PATH,
            Self::NetworkHost => PERM_KIND_NET,
        }
    }
}

/// Outcome of a `PendingConsentGuard` authorization query.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConsentDecision {
    Approved,
    Pending(u32),
    Denied,
}

/// Tracks kernel `PendingConsentQueue` authorization state for workspace, network, and toolchain requests.
/// Never auto-approves ungranted requests (`AGENTS.md` Rule 5).
pub struct PendingConsentGuard {
    next_req_id: u32,
    grants: BTreeMap<(ConsentScope, String), bool>,
    pending: BTreeMap<u32, (ConsentScope, String)>,
}

impl PendingConsentGuard {
    pub const fn new() -> Self {
        Self {
            next_req_id: 1,
            grants: BTreeMap::new(),
            pending: BTreeMap::new(),
        }
    }

    /// Requests access to `target` under `scope`. Returns `Pending(req_id)` if not yet explicitly decided.
    pub fn request_access(&mut self, scope: ConsentScope, target: &str) -> ConsentDecision {
        let key = (scope, target.to_string());
        if let Some(&allowed) = self.grants.get(&key) {
            return if allowed {
                ConsentDecision::Approved
            } else {
                ConsentDecision::Denied
            };
        }
        if let Some((&existing_id, _)) = self.pending.iter().find(|(_, v)| **v == key) {
            return ConsentDecision::Pending(existing_id);
        }
        let req_id = self.next_req_id;
        self.next_req_id = self.next_req_id.saturating_add(1).max(1);
        self.pending.insert(req_id, key);
        ConsentDecision::Pending(req_id)
    }

    /// Applies an explicit user decision (`PermDecide`) from `sessiond`.
    pub fn apply_decision(&mut self, req_id: u32, approve: bool) -> bool {
        let Some(key) = self.pending.remove(&req_id) else {
            return false;
        };
        self.grants.insert(key, approve);
        true
    }

    pub fn pending_count(&self) -> usize {
        self.pending.len()
    }
}

impl Default for PendingConsentGuard {
    fn default() -> Self {
        Self::new()
    }
}
