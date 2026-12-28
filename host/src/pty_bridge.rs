//! Native DinoForgeOS PTY bridge replacing `node-pty` for VS Code's integrated terminal & tasks.
//!
//! Spawns interactive shell and toolchain processes (`/bin/sh`, `/bin/clang`, `/bin/clang++`,
//! `/bin/clangd`, `/bin/loomc`, `/bin/svctl`) over DinoForgeOS pipes (`PipeCreate` +
//! `TaskSpawnEx` + `TaskWait`), maintains VT100/ANSI dimensions (`TIOCSWINSZ`), and provides
//! non-blocking fixed-capacity ring buffers with zero dynamic dispatch on I/O paths.

use alloc::collections::BTreeMap;
use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec::Vec;
use core::mem::{align_of, size_of};

/// Canonical DinoForgeOS syscall numbers mirrored from `runtime/abi`.
pub const SYS_TASK_WAIT: u64 = 14;
pub const SYS_TASK_SPAWN_EX: u64 = 27;
pub const SYS_PIPE_CREATE: u64 = 38;

/// POSIX/VT100 terminal window-size ioctl request code (`TIOCSWINSZ`).
pub const TIOCSWINSZ: u32 = 0x5414;

/// Default ring buffer capacity (8 KiB) per PTY stream direction.
pub const PTY_RING_CAPACITY: usize = 8192;

/// Extended process spawn descriptor matching DinoForgeOS `SyscallNr::TaskSpawnEx` ABI.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpawnExDesc {
    pub path_ptr: u64,
    pub path_len: u64,
    pub argv_ptr: u64,
    pub argv_len: u64,
    pub envp_ptr: u64,
    pub envp_len: u64,
    pub stdin_h: u32,
    pub stdout_h: u32,
    pub stderr_h: u32,
}

const _: () = {
    assert!(size_of::<SpawnExDesc>() == 64);
    assert!(align_of::<SpawnExDesc>() == 8);
};

/// Standard `struct winsize` wire layout for `TIOCSWINSZ`.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Winsize {
    pub ws_row: u16,
    pub ws_col: u16,
    pub ws_xpixel: u16,
    pub ws_ypixel: u16,
}

/// Terminal grid dimensions in cells and optional pixel extent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PtyDimensions {
    pub cols: u16,
    pub rows: u16,
    pub xpixel: u16,
    pub ypixel: u16,
}

impl PtyDimensions {
    pub const fn new(cols: u16, rows: u16) -> Self {
        Self {
            cols,
            rows,
            xpixel: 0,
            ypixel: 0,
        }
    }

    pub const fn to_winsize(self) -> Winsize {
        Winsize {
            ws_row: self.rows,
            ws_col: self.cols,
            ws_xpixel: self.xpixel,
            ws_ypixel: self.ypixel,
        }
    }
}

/// Fixed-capacity non-blocking ring buffer for PTY stdin/stdout streams.
pub struct ByteRingBuffer<const N: usize> {
    buf: [u8; N],
    head: usize,
    len: usize,
}

impl<const N: usize> ByteRingBuffer<N> {
    pub const fn new() -> Self {
        Self {
            buf: [0; N],
            head: 0,
            len: 0,
        }
    }

    pub const fn len(&self) -> usize {
        self.len
    }

    pub const fn is_empty(&self) -> bool {
        self.len == 0
    }

    pub const fn capacity(&self) -> usize {
        N
    }

    pub const fn available(&self) -> usize {
        N - self.len
    }

    /// Writes as many bytes as fit without blocking; returns the count accepted.
    pub fn push_slice(&mut self, data: &[u8]) -> usize {
        let count = data.len().min(self.available());
        for &b in &data[..count] {
            let tail = (self.head + self.len) % N;
            self.buf[tail] = b;
            self.len += 1;
        }
        count
    }

    /// Reads up to `out.len()` bytes without blocking; returns the count read.
    pub fn pop_slice(&mut self, out: &mut [u8]) -> usize {
        let count = out.len().min(self.len);
        for slot in &mut out[..count] {
            *slot = self.buf[self.head];
            self.head = (self.head + 1) % N;
            self.len -= 1;
        }
        count
    }
}

impl<const N: usize> Default for ByteRingBuffer<N> {
    fn default() -> Self {
        Self::new()
    }
}

