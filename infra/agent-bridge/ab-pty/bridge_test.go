package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"
)

func TestHistoryRingCapsAt256K(t *testing.T) {
	h := NewHistory()
	chunk := bytes.Repeat([]byte("a"), 1000)
	for i := 0; i < 400; i++ { // 400 KB
		h.Append(chunk)
	}
	if h.Len() != historyMaxBytes {
		t.Fatalf("Len=%d, want %d", h.Len(), historyMaxBytes)
	}
	if h.Total() != 400000 {
		t.Fatalf("Total=%d, want 400000", h.Total())
	}
	if h.Start() != 400000-historyMaxBytes {
		t.Fatalf("Start=%d", h.Start())
	}
	tail, start := h.Tail(historyInitialBytes)
	if len(tail) != historyInitialBytes {
		t.Fatalf("tail len=%d, want %d", len(tail), historyInitialBytes)
	}
	if start != h.Total()-int64(historyInitialBytes) {
		t.Fatalf("tail start=%d", start)
	}
	if len(h.Text()) != historyMaxBytes {
		t.Fatalf("Text len=%d", len(h.Text()))
	}
}

func TestHistoryTailDropsPartialUTF8(t *testing.T) {
	h := NewHistory()
	// 4-byte runes; tail cuts 2 bytes into a rune when n is not a multiple of 4.
	h.Append([]byte(strings.Repeat("😀", 100)))
	tail, start := h.Tail(11)
	if !utf8.Valid(tail) {
		t.Fatalf("tail is not valid UTF-8: %q", tail)
	}
	if len(tail) != 8 {
		t.Fatalf("expected 8 bytes after dropping the partial rune, got %d", len(tail))
	}
	if h.Total()-start != int64(len(tail)) {
		t.Fatalf("offset mismatch: total-start=%d len=%d", h.Total()-start, len(tail))
	}
}

func TestHistoryBytesClampAndMissing(t *testing.T) {
	h := NewHistory()
	h.Append([]byte("hello"))
	if _, ok := h.Bytes(100, 200); ok {
		t.Fatal("expected no bytes for an out-of-range window")
	}
	data, ok := h.Bytes(0, 5)
	if !ok || string(data) != "hello" {
		t.Fatalf("Bytes(0,5)=%q ok=%v", data, ok)
	}
}

func TestHistoryTailLines(t *testing.T) {
	h := NewHistory()
	h.Append([]byte("a\nb\nc\nd"))
	lines := h.TailLines(2)
	if len(lines) != 2 || lines[0] != "c" || lines[1] != "d" {
		t.Fatalf("TailLines(2)=%q", lines)
	}
}

func TestResolveBindAddrLoopbackAndRefusal(t *testing.T) {
	if got, err := resolveBindAddr("", "8421"); err != nil || got != "127.0.0.1:8421" {
		t.Fatalf("default bind: got %q err %v", got, err)
	}
	if got, err := resolveBindAddr("127.0.0.1", "8421"); err != nil || got != "127.0.0.1:8421" {
		t.Fatalf("loopback bind: got %q err %v", got, err)
	}
	for _, bad := range []string{"0.0.0.0", "*", "::", "8.8.8.8", "lo"} {
		if _, err := resolveBindAddr(bad, "8421"); err == nil {
			t.Fatalf("expected refusal for %q", bad)
		}
	}
}

func TestUpgraderNegotiatesPerMessageDeflate(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		c.EnableWriteCompression(true)
		_, msg, err := c.ReadMessage()
		if err == nil {
			_ = c.WriteMessage(websocket.TextMessage, msg)
		}
	}))
	defer srv.Close()

	dialer := websocket.Dialer{EnableCompression: true}
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	ws, resp, err := dialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer ws.Close()
	if ext := resp.Header.Get("Sec-WebSocket-Extensions"); !strings.Contains(ext, "permessage-deflate") {
		t.Fatalf("expected permessage-deflate, got %q", ext)
	}
}

func TestWebSocketAttachSendsTailAndServesOlder(t *testing.T) {
	initTestDB()
	sessionsMu.Lock()
	sessions = make(map[string]*Session)
	sessionsMu.Unlock()

	s := &Session{ID: "pty_hist", Name: "hist", ProjectPath: "/tmp", Alive: true,
		Clients: map[*SafeConn]bool{}, History: NewHistory(), CreatedAt: time.Now()}
	s.History.Append(bytes.Repeat([]byte("x"), 1024))
	s.History.Append(bytes.Repeat([]byte("y"), historyInitialBytes)) // 64K tail
	s.History.Append([]byte("TAIL"))
	sessionsMu.Lock()
	sessions[s.ID] = s
	sessionsMu.Unlock()

	srv := httptest.NewServer(http.HandlerFunc(handleWebSocket))
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
	ws, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer ws.Close()
	ws.WriteJSON(map[string]interface{}{"action": "attach", "pty_id": s.ID, "rows": 24, "cols": 80, "request_scrollback": true})

	var ready bool
	var meta map[string]interface{}
	var firstOutputLen int
	ws.SetReadDeadline(time.Now().Add(3 * time.Second))
	for !ready || meta == nil || firstOutputLen == 0 {
		tp, msg, err := ws.ReadMessage()
		if err != nil {
			t.Fatalf("read: %v", err)
		}
		var m map[string]interface{}
		json.Unmarshal(msg, &m)
		switch m["type"] {
		case "ready":
			ready = true
		case "history_meta":
			meta = m
		case "output":
			if tp == websocket.TextMessage {
				firstOutputLen = len(m["data"].(string))
			}
		}
	}
	if firstOutputLen != historyInitialBytes {
		t.Fatalf("attach output=%d, want %d", firstOutputLen, historyInitialBytes)
	}
	start := int64(meta["start"].(float64))
	if int64(meta["total"].(float64))-start != int64(historyInitialBytes) {
		t.Fatalf("history_meta start/total mismatch: %v", meta)
	}
	ws.WriteJSON(map[string]interface{}{"type": "history_request", "req_id": 7, "before": start, "limit": 4096})
	for {
		ws.SetReadDeadline(time.Now().Add(3 * time.Second))
		_, msg, err := ws.ReadMessage()
		if err != nil {
			t.Fatalf("read history: %v", err)
		}
		var m map[string]interface{}
		json.Unmarshal(msg, &m)
		if m["type"] == "history" {
			if int(m["req_id"].(float64)) != 7 {
				t.Fatalf("req_id=%v", m["req_id"])
			}
			if len(m["data"].(string)) != 1028 {
				t.Fatalf("history chunk=%d, want 1028 (1024 prefix + TAIL)", len(m["data"].(string)))
			}
			break
		}
	}
}

