package extract

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/iurysza/herdr-pilot/internal/schema"
	"github.com/iurysza/herdr-pilot/internal/tags"
)

func TestScanJSONLZeroAllocToolResultSkipAndCap(t *testing.T) {
	// Build a 2 MB Pi toolResult line sandwiched between two real messages.
	bigPayload := strings.Repeat("A", 2*1024*1024)
	var buf bytes.Buffer
	buf.WriteString(`{"type":"session","id":"s1","cwd":"/work/a","timestamp":"2026-12-14T10:00:00Z"}` + "\n")
	buf.WriteString(`{"type":"message","timestamp":"2026-12-14T10:00:01Z","message":{"role":"toolResult","content":[{"type":"text","text":"` + bigPayload + `"}]}}` + "\n")
	longTurn := strings.Repeat("x", MaxTurnChars+5000)
	buf.WriteString(`{"type":"message","timestamp":"2026-12-14T10:00:02Z","message":{"role":"user","content":"` + longTurn + `"}}` + "\n")
	raw := buf.Bytes()

	// Verify toolResult-only stream skips with 0 allocs inside ScanJSONLReader.
	trOnly := []byte(`{"type":"message","message":{"role":"toolResult","content":"` + bigPayload + `"}}` + "\n")
	allocs := testing.AllocsPerRun(5, func() {
		if err := ScanJSONLReader(bytes.NewReader(trOnly), skipPiLine, func([]byte) {
			t.Fatal("toolResult should have been skipped")
		}); err != nil {
			t.Fatal(err)
		}
	})
	// Only bytes.NewReader allocates 1 small struct; zero multi-MB line allocs.
	if allocs > 2 {
		t.Fatalf("expected <=2 tiny allocs when skipping 2MB toolResult, got %.1f", allocs)
	}

	// Verify ParsePi parses the file, skips toolResult, and caps turn at MaxTurnChars.
	f := filepath.Join(t.TempDir(), "s1.jsonl")
	if err := os.WriteFile(f, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	st, _ := os.Stat(f)
	rec, err := ParsePi(Candidate{
		Key: "pi:" + f, Agent: "pi", File: f,
		Mtime: st.ModTime().UnixMilli(), Size: st.Size(), UpdatedAt: st.ModTime().UnixMilli(),
	})
	if err != nil {
		t.Fatal(err)
	}
	if rec.MessageCount != 1 || len(rec.Messages[0].Text) != MaxTurnChars {
		t.Fatalf("got count=%d len=%d want count=1 len=%d", rec.MessageCount, len(rec.Messages[0].Text), MaxTurnChars)
	}
}

func TestPolymorphicTimestampAndContent(t *testing.T) {
	tsCases := []struct {
		raw  string
		want int64
	}{
		{`"2026-11-24T23:05:07.673Z"`, 1795561507673},
		{`"2026-11-24 23:05:07.673896+00:00"`, 1795561507673},
		{`1795561507`, 1795561507000},
		{`1795561507673`, 1795561507673},
		{`null`, 0},
		{`""`, 0},
	}
	for _, tc := range tsCases {
		got := ParseTimestampRaw(json.RawMessage(tc.raw))
		if got != tc.want {
			t.Errorf("ParseTimestampRaw(%s) = %d, want %d", tc.raw, got, tc.want)
		}
	}

	if got := ExtractTextBlock(json.RawMessage(`"hello world"`)); got != "hello world" {
		t.Fatalf("string content: %q", got)
	}
	blocks := `["first", {"type":"text","text":"second"}, {"type":"output_text","text":"third"}, {"type":"image","data":"xxx"}, {"type":"input_text","text":"fourth"}]`
	if got := ExtractTextBlock(json.RawMessage(blocks)); got != "first\nsecond\nthird\nfourth" {
		t.Fatalf("block content: %q", got)
	}
}

type sessionRow struct {
	Key, Agent, ID, Path, Cwd, Project, Branch, Model, Title, Preview, Meta, ParentKey string
	IsSubagent, MsgCount, UserCount, AsstCount                                         int
	CreatedAt, UpdatedAt, FileMtime, FileSize                                          int64
}

type messageRow struct {
	SessionKey, Role, Text string
	MsgIdx                 int
	Ts                     int64
}

type skillRow struct {
	SessionKey, Agent, SkillName string
	UserInvoked, AgentInvoked    int
	UsedAt                       int64
}

func dumpDB(t *testing.T, db *sql.DB) ([]sessionRow, []messageRow, []skillRow) {
	t.Helper()
	var ss []sessionRow
	rows, err := db.Query(`
		SELECT key, agent, id, path, cwd, project, branch, model, title, preview, meta,
		       parent_key, is_subagent, message_count, user_message_count, assistant_message_count,
		       created_at, updated_at, file_mtime, file_size
		FROM sessions ORDER BY key
	`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var r sessionRow
		if err := rows.Scan(&r.Key, &r.Agent, &r.ID, &r.Path, &r.Cwd, &r.Project, &r.Branch, &r.Model,
			&r.Title, &r.Preview, &r.Meta, &r.ParentKey, &r.IsSubagent, &r.MsgCount, &r.UserCount,
			&r.AsstCount, &r.CreatedAt, &r.UpdatedAt, &r.FileMtime, &r.FileSize); err != nil {
			rows.Close()
			t.Fatal(err)
		}
		ss = append(ss, r)
	}
	rows.Close()

	var ms []messageRow
	rows, err = db.Query(`SELECT session_key, msg_idx, role, ts, text FROM messages ORDER BY session_key, msg_idx`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var m messageRow
		if err := rows.Scan(&m.SessionKey, &m.MsgIdx, &m.Role, &m.Ts, &m.Text); err != nil {
			rows.Close()
			t.Fatal(err)
		}
		ms = append(ms, m)
	}
	rows.Close()

	var sks []skillRow
	rows, err = db.Query(`SELECT session_key, agent, skill_name, user_invoked, agent_invoked, used_at FROM skill_uses ORDER BY session_key, skill_name`)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var s skillRow
		if err := rows.Scan(&s.SessionKey, &s.Agent, &s.SkillName, &s.UserInvoked, &s.AgentInvoked, &s.UsedAt); err != nil {
			rows.Close()
			t.Fatal(err)
		}
		sks = append(sks, s)
	}
	rows.Close()
	return ss, ms, sks
}

