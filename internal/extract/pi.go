package extract

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/iurysza/herdr-pilot/internal/jsutil"
	"github.com/iurysza/herdr-pilot/internal/query"
)

var (
	piToolResultCompact = []byte(`"role":"toolResult"`)
	piToolResultSpaced  = []byte(`"role": "toolResult"`)
)

func skipPiLine(head []byte) bool {
	if len(head) == 0 || head[0] != '{' {
		return true
	}
	h := head
	if len(h) > 320 {
		h = h[:320]
	}
	return bytes.Contains(h, piToolResultCompact) || bytes.Contains(h, piToolResultSpaced)
}

func discoverPiNested(cwdDir, parentStem, subDir string, depth int, out *[]Candidate) {
	if depth > 3 {
		return
	}
	entries, err := os.ReadDir(subDir)
	if err != nil {
		return
	}
	parentKey := "pi:" + filepath.Join(cwdDir, parentStem+".jsonl")
	for _, ent := range entries {
		name := ent.Name()
		full := filepath.Join(subDir, name)
		if ent.IsDir() {
			discoverPiNested(cwdDir, parentStem, full, depth+1, out)
		} else if ent.Type().IsRegular() && strings.HasSuffix(name, ".jsonl") {
			st, err := os.Stat(full)
			if err != nil {
				continue
			}
			ms := st.ModTime().UnixMilli()
			*out = append(*out, Candidate{
				Key:        "pi:" + full,
				Agent:      "pi",
				File:       full,
				ParentKey:  parentKey,
				IsSubagent: 1,
				Mtime:      ms,
				Size:       st.Size(),
				UpdatedAt:  ms,
			})
		}
	}
}

// DiscoverPi discovers top-level Pi transcripts and nested depth-3 subagent
// runs (<cwd-slug>/<parent-stem>/<sub-id>/run-<n>/session.jsonl).
// If recentDirsLimit > 0, only the most recently modified cwd directories are scanned.
func DiscoverPi(home string, recentDirsLimit int) []Candidate {
	base := filepath.Join(home, ".pi", "agent", "sessions")
	entries, err := os.ReadDir(base)
	if err != nil {
		return nil
	}
	type dirEntry struct {
		fullDir string
		mtime   int64
	}
	dirs := make([]dirEntry, 0, len(entries))
	for _, ent := range entries {
		fullDir := filepath.Join(base, ent.Name())
		var mtime int64
		if recentDirsLimit > 0 {
			if st, err := os.Stat(fullDir); err == nil {
				mtime = st.ModTime().UnixMilli()
			}
		}
		dirs = append(dirs, dirEntry{fullDir: fullDir, mtime: mtime})
	}
	if recentDirsLimit > 0 && len(dirs) > recentDirsLimit {
		sort.Slice(dirs, func(i, j int) bool {
			return dirs[i].mtime > dirs[j].mtime
		})
		dirs = dirs[:recentDirsLimit]
	}

	var out []Candidate
	for _, d := range dirs {
		ents, err := os.ReadDir(d.fullDir)
		if err != nil {
			continue
		}
		for _, ent := range ents {
			name := ent.Name()
			full := filepath.Join(d.fullDir, name)
			if ent.IsDir() {
				discoverPiNested(d.fullDir, name, full, 1, &out)
			} else if ent.Type().IsRegular() && strings.HasSuffix(name, ".jsonl") {
				st, err := os.Stat(full)
				if err != nil {
					continue
				}
				ms := st.ModTime().UnixMilli()
				out = append(out, Candidate{
					Key:        "pi:" + full,
					Agent:      "pi",
					File:       full,
					ParentKey:  "",
					IsSubagent: 0,
					Mtime:      ms,
					Size:       st.Size(),
					UpdatedAt:  ms,
				})
			}
		}
	}
	return out
}

type piEntry struct {
	Type      string          `json:"type"`
	Timestamp json.RawMessage `json:"timestamp"`
	ID        string          `json:"id"`
	Cwd       string          `json:"cwd"`
	Branch    string          `json:"branch"`
	GitBranch string          `json:"gitBranch"`
	Name      string          `json:"name"`
	ModelID   string          `json:"modelId"`
	Message   *piMessage      `json:"message"`
}

type piMessage struct {
	Role    string          `json:"role"`
	Content json.RawMessage `json:"content"`
}

type piContentBlock struct {
	Type      string          `json:"type"`
	Text      *string         `json:"text"`
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
	Input     json.RawMessage `json:"input"`
}