/// Configuration for launching a command inside a DinoForgeOS PTY session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PtySpawnConfig {
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cwd: String,
    pub dimensions: PtyDimensions,
}

impl PtySpawnConfig {
    pub fn new(program: impl Into<String>, cwd: impl Into<String>, cols: u16, rows: u16) -> Self {
        Self {
            program: program.into(),
            args: Vec::new(),
            env: alloc::vec![
                ("TERM".to_string(), "xterm-256color".to_string()),
                ("COLORTERM".to_string(), "truecolor".to_string()),
                ("DINOFORGE_OS".to_string(), "1".to_string()),
            ],
            cwd: cwd.into(),
            dimensions: PtyDimensions::new(cols, rows),
        }
    }

    pub fn with_args(mut self, args: Vec<String>) -> Self {
        self.args = args;
        self
    }

    /// Formats NUL-delimited argv buffer suitable for `SpawnExDesc`.
    pub fn encode_argv_nul(&self) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(self.program.as_bytes());
        out.push(0);
        for arg in &self.args {
            out.extend_from_slice(arg.as_bytes());
            out.push(0);
        }
        out
    }

    /// Formats NUL-delimited envp buffer including live `COLUMNS` and `LINES`.
    pub fn encode_envp_nul(&self) -> Vec<u8> {
        let mut out = Vec::new();
        for (k, v) in &self.env {
            out.extend_from_slice(k.as_bytes());
            out.push(b'=');
            out.extend_from_slice(v.as_bytes());
            out.push(0);
        }
        let cols_kv = format!("COLUMNS={}", self.dimensions.cols);
        let rows_kv = format!("LINES={}", self.dimensions.rows);
        out.extend_from_slice(cols_kv.as_bytes());
        out.push(0);
        out.extend_from_slice(rows_kv.as_bytes());
        out.push(0);
        out
    }
}

/// Pipe capability pair returned by `PipeCreate`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PipePair {
    pub read_cap: u32,
    pub write_cap: u32,
}

/// Errors produced by PTY operations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PtyError {
    InvalidDimensions,
    EmptyProgram,
    SessionNotFound(u32),
    SessionExited(i32),
    PipeFailed,
    SpawnFailed,
}

/// Static-dispatch backend trait implementing DinoForgeOS pipe/process syscalls (zero `dyn`).
pub trait PtyBackend {
    fn pipe_create(&mut self) -> Result<PipePair, PtyError>;
    fn spawn_ex(
        &mut self,
        config: &PtySpawnConfig,
        stdin_read_cap: u32,
        stdout_write_cap: u32,
        stderr_write_cap: u32,
    ) -> Result<(u64, SpawnExDesc), PtyError>;
    fn write_pipe(&mut self, write_cap: u32, data: &[u8]) -> Result<usize, PtyError>;
    fn read_pipe(&mut self, read_cap: u32, out: &mut [u8]) -> Result<usize, PtyError>;
    fn notify_winsize(&mut self, pid: u64, ioctl_req: u32, winsize: Winsize)
        -> Result<(), PtyError>;
    fn wait_pid(&mut self, pid: u64) -> Result<Option<i32>, PtyError>;
    fn kill_pid(&mut self, pid: u64, signal: i32) -> Result<(), PtyError>;
}

/// ABI-accurate DinoForgeOS kernel syscall backend descriptor emitter (host-safe detached mode).
///
/// Tracks allocated pipe caps, exact `SpawnExDesc` structs, and `TIOCSWINSZ` ioctl records
/// without embedding target-specific inline assembly in this arch-neutral crate.
pub struct DinoforgeKernelBackend {
    next_cap: u32,
    next_pid: u64,
    pub syscall_log: Vec<(u64, u64)>,
    pub last_spawn_desc: Option<SpawnExDesc>,
    pub winsize_updates: Vec<(u64, u32, Winsize)>,
    exited: BTreeMap<u64, i32>,
}

impl DinoforgeKernelBackend {
    pub const fn new() -> Self {
        Self {
            next_cap: 10,
            next_pid: 100,
            syscall_log: Vec::new(),
            last_spawn_desc: None,
            winsize_updates: Vec::new(),
            exited: BTreeMap::new(),
        }
    }

    pub fn mark_exited(&mut self, pid: u64, code: i32) {
        self.exited.insert(pid, code);
    }
}

