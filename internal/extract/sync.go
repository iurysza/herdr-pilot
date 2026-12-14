package extract

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/iurysza/herdr-pilot/internal/jsutil"
	"github.com/iurysza/herdr-pilot/internal/schema"
	"github.com/iurysza/herdr-pilot/internal/tags"
)

// DefaultChunkSize is the number of sessions committed per SQLite transaction
// during pipelined sync.
const DefaultChunkSize = 25

// DiscoverOptions controls DiscoverCandidates.
type DiscoverOptions struct {
	Agent      string // "all" (default) | pi | claude | codex | cursor | agy | opencode
	Home       string // defaults to os.UserHomeDir()
	RecentOnly bool
}

// DiscoverCandidates runs per-harness discovery in parallel and returns all
// discovered candidates sorted by UpdatedAt descending.
func DiscoverCandidates(opts DiscoverOptions) []Candidate {
	home := opts.Home
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	agent := opts.Agent
	if agent == "" {
		agent = "all"
	}
	want := func(id string) bool {
		return agent == "all" || agent == "shell" || agent == id
	}

	type harnessFn struct {
		id string
		fn func() []Candidate
	}
	var jobs []harnessFn
	if want("agy") {
		jobs = append(jobs, harnessFn{"agy", func() []Candidate { return DiscoverAgy(home) }})
	}
	if want("claude") {
		jobs = append(jobs, harnessFn{"claude", func() []Candidate { return DiscoverClaude(home) }})
	}
	if want("codex") {
		jobs = append(jobs, harnessFn{"codex", func() []Candidate { return DiscoverCodex(home) }})
	}
	if want("opencode") {
		jobs = append(jobs, harnessFn{"opencode", func() []Candidate { return DiscoverOpencode(home) }})
	}
	if want("cursor") {
		jobs = append(jobs, harnessFn{"cursor", func() []Candidate { return DiscoverCursor(home) }})
	}
	if want("pi") {
		limit := 0
		if opts.RecentOnly {
			limit = 16
		}
		jobs = append(jobs, harnessFn{"pi", func() []Candidate { return DiscoverPi(home, limit) }})
	}

	parts := make([][]Candidate, len(jobs))
	var wg sync.WaitGroup
	for i, j := range jobs {
		i, fn := i, j.fn
		wg.Add(1)
		go func() {
			defer wg.Done()
			parts[i] = fn()
		}()
	}
	wg.Wait()

	total := 0
	for _, p := range parts {
		total += len(p)
	}
	out := make([]Candidate, 0, total)
	for _, p := range parts {
		out = append(out, p...)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].UpdatedAt != out[j].UpdatedAt {
			return out[i].UpdatedAt > out[j].UpdatedAt
		}
		return out[i].Key < out[j].Key
	})
	return out
}

// FindDirty filters candidates against existing (file_mtime, file_size) in db.
func FindDirty(db *sql.DB, candidates []Candidate, agent string) (dirty []Candidate, skipped int, err error) {
	wantAll := agent == "" || agent == "all" || agent == "shell"
	type sig struct{ mtime, size int64 }
	existing := make(map[string]sig, len(candidates))

	// Look up only the candidates' keys (PK lookups in IN batches) instead of
	// scanning every indexed session: the 20 s recent-only poll has a few
	// hundred candidates against thousands of rows, and the full scan was most
	// of its allocations.
	const batch = 500
	for lo := 0; lo < len(candidates); lo += batch {
		hi := min(lo+batch, len(candidates))
		args := make([]any, 0, hi-lo+1)
		for _, c := range candidates[lo:hi] {
			args = append(args, c.Key)
		}
		q := `SELECT key, file_mtime, file_size FROM sessions WHERE key IN (` +
			strings.TrimSuffix(strings.Repeat("?,", hi-lo), ",") + `)`
		if !wantAll {
			q += ` AND agent = ?`
			args = append(args, agent)
		}
		rows, qerr := db.Query(q, args...)
		if qerr != nil {
			return nil, 0, qerr
		}
		for rows.Next() {
			var k string
			var m, s int64
			if err := rows.Scan(&k, &m, &s); err != nil {
				rows.Close()
				return nil, 0, err
			}
			existing[k] = sig{m, s}
		}
		rows.Close()
	}

	dirty = make([]Candidate, 0, len(candidates))
	for _, c := range candidates {
		if prev, ok := existing[c.Key]; ok && prev.mtime == c.Mtime && prev.size == c.Size {
			skipped++
			continue
		}
		dirty = append(dirty, c)
	}
	return dirty, skipped, nil
}

