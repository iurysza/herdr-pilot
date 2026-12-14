package tags

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

// TerminalInfo is the subset of `hc ls --json` / `hc get <t> --json` used for
// generic label harvesting and terminal-to-session resolution.
type TerminalInfo struct {
	Address    string            `json:"address"`
	Agent      string            `json:"agent,omitempty"`
	Cwd        string            `json:"cwd,omitempty"`
	State      string            `json:"state,omitempty"`
	CreatedMs  int64             `json:"created_ms,omitempty"`
	FinishedMs int64             `json:"finished_ms,omitempty"`
	PID        int               `json:"pid,omitempty"`
	Parent     string            `json:"parent,omitempty"`
	Argv       []string          `json:"argv,omitempty"`
	Labels     map[string]string `json:"labels,omitempty"`
	Status     *TerminalStatus   `json:"status,omitempty"`
	Foreground *TerminalFG       `json:"foreground,omitempty"`
}

// TerminalStatus mirrors hc get's nested status object.
type TerminalStatus struct {
	App   string `json:"app,omitempty"`
	State string `json:"state,omitempty"`
}

// TerminalFG mirrors hc get's nested foreground process object.
type TerminalFG struct {
	Argv []string `json:"argv,omitempty"`
}

// HCClient abstracts live Herdr Core (`hc`) queries for testing.
type HCClient interface {
	List(ctx context.Context) ([]TerminalInfo, error)
	Get(ctx context.Context, addr string) (*TerminalInfo, error)
}

// ExecHC shells out to the `hc` CLI on PATH.
type ExecHC struct {
	Bin string // optional override; defaults to exec.LookPath("hc")
}

func (c ExecHC) binary() (string, error) {
	if c.Bin != "" {
		return c.Bin, nil
	}
	return exec.LookPath("hc")
}

// ParseHCListJSON parses either `{"terminals":[...]}` (real hc output) or a
// bare `[...]` array.
func ParseHCListJSON(data []byte) ([]TerminalInfo, error) {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" {
		return nil, nil
	}
	if strings.HasPrefix(trimmed, "[") {
		var out []TerminalInfo
		if err := json.Unmarshal([]byte(trimmed), &out); err != nil {
			return nil, err
		}
		return out, nil
	}
	var env struct {
		Terminals []TerminalInfo `json:"terminals"`
	}
	if err := json.Unmarshal([]byte(trimmed), &env); err != nil {
		return nil, err
	}
	return env.Terminals, nil
}

// List queries `hc ls --all --json` and hydrates labels/created_ms via parallel
// `hc get <addr> --json` calls when list entries omit them.
func (c ExecHC) List(ctx context.Context) ([]TerminalInfo, error) {
	bin, err := c.binary()
	if err != nil {
		return nil, err
	}
	lctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(lctx, bin, "ls", "--all", "--json").Output()
	if err != nil {
		return nil, err
	}
	list, err := ParseHCListJSON(out)
	if err != nil {
		return nil, err
	}
	if len(list) == 0 {
		return nil, nil
	}

	// Hydrate entries that have neither labels nor created_ms (real `hc ls --json`
	// omits labels and created_ms; `hc get <t> --json` returns them).
	var needHydrate []int
	for i := range list {
		if list[i].Address != "" && len(list[i].Labels) == 0 && list[i].CreatedMs == 0 {
			needHydrate = append(needHydrate, i)
		}
	}
	if len(needHydrate) == 0 {
		return list, nil
	}

	const maxConc = 8
	sem := make(chan struct{}, maxConc)
	var wg sync.WaitGroup
	hctx, hcancel := context.WithTimeout(ctx, 4*time.Second)
	defer hcancel()

	for _, idx := range needHydrate {
		idx := idx
		wg.Add(1)
		sem <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-sem }()
			full, err := c.Get(hctx, list[idx].Address)
			if err != nil || full == nil {
				return
			}
			// Preserve `agent` from `hc ls` when `hc get` omits it.
			if full.Agent == "" {
				full.Agent = list[idx].Agent
			}
			list[idx] = *full
		}()
	}
	wg.Wait()
	return list, nil
}

// Get queries `hc get <addr> --json` for a single terminal.
func (c ExecHC) Get(ctx context.Context, addr string) (*TerminalInfo, error) {
	bin, err := c.binary()
	if err != nil {
		return nil, err
	}
	addr = shortTerminalAddr(addr)
	if addr == "" {
		return nil, errors.New("empty terminal address")
	}
	gctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(gctx, bin, "get", addr, "--json").Output()
	if err != nil {
		return nil, err
	}
	var ti TerminalInfo
	if err := json.Unmarshal(out, &ti); err != nil {
		return nil, err
	}
	if ti.Address == "" {
		ti.Address = addr
	}
	return &ti, nil
}

