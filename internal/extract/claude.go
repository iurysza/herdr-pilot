package extract

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/iurysza/herdr-pilot/internal/jsutil"
	"github.com/iurysza/herdr-pilot/internal/query"
)

// DiscoverClaude discovers Claude Code JSONL transcripts under
// ~/.claude/projects/<dir>/<id>.jsonl, skipping agent-*.jsonl files.
func DiscoverClaude(home string) []Candidate {
	base := filepath.Join(home, ".claude", "projects")
	dirs, err := os.ReadDir(base)
	if err != nil {
		return nil
	}
	var out []Candidate
	for _, d := range dirs {
		fullDir := filepath.Join(base, d.Name())
		files, err := os.ReadDir(fullDir)
		if err != nil {
			continue
		}
		for _, f := range files {
			name := f.Name()
			if !strings.HasSuffix(name, ".jsonl") || strings.HasPrefix(name, "agent-") {
				continue
			}
			file := filepath.Join(fullDir, name)
			id := strings.TrimSuffix(name, ".jsonl")
			st, err := os.Stat(file)
			if err != nil {
				continue
			}
			ms := st.ModTime().UnixMilli()
			out = append(out, Candidate{
				Key:       "claude:" + id,
				Agent:     "claude",
				ID:        id,
				File:      file,
				Mtime:     ms,
				Size:      st.Size(),
				UpdatedAt: ms,
			})
		}
	}
	return out
}

type claudeEntry struct {
	Type        string          `json:"type"`
	Timestamp   json.RawMessage `json:"timestamp"`
	Cwd         string          `json:"cwd"`
	GitBranch   string          `json:"gitBranch"`
	Summary     string          `json:"summary"`
	IsSidechain bool            `json:"isSidechain"`
	IsMeta      bool            `json:"isMeta"`
	Message     *claudeMessage  `json:"message"`
}

type claudeMessage struct {
	Model   string          `json:"model"`
	Content json.RawMessage `json:"content"`
}

// ParseClaude streams a Claude Code JSONL transcript and produces a v4 Record.
func ParseClaude(cand Candidate) (*Record, error) {
	var (
		cwd, summary, firstUser, branch, model string
		createdAt                              int64
		userCount, assistantCount              int
		messages                               []Message
	)
	userSkills := map[string]bool{}
	agentSkills := map[string]bool{}

	err := ScanJSONL(cand.File, skipNonObject, func(line []byte) {
		var o claudeEntry
		if json.Unmarshal(line, &o) != nil {
			return
		}
		ts := ParseTimestampRaw(o.Timestamp)
		if ts > 0 && (createdAt == 0 || ts < createdAt) {
			createdAt = ts
		}
		if cwd == "" && o.Cwd != "" {
			cwd = o.Cwd
		}
		if branch == "" && o.GitBranch != "" {
			branch = o.GitBranch
		}
		if o.Type == "summary" && o.Summary != "" {
			summary = o.Summary
		}
		if (o.Type != "user" && o.Type != "assistant") || o.IsSidechain || o.IsMeta || o.Message == nil {
			return
		}

		var rawText string
		if o.Type == "assistant" {
			if o.Message.Model != "" && !strings.HasPrefix(o.Message.Model, "<") {
				model = o.Message.Model
			}
			rawText = extractClaudeAssistantContent(o.Message.Content, agentSkills)
		} else {
			var hasToolResult bool
			rawText, hasToolResult = extractClaudeUserContent(o.Message.Content)
			if hasToolResult {
				return
			}
		}

		txt := NormalizeTurnText(rawText)
		if txt == "" {
			return
		}
		if o.Type == "user" {
			userCount++
			if firstUser == "" && CleanLine(txt, 96) != "" {
				firstUser = txt
			}
			addSkills(userSkills, ExtractPromptSkillNames(txt, "claude"))
		} else {
			assistantCount++
		}
		effTs := ts
		if effTs == 0 {
			effTs = cand.UpdatedAt
		}
		messages = append(messages, Message{
			MsgIdx: len(messages),
			Role:   o.Type,
			Ts:     effTs,
			Text:   txt,
		})
	})
	if err != nil {
		return nil, err
	}

	normCwd := query.NormalizeCwd(cwd)
	project := DeriveProject(normCwd, "")
	title := CleanLine(summary, 96)
	if title == "" {
		title = CleanLine(firstUser, 96)
	}
	if title == "" {
		title = jsutil.SliceStr(cand.ID, 8)
	}
	previewSrc := firstUser
	if previewSrc == "" {
		previewSrc = summary
	}
	effCreated := createdAt
	if effCreated == 0 {
		effCreated = cand.UpdatedAt
	}
	return &Record{
		Key:                   cand.Key,
		Agent:                 "claude",
		ID:                    cand.ID,
		Path:                  cand.File,
		Cwd:                   normCwd,
		Project:               project,
		Branch:                branch,
		Model:                 model,
		Title:                 title,
		Preview:               CleanLine(previewSrc, 260),
		Meta:                  joinNonEmpty(" · ", branch, model),
		ParentKey:             "",
		IsSubagent:            0,
		MessageCount:          len(messages),
		UserMessageCount:      userCount,
		AssistantMessageCount: assistantCount,
		CreatedAt:             effCreated,
		UpdatedAt:             cand.UpdatedAt,
		Mtime:                 cand.Mtime,
		Size:                  cand.Size,
		Messages:              messages,
		Skills:                MergeSkillUses(userSkills, agentSkills),
	}, nil
}

