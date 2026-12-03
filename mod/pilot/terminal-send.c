/* Fast interactive terminal input delivery for Herdr Pilot.
 *
 * Uses `hc attach` inside a size-matched PTY so user-triggered palette sends
 * bypass `hc send`'s background-agent quiet wait (~3 s), draft wait (up to 60 s),
 * paste-to-Enter sleep (~200 ms), and post-Enter turn-wait (~5 s).
 *
 * Compiled automatically on first use into ${XDG_CACHE_HOME:-$HOME/.cache}/pilot/terminal-send.
 */

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <termios.h>
#include <time.h>
#include <unistd.h>

#ifdef __APPLE__
#include <util.h>
#else
#include <pty.h>
#endif

static const char DA1_QUERY[] = "\x1b[c";
static const char DA1_REPLY[] = "\x1b[?62;c";
static const char BP_MODE_ON[] = "\x1b[?2004h";
static const char BP_MODE_OFF[] = "\x1b[?2004l";
static const char BP_START[] = "\x1b[200~";
static const char BP_END[] = "\x1b[201~";

typedef struct {
  unsigned char *data;
  size_t len;
  size_t cap;
} ByteBuf;

static double now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

static void sleep_ms(int ms) {
  if (ms <= 0) return;
  struct timespec ts;
  ts.tv_sec = ms / 1000;
  ts.tv_nsec = (long)(ms % 1000) * 1000000L;
  nanosleep(&ts, NULL);
}

static bool buf_append(ByteBuf *b, const unsigned char *src, size_t n) {
  if (n == 0) return true;
  if (b->len + n > b->cap) {
    size_t next = b->cap ? b->cap * 2 : 4096;
    while (next < b->len + n) next *= 2;
    if (next > 4 * 1024 * 1024) return false;
    unsigned char *p = (unsigned char *)realloc(b->data, next);
    if (!p) return false;
    b->data = p;
    b->cap = next;
  }
  memcpy(b->data + b->len, src, n);
  b->len += n;
  return true;
}

static const unsigned char *find_first(const unsigned char *hay, size_t hlen, const char *needle, size_t nlen) {
  if (nlen == 0 || hlen < nlen) return NULL;
  for (size_t i = 0; i <= hlen - nlen; i++) {
    if (hay[i] == (unsigned char)needle[0] && memcmp(hay + i, needle, nlen) == 0) {
      return hay + i;
    }
  }
  return NULL;
}

static ssize_t find_last(const unsigned char *hay, size_t hlen, const char *needle, size_t nlen) {
  if (nlen == 0 || hlen < nlen) return -1;
  for (size_t i = hlen - nlen + 1; i > 0; i--) {
    size_t idx = i - 1;
    if (hay[idx] == (unsigned char)needle[0] && memcmp(hay + idx, needle, nlen) == 0) {
      return (ssize_t)idx;
    }
  }
  return -1;
}

static bool detect_bracketed_paste(const unsigned char *paint, size_t len) {
  ssize_t on = find_last(paint, len, BP_MODE_ON, sizeof(BP_MODE_ON) - 1);
  ssize_t off = find_last(paint, len, BP_MODE_OFF, sizeof(BP_MODE_OFF) - 1);
  return on > off;
}

static bool is_exec_file(const char *path) {
  if (!path || !path[0]) return false;
  struct stat st;
  return stat(path, &st) == 0 && S_ISREG(st.st_mode) && access(path, X_OK) == 0;
}

static void resolve_hc_bin(char *out, size_t out_cap) {
  const char *env_real = getenv("HERDR_CHATS_REAL_HC");
  if (is_exec_file(env_real)) {
    snprintf(out, out_cap, "%s", env_real);
    return;
  }
  const char *home = getenv("HOME");
  if (home && home[0]) {
    char cand[PATH_MAX];
    snprintf(cand, sizeof(cand), "%s/.local/bin/hc", home);
    if (is_exec_file(cand)) {
      snprintf(out, out_cap, "%s", cand);
      return;
    }
    snprintf(cand, sizeof(cand), "%s/.local/share/herdr-core/current/Contents/MacOS/herdr-core", home);
    if (is_exec_file(cand)) {
      snprintf(out, out_cap, "%s", cand);
      return;
    }
  }
  const char *path_env = getenv("PATH");
  if (path_env) {
    const char *p = path_env;
    while (*p) {
      const char *sep = strchr(p, ':');
      size_t dlen = sep ? (size_t)(sep - p) : strlen(p);
      if (dlen > 0 && dlen + 4 < PATH_MAX) {
        char cand[PATH_MAX];
        memcpy(cand, p, dlen);
        memcpy(cand + dlen, "/hc", 4);
        if (is_exec_file(cand)) {
          snprintf(out, out_cap, "%s", cand);
          return;
        }
      }
      if (!sep) break;
      p = sep + 1;
    }
  }
  snprintf(out, out_cap, "hc");
}

