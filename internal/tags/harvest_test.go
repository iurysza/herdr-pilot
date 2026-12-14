package tags

import (
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"reflect"
	"sort"
	"testing"

	"github.com/iurysza/herdr-pilot/internal/schema"
)

type mockHC struct {
	list []TerminalInfo
	byID map[string]TerminalInfo
	err  error
}

func (m mockHC) List(context.Context) ([]TerminalInfo, error) {
	if m.err != nil {
		return nil, m.err
	}
	out := make([]TerminalInfo, len(m.list))
	copy(out, m.list)
	return out, nil
}

func (m mockHC) Get(_ context.Context, addr string) (*TerminalInfo, error) {
	if m.err != nil {
		return nil, m.err
	}
	short := shortTerminalAddr(addr)
	if ti, ok := m.byID[short]; ok {
		cp := ti
		return &cp, nil
	}
	for _, ti := range m.list {
		if shortTerminalAddr(ti.Address) == short {
			cp := ti
			return &cp, nil
		}
	}
	return nil, errors.New("terminal not found")
}

func readSessionTags(t *testing.T, db *sql.DB, key string) map[string][]string {
	t.Helper()
	rows, err := db.Query(`SELECT k, v FROM session_tags WHERE session_key = ? ORDER BY k, v`, key)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	out := map[string][]string{}
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			t.Fatal(err)
		}
		out[k] = append(out[k], v)
	}
	return out
}

func TestParseHCListJSONBothShapes(t *testing.T) {
	wrapped := `{"hidden_finished":2,"terminals":[{"address":"t1","agent":"pi","cwd":"/a"}]}`
	ts, err := ParseHCListJSON([]byte(wrapped))
	if err != nil || len(ts) != 1 || ts[0].Address != "t1" {
		t.Fatalf("wrapped: %v %+v", err, ts)
	}
	bare := `[{"address":"t2","agent":"claude-code","cwd":"/b"}]`
	ts, err = ParseHCListJSON([]byte(bare))
	if err != nil || len(ts) != 1 || ts[0].Address != "t2" {
		t.Fatalf("bare: %v %+v", err, ts)
	}
}

