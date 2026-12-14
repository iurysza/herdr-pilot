package extract

import (
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"

	"github.com/iurysza/herdr-pilot/internal/jsutil"
	"github.com/iurysza/herdr-pilot/internal/query"
)

var codexBoilerplateRe = regexp.MustCompile(`^[` + jsutil.JSSpaceClass + `]*(?:# AGENTS\.md instructions|<recommended_plugins>|<environment_context>|<INSTRUCTIONS>|<permissions instructions>|<collaboration_mode>|<turn_aborted>)`)

// DiscoverCodex discovers active (non-archived) Codex sessions from
// ~/.codex/state_5.sqlite.
func DiscoverCodex(home string) []Candidate {
	db, err := OpenExternalSQLite(filepath.Join(home, ".codex", "state_5.sqlite"))
	if err != nil || db == nil {
		return nil
	}
	defer db.Close()

	rows, err := db.Query(`
		SELECT id, rollout_path, title, first_user_message, preview, cwd, git_branch, model,
		       COALESCE(updated_at_ms, updated_at * 1000) AS updated_ms
		FROM threads
		WHERE archived = 0
		ORDER BY updated_ms DESC
	`)
	if err != nil {
		return nil
	}
	defer rows.Close()

	var out []Candidate
	for rows.Next() {
		var (
			id, rolloutPath, title, firstUser, preview, cwd, branch, model sql.NullString
			updatedRaw                                                     any
		)
		if err := rows.Scan(&id, &rolloutPath, &title, &firstUser, &preview, &cwd, &branch, &model, &updatedRaw); err != nil {
			continue
		}
		updatedAt := ParseTimestampAny(updatedRaw)
		file := ""
		var size int64
		mtime := updatedAt
		if rolloutPath.String != "" {
			if st, err := os.Stat(rolloutPath.String); err == nil {
				file = rolloutPath.String
				size = st.Size()
				if ms := st.ModTime().UnixMilli(); ms > mtime {
					mtime = ms
				}
			}
		}
		row := &CodexRow{
			ID:               id.String,
			RolloutPath:      rolloutPath.String,
			Title:            title.String,
			FirstUserMessage: firstUser.String,
			Preview:          preview.String,
			Cwd:              cwd.String,
			GitBranch:        branch.String,
			Model:            model.String,
			UpdatedMs:        updatedAt,
		}
		out = append(out, Candidate{
			Key:       "codex:" + id.String,
			Agent:     "codex",
			ID:        id.String,
			File:      file,
			Mtime:     mtime,
			Size:      size,
			UpdatedAt: updatedAt,
			CodexRow:  row,
		})
	}
	return out
}

type codexEntry struct {
	Type      string          `json:"type"`
	Timestamp json.RawMessage `json:"timestamp"`
	Payload   *codexPayload   `json:"payload"`
}

type codexPayload struct {
	Type      string          `json:"type"`
	Message   *string         `json:"message"`
	Role      string          `json:"role"`
	Content   json.RawMessage `json:"content"`
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
}

// ParseCodex streams a Codex rollout JSONL file alongside threads metadata,
// filtering CODEX_BOILERPLATE and deduplicating adjacent event_msg +
// response_item turns.
func ParseCodex(cand Candidate) (*Record, error) {
	r := cand.CodexRow
	if r == nil {
		r = &CodexRow{}
	}
	var (
		createdAt                 int64
		userCount, assistantCount int
		messages                  []Message
	)
	userSkills := map[string]bool{}
	agentSkills := map[string]bool{}

	if r.FirstUserMessage != "" {
		addSkills(userSkills, ExtractPromptSkillNames(r.FirstUserMessage, "codex"))
	}

	push := func(role, rawText string, ts int64) {
		txt := NormalizeTurnText(rawText)
		if txt == "" || codexBoilerplateRe.MatchString(txt) {
			return
		}
		effTs := ts
		if effTs == 0 {
			effTs = cand.UpdatedAt
		}
		if n := len(messages); n > 0 {
			prev := messages[n-1]
			diff := effTs - prev.Ts
			if diff < 0 {
				diff = -diff
			}
			if prev.Role == role && prev.Text == txt && diff <= 10_000 {
				return
			}
		}
		if role == "user" {
			userCount++
			addSkills(userSkills, ExtractPromptSkillNames(txt, "codex"))
		} else {
			assistantCount++
		}
		messages = append(messages, Message{
			MsgIdx: len(messages),
			Role:   role,
			Ts:     effTs,
			Text:   txt,
		})
	}

	if cand.File != "" {
		if _, err := os.Stat(cand.File); err == nil {
			_ = ScanJSONL(cand.File, skipNonObject, func(line []byte) {
				var o codexEntry
				if json.Unmarshal(line, &o) != nil {
					return
				}
				ts := ParseTimestampRaw(o.Timestamp)
				if ts > 0 && (createdAt == 0 || ts < createdAt) {
					createdAt = ts
				}
				if o.Payload == nil {
					return
				}
				switch o.Type {
				case "event_msg":
					if (o.Payload.Type == "user_message" || o.Payload.Type == "agent_message") && o.Payload.Message != nil {
						role := "assistant"
						if o.Payload.Type == "user_message" {
							role = "user"
						}
						push(role, *o.Payload.Message, ts)
					}
				case "response_item":
					if o.Payload.Type == "message" && (o.Payload.Role == "user" || o.Payload.Role == "assistant") {
						txt := ExtractTextBlock(o.Payload.Content)
						if txt != "" {
							push(o.Payload.Role, txt, ts)
						}
					} else if o.Payload.Type == "function_call" {
						AddSkillFromTool(agentSkills, o.Payload.Name, o.Payload.Arguments)
					}
				}
			})
		}
	}

	if len(messages) == 0 && r.FirstUserMessage != "" {
		push("user", r.FirstUserMessage, cand.UpdatedAt)
	}

	normCwd := query.NormalizeCwd(r.Cwd)
	project := DeriveProject(normCwd, "")
	title := CleanLine(r.Title, 96)
	if title == "" {
		title = CleanLine(r.FirstUserMessage, 96)
	}
	if title == "" {
		title = jsutil.SliceStr(cand.ID, 8)
	}
	previewSrc := r.Preview
	if previewSrc == "" {
		previewSrc = r.FirstUserMessage
	}
	effCreated := createdAt
	if effCreated == 0 {
		effCreated = cand.UpdatedAt
	}
	return &Record{
		Key:                   cand.Key,
		Agent:                 "codex",
		ID:                    cand.ID,
		Path:                  cand.File,
		Cwd:                   normCwd,
		Project:               project,
		Branch:                r.GitBranch,
		Model:                 r.Model,
		Title:                 title,
		Preview:               CleanLine(previewSrc, 260),
		Meta:                  joinNonEmpty(" · ", r.GitBranch, r.Model),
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
