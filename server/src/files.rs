//! Chat attachments, kept on local disk when `HIROBA_FILES` names a directory.
//! Unset, the server takes none.
//!
//! A file is uploaded first (`POST /files`) and attached after (`post_note`
//! with its id). Until then it is *pending*: an upload nobody attaches within
//! [`PENDING_TTL`] is deleted. Once attached it lives exactly as long as its
//! message — the server deletes it when the message goes.
//!
//! The directory holds one file per upload, named by its id, and nothing else
//! is known about it on disk: names, types and sizes live with the messages
//! (and, while pending, here in memory). At startup whatever no message
//! refers to is deleted, which is also what cleans up after a server without
//! `HIROBA_DB`, whose messages do not survive a restart.

use std::collections::HashMap;
use std::env;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use tracing::{info, warn};

use crate::protocol::FileInfo;

/// Largest file taken.
pub const MAX_FILE_BYTES: usize = 10 * 1024 * 1024;

/// Most files on one message.
pub const MAX_FILES_PER_NOTE: usize = 4;

/// How often lapsed uploads are deleted.
const SWEEP_EVERY: Duration = Duration::from_secs(60);

/// How long an upload waits to be attached.
const PENDING_TTL: Duration = Duration::from_secs(10 * 60);

/// Uploads one org may have waiting at once.
const MAX_PENDING_PER_ORG: usize = 32;

/// What one org's files may add up to unless `HIROBA_FILES_ORG_MB` says
/// otherwise. The files share a disk with the database, and a full disk stops
/// the server: this is what keeps one org from filling it.
const DEFAULT_ORG_MB: u64 = 1024;

const MAX_NAME_CHARS: usize = 120;
const FALLBACK_MIME: &str = "application/octet-stream";

/// Why an upload was refused.
#[derive(Debug)]
pub enum PutError {
    /// The org already has [`MAX_PENDING_PER_ORG`] uploads waiting.
    TooManyPending,
    /// The org's files would pass its quota.
    OrgFull,
    Io(std::io::Error),
}

struct Entry {
    org_id: String,
    info: FileInfo,
    /// When it was uploaded, until a message takes it.
    pending_since: Option<Instant>,
}

impl Entry {
    /// Nobody attached it in time: it is as good as deleted.
    fn lapsed(&self) -> bool {
        self.pending_since.is_some_and(|at| at.elapsed() >= PENDING_TTL)
    }
}

pub struct Files {
    dir: PathBuf,
    org_quota: u64,
    entries: Mutex<HashMap<String, Entry>>,
}