func TestIsInternalLabelAndGenericExtraction(t *testing.T) {
	labels := map[string]string{
		"herdr.seen":      "12",
		"herdr.space":     "sp1",
		"herdr.tab":       "tb1",
		"where":           "Agent Infra / Lead",
		"pi.session":      "Human Title Never An ID",
		"pi.session.id":   "uuid-1",
		"pi.session.file": "/x/a.jsonl",
		"claude.session":  "cl-1",
		"codex.session":   "cx-1",
		"session.id":      "s1",
		"project":         "agent-infra",
		"project.role":    "worker",
		"project.title":   "Go Search Slice 2",
		"card":            "crd_123",
		"parent":          "iury-souza/t28c",
		"team":            "platform", // arbitrary non-proj custom label
		"empty":           "   ",
	}
	got := ExtractGenericTags(labels)
	want := [][2]string{
		{"card", "crd_123"},
		{"parent", "iury-souza/t28c"},
		{"project", "agent-infra"},
		{"project.role", "worker"},
		{"project.title", "Go Search Slice 2"},
		{"team", "platform"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ExtractGenericTags:\n got %v\nwant %v", got, want)
	}
}

func TestResolveTerminalPiSessionVsPiSessionID(t *testing.T) {
	db, err := schema.Open(filepath.Join(t.TempDir(), "s.sqlite"), schema.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	_, err = db.Exec(`
		INSERT INTO sessions (key, agent, id, path, cwd, created_at, updated_at) VALUES
		('pi:/home/.pi/a.jsonl', 'pi', 'uuid-real', '/home/.pi/a.jsonl', '/work/pilot', 1700000000000, 1700000005000),
		('pi:/home/.pi/fake.jsonl', 'pi', 'Human Title', '/home/.pi/fake.jsonl', '/work/other', 1700000000000, 1700000005000),
		('claude:cl-99', 'claude', 'cl-99', '/home/.claude/cl-99.jsonl', '/work/media', 1700000010000, 1700000020000),
		('codex:cx-1', 'codex', 'cx-1', '/home/.codex/cx-1.jsonl', '/work/codex', 1700000100000, 1700000110000),
		('agy:agy-1', 'agy', 'agy-1', '/home/.gemini/agy-1.jsonl', '/work/agy', 1700000200000, 1700000210000),
		('opencode:oc-1', 'opencode', 'oc-1', '', '/work/oc', 1700000300000, 1700000310000)
	`)
	if err != nil {
		t.Fatal(err)
	}

	// 1. pi.session MUST NOT be used as an ID (it's a human title!).
	h, err := ResolveTerminalSession(db, TerminalInfo{
		Address: "t1",
		Agent:   "pi",
		Labels:  map[string]string{"pi.session": "Human Title"},
	})
	if err != nil || h.SessionKey != "" {
		t.Fatalf("pi.session must not resolve as ID, got %+v err=%v", h, err)
	}

	// 2. pi.session.id resolves via (agent, id) -> "pi:<file path>".
	h, err = ResolveTerminalSession(db, TerminalInfo{
		Address: "t2",
		Agent:   "pi",
		Labels:  map[string]string{"pi.session": "Human Title", "pi.session.id": "uuid-real"},
	})
	if err != nil || h.SessionKey != "pi:/home/.pi/a.jsonl" {
		t.Fatalf("pi.session.id: got %+v err=%v", h, err)
	}

	// 3. pi.session.file resolves directly.
	h, err = ResolveTerminalSession(db, TerminalInfo{
		Address: "t3",
		Agent:   "pi",
		Labels:  map[string]string{"pi.session.file": "/home/.pi/a.jsonl"},
	})
	if err != nil || h.SessionKey != "pi:/home/.pi/a.jsonl" {
		t.Fatalf("pi.session.file: got %+v err=%v", h, err)
	}

	// 4. claude.session resolves Claude session.
	h, err = ResolveTerminalSession(db, TerminalInfo{
		Address: "t4",
		Agent:   "claude-code",
		Labels:  map[string]string{"claude.session": "cl-99"},
	})
	if err != nil || h.SessionKey != "claude:cl-99" {
		t.Fatalf("claude.session: got %+v err=%v", h, err)
	}

	// 5. Codex fallback via (cwd, created_ms) window.
	h, err = ResolveTerminalSession(db, TerminalInfo{
		Address:   "t5",
		Agent:     "codex",
		Cwd:       "/work/codex/",
		CreatedMs: 1700000098000,
	})
	if err != nil || h.SessionKey != "codex:cx-1" {
		t.Fatalf("codex cwd+created_ms: got %+v err=%v", h, err)
	}

	// 6. Agy fallback via foreground argv (--resume) or (cwd, created_ms).
	h, err = ResolveTerminalSession(db, TerminalInfo{
		Address:    "t6",
		Agent:      "zsh",
		Status:     &TerminalStatus{App: "antigravity"},
		Foreground: &TerminalFG{Argv: []string{"agy", "--resume", "agy-1"}},
	})
	if err != nil || h.SessionKey != "agy:agy-1" {
		t.Fatalf("agy argv: got %+v err=%v", h, err)
	}

	// 7. OpenCode fallback via argv (-s).
	h, err = ResolveTerminalSession(db, TerminalInfo{
		Address: "t7",
		Agent:   "opencode",
		Argv:    []string{"opencode", "-s", "oc-1"},
	})
	if err != nil || h.SessionKey != "opencode:oc-1" {
		t.Fatalf("opencode argv: got %+v err=%v", h, err)
	}
}

func TestHarvestLedgerAndLiveHC(t *testing.T) {
	dir := t.TempDir()
	db, err := schema.Open(filepath.Join(dir, "s.sqlite"), schema.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	_, err = db.Exec(`
		INSERT INTO sessions (key, agent, id, path, cwd, created_at, updated_at) VALUES
		('pi:/home/.pi/sess-1.jsonl', 'pi', '11111111-aaaa-4aaa-8aaa-111111111111', '/home/.pi/sess-1.jsonl', '/work/pilot', 1797257000000, 1797257050000),
		('codex:cx-live', 'codex', 'cx-live', '/home/.codex/cx-live.jsonl', '/work/codex', 1797257100000, 1797257150000),
		('agy:agy-gone', 'agy', 'agy-gone', '/home/.gemini/agy-gone.jsonl', '/work/agy-unique', 1797257200000, 1797257250000),
		('codex:ambig-1', 'codex', 'ambig-1', '', '/work/ambig', 1797257300000, 1797257310000),
		('codex:ambig-2', 'codex', 'ambig-2', '', '/work/ambig', 1797257305000, 1797257315000)
	`)
	if err != nil {
		t.Fatal(err)
	}

	tf := filepath.Join(dir, "tags.jsonl")
	// 1. Session-keyed Pi row (resolves via agent+id -> pi:<file path>).
	if err := Append(tf, Record{
		Agent: "pi",
		ID:    "11111111-aaaa-4aaa-8aaa-111111111111",
		Cwd:   "/work/pilot",
		Tags:  map[string]Values{"project": {"agent-infra"}, "origin": {"ledger"}},
	}); err != nil {
		t.Fatal(err)
	}
	// 2. Terminal-keyed row bound via live hc terminal.
	if err := Append(tf, Record{
		Terminal:  "iury-souza/t90",
		CreatedMs: 1797257099000,
		Cwd:       "/work/codex",
		Tags:      map[string]Values{"card": {"crd_codex"}, "role": {"worker"}},
	}); err != nil {
		t.Fatal(err)
	}
	// 3. Terminal-keyed row whose terminal was already hc rm'd -> unambiguous (cwd, created_at) fallback.
	if err := Append(tf, Record{
		Terminal:  "iury-souza/t91",
		CreatedMs: 1797257198000,
		Cwd:       "/work/agy-unique/",
		Tags:      map[string]Values{"project": {"media"}, "env": {"prod"}},
	}); err != nil {
		t.Fatal(err)
	}
	// 4. Terminal-keyed row in an ambiguous cwd (2 sessions in window) -> MUST NOT guess.
	if err := Append(tf, Record{
		Terminal:  "iury-souza/t92",
		CreatedMs: 1797257299000,
		Cwd:       "/work/ambig",
		Tags:      map[string]Values{"project": {"should-not-bind"}},
	}); err != nil {
		t.Fatal(err)
	}
	// 5. Reused terminal address t90 from a different day -> created_ms mismatch -> MUST NOT bind.
	if err := Append(tf, Record{
		Terminal:  "iury-souza/t90",
		CreatedMs: 1700000000000,
		Cwd:       "/work/elsewhere",
		Tags:      map[string]Values{"stale": {"no"}},
	}); err != nil {
		t.Fatal(err)
	}

	hc := mockHC{
		list: []TerminalInfo{
			{
				Address:   "t88",
				Agent:     "pi",
				Cwd:       "/work/pilot",
				CreatedMs: 1797257000000,
				Labels: map[string]string{
					"herdr.seen":      "5",
					"where":           "Agent Infra / Worker",
					"pi.session":      "Go Search Slice 2",
					"pi.session.id":   "11111111-aaaa-4aaa-8aaa-111111111111",
					"pi.session.file": "/home/.pi/sess-1.jsonl",
					"project":         "agent-infra",
					"project.role":    "worker",
					"card":            "crd_live",
					"custom.tag":      "blue",
				},
			},
			{
				Address:   "t90",
				Agent:     "codex",
				Cwd:       "/work/codex",
				CreatedMs: 1797257098000,
				Labels: map[string]string{
					"herdr.tab": "tb90",
					"where":     "Codex Space",
					"project":   "codex-proj",
				},
			},
		},
	}

	res, err := Harvest(db, HarvestOptions{TagsFile: tf, HC: hc})
	if err != nil {
		t.Fatal(err)
	}
	if res.LedgerRows != 5 || res.LedgerApplied != 3 || res.TerminalApplied != 2 {
		t.Fatalf("unexpected harvest result: %+v", res)
	}

	piTags := readSessionTags(t, db, "pi:/home/.pi/sess-1.jsonl")
	wantPi := map[string][]string{
		"card":         {"crd_live"},
		"custom.tag":   {"blue"},
		"origin":       {"ledger"},
		"project":      {"agent-infra"},
		"project.role": {"worker"},
	}
	if !reflect.DeepEqual(piTags, wantPi) {
		t.Fatalf("pi tags:\n got %v\nwant %v", piTags, wantPi)
	}

	cxTags := readSessionTags(t, db, "codex:cx-live")
	wantCx := map[string][]string{
		"card":    {"crd_codex"},
		"project": {"codex-proj"},
		"role":    {"worker"},
	}
	if !reflect.DeepEqual(cxTags, wantCx) {
		t.Fatalf("codex tags:\n got %v\nwant %v", cxTags, wantCx)
	}

	agyTags := readSessionTags(t, db, "agy:agy-gone")
	wantAgy := map[string][]string{
		"env":     {"prod"},
		"project": {"media"},
	}
	if !reflect.DeepEqual(agyTags, wantAgy) {
		t.Fatalf("agy tags:\n got %v\nwant %v", agyTags, wantAgy)
	}

	if len(readSessionTags(t, db, "codex:ambig-1")) != 0 || len(readSessionTags(t, db, "codex:ambig-2")) != 0 {
		t.Fatal("ambiguous cwd sessions should not receive tags")
	}

	// Simulate hc rm (terminals gone) and re-run Harvest: persisted tags survive!
	_, err = Harvest(db, HarvestOptions{TagsFile: tf, HC: mockHC{}})
	if err != nil {
		t.Fatal(err)
	}
	if got := readSessionTags(t, db, "pi:/home/.pi/sess-1.jsonl"); !reflect.DeepEqual(got, wantPi) {
		t.Fatalf("tags should survive after hc rm: %v", got)
	}

	// Verify graceful skip when hc returns error or NoHC is true.
	if _, err := Harvest(db, HarvestOptions{TagsFile: tf, HC: mockHC{err: errors.New("hc not running")}}); err != nil {
		t.Fatalf("hc error should be skipped gracefully, got %v", err)
	}
	if _, err := Harvest(db, HarvestOptions{TagsFile: tf, NoHC: true}); err != nil {
		t.Fatalf("NoHC should succeed, got %v", err)
	}
	_ = sort.Strings
}
