//! Native DinoForgeOS window & workbench IPC host replacing Electron's `BrowserWindow` + `ipcMain`.
//!
//! Binds directly to DinoForgeOS's `DfWindowHandle` ABI, attaches the VS Code workbench over
//! loopback IPC to DinoForge Firefox's Gecko+WebRender-on-Loom engine, tracks dirty-rect damage
//! for zero-copy partial scanout, enforces automatic physical-keyboard OSK suppression and
//! iOS/Android-style keyboard avoidance, and dispatches JSON-RPC 2.0 workbench messages.

use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use core::mem::{align_of, size_of};

/// Form factor resolved strictly from `[machine].form_factor` at boot (never switched at runtime).
pub const FORM_FACTOR_DESKTOP: u32 = 0;
pub const FORM_FACTOR_TABLET: u32 = 1;
pub const FORM_FACTOR_PHONE: u32 = 2;

/// Bitflags for `DfWindowHandle::flags`.
pub const WINDOW_FLAG_VISIBLE: u32 = 1 << 0;
pub const WINDOW_FLAG_FOCUSED: u32 = 1 << 1;
pub const WINDOW_FLAG_FULLSCREEN: u32 = 1 << 2;
pub const WINDOW_FLAG_OSK_VISIBLE: u32 = 1 << 3;
pub const WINDOW_FLAG_HW_KEYBOARD_ATTACHED: u32 = 1 << 4;
pub const WINDOW_FLAG_GPU_ACCELERATED: u32 = 1 << 5;

/// Native DinoForgeOS compositor window handle ABI shared across `loom-ui`,
/// Gecko+WebRender-on-Loom, and `dinoforge-vscode-host`.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DfWindowHandle {
    pub window_id: u32,
    pub layer_id: u32,
    pub surface_vmo: u32,
    pub event_channel: u32,
    pub present_channel: u32,
    pub gpu_device_id: u32,
    pub width: u32,
    pub height: u32,
    pub stride_pixels: u32,
    pub scale_milli: u32,
    pub flags: u32,
    pub form_factor: u32,
}

const _: () = {
    assert!(size_of::<DfWindowHandle>() == 48);
    assert!(align_of::<DfWindowHandle>() == 4);
};

impl DfWindowHandle {
    /// Serializes this window handle into canonical 48-byte little-endian ABI layout.
    pub fn to_le_bytes(&self) -> [u8; 48] {
        let mut out = [0u8; 48];
        let fields = [
            self.window_id,
            self.layer_id,
            self.surface_vmo,
            self.event_channel,
            self.present_channel,
            self.gpu_device_id,
            self.width,
            self.height,
            self.stride_pixels,
            self.scale_milli,
            self.flags,
            self.form_factor,
        ];
        for (i, val) in fields.iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&val.to_le_bytes());
        }
        out
    }

    /// Deserializes a `DfWindowHandle` from 48 little-endian ABI bytes.
    pub fn from_le_bytes(bytes: &[u8]) -> Option<Self> {
        if bytes.len() < 48 {
            return None;
        }
        let read = |idx: usize| -> u32 {
            let off = idx * 4;
            u32::from_le_bytes([bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]])
        };
        Some(Self {
            window_id: read(0),
            layer_id: read(1),
            surface_vmo: read(2),
            event_channel: read(3),
            present_channel: read(4),
            gpu_device_id: read(5),
            width: read(6),
            height: read(7),
            stride_pixels: read(8),
            scale_milli: read(9),
            flags: read(10),
            form_factor: read(11),
        })
    }

    /// Resolves the hardware-determined `FormFactor`.
    pub fn resolved_form_factor(&self) -> FormFactor {
        FormFactor::from_abi(self.form_factor)
    }

    /// Returns whether the window handle has valid non-zero geometry and backing handles.
    pub fn is_valid(&self) -> bool {
        self.window_id != 0
            && self.width > 0
            && self.height > 0
            && self.stride_pixels >= self.width
            && self.scale_milli > 0
    }
}

/// Hardware form factor bound at boot time from `/config/devices.toml`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FormFactor {
    Desktop,
    Tablet,
    Phone,
}

impl FormFactor {
    pub const fn from_abi(raw: u32) -> Self {
        match raw {
            FORM_FACTOR_TABLET => Self::Tablet,
            FORM_FACTOR_PHONE => Self::Phone,
            _ => Self::Desktop,
        }
    }

    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Desktop => "desktop",
            Self::Tablet => "tablet",
            Self::Phone => "phone",
        }
    }
}