// ParseCandidate dispatches a Candidate to its harness parser.
func ParseCandidate(c Candidate, ocDb *sql.DB) (*Record, error) {
	switch c.Agent {
	case "pi":
		return ParsePi(c)
	case "claude":
		return ParseClaude(c)
	case "cursor":
		return ParseCursor(c)
	case "agy":
		return ParseAgy(c)
	case "codex":
		return ParseCodex(c)
	case "opencode":
		return ParseOpencode(c, ocDb)
	default:
		return nil, nil
	}
}

type upsertStmts struct {
	delMessages   *sql.Stmt
	upsertSession *sql.Stmt
	insMessage    *sql.Stmt
	delSkills     *sql.Stmt
	insSkill      *sql.Stmt
}

func prepareUpsertStmts(tx *sql.Tx) (*upsertStmts, error) {
	var s upsertStmts
	var err error
	if s.delMessages, err = tx.Prepare(`DELETE FROM messages WHERE session_key = ?`); err != nil {
		return nil, err
	}
	if s.upsertSession, err = tx.Prepare(`
		INSERT INTO sessions (
			key, agent, id, path, cwd, project, branch, model, title, preview, meta,
			parent_key, is_subagent, message_count, user_message_count, assistant_message_count,
			created_at, updated_at, file_mtime, file_size
		)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET
			path = excluded.path,
			cwd = excluded.cwd,
			project = excluded.project,
			branch = excluded.branch,
			model = excluded.model,
			title = excluded.title,
			preview = excluded.preview,
			meta = excluded.meta,
			parent_key = excluded.parent_key,
			is_subagent = excluded.is_subagent,
			message_count = excluded.message_count,
			user_message_count = excluded.user_message_count,
			assistant_message_count = excluded.assistant_message_count,
			created_at = excluded.created_at,
			updated_at = excluded.updated_at,
			file_mtime = excluded.file_mtime,
			file_size = excluded.file_size
	`); err != nil {
		s.close()
		return nil, err
	}
	if s.insMessage, err = tx.Prepare(`
		INSERT INTO messages (session_key, msg_idx, role, ts, text)
		VALUES (?, ?, ?, ?, ?)
	`); err != nil {
		s.close()
		return nil, err
	}
	if s.delSkills, err = tx.Prepare(`DELETE FROM skill_uses WHERE session_key = ?`); err != nil {
		s.close()
		return nil, err
	}
	if s.insSkill, err = tx.Prepare(`
		INSERT OR IGNORE INTO skill_uses (session_key, agent, skill_name, user_invoked, agent_invoked, used_at)
		VALUES (?, ?, ?, ?, ?, ?)
	`); err != nil {
		s.close()
		return nil, err
	}
	return &s, nil
}

func (s *upsertStmts) close() {
	if s.delMessages != nil {
		s.delMessages.Close()
	}
	if s.upsertSession != nil {
		s.upsertSession.Close()
	}
	if s.insMessage != nil {
		s.insMessage.Close()
	}
	if s.delSkills != nil {
		s.delSkills.Close()
	}
	if s.insSkill != nil {
		s.insSkill.Close()
	}
}

