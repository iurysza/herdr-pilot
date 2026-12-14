package daemon

import (
	"database/sql"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/fsnotify/fsnotify"

	"github.com/iurysza/herdr-pilot/internal/extract"
	"github.com/iurysza/herdr-pilot/internal/schema"
	"github.com/iurysza/herdr-pilot/internal/tags"
)

const (
	chunkSize        = extract.DefaultChunkSize // 25 sessions per transaction
	chunkYield       = 15 * time.Millisecond
	queryPause       = 120 * time.Millisecond
	defaultPoll      = 20 * time.Second
	defaultDebounce  = 1500 * time.Millisecond
	defaultStartup   = 200 * time.Millisecond
	defaultQuietTime = 2 * time.Second
	// recentSubdirs is how many most-recently-touched project dirs per JSONL
	// root get a kqueue watch (kqueue opens one fd per directory entry).
	recentSubdirs = 6
)

// trigger kinds, merged while a cycle runs.
const (
	trigRecent = 1 << iota
	trigFull
	trigTags
)

// background owns every write the daemon does on its own: discovery, chunked
// backfill, tag-ledger ingest. Queries never wait on it (they use the reader
// pool); it takes the writer lock one 25-session chunk at a time.
type background struct {
	s       *Server
	trig    chan struct{}
	pending atomic.Int32
	busy    atomic.Bool
	remain  atomic.Int32
	quit    chan struct{}
	wg      sync.WaitGroup
	watcher *fsnotify.Watcher

	watchMu sync.Mutex
	watched map[string]bool

	cycles atomic.Int64 // completed cycles (tests)
}

func newBackground(s *Server) *background {
	return &background{s: s, trig: make(chan struct{}, 1), quit: make(chan struct{}), watched: map[string]bool{}}
}

func (b *background) running() bool { return b.busy.Load() }
func (b *background) queued() int   { return int(b.remain.Load()) }

// Cycles reports completed background cycles (tests and diagnostics).
func (s *Server) Cycles() int64 { return s.bg.cycles.Load() }

// Indexing reports whether background work is running or queued.
func (s *Server) Indexing() bool { return s.bg.running() || s.bg.pending.Load() != 0 }

func (b *background) kick(kind int32) {
	for {
		old := b.pending.Load()
		if b.pending.CompareAndSwap(old, old|kind) {
			break
		}
	}
	select {
	case b.trig <- struct{}{}:
	default:
	}
}

// request schedules a recent (true) or full (false) discovery cycle.
func (b *background) request(recentOnly bool) {
	if recentOnly {
		b.kick(trigRecent)
	} else {
		b.kick(trigFull)
	}
}

func (b *background) opt(d, def time.Duration) time.Duration {
	if d > 0 {
		return d
	}
	return def
}

func (b *background) start() {
	o := b.s.opts
	b.wg.Add(1)
	go b.loop()

	startup := b.opt(o.StartupDelay, defaultStartup)
	b.wg.Add(1)
	go func() {
		defer b.wg.Done()
		select {
		case <-b.quit:
			return
		case <-time.After(startup):
		}
		if schema.IsRebuilding(b.s.rdb) {
			b.kick(trigFull | trigTags)
		} else {
			b.kick(trigRecent | trigTags)
		}
	}()

	poll := b.opt(o.PollInterval, defaultPoll)
	b.wg.Add(1)
	go func() {
		defer b.wg.Done()
		t := time.NewTicker(poll)
		defer t.Stop()
		for {
			select {
			case <-b.quit:
				return
			case <-t.C:
				if !b.busy.Load() {
					b.kick(trigRecent)
				}
			}
		}
	}()

	if !o.NoWatch {
		b.setupWatcher()
	}
}

func (b *background) stop() {
	close(b.quit)
	b.watchMu.Lock()
	if b.watcher != nil {
		b.watcher.Close()
	}
	b.watchMu.Unlock()
	b.wg.Wait()
}

func (b *background) sleep(d time.Duration) bool {
	select {
	case <-b.quit:
		return false
	case <-time.After(d):
		return true
	}
}

func (b *background) loop() {
	defer b.wg.Done()
	quiet := b.opt(b.s.opts.QueryQuietTime, defaultQuietTime)
	for {
		select {
		case <-b.quit:
			return
		case <-b.trig:
		}
		// Discovery waits until typing pauses (Node: skip if a query ran in
		// the last 2 s) unless the index is still rebuilding.
		for since := time.Duration(nowMs()-b.s.lastQuery.Load()) * time.Millisecond; since < quiet && b.pending.Load()&trigFull == 0 && !schema.IsRebuilding(b.s.rdb); since = time.Duration(nowMs()-b.s.lastQuery.Load()) * time.Millisecond {
			if !b.sleep(quiet - since) {
				return
			}
		}
		kind := b.pending.Swap(0)
		if kind == 0 {
			continue
		}
		b.busy.Store(true)
		b.cycle(kind)
		b.busy.Store(false)
		b.cycles.Add(1)
		if b.pending.Load() != 0 {
			select {
			case b.trig <- struct{}{}:
			default:
			}
		}
	}
}

