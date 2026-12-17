// Command pilot-sessions is the native query and indexing engine for the Pilot
// session index. It reads and writes the same v4 SQLite DB as
// mod/pilot/session-index.mjs and prints the same JSON. `serve` runs the warm
// loopback TCP daemon (internal/daemon), wire compatible with
// mod/pilot/session-daemon.mjs; query commands use it when it is healthy for
// the same --db, and run in-process otherwise (or with --direct/--no-daemon).
//
// Exit codes: 0 ok, 1 runtime error or not found, 2 usage / invalid request.
package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/iurysza/herdr-pilot/internal/extract"
	"github.com/iurysza/herdr-pilot/internal/jsutil"
	"github.com/iurysza/herdr-pilot/internal/query"
	"github.com/iurysza/herdr-pilot/internal/schema"
	"github.com/iurysza/herdr-pilot/internal/tags"
)

const usage = "Usage: pilot-sessions <search|read|list|facets|skill-counts|stats|tag|sync|inspect-session|serve> [flags]\n"

var (
	repeatable = map[string]bool{"exclude-session": true, "tag": true}
	booleans   = map[string]bool{"group": true, "direct": true, "no-sync": true, "no-daemon": true, "rebuild": true, "all": true, "unlock": true, "detach": true, "stop": true, "status": true, "no-watch": true, "recent-only": true, "no-hc": true, "json": true}
)

type args struct {
	pos   []string
	vals  map[string]string
	lists map[string][]string
	bools map[string]bool
}

// parseArgs mirrors parseCliArgs: "--k v", bare "--k" means true.
func parseArgs(argv []string) args {
	a := args{vals: map[string]string{}, lists: map[string][]string{}, bools: map[string]bool{}}
	for i := 0; i < len(argv); i++ {
		s := argv[i]
		if !strings.HasPrefix(s, "--") {
			a.pos = append(a.pos, s)
			continue
		}
		k := s[2:]
		if booleans[k] {
			a.bools[k] = true
			continue
		}
		hasVal := i+1 < len(argv) && !strings.HasPrefix(argv[i+1], "--")
		if repeatable[k] {
			if hasVal {
				i++
				a.lists[k] = append(a.lists[k], argv[i])
			}
			continue
		}
		if hasVal {
			i++
			a.vals[k] = argv[i]
		} else {
			a.vals[k] = "true"
		}
	}
	return a
}

func (a args) str(k string) string { return a.vals[k] }

func (a args) has(k string) bool { _, ok := a.vals[k]; return ok }

// num mirrors Number(x) for a given flag (bare flag = Number(true) = 1).
func (a args) num(k string) float64 {
	v := a.vals[k]
	if v == "true" {
		return 1
	}
	n, ok := jsutil.Number(v)
	if !ok {
		return nanF()
	}
	return n
}

func (a args) numPtr(k string) *float64 {
	if !a.has(k) {
		return nil
	}
	n := a.num(k)
	return &n
}

// truthyNum mirrors `args.k ? Number(args.k) : default`.
func (a args) truthyNum(k string, def float64) float64 {
	if a.str(k) == "" {
		return def
	}
	return a.num(k)
}

func nanF() float64 { var z float64; return z / z }

func defaultDBPath() string {
	base := os.Getenv("XDG_CACHE_HOME")
	if base == "" {
		home, _ := os.UserHomeDir()
		base = filepath.Join(home, ".cache")
	}
	return filepath.Join(base, "pilot", "sessions.sqlite")
}

// or mirrors `x || def`.
func or(s, def string) string {
	if s == "" {
		return def
	}
	return s
}

func (a args) filter(subDefault string) (query.Filter, error) {
	f := query.Filter{
		Agent: or(a.str("agent"), "all"), Project: a.str("project"), Cwd: a.str("cwd"),
		After: a.str("after"), Before: a.str("before"), Branch: a.str("branch"),
		Subagents: or(a.str("subagents"), subDefault),
	}
	if a.str("days") != "" {
		d := a.num("days")
		f.Days = &d
	}
	for _, raw := range a.lists["tag"] {
		t, ok := query.ParseTag(raw)
		if !ok {
			return f, fmt.Errorf("invalid --tag %q (want k=v)", raw)
		}
		f.Tags = append(f.Tags, t)
	}
	return f, nil
}