// IsInternalLabel reports whether a Herdr terminal label key is internal
// plumbing or a session-pointer key that should NOT be copied into session_tags.
// All other labels are treated as generic user/launcher tags with zero
// hardcoded launcher vocabulary.
func IsInternalLabel(k string) bool {
	k = strings.TrimSpace(k)
	if k == "" {
		return true
	}
	if k == "where" || strings.HasPrefix(k, "herdr.") {
		return true
	}
	if k == "session.id" || k == "session.file" {
		return true
	}
	if strings.HasSuffix(k, ".session") || strings.HasSuffix(k, ".session.id") || strings.HasSuffix(k, ".session.file") {
		return true
	}
	return false
}

// ExtractGenericTags filters out internal/session-pointer labels and returns
// sorted (k, v) tag pairs.
func ExtractGenericTags(labels map[string]string) [][2]string {
	if len(labels) == 0 {
		return nil
	}
	var out [][2]string
	for k, v := range labels {
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		if v == "" || IsInternalLabel(k) {
			continue
		}
		out = append(out, [2]string{k, v})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i][0] != out[j][0] {
			return out[i][0] < out[j][0]
		}
		return out[i][1] < out[j][1]
	})
	return out
}

// SessionHint describes what could be resolved for a terminal.
type SessionHint struct {
	SessionKey string // populated when session already exists in sessions table
	Agent      string // normalized harness name (pi|claude|codex|cursor|agy|opencode)
	ID         string // harness session id if known
	File       string // transcript file path if explicitly known (e.g. pi.session.file)
}

func normalizeAgentName(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	switch s {
	case "pi":
		return "pi"
	case "claude", "claude-code":
		return "claude"
	case "codex":
		return "codex"
	case "agy", "antigravity":
		return "agy"
	case "cursor", "agent":
		return "cursor"
	case "opencode":
		return "opencode"
	default:
		return ""
	}
}

// DetectTerminalAgent infers the normalized harness id for a terminal.
func DetectTerminalAgent(t TerminalInfo) string {
	if t.Labels["pi.session.file"] != "" || t.Labels["pi.session.id"] != "" {
		return "pi"
	}
	if t.Labels["claude.session"] != "" || t.Labels["claude.session.id"] != "" {
		return "claude"
	}
	if t.Labels["codex.session"] != "" || t.Labels["codex.session.id"] != "" {
		return "codex"
	}
	if t.Labels["agy.session"] != "" || t.Labels["agy.session.id"] != "" {
		return "agy"
	}
	if t.Labels["cursor.session"] != "" || t.Labels["cursor.session.id"] != "" {
		return "cursor"
	}
	if t.Labels["opencode.session"] != "" || t.Labels["opencode.session.id"] != "" {
		return "opencode"
	}
	if a := normalizeAgentName(t.Agent); a != "" {
		return a
	}
	if t.Status != nil {
		if a := normalizeAgentName(t.Status.App); a != "" {
			return a
		}
	}
	if t.Foreground != nil && len(t.Foreground.Argv) > 0 {
		if a := normalizeAgentName(filepath.Base(t.Foreground.Argv[0])); a != "" {
			return a
		}
	}
	for _, arg := range t.Argv {
		if a := normalizeAgentName(filepath.Base(arg)); a != "" {
			return a
		}
	}
	return ""
}

