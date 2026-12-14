package extract

import (
	"bufio"
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/iurysza/herdr-pilot/internal/jsutil"
	"github.com/iurysza/herdr-pilot/internal/query"
)

var (
	readerPool = sync.Pool{
		New: func() any {
			return bufio.NewReaderSize(nil, StreamBufBytes)
		},
	}
	htmlTagRe  = regexp.MustCompile(`</?[A-Za-z][^>\n]*>`)
	isoSpaceRe = regexp.MustCompile(`^(\d{4}-\d\d-\d\d)[` + jsutil.JSSpaceClass + `]+`)
)

// ScanJSONL streams filePath line by line using a pooled 64 KB bufio.Reader.
//
// When skipPrefix is non-nil it is called on the first fragment of every line
// BEFORE buffering any remaining chunks of a long line. Multi-megabyte lines
// (such as Pi toolResult screenshots/base64) that match skipPrefix are drained
// with zero heap allocation.
//
// Lines larger than MaxLineBytes (16 MiB) are skipped cleanly, matching Node's
// forEachJsonlLine. The slice passed to onLine is reused across iterations and
// must not be retained past the callback.
func ScanJSONL(filePath string, skipPrefix func(head []byte) bool, onLine func(line []byte)) error {
	f, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer f.Close()
	return ScanJSONLReader(f, skipPrefix, onLine)
}

// ScanJSONLReader streams r line by line with the same zero-alloc prefix skip
// semantics as ScanJSONL.
func ScanJSONLReader(r io.Reader, skipPrefix func(head []byte) bool, onLine func(line []byte)) error {
	br := readerPool.Get().(*bufio.Reader)
	br.Reset(r)
	defer func() {
		br.Reset(nil)
		readerPool.Put(br)
	}()

	var scratch []byte
	for {
		frag, err := br.ReadSlice('\n')
		if err == nil || errors.Is(err, io.EOF) {
			line := trimLineNL(frag)
			if len(line) > 0 && (skipPrefix == nil || !skipPrefix(line)) {
				onLine(line)
			}
			if errors.Is(err, io.EOF) {
				return nil
			}
			continue
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			return err
		}

		// Line exceeds 64 KB. Check prefix before copying anything.
		if skipPrefix != nil && skipPrefix(frag) {
			if derr := drainLine(br); derr != nil {
				if errors.Is(derr, io.EOF) {
					return nil
				}
				return derr
			}
			continue
		}

		scratch = append(scratch[:0], frag...)
		oversized := len(scratch) > MaxLineBytes
		for {
			more, merr := br.ReadSlice('\n')
			if !oversized {
				if len(scratch)+len(more) > MaxLineBytes {
					oversized = true
					scratch = scratch[:0]
				} else {
					scratch = append(scratch, more...)
				}
			}
			if merr == nil || errors.Is(merr, io.EOF) {
				if !oversized {
					line := trimLineNL(scratch)
					if len(line) > 0 {
						onLine(line)
					}
				}
				if cap(scratch) > 512*1024 {
					scratch = nil
				}
				if errors.Is(merr, io.EOF) {
					return nil
				}
				break
			}
			if !errors.Is(merr, bufio.ErrBufferFull) {
				return merr
			}
		}
	}
}

func trimLineNL(b []byte) []byte {
	if n := len(b); n > 0 && b[n-1] == '\n' {
		b = b[:n-1]
	}
	return b
}

func drainLine(br *bufio.Reader) error {
	for {
		_, err := br.ReadSlice('\n')
		if !errors.Is(err, bufio.ErrBufferFull) {
			return err
		}
	}
}

// skipNonObject skips any line whose first byte is not '{'.
func skipNonObject(head []byte) bool {
	return len(head) == 0 || head[0] != '{'
}