func buildAllSixHarnessFixture(t *testing.T, home string) {
	t.Helper()
	tBase := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	writeFileWithMtime := func(path, content string, mtime time.Time) {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, mtime, mtime); err != nil {
			t.Fatal(err)
		}
	}

	// 1. Pi: top-level + depth-3 nested subagent run-1/session.jsonl
	piDir := filepath.Join(home, ".pi", "agent", "sessions", "--Users-me-pilot--")
	piFile := filepath.Join(piDir, "2026-12-14T12-00-00-000Z_pi-main.jsonl")
	piLines := strings.Join([]string{
		`{"type":"session","id":"11111111-aaaa-4aaa-8aaa-111111111111","cwd":"/Users/me/pilot/","branch":"feat/go","timestamp":"2026-12-14T11:50:00.000Z"}`,
		`{"type":"session_info","name":"Go Pilot Extractors 👑"}`,
		`{"type":"model_change","modelId":"claude-opus-5-5"}`,
		`{"type":"message","timestamp":"2026-12-14T11:51:00.000Z","message":{"role":"user","content":[{"type":"text","text":"/skill:writing Fix <tag>alignment</tag> in São Paulo"}]}}`,
		`{"type":"message","timestamp":"2026-12-14T11:51:05.000Z","message":{"role":"toolResult","content":[{"type":"text","text":"huge ignored tool result"}]}}`,
		`{"type":"message","timestamp":"2026-12-14T11:52:00.000Z","message":{"role":"assistant","content":[{"type":"toolCall","name":"read","arguments":{"path":"/Users/me/.agents/skills/frontend-design/SKILL.md"}},{"type":"text","text":"Aligned cleanly."}]}}`,
	}, "\n") + "\n"
	writeFileWithMtime(piFile, piLines, tBase)

	piSubFile := filepath.Join(piDir, "2026-12-14T12-00-00-000Z_pi-main", "sub-abc", "run-1", "session.jsonl")
	piSubLines := strings.Join([]string{
		`{"type":"session","id":"sub-uuid-1","cwd":"/Users/me/pilot","gitBranch":"feat/go","timestamp":"2026-12-14T11:53:00.000Z"}`,
		`{"type":"message","timestamp":"2026-12-14T11:53:05.000Z","message":{"role":"user","content":"<skill name=\"declutter\" location=\"/x\">Check subagent</skill>"}}`,
		`{"type":"message","timestamp":"2026-12-14T11:53:10.000Z","message":{"role":"assistant","content":[{"type":"text","text":"Subagent done."}]}}`,
	}, "\n") + "\n"
	writeFileWithMtime(piSubFile, piSubLines, tBase.Add(-time.Minute))

	// 2. Claude Code (including skipped agent-*.jsonl, isSidechain, isMeta, tool_result)
	clDir := filepath.Join(home, ".claude", "projects", "-Users-me-pilot")
	clLines := strings.Join([]string{
		`{"type":"summary","summary":"Claude Parity Check"}`,
		`{"type":"user","cwd":"/Users/me/pilot","gitBranch":"main","timestamp":"2026-12-14T10:00:00.000Z","message":{"content":"<command-name>/ns:pr-review</command-name> inspect diff"}}`,
		`{"type":"user","cwd":"/Users/me/pilot","isSidechain":true,"timestamp":"2026-12-14T10:00:05.000Z","message":{"content":"sidechain ignored"}}`,
		`{"type":"user","cwd":"/Users/me/pilot","isMeta":true,"timestamp":"2026-12-14T10:00:06.000Z","message":{"content":"meta ignored"}}`,
		`{"type":"user","cwd":"/Users/me/pilot","timestamp":"2026-12-14T10:00:07.000Z","message":{"content":[{"type":"tool_result","content":"ignored tool wrapper"}]}}`,
		`{"type":"assistant","timestamp":"2026-12-14T10:01:00.000Z","message":{"model":"claude-fable-5-1","content":[{"type":"tool_use","name":"bash","input":{"command":"cat ~/.agents/skills/writing/SKILL.md"}},{"type":"text","text":"Reviewed the diff."}]}}`,
	}, "\n") + "\n"
	writeFileWithMtime(filepath.Join(clDir, "cl-parity-1.jsonl"), clLines, tBase.Add(-2*time.Minute))
	writeFileWithMtime(filepath.Join(clDir, "agent-ignored.jsonl"), clLines, tBase.Add(-2*time.Minute))

	// 3. Codex (state_5.sqlite + rollout JSONL with boilerplate & adjacent duplicate)
	codexDir := filepath.Join(home, ".codex")
	codexRollout := filepath.Join(codexDir, "sessions", "cx-1.jsonl")
	codexLines := strings.Join([]string{
		`{"type":"response_item","timestamp":"2026-12-14T09:00:00.000Z","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"# AGENTS.md instructions\nignored boilerplate"}]}}`,
		`{"type":"event_msg","timestamp":"2026-12-14T09:00:10.000Z","payload":{"type":"user_message","message":"Use $my-codex-skill to fix build"}}`,
		`{"type":"response_item","timestamp":"2026-12-14T09:00:12.000Z","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Use $my-codex-skill to fix build"}]}}`,
		`{"type":"response_item","timestamp":"2026-12-14T09:00:20.000Z","payload":{"type":"function_call","name":"exec_command","arguments":"{\"cmd\":\"head -n 20 /x/skills/deno/SKILL.md\"}"}}`,
		`{"type":"event_msg","timestamp":"2026-12-14T09:00:25.000Z","payload":{"type":"agent_message","message":"Build fixed."}}`,
	}, "\n") + "\n"
	writeFileWithMtime(codexRollout, codexLines, tBase.Add(-3*time.Minute))

	cxDB, err := sql.Open("sqlite3", filepath.Join(codexDir, "state_5.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = cxDB.Exec(`
		CREATE TABLE threads (
			id TEXT PRIMARY KEY, rollout_path TEXT, title TEXT, first_user_message TEXT,
			preview TEXT, cwd TEXT, git_branch TEXT, model TEXT, archived INTEGER DEFAULT 0,
			updated_at INTEGER, updated_at_ms INTEGER
		);
		INSERT INTO threads VALUES (
			'cx-1', ?, 'Codex Build Fix', 'Use $my-codex-skill to fix build', 'Build fix preview',
			'/Users/me/codex-app', 'fix/build', 'gpt-5-codex', 0, 1797240000, 1797240000123
		);
		INSERT INTO threads VALUES (
			'cx-archived', '', 'Archived', 'ignored', 'ignored', '/x', '', '', 1, 1797240000, 1797240000123
		);
	`, codexRollout)
	cxDB.Close()
	if err != nil {
		t.Fatal(err)
	}

	// 4. Cursor (nested <id>/<id>.jsonl with agent- prefix, <user_query>, system blob skipped)
	curFile := filepath.Join(home, ".cursor", "projects", "Users-me-dev-thoughtbox", "agent-transcripts", "agent-cur-1", "agent-cur-1.jsonl")
	curLines := strings.Join([]string{
		`{"role":"user","timestamp":"2026-12-14T08:00:00.000Z","message":{"content":[{"type":"text","text":"[{\"role\":\"system\",\"content\":\"skip me\"}]"}]}}`,
		`{"role":"user","timestamp":"2026-12-14T08:00:05.000Z","message":{"content":[{"type":"text","text":"<timestamp>now</timestamp>\n<user_query>\nRefactor cursor parser\n</user_query>"}]}}`,
		`{"role":"assistant","timestamp":"2026-12-14T08:00:10.000Z","message":{"content":[{"type":"tool_use","name":"read_file","input":{"file_path":"/skills/adr/SKILL.md"}},{"type":"text","text":"Refactored parser."}]}}`,
	}, "\n") + "\n"
	writeFileWithMtime(curFile, curLines, tBase.Add(-4*time.Minute))

	// 5. Antigravity (agy): conversation_summaries.db + transcript.jsonl + fallback without file
	agyHome := filepath.Join(home, ".gemini", "antigravity-cli")
	agyFile := filepath.Join(agyHome, "brain", "agy-1", ".system_generated", "logs", "transcript.jsonl")
	agyLines := strings.Join([]string{
		`{"type":"USER_INPUT","timestamp":"2026-12-14T07:00:00.000Z","content":"preamble <USER_REQUEST>\n  /commit-helper summarize changes\n</USER_REQUEST>"}`,
		`{"type":"PLANNER_RESPONSE","timestamp":"2026-12-14T07:00:15.000Z","content":"Summary ready.","tool_calls":[{"name":"view_file","args":{"AbsolutePath":"/x/skills/writing/SKILL.md"}}]}`,
	}, "\n") + "\n"
	writeFileWithMtime(agyFile, agyLines, tBase.Add(-5*time.Minute))

	agyDB, err := sql.Open("sqlite3", filepath.Join(agyHome, "conversation_summaries.db"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = agyDB.Exec(`
		CREATE TABLE conversation_summaries (
			conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER,
			last_modified_time DATETIME, workspace_uris TEXT, parent_conversation_id TEXT
		);
		INSERT INTO conversation_summaries VALUES (
			'agy-1', 'Agy Transcript Test', 'Agy preview', 14,
			'2026-12-14 07:01:00.500000+00:00', '["file:///Users/me/agy%20proj"]', ''
		);
		INSERT INTO conversation_summaries VALUES (
			'agy-fallback', 'Agy Fallback Only', 'Fallback user prompt', 3,
			'2026-12-14 06:00:00.000000+00:00', '["file:///Users/me/pilot"]', ''
		);
		INSERT INTO conversation_summaries VALUES (
			'agy-child', 'Child Ignored', 'Ignored', 1,
			'2026-12-14 06:00:00.000000+00:00', '[]', 'agy-1'
		);
	`)
	agyDB.Close()
	if err != nil {
		t.Fatal(err)
	}

	// 6. OpenCode: opencode.db with > 125 parts (proves no LIMIT 120 cap!)
	ocDir := filepath.Join(home, ".local", "share", "opencode")
	if err := os.MkdirAll(ocDir, 0o755); err != nil {
		t.Fatal(err)
	}
	ocDB, err := sql.Open("sqlite3", filepath.Join(ocDir, "opencode.db"))
	if err != nil {
		t.Fatal(err)
	}
	_, err = ocDB.Exec(`
		CREATE TABLE session_v2 (
			id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, slug TEXT,
			directory TEXT, model TEXT, time_updated INTEGER
		);
		CREATE TABLE session_message (
			id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER
		);
		CREATE TABLE session_part (
			message_id TEXT, session_id TEXT, ordinal INTEGER,
			type TEXT, time_created INTEGER, data TEXT
		);
		INSERT INTO session_v2 VALUES ('oc-1', NULL, 'OpenCode Deep Session', 'oc-deep', '/Users/me/oc-repo', 'claude-opus-5-5', 1797230000000);
		INSERT INTO session_v2 VALUES ('oc-child', 'oc-1', 'Child Ignored', 'child', '/Users/me/oc-repo', '', 1797230000000);
	`)
	if err != nil {
		ocDB.Close()
		t.Fatal(err)
	}
	tx, _ := ocDB.Begin()
	for i := 0; i < 130; i++ {
		mid := fmt.Sprintf("m-%03d", i)
		role := "assistant"
		if i%2 == 0 {
			role = "user"
		}
		_, _ = tx.Exec(`INSERT INTO session_message VALUES (?, 'oc-1', ?, ?)`, mid, role, i)
		txt := fmt.Sprintf(`{"text":"Turn %d content"}`, i)
		_, _ = tx.Exec(`INSERT INTO session_part VALUES (?, 'oc-1', 0, 'text', ?, ?)`, mid, int64(1797230000000+i*1000), txt)
		if i == 0 {
			// Second text part on same message_id -> must merge with newline.
			_, _ = tx.Exec(`INSERT INTO session_part VALUES (?, 'oc-1', 1, 'text', ?, '{"text":"second part"}')`, mid, int64(1797230000100))
		}
		if i == 1 {
			_, _ = tx.Exec(`INSERT INTO session_part VALUES (?, 'oc-1', 1, 'tool', ?, '{"tool":"read","state":{"input":{"path":"/x/skills/herdr/SKILL.md"}}}')`, mid, int64(1797230001100))
		}
	}
	_ = tx.Commit()
	ocDB.Close()
}

func TestSixHarnessParityWithNode(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not on PATH")
	}
	root, _ := filepath.Abs("../..")
	sessionIndex := filepath.Join(root, "mod", "pilot", "session-index.mjs")

	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	buildAllSixHarnessFixture(t, home)

	// Run Node indexer into node.sqlite
	nodeDBPath := filepath.Join(dir, "node.sqlite")
	script := fmt.Sprintf(`
		import * as idx from %q;
		const db = idx.openIndexDb(%q);
		const res = idx.syncIndex(db, { home: %q });
		db.close();
		console.log(JSON.stringify(res));
	`, sessionIndex, nodeDBPath, home)
	cmd := exec.Command(nodeBin, "--input-type=module", "-e", script)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("node sync failed: %v\n%s", err, out)
	}

	// Run Go indexer into go.sqlite
	goDBPath := filepath.Join(dir, "go.sqlite")
	goDB, err := schema.Open(goDBPath, schema.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer goDB.Close()
	res, err := Sync(goDB, SyncOptions{Home: home, SkipTags: true})
	if err != nil {
		t.Fatal(err)
	}
	if res.Indexed != 8 {
		t.Fatalf("expected 8 indexed sessions across 6 harnesses, got %+v", res)
	}

	nodeDB, err := schema.OpenReadOnly(nodeDBPath)
	if err != nil {
		t.Fatal(err)
	}
	defer nodeDB.Close()

	nSess, nMsgs, nSkills := dumpDB(t, nodeDB)
	gSess, gMsgs, gSkills := dumpDB(t, goDB)

	if len(gSess) != len(nSess) {
		t.Fatalf("session count: go=%d node=%d", len(gSess), len(nSess))
	}
	for i := range nSess {
		if gSess[i] != nSess[i] {
			t.Errorf("session[%d] mismatch:\n  go: %+v\nnode: %+v", i, gSess[i], nSess[i])
		}
	}

	if len(gMsgs) != len(nMsgs) {
		t.Fatalf("message count: go=%d node=%d", len(gMsgs), len(nMsgs))
	}
	for i := range nMsgs {
		if gMsgs[i] != nMsgs[i] {
			t.Errorf("message[%d] mismatch:\n  go: %+v\nnode: %+v", i, gMsgs[i], nMsgs[i])
		}
	}

	if !reflect.DeepEqual(gSkills, nSkills) {
		t.Errorf("skill_uses mismatch:\n  go: %+v\nnode: %+v", gSkills, nSkills)
	}

	// Verify OpenCode kept all 130 turns (no LIMIT 120 cap).
	for _, s := range gSess {
		if s.Agent == "opencode" && s.MsgCount != 130 {
			t.Fatalf("opencode message_count = %d, want 130", s.MsgCount)
		}
	}
}

func TestIncrementalSyncV3MigrationAndTagPreservation(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	buildAllSixHarnessFixture(t, home)
	dbPath := filepath.Join(dir, "legacy.sqlite")

	// Seed a v3 schema DB with pre-existing skill_uses.
	rawDB, err := sql.Open("sqlite3", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	_, err = rawDB.Exec(`
		CREATE TABLE index_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
		INSERT INTO index_meta VALUES ('schema_version', '3');
		CREATE TABLE sessions (key TEXT PRIMARY KEY, agent TEXT, title TEXT);
		CREATE TABLE skill_uses (session_key TEXT NOT NULL, agent TEXT NOT NULL, skill_name TEXT NOT NULL, PRIMARY KEY (session_key, skill_name));
		INSERT INTO skill_uses VALUES ('legacy:1', 'pi', 'preserved-skill');
	`)
	rawDB.Close()
	if err != nil {
		t.Fatal(err)
	}

	// Open with v4 schema.Open -> migrates v3 -> v4, preserves skill_uses, sets rebuilding=1.
	db, err := schema.Open(dbPath, schema.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	if schema.MetaValue(db, "schema_version", "") != "4" || !schema.IsRebuilding(db) {
		t.Fatalf("expected migrated v4 rebuilding=1, got ver=%s reb=%v",
			schema.MetaValue(db, "schema_version", ""), schema.IsRebuilding(db))
	}
	var preserved int
	_ = db.QueryRow(`SELECT COUNT(*) FROM skill_uses WHERE skill_name = 'preserved-skill'`).Scan(&preserved)
	if preserved != 1 {
		t.Fatalf("v3->v4 migration must preserve skill_uses, got %d", preserved)
	}

	// Full sync clears rebuilding and populates rebuild_done/total & last_full_sync_at.
	res, err := Sync(db, SyncOptions{Home: home, SkipTags: true})
	if err != nil {
		t.Fatal(err)
	}
	if res.Indexed != 8 || res.Skipped != 0 || res.Remaining != 0 {
		t.Fatalf("first sync: %+v", res)
	}
	if schema.IsRebuilding(db) {
		t.Fatal("expected rebuilding=0 after full sync")
	}
	if schema.MetaValue(db, "rebuild_done", "") != "8" || schema.MetaValue(db, "rebuild_total", "") != "8" || schema.MetaValue(db, "last_full_sync_at", "") == "" {
		t.Fatalf("index_meta mismatch: done=%s total=%s last=%s",
			schema.MetaValue(db, "rebuild_done", ""),
			schema.MetaValue(db, "rebuild_total", ""),
			schema.MetaValue(db, "last_full_sync_at", ""))
	}

	// Second sync skips all 8 unchanged sessions.
	res2, err := Sync(db, SyncOptions{Home: home, SkipTags: true})
	if err != nil {
		t.Fatal(err)
	}
	if res2.Indexed != 0 || res2.Skipped != 8 || res2.Remaining != 0 {
		t.Fatalf("second sync should skip all: %+v", res2)
	}

	// Attach a tag to the Pi session, then modify the Pi file and re-sync:
	// ON CONFLICT DO UPDATE must preserve session_tags (no CASCADE delete!).
	piFile := filepath.Join(home, ".pi", "agent", "sessions", "--Users-me-pilot--", "2026-12-14T12-00-00-000Z_pi-main.jsonl")
	piKey := "pi:" + piFile
	if ok, err := tags.Upsert(db, piKey, [][2]string{{"project", "agent-infra"}}); err != nil || !ok {
		t.Fatalf("upsert tag: %v %v", ok, err)
	}
	f, err := os.OpenFile(piFile, os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(`{"type":"message","timestamp":"2026-12-14T11:55:00.000Z","message":{"role":"user","content":"follow up"}}` + "\n")
	f.Close()

	res3, err := Sync(db, SyncOptions{Home: home, SkipTags: true})
	if err != nil {
		t.Fatal(err)
	}
	if res3.Indexed != 1 || res3.Skipped != 7 {
		t.Fatalf("modified sync: %+v", res3)
	}
	var tagCount int
	_ = db.QueryRow(`SELECT COUNT(*) FROM session_tags WHERE session_key = ? AND k = 'project' AND v = 'agent-infra'`, piKey).Scan(&tagCount)
	if tagCount != 1 {
		t.Fatalf("session_tags must survive re-index, got %d", tagCount)
	}
}

type fakeTerminalHC struct {
	ti tags.TerminalInfo
}

func (f fakeTerminalHC) List(context.Context) ([]tags.TerminalInfo, error) {
	return []tags.TerminalInfo{f.ti}, nil
}

func (f fakeTerminalHC) Get(_ context.Context, addr string) (*tags.TerminalInfo, error) {
	if addr == f.ti.Address {
		cp := f.ti
		return &cp, nil
	}
	return nil, fmt.Errorf("not found: %s", addr)
}

func TestSyncTerminalFastTargetedPath(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	piDir := filepath.Join(home, ".pi", "agent", "sessions", "--Users-me-pilot--")
	piFile := filepath.Join(piDir, "2026-12-14T14-04-08-329Z_fdd862c0-93b9-49cb-bec8-910a3f6a0502.jsonl")
	if err := os.MkdirAll(piDir, 0o755); err != nil {
		t.Fatal(err)
	}
	content := strings.Join([]string{
		`{"type":"session","id":"fdd862c0-93b9-49cb-bec8-910a3f6a0502","cwd":"/Users/me/pilot","timestamp":"2026-12-14T14:04:08.000Z"}`,
		`{"type":"message","timestamp":"2026-12-14T14:04:09.000Z","message":{"role":"user","content":"Implement Slice 2"}}`,
		`{"type":"message","timestamp":"2026-12-14T14:04:10.000Z","message":{"role":"assistant","content":[{"type":"text","text":"Working on Slice 2."}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(piFile, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	tf := filepath.Join(dir, "tags.jsonl")
	if err := tags.Append(tf, tags.Record{
		Agent: "pi",
		ID:    "fdd862c0-93b9-49cb-bec8-910a3f6a0502",
		Cwd:   "/Users/me/pilot",
		Tags:  map[string]tags.Values{"ledger.only": {"yes"}},
	}); err != nil {
		t.Fatal(err)
	}

	db, err := schema.Open(filepath.Join(dir, "s.sqlite"), schema.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	hc := fakeTerminalHC{
		ti: tags.TerminalInfo{
			Address:   "t2bt",
			Agent:     "pi",
			Cwd:       "/Users/me/pilot",
			CreatedMs: 1797257048169,
			Labels: map[string]string{
				"herdr.seen":      "1",
				"where":           "Agent Infra / Lead",
				"pi.session":      "Human Title",
				"pi.session.id":   "fdd862c0-93b9-49cb-bec8-910a3f6a0502",
				"pi.session.file": piFile,
				"project":         "agent-infra",
				"project.role":    "worker",
				"card":            "crd_slice2",
			},
		},
	}

	res, err := Sync(db, SyncOptions{
		Home:     home,
		Terminal: "t2bt",
		TagsFile: tf,
		HC:       hc,
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.Indexed != 1 || res.SessionKey != "pi:"+piFile || res.TagsApplied != 4 {
		t.Fatalf("unexpected SyncTerminal result: %+v", res)
	}
	if res.MS > 250 { // generous CI bound; real execution is ~2-5ms
		t.Fatalf("SyncTerminal too slow: %.2f ms", res.MS)
	}

	// Second call skips re-parsing unchanged transcript.
	res2, err := Sync(db, SyncOptions{
		Home:     home,
		Terminal: "t2bt",
		TagsFile: tf,
		HC:       hc,
	})
	if err != nil {
		t.Fatal(err)
	}
	if res2.Indexed != 0 || res2.SessionKey != "pi:"+piFile {
		t.Fatalf("second SyncTerminal should skip re-parse: %+v", res2)
	}
}

func TestSinglePathAndBudgetLimits(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	buildAllSixHarnessFixture(t, home)

	db, err := schema.Open(filepath.Join(dir, "s.sqlite"), schema.OpenOptions{})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	// Single-path sync on nested Pi subagent.
	subFile := filepath.Join(home, ".pi", "agent", "sessions", "--Users-me-pilot--", "2026-12-14T12-00-00-000Z_pi-main", "sub-abc", "run-1", "session.jsonl")
	res, err := Sync(db, SyncOptions{Home: home, Path: subFile, SkipTags: true})
	if err != nil {
		t.Fatal(err)
	}
	if res.Indexed != 1 || res.Key != "pi:"+subFile {
		t.Fatalf("single path: %+v", res)
	}
	var isSub int
	var parentKey string
	if err := db.QueryRow(`SELECT is_subagent, parent_key FROM sessions WHERE key = ?`, res.Key).Scan(&isSub, &parentKey); err != nil {
		t.Fatal(err)
	}
	wantParent := "pi:" + filepath.Join(home, ".pi", "agent", "sessions", "--Users-me-pilot--", "2026-12-14T12-00-00-000Z_pi-main.jsonl")
	if isSub != 1 || parentKey != wantParent {
		t.Fatalf("nested subagent metadata: isSub=%d parentKey=%q want=%q", isSub, parentKey, wantParent)
	}

	// Partial sync with MaxToIndex=3 reports Remaining=4 (8 total - 1 already indexed - 3 indexed = 4).
	res2, err := Sync(db, SyncOptions{Home: home, MaxToIndex: 3, SkipTags: true})
	if err != nil {
		t.Fatal(err)
	}
	if res2.Indexed != 3 || res2.Skipped != 1 || res2.Remaining != 4 {
		t.Fatalf("max-to-index: %+v", res2)
	}
}

// TestRealCorpusSampleParityWithNode cross-checks real sessions from the host
// $HOME across all 6 harnesses (read-only, up to 3 recent sessions per harness)
// against Node's mod/pilot/session-index.mjs.
func TestRealCorpusSampleParityWithNode(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not on PATH")
	}
	realHome, err := os.UserHomeDir()
	if err != nil || realHome == "" {
		t.Skip("no user home")
	}
	root, _ := filepath.Abs("../..")
	sessionIndex := filepath.Join(root, "mod", "pilot", "session-index.mjs")

	harnesses := []string{"pi", "claude", "codex", "cursor", "agy", "opencode"}
	checked := 0
	for _, agent := range harnesses {
		agent := agent
		t.Run(agent, func(t *testing.T) {
			cands := DiscoverCandidates(DiscoverOptions{Agent: agent, Home: realHome, RecentOnly: true})
			if len(cands) == 0 {
				t.Skipf("no real %s sessions under %s", agent, realHome)
			}
			const limit = 3
			const maxSampleBytes = 20 * 1024 * 1024
			var picked []Candidate
			for _, c := range cands {
				if c.Size <= maxSampleBytes {
					picked = append(picked, c)
					if len(picked) == limit {
						break
					}
				}
			}
			if len(picked) == 0 {
				if len(cands) > limit {
					picked = cands[:limit]
				} else {
					picked = cands
				}
			}
			cands = picked

			dir := t.TempDir()
			goDBPath := filepath.Join(dir, "go.sqlite")
			nodeDBPath := filepath.Join(dir, "node.sqlite")

			goDB, err := schema.Open(goDBPath, schema.OpenOptions{})
			if err != nil {
				t.Fatal(err)
			}
			defer goDB.Close()
			if _, err := SyncCandidates(goDB, cands, SyncOptions{Home: realHome, Workers: 2, SkipTags: true}); err != nil {
				t.Fatal(err)
			}

			// Ask Node to sync the exact same keys via discoverCandidates + syncCandidatesBatch.
			keys := make([]string, len(cands))
			for i, c := range cands {
				keys[i] = c.Key
			}
			keysJSON, _ := json.Marshal(keys)
			script := fmt.Sprintf(`
				import * as idx from %q;
				const want = new Set(%s);
				const cands = idx.discoverCandidates({ agent: %q, home: %q, recentOnly: true }).filter((c) => want.has(c.key));
				const db = idx.openIndexDb(%q);
				idx.syncCandidatesBatch(db, cands, { home: %q });
				db.close();
			`, sessionIndex, string(keysJSON), agent, realHome, nodeDBPath, realHome)
			if out, err := exec.Command(nodeBin, "--input-type=module", "-e", script).CombinedOutput(); err != nil {
				t.Fatalf("node batch failed: %v\n%s", err, out)
			}

			nodeDB, err := schema.OpenReadOnly(nodeDBPath)
			if err != nil {
				t.Fatal(err)
			}
			defer nodeDB.Close()

			gSess, gMsgs, gSkills := dumpDB(t, goDB)
			nSess, nMsgs, nSkills := dumpDB(t, nodeDB)
			if len(gSess) != len(nSess) {
				t.Fatalf("%s session count: go=%d node=%d", agent, len(gSess), len(nSess))
			}
			for i := range nSess {
				// Ignore live-file mtime/size/updated_at drift if an active session wrote between Go and Node reads.
				gs, ns := gSess[i], nSess[i]
				if gs.FileMtime != ns.FileMtime || gs.FileSize != ns.FileSize {
					t.Logf("skipping actively-mutated session %s", gs.Key)
					continue
				}
				if gs != ns {
					t.Errorf("%s session %s mismatch:\n  go: %+v\nnode: %+v", agent, gs.Key, gs, ns)
				}
			}
			// Compare messages and skills for non-mutated sessions.
			stable := map[string]bool{}
			for i := range nSess {
				if gSess[i].FileMtime == nSess[i].FileMtime && gSess[i].FileSize == nSess[i].FileSize {
					stable[gSess[i].Key] = true
				}
			}
			var gStableMsgs, nStableMsgs []messageRow
			for _, m := range gMsgs {
				if stable[m.SessionKey] {
					gStableMsgs = append(gStableMsgs, m)
				}
			}
			for _, m := range nMsgs {
				if stable[m.SessionKey] {
					nStableMsgs = append(nStableMsgs, m)
				}
			}
			if !reflect.DeepEqual(gStableMsgs, nStableMsgs) {
				t.Errorf("%s messages mismatch: go=%d node=%d", agent, len(gStableMsgs), len(nStableMsgs))
				for i := 0; i < len(gStableMsgs) && i < len(nStableMsgs); i++ {
					if gStableMsgs[i] != nStableMsgs[i] {
						t.Errorf("first diff at msg[%d] (%s idx=%d):\n  go: role=%s ts=%d len=%d text=%q\nnode: role=%s ts=%d len=%d text=%q",
							i, gStableMsgs[i].SessionKey, gStableMsgs[i].MsgIdx,
							gStableMsgs[i].Role, gStableMsgs[i].Ts, len(gStableMsgs[i].Text), gStableMsgs[i].Text[:min(120, len(gStableMsgs[i].Text))],
							nStableMsgs[i].Role, nStableMsgs[i].Ts, len(nStableMsgs[i].Text), nStableMsgs[i].Text[:min(120, len(nStableMsgs[i].Text))])
						break
					}
				}
			}
			var gStableSk, nStableSk []skillRow
			for _, s := range gSkills {
				if stable[s.SessionKey] {
					gStableSk = append(gStableSk, s)
				}
			}
			for _, s := range nSkills {
				if stable[s.SessionKey] {
					nStableSk = append(nStableSk, s)
				}
			}
			if !reflect.DeepEqual(gStableSk, nStableSk) {
				t.Errorf("%s skill_uses mismatch:\n  go: %+v\nnode: %+v", agent, gStableSk, nStableSk)
			}
			checked += len(stable)
		})
	}
	t.Logf("verified real-corpus parity across %d live sessions", checked)
}
