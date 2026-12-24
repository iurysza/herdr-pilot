package query

import (
	"database/sql"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf16"

	"github.com/iurysza/herdr-pilot/internal/schema"
)

const nowMs = 1_800_000_000_000

func openTestDB(t *testing.T) *sql.DB {
	t.Helper()
	Now = func() float64 { return nowMs }
	t.Cleanup(func() { Now = defaultNow })
	db, err := schema.Open(filepath.Join(t.TempDir(), "s.sqlite"), schema.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if _, err := db.Exec(`UPDATE index_meta SET v='0' WHERE k='rebuilding'`); err != nil {
		t.Fatal(err)
	}
	return db
}

var defaultNow = Now

func addSession(t *testing.T, db *sql.DB, key, agent, id, title, cwd string, ageMs float64, msgs ...string) {
	t.Helper()
	up := nowMs - ageMs
	if _, err := db.Exec(`INSERT INTO sessions (key, agent, id, path, cwd, project, title, preview, message_count, created_at, updated_at)
		VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`, key, agent, id, cwd, filepath.Base(cwd), title, title, len(msgs), up, up); err != nil {
		t.Fatal(err)
	}
	for i, m := range msgs {
		role := "user"
		if i%2 == 1 {
			role = "assistant"
		}
		if _, err := db.Exec(`INSERT INTO messages (session_key, msg_idx, role, ts, text) VALUES (?, ?, ?, ?, ?)`, key, i, role, up+float64(i), m); err != nil {
			t.Fatal(err)
		}
	}
}

// u16 returns the JS substring [s, e) of text.
func u16(text string, s, e int) string {
	return string(utf16.Decode(utf16.Encode([]rune(text))[s:e]))
}

func TestHighlightSpansAreUTF16(t *testing.T) {
	cases := []struct{ text, term, want string }{
		{"👑 crown then ação here", "ação", "ação"},
		{"👑👑 São Paulo rocks", "Paulo", "Paulo"},
		{"x 👑 grinder", "grinder", "grinder"},
	}
	for _, c := range cases {
		sn := HighlightTerms(c.text, []Term{{Text: c.term}}, 240, false)
		if !sn.Hit || len(sn.Highlights) != 1 {
			t.Fatalf("%q: no hit: %+v", c.text, sn)
		}
		h := sn.Highlights[0]
		if got := u16(sn.Plain.String(), h.Start, h.End); got != c.want {
			t.Fatalf("%q: span %v -> %q, want %q", c.text, h, got, c.want)
		}
	}
	// 👑 is 2 UTF-16 units: "x 👑 grinder" puts grinder at 5, not 4 (runes) or 7 (bytes).
	sn := HighlightTerms("x 👑 grinder", []Term{{Text: "grinder"}}, 240, false)
	if sn.Highlights[0].Start != 5 {
		t.Fatalf("start = %d, want 5", sn.Highlights[0].Start)
	}
	b, _ := json.Marshal(sn.Snippet)
	if string(b) != `"x 👑 «grinder»"` {
		t.Fatalf("snippet json = %s", b)
	}
}

func TestClampKeepsSurrogatePairsAndSpans(t *testing.T) {
	long := strings.Repeat("👑 ", 200) + "target"
	sn := HighlightTerms(long, []Term{{Text: "target"}}, 50, false)
	if len(sn.Plain) > 50 {
		t.Fatalf("plain len %d > 50", len(sn.Plain))
	}
	h := sn.Highlights[0]
	if got := u16(sn.Plain.String(), h.Start, h.End); got != "target" {
		t.Fatalf("clamped span -> %q", got)
	}
}

func TestParseTagOperator(t *testing.T) {
	p := ParseSearchQuery(`grinder tag:project=agent-infra tag:"role=lead" tag:bad`)
	if p.Text != "grinder" {
		t.Fatalf("text = %q", p.Text)
	}
	want := []TagFilter{{"project", "agent-infra"}, {"role", "lead"}}
	if len(p.Filters.Tags) != 2 || p.Filters.Tags[0] != want[0] || p.Filters.Tags[1] != want[1] {
		t.Fatalf("tags = %+v", p.Filters.Tags)
	}
	// No tag operator: DTO identical to Node (no "tags" key).
	b, _ := json.Marshal(ParseSearchQuery("x").Filters)
	if string(b) != `{"agent":null,"project":null,"days":null,"branch":null,"role":"all"}` {
		t.Fatalf("filters json = %s", b)
	}
}

func TestSearchCascade(t *testing.T) {
	db := openTestDB(t)
	addSession(t, db, "pi:a", "pi", "a", "Grinder work", "/r/a", 3_600_000, "fix the espresso grinder", "done")
	addSession(t, db, "pi:b", "pi", "b", "Other", "/r/b", 7_200_000, "routing table rebuild", "ok")

	cases := []struct {
		q, mode string
		relaxed bool
	}{
		{"espresso grinder", "fts_and", false},
		{"espresso zzznope", "fts_or", true},
		{"rinder", "trigram", false},
		{"outing", "substring", false},
	}
	for _, c := range cases {
		res, err := Search(db, c.q, SearchOpts{})
		if err != nil {
			t.Fatal(err)
		}
		if res.MatchMode != c.mode || (res.RelaxedFrom != nil) != c.relaxed || len(res.Sessions) == 0 {
			t.Fatalf("%q: mode=%s relaxed=%v n=%d", c.q, res.MatchMode, res.RelaxedFrom, len(res.Sessions))
		}
	}
	res, _ := Search(db, `"espresso zzznope"`, SearchOpts{})
	if len(res.Sessions) != 0 || res.MatchMode != "fts_and" {
		t.Fatalf("exact phrase should not relax: %+v", res)
	}
}

func TestExcludeSessionCountsHidden(t *testing.T) {
	db := openTestDB(t)
	addSession(t, db, "pi:/x/a.jsonl", "pi", "uuid-a", "Grinder A", "/r", 1000, "grinder one")
	addSession(t, db, "claude:b", "claude", "b", "Grinder B", "/r", 2000, "grinder two")
	for _, ex := range []string{"pi:/x/a.jsonl", "uuid-a"} {
		res, err := Search(db, "grinder", SearchOpts{ExcludeSession: []string{ex}})
		if err != nil {
			t.Fatal(err)
		}
		if res.HiddenExcluded != 1 || len(res.Sessions) != 1 || res.Sessions[0].Key != "claude:b" {
			t.Fatalf("exclude %q: hidden=%d sessions=%d", ex, res.HiddenExcluded, len(res.Sessions))
		}
	}
	lr, _ := List(db, ListOpts{ExcludeSession: []string{"b"}})
	if lr.HiddenExcluded != 1 || lr.Total != 1 {
		t.Fatalf("list exclude: %+v", lr)
	}
}

func TestTagFilterTagsMapAndFacets(t *testing.T) {
	db := openTestDB(t)
	addSession(t, db, "pi:a", "pi", "a", "Grinder A", "/r", 1000, "grinder one")
	addSession(t, db, "pi:b", "pi", "b", "Grinder B", "/r", 2000, "grinder two")
	for _, kv := range [][3]string{{"pi:a", "project", "agent-infra"}, {"pi:a", "role", "lead"}, {"pi:a", "role", "worker"}, {"pi:b", "project", "proj"}} {
		if _, err := db.Exec(`INSERT INTO session_tags VALUES (?, ?, ?)`, kv[0], kv[1], kv[2]); err != nil {
			t.Fatal(err)
		}
	}
	res, err := Search(db, "grinder tag:project=agent-infra", SearchOpts{})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Sessions) != 1 || res.Sessions[0].Key != "pi:a" {
		t.Fatalf("tag op filter: %+v", res.Sessions)
	}
	b, _ := json.Marshal(res.Sessions[0].Tags)
	if string(b) != `{"project":["agent-infra"],"role":["lead","worker"]}` {
		t.Fatalf("tags map = %s", b)
	}
	lr, _ := List(db, ListOpts{Filter: Filter{Tags: []TagFilter{{"role", "lead"}, {"role", "worker"}}}})
	if len(lr.Sessions) != 1 || lr.Total != 1 {
		t.Fatalf("conjunctive tags: %+v", lr)
	}
	lr, _ = List(db, ListOpts{Filter: Filter{Tags: []TagFilter{{"project", "nope"}}}})
	if len(lr.Sessions) != 0 {
		t.Fatalf("unknown tag should match nothing")
	}
	fr, err := Facets(db, FacetOpts{})
	if err != nil {
		t.Fatal(err)
	}
	if len(fr.Tags) != 4 {
		t.Fatalf("tag facets: %+v", fr.Tags)
	}
	fr, _ = Facets(db, FacetOpts{Filter: Filter{Tags: []TagFilter{{"project", "proj"}}}})
	if fr.Total != 1 || len(fr.Tags) != 1 || fr.Tags[0].V != "proj" {
		t.Fatalf("filtered tag facets: total=%v %+v", fr.Total, fr.Tags)
	}
	// Untagged results carry no tags key (Node-identical DTO).
	if _, err := db.Exec(`DELETE FROM session_tags`); err != nil {
		t.Fatal(err)
	}
	res, _ = Search(db, "grinder", SearchOpts{})
	b, _ = MarshalJS(res.Sessions[0])
	if strings.Contains(string(b), `"tags"`) {
		t.Fatalf("untagged session has tags key: %s", b)
	}
}

