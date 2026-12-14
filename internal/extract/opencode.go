package extract

import (
	"database/sql"
	"encoding/json"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/iurysza/herdr-pilot/internal/jsutil"
	"github.com/iurysza/herdr-pilot/internal/query"
)

// DiscoverOpencode discovers top-level OpenCode sessions from
// ~/.local/share/opencode/opencode.db.
func DiscoverOpencode(home string) []Candidate {
	dbPath := filepath.Join(home, ".local", "share", "opencode", "opencode.db")
	db, err := OpenExternalSQLite(dbPath)
	if err != nil || db == nil {
		return nil
	}
	defer db.Close()

	rows, err := db.Query(`
		SELECT id, title, slug, directory, model, time_updated
		FROM session_v2
		WHERE parent_id IS NULL OR parent_id = ''
		ORDER BY time_updated DESC
	`)
	if err != nil {
		return nil
	}
	defer rows.Close()

	var out []Candidate
	for rows.Next() {
		var (
			id, title, slug, directory, model sql.NullString
			timeUpdatedRaw                    any
		)
		if err := rows.Scan(&id, &title, &slug, &directory, &model, &timeUpdatedRaw); err != nil {
			continue
		}
		updatedAt := ParseTimestampAny(timeUpdatedRaw)
		row := &OpencodeRow{
			ID:          id.String,
			Title:       title.String,
			Slug:        slug.String,
			Directory:   directory.String,
			Model:       model.String,
			TimeUpdated: updatedAt,
		}
		out = append(out, Candidate{
			Key:         "opencode:" + id.String,
			Agent:       "opencode",
			ID:          id.String,
			Mtime:       updatedAt,
			Size:        0,
			UpdatedAt:   updatedAt,
			OpencodeRow: row,
		})
	}
	return out
}

type opencodePart struct {
	Type        string
	MessageID   string
	TimeCreated int64
	MsgRole     string
	Txt         sql.NullString
	ToolName    string
	ToolInput   string
}

// ParseOpencode queries all session_part rows (no LIMIT 120) from opencode.db
// and groups consecutive text parts by message_id.
func ParseOpencode(cand Candidate, ocDb *sql.DB) (*Record, error) {
	r := cand.OpencodeRow
	if r == nil {
		r = &OpencodeRow{}
	}
	userSkills := map[string]bool{}
	agentSkills := map[string]bool{}
	var (
		messages                  []Message
		firstText                 string
		createdAt                 int64
		userCount, assistantCount int
	)

	if ocDb != nil {
		parts := queryOpencodeParts(ocDb, cand.ID)
		var (
			curMsgID    string
			hasCurMsgID bool
			curRole     = "user"
			curTs       int64
			curBuf      []string
		)
		flush := func() {
			if len(curBuf) == 0 {
				return
			}
			txt := NormalizeTurnText(strings.Join(curBuf, "\n"))
			curBuf = curBuf[:0]
			if txt == "" {
				return
			}
			if firstText == "" {
				firstText = txt
			}
			if curRole == "user" {
				userCount++
				addSkills(userSkills, ExtractPromptSkillNames(txt, "opencode"))
			} else {
				assistantCount++
			}
			effTs := curTs
			if effTs == 0 {
				effTs = cand.UpdatedAt
			}
			messages = append(messages, Message{
				MsgIdx: len(messages),
				Role:   curRole,
				Ts:     effTs,
				Text:   txt,
			})
		}

		for _, p := range parts {
			ts := p.TimeCreated
			if ts > 0 && (createdAt == 0 || ts < createdAt) {
				createdAt = ts
			}
			if p.Type == "tool" && p.ToolName != "" {
				if p.ToolInput != "" {
					AddSkillFromTool(agentSkills, p.ToolName, json.RawMessage(p.ToolInput))
				}
				continue
			}
			if p.Type == "text" && p.Txt.Valid && jsutil.Trim(p.Txt.String) != "" {
				msgID := p.MessageID
				if msgID == "" {
					msgID = strconv.Itoa(len(messages))
				}
				role := p.MsgRole
				if role != "user" && role != "assistant" {
					if len(messages) == 0 && len(curBuf) == 0 {
						role = "user"
					} else {
						role = "assistant"
					}
				}
				if hasCurMsgID && msgID != curMsgID {
					flush()
				}
				curMsgID = msgID
				hasCurMsgID = true
				curRole = role
				if ts > 0 {
					curTs = ts
				}
				curBuf = append(curBuf, p.Txt.String)
			}
		}
		flush()
	}

	normCwd := query.NormalizeCwd(r.Directory)
	project := DeriveProject(normCwd, "")
	title := CleanLine(r.Title, 96)
	if title == "" {
		title = r.Slug
	}
	if title == "" {
		title = jsutil.SliceStr(cand.ID, 8)
	}
	previewSrc := firstText
	if previewSrc == "" {
		previewSrc = r.Title
	}
	effCreated := createdAt
	if effCreated == 0 {
		effCreated = cand.UpdatedAt
	}
	return &Record{
		Key:                   cand.Key,
		Agent:                 "opencode",
		ID:                    cand.ID,
		Path:                  "",
		Cwd:                   normCwd,
		Project:               project,
		Branch:                "",
		Model:                 r.Model,
		Title:                 title,
		Preview:               CleanLine(previewSrc, 260),
		Meta:                  r.Model,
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

func queryOpencodeParts(ocDb *sql.DB, sessionID string) []opencodePart {
	rows, err := ocDb.Query(`
		SELECT p.type, p.message_id, p.time_created, m.type AS msg_role,
		       json_extract(p.data, '$.text') AS txt,
		       json_extract(p.data, '$.tool') AS tool_name,
		       json_extract(p.data, '$.state.input') AS tool_input
		FROM session_part p
		LEFT JOIN session_message m ON m.id = p.message_id
		WHERE p.session_id = ? AND p.type IN ('text', 'tool')
		ORDER BY COALESCE(m.seq, 0) ASC, p.time_created ASC, p.ordinal ASC
	`, sessionID)
	if err != nil {
		rows, err = ocDb.Query(`
			SELECT type, message_id, time_created, NULL AS msg_role,
			       json_extract(data, '$.text') AS txt,
			       json_extract(data, '$.tool') AS tool_name,
			       json_extract(data, '$.state.input') AS tool_input
			FROM session_part
			WHERE session_id = ? AND type IN ('text', 'tool')
			ORDER BY time_created ASC
		`, sessionID)
		if err != nil {
			return nil
		}
	}
	defer rows.Close()

	var out []opencodePart
	for rows.Next() {
		var (
			pType, msgID, msgRole, txt, toolName, toolInput sql.NullString
			timeCreatedRaw                                  any
		)
		if err := rows.Scan(&pType, &msgID, &timeCreatedRaw, &msgRole, &txt, &toolName, &toolInput); err != nil {
			continue
		}
		out = append(out, opencodePart{
			Type:        pType.String,
			MessageID:   msgID.String,
			TimeCreated: ParseTimestampAny(timeCreatedRaw),
			MsgRole:     msgRole.String,
			Txt:         txt,
			ToolName:    toolName.String,
			ToolInput:   toolInput.String,
		})
	}
	return out
}
