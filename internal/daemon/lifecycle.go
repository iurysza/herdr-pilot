package daemon

import (
	"errors"
	"os"
	"os/exec"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// DetachResult is printed by `serve --detach` (same fields as Node).
type DetachResult struct {
	OK     bool   `json:"ok"`
	Port   int    `json:"port,omitempty"`
	PID    int    `json:"pid,omitempty"`
	DBPath string `json:"dbPath,omitempty"`
	Token  string `json:"token,omitempty"`
	Reused bool   `json:"reused"`
	Engine string `json:"engine,omitempty"`
	MS     int64  `json:"ms"`
	Error  string `json:"error,omitempty"`
}

// StatusResult is printed by `serve --status`.
type StatusResult struct {
	OK            bool    `json:"ok"`
	Running       bool    `json:"running"`
	StateDir      string  `json:"stateDir,omitempty"`
	StalePID      int     `json:"stalePid,omitempty"`
	Version       int     `json:"version,omitempty"`
	SchemaVersion string  `json:"schemaVersion,omitempty"`
	PID           int     `json:"pid,omitempty"`
	Port          int     `json:"port,omitempty"`
	DBPath        string  `json:"dbPath,omitempty"`
	StartedAt     int64   `json:"startedAt,omitempty"`
	Engine        string  `json:"engine,omitempty"`
	Indexing      bool    `json:"indexing"`
	Remaining     float64 `json:"remaining"`
}

// LaunchOptions are passed through to the detached child.
type LaunchOptions struct {
	Exe      string // defaults to os.Executable()
	StateDir string
	DBPath   string
	IdleMs   int64
	Home     string
	TagsFile string
	NoWatch  bool
	NoHC     bool
	Wait     time.Duration // default 3 s
}

// Healthy returns state+token when a live v2 daemon answers ping for dbPath.
func Healthy(stateDir, dbPath string, timeout time.Duration) (*State, string) {
	st, tok := LiveState(stateDir)
	if st == nil || (dbPath != "" && !SameDB(st.DBPath, dbPath)) {
		return nil, ""
	}
	if p := Ping(st.Port, tok, timeout); p == nil || p.Version != ProtocolVersion {
		return nil, ""
	}
	return st, tok
}

// Detach reuses a healthy daemon or spawns a detached one and waits for ping.
func Detach(o LaunchOptions) DetachResult {
	t0 := time.Now()
	ms := func() int64 { return time.Since(t0).Milliseconds() }
	if err := os.MkdirAll(o.StateDir, 0o700); err != nil {
		return DetachResult{Error: err.Error(), MS: ms()}
	}
	if st, tok := Healthy(o.StateDir, o.DBPath, 400*time.Millisecond); st != nil {
		return DetachResult{OK: true, Port: st.Port, PID: st.PID, DBPath: st.DBPath, Token: tok, Reused: true, Engine: st.Engine, MS: ms()}
	}
	if st, _ := ReadState(o.StateDir); st != nil && PIDAlive(st.PID) {
		Stop(o.StateDir)
	}
	exe := o.Exe
	if exe == "" {
		var err error
		if exe, err = os.Executable(); err != nil {
			return DetachResult{Error: err.Error(), MS: ms()}
		}
	}
	argv := []string{"serve", "--state-dir", o.StateDir, "--db", o.DBPath, "--idle-ms", strconv.FormatInt(o.IdleMs, 10)}
	if o.Home != "" {
		argv = append(argv, "--home", o.Home)
	}
	if o.TagsFile != "" {
		argv = append(argv, "--tags-file", o.TagsFile)
	}
	if o.NoWatch {
		argv = append(argv, "--no-watch")
	}
	if o.NoHC {
		argv = append(argv, "--no-hc")
	}
	logf, err := os.OpenFile(logPath(o.StateDir), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return DetachResult{Error: err.Error(), MS: ms()}
	}
	cmd := exec.Command(exe, argv...)
	cmd.Stdin = nil
	cmd.Env = daemonEnv(os.Environ())
	cmd.Stdout = logf
	cmd.Stderr = logf
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		logf.Close()
		return DetachResult{Error: err.Error(), MS: ms()}
	}
	logf.Close()
	child := cmd.Process.Pid
	// Reap the child if it dies while we wait, so PIDAlive sees it gone.
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()

	wait := o.Wait
	if wait <= 0 {
		wait = 3 * time.Second
	}
	deadline := time.Now().Add(wait)
	for time.Now().Before(deadline) {
		select {
		case <-exited:
			// Lost the single-instance race: another daemon may now be healthy.
			if st, tok := Healthy(o.StateDir, o.DBPath, 300*time.Millisecond); st != nil {
				return DetachResult{OK: true, Port: st.Port, PID: st.PID, DBPath: st.DBPath, Token: tok, Reused: true, Engine: st.Engine, MS: ms()}
			}
			return DetachResult{Error: "Pilot session daemon exited during start (see daemon.log).", MS: ms()}
		case <-time.After(2 * time.Millisecond):
		}
		st, tok := ReadState(o.StateDir)
		if st == nil || tok == "" || st.PID != child || st.Version != ProtocolVersion {
			continue
		}
		if p := Ping(st.Port, tok, 300*time.Millisecond); p != nil && p.Version == ProtocolVersion {
			return DetachResult{OK: true, Port: st.Port, PID: st.PID, DBPath: st.DBPath, Token: tok, Engine: st.Engine, MS: ms()}
		}
	}
	return DetachResult{Error: "Pilot session daemon did not start within 3s.", MS: ms()}
}