func (b *background) setMeta(db *sql.DB, kv ...string) {
	for i := 0; i+1 < len(kv); i += 2 {
		_, _ = db.Exec(`INSERT OR REPLACE INTO index_meta (k, v) VALUES (?, ?)`, kv[i], kv[i+1])
	}
}

// cycle runs one discovery + chunked backfill (+ tag ingest).
func (b *background) cycle(kind int32) {
	s := b.s
	t0 := time.Now()
	indexed := 0
	full := kind&trigFull != 0
	if full {
		ingestMemoryMode()
		defer steadyMemoryMode()
	}
	if kind&(trigFull|trigRecent) != 0 {
		cands := extract.DiscoverCandidates(extract.DiscoverOptions{Agent: "all", Home: s.opts.Home, RecentOnly: !full})
		dirty, skipped, err := extract.FindDirty(s.rdb, cands, "all")
		if err != nil {
			s.logf("discovery error: %v", err)
			return
		}
		b.remain.Store(int32(len(dirty)))
		if full && len(dirty) > 0 {
			_ = s.withWriter(func(db *sql.DB) error {
				b.setMeta(db, "rebuild_done", strconv.Itoa(skipped), "rebuild_total", strconv.Itoa(len(cands)))
				return nil
			})
		}
		for len(dirty) > 0 {
			select {
			case <-b.quit:
				return
			default:
			}
			// Let a live keystroke query finish first.
			if since := time.Duration(nowMs()-s.lastQuery.Load()) * time.Millisecond; since < queryPause {
				if !b.sleep(queryPause - since) {
					return
				}
			}
			n := chunkSize
			if n > len(dirty) {
				n = len(dirty)
			}
			batch := dirty[:n]
			dirty = dirty[n:]
			err := s.withWriter(func(db *sql.DB) error {
				got, err := extract.SyncCandidates(db, batch, extract.SyncOptions{Home: s.opts.Home, ChunkSize: chunkSize, Workers: 2})
				indexed += got
				if full {
					b.setMeta(db, "rebuild_done", strconv.Itoa(skipped+indexed))
				}
				return err
			})
			if err != nil {
				s.logf("chunk sync error: %v", err)
			}
			b.remain.Store(int32(len(dirty)))
			if len(dirty) > 0 && !b.sleep(chunkYield) {
				return
			}
		}
		b.remain.Store(0)
		if full {
			_ = s.withWriter(func(db *sql.DB) error {
				b.setMeta(db, "rebuilding", "0", "rebuild_done", strconv.Itoa(len(cands)),
					"rebuild_total", strconv.Itoa(len(cands)), "last_full_sync_at", strconv.FormatInt(nowMs(), 10))
				_, _ = db.Exec(`PRAGMA optimize;`)
				return nil
			})
		}
	}
	if kind&trigTags != 0 || indexed > 0 || full {
		_ = s.withWriter(func(db *sql.DB) error {
			_, err := tags.Harvest(db, tags.HarvestOptions{TagsFile: s.opts.TagsFile, NoHC: s.opts.NoHC || !full})
			return err
		})
	}
	if indexed > 0 || full {
		b.releaseMemory()
		b.refreshWatches()
	}
	if indexed > 0 {
		s.logf("sync cycle: indexed=%d full=%v ms=%d", indexed, full, time.Since(t0).Milliseconds())
	}
}

// releaseMemory caps the daemon's footprint after a backfill (audit D#4):
// drop SQLite page caches and hand freed Go heap back to the OS. GOMEMLIMIT
// is left alone so parallel ingest never GC-thrashes.
func (b *background) releaseMemory() {
	s := b.s
	sqliteReleaseMemory(1 << 30)
	_ = s.withWriter(func(db *sql.DB) error {
		_, _ = db.Exec(`PRAGMA shrink_memory;`)
		return nil
	})
	_, _ = s.rdb.Exec(`PRAGMA shrink_memory;`)
	runtime.GC()
	debug.FreeOSMemory()
}

// ---- fsnotify ----
//
// macOS fsnotify is kqueue: one fd per watched directory AND per file inside
// it. So we watch harness roots plus only the few most recently touched
// project subdirectories (where live transcripts are appended), and refresh
// that set after each cycle. The 20 s poll is the safety net for the rest.

type root struct {
	dir     string
	subdirs bool                   // also watch the most-recent project subdirs
	match   func(name string) bool // nil = any change under dir counts
	kind    int32
}

func (b *background) roots() []root {
	h := b.s.opts.Home
	prefix := func(p string) func(string) bool {
		return func(n string) bool { return strings.HasPrefix(filepath.Base(n), p) }
	}
	tf := b.s.opts.TagsFile
	if tf == "" {
		tf = tags.DefaultPath()
	}
	tagBase := filepath.Base(tf)
	return []root{
		{dir: filepath.Join(h, ".pi", "agent", "sessions"), subdirs: true, kind: trigRecent},
		{dir: filepath.Join(h, ".claude", "projects"), subdirs: true, kind: trigRecent},
		{dir: filepath.Join(h, ".cursor", "projects"), subdirs: true, kind: trigRecent},
		{dir: filepath.Join(h, ".codex"), match: prefix("state_5.sqlite"), kind: trigRecent},
		{dir: filepath.Join(h, ".gemini", "antigravity-cli"), match: prefix("conversation_summaries.db"), kind: trigRecent},
		{dir: filepath.Join(h, ".local", "share", "opencode"), match: prefix("opencode.db"), kind: trigRecent},
		{dir: filepath.Dir(tf), match: func(n string) bool { return filepath.Base(n) == tagBase }, kind: trigTags},
	}
}

