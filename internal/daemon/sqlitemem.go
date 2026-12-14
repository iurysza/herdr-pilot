package daemon

/*
// Resolved against the SQLite amalgamation that mattn/go-sqlite3 links in.
extern long long sqlite3_memory_used(void);
extern int sqlite3_release_memory(int);
*/
import "C"

// sqliteMemUsed is SQLite's own allocator high-water-free current usage.
func sqliteMemUsed() int64 { return int64(C.sqlite3_memory_used()) }

// sqliteReleaseMemory asks SQLite to free up to n bytes of page cache.
func sqliteReleaseMemory(n int) { C.sqlite3_release_memory(C.int(n)) }
