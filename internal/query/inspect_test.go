package query

import (
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/iurysza/herdr-pilot/internal/schema"
)

func openInspectTestDB(t *testing.T) *sql.DB {
	t.Helper()
	db, err := schema.Open(filepath.Join(t.TempDir(), "sessions.sqlite"), schema.OpenOptions{})
	if err != nil {
		t.Fatalf("open test db: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

type seedSession struct {
	Key        string
	Agent      string
	ID         string
	Path       string
	Cwd        string
	Project    string
	IsSubagent int
	Tags       [][2]string
	Messages   []struct {
		Idx  int
		Role string
		Text string
	}
}

func seedInspectSession(t *testing.T, db *sql.DB, s seedSession) {
	t.Helper()
	_, err := db.Exec(`INSERT INTO sessions (key, agent, id, path, cwd, project, is_subagent, message_count, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1700000000000, 1700000001000)`,
		s.Key, s.Agent, s.ID, s.Path, s.Cwd, s.Project, s.IsSubagent, len(s.Messages))
	if err != nil {
		t.Fatalf("insert session %s: %v", s.Key, err)
	}
	for _, tag := range s.Tags {
		if _, err := db.Exec(`INSERT INTO session_tags (session_key, k, v) VALUES (?, ?, ?)`, s.Key, tag[0], tag[1]); err != nil {
			t.Fatalf("insert tag %v: %v", tag, err)
		}
	}
	for _, m := range s.Messages {
		if _, err := db.Exec(`INSERT INTO messages (session_key, msg_idx, role, ts, text) VALUES (?, ?, ?, 1700000000500, ?)`,
			s.Key, m.Idx, m.Role, m.Text); err != nil {
			t.Fatalf("insert msg %d: %v", m.Idx, err)
		}
	}
}

func touchFixtureFile(t *testing.T, dir, name string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte("{}\n"), 0o600); err != nil {
		t.Fatalf("write fixture %s: %v", p, err)
	}
	return p
}

func TestInspectSessionSupportedHarnessResumeMetadata(t *testing.T) {
	db := openInspectTestDB(t)
	dir := t.TempDir()

	piFile := touchFixtureFile(t, dir, "2026-12-18_pi-sess-1.jsonl")
	claudeFile := touchFixtureFile(t, dir, "claude-sess-1.jsonl")
	codexFile := touchFixtureFile(t, dir, "rollout-codex-1.jsonl")
	agyFile := touchFixtureFile(t, dir, "transcript-agy-1.jsonl")
	cursorFile := touchFixtureFile(t, dir, "cursor-sess-1.jsonl")

	cases := []struct {
		name        string
		seed        seedSession
		queryHar    string
		wantResume  bool
		wantArgv    []string
		wantCwd     string
	}{
		{
			name: "pi with existing jsonl",
			seed: seedSession{
				Key: "pi:" + piFile, Agent: "pi", ID: "pi-sess-1", Path: piFile, Cwd: "/work/proj-a/",
				Tags: [][2]string{{"project", "agent-infra"}},
			},
			queryHar: "pi", wantResume: true, wantArgv: []string{"pi", "--session", piFile}, wantCwd: "/work/proj-a",
		},
		{
			name: "claude via claude-code alias",
			seed: seedSession{
				Key: "claude:550e8400-e29b-41d4-a716-446655440000", Agent: "claude",
				ID: "550e8400-e29b-41d4-a716-446655440000", Path: claudeFile, Cwd: "/private/tmp/wt",
				Tags: [][2]string{{"project", "agent-infra"}},
			},
			queryHar: "claude-code", wantResume: true,
			wantArgv: []string{"claude", "--resume", "550e8400-e29b-41d4-a716-446655440000"},
			wantCwd:  "/tmp/wt",
		},
		{
			name: "codex with existing rollout",
			seed: seedSession{
				Key: "codex:thread_019abc", Agent: "codex", ID: "thread_019abc", Path: codexFile, Cwd: "/work/codex",
				Tags: [][2]string{{"project", "agent-infra"}},
			},
			queryHar: "codex", wantResume: true, wantArgv: []string{"codex", "resume", "thread_019abc"}, wantCwd: "/work/codex",
		},
		{
			name: "agy via antigravity alias",
			seed: seedSession{
				Key: "agy:conv-1234", Agent: "agy", ID: "conv-1234", Path: agyFile, Cwd: "/work/agy",
				Tags: [][2]string{{"project", "agent-infra"}},
			},
			queryHar: "antigravity", wantResume: true, wantArgv: []string{"agy", "--resume", "conv-1234"}, wantCwd: "/work/agy",
		},
		{
			name: "opencode db-backed with empty path",
			seed: seedSession{
				Key: "opencode:ses_abc123", Agent: "opencode", ID: "ses_abc123", Path: "", Cwd: "/work/oc",
				Tags: [][2]string{{"project", "agent-infra"}},
			},
			queryHar: "opencode", wantResume: true, wantArgv: []string{"opencode", "-s", "ses_abc123"}, wantCwd: "/work/oc",
		},
		{
			name: "cursor with existing transcript",
			seed: seedSession{
				Key: "cursor:cur_789", Agent: "cursor", ID: "cur_789", Path: cursorFile, Cwd: "",
				Tags: [][2]string{{"project", "agent-infra"}},
			},
			queryHar: "cursor", wantResume: true, wantArgv: []string{"agent", "--resume", "cur_789"}, wantCwd: "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			seedInspectSession(t, db, tc.seed)
			got, err := InspectSession(db, InspectOpts{
				ID:      tc.seed.ID,
				Project: "agent-infra",
				Harness: tc.queryHar,
			})
			if err != nil {
				t.Fatalf("unexpected err: %v", err)
			}
			res, ok := got.(*InspectResult)
			if !ok {
				t.Fatalf("expected *InspectResult, got %#v", got)
			}
			if !res.OK {
				t.Fatalf("expected ok=true")
			}
			if res.Messages == nil {
				t.Fatalf("messages must be non-nil slice")
			}
			if res.CanResume != tc.wantResume {
				t.Errorf("canResume = %v, want %v", res.CanResume, tc.wantResume)
			}
			if !reflect.DeepEqual(res.ResumeArgv, tc.wantArgv) {
				t.Errorf("resumeArgv = %#v, want %#v", res.ResumeArgv, tc.wantArgv)
			}
			if res.Cwd != tc.wantCwd {
				t.Errorf("cwd = %q, want %q", res.Cwd, tc.wantCwd)
			}
		})
	}
}

func TestInspectSessionResumeFailClosedCases(t *testing.T) {
	db := openInspectTestDB(t)
	dir := t.TempDir()
	existingPi := touchFixtureFile(t, dir, "ok.jsonl")
	nonJSONL := touchFixtureFile(t, dir, "script.sh")
	missingPi := filepath.Join(dir, "expired.jsonl")
	missingClaude := filepath.Join(dir, "deleted-claude.jsonl")

	cases := []struct {
		name    string
		seed    seedSession
		wantCwd string
	}{
		{
			name: "expired pi transcript file",
			seed: seedSession{
				Key: "pi:" + missingPi, Agent: "pi", ID: "pi-expired", Path: missingPi, Cwd: "/work/a",
				Tags: [][2]string{{"project", "agent-infra"}},
				Messages: []struct {
					Idx  int
					Role string
					Text string
				}{{0, "user", "Still readable history"}},
			},
			wantCwd: "/work/a",
		},
		{
			name: "pi missing path",
			seed: seedSession{
				Key: "pi:no-path", Agent: "pi", ID: "pi-nopath", Path: "", Cwd: "/work/a",
				Tags: [][2]string{{"project", "agent-infra"}},
			},
			wantCwd: "/work/a",
		},
		{
			name: "pi non-jsonl file rejected",
			seed: seedSession{
				Key: "pi:" + nonJSONL, Agent: "pi", ID: "pi-nonjsonl", Path: nonJSONL, Cwd: "/work/a",
				Tags: [][2]string{{"project", "agent-infra"}},
			},
			wantCwd: "/work/a",
		},
		{
			name: "pi directory path rejected",
			seed: seedSession{
				Key: "pi:" + dir, Agent: "pi", ID: "pi-dir", Path: dir, Cwd: "/work/a",
				Tags: [][2]string{{"project", "agent-infra"}},
			},
			wantCwd: "/work/a",
		},
		{
			name: "pi subagent not resumable",
			seed: seedSession{
				Key: "pi:sub:" + existingPi, Agent: "pi", ID: "pi-sub", Path: existingPi, Cwd: "/work/a", IsSubagent: 1,
				Tags: [][2]string{{"project", "agent-infra"}},
			},
			wantCwd: "/work/a",
		},
		{
			name: "expired claude transcript file",
			seed: seedSession{
				Key: "claude:cl-expired", Agent: "claude", ID: "cl-expired", Path: missingClaude, Cwd: "/work/a",
				Tags: [][2]string{{"project", "agent-infra"}},
			},
			wantCwd: "/work/a",
		},
		{
			name: "flag injection session id rejected",
			seed: seedSession{
				Key: "claude:--dangerously-skip-permissions", Agent: "claude", ID: "--dangerously-skip-permissions", Path: "", Cwd: "/work/a",
				Tags: [][2]string{{"project", "agent-infra"}},
			},
			wantCwd: "/work/a",
		},
		{
			name: "shell metachar session id rejected",
			seed: seedSession{
				Key: "codex:abc;id", Agent: "codex", ID: "abc;id", Path: "", Cwd: "/work/a",
				Tags: [][2]string{{"project", "agent-infra"}},
			},
			wantCwd: "/work/a",
		},
		{
			name: "unsafe relative cwd disables resume and omits cwd",
			seed: seedSession{
				Key: "opencode:ses_relcwd", Agent: "opencode", ID: "ses_relcwd", Path: "", Cwd: "../escape",
				Tags: [][2]string{{"project", "agent-infra"}},
			},
			wantCwd: "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			seedInspectSession(t, db, tc.seed)
			got, err := InspectSession(db, InspectOpts{
				ID:      tc.seed.ID,
				Project: "agent-infra",
				Harness: tc.seed.Agent,
			})
			if err != nil {
				t.Fatalf("unexpected err: %v", err)
			}
			res, ok := got.(*InspectResult)
			if !ok {
				t.Fatalf("expected *InspectResult, got %#v", got)
			}
			if res.CanResume {
				t.Errorf("expected canResume=false, got true with argv=%v", res.ResumeArgv)
			}
			if len(res.ResumeArgv) != 0 {
				t.Errorf("expected resumeArgv omitted, got %v", res.ResumeArgv)
			}
			if res.Cwd != tc.wantCwd {
				t.Errorf("cwd = %q, want %q", res.Cwd, tc.wantCwd)
			}
			b, _ := MarshalJS(res)
			if strings.Contains(string(b), `"resumeArgv"`) {
				t.Errorf("resumeArgv key must be omitted when canResume=false: %s", b)
			}
		})
	}
}

