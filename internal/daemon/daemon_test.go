package daemon

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

type fixture struct {
	dir, home, db, state, tagsFile string
}

func newFixture(t *testing.T) fixture {
	t.Helper()
	dir := t.TempDir()
	f := fixture{dir: dir, home: filepath.Join(dir, "home"), db: filepath.Join(dir, "s.sqlite"),
		state: filepath.Join(dir, "state"), tagsFile: filepath.Join(dir, "tags", "tags.jsonl")}
	os.MkdirAll(filepath.Dir(f.tagsFile), 0o755)
	return f
}

func piLines(id, cwd, user, asst string) string {
	return strings.Join([]string{
		fmt.Sprintf(`{"type":"session","id":%q,"cwd":%q,"timestamp":"2026-12-14T11:50:00.000Z"}`, id, cwd),
		fmt.Sprintf(`{"type":"message","timestamp":"2026-12-14T11:51:00.000Z","message":{"role":"user","content":%q}}`, user),
		fmt.Sprintf(`{"type":"message","timestamp":"2026-12-14T11:52:00.000Z","message":{"role":"assistant","content":[{"type":"text","text":%q}]}}`, asst),
	}, "\n") + "\n"
}

func (f fixture) writePi(t *testing.T, proj, name, id, user, asst string) string {
	t.Helper()
	p := filepath.Join(f.home, ".pi", "agent", "sessions", proj, name+".jsonl")
	os.MkdirAll(filepath.Dir(p), 0o755)
	if err := os.WriteFile(p, []byte(piLines(id, "/w/"+proj, user, asst)), 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func (f fixture) start(t *testing.T, mut func(*Options)) *Server {
	t.Helper()
	o := Options{StateDir: f.state, DBPath: f.db, Home: f.home, TagsFile: f.tagsFile, NoHC: true,
		StartupDelay: time.Millisecond, PollInterval: time.Hour, Debounce: 50 * time.Millisecond,
		QueryQuietTime: time.Millisecond}
	if mut != nil {
		mut(&o)
	}
	s, err := Start(o)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Shutdown("test") })
	return s
}

// client is a persistent NDJSON client.
type client struct {
	c net.Conn
	r *bufio.Reader
}

func dial(t *testing.T, s *Server) *client {
	t.Helper()
	c, err := net.Dial("tcp", "127.0.0.1:"+strconv.Itoa(s.State().Port))
	if err != nil {
		t.Fatal(err)
	}
	c.SetDeadline(time.Now().Add(10 * time.Second))
	t.Cleanup(func() { c.Close() })
	return &client{c, bufio.NewReaderSize(c, 1<<20)}
}

func (cl *client) send(t *testing.T, frame any) map[string]any {
	t.Helper()
	b, _ := json.Marshal(frame)
	if _, err := cl.c.Write(append(b, '\n')); err != nil {
		t.Fatal(err)
	}
	return cl.recv(t)
}

func (cl *client) recv(t *testing.T) map[string]any {
	t.Helper()
	line, err := cl.r.ReadBytes('\n')
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	var m map[string]any
	if err := json.Unmarshal(line, &m); err != nil {
		t.Fatalf("bad json %q: %v", line, err)
	}
	return m
}

func waitFor(t *testing.T, d time.Duration, what string, cond func() bool) {
	t.Helper()
	dl := time.Now().Add(d)
	for time.Now().Before(dl) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timeout waiting for %s", what)
}

func searchCount(t *testing.T, s *Server, q string) int {
	t.Helper()
	cl := dial(t, s)
	m := cl.send(t, map[string]any{"id": 1, "token": s.Token(), "op": "search", "params": map[string]any{"query": q}})
	ss, _ := m["sessions"].([]any)
	return len(ss)
}