/// Rendering engine attached to the VS Code workbench surface.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebViewEngine {
    /// Reuses DinoForge Firefox's Gecko + WebRender-on-Loom retained layer pipeline.
    GeckoWebRenderLoom,
}

/// Loopback WebView session binding VS Code's TypeScript workbench to Gecko+WebRender-on-Loom.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebViewBinding {
    pub engine: WebViewEngine,
    pub loopback_port: u16,
    pub workbench_url: String,
    pub ipc_token: String,
    pub ready: bool,
}

impl WebViewBinding {
    pub fn new_gecko_loopback(port: u16, ipc_token: impl Into<String>) -> Self {
        let token = ipc_token.into();
        let workbench_url = format!("http://127.0.0.1:{port}/vscode-workbench/index.html");
        Self {
            engine: WebViewEngine::GeckoWebRenderLoom,
            loopback_port: port,
            workbench_url,
            ipc_token: token,
            ready: false,
        }
    }

    /// Returns the authenticated loopback launch URL carrying the per-session cryptographic token.
    pub fn authenticated_url(&self) -> String {
        format!("http://127.0.0.1:{}/?tkn={}", self.loopback_port, self.ipc_token)
    }
}

/// Accumulated dirty tile rectangle for zero-copy partial scanout (`GFX_OP_COMPOSITE_FLUSH`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DamageRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

impl DamageRect {
    pub fn union(self, other: Self) -> Self {
        let x0 = self.x.min(other.x);
        let y0 = self.y.min(other.y);
        let x1 = (self.x.saturating_add(self.width)).max(other.x.saturating_add(other.width));
        let y1 = (self.y.saturating_add(self.height)).max(other.y.saturating_add(other.height));
        Self {
            x: x0,
            y: y0,
            width: x1.saturating_sub(x0),
            height: y1.saturating_sub(y0),
        }
    }
}

/// Focused text-input bounding box (e.g., Monaco cursor line, Quick Open, Terminal prompt).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InputRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

/// Manages physical keyboard OSK suppression and iOS/Android-style keyboard avoidance.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OskAvoidanceState {
    pub hw_keyboard_present: bool,
    pub osk_visible: bool,
    pub osk_height_px: u32,
    pub focused_input: Option<InputRect>,
    pub viewport_shift_y: u32,
    pub margin_px: u32,
}

impl OskAvoidanceState {
    pub const fn new() -> Self {
        Self {
            hw_keyboard_present: false,
            osk_visible: false,
            osk_height_px: 0,
            focused_input: None,
            viewport_shift_y: 0,
            margin_px: 16,
        }
    }

    /// Recomputes `viewport_shift_y` so `focused_input` stays strictly above the OSK.
    pub fn recompute(&mut self, window_height: u32) {
        if !self.osk_visible || self.hw_keyboard_present || self.osk_height_px == 0 {
            self.viewport_shift_y = 0;
            return;
        }
        let keyboard_top = window_height.saturating_sub(self.osk_height_px);
        if let Some(rect) = self.focused_input {
            let input_bottom = rect
                .y
                .saturating_add(rect.height)
                .saturating_add(self.margin_px);
            if input_bottom > keyboard_top {
                self.viewport_shift_y = input_bottom.saturating_sub(keyboard_top);
            } else {
                self.viewport_shift_y = 0;
            }
        } else {
            self.viewport_shift_y = 0;
        }
    }
}

impl Default for OskAvoidanceState {
    fn default() -> Self {
        Self::new()
    }
}

/// Errors produced by `WindowHost` operations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WindowHostError {
    InvalidHandle,
    WindowClosed,
    InvalidDimensions,
    MalformedJsonRpc(String),
    UnknownMethod(String),
}

/// Lightweight JSON-RPC 2.0 message used between VS Code workbench and `dinoforge-vscode-host`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonRpcMessage {
    pub id: Option<u64>,
    pub method: Option<String>,
    pub params: String,
    pub result: Option<String>,
    pub error: Option<String>,
}

impl JsonRpcMessage {
    /// Parses a flat or nested JSON-RPC 2.0 request object (`{"jsonrpc":"2.0","id":1,"method":"...","params":{...}}`).
    pub fn parse_request(raw: &str) -> Result<Self, WindowHostError> {
        let trimmed = raw.trim();
        if !trimmed.starts_with('{') || !trimmed.ends_with('}') {
            return Err(WindowHostError::MalformedJsonRpc(
                "expected JSON object".to_string(),
            ));
        }
        let method = extract_json_string(trimmed, "method").ok_or_else(|| {
            WindowHostError::MalformedJsonRpc("missing 'method' field".to_string())
        })?;
        let id = extract_json_u64(trimmed, "id");
        let params = extract_json_object_raw(trimmed, "params").unwrap_or_else(|| "{}".to_string());
        Ok(Self {
            id,
            method: Some(method),
            params,
            result: None,
            error: None,
        })
    }