func TestTagsCascadeOnSessionDelete(t *testing.T) {
	db := openTestDB(t)
	addSession(t, db, "pi:a", "pi", "a", "A", "/r", 1000)
	for _, q := range []string{`INSERT INTO session_tags VALUES ('pi:a','k','v')`, `DELETE FROM sessions WHERE key='pi:a'`} {
		if res, err := db.Exec(q); err != nil {
			t.Fatal(err)
		} else if n, _ := res.RowsAffected(); n != 1 {
			t.Fatalf("%s: %d rows", q, n)
		}
	}
	var n int
	if err := db.QueryRow(`SELECT COUNT(*) FROM session_tags`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 0 {
		t.Fatalf("delete did not cascade: %d", n)
	}
}

func TestMaxCharsBudgetUsesUTF16(t *testing.T) {
	db := openTestDB(t)
	addSession(t, db, "pi:a", "pi", "a", "👑👑 one", "/r", 1000, "👑 grinder")
	addSession(t, db, "pi:b", "pi", "b", "👑👑 two", "/r", 2000, "👑 grinder")
	search := func(maxChars float64) SearchResult {
		t.Helper()
		res, err := Search(db, "grinder", SearchOpts{MaxChars: maxChars})
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	budget := 0
	for _, s := range search(0).Sessions {
		budget += len(utf16.Encode([]rune(s.Title+s.Snippet.String()))) + 120
	}
	if got := search(float64(budget)); len(got.Sessions) != 2 || got.Truncated {
		t.Fatalf("exact budget: sessions=%d truncated=%v", len(got.Sessions), got.Truncated)
	}
	if got := search(float64(budget - 1)); len(got.Sessions) != 1 || !got.Truncated {
		t.Fatalf("one unit short: sessions=%d truncated=%v", len(got.Sessions), got.Truncated)
	}
}
