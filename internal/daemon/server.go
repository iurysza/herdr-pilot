package daemon

import (
	"bufio"
	"bytes"
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math"
	"net"
	"net/url"
	"os"
	"runtime"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	sqlite3 "github.com/mattn/go-sqlite3"

	"github.com/iurysza/herdr-pilot/internal/extract"
	"github.com/iurysza/herdr-pilot/internal/query"
	"github.com/iurysza/herdr-pilot/internal/schema"
	"github.com/iurysza/herdr-pilot/internal/tags"
)

// Options configure a foreground daemon.
type Options struct {
	StateDir string
	DBPath   string
	IdleMs   int64 // 0 disables idle exit
	Home     string
	TagsFile string
	NoWatch  bool
	NoHC     bool // skip live `hc ls` label harvest in background cycles
	// Test knobs (zero = production defaults).
	PollInterval   time.Duration
	Debounce       time.Duration
	StartupDelay   time.Duration
	QueryQuietTime time.Duration
	Logf           func(format string, a ...any)
}

// Server is one running daemon.
type Server struct {
	opts   Options
	token  []byte
	ln     net.Listener
	wdb    *sql.DB // single writer connection (sync, tag, nudges)
	rdb    *sql.DB // query_only reader pool (WAL snapshots, never blocked by writes)
	wmu    sync.Mutex
	state  State
	logf   func(format string, a ...any)
	bg     *background
	closed atomic.Bool
	done   chan struct{}
	stopc  chan struct{} // closed when Shutdown starts

	connMu sync.Mutex
	conns  map[net.Conn]struct{}

	lastActivity atomic.Int64 // unix ms
	lastQuery    atomic.Int64 // unix ms
	wg           sync.WaitGroup
	shutdownOnce sync.Once
}

const readerDriver = "sqlite3_pilot_reader"

func init() {
	sql.Register(readerDriver, &sqlite3.SQLiteDriver{
		ConnectHook: func(c *sqlite3.SQLiteConn) error {
			_, err := c.Exec(`PRAGMA busy_timeout = 5000; PRAGMA cache_size = -2000; PRAGMA query_only = 1;`, nil)
			return err
		},
	})
}

func openReader(dbPath string) (*sql.DB, error) {
	db, err := sql.Open(readerDriver, "file:"+(&url.URL{Path: dbPath}).EscapedPath())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(4)
	db.SetMaxIdleConns(2)
	db.SetConnMaxIdleTime(60 * time.Second) // idle conns release their page cache
	return db, nil
}

func nowMs() int64 { return time.Now().UnixMilli() }

// Start opens the DBs, binds 127.0.0.1:0, writes daemon.token + daemon.json,
// and starts the accept loop and background sync. It does not block.
func Start(opts Options) (*Server, error) {
	if opts.StateDir == "" {
		opts.StateDir = DefaultStateDir()
	}
	if opts.Home == "" {
		opts.Home, _ = os.UserHomeDir()
	}
	if err := os.MkdirAll(opts.StateDir, 0o700); err != nil {
		return nil, err
	}
	s := &Server{opts: opts, done: make(chan struct{}), stopc: make(chan struct{}), conns: map[net.Conn]struct{}{}}
	s.logf = opts.Logf
	if s.logf == nil {
		s.logf = func(string, ...any) {}
	}
	tok, err := newToken()
	if err != nil {
		return nil, err
	}
	s.token = []byte(tok)

	wdb, err := schema.Open(opts.DBPath, schema.OpenOptions{})
	if err != nil {
		return nil, fmt.Errorf("open index: %w", err)
	}
	s.wdb = wdb
	rdb, err := openReader(opts.DBPath)
	if err != nil {
		wdb.Close()
		return nil, err
	}
	s.rdb = rdb

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		rdb.Close()
		wdb.Close()
		return nil, err
	}
	s.ln = ln
	if err := writeAtomic0600(tokenPath(opts.StateDir), append([]byte(tok), '\n')); err != nil {
		s.closeResources()
		return nil, err
	}
	s.state = State{
		Version: ProtocolVersion, SchemaVersion: schema.Version, Host: "127.0.0.1",
		Port: ln.Addr().(*net.TCPAddr).Port, PID: os.Getpid(), DBPath: opts.DBPath,
		StartedAt: nowMs(), Engine: "go",
	}
	b, _ := json.MarshalIndent(s.state, "", "  ")
	if err := writeAtomic0600(statePath(opts.StateDir), append(b, '\n')); err != nil {
		s.closeResources()
		return nil, err
	}
	s.lastActivity.Store(nowMs())
	s.logf("listening on 127.0.0.1:%d db=%s engine=go", s.state.Port, opts.DBPath)

	// bg must exist before the first connection is served.
	s.bg = newBackground(s)
	s.wg.Add(1)
	go s.acceptLoop()
	s.bg.start()
	if opts.IdleMs > 0 {
		s.wg.Add(1)
		go s.idleLoop()
	}
	return s, nil
}

