#!/usr/bin/env python3
"""Fast interactive terminal input delivery for Herdr Pilot.

Uses `hc attach` inside a size-matched PTY so user-triggered palette sends
bypass `hc send`'s background-agent quiet wait (~3 s), draft wait (up to 60 s),
paste-to-Enter sleep (~200 ms), and post-Enter turn-wait (~5 s).

Protocol flow:
  1. Allocate a PTY sized to the target terminal's live cols x rows BEFORE fork
     so attaching never triggers a transient resize.
  2. Answer `hc attach`'s startup DA1 query (`ESC [ c`) immediately with
     `ESC [ ? 62 ; c` to avoid the 500 ms display-query timeout.
  3. Inspect the initial paint for DEC mode 2004 (`ESC [ ? 2004 h/l`) to
     auto-detect bracketed paste support.
  4. Write the text (wrapped in bracketed paste when enabled), wait briefly for
     the program's render echo, write CR (`\\r`) when `--submit` is set, and
     detach cleanly without hanging.
  5. If attaching fails before any bytes are written and `--fallback` is set,
     fall back to `hc send`.
"""

import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


DA1_QUERY = b"\x1b[c"
DA1_REPLY = b"\x1b[?62;c"
BP_MODE_ON = b"\x1b[?2004h"
BP_MODE_OFF = b"\x1b[?2004l"
BP_START = b"\x1b[200~"
BP_END = b"\x1b[201~"


def resolve_hc_bin():
    """Prefer the real herdr-core binary directly to avoid PATH wrapper overhead."""
    home = os.environ.get("HOME", "")
    candidates = [
        os.environ.get("HERDR_CHATS_REAL_HC", ""),
        os.path.join(home, ".local", "bin", "hc") if home else "",
        os.path.join(
            home,
            ".local",
            "share",
            "herdr-core",
            "current",
            "Contents",
            "MacOS",
            "herdr-core",
        )
        if home
        else "",
    ]
    for cand in candidates:
        if cand and os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    for directory in os.environ.get("PATH", "").split(os.pathsep):
        if not directory:
            continue
        cand = os.path.join(directory, "hc")
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return "hc"


def detect_bracketed_paste(paint_bytes):
    """Return True if the terminal's initial paint leaves DEC mode 2004 enabled."""
    return paint_bytes.rfind(BP_MODE_ON) > paint_bytes.rfind(BP_MODE_OFF)


def query_terminal_size(hc_bin, terminal):
    """Read live cols/rows from `hc get <terminal> --json` when caller omitted them."""
    import json
    import subprocess

    try:
        res = subprocess.run(
            [hc_bin, "get", terminal, "--json"],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=1.5,
            check=False,
        )
        if res.returncode == 0 and res.stdout:
            info = json.loads(res.stdout.decode("utf-8", errors="replace"))
            cols = int(info.get("cols") or 0)
            rows = int(info.get("rows") or 0)
            if cols > 0 and rows > 0:
                return cols, rows
    except Exception:
        pass
    return 0, 0


def write_all(fd, data):
    view = memoryview(data)
    total = 0
    while total < len(view):
        written = os.write(fd, view[total:])
        if written <= 0:
            raise OSError("short write to PTY")
        total += written


def drain_available(fd, quiet_s, max_s):
    """Read bytes from fd until quiet_s elapses or max_s is reached."""
    chunks = []
    deadline = time.perf_counter() + max_s
    while True:
        remaining = deadline - time.perf_counter()
        if remaining <= 0:
            break
        wait_s = quiet_s if quiet_s < remaining else remaining
        ready, _, _ = select.select([fd], [], [], wait_s)
        if not ready:
            break
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            break
        if not chunk:
            break
        chunks.append(chunk)
    return b"".join(chunks)


def terminate_child(pid):
    """Reap `hc attach` cleanly with bounded SIGTERM -> SIGKILL escalation."""
    if pid <= 0:
        return
    try:
        os.kill(pid, signal.SIGTERM)
    except ProcessLookupError:
        return
    for _ in range(50):
        try:
            wpid, _ = os.waitpid(pid, os.WNOHANG)
            if wpid:
                return
        except ChildProcessError:
            return
        time.sleep(0.001)
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        os.waitpid(pid, 0)
    except ChildProcessError:
        pass