func TestStateFilesAndLoopbackBind(t *testing.T) {
	f := newFixture(t)
	s := f.start(t, nil)
	st, tok := ReadState(f.state)
	if st == nil || st.Version != 2 || st.SchemaVersion != "4" || st.Host != "127.0.0.1" || st.Engine != "go" ||
		st.PID != os.Getpid() || st.Port != s.State().Port || st.DBPath != f.db || st.StartedAt == 0 {
		t.Fatalf("daemon.json: %+v", st)
	}
	if len(tok) != 64 || tok != s.Token() {
		t.Fatalf("token %q", tok)
	}
	for _, p := range []string{statePath(f.state), tokenPath(f.state)} {
		fi, _ := os.Stat(p)
		if fi.Mode().Perm() != 0o600 {
			t.Errorf("%s mode %v", p, fi.Mode().Perm())
		}
	}
	if a := s.ln.Addr().(*net.TCPAddr); !a.IP.IsLoopback() {
		t.Fatalf("bound to %v", a)
	}
	s.Shutdown("test")
	if _, err := os.Stat(statePath(f.state)); !os.IsNotExist(err) {
		t.Fatal("daemon.json not removed on shutdown")
	}
}

func TestAuthRejection(t *testing.T) {
	f := newFixture(t)
	s := f.start(t, nil)
	wrong := strings.Repeat("0", 64)
	for _, tc := range []struct {
		name  string
		frame map[string]any
	}{
		{"missing", map[string]any{"id": 7, "op": "ping"}},
		{"wrong", map[string]any{"id": 7, "token": wrong, "op": "ping"}},
		{"prefix", map[string]any{"id": 7, "token": s.Token()[:63], "op": "ping"}},
		{"nonstring", map[string]any{"id": 7, "token": 12345, "op": "ping"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cl := dial(t, s)
			m := cl.send(t, tc.frame)
			if m["ok"] != false || m["code"] != "UNAUTHORIZED" || m["id"] != float64(7) {
				t.Fatalf("got %v", m)
			}
			// Socket is closed after rejection.
			cl.c.SetReadDeadline(time.Now().Add(time.Second))
			if _, err := cl.r.ReadByte(); err == nil {
				t.Fatal("socket still open after UNAUTHORIZED")
			}
		})
	}
	// Authed socket that later sends a wrong token is dropped too.
	cl := dial(t, s)
	if m := cl.send(t, map[string]any{"id": 1, "token": s.Token(), "op": "ping"}); m["ok"] != true {
		t.Fatal(m)
	}
	if m := cl.send(t, map[string]any{"id": 2, "token": wrong, "op": "ping"}); m["code"] != "UNAUTHORIZED" || m["error"] != "Invalid token" {
		t.Fatal(m)
	}
}