    /// Formats a JSON-RPC 2.0 success response payload.
    pub fn response_ok(id: Option<u64>, result_json: String) -> Self {
        Self {
            id,
            method: None,
            params: String::new(),
            result: Some(result_json),
            error: None,
        }
    }

    /// Formats a JSON-RPC 2.0 error response payload.
    pub fn response_err(id: Option<u64>, code: i32, message: &str) -> Self {
        Self {
            id,
            method: None,
            params: String::new(),
            result: None,
            error: Some(format!(
                "{{\"code\":{code},\"message\":\"{}\"}}",
                escape_json(message)
            )),
        }
    }

    /// Serializes this message as compact JSON-RPC 2.0 text.
    pub fn to_json(&self) -> String {
        let id_part = match self.id {
            Some(id) => format!(",\"id\":{id}"),
            None => String::new(),
        };
        if let Some(ref res) = self.result {
            format!("{{\"jsonrpc\":\"2.0\"{id_part},\"result\":{res}}}")
        } else if let Some(ref err) = self.error {
            format!("{{\"jsonrpc\":\"2.0\"{id_part},\"error\":{err}}}")
        } else {
            let method = self.method.as_deref().unwrap_or("");
            let params = if self.params.is_empty() {
                "{}"
            } else {
                &self.params
            };
            format!(
                "{{\"jsonrpc\":\"2.0\"{id_part},\"method\":\"{}\",\"params\":{params}}}",
                escape_json(method)
            )
        }
    }

    /// Wraps this JSON-RPC payload with standard `Content-Length` wire framing.
    pub fn to_framed_bytes(&self) -> Vec<u8> {
        let body = self.to_json();
        format!("Content-Length: {}\r\n\r\n{}", body.len(), body).into_bytes()
    }
}

/// Native DinoForgeOS host window owning a `DfWindowHandle`, Gecko/Loom WebView binding,
/// OSK avoidance state, damage tracking, and workbench JSON-RPC dispatcher.
pub struct WindowHost {
    handle: DfWindowHandle,
    title: String,
    webview: Option<WebViewBinding>,
    osk: OskAvoidanceState,
    damage: Option<DamageRect>,
    frames_presented: u64,
    outbound_events: Vec<JsonRpcMessage>,
    clipboard_text: String,
    closed: bool,
}

impl WindowHost {
    /// Creates a new `WindowHost` bound to a live (or mock-mode) `DfWindowHandle`.
    pub fn new(handle: DfWindowHandle, title: impl Into<String>) -> Result<Self, WindowHostError> {
        if !handle.is_valid() {
            return Err(WindowHostError::InvalidHandle);
        }
        let mut osk = OskAvoidanceState::new();
        osk.hw_keyboard_present = (handle.flags & WINDOW_FLAG_HW_KEYBOARD_ATTACHED) != 0;
        osk.osk_visible = !osk.hw_keyboard_present && (handle.flags & WINDOW_FLAG_OSK_VISIBLE) != 0;
        Ok(Self {
            handle,
            title: title.into(),
            webview: None,
            osk,
            damage: Some(DamageRect {
                x: 0,
                y: 0,
                width: handle.width,
                height: handle.height,
            }),
            frames_presented: 0,
            outbound_events: Vec::new(),
            clipboard_text: String::new(),
            closed: false,
        })
    }

    pub fn handle(&self) -> DfWindowHandle {
        self.handle
    }

    pub fn title(&self) -> &str {
        &self.title
    }

    pub fn form_factor(&self) -> FormFactor {
        self.handle.resolved_form_factor()
    }

    pub fn webview(&self) -> Option<&WebViewBinding> {
        self.webview.as_ref()
    }

    pub fn osk_state(&self) -> OskAvoidanceState {
        self.osk
    }

    pub fn frames_presented(&self) -> u64 {
        self.frames_presented
    }

    pub fn pending_damage(&self) -> Option<DamageRect> {
        self.damage
    }

    pub fn is_closed(&self) -> bool {
        self.closed
    }

