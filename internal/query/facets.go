package query

import (
	"database/sql"
	"os"
	"strings"
	"time"

	"github.com/iurysza/herdr-pilot/internal/schema"
)

// FacetOpts mirror queryFacets options.
type FacetOpts struct {
	Filter
	Query string
}

// Windows are recency buckets; field order matches Node.
type Windows struct {
	Today float64 `json:"today"`
	D3    float64 `json:"3d"`
	D7    float64 `json:"7d"`
	D30   float64 `json:"30d"`
	All   float64 `json:"all"`
}

// AgentFacet etc. are facet buckets.
type AgentFacet struct {
	ID    string  `json:"id"`
	Count float64 `json:"count"`
}
type ProjectFacet struct {
	Project string  `json:"project"`
	Cwd     string  `json:"cwd"`
	Count   float64 `json:"count"`
}
type BranchFacet struct {
	Branch string  `json:"branch"`
	Count  float64 `json:"count"`
}

// TagFacet is one k=v bucket (additive Go field).
type TagFacet struct {
	K     string  `json:"k"`
	V     string  `json:"v"`
	Count float64 `json:"count"`
}

// FacetResult is the facets payload.
type FacetResult struct {
	Ms       float64        `json:"ms"`
	Total    float64        `json:"total"`
	Indexing bool           `json:"indexing"`
	Windows  Windows        `json:"windows"`
	Agents   []AgentFacet   `json:"agents"`
	Projects []ProjectFacet `json:"projects"`
	Branches []BranchFacet  `json:"branches"`
	Tags     []TagFacet     `json:"tags,omitempty"`
}

