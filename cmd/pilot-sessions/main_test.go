package main

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func runCLI(t *testing.T, args ...string) (map[string]any, string, int) {
	t.Helper()
	var out, errb bytes.Buffer
	code := run(args, &out, &errb)
	var m map[string]any
	_ = json.Unmarshal(out.Bytes(), &m)
	return m, out.String() + errb.String(), code
}

func TestExitCodes(t *testing.T) {
	db := filepath.Join(t.TempDir(), "s.sqlite")
	cases := []struct {
		args []string
		code int
	}{
		{nil, 2},
		{[]string{"bogus"}, 2},
		{[]string{"read", "--db", db}, 2},
		{[]string{"read", "--db", db, "--session", "nope"}, 1},
		{[]string{"search", "--db", db, "x"}, 0},
		{[]string{"search", "--db", db, "--tag", "noequals"}, 2},
		{[]string{"list", "--db", db}, 0},
		{[]string{"facets", "--db", db}, 0},
		{[]string{"skill-counts", "--db", db}, 0},
		{[]string{"stats", "--db", db}, 0},
		{[]string{"tag", "--db", db, "--tags-file", filepath.Join(t.TempDir(), "t.jsonl"), "--tag", "k=v"}, 2},
		{[]string{"sync", "--db", db, "--home", t.TempDir(), "--no-hc", "--tags-file", filepath.Join(t.TempDir(), "t.jsonl")}, 0},
		{[]string{"sync", "--db", db, "--budget-ms", "nope"}, 2},
		{[]string{"sync", "--db", db, "--max-to-index", "0"}, 2},
		{[]string{"search", "--db", "/dev/null/x/s.sqlite", "x"}, 1},
	}
	for _, c := range cases {
		_, out, code := runCLI(t, c.args...)
		if code != c.code {
			t.Errorf("%v: code %d, want %d (%s)", c.args, code, c.code, out)
		}
	}
}

func TestTagCommand(t *testing.T) {
	dir := t.TempDir()
	db := filepath.Join(dir, "s.sqlite")
	tf := filepath.Join(dir, "tags.jsonl")
	// Create schema, then a session.
	runCLI(t, "stats", "--db", db)
	if out, err := exec.Command("sqlite3", db, `INSERT INTO sessions (key, agent, id, title) VALUES ('pi:/s/a.jsonl','pi','uuid-a','Grinder')`).CombinedOutput(); err != nil {
		t.Skipf("sqlite3 CLI unavailable: %v %s", err, out)
	}

	m, out, code := runCLI(t, "tag", "--db", db, "--tags-file", tf, "--agent", "pi", "--id", "uuid-a", "--cwd", "/abs/", "--tag", "project=agent-infra", "--tag", "role=lead", "--tag", "role=lead")
	if code != 0 || m["applied"] != true || m["sessionKey"] != "pi:/s/a.jsonl" {
		t.Fatalf("tag session: %d %s", code, out)
	}
	m, out, code = runCLI(t, "tag", "--db", db, "--tags-file", tf, "--terminal", "ws/t5", "--created-ms", "1797255081460", "--tag", "project=agent-infra")
	if code != 0 || m["applied"] != false || m["sessionKey"] != nil {
		t.Fatalf("tag terminal: %d %s", code, out)
	}
	b, _ := os.ReadFile(tf)
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	if len(lines) != 2 || !strings.Contains(lines[0], `"agent":"pi","id":"uuid-a","cwd":"/abs","tags":{"project":"agent-infra","role":"lead"}`) ||
		!strings.Contains(lines[1], `"terminal":"ws/t5","created_ms":1797255081460,`) {
		t.Fatalf("ledger:\n%s", b)
	}

	m, out, _ = runCLI(t, "list", "--db", db, "--tag", "role=lead")
	ss, _ := m["sessions"].([]any)
	if len(ss) != 1 {
		t.Fatalf("list --tag: %s", out)
	}
	tags := ss[0].(map[string]any)["tags"].(map[string]any)
	if len(tags["role"].([]any)) != 1 {
		t.Fatalf("tags: %v", tags)
	}
	m, _, _ = runCLI(t, "read", "--db", db, "--session", "uuid-a")
	if m["session"].(map[string]any)["tags"] == nil {
		t.Fatal("read missing tags")
	}
	m, _, _ = runCLI(t, "facets", "--db", db)
	if fs, _ := m["tags"].([]any); len(fs) != 2 {
		t.Fatalf("facets tags: %v", m["tags"])
	}
}

// TestGoldenParity builds the fixture with the real Node indexer and diffs
// every case in scripts/golden/cases.txt. Skips when node/jq are missing.
func TestGoldenParity(t *testing.T) {
	for _, tool := range []string{"node", "jq"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s not on PATH", tool)
		}
	}
	root, _ := filepath.Abs("../..")
	bin := filepath.Join(t.TempDir(), "pilot-sessions")
	if out, err := exec.Command(filepath.Join(root, "scripts/build-native.sh"), bin).CombinedOutput(); err != nil {
		t.Fatalf("build: %v\n%s", err, out)
	}
	cmd := exec.Command(filepath.Join(root, "scripts/golden/compare.sh"), bin, t.TempDir())
	out, err := cmd.CombinedOutput()
	t.Log(strings.TrimSpace(string(out)))
	if err != nil {
		t.Fatalf("golden parity failed: %v", err)
	}
}