func TestInspectSessionCrossProjectAndIdentityIsolation(t *testing.T) {
	db := openInspectTestDB(t)
	dir := t.TempDir()
	fAlpha := touchFixtureFile(t, dir, "alpha.jsonl")
	fUntagged := touchFixtureFile(t, dir, "untagged.jsonl")
	fMulti := touchFixtureFile(t, dir, "multi.jsonl")
	fDup1 := touchFixtureFile(t, dir, "dup1.jsonl")
	fDup2 := touchFixtureFile(t, dir, "dup2.jsonl")

	// Session belonging to project-alpha with secret content.
	seedInspectSession(t, db, seedSession{
		Key: "pi:" + fAlpha, Agent: "pi", ID: "sess-alpha", Path: fAlpha, Cwd: "/work/project-alpha", Project: "project-alpha",
		Tags: [][2]string{{"project", "project-alpha"}},
		Messages: []struct {
			Idx  int
			Role string
			Text string
		}{{0, "user", "CONFIDENTIAL_ALPHA_PAYLOAD"}},
	})
	// Legacy untagged session whose sessions.project and cwd match project-alpha.
	seedInspectSession(t, db, seedSession{
		Key: "pi:" + fUntagged, Agent: "pi", ID: "sess-untagged", Path: fUntagged, Cwd: "/work/project-alpha", Project: "project-alpha",
		Messages: []struct {
			Idx  int
			Role string
			Text string
		}{{0, "user", "UNTAGGED_LEGACY_PAYLOAD"}},
	})
	// Session with two conflicting project tags.
	seedInspectSession(t, db, seedSession{
		Key: "pi:" + fMulti, Agent: "pi", ID: "sess-multi", Path: fMulti, Cwd: "/work/shared",
		Tags: [][2]string{{"project", "project-alpha"}, {"project", "project-beta"}},
	})
	// Duplicate (agent, id) rows in sessions table.
	seedInspectSession(t, db, seedSession{
		Key: "pi:" + fDup1, Agent: "pi", ID: "sess-dup", Path: fDup1, Cwd: "/work/project-alpha",
		Tags: [][2]string{{"project", "project-alpha"}},
	})
	seedInspectSession(t, db, seedSession{
		Key: "pi:" + fDup2, Agent: "pi", ID: "sess-dup", Path: fDup2, Cwd: "/work/project-alpha",
		Tags: [][2]string{{"project", "project-alpha"}},
	})
	// Same session ID in two different harnesses (pi vs claude): unambiguous when harness is specified.
	fSame := touchFixtureFile(t, dir, "same.jsonl")
	seedInspectSession(t, db, seedSession{
		Key: "pi:" + fSame, Agent: "pi", ID: "shared-uuid", Path: fSame, Cwd: "/work/project-alpha",
		Tags: [][2]string{{"project", "project-alpha"}},
		Messages: []struct {
			Idx  int
			Role string
			Text string
		}{{0, "user", "From Pi"}},
	})
	seedInspectSession(t, db, seedSession{
		Key: "claude:shared-uuid", Agent: "claude", ID: "shared-uuid", Path: "", Cwd: "/work/project-beta",
		Tags: [][2]string{{"project", "project-beta"}},
		Messages: []struct {
			Idx  int
			Role string
			Text string
		}{{0, "user", "From Claude"}},
	})

	t.Run("cross-project request rejected without leaking other project or content", func(t *testing.T) {
		got, err := InspectSession(db, InspectOpts{ID: "sess-alpha", Project: "project-beta", Harness: "pi"})
		if err != nil {
			t.Fatalf("err: %v", err)
		}
		ie, ok := got.(*InspectError)
		if !ok || ie.Code != "FORBIDDEN" {
			t.Fatalf("got %#v, want FORBIDDEN", got)
		}
		b, _ := MarshalJS(ie)
		s := string(b)
		for _, leak := range []string{"project-alpha", "CONFIDENTIAL_ALPHA_PAYLOAD", "/work/project-alpha", fAlpha} {
			if strings.Contains(s, leak) {
				t.Errorf("error leaked %q: %s", leak, s)
			}
		}
	})

	t.Run("untagged session never verified by cwd or sessions.project", func(t *testing.T) {
		got, err := InspectSession(db, InspectOpts{ID: "sess-untagged", Project: "project-alpha", Harness: "pi"})
		if err != nil {
			t.Fatalf("err: %v", err)
		}
		ie, ok := got.(*InspectError)
		if !ok || ie.Code != "FORBIDDEN" {
			t.Fatalf("got %#v, want FORBIDDEN", got)
		}
	})

	t.Run("multiple project tags fail closed as ambiguous", func(t *testing.T) {
		got, err := InspectSession(db, InspectOpts{ID: "sess-multi", Project: "project-alpha", Harness: "pi"})
		if err != nil {
			t.Fatalf("err: %v", err)
		}
		ie, ok := got.(*InspectError)
		if !ok || ie.Code != "AMBIGUOUS_IDENTITY" {
			t.Fatalf("got %#v, want AMBIGUOUS_IDENTITY", got)
		}
		if strings.Contains(ie.Error, "project-beta") {
			t.Errorf("ambiguous error leaked other project: %s", ie.Error)
		}
	})

	t.Run("duplicate (harness,id) rows fail closed as ambiguous", func(t *testing.T) {
		got, err := InspectSession(db, InspectOpts{ID: "sess-dup", Project: "project-alpha", Harness: "pi"})
		if err != nil {
			t.Fatalf("err: %v", err)
		}
		ie, ok := got.(*InspectError)
		if !ok || ie.Code != "AMBIGUOUS_IDENTITY" {
			t.Fatalf("got %#v, want AMBIGUOUS_IDENTITY", got)
		}
	})

	t.Run("wrong harness fails closed as NOT_FOUND", func(t *testing.T) {
		got, err := InspectSession(db, InspectOpts{ID: "sess-alpha", Project: "project-alpha", Harness: "claude"})
		if err != nil {
			t.Fatalf("err: %v", err)
		}
		ie, ok := got.(*InspectError)
		if !ok || ie.Code != "NOT_FOUND" {
			t.Fatalf("got %#v, want NOT_FOUND", got)
		}
	})

	t.Run("same id in different harnesses isolates cleanly by harness and project", func(t *testing.T) {
		gotPi, err := InspectSession(db, InspectOpts{ID: "shared-uuid", Project: "project-alpha", Harness: "pi"})
		if err != nil {
			t.Fatalf("err: %v", err)
		}
		resPi, ok := gotPi.(*InspectResult)
		if !ok || len(resPi.Messages) != 1 || resPi.Messages[0].Text != "From Pi" {
			t.Fatalf("pi got %#v", gotPi)
		}

		gotClaudeWrongProj, _ := InspectSession(db, InspectOpts{ID: "shared-uuid", Project: "project-alpha", Harness: "claude"})
		if ie, ok := gotClaudeWrongProj.(*InspectError); !ok || ie.Code != "FORBIDDEN" {
			t.Fatalf("claude with wrong project got %#v, want FORBIDDEN", gotClaudeWrongProj)
		}

		gotClaude, _ := InspectSession(db, InspectOpts{ID: "shared-uuid", Project: "project-beta", Harness: "claude"})
		resCl, ok := gotClaude.(*InspectResult)
		if !ok || len(resCl.Messages) != 1 || resCl.Messages[0].Text != "From Claude" {
			t.Fatalf("claude got %#v", gotClaude)
		}
	})

	t.Run("legacy DB without session_tags fails closed", func(t *testing.T) {
		legacyDB, err := sql.Open("sqlite3", ":memory:")
		if err != nil {
			t.Fatalf("open: %v", err)
		}
		defer legacyDB.Close()
		if _, err := legacyDB.Exec(schema.V4); err != nil {
			t.Fatalf("exec V4: %v", err)
		}
		if _, err := legacyDB.Exec(`INSERT INTO sessions (key, agent, id, cwd, project) VALUES ('claude:leg-1','claude','leg-1','/work/a','alpha')`); err != nil {
			t.Fatalf("insert: %v", err)
		}
		got, err := InspectSession(legacyDB, InspectOpts{ID: "leg-1", Project: "alpha", Harness: "claude"})
		if err != nil {
			t.Fatalf("err: %v", err)
		}
		if ie, ok := got.(*InspectError); !ok || ie.Code != "FORBIDDEN" {
			t.Fatalf("legacy DB without session_tags got %#v, want FORBIDDEN", got)
		}
	})

	t.Run("invalid identity inputs rejected with INVALID_REQUEST", func(t *testing.T) {
		bad := []InspectOpts{
			{ID: "", Project: "p", Harness: "pi"},
			{ID: "x", Project: "", Harness: "pi"},
			{ID: "x", Project: "p", Harness: ""},
			{ID: "x", Project: "p", Harness: "all"},
			{ID: "x", Project: "p", Harness: "shell"},
			{ID: "x", Project: "p", Harness: "bash"},
			{ID: "bad\nid", Project: "p", Harness: "pi"},
			{ID: "x", Project: "bad\x00proj", Harness: "pi"},
		}
		for _, o := range bad {
			got, err := InspectSession(db, o)
			if err != nil {
				t.Fatalf("unexpected err for %+v: %v", o, err)
			}
			if ie, ok := got.(*InspectError); !ok || ie.Code != "INVALID_REQUEST" {
				t.Errorf("%+v -> %#v, want INVALID_REQUEST", o, got)
			}
		}
	})
}