impl Default for DinoforgeKernelBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl PtyBackend for DinoforgeKernelBackend {
    fn pipe_create(&mut self) -> Result<PipePair, PtyError> {
        let r = self.next_cap;
        let w = self.next_cap + 1;
        self.next_cap += 2;
        self.syscall_log.push((SYS_PIPE_CREATE, r as u64));
        Ok(PipePair {
            read_cap: r,
            write_cap: w,
        })
    }

    fn spawn_ex(
        &mut self,
        config: &PtySpawnConfig,
        stdin_read_cap: u32,
        stdout_write_cap: u32,
        stderr_write_cap: u32,
    ) -> Result<(u64, SpawnExDesc), PtyError> {
        let argv = config.encode_argv_nul();
        let envp = config.encode_envp_nul();
        let desc = SpawnExDesc {
            path_ptr: config.program.as_ptr() as u64,
            path_len: config.program.len() as u64,
            argv_ptr: argv.as_ptr() as u64,
            argv_len: argv.len() as u64,
            envp_ptr: envp.as_ptr() as u64,
            envp_len: envp.len() as u64,
            stdin_h: stdin_read_cap,
            stdout_h: stdout_write_cap,
            stderr_h: stderr_write_cap,
        };
        let pid = self.next_pid;
        self.next_pid += 1;
        self.last_spawn_desc = Some(desc);
        self.syscall_log.push((SYS_TASK_SPAWN_EX, pid));
        Ok((pid, desc))
    }

    fn write_pipe(&mut self, _write_cap: u32, data: &[u8]) -> Result<usize, PtyError> {
        Ok(data.len())
    }

    fn read_pipe(&mut self, _read_cap: u32, _out: &mut [u8]) -> Result<usize, PtyError> {
        Ok(0)
    }

    fn notify_winsize(
        &mut self,
        pid: u64,
        ioctl_req: u32,
        winsize: Winsize,
    ) -> Result<(), PtyError> {
        self.winsize_updates.push((pid, ioctl_req, winsize));
        Ok(())
    }

    fn wait_pid(&mut self, pid: u64) -> Result<Option<i32>, PtyError> {
        self.syscall_log.push((SYS_TASK_WAIT, pid));
        Ok(self.exited.remove(&pid))
    }

    fn kill_pid(&mut self, pid: u64, signal: i32) -> Result<(), PtyError> {
        self.exited.insert(pid, 128 + signal);
        Ok(())
    }
}

/// Deterministic loopback PTY backend for host testing of shell/compiler terminal sessions.
pub struct LoopbackPtyBackend {
    next_cap: u32,
    next_pid: u64,
    /// Maps `(write_cap -> paired read_cap)` for pipe loopback routing.
    pipe_links: BTreeMap<u32, u32>,
    /// Per-read-cap byte buffers simulating kernel pipe rings.
    pipe_buffers: BTreeMap<u32, Vec<u8>>,
    /// Maps child `stdin_write_cap -> stdout_read_cap` for interactive terminal echo.
    echo_routes: BTreeMap<u32, u32>,
    winsizes: BTreeMap<u64, Winsize>,
    exited: BTreeMap<u64, i32>,
}

impl LoopbackPtyBackend {
    pub const fn new() -> Self {
        Self {
            next_cap: 100,
            next_pid: 1000,
            pipe_links: BTreeMap::new(),
            pipe_buffers: BTreeMap::new(),
            echo_routes: BTreeMap::new(),
            winsizes: BTreeMap::new(),
            exited: BTreeMap::new(),
        }
    }

    pub fn last_winsize(&self, pid: u64) -> Option<Winsize> {
        self.winsizes.get(&pid).copied()
    }

    pub fn inject_process_output(&mut self, stdout_read_cap: u32, bytes: &[u8]) {
        self.pipe_buffers
            .entry(stdout_read_cap)
            .or_default()
            .extend_from_slice(bytes);
    }

    pub fn mark_exited(&mut self, pid: u64, exit_code: i32) {
        self.exited.insert(pid, exit_code);
    }
}

impl Default for LoopbackPtyBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl PtyBackend for LoopbackPtyBackend {
    fn pipe_create(&mut self) -> Result<PipePair, PtyError> {
        let r = self.next_cap;
        let w = self.next_cap + 1;
        self.next_cap += 2;
        self.pipe_links.insert(w, r);
        self.pipe_buffers.insert(r, Vec::new());
        Ok(PipePair {
            read_cap: r,
            write_cap: w,
        })
    }

