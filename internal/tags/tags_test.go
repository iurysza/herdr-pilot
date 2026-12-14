package tags

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/iurysza/herdr-pilot/internal/schema"
)

// Rows exactly as proj writes them today, plus epoch-ms ts and array values.
const ledger = `{"ts":"2026-12-14T12:00:00.123Z","agent":"pi","id":"11111111-aaaa-4aaa-8aaa-111111111111","cwd":"/Users/me/pilot","tags":{"project":"agent-infra","role":"worker"}}
{"ts":1797255081460,"terminal":"iury-souza/t5","created_ms":1797255081460,"cwd":"/Users/me/pilot","tags":{"project":["agent-infra","proj"]}}
not json
{"ts":"2026-12-14T12:00:00Z","tags":{"a":"b"}}
{"ts":"2026-12-14T12:00:00Z","agent":"pi","id":"x","tags":{}}

`

func TestReadAllAcceptsBothShapesAndTsForms(t *testing.T) {
	recs, bad, err := ReadAll(strings.NewReader(ledger))
	if err != nil {
		t.Fatal(err)
	}
	if len(recs) != 2 || bad != 3 {
		t.Fatalf("recs=%d bad=%d", len(recs), bad)
	}
	if !recs[0].SessionKeyed() || recs[0].Ts.UnixMilli() != 1797249600123 {
		t.Fatalf("row0: %+v", recs[0])
	}
	if recs[1].SessionKeyed() || recs[1].Terminal != "iury-souza/t5" || recs[1].Ts.UnixMilli() != 1797255081460 {
		t.Fatalf("row1: %+v", recs[1])
	}
	if got := recs[1].Pairs(); len(got) != 2 || got[1][1] != "proj" {
		t.Fatalf("pairs: %v", got)
	}
}

func TestAppendWritesRFC3339AndRoundTrips(t *testing.T) {
	p := filepath.Join(t.TempDir(), "nested", "tags.jsonl")
	ts := time.UnixMilli(1797255081460)
	r := Record{Ts: Ts{ts}, Terminal: "ws/t5", CreatedMs: 1797255081460, Cwd: "/abs", Tags: map[string]Values{"k": {"v"}}}
	if err := Append(p, r); err != nil {
		t.Fatal(err)
	}
	if err := Append(p, Record{Agent: "pi", Tags: map[string]Values{"k": {"v"}}}); err != ErrNoIdentity {
		t.Fatalf("want ErrNoIdentity, got %v", err)
	}
	b, _ := os.ReadFile(p)
	want := `{"ts":"2026-12-14T13:31:21.460Z","terminal":"ws/t5","created_ms":1797255081460,"cwd":"/abs","tags":{"k":"v"}}` + "\n"
	if string(b) != want {
		t.Fatalf("ledger line:\n got %s\nwant %s", b, want)
	}
	var back Record
	if err := json.Unmarshal(b, &back); err != nil || !back.Ts.Equal(ts) {
		t.Fatalf("round trip: %v %v", err, back.Ts)
	}
}

func TestResolveAndUpsert(t *testing.T) {
	db, err := schema.Open(filepath.Join(t.TempDir(), "s.sqlite"), schema.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.Exec(`INSERT INTO sessions (key, agent, id) VALUES ('pi:/x/s.jsonl', 'pi', 'uuid-1'), ('claude:c1', 'claude', 'c1')`) //nolint:errcheck
	for _, c := range [][3]string{{"pi", "uuid-1", "pi:/x/s.jsonl"}, {"claude", "c1", "claude:c1"}, {"pi", "missing", ""}, {"claude", "uuid-1", ""}} {
		k, err := ResolveSessionKey(db, c[0], c[1])
		if err != nil || k != c[2] {
			t.Fatalf("resolve %v: %q %v", c, k, err)
		}
	}
	pairs := [][2]string{{"project", "agent-infra"}, {"role", "lead"}}
	for i := 0; i < 2; i++ { // idempotent
		ok, err := Upsert(db, "pi:/x/s.jsonl", pairs)
		if err != nil || !ok {
			t.Fatalf("upsert: %v %v", ok, err)
		}
	}
	var n int
	db.QueryRow(`SELECT COUNT(*) FROM session_tags`).Scan(&n) //nolint:errcheck
	if n != 2 {
		t.Fatalf("rows = %d", n)
	}
	if ok, _ := Upsert(db, "", pairs); ok {
		t.Fatal("empty key should not apply")
	}
}

func TestDefaultPathHonorsXDG(t *testing.T) {
	t.Setenv("XDG_STATE_HOME", "/tmp/xs")
	if DefaultPath() != "/tmp/xs/session-tags/tags.jsonl" {
		t.Fatal(DefaultPath())
	}
}