func writeRecord(s *upsertStmts, rec *Record) error {
	if _, err := s.delMessages.Exec(rec.Key); err != nil {
		return err
	}
	isSub := 0
	if rec.IsSubagent != 0 {
		isSub = 1
	}
	if _, err := s.upsertSession.Exec(
		rec.Key, rec.Agent, rec.ID, rec.Path, rec.Cwd, rec.Project, rec.Branch, rec.Model,
		rec.Title, rec.Preview, rec.Meta, rec.ParentKey, isSub,
		rec.MessageCount, rec.UserMessageCount, rec.AssistantMessageCount,
		rec.CreatedAt, rec.UpdatedAt, rec.Mtime, rec.Size,
	); err != nil {
		return err
	}
	for i, m := range rec.Messages {
		ts := m.Ts
		if ts == 0 {
			ts = rec.UpdatedAt
		}
		if _, err := s.insMessage.Exec(rec.Key, i, m.Role, ts, m.Text); err != nil {
			return err
		}
	}
	if _, err := s.delSkills.Exec(rec.Key); err != nil {
		return err
	}
	for _, sk := range rec.Skills {
		if sk.Name == "" {
			continue
		}
		if _, err := s.insSkill.Exec(rec.Key, rec.Agent, sk.Name, sk.User, sk.Agent, rec.UpdatedAt); err != nil {
			return err
		}
	}
	return nil
}

func commitChunk(db *sql.DB, batch []*Record) error {
	if len(batch) == 0 {
		return nil
	}
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback() //nolint:errcheck
	stmts, err := prepareUpsertStmts(tx)
	if err != nil {
		return err
	}
	defer stmts.close()
	for _, rec := range batch {
		if err := writeRecord(stmts, rec); err != nil {
			return err
		}
	}
	return tx.Commit()
}

var (
	cursorPathSlugRe = regexp.MustCompile(`/\.cursor/projects/([^/]+)/`)
	agyPathIDRe      = regexp.MustCompile(`/\.gemini/antigravity-cli/brain/([^/]+)/`)
)

// CandidateFromPath builds a Candidate for a single transcript file path.
// Mirrors candidateFromPath in mod/pilot/session-index.mjs.
func CandidateFromPath(filePath, home string) (Candidate, bool) {
	if filePath == "" {
		return Candidate{}, false
	}
	st, err := os.Stat(filePath)
	if err != nil || st.IsDir() {
		return Candidate{}, false
	}
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	mtime := st.ModTime().UnixMilli()
	size := st.Size()
	norm := filepath.ToSlash(filePath)

	if strings.Contains(norm, "/.claude/projects/") {
		id := strings.TrimSuffix(filepath.Base(filePath), ".jsonl")
		return Candidate{Key: "claude:" + id, Agent: "claude", ID: id, File: filePath, Mtime: mtime, Size: size, UpdatedAt: mtime}, true
	}
	if strings.Contains(norm, "/.cursor/projects/") {
		slug := ""
		if m := cursorPathSlugRe.FindStringSubmatch(norm); m != nil {
			slug = m[1]
		}
		id := strings.TrimPrefix(strings.TrimSuffix(filepath.Base(filePath), ".jsonl"), "agent-")
		return Candidate{Key: "cursor:" + id, Agent: "cursor", ID: id, File: filePath, ProjectSlug: slug, Mtime: mtime, Size: size, UpdatedAt: mtime}, true
	}
	if strings.Contains(norm, "/.gemini/antigravity-cli/brain/") {
		id := filepath.Base(filepath.Dir(filePath))
		if m := agyPathIDRe.FindStringSubmatch(norm); m != nil {
			id = m[1]
		}
		return Candidate{Key: "agy:" + id, Agent: "agy", ID: id, File: filePath, AgyRow: &AgyRow{ConversationID: id}, Mtime: mtime, Size: size, UpdatedAt: mtime}, true
	}
	if strings.Contains(norm, "/.codex/") {
		id := strings.TrimSuffix(filepath.Base(filePath), ".jsonl")
		return Candidate{Key: "codex:" + id, Agent: "codex", ID: id, File: filePath, CodexRow: &CodexRow{ID: id}, Mtime: mtime, Size: size, UpdatedAt: mtime}, true
	}

	// Default to Pi (supports top-level and nested run-*/session.jsonl).
	parentKey := ""
	isSubagent := 0
	piBase := filepath.ToSlash(filepath.Join(home, ".pi", "agent", "sessions"))
	if strings.HasPrefix(norm, piBase+"/") {
		rel := strings.Split(norm[len(piBase)+1:], "/")
		if len(rel) >= 3 {
			isSubagent = 1
			parentKey = "pi:" + filepath.Join(home, ".pi", "agent", "sessions", rel[0], rel[1]+".jsonl")
		}
	}
	return Candidate{
		Key:        "pi:" + filePath,
		Agent:      "pi",
		File:       filePath,
		ParentKey:  parentKey,
		IsSubagent: isSubagent,
		Mtime:      mtime,
		Size:       size,
		UpdatedAt:  mtime,
	}, true
}

