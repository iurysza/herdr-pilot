package extract

import (
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/iurysza/herdr-pilot/internal/jsutil"
	"github.com/iurysza/herdr-pilot/internal/query"
)

var cursorUserQueryRe = regexp.MustCompile(`(?s)<user_query>[` + jsutil.JSSpaceClass + `]*(.*?)[` + jsutil.JSSpaceClass + `]*</user_query>`)

// DiscoverCursor discovers Cursor agent transcripts under
// ~/.cursor/projects/<slug>/agent-transcripts/.
func DiscoverCursor(home string) []Candidate {
	base := filepath.Join(home, ".cursor", "projects")
	dirs, err := os.ReadDir(base)
	if err != nil {
		return nil
	}
	var out []Candidate
	for _, d := range dirs {
		tdir := filepath.Join(base, d.Name(), "agent-transcripts")
		entries, err := os.ReadDir(tdir)
		if err != nil {
			continue
		}
		for _, e := range entries {
			name := e.Name()
			var file string
			if strings.HasSuffix(name, ".jsonl") {
				file = filepath.Join(tdir, name)
			} else {
				nested := filepath.Join(tdir, name, name+".jsonl")
				if _, err := os.Stat(nested); err == nil {
					file = nested
				}
			}
			if file == "" {
				continue
			}
			id := strings.TrimPrefix(strings.TrimSuffix(name, ".jsonl"), "agent-")
			st, err := os.Stat(file)
			if err != nil {
				continue
			}
			ms := st.ModTime().UnixMilli()
			out = append(out, Candidate{
				Key:         "cursor:" + id,
				Agent:       "cursor",
				ID:          id,
				File:        file,
				ProjectSlug: d.Name(),
				Mtime:       ms,
				Size:        st.Size(),
				UpdatedAt:   ms,
			})
		}
	}
	return out
}

type cursorEntry struct {
	Role      string          `json:"role"`
	Timestamp json.RawMessage `json:"timestamp"`
	CreatedAt json.RawMessage `json:"createdAt"`
	Message   *cursorMessage  `json:"message"`
}

type cursorMessage struct {
	Content json.RawMessage `json:"content"`
}

// ParseCursor streams a Cursor transcript JSONL file, unwrapping <user_query>
// and skipping system JSON array blobs.
func ParseCursor(cand Candidate) (*Record, error) {
	var (
		firstUser                 string
		createdAt                 int64
		userCount, assistantCount int
		messages                  []Message
	)
	userSkills := map[string]bool{}
	agentSkills := map[string]bool{}

	err := ScanJSONL(cand.File, skipNonObject, func(line []byte) {
		var o cursorEntry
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
		if (o.Role != "user" && o.Role != "assistant") || o.Message == nil {
			return
		}

		var txt string
		if o.Role == "assistant" {
			txt = extractClaudeAssistantContent(o.Message.Content, agentSkills)
		} else {
			txt = ExtractTextBlock(o.Message.Content)
		}
		if txt == "" || strings.HasPrefix(strings.TrimLeftFunc(txt, jsutil.IsJSSpace), `[{"role":"system"`) {
			return
		}
		if m := cursorUserQueryRe.FindStringSubmatch(txt); m != nil {
			txt = m[1]
		}
		clean := NormalizeTurnText(txt)
		if clean == "" {
			return
		}
		if o.Role == "user" {
			userCount++
			if firstUser == "" && CleanLine(clean, 96) != "" {
				firstUser = clean
			}
			addSkills(userSkills, ExtractPromptSkillNames(clean, "cursor"))
		} else {
			assistantCount++
		}
		effTs := ts
		if effTs == 0 {
			effTs = cand.UpdatedAt
		}
		messages = append(messages, Message{
			MsgIdx: len(messages),
			Role:   o.Role,
			Ts:     effTs,
			Text:   clean,
		})
	})
	if err != nil {
		return nil, err
	}

	project := DeriveProject("", cand.ProjectSlug)
	title := CleanLine(firstUser, 96)
	if title == "" {
		title = jsutil.SliceStr(cand.ID, 8)
	}
	effCreated := createdAt
	if effCreated == 0 {
		effCreated = cand.UpdatedAt
	}
	return &Record{
		Key:                   cand.Key,
		Agent:                 "cursor",
		ID:                    cand.ID,
		Path:                  cand.File,
		Cwd:                   "",
		Project:               project,
		Branch:                "",
		Model:                 "",
		Title:                 title,
		Preview:               CleanLine(firstUser, 260),
		Meta:                  "",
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

// Keep unused import check satisfied if query is ever needed in future;
// cursor currently has empty cwd matching session-index.mjs.
var _ = query.NormalizeCwd