// State returns the daemon.json contents written at start.
func (s *Server) State() State { return s.state }

// Token returns the auth token (tests).
func (s *Server) Token() string { return string(s.token) }

// Done is closed after Shutdown completes.
func (s *Server) Done() <-chan struct{} { return s.done }

func (s *Server) closeResources() {
	if s.ln != nil {
		s.ln.Close()
	}
	if s.rdb != nil {
		s.rdb.Close()
	}
	if s.wdb != nil {
		s.wdb.Close()
	}
}

// Shutdown stops accepting, closes sockets, stops background work, removes
// daemon.json when it still names this PID, and closes the DBs.
func (s *Server) Shutdown(reason string) {
	s.shutdownOnce.Do(func() {
		s.closed.Store(true)
		close(s.stopc)
		s.logf("shutting down: %s", reason)
		s.ln.Close()
		s.connMu.Lock()
		for c := range s.conns {
			c.Close()
		}
		s.connMu.Unlock()
		if s.bg != nil {
			s.bg.stop()
		}
		if st, _ := ReadState(s.opts.StateDir); st != nil && st.PID == os.Getpid() && st.Port == s.state.Port {
			os.Remove(statePath(s.opts.StateDir))
		}
		s.wg.Wait()
		s.wmu.Lock()
		s.rdb.Close()
		s.wdb.Close()
		s.wmu.Unlock()
		close(s.done)
	})
}

func (s *Server) acceptLoop() {
	defer s.wg.Done()
	for {
		c, err := s.ln.Accept()
		if err != nil {
			if s.closed.Load() {
				return
			}
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				continue
			}
			return
		}
		if tc, ok := c.(*net.TCPConn); ok {
			tc.SetNoDelay(true) //nolint:errcheck
		}
		s.connMu.Lock()
		if s.closed.Load() {
			s.connMu.Unlock()
			c.Close()
			return
		}
		s.conns[c] = struct{}{}
		s.connMu.Unlock()
		s.wg.Add(1)
		go s.serveConn(c)
	}
}

func (s *Server) activeConns() int {
	s.connMu.Lock()
	defer s.connMu.Unlock()
	return len(s.conns)
}

func (s *Server) idleLoop() {
	defer s.wg.Done()
	check := time.Duration(s.opts.IdleMs/2) * time.Millisecond
	if check > 30*time.Second {
		check = 30 * time.Second
	}
	if check < 250*time.Millisecond {
		check = 250 * time.Millisecond
	}
	t := time.NewTicker(check)
	defer t.Stop()
	for {
		select {
		case <-s.stopc:
			return
		case <-t.C:
			if s.closed.Load() {
				return
			}
			if s.activeConns() == 0 && !s.bg.running() && nowMs()-s.lastActivity.Load() >= s.opts.IdleMs {
				go s.Shutdown("idle")
				return
			}
		}
	}
}

// request is one NDJSON frame.
type request struct {
	ID     json.RawMessage `json:"id"`
	Token  json.RawMessage `json:"token"`
	Op     *string         `json:"op"`
	Params json.RawMessage `json:"params"`
}

