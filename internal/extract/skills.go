package extract

import (
	"bytes"
	"encoding/json"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/iurysza/herdr-pilot/internal/jsutil"
)

var (
	readToolNames = map[string]bool{
		"read":      true,
		"read_file": true,
		"view_file": true,
		"open_file": true,
	}
	shellToolNames = map[string]bool{
		"bash":              true,
		"sh":                true,
		"exec_command":      true,
		"shell_command":     true,
		"run_command":       true,
		"run_shell_command": true,
	}
	builtinSlashCommands = map[string]bool{
		"new": true, "clear": true, "compact": true, "exit": true, "quit": true,
		"help": true, "model": true, "status": true, "login": true, "logout": true,
		"resume": true, "cost": true, "settings": true, "config": true, "init": true,
		"memory": true, "doctor": true, "bug": true, "review": true, "mcp": true,
		"agents": true, "hooks": true, "permissions": true, "vim": true, "theme": true,
		"terminal-setup": true, "upgrade": true, "release-notes": true, "ide": true,
		"add-dir": true, "export": true, "context": true, "todos": true, "bashes": true,
		"plugin": true, "reload": true, "session": true, "tree": true, "fork": true,
		"name": true, "hotkeys": true, "scoped-models": true, "share": true, "copy": true,
	}

	httpPrefixRe    = regexp.MustCompile(`(?i)^https?://`)
	skillPathRe     = regexp.MustCompile(`(?i)(?:^|[\\/])([A-Za-z0-9._-]+)[\\/]SKILL\.md$`)
	shellReadCmdRe  = regexp.MustCompile(`\b(?:cat|head|tail|sed|awk|less|bat|nl)\b`)
	shellSkillArgRe = regexp.MustCompile(`(?i)["']?([^\s"']+[\\/]SKILL\.md)["']?`)

	promptXMLSkillRe = regexp.MustCompile(`(?i)<skill[` + jsutil.JSSpaceClass + `]+[^>]*\bname=["']([A-Za-z0-9._-]+)["']`)
	promptCmdNameRe  = regexp.MustCompile(`(?i)<command-name>[` + jsutil.JSSpaceClass + `]*\/?([A-Za-z0-9._:-]+)[` + jsutil.JSSpaceClass + `]*</command-name>`)
	promptPiSkillRe  = regexp.MustCompile(`(?i)(?:^|[` + jsutil.JSSpaceClass + `])/skill:([A-Za-z0-9._-]+)`)
	promptCodexRe    = regexp.MustCompile(`(?:^|[` + jsutil.JSSpaceClass + `])\$([a-z][a-z0-9-]{1,48})`)
	promptLeadRe     = regexp.MustCompile(`(?i)^[` + jsutil.JSSpaceClass + `]*/([a-z][a-z0-9._-]{1,48})`)
)

// SkillNameFromPath extracts a skill folder name from a local SKILL.md path
// (ignoring remote URLs). Mirrors model.js skillNameFromPath.
func SkillNameFromPath(rawPath string) string {
	p := jsutil.Trim(rawPath)
	for len(p) >= 2 && ((p[0] == '"' && p[len(p)-1] == '"') || (p[0] == '\'' && p[len(p)-1] == '\'')) {
		p = jsutil.Trim(p[1 : len(p)-1])
	}
	if p == "" || httpPrefixRe.MatchString(p) {
		return ""
	}
	m := skillPathRe.FindStringSubmatch(p)
	if m == nil {
		return ""
	}
	name := jsutil.Trim(m[1])
	if name == "" || name == "." || name == ".." {
		return ""
	}
	return strings.ToLower(name)
}

func isDelimiterOrEnd(s string, idx int, allowPunct bool) bool {
	if idx >= len(s) {
		return true
	}
	r, _ := utf8.DecodeRuneInString(s[idx:])
	if jsutil.IsJSSpace(r) {
		return true
	}
	if allowPunct {
		switch r {
		case ',', '.', ':', ';', '!', '?':
			return true
		}
	}
	return false
}