// SyncOptions controls Sync.
type SyncOptions struct {
	Agent      string // "all" (default) | pi | claude | codex | cursor | agy | opencode
	Home       string // defaults to os.UserHomeDir()
	RecentOnly bool
	BudgetMs   int64 // 0 = unlimited
	MaxToIndex int   // 0 = unlimited
	Path       string
	Terminal   string
	Workers    int // 0 = min(GOMAXPROCS, 6)
	ChunkSize  int // 0 = DefaultChunkSize (25)

	TagsFile string
	HC       tags.HCClient
	NoHC     bool
	SkipTags bool
}

// SyncResult is the JSON payload returned by Sync / pilot-sessions sync.
type SyncResult struct {
	Indexed     int     `json:"indexed"`
	Skipped     int     `json:"skipped,omitempty"`
	Remaining   int     `json:"remaining"`
	Key         string  `json:"key,omitempty"`
	Terminal    string  `json:"terminal,omitempty"`
	SessionKey  string  `json:"sessionKey,omitempty"`
	TagsApplied int     `json:"tagsApplied,omitempty"`
	MS          float64 `json:"ms"`
}

func elapsedMs(t0 time.Time) float64 {
	return jsutil.ToFixed(float64(time.Since(t0).Nanoseconds())/1e6, 2)
}

func setMeta(db *sql.DB, k, v string) {
	_, _ = db.Exec(`INSERT OR REPLACE INTO index_meta (k, v) VALUES (?, ?)`, k, v)
}

// IndexSinglePath parses and upserts one transcript file immediately.
func IndexSinglePath(db *sql.DB, filePath, home string) (SyncResult, error) {
	t0 := time.Now()
	cand, ok := CandidateFromPath(filePath, home)
	if !ok {
		return SyncResult{Indexed: 0, Remaining: 0, MS: elapsedMs(t0)}, nil
	}
	rec, err := ParseCandidate(cand, nil)
	if err != nil {
		return SyncResult{Indexed: 0, Remaining: 0, MS: elapsedMs(t0)}, err
	}
	if rec == nil {
		return SyncResult{Indexed: 0, Remaining: 0, MS: elapsedMs(t0)}, nil
	}
	if err := commitChunk(db, []*Record{rec}); err != nil {
		return SyncResult{Indexed: 0, Remaining: 0, MS: elapsedMs(t0)}, err
	}
	return SyncResult{Indexed: 1, Key: cand.Key, Remaining: 0, MS: elapsedMs(t0)}, nil
}