func (r *request) idJSON() []byte {
	if len(r.ID) == 0 {
		return []byte("null")
	}
	return r.ID
}

func errFrame(id []byte, code, msg string) []byte {
	m, _ := query.MarshalJS(msg)
	var b bytes.Buffer
	b.WriteString(`{"id":`)
	b.Write(id)
	b.WriteString(`,"ok":false,"code":"`)
	b.WriteString(code)
	b.WriteString(`","error":`)
	b.Write(m)
	b.WriteString("}\n")
	return b.Bytes()
}

// tokenOK mirrors Node tokensEqual: only a non-empty JSON string can match.
func (s *Server) tokenOK(raw json.RawMessage) bool {
	var got string
	if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &got) != nil || got == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(got), s.token) == 1
}

func (s *Server) serveConn(c net.Conn) {
	defer s.wg.Done()
	defer func() {
		c.Close()
		s.connMu.Lock()
		delete(s.conns, c)
		s.connMu.Unlock()
	}()
	w := bufio.NewWriterSize(c, 16*1024)
	send := func(b []byte) bool {
		if _, err := w.Write(b); err != nil {
			return false
		}
		return w.Flush() == nil
	}
	authed := false
	var pending []byte // bytes after the last newline
	var lines [][]byte
	tmp := make([]byte, 32*1024)
	for {
		if len(lines) == 0 {
			n, err := c.Read(tmp)
			if n > 0 {
				pending = append(pending, tmp[:n]...)
				for {
					i := bytes.IndexByte(pending, '\n')
					if i < 0 {
						break
					}
					lines = append(lines, append([]byte(nil), pending[:i]...))
					pending = pending[i+1:]
				}
				// Like Node: an unterminated frame past the cap kills the socket.
				if len(pending) > MaxFrameBytes {
					send(errFrame([]byte("null"), "INVALID_REQUEST", "Frame exceeded 256 KB limit"))
					return
				}
				if len(pending) == 0 {
					pending = nil
				}
			}
			if len(lines) == 0 {
				if err != nil {
					return
				}
				continue
			}
		}
		raw := bytes.TrimSpace(lines[0])
		lines = lines[1:]
		if len(raw) == 0 {
			continue
		}
		if len(raw) > MaxFrameBytes {
			send(errFrame([]byte("null"), "INVALID_REQUEST", "Frame exceeded 256 KB limit"))
			return
		}
		var req request
		if err := json.Unmarshal(raw, &req); err != nil {
			if raw[0] != '{' && json.Valid(raw) {
				if !send(errFrame([]byte("null"), "INVALID_REQUEST", "Invalid request object")) {
					return
				}
				continue
			}
			if !send(errFrame([]byte("null"), "INVALID_REQUEST", "Malformed JSON")) {
				return
			}
			continue
		}
		id := req.idJSON()
		if !authed {
			if !s.tokenOK(req.Token) {
				send(errFrame(id, "UNAUTHORIZED", "Invalid or missing token"))
				return
			}
			authed = true
		} else if len(req.Token) != 0 && !s.tokenOK(req.Token) {
			send(errFrame(id, "UNAUTHORIZED", "Invalid token"))
			return
		}
		if !send(s.handle(&req, id)) {
			return
		}
	}
}

// handle routes one authenticated request and returns its frame (with \n).
func (s *Server) handle(req *request, id []byte) (frame []byte) {
	defer func() {
		if rec := recover(); rec != nil {
			s.logf("op panic: %v", rec)
			frame = errFrame(id, "INTERNAL", fmt.Sprint(rec))
		}
	}()
	t0 := time.Now()
	s.lastActivity.Store(nowMs())
	op := ""
	if req.Op != nil {
		op = *req.Op
	}
	p := decodeParams(req.Params)
	payload, code, err := s.dispatch(op, p, t0)
	if err != nil {
		if code == "" {
			code = "INTERNAL"
		}
		if code == "INTERNAL" {
			s.logf("op error: %s %v", op, err)
		}
		return errFrame(id, code, err.Error())
	}
	b, merr := query.MarshalJS(payload)
	if merr != nil {
		return errFrame(id, "INTERNAL", merr.Error())
	}
	// Splice {"id":<id>, ...payload}; payload objects start with '{'.
	var out bytes.Buffer
	out.Grow(len(b) + len(id) + 8)
	out.WriteString(`{"id":`)
	out.Write(id)
	if len(b) > 2 {
		out.WriteByte(',')
		out.Write(b[1:])
	} else {
		out.WriteByte('}')
	}
	out.WriteByte('\n')
	return out.Bytes()
}