// emit writes {"ok":true, ...payload} (or payload as-is when withOK is false).
func emit(w io.Writer, payload any, withOK bool) error {
	b, err := query.MarshalJS(payload)
	if err != nil {
		return err
	}
	if withOK {
		if len(b) > 2 {
			b = append([]byte(`{"ok":true,`), b[1:]...)
		} else {
			b = []byte(`{"ok":true}`)
		}
	}
	_, err = w.Write(append(b, '\n'))
	return err
}

type exitErr struct {
	code int
	msg  string
}

func (e exitErr) Error() string { return e.msg }

func main() {
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr))
}

func run(argv []string, stdout, stderr io.Writer) int {
	// Help must win before any side effect: no DB open, no daemon, no ledger write.
	if topic, ok := helpTopic(argv); ok {
		return printHelp(topic, stdout, stderr)
	}
	a := parseArgs(argv)
	if len(a.pos) == 0 {
		fmt.Fprint(stderr, usage)
		return 2
	}
	cmd := a.pos[0]
	switch cmd {
	case "search", "read", "context", "list", "facets", "skill-counts", "stats", "tag", "sync", "inspect-session":
	case "serve":
		return runServe(a, stdout)
	default:
		fmt.Fprint(stderr, usage)
		return 2
	}
	dbPath := or(a.str("db"), defaultDBPath())
	if code, ok := viaDaemon(cmd, a, dbPath, stdout); ok {
		return code
	}
	if cmd == "inspect-session" {
		return runInspectSession(a, dbPath, stdout)
	}
	code, err := dispatch(cmd, a, dbPath, stdout)
	if err != nil {
		if ee, ok := err.(exitErr); ok {
			emit(stdout, map[string]any{"ok": false, "error": ee.msg}, false) //nolint:errcheck
			return ee.code
		}
		emit(stdout, map[string]any{"ok": false, "error": err.Error()}, false) //nolint:errcheck
		return 1
	}
	return code
}

