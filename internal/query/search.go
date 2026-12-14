package query

import (
	"database/sql"
	"math"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/iurysza/herdr-pilot/internal/jsutil"
	"github.com/iurysza/herdr-pilot/internal/schema"
)

// SearchOpts are querySearchSessions options.
type SearchOpts struct {
	Filter
	Sort           string
	Group          bool
	Role           string
	Limit          float64
	MessageLimit   float64
	MaxChars       float64
	ExcludeSession []string
}

// ParsedQuery is the echoed parse.
type ParsedQuery struct {
	Text    string  `json:"text"`
	Filters Filters `json:"filters"`
}

// MessageHit is a grouped message hit.
type MessageHit struct {
	SessionKey   string          `json:"sessionKey"`
	SessionID    string          `json:"sessionId"`
	Agent        string          `json:"agent"`
	SessionTitle string          `json:"sessionTitle"`
	Cwd          string          `json:"cwd"`
	Project      string          `json:"project"`
	Branch       string          `json:"branch"`
	File         string          `json:"file,omitempty"`
	MsgIdx       float64         `json:"msgIdx"`
	Role         string          `json:"role"`
	Ts           float64         `json:"ts"`
	Snippet      jsutil.U16      `json:"snippet"`
	Highlights   []HighlightSpan `json:"highlights"`
	IsSubagent   bool            `json:"isSubagent"`
	ParentKey    *string         `json:"parentKey"`
	Score        float64         `json:"score"`
	Tags         Tags            `json:"tags,omitempty"`
}

// SearchResult is the search payload.
type SearchResult struct {
	Ms                   float64          `json:"ms"`
	Query                string           `json:"query"`
	ParsedQuery          ParsedQuery      `json:"parsedQuery"`
	Sort                 string           `json:"sort"`
	MatchMode            string           `json:"matchMode"`
	RelaxedFrom          *string          `json:"relaxedFrom"`
	Indexing             bool             `json:"indexing"`
	Remaining            float64          `json:"remaining"`
	Truncated            bool             `json:"truncated"`
	HiddenExcluded       int              `json:"hiddenExcluded"`
	TotalSessionsMatched float64          `json:"totalSessionsMatched"`
	Sessions             []SessionSummary `json:"sessions"`
	Messages             *[]MessageHit    `json:"messages,omitempty"`
}

func sessionHitChars(s *SessionSummary) int {
	t := jsutil.Len(s.Title)
	b := len(s.Snippet)
	if b == 0 {
		b = jsutil.Len(s.Preview)
	}
	return t + b + 120
}

func messageHitChars(m *MessageHit) int {
	return jsutil.Len(m.SessionTitle) + len(m.Snippet) + 120
}

func applyMaxCharsBudget(ss []SessionSummary, ms []MessageHit, maxChars float64) ([]SessionSummary, []MessageHit, bool) {
	if !(maxChars > 0) {
		return ss, ms, false
	}
	used := 0.0
	truncated := false
	ks := []SessionSummary{}
	for i := range ss {
		c := float64(sessionHitChars(&ss[i]))
		if len(ks) > 0 && used+c > maxChars {
			truncated = true
			break
		}
		ks = append(ks, ss[i])
		used += c
	}
	km := []MessageHit{}
	for i := range ms {
		c := float64(messageHitChars(&ms[i]))
		if len(km) > 0 && used+c > maxChars {
			truncated = true
			break
		}
		km = append(km, ms[i])
		used += c
	}
	return ks, km, truncated
}

func makeSnippet(text string, terms []Term, substring bool) Snippet {
	return HighlightTerms(text, terms, 240, substring)
}

const msgSelect = `SELECT ` + sessCols + `,
       m.rowid AS msg_rowid, m.msg_idx, m.role, m.ts`