func TestTmuxFindWindowRefusesMissing(t *testing.T) {
	if _, err := exec.LookPath("tmux"); err != nil {
		t.Skip("tmux not installed")
	}
	t.Setenv("AB_PTY_TMUX", "1")
	t.Setenv("AB_PTY_TMUX_SOCKET", fmt.Sprintf("abpty-test-miss-%d", os.Getpid()))
	if _, err := tmuxFindWindow("no-such-window-xyz"); err == nil {
		t.Fatal("tmuxFindWindow must not create a window")
	}
}

func TestTmuxAttachUsesIsolatedViewSession(t *testing.T) {
	if _, err := exec.LookPath("tmux"); err != nil {
		t.Skip("tmux not installed")
	}
	initTestDB()
	t.Setenv("AB_PTY_TMUX", "1")
	sock := fmt.Sprintf("abpty-test-%d", os.Getpid())
	t.Setenv("AB_PTY_TMUX_SOCKET", sock)
	cleanup := func() { exec.Command("tmux", "-L", sock, "kill-server").Run() }
	cleanup()
	defer cleanup()

	if out, err := exec.Command("tmux", "-L", sock, "new-session", "-d", "-s", "prod", "-n", "role-a", "-c", "/tmp", "sleep 300").CombinedOutput(); err != nil {
		t.Fatalf("new-session: %v %s", err, out)
	}
	if out, err := exec.Command("tmux", "-L", sock, "new-window", "-t", "prod", "-n", "role-b", "-c", "/tmp", "sleep 300").CombinedOutput(); err != nil {
		t.Fatalf("new-window: %v %s", err, out)
	}
	sessionsMu.Lock()
	sessions = make(map[string]*Session)
	sessionsMu.Unlock()

	s1, err := createPtySession("/tmp", 24, 80, "role-a", "", true, "pty_tmux_a", nil)
	if err != nil {
		t.Fatalf("create role-a: %v", err)
	}
	s2, err := createPtySession("/tmp", 24, 80, "role-b", "", true, "pty_tmux_b", nil)
	if err != nil {
		t.Fatalf("create role-b: %v", err)
	}
	if s1.TmuxTarget == s2.TmuxTarget {
		t.Fatalf("both sessions attached to the same window %s", s1.TmuxTarget)
	}
	// Each view session keeps its own current window.
	for _, tc := range []struct{ view, want string }{{s1.TmuxView, "role-a"}, {s2.TmuxView, "role-b"}} {
		out, err := exec.Command("tmux", "-L", sock, "display-message", "-p", "-t", tc.view, "#{window_name}").Output()
		if err != nil {
			t.Fatalf("display %s: %v", tc.view, err)
		}
		if got := strings.TrimSpace(string(out)); got != tc.want {
			t.Fatalf("view %s shows %q, want %q", tc.view, got, tc.want)
		}
	}
	// The list endpoint shows the team's windows, not the view sessions.
	wins := listTmuxWindows()
	if len(wins) != 2 {
		t.Fatalf("listTmuxWindows=%d, want 2: %+v", len(wins), wins)
	}
	// Killing the attached session closes only its view; the role window stays.
	killSession(s1.ID)
	time.Sleep(100 * time.Millisecond)
	if err := exec.Command("tmux", "-L", sock, "has-session", "-t", s1.TmuxView).Run(); err == nil {
		t.Fatalf("view session %s survived killSession", s1.TmuxView)
	}
	out, err := exec.Command("tmux", "-L", sock, "list-windows", "-a", "-F", "#{window_name}").Output()
	if err != nil || !strings.Contains(string(out), "role-a") {
		t.Fatalf("role-a window must survive detach: %q err %v", out, err)
	}
	killSession(s2.ID)
}

func TestTeamStatusFromClaudeSessionFile(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("AB_PTY_CLAUDE_SESSIONS_DIR", dir)
	// Use our own pid so pidAlive() passes.
	data := fmt.Sprintf(`{"pid":%d,"cwd":"/tmp/proj","status":"waiting"}`, os.Getpid())
	if err := os.WriteFile(filepath.Join(dir, "1.json"), []byte(data), 0644); err != nil {
		t.Fatal(err)
	}
	if got := teamStatusForCwd("/tmp/proj"); got != "waiting" {
		t.Fatalf("status=%q, want waiting", got)
	}
	if got := teamStatusForCwd("/other"); got != "" {
		t.Fatalf("status for unknown cwd=%q", got)
	}
}