func msSince(t0 time.Time) float64 {
	return math.Round(float64(time.Since(t0).Nanoseconds())/1e4) / 100
}

type reqErr struct{ code, msg string }

func (e reqErr) Error() string { return e.msg }

func invalid(format string, a ...any) error {
	return reqErr{"INVALID_REQUEST", fmt.Sprintf(format, a...)}
}

func (s *Server) dispatch(op string, p params, t0 time.Time) (any, string, error) {
	payload, err := s.route(op, p, t0)
	if err != nil {
		var re reqErr
		if errors.As(err, &re) {
			return nil, re.code, errors.New(re.msg)
		}
		return nil, "INTERNAL", err
	}
	return payload, "", nil
}

type okPayload struct {
	OK bool    `json:"ok"`
	Ms float64 `json:"ms"`
}

func (s *Server) indexingNow() bool {
	return s.bg.running() || s.bg.queued() > 0 || schema.IsRebuilding(s.rdb)
}

func (s *Server) route(op string, p params, t0 time.Time) (any, error) {
	switch op {
	case "ping", "status":
		var mem *memStats
		if op == "status" {
			mem = readMemStats()
		}
		return struct {
			OK            bool      `json:"ok"`
			Ms            float64   `json:"ms"`
			Version       int       `json:"version"`
			SchemaVersion string    `json:"schemaVersion"`
			PID           int       `json:"pid"`
			DBPath        string    `json:"dbPath"`
			Indexing      bool      `json:"indexing"`
			Remaining     int       `json:"remaining"`
			Engine        string    `json:"engine"`
			Port          int       `json:"port"`
			StartedAt     int64     `json:"startedAt"`
			Mem           *memStats `json:"mem,omitempty"`
		}{true, msSince(t0), ProtocolVersion, schema.Version, os.Getpid(), s.opts.DBPath,
			s.indexingNow(), s.bg.queued(), "go", s.state.Port, s.state.StartedAt, mem}, nil

	case "search":
		s.lastQuery.Store(nowMs())
		f, err := p.filter("demote")
		if err != nil {
			return nil, invalid("%s", err.Error())
		}
		res, err := query.Search(s.rdb, p.str("query"), query.SearchOpts{
			Filter: f, Sort: p.str("sort"), Group: p.truthy("group"), Role: p.str("role"),
			Limit: p.numOr("limit", 20), MessageLimit: p.numOr("messageLimit", 20),
			MaxChars: p.numOr("maxChars", 0), ExcludeSession: p.strList("excludeSession"),
		})
		if err != nil {
			return nil, err
		}
		res.Indexing = res.Indexing || s.indexingNow()
		res.Remaining = math.Max(res.Remaining, float64(s.bg.queued()))
		return struct {
			OK bool `json:"ok"`
			query.SearchResult
		}{true, res}, nil

	case "list":
		s.lastQuery.Store(nowMs())
		f, err := p.filter("exclude")
		if err != nil {
			return nil, invalid("%s", err.Error())
		}
		res, err := query.List(s.rdb, query.ListOpts{Filter: f, Limit: p.numOr("limit", 50), ExcludeSession: p.strList("excludeSession")})
		if err != nil {
			return nil, err
		}
		res.Indexing = res.Indexing || s.indexingNow()
		res.Remaining = math.Max(res.Remaining, float64(s.bg.queued()))
		return struct {
			okPayload
			query.ListResult
		}{okPayload{true, msSince(t0)}, res}, nil

	case "read", "context":
		s.lastQuery.Store(nowMs())
		sess := p.str("session")
		if sess == "" {
			sess = p.str("sessionId")
		}
		res, err := query.Read(s.rdb, query.ReadOpts{
			Session: sess, Around: p.numPresent("around"), Window: p.num("window"), From: p.numPresent("from"),
			Limit: p.num("limit"), Head: p.numPresent("head"), Tail: p.numPresent("tail"), Role: p.str("role"),
			MaxTurnChars: p.num("maxTurnChars"), MaxChars: p.num("maxChars"),
		})
		if err != nil {
			return nil, err
		}
		if e, ok := res.(*query.ReadError); ok {
			return nil, reqErr{e.Code, e.Error}
		}
		return res, nil

	case "inspect-session", "inspectSession":
		s.lastQuery.Store(nowMs())
		id := p.str("id")
		if id == "" {
			id = p.str("sessionId")
		}
		res, err := query.InspectSession(s.rdb, query.InspectOpts{
			ID:           id,
			Project:      p.str("project"),
			Harness:      p.str("harness"),
			Limit:        p.numPresent("limit"),
			MaxBytes:     p.numPresent("maxBytes"),
			MaxTurnBytes: p.numPresent("maxTurnBytes"),
		})
		if err != nil {
			return nil, err
		}
		if e, ok := res.(*query.InspectError); ok {
			return nil, reqErr{e.Code, e.Error}
		}
		return res, nil

	case "facets":
		s.lastQuery.Store(nowMs())
		f, err := p.filter("demote")
		if err != nil {
			return nil, invalid("%s", err.Error())
		}
		f.After, f.Before = "", ""
		res, err := query.Facets(s.rdb, query.FacetOpts{Filter: f, Query: p.str("query")})
		if err != nil {
			return nil, err
		}
		res.Indexing = res.Indexing || s.indexingNow()
		return struct {
			OK bool `json:"ok"`
			query.FacetResult
		}{true, res}, nil

	case "skill-counts", "skillCounts":
		s.lastQuery.Store(nowMs())
		res, err := query.SkillCounts(s.rdb)
		if err != nil {
			return nil, err
		}
		return struct {
			okPayload
			Counts   *query.OrderedMap[*query.SkillCount] `json:"counts"`
			Stale    float64                              `json:"stale"`
			Indexing bool                                 `json:"indexing"`
		}{okPayload{true, msSince(t0)}, res.Counts, res.Stale, s.indexingNow() || res.Stale > 0}, nil

	case "stats":
		st, err := query.IndexStats(s.rdb, s.opts.DBPath)
		if err != nil {
			return nil, err
		}
		return struct {
			okPayload
			query.Stats
		}{okPayload{true, msSince(t0)}, st}, nil

	case "sync":
		return s.opSync(p, t0)

	case "tag":
		return s.opTag(p)

	case "shutdown":
		go func() {
			time.Sleep(15 * time.Millisecond)
			s.Shutdown("rpc")
		}()
		return okPayload{true, 0}, nil
	}
	return nil, invalid("Unknown op: %s", opName(op))
}