impl Files {
    /// The store `HIROBA_FILES` asks for, if it does. `attached` is every
    /// file a loaded message carries, with its org.
    pub fn from_env(attached: impl IntoIterator<Item = (String, FileInfo)>) -> Option<Arc<Self>> {
        let dir = PathBuf::from(env::var("HIROBA_FILES").ok()?);
        let org_mb = match env::var("HIROBA_FILES_ORG_MB") {
            Ok(raw) => raw
                .parse()
                .unwrap_or_else(|_| panic!("HIROBA_FILES_ORG_MB is not a number: {raw:?}")),
            Err(_) => DEFAULT_ORG_MB,
        };
        let files = Arc::new(Self::open(dir, org_mb * 1024 * 1024, attached));
        info!(dir = %files.dir.display(), org_mb, "attachments enabled");
        let sweeper = files.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(SWEEP_EVERY);
            loop {
                tick.tick().await;
                sweeper.sweep().await;
            }
        });
        Some(files)
    }

    /// Open `dir` (creating it) and delete the uploads in it that `attached`
    /// does not list. Only files named like our ids are touched, so a
    /// directory that holds something else too loses nothing. Panics when the
    /// directory cannot be used — better than finding out on the first upload.
    fn open(
        dir: PathBuf,
        org_quota: u64,
        attached: impl IntoIterator<Item = (String, FileInfo)>,
    ) -> Self {
        std::fs::create_dir_all(&dir)
            .unwrap_or_else(|e| panic!("cannot create files dir {}: {e}", dir.display()));
        let entries: HashMap<String, Entry> = attached
            .into_iter()
            .map(|(org_id, info)| {
                let entry = Entry {
                    org_id,
                    info,
                    pending_since: None,
                };
                (entry.info.id.clone(), entry)
            })
            .collect();
        let listing = std::fs::read_dir(&dir)
            .unwrap_or_else(|e| panic!("cannot read files dir {}: {e}", dir.display()));
        for item in listing {
            let item = item.expect("read files dir entry");
            let name = item.file_name();
            let Some(name) = name.to_str() else { continue };
            if is_id(name) && !entries.contains_key(name) {
                std::fs::remove_file(item.path()).expect("delete an unattached upload");
            }
        }
        Self {
            dir,
            org_quota,
            entries: Mutex::new(entries),
        }
    }

    /// Keep an upload for `org_id`, pending until a message takes it.
    pub async fn put(
        &self,
        org_id: &str,
        name: &str,
        mime: &str,
        bytes: &[u8],
    ) -> Result<FileInfo, PutError> {
        self.sweep().await;
        let info = FileInfo {
            id: new_id(),
            name: sanitize_name(name),
            mime: sanitize_mime(mime),
            size: bytes.len() as u64,
        };
        {
            let mut entries = self.entries.lock().expect("files lock");
            let mut pending = 0;
            let mut used = 0;
            for e in entries.values().filter(|e| e.org_id == org_id) {
                pending += usize::from(e.pending_since.is_some());
                used += e.info.size;
            }
            if pending >= MAX_PENDING_PER_ORG {
                return Err(PutError::TooManyPending);
            }
            if used + info.size > self.org_quota {
                return Err(PutError::OrgFull);
            }
            entries.insert(
                info.id.clone(),
                Entry {
                    org_id: org_id.to_string(),
                    info: info.clone(),
                    pending_since: Some(Instant::now()),
                },
            );
        }
        if let Err(e) = tokio::fs::write(self.dir.join(&info.id), bytes).await {
            self.remove(std::slice::from_ref(&info.id)).await;
            return Err(PutError::Io(e));
        }
        Ok(info)
    }

    /// Take `ids` for a message: each must be a pending upload of `org_id`,
    /// named once. All or nothing.
    pub fn claim(&self, org_id: &str, ids: &[String]) -> Option<Vec<FileInfo>> {
        let mut entries = self.entries.lock().expect("files lock");
        let distinct = ids.iter().enumerate().all(|(i, id)| !ids[..i].contains(id));
        let pending = ids.iter().all(|id| {
            entries
                .get(id)
                .is_some_and(|e| e.org_id == org_id && e.pending_since.is_some() && !e.lapsed())
        });
        if !distinct || !pending {
            return None;
        }
        Some(
            ids.iter()
                .map(|id| {
                    let entry = entries.get_mut(id).unwrap();
                    entry.pending_since = None;
                    entry.info.clone()
                })
                .collect(),
        )
    }

    /// The message that claimed `ids` was not posted after all: they wait
    /// again, from now.
    pub fn unclaim(&self, ids: &[String]) {
        let mut entries = self.entries.lock().expect("files lock");
        for id in ids {
            if let Some(entry) = entries.get_mut(id) {
                entry.pending_since = Some(Instant::now());
            }
        }
    }

    /// Delete `ids` — their message is gone.
    pub async fn remove(&self, ids: &[String]) {
        let gone: Vec<String> = {
            let mut entries = self.entries.lock().expect("files lock");
            ids.iter()
                .filter(|id| entries.remove(*id).is_some())
                .cloned()
                .collect()
        };
        for id in gone {
            if let Err(e) = tokio::fs::remove_file(self.dir.join(&id)).await {
                warn!(file = %id, error = %e, "could not delete an attachment");
            }
        }
    }

    /// A file and what it is, for `GET /files/{id}`.
    pub async fn read(&self, id: &str) -> Option<(FileInfo, Vec<u8>)> {
        // Looked up before the disk is touched: an id we never issued is
        // never made into a path.
        let info = {
            let entries = self.entries.lock().expect("files lock");
            let entry = entries.get(id).filter(|e| !e.lapsed())?;
            entry.info.clone()
        };
        match tokio::fs::read(self.dir.join(id)).await {
            Ok(bytes) => Some((info, bytes)),
            Err(e) => {
                warn!(file = %id, error = %e, "could not read an attachment");
                None
            }
        }
    }

    /// Delete the uploads nobody attached in time.
    async fn sweep(&self) {
        let lapsed: Vec<String> = self
            .entries
            .lock()
            .expect("files lock")
            .iter()
            .filter(|(_, e)| e.lapsed())
            .map(|(id, _)| id.clone())
            .collect();
        self.remove(&lapsed).await;
    }
}

/// May a browser show this type in place? Raster images only: anything a
/// browser would run (HTML, SVG) is handed over as a download instead.
pub fn is_inline_image(mime: &str) -> bool {
    matches!(mime, "image/png" | "image/jpeg" | "image/gif" | "image/webp")
}

/// 128 random bits in hex: the id is the only thing between a file and anyone
/// who asks for it.
fn new_id() -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("system randomness");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn is_id(name: &str) -> bool {
    name.len() == 32 && name.bytes().all(|b| b.is_ascii_hexdigit())
}

/// A file name as it is shown and offered for download: no path, no control
/// characters, at most [`MAX_NAME_CHARS`].
fn sanitize_name(name: &str) -> String {
    let name: String = name
        .chars()
        .map(|c| if c.is_control() || c == '/' || c == '\\' { '_' } else { c })
        .collect();
    let name: String = name.trim().chars().take(MAX_NAME_CHARS).collect();
    if name.is_empty() {
        "file".to_string()
    } else {
        name
    }
}