// Stop asks a running daemon to shut down (RPC, then SIGTERM) and removes a
// stale daemon.json. Reports whether a daemon was stopped.
func Stop(stateDir string) bool {
	st, tok := ReadState(stateDir)
	stopped := false
	if st != nil && st.Port > 0 && tok != "" && PIDAlive(st.PID) {
		if line, err := RPC(st.Port, tok, "shutdown", nil, 600*time.Millisecond); err == nil && len(line) > 0 {
			stopped = true
		}
	}
	if st != nil && PIDAlive(st.PID) {
		for i := 0; i < 40 && PIDAlive(st.PID) && !isZombie(st.PID); i++ {
			time.Sleep(25 * time.Millisecond)
		}
		if PIDAlive(st.PID) && !isZombie(st.PID) {
			if syscall.Kill(st.PID, syscall.SIGTERM) == nil {
				stopped = true
			}
			for i := 0; i < 20 && PIDAlive(st.PID) && !isZombie(st.PID); i++ {
				time.Sleep(25 * time.Millisecond)
			}
		}
	}
	if cur, _ := ReadState(stateDir); cur != nil && (!PIDAlive(cur.PID) || isZombie(cur.PID)) {
		os.Remove(statePath(stateDir))
	}
	if stopped {
		waitUnlocked(stateDir, 5*time.Second)
	}
	return stopped
}

// waitUnlocked blocks until no process holds daemon.lock, so a `--detach`
// right after `--stop` never races the old daemon's teardown.
func waitUnlocked(stateDir string, max time.Duration) bool {
	deadline := time.Now().Add(max)
	for {
		f, err := acquireLock(stateDir)
		if err == nil {
			f.Close()
			return true
		}
		if !errors.Is(err, ErrAlreadyRunning) || time.Now().After(deadline) {
			return false
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// isZombie is true for an exited-but-unreaped child (tests spawn the daemon
// as a child of the test process).
func isZombie(pid int) bool {
	out, err := exec.Command("ps", "-o", "stat=", "-p", strconv.Itoa(pid)).Output()
	return err == nil && len(out) > 0 && out[0] == 'Z'
}

// Status reports the daemon in stateDir.
func Status(stateDir string) StatusResult {
	st, tok := ReadState(stateDir)
	if st == nil || st.Port <= 0 || tok == "" || !PIDAlive(st.PID) {
		return StatusResult{OK: true, Running: false, StateDir: stateDir}
	}
	p := Ping(st.Port, tok, 400*time.Millisecond)
	if p == nil {
		return StatusResult{OK: true, Running: false, StalePID: st.PID, StateDir: stateDir}
	}
	return StatusResult{
		OK: true, Running: true, StateDir: stateDir, Version: st.Version, SchemaVersion: st.SchemaVersion,
		PID: st.PID, Port: st.Port, DBPath: st.DBPath, StartedAt: st.StartedAt, Engine: st.Engine,
		Indexing: p.Indexing, Remaining: p.Remaining,
	}
}

// ErrAlreadyRunning means another daemon holds the state-dir lock.
var ErrAlreadyRunning = errors.New("another pilot-sessions daemon is running for this state dir")

// acquireLock takes a non-blocking exclusive flock on daemon.lock. The fd is
// held for the process lifetime; the kernel drops it on exit or crash, so a
// stale lock can never outlive its daemon.
func acquireLock(stateDir string) (*os.File, error) {
	f, err := os.OpenFile(lockPath(stateDir), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, ErrAlreadyRunning
		}
		return nil, err
	}
	return f, nil
}

// RunForeground runs the daemon until SIGTERM/SIGINT, `shutdown`, or idle.
func RunForeground(o Options) error {
	if o.StateDir == "" {
		o.StateDir = DefaultStateDir()
	}
	if err := os.MkdirAll(o.StateDir, 0o700); err != nil {
		return err
	}
	lock, err := acquireLock(o.StateDir)
	if err != nil {
		return err
	}
	defer lock.Close()
	var closer interface{ Close() error }
	if o.Logf == nil {
		o.Logf, closer = FileLogger(o.StateDir)
		if closer != nil {
			defer closer.Close()
		}
	}
	s, err := Start(o)
	if err != nil {
		return err
	}
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM, syscall.SIGINT)
	defer signal.Stop(sig)
	select {
	case v := <-sig:
		s.Shutdown(v.String())
	case <-s.Done():
	}
	<-s.Done()
	return nil
}

// daemonEnv adds GODEBUG=madvdontneed=1 for the detached daemon unless the
// caller set GODEBUG. On macOS the default MADV_FREE leaves pages the Go
// scavenger released in the process footprint; MADV_DONTNEED drops them.
// Measured on a warm 7.7k-session DB: idle footprint 15 MB -> 10 MB.
func daemonEnv(env []string) []string {
	for _, kv := range env {
		if strings.HasPrefix(kv, "GODEBUG=") {
			return env
		}
	}
	return append(env, "GODEBUG=madvdontneed=1")
}