func opName(op string) string {
	if op == "" {
		return "undefined"
	}
	return op
}

// withWriter serializes every write on the single writer connection.
func (s *Server) withWriter(fn func(db *sql.DB) error) error {
	s.wmu.Lock()
	defer s.wmu.Unlock()
	if s.closed.Load() {
		return errors.New("daemon is shutting down")
	}
	return fn(s.wdb)
}

func (s *Server) opSync(p params, t0 time.Time) (any, error) {
	type syncPayload struct {
		OK bool `json:"ok"`
		extract.SyncResult
	}
	if path := p.str("path"); path != "" {
		var res extract.SyncResult
		err := s.withWriter(func(db *sql.DB) error {
			var e error
			res, e = extract.IndexSinglePath(db, path, s.opts.Home)
			return e
		})
		if err != nil {
			return nil, err
		}
		return syncPayload{true, res}, nil
	}
	if term := p.str("terminal"); term != "" {
		var res extract.SyncResult
		err := s.withWriter(func(db *sql.DB) error {
			var e error
			res, e = extract.SyncTerminal(db, term, extract.SyncOptions{Home: s.opts.Home, TagsFile: s.opts.TagsFile, NoHC: s.opts.NoHC})
			return e
		})
		if err != nil {
			return nil, err
		}
		return syncPayload{true, res}, nil
	}
	s.bg.request(p.truthy("recentOnly"))
	return struct {
		okPayload
		Scheduled bool `json:"scheduled"`
		Indexing  bool `json:"indexing"`
	}{okPayload{true, msSince(t0)}, true, true}, nil
}