    /// Attaches the VS Code workbench over loopback IPC to Gecko+WebRender-on-Loom.
    pub fn attach_gecko_webview(
        &mut self,
        loopback_port: u16,
        ipc_token: impl Into<String>,
    ) -> Result<&WebViewBinding, WindowHostError> {
        self.ensure_open()?;
        self.webview = Some(WebViewBinding::new_gecko_loopback(loopback_port, ipc_token));
        Ok(self.webview.as_ref().expect("just assigned"))
    }

    /// Resizes the backing `DfWindowHandle` surface and recomputes OSK avoidance + full damage.
    pub fn resize(&mut self, width: u32, height: u32) -> Result<(), WindowHostError> {
        self.ensure_open()?;
        if width == 0 || height == 0 {
            return Err(WindowHostError::InvalidDimensions);
        }
        self.handle.width = width;
        self.handle.height = height;
        self.handle.stride_pixels = width;
        self.osk.recompute(height);
        self.mark_damage(0, 0, width, height);
        self.push_notification(
            "vscode:host.didResize",
            format!(
                "{{\"width\":{width},\"height\":{height},\"scaleMilli\":{},\"viewportShiftY\":{}}}",
                self.handle.scale_milli, self.osk.viewport_shift_y
            ),
        );
        Ok(())
    }

    /// Updates focus state and notifies the workbench.
    pub fn set_focused(&mut self, focused: bool) -> Result<(), WindowHostError> {
        self.ensure_open()?;
        if focused {
            self.handle.flags |= WINDOW_FLAG_FOCUSED;
        } else {
            self.handle.flags &= !WINDOW_FLAG_FOCUSED;
        }
        self.push_notification(
            "vscode:host.focusChanged",
            format!("{{\"focused\":{focused}}}"),
        );
        Ok(())
    }

    /// Records hardware HID keyboard activity and automatically suppresses the software OSK.
    pub fn set_hardware_keyboard_present(&mut self, present: bool) -> Result<(), WindowHostError> {
        self.ensure_open()?;
        self.osk.hw_keyboard_present = present;
        if present {
            self.handle.flags |= WINDOW_FLAG_HW_KEYBOARD_ATTACHED;
            self.osk.osk_visible = false;
            self.osk.osk_height_px = 0;
            self.handle.flags &= !WINDOW_FLAG_OSK_VISIBLE;
        } else {
            self.handle.flags &= !WINDOW_FLAG_HW_KEYBOARD_ATTACHED;
        }
        self.osk.recompute(self.handle.height);
        Ok(())
    }

    /// Requests showing the software OSK (ignored automatically when a physical keyboard is attached).
    pub fn show_osk(
        &mut self,
        osk_height_px: u32,
        focused_input: Option<InputRect>,
    ) -> Result<bool, WindowHostError> {
        self.ensure_open()?;
        self.osk.focused_input = focused_input;
        if self.osk.hw_keyboard_present {
            self.osk.osk_visible = false;
            self.osk.osk_height_px = 0;
            self.handle.flags &= !WINDOW_FLAG_OSK_VISIBLE;
            self.osk.recompute(self.handle.height);
            return Ok(false);
        }
        self.osk.osk_visible = true;
        self.osk.osk_height_px = osk_height_px;
        self.handle.flags |= WINDOW_FLAG_OSK_VISIBLE;
        self.osk.recompute(self.handle.height);
        self.push_notification(
            "vscode:host.oskAvoidance",
            format!(
                "{{\"visible\":true,\"oskHeight\":{osk_height_px},\"viewportShiftY\":{}}}",
                self.osk.viewport_shift_y
            ),
        );
        Ok(true)
    }

    /// Explicit `Hide` OSK dismissal (always available via the OSK's dedicated Hide key).
    pub fn hide_osk(&mut self) -> Result<(), WindowHostError> {
        self.ensure_open()?;
        self.osk.osk_visible = false;
        self.osk.osk_height_px = 0;
        self.handle.flags &= !WINDOW_FLAG_OSK_VISIBLE;
        self.osk.recompute(self.handle.height);
        self.push_notification(
            "vscode:host.oskAvoidance",
            "{\"visible\":false,\"oskHeight\":0,\"viewportShiftY\":0}".to_string(),
        );
        Ok(())
    }

    /// Updates the currently focused editor/input rect and recalculates OSK avoidance offset.
    pub fn update_focused_input(&mut self, rect: InputRect) -> Result<u32, WindowHostError> {
        self.ensure_open()?;
        self.osk.focused_input = Some(rect);
        self.osk.recompute(self.handle.height);
        Ok(self.osk.viewport_shift_y)
    }