static bool parse_json_uint(const char *json, const char *key, int *out_val) {
  char pat[64];
  snprintf(pat, sizeof(pat), "\"%s\"", key);
  const char *p = strstr(json, pat);
  if (!p) return false;
  p += strlen(pat);
  while (*p == ' ' || *p == '\t' || *p == ':') p++;
  if (*p < '0' || *p > '9') return false;
  long v = strtol(p, NULL, 10);
  if (v <= 0 || v > 10000) return false;
  *out_val = (int)v;
  return true;
}

static void query_terminal_size(const char *hc_bin, const char *terminal, int *cols, int *rows) {
  int pipefd[2];
  if (pipe(pipefd) != 0) return;
  pid_t pid = fork();
  if (pid < 0) {
    close(pipefd[0]);
    close(pipefd[1]);
    return;
  }
  if (pid == 0) {
    close(pipefd[0]);
    int devnull = open("/dev/null", O_RDWR);
    if (devnull >= 0) {
      dup2(devnull, STDIN_FILENO);
      dup2(devnull, STDERR_FILENO);
      if (devnull > 2) close(devnull);
    }
    dup2(pipefd[1], STDOUT_FILENO);
    close(pipefd[1]);
    execlp(hc_bin, hc_bin, "get", terminal, "--json", (char *)NULL);
    _exit(127);
  }
  close(pipefd[1]);
  char buf[8192];
  size_t len = 0;
  double deadline = now_ms() + 1500.0;
  while (len + 1 < sizeof(buf)) {
    int rem = (int)(deadline - now_ms());
    if (rem <= 0) break;
    struct pollfd pfd = { .fd = pipefd[0], .events = POLLIN };
    int pr = poll(&pfd, 1, rem);
    if (pr <= 0) break;
    ssize_t n = read(pipefd[0], buf + len, sizeof(buf) - 1 - len);
    if (n <= 0) break;
    len += (size_t)n;
  }
  close(pipefd[0]);
  int status = 0;
  for (int i = 0; i < 30; i++) {
    if (waitpid(pid, &status, WNOHANG) > 0) break;
    sleep_ms(5);
  }
  if (waitpid(pid, &status, WNOHANG) == 0) {
    kill(pid, SIGKILL);
    waitpid(pid, &status, 0);
  }
  buf[len] = '\0';
  int c = 0, r = 0;
  if (parse_json_uint(buf, "cols", &c) && parse_json_uint(buf, "rows", &r)) {
    *cols = c;
    *rows = r;
  }
}

static bool write_all(int fd, const void *data, size_t len) {
  const unsigned char *p = (const unsigned char *)data;
  size_t written = 0;
  while (written < len) {
    ssize_t n = write(fd, p + written, len - written);
    if (n < 0) {
      if (errno == EINTR) continue;
      return false;
    }
    if (n == 0) return false;
    written += (size_t)n;
  }
  return true;
}