// ParsePi streams a Pi JSONL session file and produces a v4 Record.
func ParsePi(cand Candidate) (*Record, error) {
	var (
		id, cwd, branch, customName, firstUser, modelName string
		createdAt                                         int64
		userCount, assistantCount                         int
		messages                                          []Message
	)
	userSkills := map[string]bool{}
	agentSkills := map[string]bool{}

	err := ScanJSONL(cand.File, skipPiLine, func(line []byte) {
		var o piEntry
		if json.Unmarshal(line, &o) != nil {
			return
		}
		ts := ParseTimestampRaw(o.Timestamp)
		if ts > 0 && (createdAt == 0 || ts < createdAt) {
			createdAt = ts
		}
		switch o.Type {
		case "session":
			if o.ID != "" {
				id = o.ID
			}
			if o.Cwd != "" {
				cwd = o.Cwd
			}
			if o.Branch != "" {
				branch = o.Branch
			} else if o.GitBranch != "" {
				branch = o.GitBranch
			}
		case "session_info":
			if o.Name != "" {
				customName = o.Name
			}
			if o.Branch != "" {
				branch = o.Branch
			}
		case "model_change":
			if o.ModelID != "" {
				modelName = o.ModelID
			}
		case "message":
			if o.Message == nil {
				return
			}
			role := o.Message.Role
			if role != "user" && role != "assistant" {
				return
			}
			var rawText string
			if role == "assistant" {
				rawText = extractPiAssistantContent(o.Message.Content, agentSkills)
			} else {
				rawText = ExtractTextBlock(o.Message.Content)
			}
			txt := NormalizeTurnText(rawText)
			if txt == "" {
				return
			}
			if role == "user" {
				userCount++
				if firstUser == "" && CleanLine(txt, 96) != "" {
					firstUser = txt
				}
				addSkills(userSkills, ExtractPromptSkillNames(txt, "pi"))
			} else {
				assistantCount++
			}
			effTs := ts
			if effTs == 0 {
				effTs = cand.UpdatedAt
			}
			messages = append(messages, Message{
				MsgIdx: len(messages),
				Role:   role,
				Ts:     effTs,
				Text:   txt,
			})
		}
	})
	if err != nil {
		return nil, err
	}

	normCwd := query.NormalizeCwd(cwd)
	project := DeriveProject(normCwd, "")
	title := CleanLine(customName, 96)
	if title == "" {
		title = CleanLine(firstUser, 96)
	}
	if title == "" {
		title = jsutil.SliceStr(id, 8)
	}
	if title == "" {
		title = filepath.Base(cand.File)
	}
	recID := id
	if recID == "" {
		recID = cand.File
	}
	var userMsgsMeta string
	if userCount > 0 {
		userMsgsMeta = formatInt(userCount) + " msgs"
	}
	effCreated := createdAt
	if effCreated == 0 {
		effCreated = cand.UpdatedAt
	}
	isSub := 0
	if cand.IsSubagent != 0 {
		isSub = 1
	}
	return &Record{
		Key:                   cand.Key,
		Agent:                 "pi",
		ID:                    recID,
		Path:                  cand.File,
		Cwd:                   normCwd,
		Project:               project,
		Branch:                branch,
		Model:                 modelName,
		Title:                 title,
		Preview:               CleanLine(firstUser, 260),
		Meta:                  joinNonEmpty(" · ", userMsgsMeta, modelName),
		ParentKey:             cand.ParentKey,
		IsSubagent:            isSub,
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

// extractPiAssistantContent extracts text and records toolCall/tool_use skills
// in a single pass over content blocks.
func extractPiAssistantContent(raw json.RawMessage, agentSkills map[string]bool) string {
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
	// Fast path: most Pi content arrays contain only objects (not bare strings),
	// so unmarshaling directly into []piContentBlock avoids copying huge
	// `thinking` / `thinkingSignature` fields into intermediate json.RawMessage slices.
	var blocks []piContentBlock
	if json.Unmarshal(b, &blocks) == nil {
		var parts []string
		for i := range blocks {
			blk := &blocks[i]
			switch blk.Type {
			case "toolCall", "tool_use":
				args := blk.Arguments
				if len(bytes.TrimSpace(args)) == 0 || bytes.Equal(bytes.TrimSpace(args), []byte("null")) {
					args = blk.Input
				}
				AddSkillFromTool(agentSkills, blk.Name, args)
			case "text", "output_text", "input_text":
				if blk.Text != nil {
					parts = append(parts, *blk.Text)
				}
			}
		}
		return jsutil.Trim(strings.Join(parts, "\n"))
	}
	// Fallback for mixed string/object content arrays.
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
			var blk piContentBlock
			if json.Unmarshal(tb, &blk) != nil {
				continue
			}
			switch blk.Type {
			case "toolCall", "tool_use":
				args := blk.Arguments
				if len(bytes.TrimSpace(args)) == 0 || bytes.Equal(bytes.TrimSpace(args), []byte("null")) {
					args = blk.Input
				}
				AddSkillFromTool(agentSkills, blk.Name, args)
			case "text", "output_text", "input_text":
				if blk.Text != nil {
					parts = append(parts, *blk.Text)
				}
			}
		}
	}
	return jsutil.Trim(strings.Join(parts, "\n"))
}