/// The `type/subtype` of a `Content-Type`, lowercased, without parameters;
/// [`FALLBACK_MIME`] when it is not one.
fn sanitize_mime(mime: &str) -> String {
    let essence = mime.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    let token = |s: &str| {
        !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"-+._".contains(&b))
    };
    match essence.split_once('/') {
        Some((kind, sub)) if essence.len() <= 100 && token(kind) && token(sub) => essence,
        _ => FALLBACK_MIME.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MB: u64 = 1024 * 1024;

    fn scratch_dir() -> PathBuf {
        env::temp_dir().join(format!("hiroba-files-test-{}", new_id()))
    }

    fn ids(files: &[FileInfo]) -> Vec<String> {
        files.iter().map(|f| f.id.clone()).collect()
    }

    #[tokio::test]
    async fn an_upload_is_claimed_once_and_only_by_its_org() {
        let files = Files::open(scratch_dir(), MB, []);
        let up = files.put("acme", "a.png", "image/png", b"png").await.unwrap();
        let id = vec![up.id.clone()];

        assert_eq!(files.claim("globex", &id), None, "another org's upload");
        assert_eq!(files.claim("acme", &[up.id.clone(), up.id.clone()]), None);
        assert_eq!(files.claim("acme", &id), Some(vec![up.clone()]));
        assert_eq!(files.claim("acme", &id), None, "already on a message");

        files.unclaim(&id);
        assert_eq!(files.claim("acme", &id), Some(vec![up.clone()]));
        assert_eq!(files.read(&up.id).await, Some((up, b"png".to_vec())));
    }

    #[tokio::test]
    async fn a_removed_file_is_gone_from_disk() {
        let dir = scratch_dir();
        let files = Files::open(dir.clone(), MB, []);
        let up = files.put("acme", "a.txt", "text/plain", b"hi").await.unwrap();
        assert!(dir.join(&up.id).exists());

        files.remove(&ids(std::slice::from_ref(&up))).await;
        assert!(!dir.join(&up.id).exists());
        assert_eq!(files.read(&up.id).await, None);
        assert_eq!(files.read("../etc/passwd").await, None);
    }

    #[tokio::test]
    async fn an_org_is_held_to_its_quota_and_its_pending_cap() {
        let files = Files::open(scratch_dir(), 10, []);
        files.put("acme", "a", "", &[0; 6]).await.unwrap();
        assert!(matches!(
            files.put("acme", "b", "", &[0; 6]).await,
            Err(PutError::OrgFull)
        ));
        files.put("globex", "b", "", &[0; 6]).await.expect("its own quota");

        let files = Files::open(scratch_dir(), MB, []);
        for _ in 0..MAX_PENDING_PER_ORG {
            files.put("acme", "a", "", b"x").await.unwrap();
        }
        assert!(matches!(
            files.put("acme", "a", "", b"x").await,
            Err(PutError::TooManyPending)
        ));
    }

    #[tokio::test]
    async fn an_upload_nobody_attached_lapses() {
        let dir = scratch_dir();
        let files = Files::open(dir.clone(), MB, []);
        let old = files.put("acme", "old", "", b"x").await.unwrap();
        files
            .entries
            .lock()
            .unwrap()
            .get_mut(&old.id)
            .unwrap()
            .pending_since = Instant::now().checked_sub(PENDING_TTL);

        // Gone for everyone at once, and from the disk at the next sweep.
        assert_eq!(files.read(&old.id).await, None);
        assert_eq!(files.claim("acme", &ids(std::slice::from_ref(&old))), None);
        files.sweep().await;
        assert!(!dir.join(&old.id).exists());
    }

    #[tokio::test]
    async fn startup_keeps_what_messages_carry_and_nothing_else_of_ours() {
        let dir = scratch_dir();
        let files = Files::open(dir.clone(), MB, []);
        let kept = files.put("acme", "kept", "", b"x").await.unwrap();
        let orphan = files.put("acme", "orphan", "", b"x").await.unwrap();
        std::fs::write(dir.join("hiroba.db"), b"not ours").unwrap();

        let files = Files::open(dir.clone(), MB, [("acme".to_string(), kept.clone())]);
        assert!(files.read(&kept.id).await.is_some());
        assert!(!dir.join(&orphan.id).exists());
        assert!(dir.join("hiroba.db").exists());
    }

    #[test]
    fn names_and_types_are_shaped_on_the_way_in() {
        assert_eq!(sanitize_name(" ../a\\b\n.png "), ".._a_b_.png");
        assert_eq!(sanitize_name("  "), "file");
        assert_eq!(sanitize_name(&"あ".repeat(200)).chars().count(), MAX_NAME_CHARS);

        assert_eq!(sanitize_mime("Image/PNG; charset=x"), "image/png");
        assert_eq!(sanitize_mime("image/svg+xml"), "image/svg+xml");
        assert_eq!(sanitize_mime(""), FALLBACK_MIME);
        assert_eq!(sanitize_mime("text/html\r\nx: y"), FALLBACK_MIME);
        assert!(is_inline_image("image/png"));
        assert!(!is_inline_image("image/svg+xml"));
    }
}
