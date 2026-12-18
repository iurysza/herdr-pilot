package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestHelpHasNoSideEffects: help on the root and every subcommand prints usage,
// exits 0 and never creates the DB, tags ledger, daemon state or any file.
func TestHelpHasNoSideEffects(t *testing.T) {
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	t.Setenv("HOME", home)
	t.Setenv("XDG_CACHE_HOME", filepath.Join(dir, "cache"))
	t.Setenv("XDG_STATE_HOME", filepath.Join(dir, "state"))
	db := filepath.Join(dir, "s.sqlite")
	tf := filepath.Join(dir, "tags.jsonl")

	cmds := []string{"search", "read", "context", "list", "facets", "skill-counts", "stats", "tag", "sync", "inspect-session", "serve"}
	var cases [][]string
	cases = append(cases, []string{"--help"}, []string{"-h"}, []string{"help"})
	for _, c := range cmds {
		cases = append(cases,
			[]string{c, "--help"},
			[]string{c, "-h"},
			[]string{"help", c},
			[]string{c, "--db", db, "--tags-file", tf, "--state-dir", dir, "--home", home, "--help"},
		)
	}
	cases = append(cases, []string{"sync", "--db", db, "--all", "--rebuild", "-h"},
		[]string{"tag", "--db", db, "--tags-file", tf, "--agent", "pi", "--id", "x", "--tag", "k=v", "--help"})

	for _, c := range cases {
		var out, errb bytes.Buffer
		code := run(c, &out, &errb)
		if code != 0 {
			t.Errorf("%v: exit %d, want 0 (stderr %q)", c, code, errb.String())
		}
		if !strings.Contains(out.String(), "Usage: pilot-sessions") {
			t.Errorf("%v: no usage on stdout: %q", c, out.String())
		}
		if strings.Contains(out.String(), `"ok"`) {
			t.Errorf("%v: ran the command: %q", c, out.String())
		}
	}
	if !strings.Contains(runHelp(t, "sync", "--help"), "--max-to-index") {
		t.Error("sync help missing sync flags")
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		var names []string
		for _, e := range entries {
			names = append(names, e.Name())
		}
		t.Fatalf("help wrote files: %v", names)
	}
}

func TestHelpUnknownCommand(t *testing.T) {
	var out, errb bytes.Buffer
	if code := run([]string{"help", "bogus"}, &out, &errb); code != 2 {
		t.Fatalf("help bogus: exit %d, want 2", code)
	}
}

func runHelp(t *testing.T, args ...string) string {
	t.Helper()
	var out, errb bytes.Buffer
	run(args, &out, &errb)
	return out.String()
}