    /// Accumulates a dirty region for partial Loom compositor flush.
    pub fn mark_damage(&mut self, x: u32, y: u32, width: u32, height: u32) {
        if width == 0 || height == 0 {
            return;
        }
        let clamped_x = x.min(self.handle.width);
        let clamped_y = y.min(self.handle.height);
        let clamped_w = width.min(self.handle.width.saturating_sub(clamped_x));
        let clamped_h = height.min(self.handle.height.saturating_sub(clamped_y));
        if clamped_w == 0 || clamped_h == 0 {
            return;
        }
        let rect = DamageRect {
            x: clamped_x,
            y: clamped_y,
            width: clamped_w,
            height: clamped_h,
        };
        self.damage = Some(match self.damage {
            Some(prev) => prev.union(rect),
            None => rect,
        });
    }

    /// Flushes accumulated damage to the DinoForgeOS `present_channel` / Loom compositor.
    pub fn present_frame(&mut self) -> Result<Option<DamageRect>, WindowHostError> {
        self.ensure_open()?;
        let flushed = self.damage.take();
        if flushed.is_some() {
            self.frames_presented = self.frames_presented.saturating_add(1);
        }
        Ok(flushed)
    }

    /// Dispatches an incoming JSON-RPC 2.0 IPC message from the VS Code workbench.
    pub fn dispatch_ipc(&mut self, raw_json: &str) -> Result<JsonRpcMessage, WindowHostError> {
        self.ensure_open()?;
        let req = JsonRpcMessage::parse_request(raw_json)?;
        let method = req.method.as_deref().unwrap_or("");
        match method {
            "vscode:window.getHandle" => {
                let res = format!(
                    "{{\"windowId\":{},\"layerId\":{},\"surfaceVmo\":{},\"width\":{},\"height\":{},\"scaleMilli\":{},\"formFactor\":\"{}\"}}",
                    self.handle.window_id,
                    self.handle.layer_id,
                    self.handle.surface_vmo,
                    self.handle.width,
                    self.handle.height,
                    self.handle.scale_milli,
                    self.form_factor().as_str()
                );
                Ok(JsonRpcMessage::response_ok(req.id, res))
            }
            "vscode:window.setTitle" => {
                if let Some(title) = extract_json_string(&req.params, "title") {
                    self.title = title;
                }
                Ok(JsonRpcMessage::response_ok(req.id, "{\"ok\":true}".to_string()))
            }
            "vscode:window.resize" => {
                let w = extract_json_u64(&req.params, "width").unwrap_or(0) as u32;
                let h = extract_json_u64(&req.params, "height").unwrap_or(0) as u32;
                self.resize(w, h)?;
                Ok(JsonRpcMessage::response_ok(
                    req.id,
                    format!("{{\"width\":{w},\"height\":{h}}}"),
                ))
            }
            "vscode:window.focus" => {
                self.set_focused(true)?;
                Ok(JsonRpcMessage::response_ok(
                    req.id,
                    "{\"focused\":true}".to_string(),
                ))
            }
            "vscode:window.blur" => {
                self.set_focused(false)?;
                Ok(JsonRpcMessage::response_ok(
                    req.id,
                    "{\"focused\":false}".to_string(),
                ))
            }
            "vscode:window.oskHide" => {
                self.hide_osk()?;
                Ok(JsonRpcMessage::response_ok(
                    req.id,
                    "{\"oskVisible\":false}".to_string(),
                ))
            }
            "vscode:webview.markDamage" => {
                let x = extract_json_u64(&req.params, "x").unwrap_or(0) as u32;
                let y = extract_json_u64(&req.params, "y").unwrap_or(0) as u32;
                let w = extract_json_u64(&req.params, "width").unwrap_or(0) as u32;
                let h = extract_json_u64(&req.params, "height").unwrap_or(0) as u32;
                self.mark_damage(x, y, w, h);
                Ok(JsonRpcMessage::response_ok(req.id, "{\"ok\":true}".to_string()))
            }
            "vscode:webview.present" => {
                let flushed = self.present_frame()?;
                let has_damage = flushed.is_some();
                Ok(JsonRpcMessage::response_ok(
                    req.id,
                    format!(
                        "{{\"presented\":{has_damage},\"framesPresented\":{}}}",
                        self.frames_presented
                    ),
                ))
            }
            "vscode:workbench.ready" => {
                if let Some(ref mut wv) = self.webview {
                    wv.ready = true;
                }
                Ok(JsonRpcMessage::response_ok(
                    req.id,
                    "{\"engine\":\"gecko-webrender-loom\",\"ready\":true}".to_string(),
                ))
            }
            "vscode:clipboard.writeText" => {
                let text = extract_json_string(&req.params, "text").unwrap_or_default();
                self.clipboard_text = text.clone();
                self.push_notification(
                    "vscode:host.clipboardChanged",
                    format!("{{\"bytes\":{}}}", text.len()),
                );
                Ok(JsonRpcMessage::response_ok(req.id, "{\"ok\":true}".to_string()))
            }
            "vscode:clipboard.readText" => {
                Ok(JsonRpcMessage::response_ok(
                    req.id,
                    format!("{{\"text\":\"{}\"}}", escape_json(&self.clipboard_text)),
                ))
            }
            "vscode:file.requestOpen" | "vscode:file.requestSave" => {
                let path = extract_json_string(&req.params, "path").unwrap_or_default();
                self.push_notification(
                    "vscode:host.fileHook",
                    format!("{{\"op\":\"{}\",\"path\":\"{}\"}}", escape_json(method), escape_json(&path)),
                );
                Ok(JsonRpcMessage::response_ok(req.id, "{\"ok\":true}".to_string()))
            }
            "vscode:exthost.ping" => {
                Ok(JsonRpcMessage::response_ok(
                    req.id,
                    "{\"pong\":true,\"engine\":\"gecko-webrender-loom\"}".to_string(),
                ))
            }
            other => Ok(JsonRpcMessage::response_err(
                req.id,
                -32601,
                &format!("unknown method: {other}"),
            )),
        }
    }

