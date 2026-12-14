package query

import (
	"database/sql"
	"math"
	"time"

	"github.com/iurysza/herdr-pilot/internal/jsutil"
)

// ReadOpts mirror queryReadSession options. Nil pointers mean "not given".
type ReadOpts struct {
	Session      string
	Around       *float64
	Window       *float64
	From         *float64
	Limit        *float64
	Head         *float64
	Tail         *float64
	Role         string
	MaxTurnChars *float64
	MaxChars     *float64
}

// ReadMessage is one turn.
type ReadMessage struct {
	MsgIdx        float64    `json:"msgIdx"`
	Role          string     `json:"role"`
	Ts            float64    `json:"ts"`
	Text          jsutil.U16 `json:"text"`
	Truncated     bool       `json:"truncated"`
	OriginalChars int        `json:"originalChars"`
	IsAnchor      bool       `json:"isAnchor"`
}

// ReadSession is the session header.
type ReadSession struct {
	Key          string   `json:"key"`
	ID           string   `json:"id"`
	Agent        string   `json:"agent"`
	Title        string   `json:"title"`
	Cwd          string   `json:"cwd"`
	Project      string   `json:"project"`
	Branch       string   `json:"branch"`
	Model        string   `json:"model"`
	File         string   `json:"file,omitempty"`
	UpdatedAt    float64  `json:"updatedAt"`
	MessageCount float64  `json:"messageCount"`
	IsSubagent   bool     `json:"isSubagent"`
	ParentKey    *string  `json:"parentKey"`
	ResumeArgv   []string `json:"resumeArgv"`
	Tags         Tags     `json:"tags,omitempty"`
}

// Range is the returned msg_idx span.
type Range struct {
	StartIdx float64 `json:"startIdx"`
	EndIdx   float64 `json:"endIdx"`
}

// ReadResult is the read payload (ok=true).
type ReadResult struct {
	OK            bool          `json:"ok"`
	Ms            float64       `json:"ms"`
	Session       ReadSession   `json:"session"`
	TotalMessages float64       `json:"totalMessages"`
	Range         Range         `json:"range"`
	HasBefore     bool          `json:"hasBefore"`
	HasAfter      bool          `json:"hasAfter"`
	PrevFrom      float64       `json:"prevFrom"`
	NextFrom      float64       `json:"nextFrom"`
	Truncated     bool          `json:"truncated"`
	TotalChars    int           `json:"totalChars"`
	Messages      []ReadMessage `json:"messages"`
}

// ReadError is the read failure payload.
type ReadError struct {
	OK    bool   `json:"ok"`
	Code  string `json:"code"`
	Error string `json:"error"`
}

// jsFloor mirrors Math.floor(Number(x)) with NaN passthrough.
func jsFloor(p *float64) float64 { return math.Floor(*p) }

func clampF(v, lo, hi float64) float64 {
	// Math.max(lo, Math.min(hi, v)) — NaN propagates like JS.
	if math.IsNaN(v) {
		return v
	}
	return math.Max(lo, math.Min(hi, v))
}

func orDefault(p *float64, def float64) float64 {
	if p == nil || *p == 0 || math.IsNaN(*p) {
		return def
	}
	return *p
}

var ellipsisU = jsutil.ToU16("…")