// ParseTimestampRaw parses polymorphic JSON timestamps: RFC3339 strings,
// SQLite "YYYY-MM-DD HH:MM:SS" strings, epoch seconds, or epoch milliseconds.
func ParseTimestampRaw(raw json.RawMessage) int64 {
	b := bytes.TrimSpace(raw)
	if len(b) == 0 || bytes.Equal(b, []byte("null")) {
		return 0
	}
	if b[0] == '"' {
		var s string
		if err := json.Unmarshal(b, &s); err != nil {
			return 0
		}
		return ParseTimestampString(s)
	}
	var f float64
	if err := json.Unmarshal(b, &f); err != nil {
		return 0
	}
	return normalizeEpochMs(f)
}

// ParseTimestampString mirrors Node's parseTimestampMs for string inputs.
func ParseTimestampString(raw string) int64 {
	s := jsutil.Trim(raw)
	if s == "" {
		return 0
	}
	if ms := query.ParseTimestampMs(s); ms != 0 {
		return int64(ms)
	}
	iso := isoSpaceRe.ReplaceAllString(s, "${1}T")
	for _, layout := range []string{
		"2006-01-02T15:04:05.999999999-0700",
		"2006-01-02T15:04-0700",
		time.RFC1123,
		time.RFC1123Z,
		time.RFC822,
		time.RFC822Z,
	} {
		if t, err := time.Parse(layout, iso); err == nil {
			return t.UnixMilli()
		}
	}
	return 0
}

// ParseTimestampAny parses a timestamp scanned from an external SQLite DB.
func ParseTimestampAny(v any) int64 {
	switch x := v.(type) {
	case nil:
		return 0
	case int64:
		return normalizeEpochMs(float64(x))
	case int:
		return normalizeEpochMs(float64(x))
	case float64:
		return normalizeEpochMs(x)
	case string:
		return ParseTimestampString(x)
	case []byte:
		return ParseTimestampString(string(x))
	case time.Time:
		return x.UnixMilli()
	default:
		return 0
	}
}

func normalizeEpochMs(n float64) int64 {
	if math.IsNaN(n) || math.IsInf(n, 0) {
		return 0
	}
	if n < 1e12 {
		return int64(n * 1000)
	}
	return int64(n)
}

// ExtractTextBlock extracts text from polymorphic content (string | Block[]).
// Mirrors extractTextBlock in mod/pilot/session-index.mjs.
func ExtractTextBlock(raw json.RawMessage) string {
	b := bytes.TrimSpace(raw)
	if len(b) == 0 || bytes.Equal(b, []byte("null")) {
		return ""
	}
	if b[0] == '"' {
		var s string
		if err := json.Unmarshal(b, &s); err != nil {
			return ""
		}
		return s
	}
	if b[0] != '[' {
		return ""
	}
	var items []json.RawMessage
	if err := json.Unmarshal(b, &items); err != nil {
		return ""
	}
	var parts []string
	for _, it := range items {
		tb := bytes.TrimSpace(it)
		if len(tb) == 0 || bytes.Equal(tb, []byte("null")) {
			continue
		}
		if tb[0] == '"' {
			var s string
			if err := json.Unmarshal(tb, &s); err == nil {
				parts = append(parts, s)
			}
			continue
		}
		if tb[0] == '{' {
			var blk struct {
				Type string  `json:"type"`
				Text *string `json:"text"`
			}
			if err := json.Unmarshal(tb, &blk); err == nil && blk.Text != nil {
				if blk.Type == "text" || blk.Type == "output_text" || blk.Type == "input_text" {
					parts = append(parts, *blk.Text)
				}
			}
		}
	}
	return jsutil.Trim(strings.Join(parts, "\n"))
}

