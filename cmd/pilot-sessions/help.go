package main

import (
	"fmt"
	"io"
	"strings"
)

// commandUsage is the per-command help printed by `<cmd> --help|-h` and
// `help <cmd>`. Keys are the commands run() dispatches.
var commandUsage = map[string]string{
	"search": `Usage: pilot-sessions search [query...] [--query q] [--agent a] [--project p] [--cwd d]
       [--after t] [--before t] [--days n] [--branch b] [--subagents demote|include|exclude|only]
       [--tag k=v ...] [--sort best|newest] [--group] [--role all|user|assistant]
       [--limit n] [--message-limit n] [--max-chars n] [--exclude-session k ...]
       [--db path] [--direct|--no-daemon]
`,
	"read": `Usage: pilot-sessions read <session> [--session s] [--around n] [--window n] [--from n]
       [--limit n] [--head n] [--tail n] [--role r] [--max-turn-chars n] [--max-chars n]
       [--db path] [--direct|--no-daemon]
`,
	"list": `Usage: pilot-sessions list [--agent a] [--project p] [--cwd d] [--after t] [--before t]
       [--days n] [--branch b] [--subagents s] [--tag k=v ...] [--limit n]
       [--exclude-session k ...] [--db path] [--direct|--no-daemon]
`,
	"facets": `Usage: pilot-sessions facets [--query q] [--agent a] [--project p] [--cwd d] [--days n]
       [--branch b] [--subagents s] [--tag k=v ...] [--db path] [--direct|--no-daemon]
`,
	"skill-counts": "Usage: pilot-sessions skill-counts [--db path] [--direct|--no-daemon]\n",
	"stats":        "Usage: pilot-sessions stats [--db path] [--direct|--no-daemon]\n",
	"tag": `Usage: pilot-sessions tag --agent <a> --id <id> [--cwd /abs] --tag k=v [--tag k=v ...]
       pilot-sessions tag --terminal <ws/t> --created-ms <ms> [--cwd /abs] --tag k=v [...]
       [--tags-file path] [--db path]
`,
	"sync": `Usage: pilot-sessions sync [--agent all|pi|claude|codex|cursor|agy|opencode]
       [--path <file>] [--terminal <t>] [--recent-only] [--budget-ms <ms>] [--all]
       [--max-to-index <n>] [--rebuild] [--unlock] [--db <path>] [--tags-file <path>]
       [--home <dir>] [--no-hc]
`,
	"inspect-session": `Usage: pilot-sessions inspect-session --id <session> --project <slug> --harness <pi|claude|codex|agy|opencode|cursor>
       [--limit n] [--max-bytes n] [--max-turn-bytes n] [--db path] [--direct|--no-daemon]
`,
	"serve": `Usage: pilot-sessions serve [--detach|--stop|--status] [--idle-ms n] [--db path]
       [--state-dir dir] [--tags-file path] [--home dir] [--no-watch] [--no-hc]
`,
}

func init() {
	commandUsage["context"] = strings.Replace(commandUsage["read"], " read ", " context ", 1)
}

const rootHelp = usage + `
Commands:
  search        Full-text search across indexed sessions
  read          Read turns from one session (alias: context)
  list          List sessions
  facets        Agent/project/tag facet counts
  skill-counts  Skill usage counts
  stats         Index statistics
  tag           Append a tag row to the ledger
  sync          Index session transcripts into the DB
  inspect-session  Read-only, project-verified, bounded session inspection
  serve         Run or control the warm daemon

Run 'pilot-sessions <command> --help' for command flags.
Exit codes: 0 ok, 1 runtime error or not found, 2 usage / invalid request.
`

func isHelpFlag(s string) bool { return s == "--help" || s == "-h" }

// helpTopic reports whether argv asks for help, and for which command ("" =
// root). It reads raw argv so `--help` is never swallowed as a flag value or
// mistaken for a search term. Accepted forms: `--help`, `-h`, `help`,
// `help <cmd>`, `<cmd> --help`, `<cmd> -h`, `<cmd> ... --help`.
func helpTopic(argv []string) (string, bool) {
	if len(argv) == 0 {
		return "", false
	}
	if argv[0] == "help" {
		if len(argv) > 1 && !strings.HasPrefix(argv[1], "-") {
			return argv[1], true
		}
		return "", true
	}
	for _, s := range argv {
		if isHelpFlag(s) {
			if strings.HasPrefix(argv[0], "-") {
				return "", true
			}
			return argv[0], true
		}
	}
	return "", false
}

func printHelp(topic string, stdout, stderr io.Writer) int {
	if topic == "" {
		fmt.Fprint(stdout, rootHelp)
		return 0
	}
	if u, ok := commandUsage[topic]; ok {
		fmt.Fprint(stdout, u)
		return 0
	}
	fmt.Fprintf(stderr, "pilot-sessions: unknown command %q\n%s", topic, usage)
	return 2
}
