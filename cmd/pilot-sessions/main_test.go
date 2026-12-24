package main

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/iurysza/herdr-pilot/internal/schema"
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
	conn, err := schema.Open(db, schema.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	_, err = conn.Exec(`INSERT INTO sessions (key, agent, id, title) VALUES ('pi:/s/a.jsonl','pi','uuid-a','Grinder')`)
	conn.Close()
	if err != nil {
		t.Fatal(err)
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

func TestInspectSessionCLIEndToEnd(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	db := filepath.Join(dir, "s.sqlite")
	tf := filepath.Join(dir, "tags.jsonl")
	missingDB := filepath.Join(dir, "does-not-exist.sqlite")

	// Missing DB must fail closed (exit 1) and NEVER create a stray SQLite file.
	m, out, code := runCLI(t, "inspect-session", "--db", missingDB, "--id", "u1", "--project", "alpha", "--harness", "pi", "--json")
	if code != 1 || m["ok"] != false || m["code"] != "NOT_FOUND" {
		t.Fatalf("missing db: code=%d out=%s", code, out)
	}
	if _, err := os.Stat(missingDB); !os.IsNotExist(err) {
		t.Fatalf("inspect-session must not create missing db file: %v", err)
	}

	// Missing/invalid flags return exit 2 with INVALID_REQUEST.
	badCases := [][]string{
		{"inspect-session", "--db", db, "--json"},
		{"inspect-session", "--db", db, "--id", "u1", "--project", "alpha", "--json"},
		{"inspect-session", "--db", db, "--id", "u1", "--harness", "pi", "--json"},
		{"inspect-session", "--db", db, "--project", "alpha", "--harness", "pi", "--json"},
		{"inspect-session", "--db", db, "--id", "u1", "--project", "alpha", "--harness", "shell", "--json"},
		{"inspect-session", "--db", db, "--id", "u1", "--project", "alpha", "--harness", "pi", "--max-bytes", "nope", "--json"},
		{"inspect-session", "--db", db, "--id", "u1", "--project", "alpha", "--harness", "pi", "--limit", "0", "--json"},
	}
	for _, argv := range badCases {
		m, out, code := runCLI(t, argv...)
		if code != 2 || m["ok"] != false || m["code"] != "INVALID_REQUEST" {
			t.Errorf("%v: got code=%d out=%s, want code=2 INVALID_REQUEST", argv, code, out)
		}
	}

	// Synthetic Pi JSONL transcript with thinking block, toolCall, toolResult, and secrets.
	piDir := filepath.Join(home, ".pi", "agent", "sessions", "--work-alpha--")
	if err := os.MkdirAll(piDir, 0o755); err != nil {
		t.Fatal(err)
	}
	piFile := filepath.Join(piDir, "2026-12-18T10-00-00-000Z_pi-uuid-1.jsonl")
	piLines := strings.Join([]string{
		`{"type":"session","id":"pi-uuid-1","cwd":"/work/alpha","timestamp":"2026-12-18T10:00:00.000Z"}`,
		`{"type":"message","timestamp":"2026-12-18T10:00:01.000Z","message":{"role":"user","content":"Check deploy token ghp_1234567890abcdefghij1234567890"}}`,
		`{"type":"message","timestamp":"2026-12-18T10:00:02.000Z","message":{"role":"assistant","content":[{"type":"thinking","thinking":"PRIVATE_THINKING_BLOCK"},{"type":"toolCall","name":"bash","arguments":{"cmd":"env"}},{"type":"text","text":"<thinking>INLINE_THOUGHT</thinking>Deploy checked with Authorization: Bearer SecretBearerToken1234567890."}]}}`,
		`{"type":"message","timestamp":"2026-12-18T10:00:03.000Z","message":{"role":"toolResult","content":"RAW_TOOL_RESULT_SECRET"}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(piFile, []byte(piLines), 0o600); err != nil {
		t.Fatal(err)
	}

	// Synthetic Claude transcript belonging to project-beta.
	claudeDir := filepath.Join(home, ".claude", "projects", "-work-beta")
	if err := os.MkdirAll(claudeDir, 0o755); err != nil {
		t.Fatal(err)
	}
	claudeFile := filepath.Join(claudeDir, "claude-uuid-2.jsonl")
	claudeLines := strings.Join([]string{
		`{"type":"user","cwd":"/work/beta","timestamp":"2026-12-18T10:05:00.000Z","message":{"content":"Beta private task"}}`,
		`{"type":"assistant","timestamp":"2026-12-18T10:05:01.000Z","message":{"model":"claude-opus","content":[{"type":"thinking","thinking":"CLAUDE_THOUGHT"},{"type":"tool_use","name":"Read","input":{"path":"/etc/hosts"}},{"type":"text","text":"Beta answer ready."}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(claudeFile, []byte(claudeLines), 0o600); err != nil {
		t.Fatal(err)
	}

	// Sync synthetic home into temp DB.
	_, out, code = runCLI(t, "sync", "--db", db, "--home", home, "--no-hc", "--tags-file", tf)
	if code != 0 {
		t.Fatalf("sync failed (%d): %s", code, out)
	}

	// Before tagging: untagged session MUST fail closed (FORBIDDEN).
	m, out, code = runCLI(t, "inspect-session", "--db", db, "--id", "pi-uuid-1", "--project", "alpha", "--harness", "pi", "--json")
	if code != 1 || m["code"] != "FORBIDDEN" {
		t.Fatalf("untagged session should be FORBIDDEN: code=%d out=%s", code, out)
	}

	// Tag pi-uuid-1 -> alpha, claude-uuid-2 -> beta.
	_, out, code = runCLI(t, "tag", "--db", db, "--tags-file", tf, "--agent", "pi", "--id", "pi-uuid-1", "--tag", "project=alpha")
	if code != 0 {
		t.Fatalf("tag pi failed (%d): %s", code, out)
	}
	_, out, code = runCLI(t, "tag", "--db", db, "--tags-file", tf, "--agent", "claude", "--id", "claude-uuid-2", "--tag", "project=beta")
	if code != 0 {
		t.Fatalf("tag claude failed (%d): %s", code, out)
	}

	// Verified Pi session inspect (testing --json in leading position too).
	m, out, code = runCLI(t, "inspect-session", "--json", "--db", db, "--id", "pi-uuid-1", "--project", "alpha", "--harness", "pi")
	if code != 0 || m["ok"] != true {
		t.Fatalf("inspect pi failed: code=%d out=%s", code, out)
	}
	if m["canResume"] != true || m["truncated"] != false || m["cwd"] != "/work/alpha" {
		t.Fatalf("unexpected pi metadata: %s", out)
	}
	argv, _ := m["resumeArgv"].([]any)
	if len(argv) != 3 || argv[0] != "pi" || argv[1] != "--session" || argv[2] != piFile {
		t.Fatalf("unexpected pi resumeArgv: %v", argv)
	}
	msgs, _ := m["messages"].([]any)
	if len(msgs) != 2 {
		t.Fatalf("expected 2 dialogue turns, got %d: %s", len(msgs), out)
	}
	for _, leak := range []string{"PRIVATE_THINKING_BLOCK", "INLINE_THOUGHT", "RAW_TOOL_RESULT_SECRET", "ghp_1234567890abcdefghij1234567890", "SecretBearerToken1234567890"} {
		if strings.Contains(out, leak) {
			t.Errorf("CLI output leaked %q:\n%s", leak, out)
		}
	}
	if !strings.Contains(out, "Bearer [REDACTED]") {
		t.Errorf("expected redacted bearer token in output: %s", out)
	}

	// Cross-project request MUST fail closed without leaking beta content.
	m, out, code = runCLI(t, "inspect-session", "--db", db, "--id", "claude-uuid-2", "--project", "alpha", "--harness", "claude", "--json")
	if code != 1 || m["ok"] != false || m["code"] != "FORBIDDEN" {
		t.Fatalf("cross-project should be FORBIDDEN: code=%d out=%s", code, out)
	}
	for _, leak := range []string{"Beta private task", "Beta answer ready", "/work/beta", "claude-uuid-2"} {
		if strings.Contains(out, leak) {
			t.Errorf("cross-project error leaked %q: %s", leak, out)
		}
	}

	// Expired session: delete the Pi transcript file; history stays readable, canResume flips false.
	if err := os.Remove(piFile); err != nil {
		t.Fatal(err)
	}
	m, out, code = runCLI(t, "inspect-session", "--db", db, "--id", "pi-uuid-1", "--project", "alpha", "--harness", "pi", "--json")
	if code != 0 || m["ok"] != true || m["canResume"] != false {
		t.Fatalf("expired pi inspect: code=%d out=%s", code, out)
	}
	if _, hasArgv := m["resumeArgv"]; hasArgv {
		t.Fatalf("expired pi session must omit resumeArgv: %s", out)
	}
	if msgs, _ := m["messages"].([]any); len(msgs) != 2 {
		t.Fatalf("expired pi session should still return indexed messages: %s", out)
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