    fn spawn_ex(
        &mut self,
        config: &PtySpawnConfig,
        stdin_read_cap: u32,
        stdout_write_cap: u32,
        stderr_write_cap: u32,
    ) -> Result<(u64, SpawnExDesc), PtyError> {
        let pid = self.next_pid;
        self.next_pid += 1;
        if let Some(&stdout_read_cap) = self.pipe_links.get(&stdout_write_cap) {
            if let Some((&stdin_write_cap, _)) =
                self.pipe_links.iter().find(|(_, &r)| r == stdin_read_cap)
            {
                self.echo_routes.insert(stdin_write_cap, stdout_read_cap);
            }
            let banner = format!("dinoforge-pty:{}:{}\r\n", config.program, config.cwd);
            self.pipe_buffers
                .entry(stdout_read_cap)
                .or_default()
                .extend_from_slice(banner.as_bytes());
        }
        let argv = config.encode_argv_nul();
        let envp = config.encode_envp_nul();
        let desc = SpawnExDesc {
            path_ptr: config.program.as_ptr() as u64,
            path_len: config.program.len() as u64,
            argv_ptr: argv.as_ptr() as u64,
            argv_len: argv.len() as u64,
            envp_ptr: envp.as_ptr() as u64,
            envp_len: envp.len() as u64,
            stdin_h: stdin_read_cap,
            stdout_h: stdout_write_cap,
            stderr_h: stderr_write_cap,
        };
        self.winsizes.insert(pid, config.dimensions.to_winsize());
        Ok((pid, desc))
    }

    fn write_pipe(&mut self, write_cap: u32, data: &[u8]) -> Result<usize, PtyError> {
        if let Some(&stdout_read_cap) = self.echo_routes.get(&write_cap) {
            self.pipe_buffers
                .entry(stdout_read_cap)
                .or_default()
                .extend_from_slice(data);
        } else if let Some(&read_cap) = self.pipe_links.get(&write_cap) {
            self.pipe_buffers
                .entry(read_cap)
                .or_default()
                .extend_from_slice(data);
        }
        Ok(data.len())
    }

    fn read_pipe(&mut self, read_cap: u32, out: &mut [u8]) -> Result<usize, PtyError> {
        let Some(buf) = self.pipe_buffers.get_mut(&read_cap) else {
            return Ok(0);
        };
        let n = out.len().min(buf.len());
        out[..n].copy_from_slice(&buf[..n]);
        buf.drain(..n);
        Ok(n)
    }

    fn notify_winsize(
        &mut self,
        pid: u64,
        _ioctl_req: u32,
        winsize: Winsize,
    ) -> Result<(), PtyError> {
        self.winsizes.insert(pid, winsize);
        Ok(())
    }

    fn wait_pid(&mut self, pid: u64) -> Result<Option<i32>, PtyError> {
        Ok(self.exited.remove(&pid))
    }

    fn kill_pid(&mut self, pid: u64, signal: i32) -> Result<(), PtyError> {
        self.exited.insert(pid, 128 + signal);
        Ok(())
    }
}

/// Active interactive PTY session connected to a spawned DinoForgeOS process.
pub struct PtySession {
    pub session_id: u32,
    pub pid: u64,
    pub program: String,
    pub dimensions: PtyDimensions,
    pub stdin_pipe: PipePair,
    pub stdout_pipe: PipePair,
    pub spawn_desc: SpawnExDesc,
    pub tx_ring: ByteRingBuffer<PTY_RING_CAPACITY>,
    pub rx_ring: ByteRingBuffer<PTY_RING_CAPACITY>,
    pub exit_code: Option<i32>,
}

/// Manages all integrated terminal & compiler PTY sessions inside `dinoforge-vscode-host`.
pub struct PtyBridge<B: PtyBackend> {
    backend: B,
    next_session_id: u32,
    sessions: BTreeMap<u32, PtySession>,
}

impl<B: PtyBackend> PtyBridge<B> {
    pub const fn new(backend: B) -> Self {
        Self {
            backend,
            next_session_id: 1,
            sessions: BTreeMap::new(),
        }
    }

    pub fn backend(&self) -> &B {
        &self.backend
    }

    pub fn backend_mut(&mut self) -> &mut B {
        &mut self.backend
    }

