// Package extract implements zero-allocation streaming JSONL scanning,
// per-harness session extraction across all 6 harnesses (pi, claude, codex,
// cursor, agy, opencode), skill usage detection, and parallel SQLite v4 sync.
package extract

// Limits mirrored from mod/pilot/session-index.mjs.
const (
	MaxTurnChars   = 65_536
	MaxLineBytes   = 16 * 1024 * 1024
	StreamBufBytes = 64 * 1024
)

// Candidate describes one discovered session source before parsing.
type Candidate struct {
	Key         string
	Agent       string
	ID          string
	File        string
	ParentKey   string
	IsSubagent  int
	ProjectSlug string
	Mtime       int64
	Size        int64
	UpdatedAt   int64

	AgyRow      *AgyRow
	CodexRow    *CodexRow
	OpencodeRow *OpencodeRow
}

// AgyRow holds metadata discovered from Antigravity's conversation_summaries.db.
type AgyRow struct {
	ConversationID   string
	Title            string
	Preview          string
	StepCount        int64
	LastModifiedTime string
	WorkspaceURIs    string
}

// CodexRow holds metadata discovered from Codex's state_5.sqlite threads table.
type CodexRow struct {
	ID               string
	RolloutPath      string
	Title            string
	FirstUserMessage string
	Preview          string
	Cwd              string
	GitBranch        string
	Model            string
	UpdatedMs        int64
}

// OpencodeRow holds metadata discovered from OpenCode's opencode.db session_v2 table.
type OpencodeRow struct {
	ID          string
	Title       string
	Slug        string
	Directory   string
	Model       string
	TimeUpdated int64
}

// Message is one indexed user or assistant turn.
type Message struct {
	MsgIdx int
	Role   string
	Ts     int64
	Text   string
}

// SkillUse is one deduplicated skill invocation record for a session.
type SkillUse struct {
	Name  string
	User  int
	Agent int
}

// Record is the parsed session ready for v4 SQLite upsert.
type Record struct {
	Key                   string
	Agent                 string
	ID                    string
	Path                  string
	Cwd                   string
	Project               string
	Branch                string
	Model                 string
	Title                 string
	Preview               string
	Meta                  string
	ParentKey             string
	IsSubagent            int
	MessageCount          int
	UserMessageCount      int
	AssistantMessageCount int
	CreatedAt             int64
	UpdatedAt             int64
	Mtime                 int64
	Size                  int64
	Messages              []Message
	Skills                []SkillUse
}