// Facets mirrors queryFacets, plus tag facets (top 50 k=v by count).
func Facets(db *sql.DB, o FacetOpts) (FacetResult, error) {
	t0 := time.Now()
	parsed := ParseSearchQuery(o.Query)
	now := Now()
	subagents := "demote"
	if o.Subagents == "include" || o.Subagents == "exclude" {
		subagents = o.Subagents
	}
	eff := Filter{Subagents: subagents, Agent: "all"}
	if o.Agent != "" && o.Agent != "all" && o.Agent != "shell" {
		eff.Agent = o.Agent
	} else if parsed.Filters.Agent != nil {
		eff.Agent = *parsed.Filters.Agent
	}
	eff.Project = o.Project
	if eff.Project == "" && parsed.Filters.Project != nil {
		eff.Project = *parsed.Filters.Project
	}
	if o.Cwd != "" {
		eff.Cwd = NormalizeCwd(o.Cwd)
	}
	if o.Days != nil && *o.Days > 0 {
		d := *o.Days
		eff.Days = &d
	} else if parsed.Filters.Days != nil {
		d := float64(*parsed.Filters.Days)
		eff.Days = &d
	}
	eff.Branch = o.Branch
	if eff.Branch == "" && parsed.Filters.Branch != nil {
		eff.Branch = *parsed.Filters.Branch
	}
	eff.Tags = append(append([]TagFilter{}, o.Tags...), parsed.Filters.Tags...)

	var matched []string
	if len(parsed.Terms) > 0 {
		keys := map[string]bool{}
		var order []string
		add := func(q, expr string) {
			rows, err := db.Query(q, expr)
			if err != nil {
				return
			}
			defer rows.Close()
			for rows.Next() {
				var k string
				if rows.Scan(&k) == nil && !keys[k] {
					keys[k] = true
					order = append(order, k)
				}
			}
		}
		collect := func(expr string) {
			if expr == "" {
				return
			}
			add("SELECT DISTINCT m.session_key AS k FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE messages_fts MATCH ? LIMIT 2000", expr)
			add("SELECT s.key AS k FROM sessions_fts f JOIN sessions s ON s.rowid = f.rowid WHERE sessions_fts MATCH ? LIMIT 500", expr)
		}
		content := ContentTerms(parsed.Terms)
		collect(BuildFtsMatch(content, "and"))
		nonExact := 0
		for _, t := range content {
			if !t.Exact {
				nonExact++
			}
		}
		// Same candidate set as Search: NL queries merge the relaxed pass.
		if nonExact >= 3 || (len(keys) == 0 && nonExact >= 2) {
			collect(BuildFtsMatch(relaxedTerms(content), "or"))
		}
		if len(keys) == 0 {
			var q []string
			for _, t := range content {
				if jsLen(t.Text) >= 3 {
					q = append(q, `"`+strings.ReplaceAll(t.Text, `"`, " ")+`"`)
				}
			}
			if len(q) > 0 {
				add("SELECT s.key AS k FROM sessions_trigram f JOIN sessions s ON s.rowid = f.rowid WHERE sessions_trigram MATCH ? LIMIT 500", strings.Join(q, " AND "))
			}
		}
		if len(order) == 0 {
			return FacetResult{Ms: elapsedMs(t0), Indexing: schema.IsRebuilding(db),
				Agents: []AgentFacet{}, Projects: []ProjectFacet{}, Branches: []BranchFacet{}}, nil
		}
		matched = order
	}

	filtered := func(mod func(*Filter)) where {
		f := eff
		mod(&f)
		w := buildSessionWhere(f, "", now)
		if matched != nil {
			w.conds = append(w.conds, "key IN ("+strings.TrimSuffix(strings.Repeat("?,", len(matched)), ",")+")")
			for _, k := range matched {
				w.params = append(w.params, k)
			}
		}
		return w
	}
	andCond := func(w where, c string) string {
		if s := w.sql(); s != "" {
			return s + " AND " + c
		}
		return "WHERE " + c
	}

	res := FacetResult{Agents: []AgentFacet{}, Projects: []ProjectFacet{}, Branches: []BranchFacet{}}
	all := filtered(func(*Filter) {})
	if err := db.QueryRow(`SELECT COUNT(*) AS cnt FROM sessions `+all.sql(), all.params...).Scan(&res.Total); err != nil {
		return res, err
	}

	ww := filtered(func(f *Filter) { f.Days = nil })
	var d1, d3, d7, d30 sql.NullFloat64
	if err := db.QueryRow(`SELECT COUNT(*) AS all_cnt,
      SUM(CASE WHEN updated_at >= ? THEN 1 ELSE 0 END) AS d1,
      SUM(CASE WHEN updated_at >= ? THEN 1 ELSE 0 END) AS d3,
      SUM(CASE WHEN updated_at >= ? THEN 1 ELSE 0 END) AS d7,
      SUM(CASE WHEN updated_at >= ? THEN 1 ELSE 0 END) AS d30
    FROM sessions `+ww.sql(), append([]any{now - dayMs, now - 3*dayMs, now - 7*dayMs, now - 30*dayMs}, ww.params...)...).
		Scan(&res.Windows.All, &d1, &d3, &d7, &d30); err != nil {
		return res, err
	}
	res.Windows.Today, res.Windows.D3, res.Windows.D7, res.Windows.D30 = d1.Float64, d3.Float64, d7.Float64, d30.Float64

	aw := filtered(func(f *Filter) { f.Agent = "all" })
	if rows, err := db.Query(`SELECT agent AS id, COUNT(*) AS count FROM sessions `+aw.sql()+` GROUP BY agent ORDER BY count DESC`, aw.params...); err == nil {
		for rows.Next() {
			var a AgentFacet
			if rows.Scan(&a.ID, &a.Count) == nil {
				res.Agents = append(res.Agents, a)
			}
		}
		rows.Close()
	} else {
		return res, err
	}

	pw := filtered(func(f *Filter) { f.Project = ""; f.Cwd = "" })
	if rows, err := db.Query(`SELECT project, MAX(cwd) AS cwd, COUNT(*) AS count FROM sessions `+andCond(pw, "project != ''")+`
    GROUP BY project COLLATE NOCASE
    ORDER BY count DESC, MAX(updated_at) DESC
    LIMIT 30`, pw.params...); err == nil {
		for rows.Next() {
			var p ProjectFacet
			var cwd sql.NullString
			if rows.Scan(&p.Project, &cwd, &p.Count) == nil {
				p.Cwd = cwd.String
				res.Projects = append(res.Projects, p)
			}
		}
		rows.Close()
	} else {
		return res, err
	}

	bw := filtered(func(f *Filter) { f.Branch = "" })
	if rows, err := db.Query(`SELECT branch, COUNT(*) AS count FROM sessions `+andCond(bw, "branch != ''")+`
    GROUP BY branch COLLATE NOCASE
    ORDER BY count DESC
    LIMIT 20`, bw.params...); err == nil {
		for rows.Next() {
			var b BranchFacet
			if rows.Scan(&b.Branch, &b.Count) == nil {
				res.Branches = append(res.Branches, b)
			}
		}
		rows.Close()
	} else {
		return res, err
	}

	// Tag facets keep active tag filters (tags are conjunctive refinements).
	tw := filtered(func(*Filter) {})
	inner := tw.sql()
	if rows, err := db.Query(`SELECT t.k, t.v, COUNT(*) AS count FROM session_tags t
    WHERE t.session_key IN (SELECT key FROM sessions `+inner+`)
    GROUP BY t.k, t.v ORDER BY count DESC, t.k ASC, t.v ASC LIMIT 50`, tw.params...); err == nil {
		for rows.Next() {
			var t TagFacet
			if rows.Scan(&t.K, &t.V, &t.Count) == nil {
				res.Tags = append(res.Tags, t)
			}
		}
		rows.Close()
	}

	res.Indexing = schema.IsRebuilding(db)
	res.Ms = elapsedMs(t0)
	return res, nil
}

