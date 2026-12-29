package main

import (
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
)

// Tmux hosting (OPS-82 phase 2): a session lives apart from its window.
//
// The daemon does not start shells, claude or new windows: roles are opened
// only by eval/tools/spawn_session.sh (the memory gate and lineage records
// belong to it). ab-pty attaches to an existing window of the team's tmux
// server (`tmux -L agents`) through a per-connection grouped view session,
// so two browser tabs see their own windows and the role's processes stay
// with tmux when the browser or even the daemon detaches.

func tmuxEnabled() bool {
	v := strings.TrimSpace(os.Getenv("AB_PTY_TMUX"))
	return v == "" || (v != "0" && v != "false")
}

func tmuxSocket() string {
	if s := strings.TrimSpace(os.Getenv("AB_PTY_TMUX_SOCKET")); s != "" {
		return s
	}
	return "agents"
}

func tmuxArgs(args ...string) []string {
	return append([]string{"-L", tmuxSocket()}, args...)
}

func runTmux(args ...string) (string, error) {
	cmd := exec.Command("tmux", tmuxArgs(args...)...)
	out, err := cmd.Output()
	return strings.TrimSpace(string(out)), err
}

type tmuxWindow struct {
	ID      string
	Session string
	Index   string
	Name    string
	PID     int
	Cwd     string
}

const tmuxViewPrefix = "ab-"

// listTmuxWindows returns the team's windows (view sessions of this daemon
// are skipped, so an attached tab never looks like a role).
func listTmuxWindows() []tmuxWindow {
	out, err := runTmux("list-windows", "-a", "-F",
		"#{window_id}\t#{session_name}\t#{window_index}\t#{window_name}\t#{pane_pid}\t#{pane_current_path}")
	if err != nil {
		return nil
	}
	var wins []tmuxWindow
	seen := map[string]bool{}
	for _, line := range strings.Split(out, "\n") {
		f := strings.Split(line, "\t")
		if len(f) < 6 || seen[f[0]] {
			continue
		}
		if strings.HasPrefix(f[1], tmuxViewPrefix) {
			continue
		}
		seen[f[0]] = true
		pid, _ := strconv.Atoi(f[4])
		wins = append(wins, tmuxWindow{ID: f[0], Session: f[1], Index: f[2], Name: f[3], PID: pid, Cwd: f[5]})
	}
	return wins
}

func tmuxWindowByID(id string) (tmuxWindow, bool) {
	for _, w := range listTmuxWindows() {
		if w.ID == id {
			return w, true
		}
	}
	return tmuxWindow{}, false
}

// tmuxFindWindow resolves a session name to an existing team window: exact
// window name, window id (`@3`) or pane id (`%4`). It never creates a window.
func tmuxFindWindow(name string) (tmuxWindow, error) {
	if name == "" {
		return tmuxWindow{}, fmt.Errorf("tmux window name is required")
	}
	if w, ok := tmuxWindowByID(name); ok {
		return w, nil
	}
	for _, w := range listTmuxWindows() {
		if w.Name == name {
			return w, nil
		}
	}
	// A pane id selects the window that owns the pane.
	if strings.HasPrefix(name, "%") {
		if id, err := runTmux("display-message", "-p", "-t", name, "#{window_id}"); err == nil {
			if w, ok := tmuxWindowByID(strings.TrimSpace(id)); ok {
				return w, nil
			}
		}
	}
	return tmuxWindow{}, fmt.Errorf("tmux window %q not found (roles are opened by eval/tools/spawn_session.sh)", name)
}

func tmuxViewSessionName(sessionID string) string {
	var b strings.Builder
	for _, r := range sessionID {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_':
			b.WriteRune(r)
		default:
			b.WriteRune('_')
		}
	}
	return tmuxViewPrefix + b.String()
}

// tmuxOpenView creates a grouped view session for one browser connection and
// selects the requested window in it. Grouped sessions share the windows but
// keep their own current window, so two tabs never steal each other's view.
func tmuxOpenView(view string, w tmuxWindow) error {
	if _, err := runTmux("new-session", "-d", "-s", view, "-t", "="+w.Session); err != nil {
		return fmt.Errorf("tmux grouped session %s: %w", view, err)
	}
	if _, err := runTmux("select-window", "-t", view+":"+w.Index); err != nil {
		tmuxCloseView(view)
		return fmt.Errorf("tmux select-window %s:%s: %w", view, w.Index, err)
	}
	return nil
}

func tmuxCloseView(view string) {
	if view == "" {
		return
	}
	runTmux("kill-session", "-t", view)
}

func tmuxAttachCommand(view string) *exec.Cmd {
	cmd := exec.Command("tmux", tmuxArgs("attach", "-t", view)...)
	// A web terminal does not need the alternate screen; without it the
	// scrollback stays in the ring and the browser owns the history.
	cmd.Env = []string{
		"TERM=xterm-256color",
		"COLORTERM=truecolor",
		"LANG=en_US.UTF-8",
		"LC_ALL=en_US.UTF-8",
		"CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1",
	}
	if home, err := os.UserHomeDir(); err == nil {
		cmd.Env = append(cmd.Env, "HOME="+home)
	}
	if u := os.Getenv("USER"); u != "" {
		cmd.Env = append(cmd.Env, "USER="+u, "LOGNAME="+u)
	}
	return cmd
}

// sessionProcesses lists the processes under the session's tmux window in
// tmux mode, or under the PTY process otherwise.
func sessionProcesses(s *Session) []ProcessInfo {
	if tmuxEnabled() {
		if w, ok := tmuxWindowByID(s.TmuxTarget); ok && w.PID > 0 {
			return getChildProcesses(w.PID)
		}
		return []ProcessInfo{}
	}
	if s.Cmd == nil || s.Cmd.Process == nil {
		return []ProcessInfo{}
	}
	return getChildProcesses(s.Cmd.Process.Pid)
}

// tmuxStatus maps the Claude Code session file of the window's cwd to a
// canvas status. The bridge installs no hook forwarder; the source is the
// same one team_status.py reads.
func tmuxStatus(s *Session) string {
	if !tmuxEnabled() {
		return getAiStatus(s.ID)
	}
	if w, ok := tmuxWindowByID(s.TmuxTarget); ok {
		return teamStatusForCwd(w.Cwd)
	}
	return ""
}