func TestPersistentPipelinedClient(t *testing.T) {
	f := newFixture(t)
	f.writePi(t, "--p--", "s1", "uuid-1", "grinder alignment fix", "fixed the grinder")
	f.writePi(t, "--p--", "s2", "uuid-2", "coffee beans", "ok")
	s := f.start(t, nil)
	waitFor(t, 5*time.Second, "backfill", func() bool { return s.Cycles() > 0 && !s.Indexing() })

	cl := dial(t, s)
	tok := s.Token()
	// Pipeline 5 requests in one write; only the first carries the token.
	var batch strings.Builder
	frames := []map[string]any{
		{"id": 1, "token": tok, "op": "ping"},
		{"id": 2, "op": "search", "params": map[string]any{"query": "grinder", "group": true, "messageLimit": 5}},
		{"id": "three", "op": "list", "params": map[string]any{"limit": 10, "subagents": "include"}},
		{"id": 4, "op": "facets", "params": map[string]any{"days": nil}},
		{"id": 5, "op": "skill-counts"},
		{"id": 6, "op": "skillCounts"},
		{"id": 7, "op": "stats"},
		{"id": 8, "op": "read", "params": map[string]any{"session": "uuid-1", "around": 0, "window": 1}},
		{"id": 9, "op": "read", "params": map[string]any{"session": "nope"}},
		{"id": 10, "op": "read", "params": map[string]any{}},
		{"id": 11, "op": "bogus"},
		{"id": 12, "op": "status"},
	}
	for _, fr := range frames {
		b, _ := json.Marshal(fr)
		batch.Write(b)
		batch.WriteByte('\n')
	}
	cl.c.Write([]byte(batch.String()))
	got := map[string]map[string]any{}
	for range frames {
		m := cl.recv(t)
		got[fmt.Sprint(m["id"])] = m
	}
	if p := got["1"]; p["ok"] != true || p["version"] != float64(2) || p["schemaVersion"] != "4" || p["engine"] != "go" {
		t.Errorf("ping %v", p)
	}
	if sr := got["2"]; sr["ok"] != true || sr["matchMode"] != "fts_and" || len(sr["sessions"].([]any)) != 1 || len(sr["messages"].([]any)) == 0 {
		t.Errorf("search %v", sr)
	}
	if l := got["three"]; l["ok"] != true || l["total"] != float64(2) {
		t.Errorf("list %v", l)
	}
	if fc := got["4"]; fc["ok"] != true || fc["total"] != float64(2) {
		t.Errorf("facets %v", fc)
	}
	for _, k := range []string{"5", "6"} {
		if sc := got[k]; sc["ok"] != true || sc["counts"] == nil {
			t.Errorf("skill-counts %v", sc)
		}
	}
	if st := got["7"]; st["ok"] != true || st["total"] != float64(2) || st["dbPath"] != f.db {
		t.Errorf("stats %v", st)
	}
	if rd := got["8"]; rd["ok"] != true || rd["totalMessages"] != float64(2) {
		t.Errorf("read %v", rd)
	}
	if nf := got["9"]; nf["ok"] != false || nf["code"] != "NOT_FOUND" {
		t.Errorf("not found %v", nf)
	}
	if ir := got["10"]; ir["code"] != "INVALID_REQUEST" {
		t.Errorf("missing session %v", ir)
	}
	if u := got["11"]; u["code"] != "INVALID_REQUEST" || u["error"] != "Unknown op: bogus" {
		t.Errorf("unknown op %v", u)
	}
	if st := got["12"]; st["ok"] != true || st["pid"] != float64(os.Getpid()) {
		t.Errorf("status %v", st)
	}
}