func (s *Server) opTag(p params) (any, error) {
	rec := tags.Record{
		Ts: tags.Ts{Time: time.Now()}, Agent: p.str("agent"), ID: p.str("id"),
		Terminal: p.str("terminal"), Cwd: p.str("cwd"), Tags: map[string]tags.Values{},
	}
	if rec.Cwd != "" {
		rec.Cwd = query.NormalizeCwd(rec.Cwd)
	}
	if n := p.num("createdMs"); n != nil {
		if !(*n > 0) {
			return nil, invalid("createdMs must be epoch milliseconds")
		}
		rec.CreatedMs = int64(*n)
	}
	tf, err := p.tagFilters()
	if err != nil {
		return nil, invalid("%s", err.Error())
	}
	for _, t := range tf {
		if !containsStr(rec.Tags[t.K], t.V) {
			rec.Tags[t.K] = append(rec.Tags[t.K], t.V)
		}
	}
	if err := rec.Validate(); err != nil {
		return nil, invalid("%s", err.Error())
	}
	path := s.opts.TagsFile
	if path == "" {
		path = tags.DefaultPath()
	}
	if err := tags.Append(path, rec); err != nil {
		return nil, err
	}
	var key string
	applied := false
	if rec.SessionKeyed() {
		err := s.withWriter(func(db *sql.DB) error {
			var e error
			if key, e = tags.ResolveSessionKey(db, rec.Agent, rec.ID); e != nil {
				return e
			}
			applied, e = tags.Upsert(db, key, rec.Pairs())
			return e
		})
		if err != nil {
			return nil, err
		}
	}
	var sk *string
	if key != "" {
		sk = &key
	}
	return struct {
		OK         bool        `json:"ok"`
		Record     tags.Record `json:"record"`
		TagsFile   string      `json:"tagsFile"`
		Applied    bool        `json:"applied"`
		SessionKey *string     `json:"sessionKey"`
	}{true, rec, path, applied, sk}, nil
}

func containsStr(xs []string, s string) bool {
	for _, x := range xs {
		if x == s {
			return true
		}
	}
	return false
}

// FileLogger returns a Logf writing timestamped lines to daemon.log.
func FileLogger(stateDir string) (func(string, ...any), io.Closer) {
	lp := logPath(stateDir)
	if st, err := os.Stat(lp); err == nil && st.Size() > MaxLogBytes {
		_ = os.Truncate(lp, 0)
	}
	f, err := os.OpenFile(lp, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return func(string, ...any) {}, io.NopCloser(nil)
	}
	l := log.New(f, "", 0)
	pid := strconv.Itoa(os.Getpid())
	var mu sync.Mutex
	return func(format string, a ...any) {
		mu.Lock()
		defer mu.Unlock()
		l.Printf("%s [pid:%s go] %s", time.Now().UTC().Format("2006-01-02T15:04:05.000Z"), pid, fmt.Sprintf(format, a...))
	}, f
}

// memStats is diagnostic only (status op): Go heap vs what SQLite holds.
type memStats struct {
	HeapInuse    uint64 `json:"heapInuse"`
	HeapIdle     uint64 `json:"heapIdle"`
	HeapReleased uint64 `json:"heapReleased"`
	Sys          uint64 `json:"sys"`
	SQLite       int64  `json:"sqlite"`
	NumGC        uint32 `json:"numGC"`
}

func readMemStats() *memStats {
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return &memStats{m.HeapInuse, m.HeapIdle, m.HeapReleased, m.Sys, sqliteMemUsed(), m.NumGC}
}
