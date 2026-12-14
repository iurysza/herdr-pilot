package query

import (
	"os"
	"strings"
	"testing"

	"github.com/iurysza/herdr-pilot/internal/schema"
)

// BenchmarkSearchRealDB runs against PILOT_BENCH_DB (a temp copy of a real index).
func BenchmarkSearchRealDB(b *testing.B) {
	p := os.Getenv("PILOT_BENCH_DB")
	if p == "" {
		b.Skip("PILOT_BENCH_DB not set")
	}
	db, err := schema.OpenReadOnly(p)
	if err != nil {
		b.Fatal(err)
	}
	defer db.Close()
	qs := []string{"herdr", "pilot daemon", "sqlite fts5", "worktree rebase", "inbox question",
		"memory leak", "agents2 pin", "golden parity", "tags jsonl", "thoughtbox", "neon", "compaction"}
	if env := os.Getenv("PILOT_BENCH_QUERIES"); env != "" {
		qs = strings.Split(env, "|")
	}
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		if _, err := Search(db, qs[i%len(qs)], SearchOpts{Limit: 20, Group: true}); err != nil {
			b.Fatal(err)
		}
	}
}