static void drain_available(int fd, ByteBuf *dst, int quiet_ms, int max_ms) {
  unsigned char tmp[16384];
  double deadline = now_ms() + (double)max_ms;
  for (;;) {
    double rem = deadline - now_ms();
    if (rem <= 0.0) break;
    int wait_ms = quiet_ms < (int)rem ? quiet_ms : (int)rem;
    if (wait_ms < 1) wait_ms = 1;
    struct pollfd pfd = { .fd = fd, .events = POLLIN };
    int pr = poll(&pfd, 1, wait_ms);
    if (pr < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (pr == 0 || !(pfd.revents & POLLIN)) break;
    ssize_t n = read(fd, tmp, sizeof(tmp));
    if (n <= 0) break;
    if (dst) buf_append(dst, tmp, (size_t)n);
  }
}

static void terminate_child(pid_t pid) {
  if (pid <= 0) return;
  if (kill(pid, SIGTERM) != 0 && errno == ESRCH) return;
  int status = 0;
  for (int i = 0; i < 50; i++) {
    pid_t w = waitpid(pid, &status, WNOHANG);
    if (w > 0 || (w < 0 && errno == ECHILD)) return;
    sleep_ms(1);
  }
  kill(pid, SIGKILL);
  waitpid(pid, &status, 0);
}

static void print_json_str(const char *s) {
  putchar('"');
  for (const unsigned char *p = (const unsigned char *)s; p && *p; p++) {
    unsigned char c = *p;
    if (c == '"' || c == '\\') { putchar('\\'); putchar((char)c); }
    else if (c == '\n') fputs("\\n", stdout);
    else if (c == '\r') fputs("\\r", stdout);
    else if (c == '\t') fputs("\\t", stdout);
    else if (c < 0x20) printf("\\u%04x", c);
    else putchar((char)c);
  }
  putchar('"');
}

static int run_self_test(void) {
  const char *a = "hello";
  const char *b = "\x1b[?2004hprompt";
  const char *c = "\x1b[?2004h...\x1b[?2004l";
  const char *d = "\x1b[?2004l...\x1b[?2004h";
  if (detect_bracketed_paste((const unsigned char *)a, strlen(a))) return 1;
  if (!detect_bracketed_paste((const unsigned char *)b, strlen(b))) return 2;
  if (detect_bracketed_paste((const unsigned char *)c, strlen(c))) return 3;
  if (!detect_bracketed_paste((const unsigned char *)d, strlen(d))) return 4;
  return 0;
}

int main(int argc, char **argv) {
  signal(SIGHUP, SIG_IGN);
  signal(SIGPIPE, SIG_IGN);

  const char *terminal = "";
  const char *text = "";
  int cols = 0;
  int rows = 0;
  bool submit = true;
  bool prepend = false;
  bool cursor_end = false;
  bool fallback = false;
  bool want_json = false;

  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--self-test") == 0) {
      return run_self_test();
    } else if (strcmp(argv[i], "--terminal") == 0 && i + 1 < argc) {
      terminal = argv[++i];
    } else if (strcmp(argv[i], "--text") == 0 && i + 1 < argc) {
      text = argv[++i];
    } else if (strcmp(argv[i], "--cols") == 0 && i + 1 < argc) {
      cols = atoi(argv[++i]);
    } else if (strcmp(argv[i], "--rows") == 0 && i + 1 < argc) {
      rows = atoi(argv[++i]);
    } else if (strcmp(argv[i], "--submit") == 0) {
      submit = true;
    } else if (strcmp(argv[i], "--no-submit") == 0) {
      submit = false;
    } else if (strcmp(argv[i], "--prepend") == 0) {
      prepend = true;
    } else if (strcmp(argv[i], "--cursor-end") == 0) {
      cursor_end = true;
    } else if (strcmp(argv[i], "--fallback") == 0) {
      fallback = true;
    } else if (strcmp(argv[i], "--json") == 0) {
      want_json = true;
    }
  }

  if (!terminal[0]) {
    fputs("terminal-send: --terminal is required\n", stderr);
    return 2;
  }

  double t0 = now_ms();
  char hc_bin[PATH_MAX];
  resolve_hc_bin(hc_bin, sizeof(hc_bin));

  bool is_remote = strchr(terminal, '/') != NULL;
  int attach_timeout_ms = is_remote ? 4000 : 1500;
  int echo_timeout_ms = is_remote ? 150 : 30;
  int flush_timeout_ms = is_remote ? 100 : 20;

  if (cols <= 0 || rows <= 0) {
    query_terminal_size(hc_bin, terminal, &cols, &rows);
  }

  struct winsize ws;
  memset(&ws, 0, sizeof(ws));
  ws.ws_col = (unsigned short)(cols > 0 ? cols : 80);
  ws.ws_row = (unsigned short)(rows > 0 ? rows : 24);

  int master_fd = -1, slave_fd = -1;
  bool ok = false;
  bool bp = false;
  bool wrote_bytes = false;
  const char *method = "attach";
  const char *err_msg = "";
  double attach_ms = 0.0, paste_ms = 0.0, submit_ms = 0.0;
  ByteBuf buf = {0}, paint = {0};
  pid_t pid = -1;

  if (openpty(&master_fd, &slave_fd, NULL, NULL, (cols > 0 && rows > 0) ? &ws : NULL) != 0) {
    err_msg = "openpty failed";
    goto finish_attach;
  }

  pid = fork();
  if (pid < 0) {
    err_msg = "fork failed";
    close(master_fd);
    close(slave_fd);
    master_fd = -1;
    goto finish_attach;
  }
  if (pid == 0) {
    close(master_fd);
    setsid();
    ioctl(slave_fd, TIOCSCTTY, 0);
    dup2(slave_fd, STDIN_FILENO);
    dup2(slave_fd, STDOUT_FILENO);
    dup2(slave_fd, STDERR_FILENO);
    if (slave_fd > 2) close(slave_fd);
    execlp(hc_bin, hc_bin, "attach", terminal, (char *)NULL);
    _exit(127);
  }
  close(slave_fd);
  slave_fd = -1;

  {
    bool answered = false;
    double deadline = now_ms() + (double)attach_timeout_ms;
    double query_fallback_at = now_ms() + 150.0;
    unsigned char tmp[16384];

    while (now_ms() < deadline) {
      double rem = deadline - now_ms();
      int wait_ms = rem > 50.0 ? 50 : (int)rem;
      if (wait_ms < 1) wait_ms = 1;
      struct pollfd pfd = { .fd = master_fd, .events = POLLIN };
      int pr = poll(&pfd, 1, wait_ms);
      if (pr < 0) {
        if (errno == EINTR) continue;
        break;
      }
      if (pr == 0) {
        if (!answered && buf.len > 0 && now_ms() >= query_fallback_at) {
          buf_append(&paint, buf.data, buf.len);
          answered = true;
          break;
        }
        continue;
      }
      if (!(pfd.revents & POLLIN)) {
        if (pfd.revents & (POLLHUP | POLLERR)) break;
        continue;
      }
      ssize_t n = read(master_fd, tmp, sizeof(tmp));
      if (n <= 0) break;

      if (!answered) {
        buf_append(&buf, tmp, (size_t)n);
        const unsigned char *q = find_first(buf.data, buf.len, DA1_QUERY, sizeof(DA1_QUERY) - 1);
        if (q) {
          if (!write_all(master_fd, DA1_REPLY, sizeof(DA1_REPLY) - 1)) {
            err_msg = "failed writing DA1 reply";
            goto finish_attach;
          }
          answered = true;
          size_t after_off = (size_t)(q - buf.data) + (sizeof(DA1_QUERY) - 1);
          if (after_off < buf.len) {
            buf_append(&paint, buf.data + after_off, buf.len - after_off);
            drain_available(master_fd, &paint, 2, 50);
            break;
          }
        } else if (find_first(buf.data, buf.len, BP_MODE_ON, sizeof(BP_MODE_ON) - 1) ||
                   find_first(buf.data, buf.len, "\x1b[?1049h", 8) ||
                   find_first(buf.data, buf.len, "\x1b[2J", 4) ||
                   buf.len > 96) {
          buf_append(&paint, buf.data, buf.len);
          answered = true;
          drain_available(master_fd, &paint, 2, 50);
          break;
        }
      } else {
        buf_append(&paint, tmp, (size_t)n);
        drain_available(master_fd, &paint, 2, 50);
        break;
      }
    }

    if (!answered) {
      err_msg = "timed out waiting for hc attach handshake";
      goto finish_attach;
    }

    attach_ms = now_ms() - t0;
    bp = detect_bracketed_paste(paint.data, paint.len);

    size_t text_len = strlen(text);
    if (prepend && text_len > 0) {
      wrote_bytes = true;
      if (!write_all(master_fd, "\x01", 1)) {
        err_msg = "failed writing Ctrl+A";
        goto finish_attach;
      }
      int key_wait_ms = is_remote ? 40 : 12;
      struct pollfd pfd = { .fd = master_fd, .events = POLLIN };
      if (poll(&pfd, 1, key_wait_ms) > 0 && (pfd.revents & POLLIN)) {
        (void)read(master_fd, tmp, sizeof(tmp));
        drain_available(master_fd, NULL, 1, 8);
      }
    }

    if (text_len > 0) {
      wrote_bytes = true;
      bool w_ok = true;
      if (bp) {
        ByteBuf framed = {0};
        buf_append(&framed, (const unsigned char *)BP_START, sizeof(BP_START) - 1);
        buf_append(&framed, (const unsigned char *)text, text_len);
        buf_append(&framed, (const unsigned char *)BP_END, sizeof(BP_END) - 1);
        w_ok = write_all(master_fd, framed.data, framed.len);
        free(framed.data);
      } else {
        w_ok = write_all(master_fd, text, text_len);
      }
      if (!w_ok) {
        err_msg = "failed writing payload";
        goto finish_attach;
      }
    }
    paste_ms = now_ms() - t0;

    if (submit) {
      if (text_len > 0) {
        struct pollfd pfd = { .fd = master_fd, .events = POLLIN };
        if (poll(&pfd, 1, echo_timeout_ms) > 0 && (pfd.revents & POLLIN)) {
          (void)read(master_fd, tmp, sizeof(tmp));
          drain_available(master_fd, NULL, 1, 15);
        }
      }
      wrote_bytes = true;
      if (!write_all(master_fd, "\r", 1)) {
        err_msg = "failed writing CR";
        goto finish_attach;
      }
      struct pollfd pfd = { .fd = master_fd, .events = POLLIN };
      if (poll(&pfd, 1, flush_timeout_ms) > 0 && (pfd.revents & POLLIN)) {
        (void)read(master_fd, tmp, sizeof(tmp));
      }
    } else if (cursor_end && text_len > 0) {
      struct pollfd pfd = { .fd = master_fd, .events = POLLIN };
      if (poll(&pfd, 1, echo_timeout_ms) > 0 && (pfd.revents & POLLIN)) {
        (void)read(master_fd, tmp, sizeof(tmp));
        drain_available(master_fd, NULL, 1, 15);
      }
      wrote_bytes = true;
      if (!write_all(master_fd, "\x05", 1)) {
        err_msg = "failed writing Ctrl+E";
        goto finish_attach;
      }
      struct pollfd pfd2 = { .fd = master_fd, .events = POLLIN };
      if (poll(&pfd2, 1, flush_timeout_ms) > 0 && (pfd2.revents & POLLIN)) {
        (void)read(master_fd, tmp, sizeof(tmp));
      }
    } else {
      struct pollfd pfd = { .fd = master_fd, .events = POLLIN };
      if (poll(&pfd, 1, flush_timeout_ms) > 0 && (pfd.revents & POLLIN)) {
        (void)read(master_fd, tmp, sizeof(tmp));
      }
    }

    submit_ms = now_ms() - t0;
    ok = true;
  }

