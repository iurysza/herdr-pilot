package query

import (
	"database/sql"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/iurysza/herdr-pilot/internal/schema"
)

// Bounds for inspect-session bounded read-only dialogue extraction.
const (
	DefaultInspectLimit        = 40
	MaxInspectLimit            = 100
	DefaultInspectMaxBytes     = 32 * 1024
	MinInspectMaxBytes         = 256
	MaxInspectMaxBytes         = 128 * 1024
	DefaultInspectMaxTurnBytes = 4 * 1024
	MinInspectMaxTurnBytes     = 128
	MaxInspectMaxTurnBytes     = 16 * 1024
	minInspectScanRows         = 500
)

// InspectOpts configure InspectSession.
type InspectOpts struct {
	ID           string
	Project      string
	Harness      string
	Limit        *float64
	MaxBytes     *float64
	MaxTurnBytes *float64
}

// InspectMessage is one sanitized user-facing dialogue turn.
type InspectMessage struct {
	Role string `json:"role"`
	Text string `json:"text"`
}

// InspectResult is the verified bounded session inspection payload.
type InspectResult struct {
	OK         bool             `json:"ok"`
	Messages   []InspectMessage `json:"messages"`
	Truncated  bool             `json:"truncated"`
	CanResume  bool             `json:"canResume"`
	ResumeArgv []string         `json:"resumeArgv,omitempty"`
	Cwd        string           `json:"cwd,omitempty"`
}

// InspectError is the structured fail-closed error payload.
type InspectError struct {
	OK    bool   `json:"ok"`
	Code  string `json:"code"`
	Error string `json:"error"`
}

// NormalizeInspectHarness validates and canonicalizes a harness name.
// Unknown, empty, or wildcard harnesses are rejected (fail closed).
func NormalizeInspectHarness(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "pi":
		return "pi", true
	case "claude", "claude-code":
		return "claude", true
	case "codex":
		return "codex", true
	case "agy", "antigravity":
		return "agy", true
	case "opencode":
		return "opencode", true
	case "cursor":
		return "cursor", true
	default:
		return "", false
	}
}

// ValidateInspectOpts validates request parameters before touching the DB.
func ValidateInspectOpts(o InspectOpts) (id, project, harness string, limit, maxBytes, maxTurnBytes int, verr *InspectError) {
	id = strings.TrimSpace(o.ID)
	if id == "" || hasControlChar(id) {
		return "", "", "", 0, 0, 0, &InspectError{Code: "INVALID_REQUEST", Error: "Missing or invalid --id parameter"}
	}
	project = strings.TrimSpace(o.Project)
	if project == "" || hasControlChar(project) {
		return "", "", "", 0, 0, 0, &InspectError{Code: "INVALID_REQUEST", Error: "Missing or invalid --project parameter"}
	}
	var ok bool
	harness, ok = NormalizeInspectHarness(o.Harness)
	if !ok {
		return "", "", "", 0, 0, 0, &InspectError{Code: "INVALID_REQUEST", Error: "Missing or unsupported --harness parameter"}
	}

	limit, verr = parsePositiveBound(o.Limit, "limit", DefaultInspectLimit, 1, MaxInspectLimit)
	if verr != nil {
		return "", "", "", 0, 0, 0, verr
	}
	maxBytes, verr = parsePositiveBound(o.MaxBytes, "max-bytes", DefaultInspectMaxBytes, MinInspectMaxBytes, MaxInspectMaxBytes)
	if verr != nil {
		return "", "", "", 0, 0, 0, verr
	}
	maxTurnBytes, verr = parsePositiveBound(o.MaxTurnBytes, "max-turn-bytes", DefaultInspectMaxTurnBytes, MinInspectMaxTurnBytes, MaxInspectMaxTurnBytes)
	if verr != nil {
		return "", "", "", 0, 0, 0, verr
	}
	if maxTurnBytes > maxBytes {
		maxTurnBytes = maxBytes
	}
	return id, project, harness, limit, maxBytes, maxTurnBytes, nil
}

func parsePositiveBound(p *float64, name string, def, lo, hi int) (int, *InspectError) {
	if p == nil {
		return def, nil
	}
	v := *p
	if math.IsNaN(v) || math.IsInf(v, 0) || v <= 0 {
		return 0, &InspectError{Code: "INVALID_REQUEST", Error: "Invalid --" + name + " parameter"}
	}
	n := int(math.Floor(v))
	if n < lo {
		n = lo
	}
	if n > hi {
		n = hi
	}
	return n, nil
}