// CleanLine strips simple HTML/XML tags, finds the first non-empty line with
// collapsed whitespace, and clamps to max UTF-16 code units with an ellipsis.
// Mirrors cleanLine(text, max) in mod/pilot/session-index.mjs.
func CleanLine(text string, max int) string {
	if text == "" {
		return ""
	}
	if max <= 0 {
		max = 96
	}
	stripped := htmlTagRe.ReplaceAllString(text, " ")
	for _, raw := range strings.Split(stripped, "\n") {
		raw = strings.TrimSuffix(raw, "\r")
		s := jsutil.Trim(jsutil.CollapseSpace(raw))
		if s == "" {
			continue
		}
		if len(s) <= max {
			// Byte length >= UTF-16 code unit count for all valid UTF-8,
			// so s is guaranteed to fit without UTF-16 conversion.
			return s
		}
		u := jsutil.ToU16(s)
		if len(u) <= max {
			return s
		}
		cut := jsutil.U16TrimEnd(u.Slice(0, max-1))
		return cut.String() + "…"
	}
	return ""
}

// NormalizeTurnText normalizes CRLF, trims JS whitespace, and caps at
// MaxTurnChars (65,536) UTF-16 code units.
func NormalizeTurnText(text string) string {
	if text == "" {
		return ""
	}
	if strings.Contains(text, "\r\n") {
		text = strings.ReplaceAll(text, "\r\n", "\n")
	}
	s := jsutil.Trim(text)
	if s == "" {
		return ""
	}
	if len(s) <= MaxTurnChars {
		return s
	}
	return jsutil.SliceStr(s, MaxTurnChars)
}

// FileURIToPath converts a file:// URI to a filesystem path (matching decodeURI).
func FileURIToPath(uri string) string {
	if !strings.HasPrefix(uri, "file://") {
		return uri
	}
	rest := uri[7:]
	decoded, err := url.PathUnescape(rest)
	if err != nil {
		return rest
	}
	return decoded
}

// BaseName mirrors model.js baseName.
func BaseName(p string) string {
	if p == "" {
		return ""
	}
	s := strings.TrimRight(p, "/")
	if idx := strings.LastIndexByte(s, '/'); idx >= 0 {
		return s[idx+1:]
	}
	return s
}

// DeriveProject mirrors deriveProject(cwd, fallbackSlug) in session-index.mjs.
func DeriveProject(cwd, fallbackSlug string) string {
	norm := query.NormalizeCwd(cwd)
	if norm != "" {
		return BaseName(norm)
	}
	if fallbackSlug == "" {
		return ""
	}
	cleaned := strings.Trim(fallbackSlug, "-")
	parts := strings.Split(cleaned, "-")
	last := ""
	for _, p := range parts {
		if p != "" {
			last = p
		}
	}
	if last != "" {
		return last
	}
	return cleaned
}

func joinNonEmpty(sep string, parts ...string) string {
	var nonEmpty []string
	for _, p := range parts {
		if p != "" {
			nonEmpty = append(nonEmpty, p)
		}
	}
	return strings.Join(nonEmpty, sep)
}

func formatInt(n int) string { return strconv.Itoa(n) }

// OpenExternalSQLite opens an external harness SQLite DB in query-only mode.
// Uses normal open + PRAGMA query_only=ON (matching Node's openExternalSqlite)
// because WAL-mode databases without an active -shm file fail under ?mode=ro.
// Falls back to ?mode=ro&immutable=1 if the directory is read-only.
func OpenExternalSQLite(dbPath string) (*sql.DB, error) {
	if _, err := os.Stat(dbPath); err != nil {
		return nil, nil
	}
	esc := (&url.URL{Path: dbPath}).EscapedPath()
	db, err := sql.Open("sqlite3", "file:"+esc)
	if err == nil {
		db.SetMaxOpenConns(1)
		if _, perr := db.Exec(`PRAGMA busy_timeout = 2000; PRAGMA query_only = ON;`); perr == nil {
			return db, nil
		}
		db.Close()
	}
	db, err = sql.Open("sqlite3", "file:"+esc+"?mode=ro&immutable=1")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if _, perr := db.Exec(`PRAGMA busy_timeout = 2000;`); perr != nil {
		db.Close()
		return nil, perr
	}
	return db, nil
}