finish_attach:
  if (master_fd >= 0) close(master_fd);
  if (slave_fd >= 0) close(slave_fd);
  if (pid > 0) terminate_child(pid);

  if (!ok && !wrote_bytes && fallback && submit) {
    method = "hc-send-fallback";
    pid_t fb = fork();
    if (fb == 0) {
      int devnull = open("/dev/null", O_RDWR);
      if (devnull >= 0) {
        dup2(devnull, STDIN_FILENO);
        dup2(devnull, STDOUT_FILENO);
        dup2(devnull, STDERR_FILENO);
        if (devnull > 2) close(devnull);
      }
      execlp(hc_bin, hc_bin, "send", terminal, text, (char *)NULL);
      _exit(127);
    } else if (fb > 0) {
      int status = 0;
      if (waitpid(fb, &status, 0) > 0 && WIFEXITED(status) && WEXITSTATUS(status) == 0) {
        ok = true;
        err_msg = "";
      } else {
        err_msg = "hc send fallback failed";
      }
    }
  }

  double total_ms = now_ms() - t0;

  if (want_json) {
    fputs("{\"ok\":", stdout);
    fputs(ok ? "true" : "false", stdout);
    fputs(",\"method\":", stdout);
    print_json_str(method);
    fputs(",\"terminal\":", stdout);
    print_json_str(terminal);
    fputs(",\"bracketedPaste\":", stdout);
    fputs(bp ? "true" : "false", stdout);
    fputs(",\"prepend\":", stdout);
    fputs(prepend ? "true" : "false", stdout);
    fputs(",\"cursorEnd\":", stdout);
    fputs((!submit && cursor_end) ? "true" : "false", stdout);
    printf(",\"paintBytes\":%zu,\"cols\":%d,\"rows\":%d", paint.len, cols, rows);
    printf(",\"attachMs\":%.2f,\"pasteMs\":%.2f,\"submitMs\":%.2f,\"totalMs\":%.2f",
           attach_ms, paste_ms, submit_ms, total_ms);
    if (!ok && err_msg[0]) {
      fputs(",\"error\":", stdout);
      print_json_str(err_msg);
    }
    fputs("}\n", stdout);
  } else if (!ok) {
    fprintf(stderr, "%s\n", err_msg[0] ? err_msg : "terminal send failed");
  }

  free(buf.data);
  free(paint.data);
  return ok ? 0 : 1;
}
