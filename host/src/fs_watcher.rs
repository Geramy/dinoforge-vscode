//! Native `DinoFS` workspace file-system watcher replacing `@parcel/watcher`.
//!
//! Tracks workspace directory trees using `DinoFS` file fingerprints (`size_bytes`, `crc32c`,
//! `mtime_ms`), applies ignore filters (`.git`, `target`, `node_modules`, plus custom rules),
//! and coalesces bursts of rapid edits with configurable debouncing before emitting clean
//! `Created` / `Modified` / `Deleted` events to VS Code's file service.

use alloc::collections::BTreeMap;
use alloc::string::{String, ToString};
use alloc::vec::Vec;

/// File-system change event kind reported to VS Code's workbench & Extension Host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WatchEventKind {
    Created,
    Modified,
    Deleted,
}

impl WatchEventKind {
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Created => "created",
            Self::Modified => "modified",
            Self::Deleted => "deleted",
        }
    }
}

/// Debounced workspace change event.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WatchEvent {
    pub path: String,
    pub kind: WatchEventKind,
    pub timestamp_ms: u64,
}

/// Lightweight metadata fingerprint mirroring `DinoFS` `FileStat { size_bytes, crc32c, kind }`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileFingerprint {
    pub size_bytes: u64,
    pub crc32c: u32,
    pub mtime_ms: u64,
    pub is_dir: bool,
}

impl FileFingerprint {
    pub const fn file(size_bytes: u64, crc32c: u32, mtime_ms: u64) -> Self {
        Self {
            size_bytes,
            crc32c,
            mtime_ms,
            is_dir: false,
        }
    }

    pub const fn dir(mtime_ms: u64) -> Self {
        Self {
            size_bytes: 0,
            crc32c: 0,
            mtime_ms,
            is_dir: true,
        }
    }
}

/// Configurable ignore filter excluding noisy VCS/build directories on `DinoFS`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IgnoreFilter {
    ignored_segments: Vec<String>,
    ignored_suffixes: Vec<String>,
}

impl IgnoreFilter {
    /// Standard VS Code / DinoForgeOS ignore defaults (`.git`, `target`, `node_modules`).
    pub fn default_workspace() -> Self {
        Self {
            ignored_segments: alloc::vec![
                ".git".to_string(),
                "target".to_string(),
                "node_modules".to_string(),
            ],
            ignored_suffixes: alloc::vec![".swp".to_string(), ".tmp".to_string()],
        }
    }

    pub fn add_segment(&mut self, segment: impl Into<String>) {
        let seg = segment.into();
        if !seg.is_empty() && !self.ignored_segments.iter().any(|s| s == &seg) {
            self.ignored_segments.push(seg);
        }
    }

    pub fn add_suffix(&mut self, suffix: impl Into<String>) {
        let suf = suffix.into();
        if !suf.is_empty() && !self.ignored_suffixes.iter().any(|s| s == &suf) {
            self.ignored_suffixes.push(suf);
        }
    }

    /// Returns `true` if `path` matches any ignored path component or file suffix.
    pub fn is_ignored(&self, path: &str) -> bool {
        let normalized = path.trim_matches('/');
        for segment in normalized.split('/') {
            if self.ignored_segments.iter().any(|ig| ig == segment) {
                return true;
            }
        }
        self.ignored_suffixes
            .iter()
            .any(|suf| normalized.ends_with(suf.as_str()))
    }
}