// Read mirrors queryReadSession. Returns either *ReadResult or *ReadError.
func Read(db *sql.DB, o ReadOpts) (any, error) {
	t0 := time.Now()
	ref := jsutil.Trim(o.Session)
	if ref == "" {
		return &ReadError{Code: "INVALID_REQUEST", Error: "Missing --session parameter"}, nil
	}
	// Divergence from Node: a non-numeric window flag is an invalid request
	// (exit 2). Node binds NaN and fails with "datatype mismatch" (exit 1).
	for _, p := range []*float64{o.Around, o.Window, o.From, o.Limit, o.Head, o.Tail} {
		if p != nil && math.IsNaN(*p) {
			return &ReadError{Code: "INVALID_REQUEST", Error: "Invalid numeric parameter"}, nil
		}
	}
	var r Row
	err := db.QueryRow(`SELECT `+stripAlias(sessCols)+` FROM sessions
    WHERE key = ? OR id = ? OR path = ?
    ORDER BY updated_at DESC
    LIMIT 1`, ref, ref, ref).Scan(r.sessDest()...)
	if err == sql.ErrNoRows {
		return &ReadError{Code: "NOT_FOUND", Error: "Session not found: " + ref}, nil
	}
	if err != nil {
		return nil, err
	}

	role := "all"
	if o.Role == "user" || o.Role == "assistant" {
		role = o.Role
	}
	roleCond := ""
	var roleParams []any
	if role != "all" {
		roleCond = " AND role = ?"
		roleParams = []any{role}
	}

	var cnt float64
	var minIdx, maxIdx sql.NullFloat64
	if err := db.QueryRow(`SELECT COUNT(*) AS cnt, MIN(msg_idx) AS min_idx, MAX(msg_idx) AS max_idx FROM messages WHERE session_key = ?`+roleCond,
		append([]any{r.Key}, roleParams...)...).Scan(&cnt, &minIdx, &maxIdx); err != nil {
		return nil, err
	}
	maxAvail := -1.0
	if maxIdx.Valid {
		maxAvail = maxIdx.Float64
	}
	minAvail := 0.0
	if minIdx.Valid {
		minAvail = minIdx.Float64
	}

	win := 3.0
	if o.Window != nil {
		win = jsFloor(o.Window)
	}
	win = clampF(win, 0, 20)
	limit := 12.0
	if o.Limit != nil {
		limit = jsFloor(o.Limit)
	}
	limit = clampF(limit, 1, 40)
	maxTurn := int(math.Max(100, orDefault(o.MaxTurnChars, 2000)))
	anchorCap := maxTurn
	if anchorCap < 4000 {
		anchorCap = 4000
	}
	maxChars := int(math.Max(200, orDefault(o.MaxChars, 12000)))
	var anchor *float64
	if o.Around != nil {
		a := jsFloor(o.Around)
		anchor = &a
	}

	const cols = `SELECT msg_idx, role, ts, text FROM messages WHERE session_key = ?`
	var q string
	var args []any
	reverse := false
	switch {
	case o.Around != nil:
		lo := math.Max(0, *anchor-win)
		q = cols + ` AND msg_idx BETWEEN ? AND ?` + roleCond + ` ORDER BY msg_idx ASC`
		args = append([]any{r.Key, lo, *anchor + win}, roleParams...)
	case o.Tail != nil:
		q = cols + roleCond + ` ORDER BY msg_idx DESC LIMIT ?`
		args = append(append([]any{r.Key}, roleParams...), clampF(jsFloor(o.Tail), 1, 40))
		reverse = true
	case o.Head != nil:
		q = cols + roleCond + ` ORDER BY msg_idx ASC LIMIT ?`
		args = append(append([]any{r.Key}, roleParams...), clampF(jsFloor(o.Head), 1, 40))
	default:
		from := 0.0
		if o.From != nil {
			from = math.Max(0, jsFloor(o.From))
		}
		q = cols + ` AND msg_idx >= ?` + roleCond + ` ORDER BY msg_idx ASC LIMIT ?`
		args = append(append([]any{r.Key, from}, roleParams...), limit)
	}
	rows, err := db.Query(q, args...)
	if err != nil {
		return nil, err
	}
	var formatted []ReadMessage
	for rows.Next() {
		var m ReadMessage
		var text string
		if err := rows.Scan(&m.MsgIdx, &m.Role, &m.Ts, &text); err != nil {
			rows.Close()
			return nil, err
		}
		raw := jsutil.ToU16(text)
		m.IsAnchor = anchor != nil && m.MsgIdx == *anchor
		capN := maxTurn
		if m.IsAnchor {
			capN = anchorCap
		}
		m.OriginalChars = len(raw)
		if len(raw) > capN {
			m.Truncated = true
			m.Text = jsutil.Concat(jsutil.U16TrimEnd(raw.Slice(0, capN-1)), ellipsisU)
		} else {
			m.Text = raw
		}
		formatted = append(formatted, m)
	}
	rows.Close()
	if reverse {
		for i, j := 0, len(formatted)-1; i < j; i, j = i+1, j-1 {
			formatted[i], formatted[j] = formatted[j], formatted[i]
		}
	}

	cut := func(m *ReadMessage) {
		n := maxChars - 1
		if n < 40 {
			n = 40
		}
		m.Text = jsutil.Concat(m.Text.Slice(0, n), ellipsisU)
		m.Truncated = true
	}

	total := 0
	truncated := false
	kept := []ReadMessage{}
	aPos := -1
	if anchor != nil {
		for i := range formatted {
			if formatted[i].IsAnchor {
				aPos = i
				break
			}
		}
	}
	if aPos >= 0 {
		chosen := map[int]bool{aPos: true}
		total = len(formatted[aPos].Text)
		if total > maxChars {
			cut(&formatted[aPos])
			total = len(formatted[aPos].Text)
			truncated = true
		}
		left, right := aPos-1, aPos+1
		for left >= 0 || right < len(formatted) {
			progressed := false
			if right < len(formatted) {
				if l := len(formatted[right].Text); total+l <= maxChars {
					chosen[right] = true
					total += l
					progressed = true
				} else {
					truncated = true
				}
				right++
			}
			if left >= 0 {
				if l := len(formatted[left].Text); total+l <= maxChars {
					chosen[left] = true
					total += l
					progressed = true
				} else {
					truncated = true
				}
				left--
			}
			if !progressed && truncated {
				break
			}
		}
		for i := range formatted {
			if chosen[i] {
				kept = append(kept, formatted[i])
			}
		}
	} else {
		for i := range formatted {
			m := formatted[i]
			if len(kept) > 0 && total+len(m.Text) > maxChars {
				truncated = true
				break
			}
			if len(kept) == 0 && len(m.Text) > maxChars {
				cut(&m)
				truncated = true
			}
			kept = append(kept, m)
			total += len(m.Text)
		}
	}

	startIdx, endIdx := 0.0, -1.0
	if len(kept) > 0 {
		startIdx = kept[0].MsgIdx
		endIdx = kept[len(kept)-1].MsgIdx
	}
	hasBefore := len(kept) > 0 && startIdx > minAvail
	hasAfter := len(kept) > 0 && endIdx < maxAvail
	prevFrom := 0.0
	if hasBefore {
		prevFrom = math.Max(0, startIdx-limit)
	}
	mc := r.MessageCount
	if mc == 0 {
		mc = cnt
	}
	tags := LoadTags(db, []string{r.Key})[r.Key]
	if tags == nil {
		tags = Tags{}
	}
	return &ReadResult{
		OK: true, Ms: elapsedMs(t0),
		Session: ReadSession{
			Key: r.Key, ID: r.ID, Agent: r.Agent, Title: titleOrID(r.Title, r.ID), Cwd: r.Cwd,
			Project: r.Project, Branch: r.Branch, Model: r.Model, File: r.Path, UpdatedAt: r.UpdatedAt,
			MessageCount: mc, IsSubagent: r.IsSubagent != 0, ParentKey: nullIfEmpty(r.ParentKey),
			ResumeArgv: ResumeArgv(r.Agent, r.ID, r.Path), Tags: tags,
		},
		TotalMessages: cnt, Range: Range{startIdx, endIdx}, HasBefore: hasBefore, HasAfter: hasAfter,
		PrevFrom: prevFrom, NextFrom: endIdx + 1, Truncated: truncated, TotalChars: total, Messages: kept,
	}, nil
}

func stripAlias(cols string) string {
	out := make([]byte, 0, len(cols))
	for i := 0; i < len(cols); i++ {
		if cols[i] == 's' && i+1 < len(cols) && cols[i+1] == '.' && (i == 0 || cols[i-1] == ' ' || cols[i-1] == '\n') {
			i++
			continue
		}
		out = append(out, cols[i])
	}
	return string(out)
}