func TestOneShotClientsAndFraming(t *testing.T) {
	f := newFixture(t)
	f.writePi(t, "--p--", "s1", "uuid-1", "hello world", "hi")
	s := f.start(t, nil)
	waitFor(t, 5*time.Second, "backfill", func() bool { return s.Cycles() > 0 })
	for i := 0; i < 20; i++ {
		line, err := RPC(s.State().Port, s.Token(), "list", map[string]any{"limit": 5}, 2*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(string(line), `{"id":1,"ok":true,"ms":`) {
			t.Fatalf("frame order: %s", line[:60])
		}
	}
	cl := dial(t, s)
	cl.c.Write([]byte("{not json\n"))
	if m := cl.recv(t); m["code"] != "INVALID_REQUEST" || m["error"] != "Malformed JSON" || m["id"] != nil {
		t.Fatal(m)
	}
	cl.c.Write([]byte("[1,2]\n"))
	if m := cl.recv(t); m["code"] != "INVALID_REQUEST" {
		t.Fatal(m)
	}
	// Oversized frame drops the connection.
	cl2 := dial(t, s)
	cl2.c.Write([]byte(`{"id":1,"token":"` + strings.Repeat("x", MaxFrameBytes+10)))
	if m := cl2.recv(t); m["error"] != "Frame exceeded 256 KB limit" {
		t.Fatal(m)
	}
}

func TestParamsCamelCaseFiltersAndTags(t *testing.T) {
	f := newFixture(t)
	f.writePi(t, "--alpha--", "s1", "uuid-a", "deploy pipeline alpha", "done")
	f.writePi(t, "--beta--", "s2", "uuid-b", "deploy pipeline beta", "done")
	s := f.start(t, nil)
	waitFor(t, 5*time.Second, "backfill", func() bool { return s.Cycles() > 0 && !s.Indexing() })
	cl := dial(t, s)
	tok := s.Token()
	m := cl.send(t, map[string]any{"id": 1, "token": tok, "op": "tag", "params": map[string]any{"agent": "pi", "id": "uuid-a", "tags": []string{"proj=alpha", "role=lead"}}})
	if m["ok"] != true || m["applied"] != true || m["tagsFile"] != f.tagsFile {
		t.Fatalf("tag %v", m)
	}
	for _, p := range []map[string]any{
		{"query": "deploy", "tag": "proj=alpha"},
		{"query": "deploy", "tags": []string{"proj=alpha", "role=lead"}},
		{"query": "deploy", "tags": map[string]any{"proj": "alpha"}},
		{"query": "deploy", "cwd": "/w/--alpha--"},
		{"query": "deploy", "excludeSession": []string{"uuid-b"}, "maxChars": 100000, "days": 0},
	} {
		r := cl.send(t, map[string]any{"id": 2, "op": "search", "params": p})
		ss := r["sessions"].([]any)
		if len(ss) != 1 || ss[0].(map[string]any)["id"] != "uuid-a" {
			t.Errorf("%v -> %v", p, r)
		}
	}
	r := cl.send(t, map[string]any{"id": 3, "op": "list", "params": map[string]any{"tag": "proj=alpha"}})
	if r["total"] != float64(1) {
		t.Errorf("list tag %v", r)
	}
	r = cl.send(t, map[string]any{"id": 4, "op": "facets", "params": map[string]any{"tags": []string{"role=lead"}}})
	if r["total"] != float64(1) {
		t.Errorf("facets tag %v", r)
	}
	r = cl.send(t, map[string]any{"id": 5, "op": "search", "params": map[string]any{"tag": "noequals"}})
	if r["code"] != "INVALID_REQUEST" {
		t.Errorf("bad tag %v", r)
	}
	r = cl.send(t, map[string]any{"id": 6, "op": "read", "params": map[string]any{"session": "uuid-a", "tail": 1, "maxTurnChars": 200, "maxChars": 1000}})
	if r["ok"] != true || len(r["messages"].([]any)) != 1 {
		t.Errorf("read tail %v", r)
	}
	r = cl.send(t, map[string]any{"id": 7, "op": "tag", "params": map[string]any{"tags": "k=v"}})
	if r["code"] != "INVALID_REQUEST" {
		t.Errorf("tag without key %v", r)
	}
}

func TestSyncPathNudgeAndScheduled(t *testing.T) {
	f := newFixture(t)
	s := f.start(t, func(o *Options) { o.NoWatch = true })
	waitFor(t, 5*time.Second, "startup cycle", func() bool { return s.Cycles() > 0 })
	p := f.writePi(t, "--p--", "nudge", "uuid-n", "nudged transcript zebra", "ok")
	cl := dial(t, s)
	m := cl.send(t, map[string]any{"id": 1, "token": s.Token(), "op": "sync", "params": map[string]any{"path": p}})
	if m["ok"] != true || m["indexed"] != float64(1) || m["key"] != "pi:"+p {
		t.Fatalf("sync path %v", m)
	}
	if n := searchCount(t, s, "zebra"); n != 1 {
		t.Fatalf("nudged session not searchable (%d)", n)
	}
	m = cl.send(t, map[string]any{"id": 2, "op": "sync", "params": map[string]any{"recentOnly": true}})
	if m["ok"] != true || m["scheduled"] != true || m["indexing"] != true {
		t.Fatalf("sync scheduled %v", m)
	}
}

// Queries stay fast while a large backfill runs (reader pool never waits on
// the writer).
func TestConcurrentQueriesDuringBackfill(t *testing.T) {
	f := newFixture(t)
	body := strings.Repeat("lorem ipsum dolor sit amet grinder ", 400)
	for i := 0; i < 300; i++ {
		f.writePi(t, fmt.Sprintf("--p%02d--", i%12), fmt.Sprintf("s%03d", i), fmt.Sprintf("uuid-%03d", i), body, body)
	}
	s := f.start(t, func(o *Options) { o.NoWatch = true; o.QueryQuietTime = time.Millisecond })
	waitFor(t, 5*time.Second, "backfill start", func() bool { return s.Indexing() })

	var mu sync.Mutex
	var lat []time.Duration
	var wg sync.WaitGroup
	for w := 0; w < 4; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			cl := dial(t, s)
			first := true
			for i := 0; i < 40 && s.Indexing(); i++ {
				fr := map[string]any{"id": i, "op": "search", "params": map[string]any{"query": "grinder", "limit": 10}}
				if first {
					fr["token"] = s.Token()
					first = false
				}
				t0 := time.Now()
				m := cl.send(t, fr)
				d := time.Since(t0)
				if m["ok"] != true {
					t.Errorf("search during backfill: %v", m)
					return
				}
				mu.Lock()
				lat = append(lat, d)
				mu.Unlock()
				time.Sleep(5 * time.Millisecond)
			}
		}()
	}
	wg.Wait()
	waitFor(t, 60*time.Second, "backfill done", func() bool { return !s.Indexing() })
	if n := searchCount(t, s, "grinder"); n == 0 {
		t.Fatal("no results after backfill")
	}
	st, _ := RPC(s.State().Port, s.Token(), "stats", nil, time.Second)
	if !strings.Contains(string(st), `"total":300`) {
		t.Fatalf("stats after backfill: %s", st)
	}
	if len(lat) == 0 {
		t.Skip("backfill finished before queries ran")
	}
	var worst time.Duration
	for _, d := range lat {
		if d > worst {
			worst = d
		}
	}
	t.Logf("%d queries during backfill, worst %v", len(lat), worst)
	if worst > 500*time.Millisecond {
		t.Fatalf("query blocked by backfill: worst %v", worst)
	}
}