// ExtractPromptSkillNames extracts explicitly invoked skill names from a user
// prompt or Pi expanded <skill name="..."> block. Mirrors model.js
// extractPromptSkillNames.
func ExtractPromptSkillNames(text, agent string) []string {
	if jsutil.Trim(text) == "" {
		return nil
	}
	found := map[string]bool{}
	var order []string
	add := func(raw string) {
		clean := strings.ToLower(jsutil.Trim(raw))
		if clean != "" && !builtinSlashCommands[clean] && !found[clean] {
			found[clean] = true
			order = append(order, clean)
		}
	}

	// 1. Pi expanded skill XML: <skill name="writing" location="...">
	for _, m := range promptXMLSkillRe.FindAllStringSubmatch(text, -1) {
		add(m[1])
	}

	// 2. Pi explicit command: /skill:<name> followed by end, whitespace, or [,.:;!?]
	for _, loc := range promptPiSkillRe.FindAllStringSubmatchIndex(text, -1) {
		nameStart, nameEnd := loc[2], loc[3]
		if isDelimiterOrEnd(text, nameEnd, true) {
			add(text[nameStart:nameEnd])
			continue
		}
		// Mirror JS backtracking when greedy match consumed trailing '.' before non-delim.
		for end := nameEnd - 1; end > nameStart; end-- {
			if isDelimiterOrEnd(text, end, true) {
				add(text[nameStart:end])
				break
			}
		}
	}

	// 3. Claude slash command wrapper: <command-name>/writing</command-name>
	for _, m := range promptCmdNameRe.FindAllStringSubmatch(text, -1) {
		raw := m[1]
		if idx := strings.LastIndexByte(raw, ':'); idx >= 0 {
			raw = raw[idx+1:]
		}
		add(raw)
	}

	// 4. Codex $skill trigger (lowercase kebab/slug tokens, avoiding $HOME / $PATH / $1)
	if agent == "codex" {
		for _, loc := range promptCodexRe.FindAllStringSubmatchIndex(text, -1) {
			nameStart, nameEnd := loc[2], loc[3]
			if isDelimiterOrEnd(text, nameEnd, true) {
				add(text[nameStart:nameEnd])
			}
		}
	}

	// 5. Leading /<skill-name> slash command at the start of a user prompt
	if loc := promptLeadRe.FindStringSubmatchIndex(text); loc != nil {
		nameStart, nameEnd := loc[2], loc[3]
		if isDelimiterOrEnd(text, nameEnd, false) {
			cand := text[nameStart:nameEnd]
			if !strings.ContainsRune(cand, '/') {
				add(cand)
			}
		}
	}

	return order
}

func addSkills(set map[string]bool, list []string) {
	for _, name := range list {
		if name != "" {
			set[name] = true
		}
	}
}

// MergeSkillUses merges user-invoked and agent-invoked skill sets with the
// exact precedence of session-index.mjs mergeSkillUses (user wins over agent).
func MergeSkillUses(userSet, agentSet map[string]bool) []SkillUse {
	if len(userSet) == 0 && len(agentSet) == 0 {
		return nil
	}
	names := make([]string, 0, len(userSet)+len(agentSet))
	seen := make(map[string]bool, len(userSet)+len(agentSet))
	for k := range userSet {
		if !seen[k] {
			seen[k] = true
			names = append(names, k)
		}
	}
	for k := range agentSet {
		if !seen[k] {
			seen[k] = true
			names = append(names, k)
		}
	}
	sort.Strings(names)
	out := make([]SkillUse, 0, len(names))
	for _, name := range names {
		u := 0
		if userSet[name] {
			u = 1
		}
		a := 0
		if u == 0 && agentSet[name] {
			a = 1
		}
		out = append(out, SkillUse{Name: name, User: u, Agent: a})
	}
	return out
}

// AddSkillFromTool inspects a tool call's name and raw JSON arguments (which
// may be a JSON object or a JSON-encoded string containing an object) and
// records any loaded skill into set. Mirrors session-index.mjs addSkillFromTool.
func AddSkillFromTool(set map[string]bool, rawToolName string, rawArgs json.RawMessage) {
	tool := strings.ToLower(jsutil.Trim(rawToolName))
	if tool == "" {
		return
	}
	isSkill := tool == "skill"
	isRead := !isSkill && readToolNames[tool]
	isShell := !isSkill && !isRead && shellToolNames[tool]
	if !isSkill && !isRead && !isShell {
		return
	}
	b := bytes.TrimSpace(rawArgs)
	if len(b) == 0 || bytes.Equal(b, []byte("null")) {
		return
	}
	if isShell && !bytes.Contains(b, []byte("SKILL.md")) {
		return
	}

	var args map[string]any
	if b[0] == '"' {
		var s string
		if err := json.Unmarshal(b, &s); err != nil {
			return
		}
		if err := json.Unmarshal([]byte(s), &args); err != nil {
			args = map[string]any{"raw": s}
		}
	} else if b[0] == '{' {
		if err := json.Unmarshal(b, &args); err != nil {
			return
		}
	} else {
		return
	}
	if args == nil {
		return
	}

	if isSkill {
		val, ok := args["skill"]
		if !ok || val == nil {
			val = args["name"]
		}
		if s, ok := val.(string); ok && jsutil.Trim(s) != "" {
			clean := strings.TrimLeft(jsutil.Trim(s), "/")
			if idx := strings.LastIndexByte(clean, ':'); idx >= 0 {
				clean = clean[idx+1:]
			}
			if clean != "" {
				set[strings.ToLower(clean)] = true
			}
		}
		return
	}

	if isRead {
		for _, k := range []string{"path", "Path", "file_path", "filePath", "AbsolutePath", "target_file"} {
			if s, ok := args[k].(string); ok {
				if sk := SkillNameFromPath(s); sk != "" {
					set[sk] = true
				}
			}
		}
		return
	}

	if isShell {
		var cmd string
		for _, k := range []string{"command", "cmd", "CommandLine", "script"} {
			if v, ok := args[k]; ok && v != nil {
				if s, ok := v.(string); ok {
					cmd = s
				}
				break
			}
		}
		if cmd != "" && strings.Contains(cmd, "SKILL.md") && shellReadCmdRe.MatchString(cmd) {
			for _, m := range shellSkillArgRe.FindAllStringSubmatch(cmd, -1) {
				if sk := SkillNameFromPath(m[1]); sk != "" {
					set[sk] = true
				}
			}
		}
	}
}