func dispatch(cmd string, a args, dbPath string, out io.Writer) (int, error) {
	db, err := schema.Open(dbPath, schema.OpenOptions{ForceRebuild: a.bools["rebuild"]})
	if err != nil {
		return 1, err
	}
	defer db.Close()

	switch cmd {
	case "search":
		f, err := a.filter("demote")
		if err != nil {
			return 2, exitErr{2, err.Error()}
		}
		q := a.str("query")
		if !a.has("query") {
			q = strings.Join(a.pos[1:], " ")
		}
		res, err := query.Search(db, q, query.SearchOpts{
			Filter: f, Sort: or(a.str("sort"), "best"), Group: a.bools["group"], Role: or(a.str("role"), "all"),
			Limit: a.truthyNum("limit", 40), MessageLimit: a.truthyNum("message-limit", 20),
			MaxChars: a.truthyNum("max-chars", 0), ExcludeSession: a.lists["exclude-session"],
		})
		if err != nil {
			return 1, err
		}
		return 0, emit(out, res, true)
	case "list":
		f, err := a.filter("exclude")
		if err != nil {
			return 2, exitErr{2, err.Error()}
		}
		res, err := query.List(db, query.ListOpts{Filter: f, Limit: a.truthyNum("limit", 50), ExcludeSession: a.lists["exclude-session"]})
		if err != nil {
			return 1, err
		}
		return 0, emit(out, res, true)
	case "read", "context":
		sess := a.str("session")
		if sess == "" && len(a.pos) > 1 {
			sess = a.pos[1]
		}
		res, err := query.Read(db, query.ReadOpts{
			Session: sess, Around: a.numPtr("around"), Window: a.numPtr("window"), From: a.numPtr("from"),
			Limit: a.numPtr("limit"), Head: a.numPtr("head"), Tail: a.numPtr("tail"), Role: or(a.str("role"), "all"),
			MaxTurnChars: a.numPtr("max-turn-chars"), MaxChars: a.numPtr("max-chars"),
		})
		if err != nil {
			return 1, err
		}
		if e, ok := res.(*query.ReadError); ok {
			if err := emit(out, e, false); err != nil {
				return 1, err
			}
			if e.Code == "INVALID_REQUEST" {
				return 2, nil
			}
			return 1, nil
		}
		return 0, emit(out, res, false)
	case "facets":
		f, err := a.filter("demote")
		if err != nil {
			return 2, exitErr{2, err.Error()}
		}
		f.After, f.Before = "", "" // Node facets ignore after/before
		res, err := query.Facets(db, query.FacetOpts{Filter: f, Query: a.str("query")})
		if err != nil {
			return 1, err
		}
		return 0, emit(out, res, true)
	case "skill-counts":
		res, err := query.SkillCounts(db)
		if err != nil {
			return 1, err
		}
		return 0, emit(out, struct {
			Counts   *query.OrderedMap[*query.SkillCount] `json:"counts"`
			Indexing bool                                 `json:"indexing"`
		}{res.Counts, res.Stale > 0}, true)
	case "stats":
		st, err := query.IndexStats(db, dbPath)
		if err != nil {
			return 1, err
		}
		b, err := query.MarshalJS(st)
		if err != nil {
			return 1, err
		}
		b = append([]byte(`{"ok":true,`), b[1:]...)
		var buf bytes.Buffer
		if err := json.Indent(&buf, b, "", "  "); err != nil {
			return 1, err
		}
		buf.WriteByte('\n')
		_, err = out.Write(buf.Bytes())
		return 0, err
	case "tag":
		return runTag(db, a, out)
	case "sync":
		return runSync(db, a, dbPath, out)
	}
	return 2, exitErr{2, "unknown command"}
}

func runSync(db *sql.DB, a args, dbPath string, out io.Writer) (int, error) {
	if a.bools["unlock"] {
		defer os.Remove(filepath.Join(os.TempDir(), "pilot-index.lock")) //nolint:errcheck
	}
	opts := extract.SyncOptions{
		Agent:      or(a.str("agent"), "all"),
		Home:       a.str("home"),
		RecentOnly: a.bools["recent-only"],
		Path:       a.str("path"),
		Terminal:   a.str("terminal"),
		TagsFile:   a.str("tags-file"),
		NoHC:       a.bools["no-hc"],
	}
	if !a.bools["all"] && a.has("budget-ms") {
		n := a.num("budget-ms")
		if math.IsNaN(n) || math.IsInf(n, 0) || n < 0 {
			return 2, exitErr{2, "--budget-ms must be a non-negative number"}
		}
		opts.BudgetMs = int64(n)
	}
	maxFlag := "max-to-index"
	if !a.has(maxFlag) && a.has("limit") {
		maxFlag = "limit"
	}
	if a.has(maxFlag) {
		n := a.num(maxFlag)
		if math.IsNaN(n) || math.IsInf(n, 0) || n <= 0 {
			return 2, exitErr{2, "--" + maxFlag + " must be a positive number"}
		}
		opts.MaxToIndex = int(n)
	}
	res, err := extract.Sync(db, opts)
	if err != nil {
		return 1, err
	}
	return 0, emit(out, struct {
		extract.SyncResult
		DBPath string `json:"dbPath"`
	}{res, dbPath}, true)
}