func extractClaudeAssistantContent(raw json.RawMessage, agentSkills map[string]bool) string {
	b := bytes.TrimSpace(raw)
	if len(b) == 0 || bytes.Equal(b, []byte("null")) {
		return ""
	}
	if b[0] == '"' {
		var s string
		if json.Unmarshal(b, &s) == nil {
			return s
		}
		return ""
	}
	if b[0] != '[' {
		return ""
	}
	var items []json.RawMessage
	if json.Unmarshal(b, &items) != nil {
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
			if json.Unmarshal(tb, &s) == nil {
				parts = append(parts, s)
			}
			continue
		}
		if tb[0] == '{' {
			var blk struct {
				Type  string          `json:"type"`
				Text  *string         `json:"text"`
				Name  string          `json:"name"`
				Input json.RawMessage `json:"input"`
			}
			if json.Unmarshal(tb, &blk) != nil {
				continue
			}
			if blk.Type == "tool_use" {
				AddSkillFromTool(agentSkills, blk.Name, blk.Input)
			} else if (blk.Type == "text" || blk.Type == "output_text" || blk.Type == "input_text") && blk.Text != nil {
				parts = append(parts, *blk.Text)
			}
		}
	}
	return jsutil.Trim(strings.Join(parts, "\n"))
}

// extractClaudeUserContent mirrors Claude's user turn extraction, returning
// hasToolResult=true when content is an array containing any tool_result block.
func extractClaudeUserContent(raw json.RawMessage) (string, bool) {
	b := bytes.TrimSpace(raw)
	if len(b) == 0 || bytes.Equal(b, []byte("null")) {
		return "", false
	}
	if b[0] == '"' {
		var s string
		if json.Unmarshal(b, &s) == nil {
			return s, false
		}
		return "", false
	}
	if b[0] != '[' {
		return "", false
	}
	var items []json.RawMessage
	if json.Unmarshal(b, &items) != nil {
		return "", false
	}
	var parts []string
	for _, it := range items {
		tb := bytes.TrimSpace(it)
		if len(tb) == 0 || bytes.Equal(tb, []byte("null")) {
			continue
		}
		if tb[0] == '"' {
			var s string
			if json.Unmarshal(tb, &s) == nil {
				parts = append(parts, s)
			}
			continue
		}
		if tb[0] == '{' {
			var blk struct {
				Type string  `json:"type"`
				Text *string `json:"text"`
			}
			if json.Unmarshal(tb, &blk) != nil {
				continue
			}
			if blk.Type == "tool_result" {
				return "", true
			}
			if (blk.Type == "text" || blk.Type == "output_text" || blk.Type == "input_text") && blk.Text != nil {
				parts = append(parts, *blk.Text)
			}
		}
	}
	return jsutil.Trim(strings.Join(parts, "\n")), false
}