// ResolveTerminalSession resolves a live/finished terminal to a sessions.key
// (and returns any known agent/id/file hints even before the session is indexed).
//
// Resolution priority:
//  1. Pi `pi.session.file` (exact file path -> "pi:<file>")
//  2. Pi `pi.session.id` (exact UUID; NEVER `pi.session` which is a human title!)
//  3. Claude `claude.session` / `claude.session.id`
//  4. Explicit `<agent>.session` / `<agent>.session.id` for codex/agy/cursor/opencode
//  5. CLI argv flags (`--session`, `--session-id`, `--resume`, `--conversation`, `-s`)
//  6. Unambiguous `(cwd, created_ms)` window match in `sessions` (exactly 1 hit)
func ResolveTerminalSession(db *sql.DB, t TerminalInfo) (SessionHint, error) {
	hint := SessionHint{Agent: DetectTerminalAgent(t)}

	// 1. Pi exact file label.
	if f := strings.TrimSpace(t.Labels["pi.session.file"]); f != "" {
		hint.Agent = "pi"
		hint.File = f
		if id := strings.TrimSpace(t.Labels["pi.session.id"]); id != "" {
			hint.ID = id
		}
		if db != nil {
			var key string
			err := db.QueryRow(`SELECT key FROM sessions WHERE key = ? OR path = ? LIMIT 1`, "pi:"+f, f).Scan(&key)
			if err == nil && key != "" {
				hint.SessionKey = key
				return hint, nil
			}
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return hint, err
			}
		}
		if hint.ID != "" && db != nil {
			key, err := ResolveSessionKey(db, "pi", hint.ID)
			if err != nil {
				return hint, err
			}
			if key != "" {
				hint.SessionKey = key
				return hint, nil
			}
		}
		return hint, nil
	}

	// 2. Pi exact ID label (NOTE: never use `pi.session`, which is a human title!).
	if id := strings.TrimSpace(t.Labels["pi.session.id"]); id != "" {
		hint.Agent = "pi"
		hint.ID = id
		if db != nil {
			key, err := ResolveSessionKey(db, "pi", id)
			if err != nil {
				return hint, err
			}
			hint.SessionKey = key
		}
		return hint, nil
	}

	// 3. Claude exact ID label.
	if id := firstNonEmpty(t.Labels["claude.session"], t.Labels["claude.session.id"]); id != "" {
		hint.Agent = "claude"
		hint.ID = id
		if db != nil {
			key, err := ResolveSessionKey(db, "claude", id)
			if err != nil {
				return hint, err
			}
			hint.SessionKey = key
		}
		return hint, nil
	}

	// 4. Other explicit `<agent>.session` / `<agent>.session.id` labels.
	for _, ag := range []string{"codex", "agy", "cursor", "opencode"} {
		if id := firstNonEmpty(t.Labels[ag+".session.id"], t.Labels[ag+".session"]); id != "" {
			hint.Agent = ag
			hint.ID = id
			if db != nil {
				key, err := ResolveSessionKey(db, ag, id)
				if err != nil {
					return hint, err
				}
				hint.SessionKey = key
			}
			return hint, nil
		}
	}

	// 5. Inspect argv / foreground.argv for explicit session flags.
	if hint.Agent != "" {
		for _, argv := range [][]string{fgArgv(t), t.Argv} {
			if id, file := parseArgvSession(hint.Agent, argv); id != "" || file != "" {
				if file != "" {
					hint.File = file
					if db != nil {
						var key string
						if err := db.QueryRow(`SELECT key FROM sessions WHERE key = ? OR path = ? LIMIT 1`, hint.Agent+":"+file, file).Scan(&key); err == nil && key != "" {
							hint.SessionKey = key
							return hint, nil
						}
					}
				}
				if id != "" {
					hint.ID = id
					if db != nil {
						key, err := ResolveSessionKey(db, hint.Agent, id)
						if err != nil {
							return hint, err
						}
						if key != "" {
							hint.SessionKey = key
							return hint, nil
						}
					}
				}
				return hint, nil
			}
		}
	}

	// 6. Unambiguous (cwd, created_ms) window fallback.
	if db != nil && t.Cwd != "" && t.CreatedMs > 0 {
		key, err := matchByCwdAndCreated(db, hint.Agent, t.Cwd, t.CreatedMs)
		if err != nil {
			return hint, err
		}
		hint.SessionKey = key
	}
	return hint, nil
}

func fgArgv(t TerminalInfo) []string {
	if t.Foreground == nil {
		return nil
	}
	return t.Foreground.Argv
}

func parseArgvSession(agent string, argv []string) (id, file string) {
	for i := 0; i < len(argv); i++ {
		a := argv[i]
		next := ""
		if i+1 < len(argv) {
			next = argv[i+1]
		}
		switch agent {
		case "pi":
			if a == "--session-id" && next != "" {
				return next, ""
			}
			if a == "--session" && next != "" {
				if strings.HasSuffix(next, ".jsonl") || strings.ContainsRune(next, '/') {
					return "", next
				}
				return next, ""
			}
		case "claude":
			if (a == "--session-id" || a == "--resume") && next != "" && !strings.HasPrefix(next, "-") {
				return next, ""
			}
		case "codex":
			if a == "resume" && next != "" && !strings.HasPrefix(next, "-") {
				return next, ""
			}
		case "agy":
			if (a == "--resume" || a == "--conversation") && next != "" && !strings.HasPrefix(next, "-") {
				return next, ""
			}
		case "opencode":
			if (a == "-s" || a == "--session") && next != "" && !strings.HasPrefix(next, "-") {
				return next, ""
			}
		case "cursor":
			if a == "--resume" && next != "" && !strings.HasPrefix(next, "-") {
				return next, ""
			}
		}
	}
	return "", ""
}

