# Visual Studio Code for DinoForgeOS (`dinoforge-vscode`)

Native adaptation of upstream [`microsoft/vscode`](https://github.com/microsoft/vscode) for **DinoForgeOS** — engineered to live standalone at `https://github.com/Geramy/dinoforge-vscode`.

## Architecture Philosophy

We do **not** fork or rewrite VS Code's editor, workbench, Extension Host, or Language Server Protocol client, and we do **not** port bloated Chromium/Electron onto DinoForgeOS.

Instead, we keep upstream `microsoft/vscode` intact and replace only the thin OS-boundary layer with **`dinoforge-vscode-host`** (pure `#![no_std]` + `alloc` Rust, zero `dyn` dispatch on hot paths), reusing DinoForge Firefox's **Gecko + WebRender-on-Loom** engine directly on a native `DfWindowHandle`.

```mermaid
flowchart TD
    WB["Upstream VS Code Workbench (Monaco + Extension Host + LSP Client)"]
    EXT["Built-in Extension: extensions/dinoforge-dev (.loom + clangd + svctl)"]
    HOST["dinoforge-vscode-host (Thin Electron / Addon Replacement)"]
    WIN["window_host.rs (DfWindowHandle + Gecko/WebRender-on-Loom + OSK Avoidance)"]
    PTY["pty_bridge.rs (PipeCreate + TaskSpawnEx + TaskWait + TIOCSWINSZ)"]
    FSW["fs_watcher.rs (DinoFS Fingerprint Tree + Debounce + Ignore Filters)"]
    LSP["lsp_bridge.rs (clangd C++23 Sysroot + loomc Diagnostics Parser)"]
    OS["DinoForgeOS Kernel & Runtime (loom-ui, DinoFS, /bin/clangd, /bin/clang++, /bin/loomc, /bin/svctl)"]

    WB --> EXT
    WB --> HOST
    HOST --> WIN
    HOST --> PTY
    HOST --> FSW
    HOST --> LSP
    WIN --> OS
    PTY --> OS
    FSW --> OS
    LSP --> OS
```

## Repository Layout

```text
ports/vscode/
├── host/                       # Standalone Rust crate: dinoforge-vscode-host
│   ├── Cargo.toml              # Zero external path dependencies (CI-ready standalone)
│   ├── src/
│   │   ├── lib.rs              # Thin facade re-exporting public surface
│   │   ├── window_host.rs      # DfWindowHandle ABI, Gecko/Loom WebView, OSK avoidance, JSON-RPC IPC
│   │   ├── pty_bridge.rs       # node-pty replacement (PipeCreate + TaskSpawnEx + TaskWait + TIOCSWINSZ)
│   │   ├── fs_watcher.rs       # @parcel/watcher replacement for DinoFS with debouncing & ignore filters
│   │   └── lsp_bridge.rs       # clangd C/C++23 sysroot launcher & loomc LSP diagnostic parser
│   └── tests/
│       └── vscode_host_tests.rs
├── extensions/
│   └── dinoforge-dev/          # Built-in DinoForgeOS VS Code extension
│       ├── package.json        # .loom language, tasks, problem matchers, clangd defaults, commands
│       ├── language-configuration.json
│       ├── syntaxes/loom.tmLanguage.json
│       └── src/extension.ts    # loomc diagnostics, compile_commands.json generator, svctl status bar
├── patches/                    # Minimal upstream microsoft/vscode OS-boundary patches
│   ├── 0001-platform-dinoforge-os.patch
│   ├── 0002-terminal-dinoforge-pty.patch
│   ├── 0003-watcher-dinoforge-fs.patch
│   └── 0004-webview-gecko-loom-host.patch
├── scripts/
│   └── apply-to-vscode.sh      # Applies patches + installs extensions/dinoforge-dev/
├── app/
│   └── manifest.toml           # /apps/vscode manifest for loom-ui launcher & dock
└── .github/workflows/ci.yml    # Standalone CI validation workflow
```

## Supported DinoForgeOS Targets & Toolchains

- **C/C++23 (`clangd` + `/bin/clang++`)**: `--target=aarch64-unknown-dinoforge`, `--target=x86_64-unknown-dinoforge`, `--target=riscv64-unknown-dinoforge` with `/sdk/sysroot/include` and `/sdk/libdino/include`.
- **Loom Compute & Graphics Shaders (`/bin/loomc`)**:
  - `--target=rdna` (AMD Strix Halo `gfx1151` / RDNA 4 `gfx1201`)
  - `--target=agx` (Apple M4 / M5 Max AGX)
  - `--target=adreno` (Qualcomm Adreno 810 / 830)
  - `--target=maxwell` (NVIDIA Tegra X1 GM20B `sm_53`, Nintendo Switch)
- **Rust (`cargo`)**: Native host & target builds directly in the integrated DinoForgeOS terminal.
- **Form Factors**: Automatically adapts to `desktop`, `tablet`, and `phone` strictly from `DfWindowHandle::form_factor` (resolved from `/config/devices.toml` at boot), with automatic physical-keyboard OSK suppression and viewport keyboard avoidance.

## Quick Start

### 1. Run Host Crate Tests (Zero-Warning Policy)

```bash
RUSTFLAGS="-D warnings" cargo test --manifest-path host/Cargo.toml
```

### 2. Adapt an Upstream `microsoft/vscode` Checkout

```bash
git clone https://github.com/microsoft/vscode.git ../vscode-upstream
./scripts/apply-to-vscode.sh ../vscode-upstream
cd ../vscode-upstream
yarn && yarn compile
```

### 3. Install App Manifest on DinoForgeOS

Install `/apps/vscode/manifest.toml` from `app/manifest.toml` so `loom-ui` automatically displays **VS Code** in the launcher and dock with least-privilege permissions (`fs.workspace`, `ipc.window`, `process.spawn`, `net.loopback`).