// InspectSession verifies session identity and trusted project ownership, then
// returns bounded, redacted user-facing dialogue and validated resume metadata.
// Returns either *InspectResult or *InspectError (plus error only on DB failures).
func InspectSession(db *sql.DB, o InspectOpts) (any, error) {
	id, project, harness, limit, maxBytes, maxTurnBytes, verr := ValidateInspectOpts(o)
	if verr != nil {
		return verr, nil
	}
	if db == nil {
		return &InspectError{Code: "NOT_FOUND", Error: "Session index is unavailable"}, nil
	}
	if !schema.HasTable(db, "sessions") {
		return &InspectError{Code: "NOT_FOUND", Error: "Session index is not initialized"}, nil
	}

	// Fetch up to 2 rows so ambiguous (harness, id) identities fail closed.
	rows, err := db.Query(`SELECT `+stripAlias(sessCols)+` FROM sessions
		WHERE agent = ? AND (id = ? OR key = ? OR key = ?)
		LIMIT 2`, harness, id, id, harness+":"+id)
	if err != nil {
		return nil, err
	}
	var matched []Row
	for rows.Next() {
		var r Row
		if err := rows.Scan(r.sessDest()...); err != nil {
			rows.Close()
			return nil, err
		}
		matched = append(matched, r)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()

	if len(matched) == 0 {
		return &InspectError{Code: "NOT_FOUND", Error: "Session not found"}, nil
	}
	if len(matched) > 1 {
		return &InspectError{Code: "AMBIGUOUS_IDENTITY", Error: "Session identity is ambiguous"}, nil
	}
	sess := matched[0]

	// Project ownership MUST be verified strictly via trusted session_tags.
	// Never trust sessions.project or infer ownership from sessions.cwd.
	if errResp, err := verifyTrustedProjectTag(db, sess.Key, project); err != nil {
		return nil, err
	} else if errResp != nil {
		return errResp, nil
	}

	messages, truncated, err := loadBoundedDialogue(db, sess.Key, limit, maxBytes, maxTurnBytes)
	if err != nil {
		return nil, err
	}

	safeCwd, cwdOK := SafeInspectCwd(sess.Cwd)
	canResume, argv := InspectResumeMetadata(sess.Agent, sess.ID, sess.Path, sess.IsSubagent != 0)
	if !cwdOK {
		canResume = false
		argv = nil
	}

	return &InspectResult{
		OK:         true,
		Messages:   messages,
		Truncated:  truncated,
		CanResume:  canResume,
		ResumeArgv: argv,
		Cwd:        safeCwd,
	}, nil
}

func verifyTrustedProjectTag(db *sql.DB, sessionKey, wantProject string) (*InspectError, error) {
	if !schema.HasTable(db, "session_tags") {
		return &InspectError{Code: "FORBIDDEN", Error: "Session is not verified for requested project"}, nil
	}
	rows, err := db.Query(`SELECT DISTINCT v FROM session_tags WHERE session_key = ? AND k = 'project' ORDER BY v`, sessionKey)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var projects []string
	for rows.Next() {
		var v string
		if err := rows.Scan(&v); err != nil {
			return nil, err
		}
		v = strings.TrimSpace(v)
		if v != "" {
			projects = append(projects, v)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(projects) == 0 {
		return &InspectError{Code: "FORBIDDEN", Error: "Session is not verified for requested project"}, nil
	}
	if len(projects) > 1 {
		return &InspectError{Code: "AMBIGUOUS_IDENTITY", Error: "Session has ambiguous project ownership"}, nil
	}
	if projects[0] != wantProject {
		return &InspectError{Code: "FORBIDDEN", Error: "Session is not verified for requested project"}, nil
	}
	return nil, nil
}

func loadBoundedDialogue(db *sql.DB, sessionKey string, limit, maxBytes, maxTurnBytes int) ([]InspectMessage, bool, error) {
	if !schema.HasTable(db, "messages") {
		return []InspectMessage{}, false, nil
	}
	rows, err := db.Query(`SELECT role, text FROM messages
		WHERE session_key = ? AND role IN ('user', 'assistant')
		ORDER BY msg_idx DESC`, sessionKey)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()

	maxScan := limit * 10
	if maxScan < minInspectScanRows {
		maxScan = minInspectScanRows
	}

	keptRev := make([]InspectMessage, 0, limit)
	totalBytes := 0
	truncated := false
	scanned := 0

	for rows.Next() {
		scanned++
		if scanned > maxScan {
			truncated = true
			break
		}
		var role, rawText string
		if err := rows.Scan(&role, &rawText); err != nil {
			return nil, false, err
		}
		if role != "user" && role != "assistant" {
			continue
		}
		clean := SanitizeDialogueText(rawText)
		if clean == "" {
			continue
		}
		if len(keptRev) >= limit {
			truncated = true
			break
		}
		bounded, wasCut := TruncateUTF8Bytes(clean, maxTurnBytes)
		if len(keptRev) == 0 {
			if len(bounded) > maxBytes {
				bounded, _ = TruncateUTF8Bytes(bounded, maxBytes)
				wasCut = true
			}
			if wasCut {
				truncated = true
			}
			keptRev = append(keptRev, InspectMessage{Role: role, Text: bounded})
			totalBytes += len(bounded)
			continue
		}
		if totalBytes+len(bounded) > maxBytes {
			truncated = true
			break
		}
		if wasCut {
			truncated = true
		}
		keptRev = append(keptRev, InspectMessage{Role: role, Text: bounded})
		totalBytes += len(bounded)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}

	// Reverse to chronological order (oldest -> newest).
	for i, j := 0, len(keptRev)-1; i < j; i, j = i+1, j-1 {
		keptRev[i], keptRev[j] = keptRev[j], keptRev[i]
	}
	return keptRev, truncated, nil
}

// InspectResumeMetadata builds validated resume argv metadata for supported
// harnesses. It never executes anything and fails closed when identity, path,
// or harness preconditions are not met.
func InspectResumeMetadata(agent, id, file string, isSubagent bool) (bool, []string) {
	if isSubagent {
		return false, nil
	}
	harness, ok := NormalizeInspectHarness(agent)
	if !ok {
		return false, nil
	}
	id = strings.TrimSpace(id)
	file = strings.TrimSpace(file)

	switch harness {
	case "pi":
		if file == "" || !isSafeAbsolutePath(file) {
			return false, nil
		}
		clean := filepath.Clean(file)
		if !strings.HasSuffix(strings.ToLower(clean), ".jsonl") {
			return false, nil
		}
		if !isExistingRegularFile(clean) {
			return false, nil
		}
		return true, []string{"pi", "--session", clean}
	case "claude":
		if !isSafeSessionID(id) || !optionalFileValid(file) {
			return false, nil
		}
		return true, []string{"claude", "--resume", id}
	case "codex":
		if !isSafeSessionID(id) || !optionalFileValid(file) {
			return false, nil
		}
		return true, []string{"codex", "resume", id}
	case "agy":
		if !isSafeSessionID(id) || !optionalFileValid(file) {
			return false, nil
		}
		return true, []string{"agy", "--resume", id}
	case "opencode":
		if !isSafeSessionID(id) || !optionalFileValid(file) {
			return false, nil
		}
		return true, []string{"opencode", "-s", id}
	case "cursor":
		if !isSafeSessionID(id) || !optionalFileValid(file) {
			return false, nil
		}
		return true, []string{"agent", "--resume", id}
	default:
		return false, nil
	}
}

func optionalFileValid(file string) bool {
	if file == "" {
		return true
	}
	if !isSafeAbsolutePath(file) {
		return false
	}
	return isExistingRegularFile(filepath.Clean(file))
}

// SafeInspectCwd validates and normalizes a session cwd. An empty cwd is
// accepted (omitted in JSON); a non-empty invalid/relative/control-char cwd
// returns ("", false) so callers fail closed.
func SafeInspectCwd(raw string) (string, bool) {
	norm := NormalizeCwd(strings.TrimSpace(raw))
	if norm == "" {
		return "", true
	}
	if !isSafeAbsolutePath(norm) {
		return "", false
	}
	return filepath.Clean(norm), true
}

func hasControlChar(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

var safeSessionIDRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$`)

func isSafeSessionID(id string) bool {
	if id == "" || strings.Contains(id, "..") {
		return false
	}
	return safeSessionIDRe.MatchString(id)
}

func isSafeAbsolutePath(p string) bool {
	if p == "" || len(p) > 4096 || hasControlChar(p) || strings.HasPrefix(p, "-") {
		return false
	}
	if !filepath.IsAbs(p) {
		return false
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == ".." {
			return false
		}
	}
	return true
}

func isExistingRegularFile(p string) bool {
	st, err := os.Stat(p)
	return err == nil && st.Mode().IsRegular()
}

// Reasoning, tool, and internal harness wrapper tag names stripped from
// user-facing dialogue. Outer containers are listed first.
var strippedBlockTags = []string{
	"antml:thinking",
	"antml:function_calls",
	"antml:invoke",
	"thinking",
	"think",
	"thought",
	"reasoning",
	"scratchpad",
	"function_calls",
	"function_call",
	"function_result",
	"function_response",
	"tool_calls",
	"tool_call",
	"tool_use",
	"tool_result",
	"tool_output",
	"invoke",
	"system-reminder",
}

type tagStripPair struct {
	closed   *regexp.Regexp
	unclosed *regexp.Regexp
}

var (
	blockTagStripper []tagStripPair
	multiBlankRe     = regexp.MustCompile(`\n{3,}`)

	// Secret redaction regexes (PEM keys, provider tokens, auth headers, URL
	// credentials, sshpass/-i, and key-value/JSON credential fields).
	pemClosedRe   = regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	pemUnclosedRe = regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*$`)
	secretTokenRe = regexp.MustCompile(
		`\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b` +
			`|\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}\b` +
			`|\bgithub_pat_[A-Za-z0-9_]{20,}\b` +
			`|\bglpat-[A-Za-z0-9_-]{20,}\b` +
			`|\bnpm_[A-Za-z0-9]{30,}\b` +
			`|\bxox[abprs]-[A-Za-z0-9-]{10,}\b` +
			`|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b` +
			`|\bAIza[0-9A-Za-z_-]{35}\b` +
			`|\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b`,
	)
	authHeaderRe = regexp.MustCompile(`(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}`)
	urlCredsRe   = regexp.MustCompile(`(?i)\b(https?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?|amqp|ftp)://([^/\s:@]+):([^/\s@]+)@`)
	sshpassRe    = regexp.MustCompile(`(?i)\bsshpass\s+-p\s*(?:'[^']*'|"[^"]*"|\S+)`)
	sshKeyFlagRe = regexp.MustCompile(`(?i)(^|\s)-i\s+\S+\.pem\b`)

	// Key-value secrets: handles KEY=val, KEY="val", "key": "val", key: val.
	kvSecretRe = regexp.MustCompile(
		`(?i)(["']?[A-Za-z0-9_.-]*(?:password|passwd|api[_-]?key|apikey|secret(?:[_-]?key)?|client[_-]?secret|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|signing[_-]?key|encryption[_-]?key|session[_-]?token|bearer[_-]?token)["']?\s*[=:]\s*)(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s,;'"` + "`" + `}\])]{4,}))`,
	)
	kvTokenRe = regexp.MustCompile(
		`(?i)(["']?(?:[A-Za-z0-9_.-]*[_-])?token["']?\s*[=:]\s*)(?:"([^"\r\n]{8,})"|'([^'\r\n]{8,})'|([A-Za-z0-9_./+~-]{8,}))`,
	)
)

func init() {
	blockTagStripper = make([]tagStripPair, 0, len(strippedBlockTags))
	for _, tag := range strippedBlockTags {
		esc := regexp.QuoteMeta(tag)
		blockTagStripper = append(blockTagStripper, tagStripPair{
			closed:   regexp.MustCompile(`(?is)<` + esc + `(?:\s[^>]*)?>.*?</` + esc + `\s*>`),
			unclosed: regexp.MustCompile(`(?is)<` + esc + `(?:\s[^>]*)?>.*$`),
		})
	}
}

var excludedJSONTypes = map[string]bool{
	"thinking":             true,
	"redacted_thinking":    true,
	"reasoning":            true,
	"tool_use":             true,
	"tool_call":            true,
	"toolCall":             true,
	"tool_result":          true,
	"toolResult":           true,
	"function_call":        true,
	"function_call_output": true,
}

var excludedJSONRoles = map[string]bool{
	"tool":       true,
	"toolResult": true,
	"tool_result": true,
	"system":     true,
}

func isRawToolOrReasoningJSON(s string) bool {
	if len(s) < 2 || s[0] != '{' || s[len(s)-1] != '}' {
		return false
	}
	var env struct {
		Type string `json:"type"`
		Role string `json:"role"`
	}
	if json.Unmarshal([]byte(s), &env) != nil {
		return false
	}
	return excludedJSONTypes[env.Type] || excludedJSONRoles[env.Role]
}

// SanitizeDialogueText removes reasoning/tool/internal markup and redacts
// secrets from a dialogue turn. Returns "" when nothing user-facing remains.
func SanitizeDialogueText(raw string) string {
	s := strings.ReplaceAll(raw, "\r\n", "\n")
	for _, pair := range blockTagStripper {
		s = pair.closed.ReplaceAllString(s, "")
		s = pair.unclosed.ReplaceAllString(s, "")
	}
	s = strings.TrimSpace(s)
	if s == "" || isRawToolOrReasoningJSON(s) {
		return ""
	}
	s = RedactSecrets(s)
	s = multiBlankRe.ReplaceAllString(s, "\n\n")
	return strings.TrimSpace(s)
}

var benignSecretValues = map[string]bool{
	"true":       true,
	"false":      true,
	"null":       true,
	"none":       true,
	"empty":      true,
	"[redacted]": true,
	"<redacted>": true,
	"redacted":   true,
}

func isBenignSecretValue(v string) bool {
	s := strings.ToLower(strings.TrimSpace(v))
	if benignSecretValues[s] {
		return true
	}
	return strings.HasPrefix(s, "[redacted") || strings.HasPrefix(s, "<redacted")
}

func redactKV(re *regexp.Regexp, s string) string {
	return re.ReplaceAllStringFunc(s, func(match string) string {
		sub := re.FindStringSubmatch(match)
		if len(sub) < 5 {
			return match
		}
		prefix := sub[1]
		switch {
		case sub[2] != "":
			if isBenignSecretValue(sub[2]) {
				return match
			}
			return prefix + `"[REDACTED]"`
		case sub[3] != "":
			if isBenignSecretValue(sub[3]) {
				return match
			}
			return prefix + `'[REDACTED]'`
		case sub[4] != "":
			if isBenignSecretValue(sub[4]) {
				return match
			}
			return prefix + `[REDACTED]`
		default:
			return match
		}
	})
}

// RedactSecrets masks private keys, tokens, credentials, and secret key-value
// pairs while preserving surrounding user-facing text.
func RedactSecrets(s string) string {
	s = pemClosedRe.ReplaceAllString(s, "[REDACTED]")
	s = pemUnclosedRe.ReplaceAllString(s, "[REDACTED]")
	s = secretTokenRe.ReplaceAllString(s, "[REDACTED]")
	s = authHeaderRe.ReplaceAllString(s, "$1 [REDACTED]")
	s = urlCredsRe.ReplaceAllString(s, "$1://$2:[REDACTED]@")
	s = sshpassRe.ReplaceAllString(s, "sshpass -p [REDACTED]")
	s = sshKeyFlagRe.ReplaceAllString(s, "${1}-i [REDACTED]")
	s = redactKV(kvSecretRe, s)
	s = redactKV(kvTokenRe, s)
	return s
}

// TruncateUTF8Bytes truncates s to at most maxBytes UTF-8 bytes without
// splitting a multi-byte rune, appending "…" when truncated.
func TruncateUTF8Bytes(s string, maxBytes int) (string, bool) {
	if maxBytes <= 0 {
		return "", len(s) > 0
	}
	if len(s) <= maxBytes {
		return s, false
	}
	const ellipsis = "…"
	if maxBytes <= len(ellipsis) {
		cut := maxBytes
		for cut > 0 && !utf8.RuneStart(s[cut]) {
			cut--
		}
		return s[:cut], true
	}
	cut := maxBytes - len(ellipsis)
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	trimmed := strings.TrimRight(s[:cut], " \t\n\r")
	if trimmed == "" {
		trimmed = s[:cut]
	}
	return trimmed + ellipsis, true
}
