// Package schema owns the locked v4 SQLite schema shared with the Node
// indexer (mod/pilot/session-index.mjs) plus the additive session_tags table.
package schema

import (
	"database/sql"
	"fmt"
	"net/url"
	"os"
	"path/filepath"

	_ "github.com/mattn/go-sqlite3" // registers "sqlite3" (build with -tags sqlite_fts5)
)

// Version is index_meta.schema_version. session_tags is additive and does
// not bump it, so v4 DBs created by Node upgrade in place with no rebuild.
const Version = "4"

// V4 is the exact DDL from session-index.mjs (V4_SCHEMA_SQL).
const V4 = `
  CREATE TABLE IF NOT EXISTS sessions (
    key TEXT PRIMARY KEY,
    agent TEXT NOT NULL,
    id TEXT NOT NULL,
    path TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '',
    project TEXT NOT NULL DEFAULT '',
    branch TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    preview TEXT NOT NULL DEFAULT '',
    meta TEXT NOT NULL DEFAULT '',
    parent_key TEXT NOT NULL DEFAULT '',
    is_subagent INTEGER NOT NULL DEFAULT 0,
    message_count INTEGER NOT NULL DEFAULT 0,
    user_message_count INTEGER NOT NULL DEFAULT 0,
    assistant_message_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    file_mtime INTEGER NOT NULL DEFAULT 0,
    file_size INTEGER NOT NULL DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_agent_updated ON sessions(agent, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_project_updated ON sessions(project COLLATE NOCASE, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_cwd_updated ON sessions(cwd, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_branch ON sessions(branch COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_key);

  CREATE TABLE IF NOT EXISTS messages (
    rowid INTEGER PRIMARY KEY,
    session_key TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
    msg_idx INTEGER NOT NULL,
    role TEXT NOT NULL,
    ts INTEGER NOT NULL DEFAULT 0,
    text TEXT NOT NULL,
    UNIQUE(session_key, msg_idx)
  );

  CREATE INDEX IF NOT EXISTS idx_messages_session_idx ON messages(session_key, msg_idx);

  CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
    title, project, cwd, branch, preview,
    content='sessions',
    content_rowid='rowid',
    tokenize='unicode61 remove_diacritics 2'
  );

  CREATE VIRTUAL TABLE IF NOT EXISTS sessions_trigram USING fts5(
    title, project, cwd, branch, preview,
    content='sessions',
    content_rowid='rowid',
    tokenize='trigram case_sensitive 0'
  );

  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    text,
    content='messages',
    content_rowid='rowid',
    tokenize='unicode61 remove_diacritics 2'
  );

  CREATE TABLE IF NOT EXISTS index_meta (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS skill_uses (
    session_key TEXT NOT NULL,
    agent TEXT NOT NULL,
    skill_name TEXT NOT NULL,
    user_invoked INTEGER NOT NULL DEFAULT 0,
    agent_invoked INTEGER NOT NULL DEFAULT 0,
    used_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (session_key, skill_name)
  );

  CREATE INDEX IF NOT EXISTS idx_skill_uses_agent_skill ON skill_uses(agent, skill_name);

  CREATE TRIGGER IF NOT EXISTS sessions_ai AFTER INSERT ON sessions BEGIN
    INSERT INTO sessions_fts(rowid, title, project, cwd, branch, preview)
    VALUES (new.rowid, new.title, new.project, new.cwd, new.branch, new.preview);
    INSERT INTO sessions_trigram(rowid, title, project, cwd, branch, preview)
    VALUES (new.rowid, new.title, new.project, new.cwd, new.branch, new.preview);
  END;

  CREATE TRIGGER IF NOT EXISTS sessions_ad AFTER DELETE ON sessions BEGIN
    INSERT INTO sessions_fts(sessions_fts, rowid, title, project, cwd, branch, preview)
    VALUES ('delete', old.rowid, old.title, old.project, old.cwd, old.branch, old.preview);
    INSERT INTO sessions_trigram(sessions_trigram, rowid, title, project, cwd, branch, preview)
    VALUES ('delete', old.rowid, old.title, old.project, old.cwd, old.branch, old.preview);
  END;

  CREATE TRIGGER IF NOT EXISTS sessions_au AFTER UPDATE ON sessions BEGIN
    INSERT INTO sessions_fts(sessions_fts, rowid, title, project, cwd, branch, preview)
    VALUES ('delete', old.rowid, old.title, old.project, old.cwd, old.branch, old.preview);
    INSERT INTO sessions_fts(rowid, title, project, cwd, branch, preview)
    VALUES (new.rowid, new.title, new.project, new.cwd, new.branch, new.preview);
    INSERT INTO sessions_trigram(sessions_trigram, rowid, title, project, cwd, branch, preview)
    VALUES ('delete', old.rowid, old.title, old.project, old.cwd, old.branch, old.preview);
    INSERT INTO sessions_trigram(rowid, title, project, cwd, branch, preview)
    VALUES (new.rowid, new.title, new.project, new.cwd, new.branch, new.preview);
  END;

  CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
  END;

  CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  END;

  CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
    INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
  END;
`

