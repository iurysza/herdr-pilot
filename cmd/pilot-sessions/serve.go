package main

import (
	"encoding/json"
	"io"
	"math"
	"strings"
	"time"

	"github.com/iurysza/herdr-pilot/internal/daemon"
)

func (a args) stateDir() string { return or(a.str("state-dir"), daemon.DefaultStateDir()) }

// runServe: pilot-sessions serve [--detach|--stop|--status] [--idle-ms n]
// [--db p] [--state-dir d] [--tags-file p] [--home h] [--no-watch] [--no-hc]
func runServe(a args, out io.Writer) int {
	stateDir := a.stateDir()
	dbPath := or(a.str("db"), defaultDBPath())
	idleMs := int64(daemon.DefaultIdleMs)
	if a.has("idle-ms") {
		n := a.num("idle-ms")
		if math.IsNaN(n) || n < 0 {
			emit(out, map[string]any{"ok": false, "error": "--idle-ms must be a non-negative number"}, false) //nolint:errcheck
			return 2
		}
		idleMs = int64(n)
	}
	switch {
	case a.bools["stop"]:
		emit(out, map[string]any{"ok": true, "stopped": daemon.Stop(stateDir)}, false) //nolint:errcheck
		return 0
	case a.bools["status"]:
		emit(out, daemon.Status(stateDir), false) //nolint:errcheck
		return 0
	case a.bools["detach"]:
		res := daemon.Detach(daemon.LaunchOptions{
			StateDir: stateDir, DBPath: dbPath, IdleMs: idleMs, Home: a.str("home"),
			TagsFile: a.str("tags-file"), NoWatch: a.bools["no-watch"], NoHC: a.bools["no-hc"],
		})
		emit(out, res, false) //nolint:errcheck
		if !res.OK {
			return 1
		}
		return 0
	}
	err := daemon.RunForeground(daemon.Options{
		StateDir: stateDir, DBPath: dbPath, IdleMs: idleMs, Home: a.str("home"),
		TagsFile: a.str("tags-file"), NoWatch: a.bools["no-watch"], NoHC: a.bools["no-hc"],
	})
	if err != nil {
		emit(out, map[string]any{"ok": false, "error": err.Error()}, false) //nolint:errcheck
		return 1
	}
	return 0
}

// daemonOps are the commands the warm daemon can answer (Node parity, plus tag/inspect-session).
var daemonOps = map[string]bool{"search": true, "list": true, "read": true, "context": true, "facets": true, "skill-counts": true, "stats": true, "inspect-session": true}

func kebabToCamel(k string) string {
	parts := strings.Split(k, "-")
	for i := 1; i < len(parts); i++ {
		if parts[i] != "" {
			parts[i] = strings.ToUpper(parts[i][:1]) + parts[i][1:]
		}
	}
	return strings.Join(parts, "")
}

// cliSkip are flags that configure the CLI itself, not the query.
var cliSkip = map[string]bool{"db": true, "state-dir": true, "home": true, "tags-file": true, "direct": true, "no-daemon": true, "no-sync": true, "rebuild": true, "json": true}

func rpcParams(cmd string, a args) map[string]any {
	p := map[string]any{}
	for k, v := range a.vals {
		if !cliSkip[k] {
			p[kebabToCamel(k)] = v
		}
	}
	for k, v := range a.lists {
		if !cliSkip[k] {
			p[kebabToCamel(k)] = v
		}
	}
	for k := range a.bools {
		if !cliSkip[k] {
			p[kebabToCamel(k)] = true
		}
	}
	switch cmd {
	case "search":
		if !a.has("query") {
			p["query"] = strings.Join(a.pos[1:], " ")
		}
		if a.str("limit") == "" {
			p["limit"] = 40 // CLI default (daemon default is 20)
		}
	case "read", "context":
		if a.str("session") == "" && len(a.pos) > 1 {
			p["session"] = a.pos[1]
		}
	case "sync":
		return map[string]any{"path": a.str("path")}
	}
	return p
}

// viaDaemon answers cmd from a healthy warm daemon serving the same DB.
// ok=false means "run in-process".
func viaDaemon(cmd string, a args, dbPath string, out io.Writer) (int, bool) {
	if a.bools["direct"] || a.bools["no-daemon"] || a.bools["rebuild"] {
		return 0, false
	}
	if !daemonOps[cmd] && !(cmd == "sync" && a.str("path") != "") {
		return 0, false
	}
	st, tok := daemon.LiveState(a.stateDir())
	if st == nil || !daemon.SameDB(st.DBPath, dbPath) {
		return 0, false
	}
	op := cmd
	if op == "context" {
		op = "read"
	}
	line, err := daemon.RPC(st.Port, tok, op, rpcParams(cmd, a), 300*time.Millisecond)
	if err != nil {
		return 0, false
	}
	var m map[string]json.RawMessage
	if json.Unmarshal(line, &m) != nil {
		return 0, false
	}
	var ok bool
	if json.Unmarshal(m["ok"], &ok) != nil {
		return 0, false
	}
	if !ok {
		var code, errMsg string
		_ = json.Unmarshal(m["code"], &code)
		_ = json.Unmarshal(m["error"], &errMsg)
		// Older warm daemons may not support newer ops (e.g. inspect-session):
		// fall back to in-process cleanly without writing the daemon error.
		if code == "INVALID_REQUEST" && strings.HasPrefix(errMsg, "Unknown op:") {
			return 0, false
		}
		payload := stripID(line)
		out.Write(append(payload, '\n')) //nolint:errcheck
		if code == "INVALID_REQUEST" {
			return 2, true
		}
		return 1, true
	}
	// Drop the frame id, keep everything else byte-for-byte in order.
	payload := stripID(line)
	out.Write(append(payload, '\n')) //nolint:errcheck
	return 0, true
}

// stripID removes the leading `"id":<v>,` that the daemon always writes first.
func stripID(line []byte) []byte {
	const pfx = `{"id":`
	s := string(line)
	if !strings.HasPrefix(s, pfx) {
		return line
	}
	dec := json.NewDecoder(strings.NewReader(s[len(pfx):]))
	var v json.RawMessage
	if dec.Decode(&v) != nil {
		return line
	}
	rest := strings.TrimLeft(s[len(pfx)+int(dec.InputOffset()):], " ")
	if strings.HasPrefix(rest, ",") {
		return []byte("{" + rest[1:])
	}
	return []byte("{" + rest)
}