func TestFsnotifyLiveTranscriptAndTagsLedger(t *testing.T) {
	f := newFixture(t)
	f.writePi(t, "--live--", "s1", "uuid-live", "initial words", "ok")
	s := f.start(t, nil)
	waitFor(t, 5*time.Second, "backfill", func() bool { return s.Cycles() > 0 && !s.Indexing() })
	if len(s.WatchedDirs()) == 0 {
		t.Fatal("nothing watched")
	}
	// Append a turn to a live transcript.
	p := filepath.Join(f.home, ".pi", "agent", "sessions", "--live--", "s1.jsonl")
	fh, _ := os.OpenFile(p, os.O_APPEND|os.O_WRONLY, 0)
	fh.WriteString(`{"type":"message","timestamp":"2026-12-14T11:53:00.000Z","message":{"role":"user","content":"appended kumquat turn"}}` + "\n")
	fh.Close()
	waitFor(t, 5*time.Second, "appended turn indexed", func() bool { return searchCount(t, s, "kumquat") == 1 })

	// New project dir + new transcript.
	f.writePi(t, "--fresh--", "s9", "uuid-fresh", "brand new persimmon", "ok")
	waitFor(t, 5*time.Second, "new dir indexed", func() bool { return searchCount(t, s, "persimmon") == 1 })

	// tags.jsonl written by another process (proj) gets applied.
	row := `{"ts":"2026-12-14T12:00:00Z","agent":"pi","id":"uuid-live","cwd":"/w/--live--","tags":{"project":"agent-infra"}}` + "\n"
	os.WriteFile(f.tagsFile, []byte(row), 0o644)
	waitFor(t, 5*time.Second, "ledger applied", func() bool {
		line, err := RPC(s.State().Port, s.Token(), "list", map[string]any{"tag": "project=agent-infra"}, time.Second)
		return err == nil && strings.Contains(string(line), `"total":1`)
	})
}

func TestIdleAutoExit(t *testing.T) {
	f := newFixture(t)
	s := f.start(t, func(o *Options) { o.IdleMs = 300; o.NoWatch = true })
	// An open persistent socket keeps it alive.
	cl := dial(t, s)
	cl.send(t, map[string]any{"id": 1, "token": s.Token(), "op": "ping"})
	select {
	case <-s.Done():
		t.Fatal("exited with an open socket")
	case <-time.After(900 * time.Millisecond):
	}
	cl.c.Close()
	select {
	case <-s.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("did not idle-exit")
	}
	if _, err := os.Stat(statePath(f.state)); !os.IsNotExist(err) {
		t.Fatal("daemon.json left behind")
	}
}

