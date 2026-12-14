// Package daemon is the warm loopback TCP NDJSON server for the Pilot session
// index (protocol v2). It is wire compatible with mod/pilot/session-daemon.mjs:
// same daemon.json / daemon.token files, same frames, same error codes.
package daemon

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"syscall"
	"time"
)

const (
	// ProtocolVersion is daemon.json "version" and ping "version".
	ProtocolVersion = 2
	// MaxFrameBytes caps one NDJSON request line.
	MaxFrameBytes = 256 * 1024
	// MaxLogBytes truncates daemon.log on start.
	MaxLogBytes = 1024 * 1024
	// DefaultIdleMs is the idle auto-exit (15 minutes).
	DefaultIdleMs = 15 * 60 * 1000
)

// State is daemon.json.
type State struct {
	Version       int    `json:"version"`
	SchemaVersion string `json:"schemaVersion"`
	Host          string `json:"host"`
	Port          int    `json:"port"`
	PID           int    `json:"pid"`
	DBPath        string `json:"dbPath"`
	StartedAt     int64  `json:"startedAt"`
	Engine        string `json:"engine"`
}

// DefaultStateDir is ${XDG_CACHE_HOME:-~/.cache}/pilot.
func DefaultStateDir() string {
	base := os.Getenv("XDG_CACHE_HOME")
	if base == "" {
		home, _ := os.UserHomeDir()
		base = filepath.Join(home, ".cache")
	}
	return filepath.Join(base, "pilot")
}

func statePath(dir string) string { return filepath.Join(dir, "daemon.json") }
func tokenPath(dir string) string { return filepath.Join(dir, "daemon.token") }
func logPath(dir string) string   { return filepath.Join(dir, "daemon.log") }
func lockPath(dir string) string  { return filepath.Join(dir, "daemon.lock") }

// writeAtomic0600 writes via tmp + rename so readers never see a torn file.
func writeAtomic0600(target string, content []byte) error {
	tmp := target + ".tmp." + strconv.Itoa(os.Getpid()) + "." + strconv.FormatInt(time.Now().UnixNano(), 36)
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	if _, err := f.Write(content); err != nil {
		f.Close()
		os.Remove(tmp)
		return err
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return err
	}
	_ = os.Chmod(tmp, 0o600)
	if err := os.Rename(tmp, target); err != nil {
		os.Remove(tmp)
		return err
	}
	return nil
}

func newToken() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// ReadState returns daemon.json and the token, or nil/"" when absent.
func ReadState(dir string) (*State, string) {
	var st *State
	if b, err := os.ReadFile(statePath(dir)); err == nil {
		var s State
		if json.Unmarshal(b, &s) == nil {
			st = &s
		}
	}
	tok := ""
	if b, err := os.ReadFile(tokenPath(dir)); err == nil {
		tok = string(trimSpace(b))
	}
	return st, tok
}

func trimSpace(b []byte) []byte {
	for len(b) > 0 && (b[len(b)-1] == '\n' || b[len(b)-1] == '\r' || b[len(b)-1] == ' ') {
		b = b[:len(b)-1]
	}
	return b
}

// PIDAlive mirrors process.kill(pid, 0) (EPERM counts as alive).
func PIDAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

// LiveState returns state+token when daemon.json describes a live v2 daemon
// (pid alive, port set, token present). It never connects.
func LiveState(dir string) (*State, string) {
	st, tok := ReadState(dir)
	if st == nil || tok == "" || st.Version != ProtocolVersion || st.Port <= 0 || !PIDAlive(st.PID) {
		return nil, ""
	}
	return st, tok
}

// SameDB reports whether two DB paths name the same file.
func SameDB(a, b string) bool {
	if a == b {
		return true
	}
	ca, errA := filepath.Abs(a)
	cb, errB := filepath.Abs(b)
	if errA != nil || errB != nil {
		return false
	}
	if ca == cb {
		return true
	}
	ra, errA := filepath.EvalSymlinks(ca)
	rb, errB := filepath.EvalSymlinks(cb)
	return errA == nil && errB == nil && ra == rb
}

// RPC sends one request and returns the raw response line (without the
// trailing newline), or an error on connect/timeout/close.
func RPC(port int, token, op string, params any, timeout time.Duration) ([]byte, error) {
	deadline := time.Now().Add(timeout)
	conn, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), timeout)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	_ = conn.SetDeadline(deadline)
	if params == nil {
		params = map[string]any{}
	}
	frame, err := json.Marshal(map[string]any{"id": 1, "token": token, "op": op, "params": params})
	if err != nil {
		return nil, err
	}
	if _, err := conn.Write(append(frame, '\n')); err != nil {
		return nil, err
	}
	r := bufio.NewReaderSize(conn, 64*1024)
	var line []byte
	for {
		chunk, isPrefix, err := r.ReadLine()
		if err != nil {
			return nil, err
		}
		line = append(line, chunk...)
		if !isPrefix {
			break
		}
	}
	return line, nil
}

// Pong is the subset of a ping response used by lifecycle commands.
type Pong struct {
	OK        bool    `json:"ok"`
	Version   int     `json:"version"`
	Indexing  bool    `json:"indexing"`
	Remaining float64 `json:"remaining"`
	Engine    string  `json:"engine"`
}

// Ping returns the decoded pong or nil.
func Ping(port int, token string, timeout time.Duration) *Pong {
	line, err := RPC(port, token, "ping", nil, timeout)
	if err != nil {
		return nil
	}
	var p Pong
	if json.Unmarshal(line, &p) != nil || !p.OK {
		return nil
	}
	return &p
}
