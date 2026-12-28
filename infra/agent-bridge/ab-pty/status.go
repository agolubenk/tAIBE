package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// Session status without hook forwarders.
//
// Upstream ab-pty learns the agent's state from Claude Code hooks calling
// /api/hook. The bridge deliberately does not install hook forwarders (they
// are host-wide edits and they bypass nothing we need), so in tmux mode the
// status comes from the same source team_status.py reads: the session files
// Claude Code writes to ~/.claude/sessions/<pid>.json (pid, cwd, status).

type claudeSessionFile struct {
	PID    int    `json:"pid"`
	Cwd    string `json:"cwd"`
	Status string `json:"status"`
	Name   string `json:"name"`
}

func claudeSessionsDir() string {
	if v := strings.TrimSpace(os.Getenv("AB_PTY_CLAUDE_SESSIONS_DIR")); v != "" {
		return v
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".claude", "sessions")
}

func readClaudeSessions() []claudeSessionFile {
	dir := claudeSessionsDir()
	if dir == "" {
		return nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var out []claudeSessionFile
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			continue
		}
		var sf claudeSessionFile
		if json.Unmarshal(data, &sf) != nil || sf.PID <= 0 {
			continue
		}
		out = append(out, sf)
	}
	return out
}

// mapTeamStatus turns a Claude Code session status into the vocabulary the
// canvas understands (idle / working / tool:<cmd>).
func mapTeamStatus(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "waiting":
		return "waiting"
	case "busy", "working":
		return "working"
	case "idle":
		return "idle"
	}
	return ""
}

// teamStatusForCwd returns the status of the youngest session whose cwd
// matches the pane's working directory. Empty when none matches.
func teamStatusForCwd(cwd string) string {
	if cwd == "" {
		return ""
	}
	best := claudeSessionFile{}
	for _, sf := range readClaudeSessions() {
		if sf.Cwd == cwd && sf.PID > best.PID {
			best = sf
		}
	}
	if best.PID == 0 {
		return ""
	}
	if !pidAlive(best.PID) {
		return ""
	}
	return mapTeamStatus(best.Status)
}

func pidAlive(pid int) bool {
	return syscall.Kill(pid, 0) == nil
}
