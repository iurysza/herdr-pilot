// Package tags owns the append-only session tag ledger
// ($XDG_STATE_HOME/session-tags/tags.jsonl) and its projection into the
// generic session_tags table. It has no launcher-specific vocabulary.
//
// Ledger rows (one JSON object per line), as written by proj today:
//
//	session-keyed:  {"ts":"<RFC3339>","agent":"pi","id":"<uuid>","cwd":"/abs","tags":{...}}
//	terminal-keyed: {"ts":"<RFC3339>","terminal":"ws/t5","created_ms":1797255081460,"cwd":"/abs","tags":{...}}
//
// ts is read as an RFC3339 string or epoch milliseconds and written as
// RFC3339. tags values are a string or an array of strings. Rows are
// additive: a later row adds tags, it never removes earlier ones.
package tags

import (
	"bufio"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

// DefaultPath returns $XDG_STATE_HOME/session-tags/tags.jsonl
// (default ~/.local/state/session-tags/tags.jsonl).
func DefaultPath() string {
	base := os.Getenv("XDG_STATE_HOME")
	if base == "" {
		home, _ := os.UserHomeDir()
		base = filepath.Join(home, ".local", "state")
	}
	return filepath.Join(base, "session-tags", "tags.jsonl")
}

// Values accepts a JSON string or array of strings.
type Values []string

// UnmarshalJSON accepts "v" or ["v1","v2"].
func (v *Values) UnmarshalJSON(b []byte) error {
	var s string
	if err := json.Unmarshal(b, &s); err == nil {
		*v = Values{s}
		return nil
	}
	var arr []string
	if err := json.Unmarshal(b, &arr); err != nil {
		return fmt.Errorf("tag value must be a string or string array")
	}
	*v = arr
	return nil
}

// MarshalJSON writes a single value as a string, several as an array.
func (v Values) MarshalJSON() ([]byte, error) {
	if len(v) == 1 {
		return json.Marshal(v[0])
	}
	return json.Marshal([]string(v))
}

// Ts is a timestamp read from RFC3339 or epoch ms and written as RFC3339.
type Ts struct{ time.Time }

// UnmarshalJSON accepts an RFC3339 string or epoch milliseconds.
func (t *Ts) UnmarshalJSON(b []byte) error {
	var s string
	if err := json.Unmarshal(b, &s); err == nil {
		p, err := time.Parse(time.RFC3339Nano, s)
		if err != nil {
			return fmt.Errorf("ts: %w", err)
		}
		t.Time = p
		return nil
	}
	var ms float64
	if err := json.Unmarshal(b, &ms); err != nil {
		return fmt.Errorf("ts must be RFC3339 or epoch ms")
	}
	t.Time = time.UnixMilli(int64(ms)).UTC()
	return nil
}

// MarshalJSON writes RFC3339 (millisecond precision, UTC).
func (t Ts) MarshalJSON() ([]byte, error) {
	return json.Marshal(t.UTC().Format("2006-01-02T15:04:05.000Z07:00"))
}

// Record is one ledger row. Exactly one identity is set:
// (Agent, ID) or (Terminal, CreatedMs).
type Record struct {
	Ts        Ts                `json:"ts"`
	Agent     string            `json:"agent,omitempty"`
	ID        string            `json:"id,omitempty"`
	Terminal  string            `json:"terminal,omitempty"`
	CreatedMs int64             `json:"created_ms,omitempty"`
	Cwd       string            `json:"cwd,omitempty"`
	Tags      map[string]Values `json:"tags"`
}

// Errors returned by Validate.
var (
	ErrNoIdentity = errors.New("record needs agent+id or terminal+created_ms")
	ErrBothIdent  = errors.New("record has both agent+id and terminal identity")
	ErrNoTags     = errors.New("record has no tags")
)

// SessionKeyed reports whether the row names a session directly.
func (r *Record) SessionKeyed() bool { return r.Agent != "" && r.ID != "" }

// Validate checks identity and tags.
func (r *Record) Validate() error {
	sk := r.SessionKeyed()
	tk := r.Terminal != "" && r.CreatedMs > 0
	switch {
	case sk && tk:
		return ErrBothIdent
	case !sk && !tk:
		return ErrNoIdentity
	}
	n := 0
	for k, vs := range r.Tags {
		if strings.TrimSpace(k) == "" {
			return fmt.Errorf("empty tag key")
		}
		for _, v := range vs {
			if strings.TrimSpace(v) == "" {
				return fmt.Errorf("empty value for tag %q", k)
			}
			n++
		}
	}
	if n == 0 {
		return ErrNoTags
	}
	return nil
}

// ResolveSessionKey finds sessions.key for a session-keyed row by
// (agent, id). Keys are not derivable: Pi keys are "pi:<file path>".
// Returns "" when the session is not indexed yet.
func ResolveSessionKey(db *sql.DB, agent, id string) (string, error) {
	var key string
	err := db.QueryRow(`SELECT key FROM sessions WHERE agent = ? AND (id = ? OR key = ?) ORDER BY updated_at DESC LIMIT 1`,
		agent, id, agent+":"+id).Scan(&key)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return key, err
}

// Pairs flattens tags into sorted (k, v) pairs.
func (r *Record) Pairs() [][2]string {
	var out [][2]string
	for k, vs := range r.Tags {
		for _, v := range vs {
			out = append(out, [2]string{k, v})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i][0] != out[j][0] {
			return out[i][0] < out[j][0]
		}
		return out[i][1] < out[j][1]
	})
	return out
}

// Append writes one validated row to the ledger (O_APPEND, one write call,
// so concurrent writers do not interleave lines).
func Append(path string, r Record) error {
	if err := r.Validate(); err != nil {
		return err
	}
	if r.Ts.IsZero() {
		r.Ts = Ts{time.Now()}
	}
	b, err := json.Marshal(r)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	if _, err := f.Write(append(b, '\n')); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

// ReadAll parses the ledger, skipping malformed lines (counted in bad).
func ReadAll(r io.Reader) (recs []Record, bad int, err error) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var rec Record
		if json.Unmarshal([]byte(line), &rec) != nil || rec.Validate() != nil {
			bad++
			continue
		}
		recs = append(recs, rec)
	}
	return recs, bad, sc.Err()
}

// Upsert inserts tag pairs for an indexed session key. Callers resolve the
// key first; when the session is not indexed yet the ledger row still holds
// the tags and ledger ingestion during sync (Slice 2) applies them later.
func Upsert(db *sql.DB, sessionKey string, pairs [][2]string) (bool, error) {
	if sessionKey == "" {
		return false, nil
	}
	tx, err := db.Begin()
	if err != nil {
		return false, err
	}
	defer tx.Rollback() //nolint:errcheck
	for _, p := range pairs {
		if _, err := tx.Exec(`INSERT OR IGNORE INTO session_tags (session_key, k, v) VALUES (?, ?, ?)`, sessionKey, p[0], p[1]); err != nil {
			return false, err
		}
	}
	return true, tx.Commit()
}