// runTag appends one ledger row and applies it to session_tags when the
// session is already indexed.
//
//	pilot-sessions tag --agent pi --id <uuid> [--cwd /abs] --tag k=v [--tag k=v ...]
//	pilot-sessions tag --terminal ws/t5 --created-ms 1797255081460 [--cwd /abs] --tag k=v
//	                   [--tags-file path] [--db path]
func runTag(db *sql.DB, a args, out io.Writer) (int, error) {
	rec := tags.Record{
		Ts: tags.Ts{Time: time.Now()}, Agent: a.str("agent"), ID: a.str("id"),
		Terminal: a.str("terminal"), Cwd: a.str("cwd"), Tags: map[string]tags.Values{},
	}
	if rec.Cwd != "" {
		rec.Cwd = query.NormalizeCwd(rec.Cwd)
	}
	if a.has("created-ms") {
		n := a.num("created-ms")
		if !(n > 0) {
			return 2, exitErr{2, "--created-ms must be epoch milliseconds"}
		}
		rec.CreatedMs = int64(n)
	}
	for _, raw := range a.lists["tag"] {
		t, ok := query.ParseTag(raw)
		if !ok {
			return 2, exitErr{2, fmt.Sprintf("invalid --tag %q (want k=v)", raw)}
		}
		if !containsStr(rec.Tags[t.K], t.V) {
			rec.Tags[t.K] = append(rec.Tags[t.K], t.V)
		}
	}
	if err := rec.Validate(); err != nil {
		return 2, exitErr{2, err.Error()}
	}
	path := or(a.str("tags-file"), tags.DefaultPath())
	if err := tags.Append(path, rec); err != nil {
		return 1, err
	}
	key := ""
	applied := false
	if rec.SessionKeyed() {
		var err error
		if key, err = tags.ResolveSessionKey(db, rec.Agent, rec.ID); err != nil {
			return 1, err
		}
		if applied, err = tags.Upsert(db, key, rec.Pairs()); err != nil {
			return 1, err
		}
	}
	var sk *string
	if key != "" {
		sk = &key
	}
	return 0, emit(out, struct {
		Record     tags.Record `json:"record"`
		TagsFile   string      `json:"tagsFile"`
		Applied    bool        `json:"applied"`
		SessionKey *string     `json:"sessionKey"`
	}{rec, path, applied, sk}, true)
}

func containsStr(xs []string, s string) bool {
	for _, x := range xs {
		if x == s {
			return true
		}
	}
	return false
}

// runInspectSession performs a strictly read-only, project-verified, bounded
// session inspection without creating or mutating the SQLite database.
func runInspectSession(a args, dbPath string, out io.Writer) int {
	opts := query.InspectOpts{
		ID:           a.str("id"),
		Project:      a.str("project"),
		Harness:      a.str("harness"),
		Limit:        a.numPtr("limit"),
		MaxBytes:     a.numPtr("max-bytes"),
		MaxTurnBytes: a.numPtr("max-turn-bytes"),
	}
	if _, _, _, _, _, _, verr := query.ValidateInspectOpts(opts); verr != nil {
		emit(out, verr, false) //nolint:errcheck
		return 2
	}
	if dbPath != ":memory:" {
		if _, err := os.Stat(dbPath); err != nil {
			if os.IsNotExist(err) {
				emit(out, &query.InspectError{Code: "NOT_FOUND", Error: "Session index not found"}, false) //nolint:errcheck
				return 1
			}
			emit(out, &query.InspectError{Code: "INTERNAL", Error: err.Error()}, false) //nolint:errcheck
			return 1
		}
	}
	db, err := schema.OpenReadOnly(dbPath)
	if err != nil {
		emit(out, &query.InspectError{Code: "INTERNAL", Error: err.Error()}, false) //nolint:errcheck
		return 1
	}
	defer db.Close()

	res, err := query.InspectSession(db, opts)
	if err != nil {
		emit(out, &query.InspectError{Code: "INTERNAL", Error: err.Error()}, false) //nolint:errcheck
		return 1
	}
	if e, ok := res.(*query.InspectError); ok {
		emit(out, e, false) //nolint:errcheck
		if e.Code == "INVALID_REQUEST" {
			return 2
		}
		return 1
	}
	if err := emit(out, res, false); err != nil {
		return 1
	}
	return 0
}