impl Default for IgnoreFilter {
    fn default() -> Self {
        Self::default_workspace()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PendingEvent {
    kind: WatchEventKind,
    last_updated_ms: u64,
}

/// Tracks a `DinoFS` workspace tree with ignore filtering and event debouncing/coalescing.
pub struct FsWatcher {
    root: String,
    debounce_ms: u64,
    filter: IgnoreFilter,
    tracked: BTreeMap<String, FileFingerprint>,
    pending: BTreeMap<String, PendingEvent>,
    initialized: bool,
}

impl FsWatcher {
    pub fn new(root: impl Into<String>, debounce_ms: u64) -> Self {
        Self {
            root: normalize_root(root.into()),
            debounce_ms,
            filter: IgnoreFilter::default_workspace(),
            tracked: BTreeMap::new(),
            pending: BTreeMap::new(),
            initialized: false,
        }
    }

    pub fn root(&self) -> &str {
        &self.root
    }

    pub fn debounce_ms(&self) -> u64 {
        self.debounce_ms
    }

    pub fn filter_mut(&mut self) -> &mut IgnoreFilter {
        &mut self.filter
    }

    pub fn tracked_count(&self) -> usize {
        self.tracked.len()
    }

    pub fn pending_count(&self) -> usize {
        self.pending.len()
    }

    /// Seeds the watcher with the initial `DinoFS` tree snapshot without emitting creation storms.
    pub fn seed_snapshot<I>(&mut self, entries: I)
    where
        I: IntoIterator<Item = (String, FileFingerprint)>,
    {
        self.tracked.clear();
        self.pending.clear();
        for (raw_path, fp) in entries {
            let path = self.canonicalize_path(&raw_path);
            if self.is_in_scope(&path) && !self.filter.is_ignored(&path) {
                self.tracked.insert(path, fp);
            }
        }
        self.initialized = true;
    }

    /// Diffs a new `DinoFS` tree snapshot against the tracked state and queues debounced events.
    pub fn ingest_snapshot<I>(&mut self, entries: I, now_ms: u64)
    where
        I: IntoIterator<Item = (String, FileFingerprint)>,
    {
        let mut next_tree = BTreeMap::new();
        for (raw_path, fp) in entries {
            let path = self.canonicalize_path(&raw_path);
            if self.is_in_scope(&path) && !self.filter.is_ignored(&path) {
                next_tree.insert(path, fp);
            }
        }

        if !self.initialized {
            self.tracked = next_tree;
            self.initialized = true;
            return;
        }

        // Detect Created and Modified entries.
        for (path, next_fp) in &next_tree {
            match self.tracked.get(path) {
                None => self.queue_event(path.clone(), WatchEventKind::Created, now_ms),
                Some(prev_fp) if prev_fp != next_fp => {
                    self.queue_event(path.clone(), WatchEventKind::Modified, now_ms);
                }
                Some(_) => {}
            }
        }

        // Detect Deleted entries.
        let removed: Vec<String> = self
            .tracked
            .keys()
            .filter(|k| !next_tree.contains_key(*k))
            .cloned()
            .collect();
        for path in removed {
            self.queue_event(path, WatchEventKind::Deleted, now_ms);
        }

        self.tracked = next_tree;
    }

    /// Applies an incremental single-file notification from `DinoFS` (`None` = deleted).
    pub fn notify_path(&mut self, raw_path: &str, fp: Option<FileFingerprint>, now_ms: u64) {
        let path = self.canonicalize_path(raw_path);
        if !self.is_in_scope(&path) || self.filter.is_ignored(&path) {
            return;
        }
        self.initialized = true;
        match (self.tracked.get(&path).copied(), fp) {
            (None, Some(new_fp)) => {
                self.tracked.insert(path.clone(), new_fp);
                self.queue_event(path, WatchEventKind::Created, now_ms);
            }
            (Some(old_fp), Some(new_fp)) => {
                if old_fp != new_fp {
                    self.tracked.insert(path.clone(), new_fp);
                    self.queue_event(path, WatchEventKind::Modified, now_ms);
                }
            }
            (Some(_), None) => {
                self.tracked.remove(&path);
                self.queue_event(path, WatchEventKind::Deleted, now_ms);
            }
            (None, None) => {}
        }
    }

    /// Emits all pending events whose debounce window has elapsed by `now_ms`.
    pub fn flush_ready(&mut self, now_ms: u64) -> Vec<WatchEvent> {
        let ready_keys: Vec<String> = self
            .pending
            .iter()
            .filter(|(_, ev)| now_ms.saturating_sub(ev.last_updated_ms) >= self.debounce_ms)
            .map(|(k, _)| k.clone())
            .collect();
        let mut out = Vec::with_capacity(ready_keys.len());
        for key in ready_keys {
            if let Some(ev) = self.pending.remove(&key) {
                out.push(WatchEvent {
                    path: key,
                    kind: ev.kind,
                    timestamp_ms: ev.last_updated_ms,
                });
            }
        }
        out
    }

    /// Immediately flushes all pending events regardless of debounce timestamp.
    pub fn flush_all(&mut self) -> Vec<WatchEvent> {
        let pending = core::mem::take(&mut self.pending);
        pending
            .into_iter()
            .map(|(path, ev)| WatchEvent {
                path,
                kind: ev.kind,
                timestamp_ms: ev.last_updated_ms,
            })
            .collect()
    }

    fn queue_event(&mut self, path: String, kind: WatchEventKind, now_ms: u64) {
        let merged = match (self.pending.get(&path).map(|e| e.kind), kind) {
            (None, k) => Some(k),
            (Some(WatchEventKind::Created), WatchEventKind::Modified) => {
                Some(WatchEventKind::Created)
            }
            (Some(WatchEventKind::Created), WatchEventKind::Deleted) => None,
            (Some(WatchEventKind::Modified), WatchEventKind::Deleted) => {
                Some(WatchEventKind::Deleted)
            }
            (Some(WatchEventKind::Deleted), WatchEventKind::Created) => {
                Some(WatchEventKind::Modified)
            }
            (Some(_), k) => Some(k),
        };
        match merged {
            Some(final_kind) => {
                self.pending.insert(
                    path,
                    PendingEvent {
                        kind: final_kind,
                        last_updated_ms: now_ms,
                    },
                );
            }
            None => {
                self.pending.remove(&path);
            }
        }
    }

    fn canonicalize_path(&self, raw: &str) -> String {
        let trimmed = raw.trim();
        if trimmed.starts_with('/') {
            collapse_slashes(trimmed)
        } else if self.root == "/" {
            collapse_slashes(&alloc::format!("/{trimmed}"))
        } else {
            collapse_slashes(&alloc::format!("{}/{trimmed}", self.root))
        }
    }

    fn is_in_scope(&self, canonical_path: &str) -> bool {
        if self.root == "/" {
            return canonical_path.starts_with('/');
        }
        canonical_path == self.root
            || canonical_path
                .strip_prefix(&self.root)
                .is_some_and(|rest| rest.starts_with('/'))
    }
}

fn normalize_root(root: String) -> String {
    let collapsed = collapse_slashes(root.trim());
    if collapsed.len() > 1 {
        collapsed.trim_end_matches('/').to_string()
    } else if collapsed.is_empty() {
        "/".to_string()
    } else {
        collapsed
    }
}

fn collapse_slashes(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut prev_slash = false;
    for ch in input.chars() {
        if ch == '/' {
            if !prev_slash {
                out.push('/');
            }
            prev_slash = true;
        } else {
            out.push(ch);
            prev_slash = false;
        }
    }
    out
}
