//! Optional persistence for the org registry + space catalogs (§7.5).
//!
//! Without `HIROBA_DB` the server is exactly as before: a single static binary
//! holding everything in memory (the DB-less self-host profile). With it, the
//! three durable things the signaling server owns survive a restart:
//!
//!   - which orgs exist (id + display name),
//!   - each org's space catalog (`create_space` results would otherwise vanish),
//!   - each space's chat messages (notes) and their reactions — the only
//!     user-authored content the server stores.
//!
//! Members, positions, presence, and proximity are connection-lifetime state by
//! design and are never written here.
//!
//! Bundled SQLite behind a mutex, same as `hiroba-auth`'s store and for the
//! same reason: writes happen only on org creation, `create_space`, note
//! changes and reactions — rare (both are rate-limited per member), a row or two,
//! sub-millisecond — so a pool or async wrapper would be overkill.

use std::path::Path;
use std::sync::Mutex;

use rusqlite::{params, Connection};

use crate::protocol::{
    meeting_room_for, Decor, FileInfo, Reaction, SpaceDescriptor, SpaceKind, TeamLayout, SPACE_CAPACITY,
};
use crate::state::DEFAULT_COLOR;

/// A message in a space's chat.
#[derive(Debug, Clone, PartialEq)]
pub struct Note {
    /// Unique within the org, monotonic: id order is posting order.
    pub id: u64,
    /// The author's token `sub`; None when the server runs without accounts.
    pub author_sub: Option<String>,
    pub author_name: String,
    /// The author's avatar colour when they posted, snapshotted like the name.
    pub author_color: String,
    pub text: String,
    /// Unix seconds.
    pub ts: u64,
    /// Who reacted with what, oldest first: `(reaction, reactor's sub)`, each
    /// pair at most once.
    pub reactions: Vec<(Reaction, String)>,
    /// What is attached, in the author's order. The bytes are in
    /// [`crate::files::Files`]; this is what says they exist.
    pub files: Vec<FileInfo>,
}

/// Everything needed to rebuild one org's in-memory state at startup.
pub struct OrgCatalog {
    pub org_id: String,
    pub org_name: String,
    pub decor: Option<Decor>,
    /// In `space_order` (insertion) order.
    pub spaces: Vec<SpaceDescriptor>,
    pub next_space_seq: u64,
    /// `(space_id, note)`, oldest first.
    pub notes: Vec<(String, Note)>,
}

pub struct Store {
    conn: Mutex<Connection>,
}

impl Store {
    /// Open (creating if needed) the SQLite file and ensure the schema.
    /// Panics on failure — a misconfigured `HIROBA_DB` should abort startup,
    /// not silently fall back to amnesia.
    pub fn open(path: &Path) -> Self {
        let conn = Connection::open(path)
            .unwrap_or_else(|e| panic!("cannot open db {}: {e}", path.display()));
        Self::init(conn)
    }

    /// In-memory store for tests.
    #[cfg(test)]
    pub fn open_in_memory() -> Self {
        Self::init(Connection::open_in_memory().expect("in-memory sqlite"))
    }