// SessionTags is the generic, additive tag table (contract agreed with the
// proj Lead). It carries no launcher-specific vocabulary: keys and values
// are opaque strings. ON DELETE CASCADE is safe because both indexers
// re-index with INSERT ... ON CONFLICT DO UPDATE, which keeps the row.
const SessionTags = `
  CREATE TABLE IF NOT EXISTS session_tags (
    session_key TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
    k TEXT NOT NULL,
    v TEXT NOT NULL,
    PRIMARY KEY (session_key, k, v)
  );
  CREATE INDEX IF NOT EXISTS idx_session_tags_kv ON session_tags(k, v, session_key);
`

// Pragmas applied on every open.
const Pragmas = `
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;
  PRAGMA cache_size = -2000;
`

const dropLegacy = `
  DROP TRIGGER IF EXISTS sessions_ai;
  DROP TRIGGER IF EXISTS sessions_ad;
  DROP TRIGGER IF EXISTS sessions_au;
  DROP TRIGGER IF EXISTS messages_ai;
  DROP TRIGGER IF EXISTS messages_ad;
  DROP TRIGGER IF EXISTS messages_au;
  DROP TABLE IF EXISTS messages_fts;
  DROP TABLE IF EXISTS sessions_trigram;
  DROP TABLE IF EXISTS sessions_fts;
  DROP TABLE IF EXISTS messages;
  DROP TABLE IF EXISTS sessions;
`

// OpenOptions control Open.
type OpenOptions struct {
	ForceRebuild bool
}

// Open opens (creating or migrating) the index DB, mirroring openIndexDb.
// A single pooled connection keeps PRAGMAs and transactions on one handle.
func Open(dbPath string, opts OpenOptions) (*sql.DB, error) {
	if dbPath != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
			return nil, err
		}
	}
	dsn := "file:" + (&url.URL{Path: dbPath}).EscapedPath() + "?_txlock=immediate"
	if dbPath == ":memory:" {
		dsn = ":memory:"
	}
	db, err := sql.Open("sqlite3", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := migrate(db, opts); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

func migrate(db *sql.DB, opts OpenOptions) error {
	if _, err := db.Exec(Pragmas + `CREATE TABLE IF NOT EXISTS index_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);`); err != nil {
		return fmt.Errorf("open index: %w", err)
	}
	var ver string
	_ = db.QueryRow(`SELECT v FROM index_meta WHERE k = 'schema_version'`).Scan(&ver)
	if !opts.ForceRebuild && ver == Version {
		// Fast path: v4 already present. DDL is idempotent; session_tags is additive.
		_, err := db.Exec(V4 + SessionTags)
		return err
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback() //nolint:errcheck
	if _, err := tx.Exec(dropLegacy + V4 + SessionTags); err != nil {
		return err
	}
	cols := map[string]bool{}
	rows, err := tx.Query(`PRAGMA table_info(skill_uses)`)
	if err != nil {
		return err
	}
	for rows.Next() {
		var cid, notnull, pk int
		var name, typ string
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &typ, &notnull, &dflt, &pk); err != nil {
			rows.Close()
			return err
		}
		cols[name] = true
	}
	rows.Close()
	for _, c := range []string{"user_invoked", "agent_invoked", "used_at"} {
		if !cols[c] {
			if _, err := tx.Exec(`ALTER TABLE skill_uses ADD COLUMN ` + c + ` INTEGER NOT NULL DEFAULT 0;`); err != nil {
				return err
			}
		}
	}
	for _, kv := range [][2]string{{"schema_version", Version}, {"rebuilding", "1"}, {"rebuild_done", "0"}, {"rebuild_total", "0"}} {
		if _, err := tx.Exec(`INSERT OR REPLACE INTO index_meta (k, v) VALUES (?, ?)`, kv[0], kv[1]); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// OpenReadOnly opens an existing DB for queries without running DDL. It is
// used when the DB file is not writable; tag reads degrade gracefully when
// session_tags is absent.
func OpenReadOnly(dbPath string) (*sql.DB, error) {
	dsn := "file:" + (&url.URL{Path: dbPath}).EscapedPath() + "?mode=ro"
	db, err := sql.Open("sqlite3", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, err := db.Exec(`PRAGMA busy_timeout = 5000; PRAGMA cache_size = -2000;`); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

// MetaValue reads index_meta[k] or fallback.
func MetaValue(db *sql.DB, k, fallback string) string {
	var v string
	if err := db.QueryRow(`SELECT v FROM index_meta WHERE k = ?`, k).Scan(&v); err != nil {
		return fallback
	}
	return v
}

// IsRebuilding reports index_meta.rebuilding == "1".
func IsRebuilding(db *sql.DB) bool { return MetaValue(db, "rebuilding", "0") == "1" }

// HasTable reports whether a table exists.
func HasTable(db *sql.DB, name string) bool {
	var n int
	_ = db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?`, name).Scan(&n)
	return n > 0
}
