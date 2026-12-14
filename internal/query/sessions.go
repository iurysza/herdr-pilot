// Package query ports the read side of mod/pilot/session-index.mjs: search,
// list, read, facets, skill-counts and stats, with identical JSON DTOs.
package query

import (
	"database/sql"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/iurysza/herdr-pilot/internal/jsutil"
	"github.com/iurysza/herdr-pilot/internal/schema"
)

const dayMs = 86_400_000

// Now is the clock (overridable in tests).
var Now = func() float64 { return float64(time.Now().UnixMilli()) }

func elapsedMs(t0 time.Time) float64 {
	return jsutil.ToFixed(float64(time.Since(t0).Nanoseconds())/1e6, 2)
}

// NormalizeCwd mirrors model.js normalizeCwd.
func NormalizeCwd(p string) string {
	if p == "" {
		return ""
	}
	s := strings.TrimRight(p, "/")
	if strings.HasPrefix(s, "/private/tmp") {
		s = s[8:]
	}
	return s
}

// ResumeArgv mirrors model.js resumeArgv.
func ResumeArgv(agent, id, file string) []string {
	if agent == "" || id == "" {
		return nil
	}
	switch agent {
	case "agy":
		return []string{"agy", "--resume", id}
	case "claude":
		return []string{"claude", "--resume", id}
	case "codex":
		return []string{"codex", "resume", id}
	case "pi":
		if file != "" {
			return []string{"pi", "--session", file}
		}
		return []string{"pi", "--session", id}
	case "opencode":
		return []string{"opencode", "-s", id}
	case "cursor":
		return []string{"agent", "--resume", id}
	}
	return nil
}

var (
	isoSpaceRe = regexp.MustCompile(`^(\d{4}-\d\d-\d\d)[` + jsutil.JSSpaceClass + `]+`)
	digitsRe   = regexp.MustCompile(`^\d+$`)
	relRe      = regexp.MustCompile(`(?i)^(\d+)[` + jsutil.JSSpaceClass + `]*([hdwm])$`)
)

// ParseTimestampMs mirrors parseTimestampMs for strings (Date.parse subset).
func ParseTimestampMs(raw string) float64 {
	s := jsutil.Trim(raw)
	if s == "" {
		return 0
	}
	iso := isoSpaceRe.ReplaceAllString(s, "${1}T")
	for _, l := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.999999999Z07:00", "2006-01-02T15:04Z07:00"} {
		if t, err := time.Parse(l, iso); err == nil {
			return float64(t.UnixMilli())
		}
	}
	// Date-only forms are UTC in JS; date-time forms without offset are local.
	for _, l := range []string{"2006-01-02", "2006-01", "2006"} {
		if t, err := time.Parse(l, iso); err == nil {
			return float64(t.UnixMilli())
		}
	}
	for _, l := range []string{"2006-01-02T15:04:05.999999999", "2006-01-02T15:04"} {
		if t, err := time.ParseInLocation(l, iso, time.Local); err == nil {
			return float64(t.UnixMilli())
		}
	}
	return 0
}

// ParseRelativeOrIsoMs mirrors parseRelativeOrIsoMs.
func ParseRelativeOrIsoMs(raw string) float64 {
	s := jsutil.Trim(raw)
	if s == "" {
		return 0
	}
	if digitsRe.MatchString(s) {
		n, _ := strconv.ParseFloat(s, 64)
		if n < 1e12 {
			return n * 1000
		}
		return n
	}
	if m := relRe.FindStringSubmatch(s); m != nil {
		n, _ := strconv.ParseFloat(m[1], 64)
		mult := float64(30 * dayMs)
		switch strings.ToLower(m[2]) {
		case "h":
			mult = 3_600_000
		case "d":
			mult = dayMs
		case "w":
			mult = 7 * dayMs
		}
		return Now() - n*mult
	}
	return ParseTimestampMs(s)
}

// Filter is the shared session filter (buildSessionWhere inputs).
type Filter struct {
	Agent     string
	Project   string
	Cwd       string
	Days      *float64
	After     string
	Before    string
	Branch    string
	Subagents string
	Tags      []TagFilter
}

type where struct {
	conds  []string
	params []any
}

func (w where) sql() string {
	if len(w.conds) == 0 {
		return ""
	}
	return "WHERE " + strings.Join(w.conds, " AND ")
}