// recentDirs returns up to n subdirectories of dir, newest mtime first.
func recentDirs(dir string, n int) []string {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	type d struct {
		path string
		mt   int64
	}
	var ds []d
	for _, e := range ents {
		if !e.IsDir() {
			continue
		}
		p := filepath.Join(dir, e.Name())
		if st, err := os.Stat(p); err == nil {
			ds = append(ds, d{p, st.ModTime().UnixNano()})
		}
	}
	sort.Slice(ds, func(i, j int) bool { return ds[i].mt > ds[j].mt })
	if len(ds) > n {
		ds = ds[:n]
	}
	out := make([]string, len(ds))
	for i, x := range ds {
		out[i] = x.path
	}
	return out
}

// classify maps an event path to a trigger kind (0 = ignore).
func (b *background) classify(name string) int32 {
	for _, r := range b.roots() {
		if r.subdirs {
			if strings.HasPrefix(name, r.dir+string(filepath.Separator)) {
				return r.kind
			}
			continue
		}
		if filepath.Dir(name) == r.dir && (r.match == nil || r.match(name)) {
			return r.kind
		}
	}
	return 0
}

func (b *background) setupWatcher() {
	w, err := fsnotify.NewWatcher()
	if err != nil {
		b.s.logf("watch disabled: %v", err)
		return
	}
	b.watchMu.Lock()
	b.watcher = w
	b.watchMu.Unlock()
	b.refreshWatches()

	debounce := b.opt(b.s.opts.Debounce, defaultDebounce)
	b.wg.Add(1)
	go func() {
		defer b.wg.Done()
		var timer *time.Timer
		var timerC <-chan time.Time
		var kinds int32
		for {
			select {
			case <-b.quit:
				if timer != nil {
					timer.Stop()
				}
				return
			case ev, ok := <-w.Events:
				if !ok {
					return
				}
				k := b.classify(ev.Name)
				if k == 0 {
					continue
				}
				if ev.Has(fsnotify.Create) {
					if st, err := os.Stat(ev.Name); err == nil && st.IsDir() {
						b.refreshWatches() // new project dir: start watching it
					}
				}
				kinds |= k
				if timer == nil {
					timer = time.NewTimer(debounce)
				} else {
					if !timer.Stop() {
						select {
						case <-timer.C:
						default:
						}
					}
					timer.Reset(debounce)
				}
				timerC = timer.C
			case <-timerC:
				timerC = nil
				if kinds != 0 {
					b.kick(kinds)
					kinds = 0
				}
			case err, ok := <-w.Errors:
				if !ok {
					return
				}
				b.s.logf("watch error: %v", err)
			}
		}
	}()
}

// refreshWatches reconciles the watch set with the current roots + recent
// subdirs. Safe to call any time; best effort.
func (b *background) refreshWatches() {
	b.watchMu.Lock()
	defer b.watchMu.Unlock()
	if b.watcher == nil {
		return
	}
	want := map[string]bool{}
	for _, r := range b.roots() {
		if st, err := os.Stat(r.dir); err != nil || !st.IsDir() {
			continue
		}
		want[r.dir] = true
		if r.subdirs {
			for _, d := range recentDirs(r.dir, recentSubdirs) {
				want[d] = true
			}
		}
	}
	for p := range b.watched {
		if !want[p] {
			_ = b.watcher.Remove(p)
			delete(b.watched, p)
		}
	}
	for p := range want {
		if b.watched[p] {
			continue
		}
		if err := b.watcher.Add(p); err == nil {
			b.watched[p] = true
		}
	}
}

// WatchedDirs returns the current watch set (tests/diagnostics).
func (s *Server) WatchedDirs() []string {
	b := s.bg
	b.watchMu.Lock()
	defer b.watchMu.Unlock()
	out := make([]string, 0, len(b.watched))
	for p := range b.watched {
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

// Memory modes (audit D#4). A full backfill runs at the default GC target so
// parallel ingest never GC-thrashes. Between backfills the daemon only serves
// queries and small incremental syncs, so a lower GC target keeps the heap
// small. No GOMEMLIMIT: measured on the real corpus, a 12 MB soft limit sat
// under the runtime's own overhead and forced ~180 GCs/s at idle.
const steadyGCPercent = 50

func ingestMemoryMode() { debug.SetGCPercent(100) }

func steadyMemoryMode() {
	if os.Getenv("GOGC") != "" {
		return // operator override wins
	}
	debug.SetGCPercent(steadyGCPercent)
}