    fn init(conn: Connection) -> Self {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS orgs (
               id             TEXT PRIMARY KEY,
               name           TEXT NOT NULL,
               -- team{seq} allocation counter, NOT the space count: restored
               -- verbatim so ids are never reissued after a restart.
               next_space_seq INTEGER NOT NULL DEFAULT 1,
               decor          TEXT
             );
             CREATE TABLE IF NOT EXISTS spaces (
               org_id      TEXT NOT NULL REFERENCES orgs(id),
               space_id    TEXT NOT NULL,
               name        TEXT NOT NULL,
               kind        TEXT NOT NULL CHECK (kind IN ('lobby', 'team')),
               layout      TEXT,
               width       REAL NOT NULL,
               height      REAL NOT NULL,
               near_radius REAL NOT NULL,
               far_radius  REAL NOT NULL,
               tick_hz     INTEGER NOT NULL,
               capacity    INTEGER NOT NULL,
               ord         INTEGER NOT NULL,
               owner_sub   TEXT,
               locked      INTEGER NOT NULL DEFAULT 0,
               PRIMARY KEY (org_id, space_id)
             );
             CREATE TABLE IF NOT EXISTS notes (
               org_id      TEXT NOT NULL,
               space_id    TEXT NOT NULL,
               id          INTEGER NOT NULL,
               author_sub  TEXT,
               author_name TEXT NOT NULL,
               author_color TEXT NOT NULL,
               text        TEXT NOT NULL,
               ts          INTEGER NOT NULL,
               PRIMARY KEY (org_id, id),
               FOREIGN KEY (org_id, space_id) REFERENCES spaces(org_id, space_id)
             );
             -- A note's reactions go when it does.
             CREATE TABLE IF NOT EXISTS note_reactions (
               org_id  TEXT NOT NULL,
               note_id INTEGER NOT NULL,
               emoji   TEXT NOT NULL,
               sub     TEXT NOT NULL,
               PRIMARY KEY (org_id, note_id, emoji, sub),
               FOREIGN KEY (org_id, note_id) REFERENCES notes(org_id, id) ON DELETE CASCADE
             );
             -- So do its attachments (the rows; the bytes are on disk).
             CREATE TABLE IF NOT EXISTS note_files (
               org_id  TEXT NOT NULL,
               note_id INTEGER NOT NULL,
               ord     INTEGER NOT NULL,
               file_id TEXT NOT NULL,
               name    TEXT NOT NULL,
               mime    TEXT NOT NULL,
               size    INTEGER NOT NULL,
               PRIMARY KEY (org_id, note_id, ord),
               FOREIGN KEY (org_id, note_id) REFERENCES notes(org_id, id) ON DELETE CASCADE
             );",
        )
        .expect("apply schema");
        // Catalogs from before team layouts: add the column, and every
        // existing team space keeps the one floor it always had.
        let has_layout: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('spaces') WHERE name = 'layout'",
                [],
                |row| row.get(0),
            )
            .expect("inspect spaces schema");
        if !has_layout {
            conn.execute_batch(
                "ALTER TABLE spaces ADD COLUMN layout TEXT;
                 UPDATE spaces SET layout = 'meeting' WHERE kind = 'team';",
            )
            .expect("add spaces.layout");
        }
        // Catalogs from before locked spaces: every existing space is
        // unlocked and has no owner, as it never had one.
        let has_owner: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('spaces') WHERE name = 'owner_sub'",
                [],
                |row| row.get(0),
            )
            .expect("inspect spaces schema");
        if !has_owner {
            conn.execute_batch(
                "ALTER TABLE spaces ADD COLUMN owner_sub TEXT;
                 ALTER TABLE spaces ADD COLUMN locked INTEGER NOT NULL DEFAULT 0;",
            )
            .expect("add spaces.owner_sub and spaces.locked");
        }
        // Catalogs from when a space held 5: the capacity was never a choice,
        // so every space takes the current one.
        conn.execute("UPDATE spaces SET capacity = ?1", [SPACE_CAPACITY])
            .expect("raise spaces.capacity");
        // Notes from before they carried the author's colour: they show in
        // the default colour, as a client with no colour of its own would.
        let has_color: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('notes') WHERE name = 'author_color'",
                [],
                |row| row.get(0),
            )
            .expect("inspect notes schema");
        // Catalogs from before decorations: no org had any up.
        let has_decor: bool = conn
            .query_row(
                "SELECT COUNT(*) > 0 FROM pragma_table_info('orgs') WHERE name = 'decor'",
                [],
                |row| row.get(0),
            )
            .expect("inspect orgs schema");
        if !has_decor {
            conn.execute("ALTER TABLE orgs ADD COLUMN decor TEXT", [])
                .expect("add orgs.decor");
        }
        if !has_color {
            conn.execute(
                &format!("ALTER TABLE notes ADD COLUMN author_color TEXT NOT NULL DEFAULT '{DEFAULT_COLOR}'"),
                [],
            )
            .expect("add notes.author_color");
        }
        Self {
            conn: Mutex::new(conn),
        }
    }

    /// Load every persisted org with its space catalog. Called once at startup.
    pub fn load_all(&self) -> Vec<OrgCatalog> {
        let conn = self.conn.lock().expect("db lock");
        let mut orgs_stmt = conn
            .prepare("SELECT id, name, next_space_seq, decor FROM orgs ORDER BY id")
            .expect("prepare orgs");
        let mut spaces_stmt = conn
            .prepare(
                "SELECT space_id, name, kind, width, height, near_radius, far_radius,
                        tick_hz, capacity, layout, owner_sub, locked
                 FROM spaces WHERE org_id = ?1 ORDER BY ord",
            )
            .expect("prepare spaces");
        let mut notes_stmt = conn
            .prepare(
                "SELECT space_id, id, author_sub, author_name, author_color, text, ts
                 FROM notes WHERE org_id = ?1 ORDER BY id",
            )
            .expect("prepare notes");
        let mut reactions_stmt = conn
            .prepare(
                "SELECT emoji, sub FROM note_reactions
                 WHERE org_id = ?1 AND note_id = ?2 ORDER BY rowid",
            )
            .expect("prepare reactions");
        let mut files_stmt = conn
            .prepare(
                "SELECT file_id, name, mime, size FROM note_files
                 WHERE org_id = ?1 AND note_id = ?2 ORDER BY ord",
            )
            .expect("prepare files");

        let orgs: Vec<(String, String, u64, Option<String>)> = orgs_stmt
            .query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get::<_, i64>(2)? as u64, row.get(3)?))
            })
            .expect("query orgs")
            .collect::<Result<_, _>>()
            .expect("read org row");

        orgs.into_iter()
            .map(|(org_id, org_name, next_space_seq, decor)| {
                let spaces = spaces_stmt
                    .query_map([&org_id], |row| {
                        let kind = if row.get::<_, String>(2)? == "lobby" {
                            SpaceKind::Lobby
                        } else {
                            SpaceKind::Team
                        };
                        let width: f64 = row.get(3)?;
                        let height: f64 = row.get(4)?;
                        let layout: Option<String> = row.get(9)?;
                        Ok(SpaceDescriptor {
                            id: row.get(0)?,
                            name: row.get(1)?,
                            kind,
                            layout: layout.map(|l| {
                                TeamLayout::parse(&l)
                                    .unwrap_or_else(|| panic!("unknown space layout {l:?}"))
                            }),
                            width,
                            height,
                            near_radius: row.get(5)?,
                            far_radius: row.get(6)?,
                            tick_hz: row.get::<_, i64>(7)? as u32,
                            capacity: row.get::<_, i64>(8)? as u32,
                            // Not a column: fixed by kind and footprint.
                            meeting_room: meeting_room_for(kind, width, height),
                            owner: row.get(10)?,
                            locked: row.get(11)?,
                            mine: false,
                            removable: false,
                        })
                    })
                    .expect("query spaces")
                    .collect::<Result<_, _>>()
                    .expect("read space row");
                let mut notes: Vec<(String, Note)> = notes_stmt
                    .query_map([&org_id], |row| {
                        Ok((
                            row.get(0)?,
                            Note {
                                id: row.get::<_, i64>(1)? as u64,
                                author_sub: row.get(2)?,
                                author_name: row.get(3)?,
                                author_color: row.get(4)?,
                                text: row.get(5)?,
                                ts: row.get::<_, i64>(6)? as u64,
                                reactions: Vec::new(),
                                files: Vec::new(),
                            },
                        ))
                    })
                    .expect("query notes")
                    .collect::<Result<_, _>>()
                    .expect("read note row");
                for (_, note) in &mut notes {
                    note.reactions = reactions_stmt
                        .query_map(params![org_id, note.id as i64], |row| {
                            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                        })
                        .expect("query reactions")
                        .map(|row| {
                            let (emoji, sub) = row.expect("read reaction row");
                            let reaction = Reaction::parse(&emoji)
                                .unwrap_or_else(|| panic!("unknown reaction {emoji:?}"));
                            (reaction, sub)
                        })
                        .collect();
                    note.files = files_stmt
                        .query_map(params![org_id, note.id as i64], |row| {
                            Ok(FileInfo {
                                id: row.get(0)?,
                                name: row.get(1)?,
                                mime: row.get(2)?,
                                size: row.get::<_, i64>(3)? as u64,
                            })
                        })
                        .expect("query files")
                        .collect::<Result<_, _>>()
                        .expect("read file row");
                }
                OrgCatalog {
                    org_id,
                    org_name,
                    decor: decor.map(|d| {
                        Decor::parse(&d).unwrap_or_else(|| panic!("unknown org decor {d:?}"))
                    }),
                    spaces,
                    next_space_seq,
                    notes,
                }
            })
            .collect()
    }

    /// Record a newly created org. `INSERT OR IGNORE`: an existing row keeps
    /// its persisted name (matching `get_or_create`'s "an existing tenant
    /// keeps its name" contract).
    pub fn upsert_org(&self, id: &str, name: &str) {
        self.conn
            .lock()
            .expect("db lock")
            .execute(
                "INSERT OR IGNORE INTO orgs (id, name) VALUES (?1, ?2)",
                params![id, name],
            )
            .expect("upsert org");
    }

    /// Persist an org's new display name (`rename_org`).
    pub fn rename_org(&self, id: &str, name: &str) {
        self.conn
            .lock()
            .expect("db lock")
            .execute("UPDATE orgs SET name = ?2 WHERE id = ?1", params![id, name])
            .expect("rename org");
    }

    /// Persist the decoration set an org has up (`set_decor`); `None` for none.
    pub fn set_decor(&self, id: &str, decor: Option<Decor>) {
        self.conn
            .lock()
            .expect("db lock")
            .execute(
                "UPDATE orgs SET decor = ?2 WHERE id = ?1",
                params![id, decor.map(Decor::as_str)],
            )
            .expect("set org decor");
    }

    /// Record a space added to `org_id`'s catalog at position `ord`, and
    /// persist the org's `team{seq}` counter in the same statement batch so a
    /// restart never reissues an id.
    pub fn insert_space(
        &self,
        org_id: &str,
        desc: &SpaceDescriptor,
        ord: u64,
        next_space_seq: u64,
    ) {
        let kind = match desc.kind {
            SpaceKind::Lobby => "lobby",
            SpaceKind::Team => "team",
        };
        let conn = self.conn.lock().expect("db lock");
        conn.execute(
            "INSERT OR IGNORE INTO spaces
               (org_id, space_id, name, kind, width, height, near_radius,
                far_radius, tick_hz, capacity, ord, layout, owner_sub, locked)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            params![
                org_id,
                desc.id,
                desc.name,
                kind,
                desc.width,
                desc.height,
                desc.near_radius,
                desc.far_radius,
                desc.tick_hz as i64,
                desc.capacity as i64,
                ord as i64,
                desc.layout.map(TeamLayout::as_str),
                desc.owner,
                desc.locked,
            ],
        )
        .expect("insert space");
        conn.execute(
            "UPDATE orgs SET next_space_seq = ?2 WHERE id = ?1",
            params![org_id, next_space_seq as i64],
        )
        .expect("update next_space_seq");
    }

    /// Persist a space's lock (`set_space_lock`).
    pub fn set_space_locked(&self, org_id: &str, space_id: &str, locked: bool) {
        self.conn
            .lock()
            .expect("db lock")
            .execute(
                "UPDATE spaces SET locked = ?3 WHERE org_id = ?1 AND space_id = ?2",
                params![org_id, space_id, locked],
            )
            .expect("set space lock");
    }

    /// Take a space out of `org_id`'s catalog (`delete_space`), its chat with
    /// it, and close the gap it leaves in the order — `ord` stays the
    /// position in the catalog, which is what the next `insert_space` is given.
    pub fn delete_space(&self, org_id: &str, space_id: &str) {
        let mut conn = self.conn.lock().expect("db lock");
        let tx = conn.transaction().expect("begin space delete");
        // Reactions and attachments go with their notes (ON DELETE CASCADE).
        tx.execute(
            "DELETE FROM notes WHERE org_id = ?1 AND space_id = ?2",
            params![org_id, space_id],
        )
        .expect("delete the space's notes");
        let ord: i64 = tx
            .query_row(
                "DELETE FROM spaces WHERE org_id = ?1 AND space_id = ?2 RETURNING ord",
                params![org_id, space_id],
                |row| row.get(0),
            )
            .expect("delete space");
        tx.execute(
            "UPDATE spaces SET ord = ord - 1 WHERE org_id = ?1 AND ord > ?2",
            params![org_id, ord],
        )
        .expect("close the gap in the space order");
        tx.commit().expect("commit space delete");
    }

    /// Apply one board change atomically: the notes that came down (`removed`)
    /// and the one that went up (`added`, with its space), if any.
    pub fn apply_note_change(&self, org_id: &str, removed: &[u64], added: Option<(&str, &Note)>) {
        let mut conn = self.conn.lock().expect("db lock");
        let tx = conn.transaction().expect("begin note change");
        for id in removed {
            tx.execute(
                "DELETE FROM notes WHERE org_id = ?1 AND id = ?2",
                params![org_id, *id as i64],
            )
            .expect("delete note");
        }
        if let Some((space_id, note)) = added {
            tx.execute(
                "INSERT INTO notes (org_id, space_id, id, author_sub, author_name, author_color, text, ts)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    org_id,
                    space_id,
                    note.id as i64,
                    note.author_sub,
                    note.author_name,
                    note.author_color,
                    note.text,
                    note.ts as i64,
                ],
            )
            .expect("insert note");
            for (ord, file) in note.files.iter().enumerate() {
                tx.execute(
                    "INSERT INTO note_files (org_id, note_id, ord, file_id, name, mime, size)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![
                        org_id,
                        note.id as i64,
                        ord as i64,
                        file.id,
                        file.name,
                        file.mime,
                        file.size as i64,
                    ],
                )
                .expect("insert note file");
            }
        }
        tx.commit().expect("commit note change");
    }

    /// Record `sub`'s `reaction` on note `note_id` (`on`), or take it back.
    pub fn set_reaction(
        &self,
        org_id: &str,
        note_id: u64,
        reaction: Reaction,
        sub: &str,
        on: bool,
    ) {
        let sql = if on {
            "INSERT INTO note_reactions (org_id, note_id, emoji, sub) VALUES (?1, ?2, ?3, ?4)"
        } else {
            "DELETE FROM note_reactions WHERE org_id = ?1 AND note_id = ?2 AND emoji = ?3 AND sub = ?4"
        };
        self.conn
            .lock()
            .expect("db lock")
            .execute(sql, params![org_id, note_id as i64, reaction.as_str(), sub])
            .expect("set reaction");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn load_all_on_empty_db_is_empty() {
        let store = Store::open_in_memory();
        assert!(store.load_all().is_empty());
    }

    #[test]
    fn org_and_spaces_round_trip() {
        let store = Store::open_in_memory();
        store.upsert_org("acme", "Acme");
        store.insert_space("acme", &SpaceDescriptor::lobby(), 0, 1);
        store.insert_space(
            "acme",
            &SpaceDescriptor::team("dev", "Dev", TeamLayout::Meeting),
            1,
            1,
        );
        store.insert_space(
            "acme",
            &SpaceDescriptor::team("team1", "Design", TeamLayout::Lounge),
            2,
            2,
        );

        let catalogs = store.load_all();
        assert_eq!(catalogs.len(), 1);
        let cat = &catalogs[0];
        assert_eq!(cat.org_id, "acme");
        assert_eq!(cat.org_name, "Acme");
        assert_eq!(cat.next_space_seq, 2);

        let ids: Vec<&str> = cat.spaces.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["lobby", "dev", "team1"]);

        let lobby = &cat.spaces[0];
        let reference = SpaceDescriptor::lobby();
        assert_eq!(lobby.kind, SpaceKind::Lobby);
        assert_eq!(lobby.name, reference.name);
        assert_eq!(lobby.width, reference.width);
        assert_eq!(lobby.near_radius, reference.near_radius);
        assert_eq!(lobby.far_radius, reference.far_radius);
        assert_eq!(lobby.tick_hz, reference.tick_hz);
        assert_eq!(lobby.meeting_room, reference.meeting_room);
        assert_eq!(lobby.capacity, reference.capacity);
        assert_eq!(lobby.layout, None);
        assert_eq!(cat.spaces[2].kind, SpaceKind::Team);
        assert_eq!(cat.spaces[2].name, "Design");
        assert_eq!(cat.spaces[2].layout, Some(TeamLayout::Lounge));
    }

    #[test]
    fn catalog_without_layout_column_migrates_team_spaces_to_meeting() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite");
        conn.execute_batch(
            "CREATE TABLE orgs (id TEXT PRIMARY KEY, name TEXT NOT NULL,
               next_space_seq INTEGER NOT NULL DEFAULT 1);
             CREATE TABLE spaces (org_id TEXT NOT NULL, space_id TEXT NOT NULL,
               name TEXT NOT NULL, kind TEXT NOT NULL, width REAL NOT NULL,
               height REAL NOT NULL, near_radius REAL NOT NULL, far_radius REAL NOT NULL,
               tick_hz INTEGER NOT NULL, capacity INTEGER NOT NULL, ord INTEGER NOT NULL,
               PRIMARY KEY (org_id, space_id));
             INSERT INTO orgs (id, name, next_space_seq) VALUES ('acme', 'Acme', 2);
             INSERT INTO spaces VALUES ('acme', 'lobby', 'Lobby', 'lobby', 800, 600, 150, 180, 12, 5, 0);
             INSERT INTO spaces VALUES ('acme', 'team1', 'Dev', 'team', 800, 600, 1100, 1100, 12, 5, 1);",
        )
        .expect("old schema");

        let spaces = &Store::init(conn).load_all()[0].spaces;
        assert_eq!(spaces[0].layout, None);
        assert_eq!(spaces[1].layout, Some(TeamLayout::Meeting));
        // Nor did spaces have owners or locks.
        assert!(spaces.iter().all(|s| s.owner.is_none() && !s.locked));
        // And they held 5.
        assert!(spaces.iter().all(|s| s.capacity == SPACE_CAPACITY));
    }

    #[test]
    fn a_space_keeps_its_owner_and_lock() {
        let store = Store::open_in_memory();
        store.upsert_org("acme", "Acme");
        let mut desc = SpaceDescriptor::team("team1", "Design", TeamLayout::Meeting);
        desc.owner = Some("u".into());
        desc.locked = true;
        store.insert_space("acme", &desc, 1, 2);
        let space = &store.load_all()[0].spaces[0];
        assert_eq!((space.owner.as_deref(), space.locked), (Some("u"), true));

        store.set_space_locked("acme", "team1", false);
        assert!(!store.load_all()[0].spaces[0].locked);
    }

    #[test]
    fn a_deleted_space_takes_its_chat_and_leaves_no_gap_in_the_order() {
        let store = Store::open_in_memory();
        store.upsert_org("acme", "Acme");
        store.insert_space("acme", &SpaceDescriptor::lobby(), 0, 1);
        for (ord, id) in [(1, "team1"), (2, "team2")] {
            store.insert_space(
                "acme",
                &SpaceDescriptor::team(id, id, TeamLayout::Meeting),
                ord,
                3,
            );
        }
        let note = |id| Note {
            id,
            author_sub: Some("u".into()),
            author_name: "U".into(),
            author_color: DEFAULT_COLOR.into(),
            text: "hi".into(),
            ts: 1,
            reactions: Vec::new(),
            files: Vec::new(),
        };
        store.apply_note_change("acme", &[], Some(("team1", &note(1))));
        store.apply_note_change("acme", &[], Some(("team2", &note(2))));
        store.set_reaction("acme", 1, Reaction::parse("👍").unwrap(), "u", true);

        store.delete_space("acme", "team1");
        // What `create_space` would do next: append at the catalog's length.
        store.insert_space(
            "acme",
            &SpaceDescriptor::team("team3", "team3", TeamLayout::Meeting),
            2,
            4,
        );

        let cat = &store.load_all()[0];
        let ids: Vec<&str> = cat.spaces.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["lobby", "team2", "team3"]);
        let notes: Vec<u64> = cat.notes.iter().map(|(_, n)| n.id).collect();
        assert_eq!(notes, [2]);
    }

    #[test]
    fn upsert_org_keeps_first_name() {
        let store = Store::open_in_memory();
        store.upsert_org("acme", "Acme");
        store.upsert_org("acme", "Renamed");
        let catalogs = store.load_all();
        assert_eq!(catalogs[0].org_name, "Acme");
    }

    #[test]
    fn rename_org_replaces_the_persisted_name() {
        let store = Store::open_in_memory();
        store.upsert_org("acme", "Acme");
        store.rename_org("acme", "Acme Corp");
        assert_eq!(store.load_all()[0].org_name, "Acme Corp");
    }

    #[test]
    fn set_decor_puts_a_set_up_and_takes_it_down() {
        let store = Store::open_in_memory();
        store.upsert_org("acme", "Acme");
        assert_eq!(store.load_all()[0].decor, None);
        store.set_decor("acme", Some(Decor::NewYear));
        assert_eq!(store.load_all()[0].decor, Some(Decor::NewYear));
        store.set_decor("acme", None);
        assert_eq!(store.load_all()[0].decor, None);
    }

    #[test]
    fn space_order_is_ord_not_insert_sequence() {
        let store = Store::open_in_memory();
        store.upsert_org("acme", "Acme");
        // Insert out of ord order; load must come back sorted by ord.
        store.insert_space(
            "acme",
            &SpaceDescriptor::team("team2", "B", TeamLayout::Meeting),
            2,
            3,
        );
        store.insert_space("acme", &SpaceDescriptor::lobby(), 0, 3);
        store.insert_space(
            "acme",
            &SpaceDescriptor::team("team1", "A", TeamLayout::Meeting),
            1,
            3,
        );

        let cat = &store.load_all()[0];
        let ids: Vec<&str> = cat.spaces.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["lobby", "team1", "team2"]);
        assert_eq!(cat.next_space_seq, 3);
    }

    #[test]
    fn orgs_are_isolated() {
        let store = Store::open_in_memory();
        store.upsert_org("acme", "Acme");
        store.upsert_org("globex", "Globex");
        store.insert_space("acme", &SpaceDescriptor::lobby(), 0, 1);

        let catalogs = store.load_all();
        let acme = catalogs.iter().find(|c| c.org_id == "acme").unwrap();
        let globex = catalogs.iter().find(|c| c.org_id == "globex").unwrap();
        assert_eq!(acme.spaces.len(), 1);
        assert!(globex.spaces.is_empty());
    }

    fn note(id: u64, text: &str) -> Note {
        Note {
            id,
            author_sub: Some("u1".to_string()),
            author_name: "Aoi".to_string(),
            author_color: "#7ac77a".to_string(),
            text: text.to_string(),
            ts: 1_700_000_000,
            reactions: Vec::new(),
            files: Vec::new(),
        }
    }

    #[test]
    fn notes_round_trip_in_id_order_and_delete() {
        let store = Store::open_in_memory();
        store.upsert_org("acme", "Acme");
        store.insert_space("acme", &SpaceDescriptor::lobby(), 0, 1);
        store.apply_note_change("acme", &[], Some(("lobby", &note(2, "second"))));
        store.apply_note_change("acme", &[], Some(("lobby", &note(1, "first"))));

        let loaded = store.load_all().remove(0).notes;
        assert_eq!(
            loaded,
            [
                ("lobby".to_string(), note(1, "first")),
                ("lobby".to_string(), note(2, "second")),
            ]
        );

        // One change both takes a note down and puts one up.
        store.apply_note_change("acme", &[1], Some(("lobby", &note(3, "third"))));
        let ids: Vec<u64> = store.load_all()[0]
            .notes
            .iter()
            .map(|(_, n)| n.id)
            .collect();
        assert_eq!(ids, [2, 3]);
    }

    #[test]
    fn reactions_round_trip_and_go_with_their_note() {
        let store = Store::open_in_memory();
        store.upsert_org("acme", "Acme");
        store.insert_space("acme", &SpaceDescriptor::lobby(), 0, 1);
        store.apply_note_change("acme", &[], Some(("lobby", &note(1, "first"))));
        store.apply_note_change("acme", &[], Some(("lobby", &note(2, "second"))));
        store.set_reaction("acme", 1, Reaction::Tada, "u2", true);
        store.set_reaction("acme", 1, Reaction::ThumbsUp, "u1", true);
        store.set_reaction("acme", 1, Reaction::ThumbsUp, "u2", true);
        store.set_reaction("acme", 1, Reaction::Tada, "u2", false);
        store.set_reaction("acme", 2, Reaction::Heart, "u1", true);

        let notes = store.load_all().remove(0).notes;
        assert_eq!(
            notes[0].1.reactions,
            [
                (Reaction::ThumbsUp, "u1".to_string()),
                (Reaction::ThumbsUp, "u2".to_string()),
            ]
        );

        store.apply_note_change("acme", &[1], None);
        let notes = store.load_all().remove(0).notes;
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].1.reactions, [(Reaction::Heart, "u1".to_string())]);
        let orphans: i64 = store
            .conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM note_reactions WHERE note_id = 1",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(orphans, 0);
    }

    #[test]
    fn attachments_round_trip_in_order_and_go_with_their_note() {
        let store = Store::open_in_memory();
        store.upsert_org("acme", "Acme");
        store.insert_space("acme", &SpaceDescriptor::lobby(), 0, 1);
        let file = |id: &str| FileInfo {
            id: id.to_string(),
            name: format!("{id}.png"),
            mime: "image/png".to_string(),
            size: 3,
        };
        let mut with_files = note(1, "");
        with_files.files = vec![file("b"), file("a")];
        store.apply_note_change("acme", &[], Some(("lobby", &with_files)));
        assert_eq!(store.load_all().remove(0).notes[0].1, with_files);

        store.apply_note_change("acme", &[1], None);
        let rows: i64 = store
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM note_files", [], |row| row.get(0))
            .unwrap();
        assert_eq!(rows, 0);
    }

    #[test]
    fn notes_from_before_colours_load_in_the_default_colour() {
        let conn = Connection::open_in_memory().expect("in-memory sqlite");
        // The pre-colour schema, verbatim.
        conn.execute_batch(
            "CREATE TABLE orgs (id TEXT PRIMARY KEY, name TEXT NOT NULL, next_space_seq INTEGER NOT NULL DEFAULT 1);
             CREATE TABLE spaces (org_id TEXT NOT NULL, space_id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
               layout TEXT, width REAL NOT NULL, height REAL NOT NULL, near_radius REAL NOT NULL, far_radius REAL NOT NULL,
               tick_hz INTEGER NOT NULL, capacity INTEGER NOT NULL, ord INTEGER NOT NULL, PRIMARY KEY (org_id, space_id));
             CREATE TABLE notes (org_id TEXT NOT NULL, space_id TEXT NOT NULL, id INTEGER NOT NULL, author_sub TEXT,
               author_name TEXT NOT NULL, text TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (org_id, id));
             INSERT INTO orgs (id, name) VALUES ('acme', 'Acme');
             INSERT INTO spaces VALUES ('acme', 'lobby', 'Lobby', 'lobby', NULL, 800, 600, 150, 180, 12, 5, 0);
             INSERT INTO notes VALUES ('acme', 'lobby', 1, 'u1', 'Aoi', 'old', 1700000000);",
        )
        .expect("legacy schema");
        let store = Store::init(conn);
        let (_, loaded) = store.load_all().remove(0).notes.remove(0);
        assert_eq!(loaded.author_color, DEFAULT_COLOR);
        assert_eq!(loaded.text, "old");
    }

    #[test]
    #[should_panic(expected = "insert note")]
    fn note_for_unknown_space_is_refused() {
        let store = Store::open_in_memory();
        store.upsert_org("acme", "Acme");
        store.apply_note_change("acme", &[], Some(("nowhere", &note(1, "x"))));
    }
}