func buildSessionWhere(f Filter, alias string, now float64) where {
	pfx := ""
	if alias != "" {
		pfx = alias + "."
	}
	var w where
	if f.Agent != "" && f.Agent != "all" && f.Agent != "shell" {
		w.conds = append(w.conds, pfx+"agent = ?")
		w.params = append(w.params, f.Agent)
	}
	if f.Project != "" {
		w.conds = append(w.conds, pfx+"project = ? COLLATE NOCASE")
		w.params = append(w.params, f.Project)
	}
	if f.Cwd != "" {
		w.conds = append(w.conds, pfx+"cwd = ?")
		w.params = append(w.params, NormalizeCwd(f.Cwd))
	}
	if f.Days != nil && *f.Days > 0 {
		w.conds = append(w.conds, pfx+"updated_at >= ?")
		w.params = append(w.params, math.Floor(now-*f.Days*dayMs))
	}
	if a := ParseRelativeOrIsoMs(f.After); a > 0 {
		w.conds = append(w.conds, pfx+"updated_at >= ?")
		w.params = append(w.params, math.Floor(a))
	}
	if b := ParseRelativeOrIsoMs(f.Before); b > 0 {
		w.conds = append(w.conds, pfx+"updated_at <= ?")
		w.params = append(w.params, math.Floor(b))
	}
	if f.Branch != "" {
		w.conds = append(w.conds, pfx+"branch = ? COLLATE NOCASE")
		w.params = append(w.params, f.Branch)
	}
	if f.Subagents == "exclude" {
		w.conds = append(w.conds, pfx+"is_subagent = 0")
	}
	for _, t := range f.Tags {
		w.conds = append(w.conds, pfx+"key IN (SELECT session_key FROM session_tags WHERE k = ? AND v = ?)")
		w.params = append(w.params, t.K, t.V)
	}
	return w
}

// Row is a sessions row, optionally joined with a message.
type Row struct {
	Key, Agent, ID, Path, Cwd, Project, Branch, Model, Title, Preview, Meta, ParentKey string
	IsSubagent, MessageCount, CreatedAt, UpdatedAt                                     float64
	MsgRowid                                                                           sql.NullInt64
	MsgIdx                                                                             float64
	Role                                                                               string
	Ts                                                                                 float64
	Text                                                                               *string
	Rank                                                                               float64
	// AllTerms marks rows from the strict AND pass in quorum mode: they
	// cover every content term, so no text scan is needed.
	AllTerms bool
}

const sessCols = `s.key, s.agent, s.id, s.path, s.cwd, s.project, s.branch, s.model,
       s.title, s.preview, s.meta, s.parent_key, s.is_subagent,
       s.message_count, s.created_at, s.updated_at`

func (r *Row) sessDest() []any {
	return []any{&r.Key, &r.Agent, &r.ID, &r.Path, &r.Cwd, &r.Project, &r.Branch, &r.Model,
		&r.Title, &r.Preview, &r.Meta, &r.ParentKey, &r.IsSubagent, &r.MessageCount, &r.CreatedAt, &r.UpdatedAt}
}

func titleOrID(title, id string) string {
	if title != "" {
		return title
	}
	return jsutil.SliceStr(id, 8)
}

func nullIfEmpty(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// Tags is the canonical tag map: key -> sorted distinct values.
type Tags map[string][]string

// SessionSummary mirrors the Node DTO; Tags is an additive Go field.
type SessionSummary struct {
	Key               string           `json:"key"`
	ID                string           `json:"id"`
	Agent             string           `json:"agent"`
	Title             string           `json:"title"`
	TitleSnippet      jsutil.U16       `json:"titleSnippet,omitempty"`
	TitleHighlights   []HighlightSpan  `json:"titleHighlights,omitempty"`
	Preview           string           `json:"preview"`
	Snippet           jsutil.U16       `json:"snippet,omitempty"`
	SnippetHighlights *[]HighlightSpan `json:"snippetHighlights,omitempty"`
	MatchedMsgIdx     *float64         `json:"matchedMsgIdx"`
	MatchedRole       *string          `json:"matchedRole"`
	Cwd               string           `json:"cwd"`
	Project           string           `json:"project"`
	Branch            string           `json:"branch"`
	Model             string           `json:"model"`
	Meta              string           `json:"meta"`
	File              string           `json:"file,omitempty"`
	UpdatedAt         float64          `json:"updatedAt"`
	CreatedAt         float64          `json:"createdAt"`
	MessageCount      float64          `json:"messageCount"`
	IsSubagent        bool             `json:"isSubagent"`
	ParentKey         *string          `json:"parentKey"`
	MatchCount        *int             `json:"matchCount,omitempty"`
	Score             *float64         `json:"score,omitempty"`
	Tags              Tags             `json:"tags,omitempty"`
}

func summaryFromRow(r *Row) SessionSummary {
	return SessionSummary{
		Key: r.Key, ID: r.ID, Agent: r.Agent, Title: titleOrID(r.Title, r.ID), Preview: r.Preview,
		Cwd: r.Cwd, Project: r.Project, Branch: r.Branch, Model: r.Model, Meta: r.Meta, File: r.Path,
		UpdatedAt: r.UpdatedAt, CreatedAt: r.CreatedAt, MessageCount: r.MessageCount,
		IsSubagent: r.IsSubagent != 0, ParentKey: nullIfEmpty(r.ParentKey),
	}
}

// ExcludeSet mirrors normalizeExcludeSet.
type ExcludeSet map[string]bool

// NewExcludeSet builds an ExcludeSet from keys, ids or paths.
func NewExcludeSet(list []string) ExcludeSet {
	set := ExcludeSet{}
	for _, raw := range list {
		s := jsutil.Trim(raw)
		if s == "" {
			continue
		}
		set[s] = true
		if strings.HasPrefix(s, "pi:") {
			set[s[3:]] = true
		}
	}
	return set
}

func (e ExcludeSet) has(r *Row) bool {
	if len(e) == 0 {
		return false
	}
	return e[r.Key] || e[r.ID] || (r.Path != "" && e[r.Path])
}

// LoadTags returns tags for the given session keys.
func LoadTags(db *sql.DB, keys []string) map[string]Tags {
	out := map[string]Tags{}
	if len(keys) == 0 {
		return out
	}
	ph := strings.TrimSuffix(strings.Repeat("?,", len(keys)), ",")
	args := make([]any, len(keys))
	for i, k := range keys {
		args[i] = k
	}
	rows, err := db.Query(`SELECT session_key, k, v FROM session_tags WHERE session_key IN (`+ph+`) ORDER BY session_key, k, v`, args...)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var sk, k, v string
		if rows.Scan(&sk, &k, &v) != nil {
			continue
		}
		if out[sk] == nil {
			out[sk] = Tags{}
		}
		out[sk][k] = append(out[sk][k], v)
	}
	return out
}

