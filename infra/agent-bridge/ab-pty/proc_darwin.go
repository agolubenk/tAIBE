//go:build darwin

package main

import (
	"encoding/binary"
	"strings"

	"golang.org/x/sys/unix"
)

// Process inspection on macOS through sysctl (libproc/sysctl), with no
// external `ps` or `lsof` calls and no cgo, so the binary cross-compiles and
// runs from one static file.

func procParent(pid int) int {
	kp, err := unix.SysctlKinfoProc("kern.proc.pid", pid)
	if err != nil || kp == nil {
		return 0
	}
	return int(kp.Eproc.Ppid)
}

func procChildren(pid int) []int {
	procs, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return nil
	}
	var out []int
	for i := range procs {
		if int(procs[i].Eproc.Ppid) == pid {
			out = append(out, int(procs[i].Proc.P_pid))
		}
	}
	return out
}

// kern.procargs2: int32 argc, NUL-terminated exec path, zero padding to a
// 4-byte boundary, then NUL-separated argv, then NUL-separated env.
func kernProcArgs(pid int) (exe string, args []string) {
	raw, err := unix.SysctlRaw("kern.procargs2", pid)
	if err != nil || len(raw) < 4 {
		return "", nil
	}
	argc := int(int32(binary.LittleEndian.Uint32(raw[:4])))
	rest := raw[4:]
	end := 0
	for end < len(rest) && rest[end] != 0 {
		end++
	}
	exe = string(rest[:end])
	if end >= len(rest) {
		return exe, nil
	}
	rest = rest[end+1:]
	for len(rest) > 0 && rest[0] == 0 {
		rest = rest[1:]
	}
	for len(rest) > 0 && (argc <= 0 || len(args) < argc) {
		e := 0
		for e < len(rest) && rest[e] != 0 {
			e++
		}
		args = append(args, string(rest[:e]))
		if e >= len(rest) {
			break
		}
		rest = rest[e+1:]
	}
	return exe, args
}

func procExe(pid int) string {
	exe, _ := kernProcArgs(pid)
	return exe
}

func procCmdline(pid int) string {
	_, args := kernProcArgs(pid)
	return strings.Join(args, " ")
}

// procCwd has no cheap sysctl equivalent: libproc's proc_pidinfo needs cgo,
// which would break the cgo-free darwin build. The cwd tracker is a no-op on
// macOS; the session keeps its project path.
func procCwd(pid int) string { return "" }
