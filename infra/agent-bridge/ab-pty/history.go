package main

import (
	"strings"
	"unicode/utf8"
)

// History keeps the tail of a PTY stream in a fixed-size byte ring.
//
// The upstream daemon stored up to 10000 arbitrary chunks and re-sent every
// byte of them on attach (up to 80 MB in one websocket frame). Here the ring
// never grows past historyMaxBytes: a browser gets the last
// historyInitialBytes on attach and asks for older bytes explicitly
// (history_request), which keeps the first frame small on a phone.
const (
	historyMaxBytes     = 256 << 10
	historyInitialBytes = 64 << 10
)

type History struct {
	buf   []byte // fixed capacity historyMaxBytes
	start int    // index of the oldest retained byte inside buf
	size  int    // retained bytes
	total int64  // absolute offset of the next appended byte
}

func NewHistory() *History {
	return &History{buf: make([]byte, historyMaxBytes)}
}

// Append adds p to the ring, dropping the oldest bytes past the cap.
func (h *History) Append(p []byte) {
	if len(p) == 0 {
		return
	}
	if len(p) >= historyMaxBytes {
		copy(h.buf, p[len(p)-historyMaxBytes:])
		h.start = 0
		h.size = historyMaxBytes
		h.total += int64(len(p))
		return
	}
	end := (h.start + h.size) % len(h.buf)
	if end+len(p) <= len(h.buf) {
		copy(h.buf[end:], p)
	} else {
		first := len(h.buf) - end
		copy(h.buf[end:], p[:first])
		copy(h.buf, p[first:])
	}
	h.total += int64(len(p))
	h.size += len(p)
	if h.size > len(h.buf) {
		drop := h.size - len(h.buf)
		h.start = (h.start + drop) % len(h.buf)
		h.size = len(h.buf)
	}
}

func (h *History) Len() int { return h.size }

// Start is the absolute offset of the oldest retained byte. Total is the
// absolute offset of the next byte to arrive, so the retained window is
// [Start, Total).
func (h *History) Start() int64 { return h.total - int64(h.size) }
func (h *History) Total() int64 { return h.total }

// Bytes returns a copy of the retained window [start, end), clipped to what
// is still in the ring. ok is false when nothing of the requested range is
// retained.
func (h *History) Bytes(start, end int64) ([]byte, bool) {
	lo, hi := h.Start(), h.Total()
	if start < lo {
		start = lo
	}
	if end > hi || end <= 0 {
		end = hi
	}
	if start >= end || start >= hi || end <= lo {
		return nil, false
	}
	n := int(end - start)
	out := make([]byte, n)
	off := int(start - lo) // offset from the oldest retained byte
	pos := (h.start + off) % len(h.buf)
	first := len(h.buf) - pos
	if first >= n {
		copy(out, h.buf[pos:pos+n])
	} else {
		copy(out, h.buf[pos:])
		copy(out[first:], h.buf[:n-first])
	}
	return out, true
}

// Tail returns at most the last n bytes, starting on a UTF-8 rune boundary so
// a cut does not split a multi-byte character.
func (h *History) Tail(n int) ([]byte, int64) {
	if n <= 0 {
		n = historyInitialBytes
	}
	start := h.Total() - int64(n)
	if start < h.Start() {
		start = h.Start()
	}
	data, ok := h.Bytes(start, h.Total())
	if !ok {
		return nil, h.Total()
	}
	// Drop a partial rune at the start: up to 3 continuation bytes.
	for i := 0; i < len(data) && i < 3; i++ {
		if !utf8.RuneStart(data[i]) {
			start++
			data = data[1:]
			continue
		}
		break
	}
	return data, start
}

// Text returns the whole retained window as a string.
func (h *History) Text() string {
	data, ok := h.Bytes(h.Start(), h.Total())
	if !ok {
		return ""
	}
	return string(data)
}

// TailLines returns the last n lines of the retained window.
func (h *History) TailLines(n int) []string {
	if n <= 0 {
		n = 200
	}
	text := h.Text()
	if text == "" {
		return nil
	}
	lines := strings.Split(text, "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return lines
}

// sendHistoryTail sends the last n bytes of a session's ring followed by a
// history_meta frame carrying the absolute offsets the client needs to ask
// for older bytes via history_request.
func sendHistoryTail(conn *SafeConn, session *Session, n int) {
	session.mu.RLock()
	data, start := session.History.Tail(n)
	total := session.History.Total()
	retained := session.History.Start()
	session.mu.RUnlock()
	if len(data) > 0 {
		conn.WriteJSON(map[string]interface{}{"type": "output", "data": string(data)})
	}
	conn.WriteJSON(map[string]interface{}{
		"type": "history_meta", "start": start, "end": total,
		"total": total, "retained_start": retained,
	})
}