func attachSessionTags(db *sql.DB, ss []SessionSummary) {
	if len(ss) == 0 {
		return
	}
	keys := make([]string, len(ss))
	for i := range ss {
		keys[i] = ss[i].Key
	}
	tags := LoadTags(db, keys)
	for i := range ss {
		ss[i].Tags = tags[ss[i].Key]
	}
}

func metaNum(db *sql.DB, k string) float64 {
	f, ok := jsutil.Number(schema.MetaValue(db, k, "0"))
	if !ok {
		return math.NaN()
	}
	return f
}

func remainingCount(db *sql.DB) float64 {
	r := metaNum(db, "rebuild_total") - metaNum(db, "rebuild_done")
	if math.IsNaN(r) || r < 0 {
		return 0
	}
	return r
}

// ListOpts are queryListSessions inputs.
type ListOpts struct {
	Filter
	Limit          float64
	ExcludeSession []string
}

// ListResult is the list payload.
type ListResult struct {
	Sessions       []SessionSummary `json:"sessions"`
	Total          float64          `json:"total"`
	HiddenExcluded int              `json:"hiddenExcluded"`
	Indexing       bool             `json:"indexing"`
	Remaining      float64          `json:"remaining"`
}

func clampLimit(v, lo, hi, def float64) int {
	if v == 0 || math.IsNaN(v) {
		v = def
	}
	return int(math.Max(lo, math.Min(hi, v)))
}

// List mirrors queryListSessions.
func List(db *sql.DB, o ListOpts) (ListResult, error) {
	if o.Subagents == "" {
		o.Subagents = "exclude"
	}
	w := buildSessionWhere(o.Filter, "", Now())
	ex := NewExcludeSet(o.ExcludeSession)
	effLimit := clampLimit(o.Limit, 1, 200, 50)
	fetch := effLimit
	if len(ex) > 0 {
		fetch = effLimit + len(ex) + 10
	}
	var total float64
	if err := db.QueryRow(`SELECT COUNT(*) AS cnt FROM sessions `+w.sql(), w.params...).Scan(&total); err != nil {
		return ListResult{}, err
	}
	rows, err := db.Query(`SELECT `+stripAlias(sessCols)+` FROM sessions `+w.sql()+` ORDER BY updated_at DESC LIMIT ?`, append(w.params, fetch)...)
	if err != nil {
		return ListResult{}, err
	}
	defer rows.Close()
	res := ListResult{Sessions: []SessionSummary{}}
	for rows.Next() {
		var r Row
		if err := rows.Scan(r.sessDest()...); err != nil {
			return ListResult{}, err
		}
		if ex.has(&r) {
			res.HiddenExcluded++
			continue
		}
		res.Sessions = append(res.Sessions, summaryFromRow(&r))
		if len(res.Sessions) >= effLimit {
			break
		}
	}
	rows.Close()
	attachSessionTags(db, res.Sessions)
	res.Total = math.Max(0, total-float64(res.HiddenExcluded))
	res.Indexing = schema.IsRebuilding(db)
	res.Remaining = remainingCount(db)
	return res, nil
}