def fast_attach_send(hc_bin, terminal, text, submit=True, cols=0, rows=0):
    t0 = time.perf_counter()
    is_remote = "/" in terminal
    attach_timeout_s = 4.0 if is_remote else 1.5
    echo_timeout_s = 0.150 if is_remote else 0.030
    flush_timeout_s = 0.100 if is_remote else 0.020

    if cols <= 0 or rows <= 0:
        cols, rows = query_terminal_size(hc_bin, terminal)

    master_fd, slave_fd = pty.openpty()
    if cols > 0 and rows > 0:
        fcntl.ioctl(
            slave_fd,
            termios.TIOCSWINSZ,
            struct.pack("HHHH", rows, cols, 0, 0),
        )

    pid = os.fork()
    if pid == 0:
        try:
            os.close(master_fd)
            os.setsid()
            try:
                fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
            except OSError:
                pass
            os.dup2(slave_fd, 0)
            os.dup2(slave_fd, 1)
            os.dup2(slave_fd, 2)
            if slave_fd > 2:
                os.close(slave_fd)
            os.execvp(hc_bin, [hc_bin, "attach", terminal])
        except Exception:
            os._exit(127)

    os.close(slave_fd)
    wrote_bytes = False
    try:
        buf = b""
        paint = b""
        answered = False
        deadline = time.perf_counter() + attach_timeout_s
        query_fallback_at = time.perf_counter() + 0.150

        while time.perf_counter() < deadline:
            remaining = deadline - time.perf_counter()
            wait_s = 0.050 if remaining > 0.050 else remaining
            ready, _, _ = select.select([master_fd], [], [], wait_s)
            if not ready:
                if not answered and buf and time.perf_counter() >= query_fallback_at:
                    # Future hc version that paints without sending a DA1 query.
                    paint = buf
                    answered = True
                    break
                continue
            try:
                chunk = os.read(master_fd, 65536)
            except OSError:
                break
            if not chunk:
                break

            if not answered:
                buf += chunk
                if DA1_QUERY in buf:
                    write_all(master_fd, DA1_REPLY)
                    answered = True
                    after = buf.split(DA1_QUERY, 1)[1]
                    if after:
                        paint += after
                        paint += drain_available(master_fd, 0.002, 0.050)
                        break
                elif (
                    BP_MODE_ON in buf
                    or b"\x1b[?1049h" in buf
                    or b"\x1b[2J" in buf
                    or len(buf) > 96
                ):
                    paint = buf
                    answered = True
                    paint += drain_available(master_fd, 0.002, 0.050)
                    break
            else:
                paint += chunk
                paint += drain_available(master_fd, 0.002, 0.050)
                break

        if not answered:
            raise RuntimeError("timed out waiting for hc attach handshake")

        t_attach = (time.perf_counter() - t0) * 1000.0
        bp = detect_bracketed_paste(paint)
        raw = text.encode("utf-8")
        payload = (BP_START + raw + BP_END) if bp else raw

        if raw:
            wrote_bytes = True
            write_all(master_fd, payload)
        t_paste = (time.perf_counter() - t0) * 1000.0

        if submit:
            if raw:
                # Wait for the target program to process/echo the pasted text before Enter.
                ready, _, _ = select.select([master_fd], [], [], echo_timeout_s)
                if ready:
                    try:
                        os.read(master_fd, 65536)
                    except OSError:
                        pass
                    drain_available(master_fd, 0.001, 0.015)
            wrote_bytes = True
            write_all(master_fd, b"\r")
            ready, _, _ = select.select([master_fd], [], [], flush_timeout_s)
            if ready:
                try:
                    os.read(master_fd, 65536)
                except OSError:
                    pass
        else:
            ready, _, _ = select.select([master_fd], [], [], flush_timeout_s)
            if ready:
                try:
                    os.read(master_fd, 65536)
                except OSError:
                    pass

        t_submit = (time.perf_counter() - t0) * 1000.0
        return {
            "ok": True,
            "method": "attach",
            "terminal": terminal,
            "bracketedPaste": bp,
            "paintBytes": len(paint),
            "cols": cols,
            "rows": rows,
            "attachMs": round(t_attach, 2),
            "pasteMs": round(t_paste, 2),
            "submitMs": round(t_submit, 2),
            "wroteBytes": wrote_bytes,
        }
    except Exception as err:
        return {
            "ok": False,
            "method": "attach",
            "terminal": terminal,
            "error": str(err),
            "wroteBytes": wrote_bytes,
        }
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass
        terminate_child(pid)


def parse_args(argv):
    opts = {
        "terminal": "",
        "text": "",
        "submit": True,
        "cols": 0,
        "rows": 0,
        "fallback": False,
        "json": False,
    }
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg == "--terminal" and i + 1 < len(argv):
            opts["terminal"] = argv[i + 1]
            i += 2
        elif arg == "--text" and i + 1 < len(argv):
            opts["text"] = argv[i + 1]
            i += 2
        elif arg == "--cols" and i + 1 < len(argv):
            opts["cols"] = int(argv[i + 1])
            i += 2
        elif arg == "--rows" and i + 1 < len(argv):
            opts["rows"] = int(argv[i + 1])
            i += 2
        elif arg == "--submit":
            opts["submit"] = True
            i += 1
        elif arg == "--no-submit":
            opts["submit"] = False
            i += 1
        elif arg == "--fallback":
            opts["fallback"] = True
            i += 1
        elif arg == "--json":
            opts["json"] = True
            i += 1
        else:
            i += 1
    return opts


def main(argv):
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    opts = parse_args(argv)
    if not opts["terminal"]:
        sys.stderr.write("terminal-send.py: --terminal is required\n")
        return 2

    t0 = time.perf_counter()
    hc_bin = resolve_hc_bin()
    res = fast_attach_send(
        hc_bin,
        opts["terminal"],
        opts["text"],
        submit=opts["submit"],
        cols=opts["cols"],
        rows=opts["rows"],
    )

    if not res["ok"] and not res.get("wroteBytes") and opts["fallback"] and opts["submit"]:
        import subprocess

        fb = subprocess.run(
            [hc_bin, "send", opts["terminal"], opts["text"]],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            check=False,
        )
        res = {
            "ok": fb.returncode == 0,
            "method": "hc-send-fallback",
            "terminal": opts["terminal"],
            "attachError": res.get("error", ""),
            "error": fb.stderr.decode("utf-8", errors="replace").strip() if fb.returncode != 0 else "",
        }

    res["totalMs"] = round((time.perf_counter() - t0) * 1000.0, 2)
    res.pop("wroteBytes", None)

    if opts["json"]:
        import json

        sys.stdout.write(json.dumps(res) + "\n")
    elif not res["ok"]:
        sys.stderr.write((res.get("error") or "terminal send failed") + "\n")
    return 0 if res["ok"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