const (
	windowBeforeMs = 5_000
	windowAfterMs  = 120_000
)

// matchByCwdAndCreated finds a session matching normalized cwd (and optional
// agent) whose created_at falls within [createdMs - 5s, createdMs + 120s].
// Returns a session key ONLY when the match is unambiguous (exactly 1 row).
func matchByCwdAndCreated(db *sql.DB, agent, rawCwd string, createdMs int64) (string, error) {
	cwd := normalizeCwd(rawCwd)
	if cwd == "" || createdMs <= 0 {
		return "", nil
	}
	lo := createdMs - windowBeforeMs
	hi := createdMs + windowAfterMs
	var (
		rows *sql.Rows
		err  error
	)
	if agent != "" {
		rows, err = db.Query(`
			SELECT key FROM sessions
			WHERE cwd = ? AND agent = ? AND is_subagent = 0
			  AND (CASE WHEN created_at > 0 THEN created_at ELSE updated_at END) BETWEEN ? AND ?
			LIMIT 2
		`, cwd, agent, lo, hi)
	} else {
		rows, err = db.Query(`
			SELECT key FROM sessions
			WHERE cwd = ? AND is_subagent = 0
			  AND (CASE WHEN created_at > 0 THEN created_at ELSE updated_at END) BETWEEN ? AND ?
			LIMIT 2
		`, cwd, lo, hi)
	}
	if err != nil {
		return "", err
	}
	defer rows.Close()
	var keys []string
	for rows.Next() {
		var k string
		if err := rows.Scan(&k); err != nil {
			return "", err
		}
		keys = append(keys, k)
	}
	if len(keys) != 1 {
		return "", nil
	}
	return keys[0], nil
}

func normalizeCwd(p string) string {
	if p == "" {
		return ""
	}
	s := strings.TrimRight(p, "/")
	if strings.HasPrefix(s, "/private/tmp") {
		s = s[8:]
	}
	return s
}

func shortTerminalAddr(term string) string {
	s := strings.TrimSpace(term)
	if idx := strings.LastIndexByte(s, '/'); idx >= 0 {
		return s[idx+1:]
	}
	return s
}

func firstNonEmpty(xs ...string) string {
	for _, s := range xs {
		if t := strings.TrimSpace(s); t != "" {
			return t
		}
	}
	return ""
}

// HarvestOptions configures Harvest.
type HarvestOptions struct {
	TagsFile string   // ledger path; defaults to DefaultPath()
	HC       HCClient // nil skips live hc harvest unless UseDefaultHC is true
	NoHC     bool     // explicitly disable live hc harvest
}

// HarvestResult summarizes what Harvest applied.
type HarvestResult struct {
	LedgerRows      int
	LedgerBad       int
	LedgerApplied   int
	TerminalVisited int
	TerminalApplied int
	TagsApplied     int
}