// Sync runs incremental/full parallel discovery + worker-pool extraction +
// pipelined chunked DB writes + tag ledger & live hc harvest.
// When opts.Terminal != "", runs a fast targeted single-terminal sync (<50ms).
// When opts.Path != "", indexes that single transcript file.
func Sync(db *sql.DB, opts SyncOptions) (SyncResult, error) {
	home := opts.Home
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	if opts.Terminal != "" {
		return SyncTerminal(db, opts.Terminal, opts)
	}
	if opts.Path != "" {
		res, err := IndexSinglePath(db, opts.Path, home)
		if err != nil || opts.SkipTags {
			return res, err
		}
		if hres, herr := tags.Harvest(db, tags.HarvestOptions{
			TagsFile: opts.TagsFile,
			HC:       opts.HC,
			NoHC:     true, // single-path nudge avoids shelling out to hc ls
		}); herr == nil {
			res.TagsApplied = hres.TagsApplied
		}
		return res, nil
	}

	t0 := time.Now()
	agent := opts.Agent
	if agent == "" {
		agent = "all"
	}
	candidates := DiscoverCandidates(DiscoverOptions{
		Agent:      agent,
		Home:       home,
		RecentOnly: opts.RecentOnly,
	})
	dirty, skipped, err := FindDirty(db, candidates, agent)
	if err != nil {
		return SyncResult{}, err
	}

	fullAll := (agent == "all" || agent == "shell") && !opts.RecentOnly
	if len(dirty) == 0 {
		if fullAll && schema.IsRebuilding(db) {
			setMeta(db, "rebuilding", "0")
			setMeta(db, "last_full_sync_at", strconv.FormatInt(time.Now().UnixMilli(), 10))
			_, _ = db.Exec(`PRAGMA optimize;`)
			_, _ = db.Exec(`PRAGMA shrink_memory;`)
		}
		res := SyncResult{Indexed: 0, Skipped: skipped, Remaining: 0, MS: elapsedMs(t0)}
		if !opts.SkipTags {
			if hres, herr := tags.Harvest(db, tags.HarvestOptions{
				TagsFile: opts.TagsFile,
				HC:       opts.HC,
				NoHC:     opts.NoHC,
			}); herr == nil {
				res.TagsApplied = hres.TagsApplied
			}
		}
		res.MS = elapsedMs(t0)
		return res, nil
	}

	indexed, err := SyncCandidates(db, dirty, opts)
	if err != nil {
		return SyncResult{}, err
	}

	remaining := len(dirty) - indexed
	if remaining < 0 {
		remaining = 0
	}
	if fullAll {
		setMeta(db, "rebuild_done", strconv.Itoa(skipped+indexed))
		setMeta(db, "rebuild_total", strconv.Itoa(len(candidates)))
		if remaining == 0 {
			setMeta(db, "rebuilding", "0")
			setMeta(db, "last_full_sync_at", strconv.FormatInt(time.Now().UnixMilli(), 10))
			_, _ = db.Exec(`PRAGMA optimize;`)
			_, _ = db.Exec(`PRAGMA shrink_memory;`)
		}
	} else if remaining == 0 && indexed >= DefaultChunkSize {
		_, _ = db.Exec(`PRAGMA shrink_memory;`)
	}

	res := SyncResult{
		Indexed:   indexed,
		Skipped:   skipped,
		Remaining: remaining,
	}
	if !opts.SkipTags {
		if hres, herr := tags.Harvest(db, tags.HarvestOptions{
			TagsFile: opts.TagsFile,
			HC:       opts.HC,
			NoHC:     opts.NoHC,
		}); herr == nil {
			res.TagsApplied = hres.TagsApplied
		}
	}
	res.MS = elapsedMs(t0)
	return res, nil
}