func TestInspectSessionPrivacyAndSanitization(t *testing.T) {
	db := openInspectTestDB(t)
	pemKey := "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAsecretline1\nsecretline2\n-----END RSA PRIVATE KEY-----"
	unclosedPem := "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU="
	jwt := "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"

	seedInspectSession(t, db, seedSession{
		Key: "claude:priv-1", Agent: "claude", ID: "priv-1", Cwd: "/work/priv",
		Tags: [][2]string{{"project", "agent-infra"}},
		Messages: []struct {
			Idx  int
			Role string
			Text string
		}{
			{0, "system", "INTERNAL_SYSTEM_PROMPT_DO_NOT_SHOW"},
			{1, "tool", "RAW_TOOL_ROLE_OUTPUT"},
			{2, "toolResult", "RAW_TOOL_RESULT_ROLE"},
			{3, "assistant", "<thinking>Internal chain of thought SECRET_REASONING</thinking>"},
			{4, "assistant", `{"type":"tool_use","name":"bash","input":{"cmd":"env"}}`},
			{5, "assistant", `{"type":"thinking","thinking":"HIDDEN_JSON_THOUGHT"}`},
			{6, "user", "Please debug auth.\n<system-reminder>HIDDEN_REMINDER</system-reminder>\nHere is my config: OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456 and github ghp_1234567890abcdefghij1234567890 and slack xoxb-1234567890-abcdef"},
			{7, "assistant", "<antml:thinking>Step 1: check key</antml:thinking><antml:function_calls><antml:invoke name=\"read\">/etc/secret</antml:invoke></antml:function_calls>Found the issue.\nAuthorization: Bearer SuperSecretBearerToken123456789\nDB: postgres://admin:TopSecretDBPass@db.internal:5432/prod\nJWT: " + jwt + "\nAWS: AKIAIOSFODNN7EXAMPLE\nGoogle: AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe\n" + pemKey + "\nJSON: {\"api_key\": \"my-secret-api-key\", \"password\": \"hunter22\", \"token\": \"tok_secret_value_1234\", \"status\": \"ok\", \"debug\": false}\nsshpass -p 's3cr3tpass' ssh -i /home/u/prod.pem host\n<thinking>unclosed trailing thought MUST_NOT_LEAK"},
			{8, "assistant", "Unclosed key test: " + unclosedPem},
			{9, "assistant", `{"version":1,"status":"ok"}`},
		},
	})

	got, err := InspectSession(db, InspectOpts{ID: "priv-1", Project: "agent-infra", Harness: "claude"})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	res, ok := got.(*InspectResult)
	if !ok {
		t.Fatalf("expected *InspectResult, got %#v", got)
	}
	if res.Truncated {
		t.Errorf("dropping reasoning/tool turns must not mark truncated=true")
	}
	if len(res.Messages) != 4 {
		t.Fatalf("got %d messages, want 4: %#v", len(res.Messages), res.Messages)
	}

	b, _ := json.Marshal(res.Messages)
	all := string(b)

	forbidden := []string{
		"INTERNAL_SYSTEM_PROMPT",
		"RAW_TOOL_ROLE_OUTPUT",
		"RAW_TOOL_RESULT_ROLE",
		"SECRET_REASONING",
		"HIDDEN_JSON_THOUGHT",
		"HIDDEN_REMINDER",
		"Step 1: check key",
		"/etc/secret",
		"MUST_NOT_LEAK",
		"sk-proj-abcdefghijklmnopqrstuvwxyz123456",
		"ghp_1234567890abcdefghij1234567890",
		"xoxb-1234567890-abcdef",
		"SuperSecretBearerToken123456789",
		"TopSecretDBPass",
		jwt,
		"AKIAIOSFODNN7EXAMPLE",
		"AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe",
		"MIIEpAIBAAKCAQEAsecretline1",
		"b3BlbnNzaC1rZXktdjEAAAAABG5vbmU=",
		"my-secret-api-key",
		"hunter22",
		"tok_secret_value_1234",
		"s3cr3tpass",
		"/home/u/prod.pem",
		"[REDACTED]]",
	}
	for _, needle := range forbidden {
		if strings.Contains(all, needle) {
			t.Errorf("sanitized dialogue leaked %q:\n%s", needle, all)
		}
	}

	// Verify legitimate dialogue and non-secret JSON were preserved.
	if !strings.Contains(res.Messages[0].Text, "Please debug auth.") {
		t.Errorf("user prompt damaged: %q", res.Messages[0].Text)
	}
	if !strings.Contains(res.Messages[1].Text, "Found the issue.") || !strings.Contains(res.Messages[1].Text, "Bearer [REDACTED]") || !strings.Contains(res.Messages[1].Text, "postgres://admin:[REDACTED]@db.internal:5432/prod") {
		t.Errorf("assistant text not properly redacted: %q", res.Messages[1].Text)
	}
	if res.Messages[3].Text != `{"version":1,"status":"ok"}` {
		t.Errorf("normal JSON dialogue should be preserved, got %q", res.Messages[3].Text)
	}
}