func scanRows(rows *sql.Rows, withMsg, withText, withRank bool) ([]Row, error) {
	defer rows.Close()
	var out []Row
	for rows.Next() {
		var r Row
		dest := r.sessDest()
		var text sql.NullString
		if withMsg {
			dest = append(dest, &r.MsgRowid, &r.MsgIdx, &r.Role, &r.Ts)
		}
		if withText {
			dest = append(dest, &text)
		}
		if withRank {
			dest = append(dest, &r.Rank)
		}
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		if text.Valid {
			s := text.String
			r.Text = &s
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// queryRows runs a query and swallows errors like Node's try/catch (bad FTS syntax).
func queryRows(db *sql.DB, q string, args []any, withMsg, withText, withRank bool) []Row {
	rows, err := db.Query(q, args...)
	if err != nil {
		return nil
	}
	out, err := scanRows(rows, withMsg, withText, withRank)
	if err != nil {
		return nil
	}
	return out
}

type sessEntry struct {
	row          Row
	bestMsgRowid sql.NullInt64
	bestMsgText  *string
	matchedIdx   *float64
	matchedRole  *string
	bestMsgTs    float64
	matchCount   int
	score        float64
	base         float64 // best pre-coverage score (relaxed mode)
	mask         uint32  // union of matched quorum terms (relaxed mode)
}

type rawHit struct {
	row   Row
	rowid sql.NullInt64
	text  *string
	ts    float64
	score float64
}

func orFloat(a, b float64) float64 {
	if a != 0 && !math.IsNaN(a) {
		return a
	}
	return b
}

// Search mirrors querySearchSessions.
func Search(db *sql.DB, query string, o SearchOpts) (SearchResult, error) {
	t0 := time.Now()
	parsed := ParseSearchQuery(query)
	sortMode := "best"
	if o.Sort == "newest" {
		sortMode = "newest"
	}
	subagents := "demote"
	if o.Subagents == "include" || o.Subagents == "exclude" {
		subagents = o.Subagents
	}
	limit := clampLimit(o.Limit, 1, 100, 20)
	messageLimit := clampLimit(o.MessageLimit, 1, 100, 20)
	ex := NewExcludeSet(o.ExcludeSession)

	eff := Filter{After: o.After, Before: o.Before, Subagents: subagents}
	eff.Agent = "all"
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
	// Tag filters are conjunctive: flags plus inline tag:k=v operators.
	eff.Tags = append(append([]TagFilter{}, o.Tags...), parsed.Filters.Tags...)
	role := parsed.Filters.Role
	if o.Role != "" && o.Role != "all" {
		role = o.Role
	}
	if role == "" {
		role = "all"
	}
	now := Now()

	indexing := schema.IsRebuilding(db)
	remaining := 0.0
	if indexing {
		remaining = remainingCount(db)
	}
	res := SearchResult{
		Query: query, ParsedQuery: ParsedQuery{Text: parsed.Text, Filters: parsed.Filters},
		Sort: sortMode, Indexing: indexing, Remaining: remaining,
	}

	if len(parsed.Terms) == 0 {
		lr, err := List(db, ListOpts{Filter: eff, Limit: float64(limit), ExcludeSession: o.ExcludeSession})
		if err != nil {
			return res, err
		}
		ss, _, tr := applyMaxCharsBudget(lr.Sessions, nil, o.MaxChars)
		res.MatchMode = "recent"
		res.Truncated = tr
		res.HiddenExcluded = lr.HiddenExcluded
		res.TotalSessionsMatched = lr.Total
		res.Sessions = ss
		if o.Group {
			res.Messages = &[]MessageHit{}
		}
		res.Ms = elapsedMs(t0)
		return res, nil
	}

	base := buildSessionWhere(eff, "s", now)
	roleFilter := role == "user" || role == "assistant"

	runSessFts := func(expr string) []Row {
		sc := append([]string{"sessions_fts MATCH ?"}, base.conds...)
		sp := append([]any{expr}, base.params...)
		so := "rank ASC, s.updated_at DESC"
		if sortMode == "newest" {
			so = "s.updated_at DESC"
		}
		return queryRows(db, `SELECT `+sessCols+`,
                 bm25(sessions_fts, 4.0, 2.0, 0.5, 1.5, 1.0) AS rank
          FROM sessions_fts f
          JOIN sessions s ON s.rowid = f.rowid
          WHERE `+strings.Join(sc, " AND ")+`
          ORDER BY `+so+`
          LIMIT 120`, sp, false, false, true)
	}

	runFts := func(expr string, withText bool) ([]Row, []Row) {
		if expr == "" {
			return nil, nil
		}
		conds := append([]string{"messages_fts MATCH ?"}, base.conds...)
		params := append([]any{expr}, base.params...)
		if roleFilter {
			conds = append(conds, "m.role = ?")
			params = append(params, role)
		}
		order := "rank ASC, m.ts DESC"
		if sortMode == "newest" {
			order = "m.ts DESC, s.updated_at DESC"
		}
		// The sessions_fts query is independent of the messages_fts one;
		// run it on a second pooled connection (the daemon read pool has 4).
		var sessRows []Row
		var wg sync.WaitGroup
		if role == "all" {
			wg.Add(1)
			go func() {
				defer wg.Done()
				sessRows = runSessFts(expr)
			}()
		}
		textCol := ""
		if withText {
			textCol = ", m.text"
		}
		var msgRows []Row
		if withText && len(conds) == 1 && sortMode == "best" {
			// Unfiltered relaxed pass: let FTS5 pick the top rows by rank
			// before the joins (sorting every OR match after the join costs
			// 10x more on broad queries).
			msgRows = queryRows(db, msgSelect+textCol+`, f.rank AS rank
        FROM (SELECT rowid, rank FROM messages_fts WHERE messages_fts MATCH ? ORDER BY rank LIMIT 250) f
        JOIN messages m ON m.rowid = f.rowid
        JOIN sessions s ON s.key = m.session_key
        ORDER BY f.rank ASC, m.ts DESC`, params, true, withText, true)
		} else {
			msgRows = queryRows(db, msgSelect+textCol+`,
               bm25(messages_fts) AS rank
        FROM messages_fts f
        JOIN messages m ON m.rowid = f.rowid
        JOIN sessions s ON s.key = m.session_key
        WHERE `+strings.Join(conds, " AND ")+`
        ORDER BY `+order+`
        LIMIT 250`, params, true, withText, true)
		}
		wg.Wait()
		return msgRows, sessRows
	}

	matchMode := "fts_and"
	var relaxedFrom *string
	substring := false
	// Stopwords never reach FTS, title boosts or highlights.
	content := ContentTerms(parsed.Terms)
	hlTerms := content
	var qr *quorum
	nonExact := 0
	for _, t := range content {
		if !t.Exact {
			nonExact++
		}
	}
	// Natural-language queries (>= 3 content terms) rarely have every word in
	// one message, so the strict AND hits are merged with a relaxed OR pass
	// (run concurrently) and ranked by distinct-term coverage.
	nl := nonExact >= 3 && sortMode == "best"
	andExpr := BuildFtsMatch(content, "and")
	var msgRows, sessRows, om, os []Row
	if nl {
		var wg sync.WaitGroup
		wg.Add(1)
		go func() {
			defer wg.Done()
			om, os = runFts(BuildFtsMatch(relaxedTerms(content), "or"), true)
		}()
		msgRows, sessRows = runFts(andExpr, false)
		wg.Wait()
	} else {
		msgRows, sessRows = runFts(andExpr, false)
		if len(msgRows) == 0 && len(sessRows) == 0 && nonExact >= 2 {
			om, os = runFts(BuildFtsMatch(relaxedTerms(content), "or"), true)
		}
	}

	if len(om) > 0 || len(os) > 0 {
		if len(msgRows) == 0 && len(sessRows) == 0 {
			msgRows, sessRows = om, os
			matchMode = "fts_or"
			and := "and"
			relaxedFrom = &and
		} else {
			for i := range msgRows {
				msgRows[i].AllTerms = true
			}
			for i := range sessRows {
				sessRows[i].AllTerms = true
			}
			msgRows = mergeRows(msgRows, om, func(r *Row) string { return strconv.FormatInt(r.MsgRowid.Int64, 10) })
			sessRows = mergeRows(sessRows, os, func(r *Row) string { return r.Key })
			matchMode = "fts_quorum"
		}
		q := buildQuorum(content)
		qr = &q
		hlTerms = make([]Term, len(content))
		for i, t := range content {
			hlTerms[i] = stemTerm(t)
		}
	}

	var longTerms []Term
	for _, t := range content {
		if jsutil.Len(t.Text) >= 3 {
			longTerms = append(longTerms, t)
		}
	}
	if len(msgRows) == 0 && len(sessRows) == 0 && len(longTerms) > 0 {
		substring = true
		quoted := make([]string, len(longTerms))
		for i, t := range longTerms {
			quoted[i] = `"` + strings.ReplaceAll(t.Text, `"`, " ") + `"`
		}
		tris := []string{strings.Join(quoted, " AND ")}
		if len(longTerms) > 1 {
			tris = append(tris, strings.Join(quoted, " OR "))
		}
		so := "rank ASC, s.updated_at DESC"
		if sortMode == "newest" {
			so = "s.updated_at DESC"
		}
		for _, tri := range tris {
			conds := append([]string{"sessions_trigram MATCH ?"}, base.conds...)
			params := append([]any{tri}, base.params...)
			tr := queryRows(db, `SELECT `+sessCols+`,
                 bm25(sessions_trigram) AS rank
          FROM sessions_trigram f
          JOIN sessions s ON s.rowid = f.rowid
          WHERE `+strings.Join(conds, " AND ")+`
          ORDER BY `+so+`
          LIMIT 100`, params, false, false, true)
			if len(tr) > 0 {
				sessRows = tr
				matchMode = "trigram"
				break
			}
		}
	}

	if len(msgRows) == 0 && len(sessRows) == 0 && len(longTerms) > 0 {
		substring = true
		// JS sort is stable: first longest term wins ties.
		longest := longTerms[0].Text
		for _, t := range longTerms[1:] {
			if jsutil.Len(t.Text) > jsutil.Len(longest) {
				longest = t.Text
			}
		}
		longest = strings.ToLower(longest)
		needles := make([]string, len(longTerms))
		for i, t := range longTerms {
			needles[i] = strings.ToLower(t.Text)
		}
		conds := append([]string{}, base.conds...)
		params := append([]any{}, base.params...)
		if roleFilter {
			conds = append(conds, "m.role = ?")
			params = append(params, role)
		}
		w := ""
		if len(conds) > 0 {
			w = "WHERE " + strings.Join(conds, " AND ")
		}
		recent := queryRows(db, msgSelect+`, m.text
      FROM (
        SELECT rowid, session_key, msg_idx, role, ts, text
        FROM messages
        ORDER BY ts DESC
        LIMIT 2000
      ) m
      JOIN sessions s ON s.key = m.session_key
      `+w, params, true, true, false)
		var matched []Row
		for _, r := range recent {
			low := strings.ToLower(*r.Text)
			if !strings.Contains(low, longest) {
				continue
			}
			ok := true
			for _, n := range needles {
				if !strings.Contains(low, n) {
					ok = false
					break
				}
			}
			if ok {
				r.Rank = -1.0
				matched = append(matched, r)
			}
		}
		if len(matched) > 0 {
			msgRows = matched
			matchMode = "substring"
		}
	}

	score := func(negBm25, updatedAt float64, titleMatched, isSub bool) float64 {
		ageDays := math.Max(0, (now-updatedAt)/dayMs)
		boost := 1 + 0.25*math.Exp(-ageDays/30)
		s := math.Max(0.1, negBm25) * boost
		if titleMatched {
			s += 2.0
		}
		if isSub && subagents == "demote" {
			s -= 0.5
		}
		return s
	}
	titleCache := map[string]bool{}
	lowerTerms := make([]string, len(hlTerms))
	for i, t := range hlTerms {
		lowerTerms[i] = strings.ToLower(t.Text)
	}
	hasTitleHit := func(key, title string) bool {
		if v, ok := titleCache[key]; ok {
			return v
		}
		low := strings.ToLower(title)
		hit := false
		for _, t := range lowerTerms {
			if strings.Contains(low, t) {
				hit = true
				break
			}
		}
		titleCache[key] = hit
		return hit
	}
	negRank := func(r float64) float64 {
		if r == 0 {
			return 1 // -Number(r.rank || -1)
		}
		return -r
	}

	sessionMap := map[string]*sessEntry{}
	var order []string
	excluded := map[string]bool{}
	var rawHits []rawHit

	for _, r := range sessRows {
		if ex.has(&r) {
			excluded[r.Key] = true
			continue
		}
		tm := hasTitleHit(r.Key, r.Title)
		if _, ok := sessionMap[r.Key]; !ok {
			order = append(order, r.Key)
		}
		sc := score(negRank(r.Rank), r.UpdatedAt, tm, r.IsSubagent != 0)
		var mk uint32
		if qr != nil {
			if r.AllTerms {
				mk = qr.full()
			} else {
				mk = qr.mask(r.Title + " " + r.Project + " " + r.Cwd + " " + r.Branch + " " + r.Preview)
			}
			sc0 := sc
			sc *= qr.mul(mk)
			sessionMap[r.Key] = &sessEntry{row: r, matchCount: 1, score: sc, base: sc0, mask: mk}
			continue
		}
		sessionMap[r.Key] = &sessEntry{row: r, matchCount: 1, score: sc}
	}
	for _, r := range msgRows {
		if ex.has(&r) {
			excluded[r.Key] = true
			continue
		}
		tm := hasTitleHit(r.Key, r.Title)
		ms := score(negRank(r.Rank), orFloat(r.Ts, r.UpdatedAt), tm, r.IsSubagent != 0)
		base := ms
		var mk uint32
		if qr != nil {
			if r.AllTerms {
				mk = qr.full()
			} else if r.Text != nil {
				mk = qr.mask(*r.Text)
			}
			ms *= qr.mul(mk)
		}
		if o.Group {
			rawHits = append(rawHits, rawHit{row: r, rowid: r.MsgRowid, text: r.Text, ts: orFloat(r.Ts, r.UpdatedAt), score: ms})
		}
		idx := r.MsgIdx
		rl := r.Role
		cur := sessionMap[r.Key]
		if cur == nil {
			order = append(order, r.Key)
			sessionMap[r.Key] = &sessEntry{row: r, bestMsgRowid: r.MsgRowid, bestMsgText: r.Text, matchedIdx: &idx, matchedRole: &rl, bestMsgTs: r.Ts, matchCount: 1, score: ms, base: base, mask: mk}
			continue
		}
		cur.matchCount++
		cur.mask |= mk
		if base > cur.base {
			cur.base = base
		}
		var better bool
		if sortMode == "newest" {
			better = r.Ts > cur.bestMsgTs
		} else {
			better = cur.matchedIdx == nil || ms > cur.score
		}
		if better {
			cur.bestMsgRowid = r.MsgRowid
			cur.bestMsgText = r.Text
			cur.matchedIdx = &idx
			cur.matchedRole = &rl
			cur.bestMsgTs = r.Ts
			if ms > cur.score {
				cur.score = ms
			}
		}
	}

	all := make([]*sessEntry, len(order))
	for i, k := range order {
		all[i] = sessionMap[k]
		// Relaxed mode: a session's coverage is the union of its hits, so
		// terms spread across messages still count toward the quorum.
		if qr != nil {
			if s := all[i].base * qr.mul(all[i].mask); s > all[i].score {
				all[i].score = s
			}
		}
	}
	if sortMode == "newest" {
		sort.SliceStable(all, func(i, j int) bool { return all[i].row.UpdatedAt > all[j].row.UpdatedAt })
	} else {
		sort.SliceStable(all, func(i, j int) bool {
			if all[i].score != all[j].score {
				return all[i].score > all[j].score
			}
			return all[i].row.UpdatedAt > all[j].row.UpdatedAt
		})
	}
	res.TotalSessionsMatched = float64(len(all))
	win := all
	if len(win) > limit {
		win = win[:limit]
	}

	var winMsgs []rawHit
	if o.Group {
		if sortMode == "newest" {
			sort.SliceStable(rawHits, func(i, j int) bool { return rawHits[i].ts > rawHits[j].ts })
		} else {
			sort.SliceStable(rawHits, func(i, j int) bool {
				if rawHits[i].score != rawHits[j].score {
					return rawHits[i].score > rawHits[j].score
				}
				return rawHits[i].ts > rawHits[j].ts
			})
		}
		per := map[string]int{}
		for _, h := range rawHits {
			if per[h.row.Key] >= 3 {
				continue
			}
			per[h.row.Key]++
			winMsgs = append(winMsgs, h)
			if len(winMsgs) >= messageLimit {
				break
			}
		}
	}

	need := map[int64]bool{}
	for _, e := range win {
		if e.bestMsgRowid.Valid && e.bestMsgText == nil {
			need[e.bestMsgRowid.Int64] = true
		}
	}
	for _, h := range winMsgs {
		if h.rowid.Valid && h.text == nil {
			need[h.rowid.Int64] = true
		}
	}
	textBy := map[int64]string{}
	if len(need) > 0 {
		args := make([]any, 0, len(need))
		for id := range need {
			args = append(args, id)
		}
		ph := strings.TrimSuffix(strings.Repeat("?,", len(args)), ",")
		if rows, err := db.Query(`SELECT rowid, text FROM messages WHERE rowid IN (`+ph+`)`, args...); err == nil {
			for rows.Next() {
				var id int64
				var t string
				if rows.Scan(&id, &t) == nil {
					textBy[id] = t
				}
			}
			rows.Close()
		}
	}

	top := make([]SessionSummary, 0, len(win))
	for _, e := range win {
		th := HighlightTerms(e.row.Title, hlTerms, 180, substring)
		var body string
		switch {
		case e.bestMsgText != nil:
			body = *e.bestMsgText
		case e.bestMsgRowid.Valid && hasKey(textBy, e.bestMsgRowid.Int64):
			body = textBy[e.bestMsgRowid.Int64]
		default:
			body = e.row.Preview // never null in the DB (NOT NULL DEFAULT '')
		}
		sn := makeSnippet(body, hlTerms, substring)
		s := summaryFromRow(&e.row)
		if th.Hit && len(th.Snippet) > 0 {
			s.TitleSnippet = th.Snippet
			s.TitleHighlights = nonNil(th.Highlights)
		}
		if len(sn.Snippet) > 0 {
			s.Snippet = sn.Snippet
			h := nonNil(sn.Highlights)
			s.SnippetHighlights = &h
		}
		s.MatchedMsgIdx = e.matchedIdx
		s.MatchedRole = e.matchedRole
		mc := e.matchCount
		s.MatchCount = &mc
		sc := jsutil.ToFixed(e.score, 4)
		s.Score = &sc
		top = append(top, s)
	}

	msgs := make([]MessageHit, 0, len(winMsgs))
	for _, h := range winMsgs {
		r := h.row
		body := ""
		if h.text != nil {
			body = *h.text
		} else if h.rowid.Valid {
			body = textBy[h.rowid.Int64]
		}
		sn := makeSnippet(body, hlTerms, substring)
		msgs = append(msgs, MessageHit{
			SessionKey: r.Key, SessionID: r.ID, Agent: r.Agent, SessionTitle: titleOrID(r.Title, r.ID),
			Cwd: r.Cwd, Project: r.Project, Branch: r.Branch, File: r.Path, MsgIdx: r.MsgIdx, Role: r.Role,
			Ts: h.ts, Snippet: sn.Snippet, Highlights: nonNil(sn.Highlights), IsSubagent: r.IsSubagent != 0,
			ParentKey: nullIfEmpty(r.ParentKey), Score: jsutil.ToFixed(h.score, 4),
		})
	}
	// One tag lookup for both session and message hits.
	if len(top) > 0 || len(msgs) > 0 {
		keys := make([]string, 0, len(top)+len(msgs))
		seen := make(map[string]bool, len(top)+len(msgs))
		for i := range top {
			if !seen[top[i].Key] {
				seen[top[i].Key] = true
				keys = append(keys, top[i].Key)
			}
		}
		for i := range msgs {
			if !seen[msgs[i].SessionKey] {
				seen[msgs[i].SessionKey] = true
				keys = append(keys, msgs[i].SessionKey)
			}
		}
		tags := LoadTags(db, keys)
		for i := range top {
			top[i].Tags = tags[top[i].Key]
		}
		for i := range msgs {
			msgs[i].Tags = tags[msgs[i].SessionKey]
		}
	}

	ss, mm, tr := applyMaxCharsBudget(top, msgs, o.MaxChars)
	res.MatchMode = matchMode
	res.RelaxedFrom = relaxedFrom
	res.Truncated = tr
	res.HiddenExcluded = len(excluded)
	res.Sessions = ss
	if o.Group {
		res.Messages = &mm
	}
	res.Ms = elapsedMs(t0)
	return res, nil
}

// mergeRows appends b rows not already in a (by id).
func mergeRows(a, b []Row, id func(*Row) string) []Row {
	seen := make(map[string]bool, len(a))
	for i := range a {
		seen[id(&a[i])] = true
	}
	for i := range b {
		if !seen[id(&b[i])] {
			a = append(a, b[i])
		}
	}
	return a
}

func hasKey(m map[int64]string, k int64) bool { _, ok := m[k]; return ok }

func nonNil(h []HighlightSpan) []HighlightSpan {
	if h == nil {
		return []HighlightSpan{}
	}
	return h
}