// SyncCandidates parses dirty candidates with a bounded worker pool and writes
// records in pipelined single-writer chunked transactions (default 25/txn).
func SyncCandidates(db *sql.DB, dirty []Candidate, opts SyncOptions) (int, error) {
	if len(dirty) == 0 {
		return 0, nil
	}
	home := opts.Home
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	chunkSize := opts.ChunkSize
	if chunkSize <= 0 {
		chunkSize = DefaultChunkSize
	}
	limit := len(dirty)
	if opts.MaxToIndex > 0 && opts.MaxToIndex < limit {
		limit = opts.MaxToIndex
	}
	toProcess := dirty[:limit]

	var ocDb *sql.DB
	for _, c := range toProcess {
		if c.Agent == "opencode" {
			ocDb, _ = OpenExternalSQLite(filepath.Join(home, ".local", "share", "opencode", "opencode.db"))
			break
		}
	}
	if ocDb != nil {
		defer ocDb.Close()
	}

	workers := opts.Workers
	if workers <= 0 {
		workers = runtime.GOMAXPROCS(0)
		if workers > 6 {
			workers = 6
		}
		if workers < 1 {
			workers = 1
		}
	}
	if len(toProcess) < workers {
		workers = len(toProcess)
	}
	// If a tight budget is set, sequential execution avoids overshooting by worker count.
	if opts.BudgetMs > 0 {
		workers = 1
	}

	parseStart := time.Now()
	budget := time.Duration(opts.BudgetMs) * time.Millisecond

	if workers == 1 {
		indexed := 0
		chunk := make([]*Record, 0, chunkSize)
		for _, c := range toProcess {
			if indexed > 0 && opts.BudgetMs > 0 && time.Since(parseStart) >= budget {
				break
			}
			rec, err := ParseCandidate(c, ocDb)
			if err != nil || rec == nil {
				continue
			}
			chunk = append(chunk, rec)
			indexed++
			if len(chunk) >= chunkSize {
				if err := commitChunk(db, chunk); err != nil {
					return indexed - len(chunk), err
				}
				clear(chunk)
				chunk = chunk[:0]
			}
		}
		if len(chunk) > 0 {
			if err := commitChunk(db, chunk); err != nil {
				return indexed - len(chunk), err
			}
			clear(chunk)
		}
		return indexed, nil
	}

	jobs := make(chan Candidate, workers)
	results := make(chan *Record, workers)

	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for c := range jobs {
				rec, err := ParseCandidate(c, ocDb)
				if err != nil || rec == nil {
					continue
				}
				results <- rec
			}
		}()
	}

	// Feeder goroutine pushes candidates and closes results once workers finish.
	go func() {
		for _, c := range toProcess {
			jobs <- c
		}
		close(jobs)
		wg.Wait()
		close(results)
	}()

	// Single-writer DB loop commits chunks of chunkSize records.
	indexed := 0
	chunksCommitted := 0
	var writeErr error
	chunk := make([]*Record, 0, chunkSize)
	for rec := range results {
		if writeErr != nil {
			continue // drain channel cleanly so workers exit
		}
		chunk = append(chunk, rec)
		if len(chunk) >= chunkSize {
			if err := commitChunk(db, chunk); err != nil {
				writeErr = err
			} else {
				indexed += len(chunk)
				chunksCommitted++
				if chunksCommitted%4 == 0 {
					_, _ = db.Exec(`PRAGMA shrink_memory;`)
				}
			}
			clear(chunk)
			chunk = chunk[:0]
		}
	}
	if writeErr == nil && len(chunk) > 0 {
		if err := commitChunk(db, chunk); err != nil {
			writeErr = err
		} else {
			indexed += len(chunk)
		}
		clear(chunk)
	}
	return indexed, writeErr
}

// SyncTerminal performs a fast targeted sync (<50ms) for a single Herdr
// terminal: queries `hc get <t> --json`, indexes its session file if needed,
// and harvests its non-internal labels + matching tags.jsonl rows.
// Designed for `proj close` right before `hc rm`.
func SyncTerminal(db *sql.DB, terminal string, opts SyncOptions) (SyncResult, error) {
	t0 := time.Now()
	home := opts.Home
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	res := SyncResult{Terminal: terminal}
	if opts.NoHC {
		res.MS = elapsedMs(t0)
		return res, nil
	}
	client := opts.HC
	if client == nil {
		client = tags.ExecHC{}
	}
	ti, err := client.Get(context.Background(), terminal)
	if err != nil {
		return res, fmt.Errorf("hc get %s: %w", terminal, err)
	}
	if ti == nil {
		res.MS = elapsedMs(t0)
		return res, nil
	}

	hint, err := tags.ResolveTerminalSession(db, *ti)
	if err != nil {
		return res, err
	}

	// Ensure the terminal's session transcript is indexed (and fresh) before tagging.
	fileToIndex := hint.File
	if fileToIndex == "" && hint.SessionKey == "" && hint.Agent != "" && hint.ID != "" {
		fileToIndex = locateSessionFile(home, hint.Agent, hint.ID, ti.Cwd)
	}
	if fileToIndex != "" {
		if cand, ok := CandidateFromPath(fileToIndex, home); ok {
			if needsIndex(db, cand) {
				if rec, perr := ParseCandidate(cand, nil); perr == nil && rec != nil {
					if cerr := commitChunk(db, []*Record{rec}); cerr != nil {
						return res, cerr
					}
					res.Indexed = 1
					hint.SessionKey = rec.Key
				}
			} else if hint.SessionKey == "" {
				hint.SessionKey = cand.Key
			}
		}
	} else if hint.SessionKey == "" && hint.Agent == "opencode" && hint.ID != "" {
		if n, key, oerr := indexSingleOpencode(db, home, hint.ID); oerr == nil && key != "" {
			res.Indexed = n
			hint.SessionKey = key
		}
	}

	// Re-resolve if we indexed or if cwd/created_ms can now match.
	if hint.SessionKey == "" {
		if updated, rerr := tags.ResolveTerminalSession(db, *ti); rerr == nil {
			hint = updated
		}
	}
	res.SessionKey = hint.SessionKey

	if hint.SessionKey != "" && !opts.SkipTags {
		n, herr := tags.HarvestTerminal(db, *ti, hint, opts.TagsFile)
		if herr != nil {
			return res, herr
		}
		res.TagsApplied = n
	}

	res.MS = elapsedMs(t0)
	return res, nil
}