    /// Drains queued host-to-workbench JSON-RPC notifications.
    pub fn drain_outbound_events(&mut self) -> Vec<JsonRpcMessage> {
        core::mem::take(&mut self.outbound_events)
    }

    /// Closes the window host, clearing visibility and focus flags.
    pub fn close(&mut self) {
        self.closed = true;
        self.handle.flags &= !(WINDOW_FLAG_VISIBLE | WINDOW_FLAG_FOCUSED | WINDOW_FLAG_OSK_VISIBLE);
        self.damage = None;
    }

    fn ensure_open(&self) -> Result<(), WindowHostError> {
        if self.closed {
            Err(WindowHostError::WindowClosed)
        } else {
            Ok(())
        }
    }

    fn push_notification(&mut self, method: &str, params: String) {
        self.outbound_events.push(JsonRpcMessage {
            id: None,
            method: Some(method.to_string()),
            params,
            result: None,
            error: None,
        });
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

fn find_json_field<'a>(json: &'a str, key: &str) -> Option<&'a str> {
    let pattern = format!("\"{key}\"");
    let pos = json.find(&pattern)?;
    let rest = json[pos + pattern.len()..].trim_start();
    let after_colon = rest.strip_prefix(':')?.trim_start();
    Some(after_colon)
}

fn extract_json_string(json: &str, key: &str) -> Option<String> {
    let val = find_json_field(json, key)?;
    let rest = val.strip_prefix('"')?;
    let mut out = String::new();
    let mut chars = rest.chars();
    while let Some(c) = chars.next() {
        match c {
            '"' => return Some(out),
            '\\' => {
                if let Some(esc) = chars.next() {
                    match esc {
                        '"' => out.push('"'),
                        '\\' => out.push('\\'),
                        'n' => out.push('\n'),
                        'r' => out.push('\r'),
                        't' => out.push('\t'),
                        other => out.push(other),
                    }
                }
            }
            other => out.push(other),
        }
    }
    None
}

fn extract_json_u64(json: &str, key: &str) -> Option<u64> {
    let val = find_json_field(json, key)?;
    let digits_len = val
        .bytes()
        .take_while(|b| b.is_ascii_digit())
        .count();
    if digits_len == 0 {
        return None;
    }
    val[..digits_len].parse::<u64>().ok()
}

fn extract_json_object_raw(json: &str, key: &str) -> Option<String> {
    let val = find_json_field(json, key)?;
    if !val.starts_with('{') {
        return None;
    }
    let mut depth = 0usize;
    let mut in_str = false;
    let mut escaped = false;
    for (idx, b) in val.bytes().enumerate() {
        if in_str {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_str = false;
            }
            continue;
        }
        match b {
            b'"' => in_str = true,
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some(val[..=idx].to_string());
                }
            }
            _ => {}
        }
    }
    None
}