func TestShutdownRPC(t *testing.T) {
	f := newFixture(t)
	s := f.start(t, func(o *Options) { o.NoWatch = true })
	line, err := RPC(s.State().Port, s.Token(), "shutdown", nil, time.Second)
	if err != nil || !strings.Contains(string(line), `"ok":true`) {
		t.Fatal(err, string(line))
	}
	select {
	case <-s.Done():
	case <-time.After(3 * time.Second):
		t.Fatal("shutdown rpc ignored")
	}
}

func TestSingleInstanceLock(t *testing.T) {
	dir := t.TempDir()
	l1, err := acquireLock(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := acquireLock(dir); err != ErrAlreadyRunning {
		t.Fatalf("second lock: %v", err)
	}
	l1.Close()
	l3, err := acquireLock(dir)
	if err != nil {
		t.Fatalf("relock after release: %v", err)
	}
	l3.Close()
}

func TestStaleStateDetection(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(statePath(dir), []byte(`{"version":2,"port":1,"pid":999999,"dbPath":"/x"}`), 0o600)
	os.WriteFile(tokenPath(dir), []byte("tok\n"), 0o600)
	if st, _ := LiveState(dir); st != nil {
		t.Fatal("dead pid treated as live")
	}
	if r := Status(dir); r.Running {
		t.Fatal("status running for stale state")
	}
	Stop(dir)
	if _, err := os.Stat(statePath(dir)); !os.IsNotExist(err) {
		t.Fatal("stale daemon.json not cleaned")
	}
}

// The live Pi client (pi-extensions pilot-client.ts) must work unchanged
// against the Go daemon. Skips when node or the client checkout is missing.
func TestCrossRuntimePiClient(t *testing.T) {
	client := os.Getenv("PILOT_CLIENT_TS")
	if client == "" {
		home, _ := os.UserHomeDir()
		client = filepath.Join(home, "dev/personal/tools/pi-extensions/packages/pi-ext/extensions/session-store/pilot-client.ts")
	}
	// pilot-client.ts uses TS parameter properties, which Node's type
	// stripping rejects; bun runs it as-is (Pi loads it via its own TS loader).
	node, err := exec.LookPath("bun")
	if err != nil {
		t.Skip("bun not installed")
	}
	if _, err := os.Stat(client); err != nil {
		t.Skip("pilot-client.ts not found")
	}
	f := newFixture(t)
	f.state = filepath.Join(f.dir, "xdg-cache", "pilot")
	f.writePi(t, "--p--", "s1", "uuid-1", "grinder alignment fix", "fixed the grinder")
	f.writePi(t, "--p--", "s2", "uuid-2", "other topic", "ok")
	s := f.start(t, nil)
	waitFor(t, 5*time.Second, "backfill", func() bool { return s.Cycles() > 0 && !s.Indexing() })

	script, _ := filepath.Abs("testdata/pilot_client_compat.mjs")
	cmd := exec.Command(node, "run", script, client)
	cmd.Env = append(os.Environ(), "XDG_CACHE_HOME="+filepath.Join(f.dir, "xdg-cache"), "PILOT_SESSIONS_SCRIPT=")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("node client: %v\n%s", err, out)
	}
	t.Logf("pi client: %s", bytes.TrimSpace(out))
	var r struct {
		State *struct {
			Version  int
			TokenLen int
		}
		Ping struct {
			OK      bool
			Version int
		}
		Search struct {
			OK       bool
			Sessions int
			FirstID  string
			Messages int
		}
		List struct {
			OK    bool
			Total int
		}
		Read struct {
			OK            bool
			TotalMessages int
			Messages      int
		}
		Facets struct {
			OK    bool
			Total int
		}
		NotFound string
	}
	if err := json.Unmarshal(bytes.TrimSpace(out), &r); err != nil {
		t.Fatal(err)
	}
	if r.State == nil || r.State.Version != 2 || r.State.TokenLen != 64 || !r.Ping.OK || r.Ping.Version != 2 ||
		!r.Search.OK || r.Search.Sessions != 1 || r.Search.FirstID != "uuid-1" || r.Search.Messages == 0 ||
		!r.List.OK || r.List.Total != 2 || !r.Read.OK || r.Read.Messages != 1 || !r.Facets.OK || r.Facets.Total != 2 ||
		r.NotFound != "NOT_FOUND" {
		t.Fatalf("unexpected: %s", out)
	}
}