func needsIndex(db *sql.DB, cand Candidate) bool {
	var mtime, size int64
	err := db.QueryRow(`SELECT file_mtime, file_size FROM sessions WHERE key = ?`, cand.Key).Scan(&mtime, &size)
	if errors.Is(err, sql.ErrNoRows) {
		return true
	}
	if err != nil {
		return true
	}
	return mtime != cand.Mtime || size != cand.Size
}

func locateSessionFile(home, agent, id, cwd string) string {
	switch agent {
	case "pi":
		base := filepath.Join(home, ".pi", "agent", "sessions")
		// Check cwd-derived slug folder first for O(1) lookup.
		if cwd != "" {
			slug := "--" + strings.ReplaceAll(strings.TrimLeft(cwd, "/"), "/", "-") + "--"
			if f := findFileContainingID(filepath.Join(base, slug), id); f != "" {
				return f
			}
		}
		dirs, err := os.ReadDir(base)
		if err != nil {
			return ""
		}
		for _, d := range dirs {
			if f := findFileContainingID(filepath.Join(base, d.Name()), id); f != "" {
				return f
			}
		}
	case "claude":
		base := filepath.Join(home, ".claude", "projects")
		dirs, err := os.ReadDir(base)
		if err != nil {
			return ""
		}
		want := id + ".jsonl"
		for _, d := range dirs {
			full := filepath.Join(base, d.Name(), want)
			if _, err := os.Stat(full); err == nil {
				return full
			}
		}
	case "agy":
		full := filepath.Join(home, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript.jsonl")
		if _, err := os.Stat(full); err == nil {
			return full
		}
	case "codex":
		for _, c := range DiscoverCodex(home) {
			if c.ID == id && c.File != "" {
				return c.File
			}
		}
	}
	return ""
}

func findFileContainingID(dir, id string) string {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return ""
	}
	suffix := "_" + id + ".jsonl"
	exact := id + ".jsonl"
	for _, e := range ents {
		name := e.Name()
		if name == exact || strings.HasSuffix(name, suffix) {
			return filepath.Join(dir, name)
		}
	}
	return ""
}

func indexSingleOpencode(db *sql.DB, home, id string) (int, string, error) {
	ocDb, err := OpenExternalSQLite(filepath.Join(home, ".local", "share", "opencode", "opencode.db"))
	if err != nil || ocDb == nil {
		return 0, "", err
	}
	defer ocDb.Close()
	var (
		title, slug, dir, model sql.NullString
		timeUpdatedRaw          any
	)
	err = ocDb.QueryRow(`SELECT title, slug, directory, model, time_updated FROM session_v2 WHERE id = ?`, id).
		Scan(&title, &slug, &dir, &model, &timeUpdatedRaw)
	if err != nil {
		return 0, "", err
	}
	updatedAt := ParseTimestampAny(timeUpdatedRaw)
	cand := Candidate{
		Key:       "opencode:" + id,
		Agent:     "opencode",
		ID:        id,
		Mtime:     updatedAt,
		UpdatedAt: updatedAt,
		OpencodeRow: &OpencodeRow{
			ID:          id,
			Title:       title.String,
			Slug:        slug.String,
			Directory:   dir.String,
			Model:       model.String,
			TimeUpdated: updatedAt,
		},
	}
	rec, err := ParseOpencode(cand, ocDb)
	if err != nil || rec == nil {
		return 0, "", err
	}
	if err := commitChunk(db, []*Record{rec}); err != nil {
		return 0, "", err
	}
	return 1, rec.Key, nil
}