// Harvest ingests the tag ledger (session-keyed and terminal-keyed rows) and
// harvests non-internal live Herdr labels into session_tags.
// Live hc errors are gracefully skipped so sync never fails when hc is absent
// or stopped.
func Harvest(db *sql.DB, opts HarvestOptions) (HarvestResult, error) {
	var res HarvestResult
	tagsFile := opts.TagsFile
	if tagsFile == "" {
		tagsFile = DefaultPath()
	}

	// Step 1: Live hc terminal discovery (best-effort).
	type resolvedTerm struct {
		info TerminalInfo
		hint SessionHint
	}
	byAddr := map[string]resolvedTerm{}
	var hcTerms []TerminalInfo
	if !opts.NoHC {
		client := opts.HC
		if client == nil {
			client = ExecHC{}
		}
		if list, err := client.List(context.Background()); err == nil {
			hcTerms = list
		}
	}

	// Collect all tag pairs per sessionKey, then commit in a single transaction.
	pending := map[string]map[[2]string]struct{}{}
	addPairs := func(sessionKey string, pairs [][2]string) int {
		if sessionKey == "" || len(pairs) == 0 {
			return 0
		}
		m := pending[sessionKey]
		if m == nil {
			m = map[[2]string]struct{}{}
			pending[sessionKey] = m
		}
		added := 0
		for _, p := range pairs {
			if _, ok := m[p]; !ok {
				m[p] = struct{}{}
				added++
			}
		}
		return added
	}

	for _, ti := range hcTerms {
		res.TerminalVisited++
		hint, err := ResolveTerminalSession(db, ti)
		if err != nil {
			return res, err
		}
		addr := shortTerminalAddr(ti.Address)
		if addr != "" {
			byAddr[addr] = resolvedTerm{info: ti, hint: hint}
		}
		if hint.SessionKey != "" {
			pairs := ExtractGenericTags(ti.Labels)
			if len(pairs) > 0 {
				addPairs(hint.SessionKey, pairs)
				res.TerminalApplied++
			}
		}
	}

	// Step 2: Ledger ingestion ($XDG_STATE_HOME/session-tags/tags.jsonl).
	if f, err := os.Open(tagsFile); err == nil {
		recs, bad, rerr := ReadAll(f)
		f.Close()
		if rerr != nil {
			return res, rerr
		}
		res.LedgerRows = len(recs)
		res.LedgerBad = bad
		for _, rec := range recs {
			var sessionKey string
			if rec.SessionKeyed() {
				key, err := ResolveSessionKey(db, rec.Agent, rec.ID)
				if err != nil {
					return res, err
				}
				sessionKey = key
			} else {
				// Terminal-keyed row: try live hc resolution first, then (cwd, created_ms) window.
				addr := shortTerminalAddr(rec.Terminal)
				if rt, ok := byAddr[addr]; ok && rt.hint.SessionKey != "" {
					if compatibleCreatedMs(rt.info.CreatedMs, rec.CreatedMs) {
						sessionKey = rt.hint.SessionKey
					}
				}
				if sessionKey == "" && rec.Cwd != "" && rec.CreatedMs > 0 {
					key, err := matchByCwdAndCreated(db, "", rec.Cwd, rec.CreatedMs)
					if err != nil {
						return res, err
					}
					sessionKey = key
				}
			}
			if sessionKey != "" {
				addPairs(sessionKey, rec.Pairs())
				res.LedgerApplied++
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return res, err
	}

	if len(pending) == 0 {
		return res, nil
	}

	n, err := upsertBatch(db, pending)
	if err != nil {
		return res, err
	}
	res.TagsApplied = n
	return res, nil
}

// HarvestTerminal persists non-internal labels of one terminal plus any
// matching ledger entries (by session identity or terminal address + created_ms)
// into session_tags for sessionKey.
func HarvestTerminal(db *sql.DB, ti TerminalInfo, hint SessionHint, tagsFile string) (int, error) {
	if hint.SessionKey == "" {
		return 0, nil
	}
	if tagsFile == "" {
		tagsFile = DefaultPath()
	}

	pending := map[string]map[[2]string]struct{}{
		hint.SessionKey: {},
	}
	for _, p := range ExtractGenericTags(ti.Labels) {
		pending[hint.SessionKey][p] = struct{}{}
	}

	targetAddr := shortTerminalAddr(ti.Address)
	if f, err := os.Open(tagsFile); err == nil {
		recs, _, rerr := ReadAll(f)
		f.Close()
		if rerr != nil {
			return 0, rerr
		}
		for _, rec := range recs {
			matched := false
			if rec.SessionKeyed() {
				if hint.Agent != "" && hint.ID != "" && rec.Agent == hint.Agent && rec.ID == hint.ID {
					matched = true
				} else if key, err := ResolveSessionKey(db, rec.Agent, rec.ID); err == nil && key == hint.SessionKey {
					matched = true
				}
			} else {
				if shortTerminalAddr(rec.Terminal) == targetAddr && compatibleCreatedMs(ti.CreatedMs, rec.CreatedMs) {
					matched = true
				}
			}
			if matched {
				for _, p := range rec.Pairs() {
					pending[hint.SessionKey][p] = struct{}{}
				}
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return 0, err
	}

	if len(pending[hint.SessionKey]) == 0 {
		return 0, nil
	}
	return upsertBatch(db, pending)
}

func compatibleCreatedMs(termCreatedMs, recCreatedMs int64) bool {
	if termCreatedMs == 0 || recCreatedMs == 0 {
		return true
	}
	diff := termCreatedMs - recCreatedMs
	if diff < 0 {
		diff = -diff
	}
	return diff <= 60_000
}

func upsertBatch(db *sql.DB, pending map[string]map[[2]string]struct{}) (int, error) {
	tx, err := db.Begin()
	if err != nil {
		return 0, err
	}
	defer tx.Rollback() //nolint:errcheck
	stmt, err := tx.Prepare(`INSERT OR IGNORE INTO session_tags (session_key, k, v) VALUES (?, ?, ?)`)
	if err != nil {
		return 0, err
	}
	defer stmt.Close()

	total := 0
	for key, set := range pending {
		for p := range set {
			if _, err := stmt.Exec(key, p[0], p[1]); err != nil {
				return 0, err
			}
			total++
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return total, nil
}