// Shutdown must not wait for the idle ticker (default idle check is 30 s).
func TestShutdownIsPromptWithLongIdle(t *testing.T) {
	f := newFixture(t)
	s := f.start(t, func(o *Options) { o.IdleMs = DefaultIdleMs; o.NoWatch = true })
	time.Sleep(50 * time.Millisecond)
	t0 := time.Now()
	s.Shutdown("test")
	if d := time.Since(t0); d > 2*time.Second {
		t.Fatalf("shutdown took %v", d)
	}
}

func TestInspectSessionRPC(t *testing.T) {
	f := newFixture(t)
	piFile := f.writePi(t, "--p--", "s1", "uuid-rpc-1", "inspect secret ghp_1234567890abcdefghij1234567890", "<thinking>hidden</thinking>visible reply")
	s := f.start(t, func(o *Options) { o.NoWatch = true })
	waitFor(t, 5*time.Second, "backfill", func() bool { return s.Cycles() > 0 && !s.Indexing() })

	// Before tag: FORBIDDEN.
	line, err := RPC(s.State().Port, s.Token(), "inspect-session", map[string]any{
		"id": "uuid-rpc-1", "project": "agent-infra", "harness": "pi",
	}, time.Second)
	if err != nil {
		t.Fatalf("rpc: %v", err)
	}
	if !strings.Contains(string(line), `"code":"FORBIDDEN"`) {
		t.Fatalf("expected FORBIDDEN before tag, got %s", line)
	}

	// Tag via RPC.
	tagLine, err := RPC(s.State().Port, s.Token(), "tag", map[string]any{
		"agent": "pi", "id": "uuid-rpc-1", "tag": "project=agent-infra",
	}, time.Second)
	if err != nil || !strings.Contains(string(tagLine), `"applied":true`) {
		t.Fatalf("tag rpc: %v %s", err, tagLine)
	}

	// Verified inspect-session over daemon RPC.
	line, err = RPC(s.State().Port, s.Token(), "inspect-session", map[string]any{
		"id": "uuid-rpc-1", "project": "agent-infra", "harness": "pi",
	}, time.Second)
	if err != nil {
		t.Fatalf("rpc: %v", err)
	}
	var resp struct {
		OK         bool `json:"ok"`
		CanResume  bool `json:"canResume"`
		Truncated  bool `json:"truncated"`
		ResumeArgv []string `json:"resumeArgv"`
		Messages   []struct {
			Role string `json:"role"`
			Text string `json:"text"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(line, &resp); err != nil {
		t.Fatalf("unmarshal: %v (%s)", err, line)
	}
	if !resp.OK || !resp.CanResume || resp.Truncated || len(resp.Messages) != 2 {
		t.Fatalf("unexpected rpc response: %s", line)
	}
	if len(resp.ResumeArgv) != 3 || resp.ResumeArgv[0] != "pi" || resp.ResumeArgv[1] != "--session" || resp.ResumeArgv[2] != piFile {
		t.Fatalf("unexpected resumeArgv: %v", resp.ResumeArgv)
	}
	if strings.Contains(string(line), "ghp_1234567890abcdefghij1234567890") || strings.Contains(string(line), "hidden") {
		t.Fatalf("rpc leaked secret or thinking: %s", line)
	}

	// Cross-project rejection over daemon RPC.
	cross, err := RPC(s.State().Port, s.Token(), "inspect-session", map[string]any{
		"id": "uuid-rpc-1", "project": "other-proj", "harness": "pi",
	}, time.Second)
	if err != nil {
		t.Fatalf("rpc: %v", err)
	}
	if !strings.Contains(string(cross), `"code":"FORBIDDEN"`) || strings.Contains(string(cross), "visible reply") {
		t.Fatalf("cross-project rpc unexpected: %s", cross)
	}
}