func jsLen(s string) int {
	n := 0
	for _, r := range s {
		if r > 0xFFFF {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// SkillDetail is one per-agent skill bucket.
type SkillDetail struct {
	Total      float64 `json:"total"`
	User       float64 `json:"user"`
	Agent      float64 `json:"agent"`
	LastUsedAt float64 `json:"lastUsedAt"`
}

// SkillCount aggregates one skill.
type SkillCount struct {
	Total         float64                 `json:"total"`
	UserTotal     float64                 `json:"userTotal"`
	AgentTotal    float64                 `json:"agentTotal"`
	LastUsedAt    float64                 `json:"lastUsedAt"`
	ByAgent       OrderedMap[float64]     `json:"byAgent"`
	ByAgentDetail OrderedMap[SkillDetail] `json:"byAgentDetail"`
}

// SkillCountsResult is querySkillCounts output.
type SkillCountsResult struct {
	Counts *OrderedMap[*SkillCount]
	Stale  float64
}

// SkillCounts mirrors querySkillCounts (object keys keep insertion order).
func SkillCounts(db *sql.DB) (SkillCountsResult, error) {
	rows, err := db.Query(`SELECT skill_name, agent, COUNT(*) AS count,
           SUM(user_invoked) AS user_count, SUM(agent_invoked) AS agent_count, MAX(used_at) AS last_used_at
    FROM skill_uses GROUP BY skill_name, agent`)
	if err != nil {
		return SkillCountsResult{}, err
	}
	counts := &OrderedMap[*SkillCount]{}
	for rows.Next() {
		var name, agent string
		var n, u, a, last sql.NullFloat64
		if err := rows.Scan(&name, &agent, &n, &u, &a, &last); err != nil {
			rows.Close()
			return SkillCountsResult{}, err
		}
		name = strings.ToLower(name)
		if name == "" {
			continue
		}
		c, ok := counts.Get(name)
		if !ok {
			c = &SkillCount{}
			counts.Set(name, c)
		}
		c.ByAgent.Set(agent, n.Float64)
		c.ByAgentDetail.Set(agent, SkillDetail{n.Float64, u.Float64, a.Float64, last.Float64})
		c.Total += n.Float64
		c.UserTotal += u.Float64
		c.AgentTotal += a.Float64
		if last.Float64 > c.LastUsedAt {
			c.LastUsedAt = last.Float64
		}
	}
	rows.Close()
	var stale float64
	_ = db.QueryRow("SELECT COUNT(*) AS stale FROM sessions WHERE file_mtime = 0").Scan(&stale)
	return SkillCountsResult{Counts: counts, Stale: stale}, nil
}

// AgentCount is a stats bucket.
type AgentCount struct {
	Agent string  `json:"agent"`
	Count float64 `json:"count"`
}

// Stats mirrors getIndexStats; TaggedSessions/Tags are additive.
type Stats struct {
	Total          float64      `json:"total"`
	MessagesCount  float64      `json:"messagesCount"`
	ByAgent        []AgentCount `json:"byAgent"`
	SkillUses      float64      `json:"skillUses"`
	DistinctSkills float64      `json:"distinctSkills"`
	SchemaVersion  string       `json:"schemaVersion"`
	Rebuilding     bool         `json:"rebuilding"`
	SizeBytes      int64        `json:"sizeBytes"`
	DBPath         string       `json:"dbPath"`
	TaggedSessions *float64     `json:"taggedSessions,omitempty"`
}

// IndexStats mirrors getIndexStats.
func IndexStats(db *sql.DB, dbPath string) (Stats, error) {
	st := Stats{ByAgent: []AgentCount{}, DBPath: dbPath}
	rows, err := db.Query("SELECT agent, COUNT(*) AS count FROM sessions GROUP BY agent ORDER BY count DESC")
	if err != nil {
		return st, err
	}
	for rows.Next() {
		var a AgentCount
		if rows.Scan(&a.Agent, &a.Count) == nil {
			st.ByAgent = append(st.ByAgent, a)
			st.Total += a.Count
		}
	}
	rows.Close()
	_ = db.QueryRow("SELECT COUNT(*) AS cnt FROM messages").Scan(&st.MessagesCount)
	_ = db.QueryRow("SELECT COUNT(*) AS uses, COUNT(DISTINCT skill_name) AS skills FROM skill_uses").Scan(&st.SkillUses, &st.DistinctSkills)
	if dbPath != "" && dbPath != ":memory:" {
		if fi, err := os.Stat(dbPath); err == nil {
			st.SizeBytes = fi.Size()
		}
	}
	st.SchemaVersion = schema.MetaValue(db, "schema_version", schema.Version)
	st.Rebuilding = schema.IsRebuilding(db)
	var tagged float64
	if db.QueryRow("SELECT COUNT(DISTINCT session_key) FROM session_tags").Scan(&tagged) == nil && tagged > 0 {
		st.TaggedSessions = &tagged
	}
	return st, nil
}
