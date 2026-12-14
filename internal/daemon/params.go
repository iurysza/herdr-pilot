package daemon

import (
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"

	"github.com/iurysza/herdr-pilot/internal/jsutil"
	"github.com/iurysza/herdr-pilot/internal/query"
)

// params wraps a request's params object and reads values with the same
// loose JS semantics session-daemon.mjs relies on (Number(x), Boolean(x),
// `x ?? default`).
type params map[string]any

func decodeParams(raw json.RawMessage) params {
	p := params{}
	if len(raw) == 0 {
		return p
	}
	var m map[string]any
	dec := json.NewDecoder(strings.NewReader(string(raw)))
	dec.UseNumber()
	if dec.Decode(&m) != nil || m == nil {
		return p // non-object params behave like {} (Node: typeof check)
	}
	return params(m)
}

// present mirrors `v !== undefined && v !== null && v !== ""`.
func (p params) present(k string) bool {
	v, ok := p[k]
	if !ok || v == nil {
		return false
	}
	if s, ok := v.(string); ok && s == "" {
		return false
	}
	return true
}

// str mirrors String(v) for scalars; null/undefined/objects are "".
func (p params) str(k string) string {
	switch v := p[k].(type) {
	case string:
		return v
	case json.Number:
		return v.String()
	case bool:
		return strconv.FormatBool(v)
	}
	return ""
}

// num mirrors Number(v): nil when absent/null, NaN when not numeric.
func (p params) num(k string) *float64 {
	v, ok := p[k]
	if !ok || v == nil {
		return nil
	}
	var n float64
	switch x := v.(type) {
	case json.Number:
		f, err := x.Float64()
		if err != nil {
			f = math.NaN()
		}
		n = f
	case string:
		if f, ok := jsutil.Number(x); ok {
			n = f
		} else {
			n = math.NaN()
		}
	case bool:
		if x {
			n = 1
		}
	default:
		n = math.NaN()
	}
	return &n
}

// numPresent is num() but treats "" as absent (Node read: hasAround etc.).
func (p params) numPresent(k string) *float64 {
	if !p.present(k) {
		return nil
	}
	return p.num(k)
}

// numOr mirrors `Number(v) || def` (0 and NaN fall back).
func (p params) numOr(k string, def float64) float64 {
	n := p.num(k)
	if n == nil || *n == 0 || math.IsNaN(*n) {
		return def
	}
	return *n
}

// truthy mirrors Boolean(v).
func (p params) truthy(k string) bool {
	switch v := p[k].(type) {
	case bool:
		return v
	case string:
		return v != ""
	case json.Number:
		f, err := v.Float64()
		return err == nil && f != 0 && !math.IsNaN(f)
	case nil:
		return false
	}
	return true
}

// strList accepts a string or an array of strings.
func (p params) strList(k string) []string {
	switch v := p[k].(type) {
	case string:
		if v == "" {
			return nil
		}
		return []string{v}
	case []any:
		out := make([]string, 0, len(v))
		for _, x := range v {
			switch s := x.(type) {
			case string:
				if s != "" {
					out = append(out, s)
				}
			case json.Number:
				out = append(out, s.String())
			}
		}
		return out
	}
	return nil
}

// tagFilters reads `tag` and `tags` as "k=v", ["k=v", ...] or {k: v | [v]}.
func (p params) tagFilters() ([]query.TagFilter, error) {
	var out []query.TagFilter
	for _, key := range []string{"tag", "tags"} {
		v, ok := p[key]
		if !ok || v == nil {
			continue
		}
		switch x := v.(type) {
		case string, []any:
			for _, raw := range p.strList(key) {
				t, ok := query.ParseTag(raw)
				if !ok {
					return nil, fmt.Errorf("invalid %s %q (want k=v)", key, raw)
				}
				out = append(out, t)
			}
		case map[string]any:
			keys := make([]string, 0, len(x))
			for k := range x {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			for _, k := range keys {
				for _, val := range params(x).strList(k) {
					t, ok := query.ParseTag(k + "=" + val)
					if !ok {
						return nil, fmt.Errorf("invalid %s %q=%q", key, k, val)
					}
					out = append(out, t)
				}
			}
		default:
			return nil, fmt.Errorf("invalid %s: want k=v string, array or object", key)
		}
	}
	return out, nil
}

// filter builds the shared session filter (agent/project/cwd/days/...).
func (p params) filter(subDefault string) (query.Filter, error) {
	f := query.Filter{
		Agent:     p.str("agent"),
		Project:   p.str("project"),
		Cwd:       p.str("cwd"),
		After:     p.str("after"),
		Before:    p.str("before"),
		Branch:    p.str("branch"),
		Subagents: p.str("subagents"),
	}
	if f.Agent == "" {
		f.Agent = "all"
	}
	if f.Subagents == "" {
		f.Subagents = subDefault
	}
	// Node: `opts.days != null && Number(opts.days) > 0`.
	if d := p.num("days"); d != nil && *d > 0 {
		f.Days = d
	}
	tf, err := p.tagFilters()
	if err != nil {
		return f, err
	}
	f.Tags = tf
	return f, nil
}