func TestInspectSessionByteBoundingAndUTF8Safety(t *testing.T) {
	db := openInspectTestDB(t)
	msgs := make([]struct {
		Idx  int
		Role string
		Text string
	}, 0, 12)
	for i := 0; i < 10; i++ {
		role := "user"
		if i%2 == 1 {
			role = "assistant"
		}
		msgs = append(msgs, struct {
			Idx  int
			Role string
			Text string
		}{i, role, strings.Repeat("こんにちは🚀", 15)}) // ~300 bytes per message
	}
	seedInspectSession(t, db, seedSession{
		Key: "opencode:ses_bound", Agent: "opencode", ID: "ses_bound", Cwd: "/work/b",
		Tags:     [][2]string{{"project", "agent-infra"}},
		Messages: msgs,
	})

	maxBytes := float64(512)
	maxTurn := float64(200)
	got, err := InspectSession(db, InspectOpts{
		ID:           "ses_bound",
		Project:      "agent-infra",
		Harness:      "opencode",
		MaxBytes:     &maxBytes,
		MaxTurnBytes: &maxTurn,
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	res, ok := got.(*InspectResult)
	if !ok {
		t.Fatalf("got %#v", got)
	}
	if !res.Truncated {
		t.Fatalf("expected truncated=true")
	}
	if len(res.Messages) == 0 {
		t.Fatalf("expected at least 1 message")
	}
	totalBytes := 0
	for i, m := range res.Messages {
		if !utf8.ValidString(m.Text) {
			t.Errorf("message %d invalid UTF-8", i)
		}
		if len(m.Text) > int(maxTurn) {
			t.Errorf("message %d len=%d exceeds maxTurnBytes=%d", i, len(m.Text), int(maxTurn))
		}
		if !strings.HasSuffix(m.Text, "…") {
			t.Errorf("message %d expected ellipsis suffix: %q", i, m.Text)
		}
		totalBytes += len(m.Text)
	}
	if totalBytes > int(maxBytes) {
		t.Errorf("totalBytes=%d exceeds maxBytes=%d", totalBytes, int(maxBytes))
	}

	// Verify turn limit preserves chronological tail order.
	lim := float64(2)
	gotLim, err := InspectSession(db, InspectOpts{
		ID:      "ses_bound",
		Project: "agent-infra",
		Harness: "opencode",
		Limit:   &lim,
	})
	if err != nil {
		t.Fatalf("err: %v", err)
	}
	resLim := gotLim.(*InspectResult)
	if !resLim.Truncated || len(resLim.Messages) != 2 {
		t.Fatalf("limit=2 got len=%d truncated=%v", len(resLim.Messages), resLim.Truncated)
	}
	// Msg 8 is user, msg 9 is assistant -> chronological order user then assistant.
	if resLim.Messages[0].Role != "user" || resLim.Messages[1].Role != "assistant" {
		t.Errorf("expected chronological tail [user, assistant], got [%s, %s]", resLim.Messages[0].Role, resLim.Messages[1].Role)
	}
}