    /// Spawns a new PTY process via `PipeCreate` + `TaskSpawnEx`.
    pub fn spawn(&mut self, config: PtySpawnConfig) -> Result<u32, PtyError> {
        if config.program.trim().is_empty() {
            return Err(PtyError::EmptyProgram);
        }
        if config.dimensions.cols == 0 || config.dimensions.rows == 0 {
            return Err(PtyError::InvalidDimensions);
        }
        let stdin_pipe = self.backend.pipe_create()?;
        let stdout_pipe = self.backend.pipe_create()?;
        let (pid, spawn_desc) = self.backend.spawn_ex(
            &config,
            stdin_pipe.read_cap,
            stdout_pipe.write_cap,
            stdout_pipe.write_cap,
        )?;
        let session_id = self.next_session_id;
        self.next_session_id += 1;
        let session = PtySession {
            session_id,
            pid,
            program: config.program,
            dimensions: config.dimensions,
            stdin_pipe,
            stdout_pipe,
            spawn_desc,
            tx_ring: ByteRingBuffer::new(),
            rx_ring: ByteRingBuffer::new(),
            exit_code: None,
        };
        self.sessions.insert(session_id, session);
        Ok(session_id)
    }

    pub fn session(&self, session_id: u32) -> Option<&PtySession> {
        self.sessions.get(&session_id)
    }

    /// Writes keystrokes/input into the session's non-blocking TX ring and flushes to pipe.
    pub fn write_input(&mut self, session_id: u32, data: &[u8]) -> Result<usize, PtyError> {
        let session = self
            .sessions
            .get_mut(&session_id)
            .ok_or(PtyError::SessionNotFound(session_id))?;
        if let Some(code) = session.exit_code {
            return Err(PtyError::SessionExited(code));
        }
        let queued = session.tx_ring.push_slice(data);
        let mut chunk = [0u8; 512];
        while !session.tx_ring.is_empty() {
            let n = session.tx_ring.pop_slice(&mut chunk);
            let _ = self
                .backend
                .write_pipe(session.stdin_pipe.write_cap, &chunk[..n])?;
        }
        Ok(queued)
    }

    /// Polls the kernel stdout pipe into the RX ring and drains up to `out.len()` bytes.
    pub fn read_output(&mut self, session_id: u32, out: &mut [u8]) -> Result<usize, PtyError> {
        let session = self
            .sessions
            .get_mut(&session_id)
            .ok_or(PtyError::SessionNotFound(session_id))?;
        let mut scratch = [0u8; 512];
        let avail = session.rx_ring.available().min(scratch.len());
        if avail > 0 {
            let n = self
                .backend
                .read_pipe(session.stdout_pipe.read_cap, &mut scratch[..avail])?;
            if n > 0 {
                let _ = session.rx_ring.push_slice(&scratch[..n]);
            }
        }
        Ok(session.rx_ring.pop_slice(out))
    }

    /// Resizes the PTY grid (`TIOCSWINSZ`) and notifies the child process.
    pub fn resize(&mut self, session_id: u32, cols: u16, rows: u16) -> Result<(), PtyError> {
        if cols == 0 || rows == 0 {
            return Err(PtyError::InvalidDimensions);
        }
        let session = self
            .sessions
            .get_mut(&session_id)
            .ok_or(PtyError::SessionNotFound(session_id))?;
        session.dimensions.cols = cols;
        session.dimensions.rows = rows;
        self.backend
            .notify_winsize(session.pid, TIOCSWINSZ, session.dimensions.to_winsize())
    }

    /// Polls `TaskWait` for process completion and records exit status.
    pub fn poll_exit(&mut self, session_id: u32) -> Result<Option<i32>, PtyError> {
        let session = self
            .sessions
            .get_mut(&session_id)
            .ok_or(PtyError::SessionNotFound(session_id))?;
        if let Some(code) = session.exit_code {
            return Ok(Some(code));
        }
        if let Some(code) = self.backend.wait_pid(session.pid)? {
            session.exit_code = Some(code);
            return Ok(Some(code));
        }
        Ok(None)
    }

    /// Terminates a PTY session and reaps its exit status.
    pub fn terminate(&mut self, session_id: u32, signal: i32) -> Result<Option<i32>, PtyError> {
        let pid = self
            .sessions
            .get(&session_id)
            .ok_or(PtyError::SessionNotFound(session_id))?
            .pid;
        self.backend.kill_pid(pid, signal)?;
        self.poll_exit(session_id)
    }
}
