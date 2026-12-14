package extract

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"

	"github.com/iurysza/herdr-pilot/internal/jsutil"
	"github.com/iurysza/herdr-pilot/internal/query"
)

var agyUserRequestRe = regexp.MustCompile(`(?s)<USER_REQUEST>[` + jsutil.JSSpaceClass + `]*(.*?)[` + jsutil.JSSpaceClass + `]*</USER_REQUEST>`)

// DiscoverAgy discovers top-level Antigravity CLI conversations from
// ~/.gemini/antigravity-cli/conversation_summaries.db.
func DiscoverAgy(home string) []Candidate {
	agyHome := filepath.Join(home, ".gemini", "antigravity-cli")
	db, err := OpenExternalSQLite(filepath.Join(agyHome, "conversation_summaries.db"))
	if err != nil || db == nil {
		return nil
	}
	defer db.Close()

	rows, err := db.Query(`
		SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris
		FROM conversation_summaries
		WHERE parent_conversation_id = ''
		ORDER BY last_modified_time DESC
	`)
	if err != nil {
		return nil
	}
	defer rows.Close()

	var out []Candidate
	for rows.Next() {
		var (
			convID, title, preview, workspaceURIs sql.NullString
			stepCount                             sql.NullInt64
			lastModRaw                            any
		)
		if err := rows.Scan(&convID, &title, &preview, &stepCount, &lastModRaw, &workspaceURIs); err != nil {
			continue
		}
		updatedAt := ParseTimestampAny(lastModRaw)
		file := filepath.Join(agyHome, "brain", convID.String, ".system_generated", "logs", "transcript.jsonl")
		fileSize := stepCount.Int64
		fileMtime := updatedAt
		hasFile := false
		if st, err := os.Stat(file); err == nil {
			hasFile = true
			fileSize = st.Size()
			if ms := st.ModTime().UnixMilli(); ms > fileMtime {
				fileMtime = ms
			}
		}
		actualFile := ""
		if hasFile {
			actualFile = file
		}
		row := &AgyRow{
			ConversationID: convID.String,
			Title:          title.String,
			Preview:        preview.String,
			StepCount:      stepCount.Int64,
			WorkspaceURIs:  workspaceURIs.String,
		}
		out = append(out, Candidate{
			Key:       "agy:" + convID.String,
			Agent:     "agy",
			ID:        convID.String,
			File:      actualFile,
			Mtime:     fileMtime,
			Size:      fileSize,
			UpdatedAt: updatedAt,
			AgyRow:    row,
		})
	}
	return out
}

type agyEntry struct {
	Type      string          `json:"type"`
	Timestamp json.RawMessage `json:"timestamp"`
	CreatedAt json.RawMessage `json:"created_at"`
	Content   json.RawMessage `json:"content"`
	ToolCalls []agyToolCall   `json:"tool_calls"`
}

type agyToolCall struct {
	Name      string          `json:"name"`
	Args      json.RawMessage `json:"args"`
	Arguments json.RawMessage `json:"arguments"`
}

// ParseAgy streams an Antigravity transcript.jsonl alongside summary metadata.
func ParseAgy(cand Candidate) (*Record, error) {
	r := cand.AgyRow
	if r == nil {
		r = &AgyRow{}
	}
	cwd := ""
	if r.WorkspaceURIs != "" {
		var uris []string
		if json.Unmarshal([]byte(r.WorkspaceURIs), &uris) == nil && len(uris) > 0 && uris[0] != "" {
			cwd = FileURIToPath(uris[0])
		}
	}

	var (
		createdAt                 int64
		userCount, assistantCount int
		messages                  []Message
	)
	userSkills := map[string]bool{}
	agentSkills := map[string]bool{}

	if cand.File != "" {
		if _, err := os.Stat(cand.File); err == nil {
			_ = ScanJSONL(cand.File, skipNonObject, func(line []byte) {
				var o agyEntry
				if json.Unmarshal(line, &o) != nil {
					return
				}
				ts := ParseTimestampRaw(o.Timestamp)
				if ts == 0 {
					ts = ParseTimestampRaw(o.CreatedAt)
				}
				if ts > 0 && (createdAt == 0 || ts < createdAt) {
					createdAt = ts
				}
				switch o.Type {
				case "USER_INPUT":
					if s, ok := unmarshalJSONString(o.Content); ok {
						raw := s
						if m := agyUserRequestRe.FindStringSubmatch(s); m != nil {
							raw = m[1]
						}
						userTxt := NormalizeTurnText(raw)
						if userTxt != "" {
							userCount++
							effTs := ts
							if effTs == 0 {
								effTs = cand.UpdatedAt
							}
							messages = append(messages, Message{
								MsgIdx: len(messages),
								Role:   "user",
								Ts:     effTs,
								Text:   userTxt,
							})
							addSkills(userSkills, ExtractPromptSkillNames(userTxt, "agy"))
						}
					}
				case "PLANNER_RESPONSE":
					if s, ok := unmarshalJSONString(o.Content); ok {
						txt := NormalizeTurnText(s)
						if txt != "" {
							assistantCount++
							effTs := ts
							if effTs == 0 {
								effTs = cand.UpdatedAt
							}
							messages = append(messages, Message{
								MsgIdx: len(messages),
								Role:   "assistant",
								Ts:     effTs,
								Text:   txt,
							})
						}
					}
					for _, tc := range o.ToolCalls {
						args := tc.Args
						if len(bytes.TrimSpace(args)) == 0 || bytes.Equal(bytes.TrimSpace(args), []byte("null")) {
							args = tc.Arguments
						}
						AddSkillFromTool(agentSkills, tc.Name, args)
					}
				}
			})
		}
	}

	if len(messages) == 0 && r.Preview != "" {
		if fallback := NormalizeTurnText(r.Preview); fallback != "" {
			userCount = 1
			messages = append(messages, Message{
				MsgIdx: 0,
				Role:   "user",
				Ts:     cand.UpdatedAt,
				Text:   fallback,
			})
		}
	}

	normCwd := query.NormalizeCwd(cwd)
	project := DeriveProject(normCwd, "")
	title := CleanLine(r.Title, 96)
	if title == "" {
		title = CleanLine(r.Preview, 96)
	}
	if title == "" {
		title = jsutil.SliceStr(cand.ID, 8)
	}
	meta := ""
	if r.StepCount != 0 {
		meta = formatInt(int(r.StepCount)) + " steps"
	}
	effCreated := createdAt
	if effCreated == 0 {
		effCreated = cand.UpdatedAt
	}
	return &Record{
		Key:                   cand.Key,
		Agent:                 "agy",
		ID:                    cand.ID,
		Path:                  cand.File,
		Cwd:                   normCwd,
		Project:               project,
		Branch:                "",
		Model:                 "",
		Title:                 title,
		Preview:               CleanLine(r.Preview, 260),
		Meta:                  meta,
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

func unmarshalJSONString(raw json.RawMessage) (string, bool) {
	b := bytes.TrimSpace(raw)
	if len(b) == 0 || b[0] != '"' {
		return "", false
	}
	var s string
	if json.Unmarshal(b, &s) != nil {
		return "", false
	}
	return s, true
}
