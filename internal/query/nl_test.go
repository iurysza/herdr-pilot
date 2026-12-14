package query

import (
	"strings"
	"testing"
)

func texts(ts []Term) string {
	out := make([]string, len(ts))
	for i, t := range ts {
		out[i] = t.Text
	}
	return strings.Join(out, " ")
}

func TestContentTermsStripsStopwords(t *testing.T) {
	cases := []struct{ q, want string }{
		{"Agent that worked on my workflow setup video", "Agent worked workflow setup video"},
		{"agent infra", "agent infra"},   // soft words are never stripped
		{"the on my", "the on my"},       // all stopwords: keep raw tokens
		{`"on my" setup`, "on my setup"}, // quoted phrase stays
		{"how we fixed mojibake in pilot", "fixed mojibake pilot"},
		{"in-place", "in-place"}, // identifiers are not stopwords
	}
	for _, c := range cases {
		got := texts(ContentTerms(ParseSearchQuery(c.q).Terms))
		if got != c.want {
			t.Errorf("%q: got %q want %q", c.q, got, c.want)
		}
	}
}

func TestBuildFtsMatchShortTokensNoPrefix(t *testing.T) {
	got := BuildFtsMatch([]Term{{Text: "on"}, {Text: "go"}, {Text: "video"}}, "or")
	if got != `"on" OR "go" OR "video"*` {
		t.Fatalf("got %s", got)
	}
}

func TestStemAndRelaxedTerms(t *testing.T) {
	content := ContentTerms(ParseSearchQuery("Agent that worked on my workflow setup video").Terms)
	if got := texts(relaxedTerms(content)); got != "workflow setup video" {
		t.Fatalf("relaxed: %q", got)
	}
	for in, want := range map[string]string{"worked": "work", "working": "work", "videos": "video", "class": "class", "used": "used", "fixed": "fixed", "rendered": "render"} {
		if got := stemTerm(Term{Text: in}).Text; got != want {
			t.Errorf("stem %s: %s want %s", in, got, want)
		}
	}
}

func TestQuorumWordPrefix(t *testing.T) {
	q := buildQuorum([]Term{{Text: "on"}, {Text: "video"}})
	if m := q.mask("only one videos here"); m != 0b10 {
		t.Fatalf("mask %b: 'on' must not match inside one/only, 'video' must prefix-match videos", m)
	}
	if m := q.mask("click on the video"); m != 0b11 {
		t.Fatalf("mask %b", m)
	}
}

// Iury's report: filler words outranked the real topical session.
func TestNaturalLanguageQueryRanksTopicalSessionFirst(t *testing.T) {
	db := openTestDB(t)
	// Noise: short subagents full of stopwords and "one"/"only".
	addSession(t, db, "pi:n1", "pi", "n1", "researcher#1", "/r/media", 1000,
		"I found 13 accounts that fit the tier, only one was too big, that is all")
	addSession(t, db, "pi:n2", "pi", "n2", "researcher#2", "/r/content", 2000,
		"I found one real metrics set. Only one. That one is on X.")
	addSession(t, db, "pi:n3", "pi", "n3", "random agent", "/r/other", 3000,
		"the agent worked on it and that was it")
	// Target: workflow + setup + video spread over messages, no "agent".
	addSession(t, db, "pi:target", "pi", "target", "Brag lead", "/r/brag", 30*dayMs,
		"Record the workflow walkthrough for the brag reel",
		"The setup scene is ready",
		"Rendered the final video with music")

	res, err := Search(db, "Agent that worked on my workflow setup video", SearchOpts{Limit: 10, Group: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Sessions) == 0 || res.Sessions[0].Key != "pi:target" {
		keys := []string{}
		for _, s := range res.Sessions {
			keys = append(keys, s.Key)
		}
		t.Fatalf("want pi:target first, got %v (mode %s)", keys, res.MatchMode)
	}
	for _, s := range res.Sessions {
		if s.Key == "pi:n1" || s.Key == "pi:n2" {
			t.Fatalf("stopword-only noise session %s matched", s.Key)
		}
	}
	for _, m := range *res.Messages {
		low := strings.ToLower(m.Snippet.String())
		for _, bad := range []string{"«that»", "«one»", "«only»", "«on»", "«my»"} {
			if strings.Contains(low, bad) {
				t.Fatalf("stopword highlighted: %s", m.Snippet.String())
			}
		}
	}
}

func TestAllTermsHitBeatsPartialInQuorumMode(t *testing.T) {
	db := openTestDB(t)
	addSession(t, db, "pi:full", "pi", "full", "x", "/r/a", 10*dayMs, "the heap crash in neon ran out of memory")
	addSession(t, db, "pi:part", "pi", "part", "y", "/r/b", 1000, "neon neon neon")
	res, err := Search(db, "crash heap out of memory neon", SearchOpts{Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if res.MatchMode != "fts_quorum" || res.Sessions[0].Key != "pi:full" {
		t.Fatalf("mode %s first %s", res.MatchMode, res.Sessions[0].Key)
	}
}
