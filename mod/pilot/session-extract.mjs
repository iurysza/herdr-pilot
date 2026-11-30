#!/usr/bin/env node
// Fast Node helper for Pilot:
//   - `skills --agent <id> --cwd <dir>`: scan skill directories & parse YAML frontmatter (~20ms)
//   - `last --terminal <t>`: resolve focused agent session (Pi/Agy/Claude/Codex/Cursor/OpenCode)
//     and extract the latest assistant response text.

import { execFileSync } from "node:child_process";
import { existsSync, openSync, readFileSync, readdirSync, readSync, realpathSync, statSync, closeSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENTS,
  adapterFor,
  buildFtsQuery,
  claudeProjectDir,
  cursorProjectDir,
  detectAgent,
  extractFlag,
  extractLastAssistantText,
  extractSnippet,
  parseSkillFrontmatter,
  parseTerminalAddress,
  piSessionDir,
  previewOfBody,
  resolveCategory,
  sameCwd,
  stripLeadingTitle,
} from "./model.js";

const TAIL_BYTES = 2_000_000;

function runCmd(bin, args) {
  try {
    return {
      code: 0,
      stdout: execFileSync(bin, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }),
      stderr: "",
    };
  } catch (err) {
    return {
      code: typeof err.status === "number" ? err.status : 1,
      stdout: typeof err.stdout === "string" ? err.stdout : "",
      stderr: typeof err.stderr === "string" ? err.stderr : String(err.message ?? err),
    };
  }
}

const sqlQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;

function cwdVariants(cwd) {
  if (!cwd) return [];
  if (cwd === "/tmp" || cwd.startsWith("/tmp/")) return [cwd, "/private" + cwd];
  if (cwd === "/private/tmp" || cwd.startsWith("/private/tmp/")) return [cwd, cwd.slice(8)];
  return [cwd];
}

function procStartMs(pid) {
  if (!pid) return NaN;
  const r = runCmd("sh", ["-c", 'date -j -f "%a %b %e %T %Y" "$(ps -o lstart= -p "$1" | sed "s/ *$//")" +%s 2>/dev/null', "sh", String(pid)]);
  const n = Number(r.stdout.trim());
  return r.code === 0 && Number.isFinite(n) && n > 0 ? n * 1000 : NaN;
}

function lsofPaths(pid) {
  if (!pid) return [];
  const r = runCmd("lsof", ["-Fn", "-p", String(pid)]);
  if (r.code !== 0) return [];
  return r.stdout.split("\n").filter((l) => l.startsWith("n")).map((l) => l.slice(1));
}

function sqliteQuery(db, sql) {
  if (!existsSync(db)) return { code: 1, stdout: "", stderr: "missing db" };
  return runCmd("sqlite3", ["-cmd", ".timeout 2000", "-cmd", "PRAGMA query_only=ON;", db, sql]);
}

function pickByTime(items, start, maxDeltaMs = 15000) {
  if (!items.length) return null;
  if (Number.isFinite(start)) {
    const byCreated = items
      .filter((x) => Number.isFinite(x.created) && x.created > 0)
      .map((x) => ({ x, d: Math.abs(x.created - start) }))
      .sort((a, b) => a.d - b.d);
    if (byCreated[0] && byCreated[0].d <= maxDeltaMs) return { pick: byCreated[0].x, how: `start-time (${byCreated[0].d}ms)` };
    const active = items
      .filter((x) => Number.isFinite(x.updated) && x.updated >= start - 2000)
      .sort((a, b) => b.updated - a.updated);
    if (active[0]) return { pick: active[0], how: "active session" };
  }
  const newest = [...items].sort((a, b) => (b.updated || b.created || 0) - (a.updated || a.created || 0))[0];
  return { pick: newest, how: "most recent session" };
}

function readTail(filePath, maxBytes = TAIL_BYTES) {
  const st = statSync(filePath);
  if (st.size <= maxBytes) return readFileSync(filePath, "utf8");
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    const nl = text.indexOf("\n");
    return nl >= 0 ? text.slice(nl + 1) : text;
  } finally {
    closeSync(fd);
  }
}

// ---- Skill scanning ----
export function scanSkills(agentId, cwd, home = homedir()) {
  const adapter = adapterFor(agentId);
  const dirs = adapter.skillDirs(home, cwd);
  const seen = new Set();
  const skills = [];

  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    const scope = cwd && dir.startsWith(cwd) ? "project" : "global";
    let entries;
    try { entries = readdirSync(dir); } catch { continue; }
    for (const entry of entries) {
      if (entry.startsWith(".")) continue;
      const skillFile = join(dir, entry, "SKILL.md");
      if (!existsSync(skillFile)) continue;
      let content;
      try { content = readFileSync(skillFile, "utf8"); } catch { continue; }
      const fm = parseSkillFrontmatter(content);
      const name = (fm.name || entry).trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const cat = resolveCategory(fm.category);
      skills.push({
        name,
        description: fm.description || "",
        categoryId: cat.id,
        categoryLabel: cat.label,
        categoryOrder: cat.order,
        userOnly: Boolean(fm.userOnly),
        path: resolve(skillFile),
        scope,
        preview: previewOfBody(stripLeadingTitle(fm.body, name)),
      });
    }
  }

  return skills.sort((a, b) =>
    a.categoryOrder - b.categoryOrder
    || (a.scope === "project" ? 0 : 1) - (b.scope === "project" ? 0 : 1)
    || a.name.localeCompare(b.name));
}

// ---- Per-agent session resolvers ----
function resolvePi(info, argv, cwd, pid, home) {
  const legacy = info.labels?.["pi.session"];
  const labeled = info.labels?.["pi.session.file"] || (legacy?.startsWith("/") ? legacy : "");
  if (labeled && existsSync(labeled)) return { agent: "pi", cwd, file: labeled, how: "pi.session.file label" };
  const flag = extractFlag(argv, ["--session"]);
  if (flag && existsSync(flag)) return { agent: "pi", cwd, file: flag, how: "argv --session" };
  if (!cwd) throw new Error("No Pi cwd available");
  const dir = piSessionDir(cwd, home);
  if (!existsSync(dir)) throw new Error(`No Pi session dir for ${cwd}`);
  const start = procStartMs(pid);
  const items = readdirSync(dir)
    .filter((n) => n.endsWith(".jsonl"))
    .map((n) => {
      const file = join(dir, n);
      const st = statSync(file);
      return { file, created: st.birthtimeMs || st.ctimeMs, updated: st.mtimeMs };
    });
  const chosen = pickByTime(items, start, 15000);
  if (chosen) return { agent: "pi", cwd, file: chosen.pick.file, how: chosen.how };
  throw new Error(`No Pi session found for ${cwd}`);
}

function resolveAgy(argv, cwd, pid, home) {
  const agyHome = join(home, ".gemini", "antigravity-cli");
  const make = (id, how) => ({
    agent: "agy",
    cwd,
    file: join(agyHome, "brain", id, ".system_generated", "logs", "transcript.jsonl"),
    how,
  });
  const open = lsofPaths(pid);
  for (const p of open) {
    const m = /\/\.gemini\/antigravity-cli\/presence\/([0-9a-f-]{36})\.lock$/i.exec(p);
    if (m) return make(m[1], "presence lock");
  }
  for (const p of open) {
    const m = /\/\.gemini\/antigravity-cli\/conversations\/([0-9a-f-]{36})\.db(?:-wal|-shm)?$/i.exec(p);
    if (m) return make(m[1], "open conversation db");
  }
  const flag = extractFlag(argv, ["--conversation", "--resume", "-r"]);
  if (flag) return make(flag, "argv --conversation");
  if (cwd) {
    const db = join(agyHome, "conversation_summaries.db");
    const uris = [...new Set(cwdVariants(cwd).flatMap((c) => [c, encodeURI(c)]))];
    const likes = uris.map((c) => `workspace_uris LIKE ${sqlQuote(`%"file://${c}"%`)}`).join(" OR ");
    const q = sqliteQuery(db, `SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id = '' AND (${likes}) ORDER BY last_modified_time DESC LIMIT 1;`);
    const id = q.code === 0 ? q.stdout.trim() : "";
    if (id) return make(id, "conversation_summaries.db");
  }
  throw new Error("No Antigravity CLI session found for this terminal.");
}

function resolveClaude(argv, cwd, pid, home) {
  const claudeHome = join(home, ".claude");
  const findById = (id, prefCwd, how) => {
    for (const c of [...cwdVariants(prefCwd), ...cwdVariants(cwd)]) {
      const cand = join(claudeProjectDir(c, home), `${id}.jsonl`);
      if (existsSync(cand)) return { agent: "claude", cwd: prefCwd || cwd, file: cand, how };
    }
    const found = runCmd("find", [join(claudeHome, "projects"), "-maxdepth", "2", "-name", `${id}.jsonl`, "-print", "-quit"]);
    const p = found.stdout.trim();
    if (p) return { agent: "claude", cwd: prefCwd || cwd, file: p, how };
    throw new Error(`Claude session ${id} file not found`);
  };
  if (pid) {
    const metaFile = join(claudeHome, "sessions", `${pid}.json`);
    if (existsSync(metaFile)) {
      try {
        const meta = JSON.parse(readFileSync(metaFile, "utf8"));
        if (meta.sessionId) return findById(meta.sessionId, meta.cwd, "claude pid session");
      } catch { /* fall through */ }
    }
  }
  const flag = extractFlag(argv, ["--resume", "--session-id"]);
  if (flag) return findById(flag, cwd, "argv --resume");
  if (!cwd) throw new Error("No Claude Code cwd available.");
  const start = procStartMs(pid);
  for (const c of cwdVariants(cwd)) {
    const dir = claudeProjectDir(c, home);
    if (!existsSync(dir)) continue;
    const items = readdirSync(dir)
      .filter((n) => n.endsWith(".jsonl"))
      .map((n) => {
        const file = join(dir, n);
        const st = statSync(file);
        return { file, created: st.birthtimeMs || st.ctimeMs, updated: st.mtimeMs };
      });
    const chosen = pickByTime(items, start);
    if (chosen) return { agent: "claude", cwd: c, file: chosen.pick.file, how: chosen.how };
  }
  throw new Error(`No Claude Code session found for ${cwd}.`);
}

function resolveCodex(argv, cwd, pid, home) {
  const codexHome = join(home, ".codex");
  const db = join(codexHome, "state_5.sqlite");
  const byId = (id, how) => {
    const q = sqliteQuery(db, `SELECT rollout_path FROM threads WHERE id = ${sqlQuote(id)} LIMIT 1;`);
    const p = q.code === 0 ? q.stdout.trim() : "";
    if (p && existsSync(p)) return { agent: "codex", cwd, file: p, how };
    return null;
  };
  const open = lsofPaths(pid);
  for (const p of open) {
    if (/\/\.codex\/sessions\/.*\.jsonl$/.test(p)) return { agent: "codex", cwd, file: p, how: "open rollout" };
  }
  for (const p of open) {
    const m = /\/\.codex\/thread-writer-locks\/([0-9a-f-]{36})\.lock$/i.exec(p);
    if (m) {
      const hit = byId(m[1], "thread-writer-lock");
      if (hit) return hit;
    }
  }
  const ri = argv.indexOf("resume");
  const resumeId = (ri >= 0 && typeof argv[ri + 1] === "string" && !argv[ri + 1].startsWith("-")) ? argv[ri + 1] : extractFlag(argv, ["--session", "--thread"]);
  if (resumeId) {
    const hit = byId(resumeId, "argv resume");
    if (hit) return hit;
  }
  if (cwd) {
    const start = procStartMs(pid);
    const inList = cwdVariants(cwd).map(sqlQuote).join(", ");
    const q = sqliteQuery(db, `SELECT rollout_path || char(9) || COALESCE(created_at_ms, created_at * 1000) || char(9) || COALESCE(updated_at_ms, updated_at * 1000) FROM threads WHERE cwd IN (${inList}) AND archived = 0 ORDER BY updated_at DESC LIMIT 20;`);
    if (q.code === 0 && q.stdout.trim()) {
      const items = q.stdout.trim().split("\n").map((line) => {
        const [file, c, u] = line.split("\t");
        return file ? { file, created: Number(c), updated: Number(u) } : null;
      }).filter(Boolean);
      const chosen = pickByTime(items, start);
      if (chosen) return { agent: "codex", cwd, file: chosen.pick.file, how: chosen.how };
    }
  }
  throw new Error(`No Codex session found${cwd ? ` for ${cwd}` : ""}.`);
}

function resolveCursor(argv, cwd, pid, home) {
  const open = lsofPaths(pid);
  for (const p of open) {
    if (/\/\.cursor\/projects\/.*\/agent-transcripts\/.*\.jsonl$/.test(p)) {
      return { agent: "cursor", cwd, file: p, how: "open transcript" };
    }
  }
  const flag = extractFlag(argv, ["--resume"]);
  if (flag) {
    for (const c of cwdVariants(cwd)) {
      const base = join(cursorProjectDir(c, home), "agent-transcripts");
      for (const name of [flag, `agent-${flag}`]) {
        const cand = join(base, name, `${name}.jsonl`);
        if (existsSync(cand)) return { agent: "cursor", cwd: c, file: cand, how: "argv --resume" };
      }
    }
  }
  if (!cwd) throw new Error("No Cursor cwd available.");
  const start = procStartMs(pid);
  for (const c of cwdVariants(cwd)) {
    const dir = join(cursorProjectDir(c, home), "agent-transcripts");
    if (!existsSync(dir)) continue;
    const found = runCmd("sh", ["-c", 'stat -f "%B %m %N" "$1"/*/*.jsonl "$1"/*.jsonl 2>/dev/null', "sh", dir]);
    const items = found.stdout.split("\n").filter(Boolean).map((line) => {
      const m = /^(\d+) (\d+) (.+)$/.exec(line);
      return m ? { created: Number(m[1]) * 1000, updated: Number(m[2]) * 1000, file: m[3] } : null;
    }).filter(Boolean);
    const chosen = pickByTime(items, start);
    if (chosen) return { agent: "cursor", cwd: c, file: chosen.pick.file, how: chosen.how };
  }
  throw new Error(`No Cursor transcript found for ${cwd}.`);
}

function resolveOpencode(argv, cwd, pid, home) {
  const db = join(home, ".local", "share", "opencode", "opencode.db");
  const flag = extractFlag(argv, ["-s", "--session"]);
  if (flag) return { agent: "opencode", cwd, db, sessionId: flag, how: "argv --session" };
  if (!cwd) throw new Error("No OpenCode cwd available.");
  const start = procStartMs(pid);
  const inList = cwdVariants(cwd).map(sqlQuote).join(", ");
  const q = sqliteQuery(db, `SELECT id || char(9) || time_created || char(9) || time_updated FROM session_v2 WHERE directory IN (${inList}) AND (parent_id IS NULL OR parent_id = '') ORDER BY time_updated DESC LIMIT 20;`);
  if (q.code === 0 && q.stdout.trim()) {
    const items = q.stdout.trim().split("\n").map((line) => {
      const [id, c, u] = line.split("\t");
      return id ? { id, created: Number(c), updated: Number(u) } : null;
    }).filter(Boolean);
    const chosen = pickByTime(items, start);
    if (chosen) return { agent: "opencode", cwd, db, sessionId: chosen.pick.id, how: chosen.how };
  }
  throw new Error(`No OpenCode session found for ${cwd}.`);
}

function readTailRemote(machine, filePath, maxBytes = TAIL_BYTES) {
  const r = runCmd("hc", ["exec", "--on", machine, "--", "tail", "-c", String(maxBytes), filePath]);
  if (r.code === 0 && r.stdout) {
    const text = r.stdout;
    if (Buffer.byteLength(text, "utf8") >= maxBytes) {
      const nl = text.indexOf("\n");
      return nl >= 0 ? text.slice(nl + 1) : text;
    }
    return text;
  }
  const f = runCmd("hc", ["file", "read", "--on", machine, filePath]);
  if (f.code === 0) return f.stdout;
  throw new Error(`Cannot read remote session file ${machine}:${filePath}: ${(r.stderr || f.stderr || "failed").trim()}`);
}

function resolveRemoteViaPilot(machine, localId) {
  const shScript = [
    'export PATH="$HOME/.local/share/mise/shims:$HOME/.volta/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"',
    's="$HOME/.config/herdr-app/mods/pilot/session-extract.mjs"',
    '[ -f "$s" ] || exit 127',
    'exec node "$s" last --terminal "$1"',
  ].join("; ");
  const r = runCmd("hc", ["exec", "--on", machine, "--", "sh", "-lc", shScript, "pilot-remote", localId]);
  if (r.code === 127) return { notInstalled: true };
  if (r.code !== 0) {
    let errMsg = r.stderr.trim();
    try {
      const parsed = JSON.parse(r.stdout.trim());
      if (parsed?.error) errMsg = parsed.error;
    } catch { /* keep stderr */ }
    throw new Error(`Remote extract failed on ${machine}: ${errMsg || `exit ${r.code}`}`);
  }
  const data = JSON.parse(r.stdout.trim());
  if (!data?.ok) throw new Error(data?.error || `Remote extract failed on ${machine}.`);
  return {
    agent: data.agent,
    machine,
    cwd: data.cwd || "",
    how: `${data.how || "remote"} (${machine})`,
    preloadedText: data.text,
  };
}

function resolveRemoteFallback(machine, agent, cwd) {
  const homeRes = runCmd("hc", ["exec", "--on", machine, "--", "sh", "-lc", 'printf %s "$HOME"']);
  if (homeRes.code !== 0 || !homeRes.stdout.trim()) return null;
  const remoteHome = homeRes.stdout.trim();
  const dir = agent === "pi" && cwd
    ? piSessionDir(cwd, remoteHome)
    : agent === "claude" && cwd
      ? claudeProjectDir(cwd, remoteHome)
      : null;
  if (!dir) return null;
  const latest = runCmd("hc", [
    "exec", "--on", machine, "--", "sh", "-c",
    'ls -t "$1"/*.jsonl 2>/dev/null | head -n 1',
    "pilot-find",
    dir,
  ]);
  const file = latest.code === 0 ? latest.stdout.trim() : "";
  if (!file) return null;
  return { agent, machine, cwd, file, how: `newest remote ${agent} transcript (${machine})` };
}

export function resolveTerminalSession(terminal, home = homedir()) {
  const r = runCmd("hc", ["get", terminal, "--json"]);
  if (r.code !== 0) throw new Error(`hc get ${terminal} failed: ${r.stderr.trim()}`);
  const info = JSON.parse(r.stdout);
  const { machine, localId } = parseTerminalAddress(terminal);
  const agent = detectAgent(info);
  const argv = [...(info.argv ?? []), ...(info.foreground?.argv ?? [])];
  const pid = info.foreground?.pid;
  const cwd = info.foreground?.cwd || info.cwd || "";

  if (machine) {
    if (agent === "pi") {
      const legacy = info.labels?.["pi.session"];
      const labeled = info.labels?.["pi.session.file"] || (legacy?.startsWith("/") ? legacy : "");
      const flag = extractFlag(argv, ["--session"]);
      const file = labeled || flag || "";
      if (file) return { agent: "pi", machine, cwd, file, how: `pi.session.file label (${machine})` };
    }
    const viaPilot = resolveRemoteViaPilot(machine, localId);
    if (viaPilot && !viaPilot.notInstalled) return viaPilot;
    const fallback = resolveRemoteFallback(machine, agent, cwd);
    if (fallback) return fallback;
    throw new Error(`Cannot resolve ${AGENTS[agent]?.label ?? agent} session on remote machine ${machine} (install Pilot on ${machine} for full support).`);
  }

  if (agent === "pi") return resolvePi(info, argv, cwd, pid, home);
  if (agent === "agy") return resolveAgy(argv, cwd, pid, home);
  if (agent === "claude") return resolveClaude(argv, cwd, pid, home);
  if (agent === "codex") return resolveCodex(argv, cwd, pid, home);
  if (agent === "cursor") return resolveCursor(argv, cwd, pid, home);
  if (agent === "opencode") return resolveOpencode(argv, cwd, pid, home);
  throw new Error(`No supported agent running in ${terminal} (${info.foreground?.name || "shell"}).`);
}

export function readLastAssistantFromSession(session) {
  if (typeof session.preloadedText === "string") {
    if (!session.preloadedText.trim()) {
      throw new Error(`No assistant message found in ${AGENTS[session.agent]?.label ?? session.agent} session.`);
    }
    return session.preloadedText;
  }
  let raw = "";
  if (session.agent === "opencode") {
    const sid = sqlQuote(session.sessionId);
    const sql = `SELECT line FROM (
      SELECT seq AS s, 0 AS o, json_object('oc_type', type, 'ts', time_created, 'data', json(data)) AS line
      FROM session_message WHERE session_id = ${sid} AND type IN ('user', 'assistant')
      UNION ALL
      SELECT m.seq AS s, p.ordinal + 1 AS o, json_object('oc_type', 'part', 'ts', p.time_created, 'data', json(p.data)) AS line
      FROM session_part p JOIN session_message m ON m.id = p.message_id
      WHERE p.session_id = ${sid} AND p.type = 'text'
    ) ORDER BY s ASC, o ASC;`;
    const q = sqliteQuery(session.db, sql);
    if (q.code !== 0) throw new Error(q.stderr.trim() || "Cannot read OpenCode session.");
    raw = q.stdout;
  } else if (session.machine) {
    raw = readTailRemote(session.machine, session.file);
  } else {
    if (!existsSync(session.file)) throw new Error(`Session file not found: ${session.file}`);
    raw = readTail(session.file);
  }
  const text = extractLastAssistantText(raw);
  if (!text) throw new Error(`No assistant message found in ${AGENTS[session.agent]?.label ?? session.agent} session.`);
  return text;
}

function sqliteJson(db, sql) {
  if (!existsSync(db)) return [];
  const r = runCmd("sqlite3", ["-json", "-cmd", ".timeout 2000", "-cmd", "PRAGMA query_only=ON;", db, sql]);
  if (r.code !== 0 || !r.stdout.trim()) return [];
  try {
    const parsed = JSON.parse(r.stdout);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function readHead(filePath, maxBytes = 24_576) {
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function cleanLine(text, max = 96) {
  if (typeof text !== "string") return "";
  const stripped = text.replace(/<\/?[A-Za-z][^>\n]*>/g, " ");
  for (const raw of stripped.split(/\r?\n/)) {
    const s = raw.replace(/\s+/g, " ").trim();
    if (s) return s.length > max ? s.slice(0, max - 1).trimEnd() + "…" : s;
  }
  return "";
}

function parseTimestampMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const iso = raw.trim().replace(/^(\d{4}-\d\d-\d\d)\s+/, "$1T");
    const t = Date.parse(iso);
    if (Number.isFinite(t)) return t;
  }
  return 0;
}

function fileUriToPath(uri) {
  if (typeof uri !== "string") return "";
  if (!uri.startsWith("file://")) return uri;
  try { return decodeURI(uri.slice(7)); } catch { return uri.slice(7); }
}

function listAgySessions(home, limit) {
  const db = join(home, ".gemini", "antigravity-cli", "conversation_summaries.db");
  const rows = sqliteJson(
    db,
    `SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris
     FROM conversation_summaries
     WHERE parent_conversation_id = ''
     ORDER BY last_modified_time DESC
     LIMIT ${Number(limit) || 60};`,
  );
  return rows.map((r) => {
    let cwd = "";
    try {
      const uris = JSON.parse(r.workspace_uris || "[]");
      if (Array.isArray(uris) && uris[0]) cwd = fileUriToPath(uris[0]);
    } catch { /* ignore */ }
    const title = cleanLine(r.title) || cleanLine(r.preview) || r.conversation_id.slice(0, 8);
    return {
      id: r.conversation_id,
      agent: "agy",
      title,
      preview: cleanLine(r.preview, 280),
      cwd,
      updatedAt: parseTimestampMs(r.last_modified_time),
      meta: r.step_count ? `${r.step_count} steps` : "",
    };
  });
}

function listCodexSessions(home, limit) {
  const db = join(home, ".codex", "state_5.sqlite");
  const rows = sqliteJson(
    db,
    `SELECT id, title, first_user_message, preview, cwd, git_branch, model,
            COALESCE(updated_at_ms, updated_at * 1000) AS updated_ms
     FROM threads
     WHERE archived = 0
     ORDER BY updated_ms DESC
     LIMIT ${Number(limit) || 60};`,
  );
  return rows.map((r) => ({
    id: r.id,
    agent: "codex",
    title: cleanLine(r.title) || cleanLine(r.first_user_message) || r.id.slice(0, 8),
    preview: cleanLine(r.preview || r.first_user_message, 280),
    cwd: r.cwd || "",
    updatedAt: parseTimestampMs(r.updated_ms),
    meta: [r.git_branch, r.model].filter(Boolean).join(" · "),
  }));
}

function listOpencodeSessions(home, limit) {
  const db = join(home, ".local", "share", "opencode", "opencode.db");
  const rows = sqliteJson(
    db,
    `SELECT id, title, slug, directory, model, time_updated
     FROM session_v2
     WHERE parent_id IS NULL OR parent_id = ''
     ORDER BY time_updated DESC
     LIMIT ${Number(limit) || 60};`,
  );
  return rows.map((r) => ({
    id: r.id,
    agent: "opencode",
    title: cleanLine(r.title) || r.slug || r.id.slice(0, 8),
    preview: "",
    cwd: r.directory || "",
    updatedAt: parseTimestampMs(r.time_updated),
    meta: r.model || "",
  }));
}

function extractTextBlock(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((b) => (typeof b === "string" ? b : b?.type === "text" ? b.text || "" : "")).join(" ");
}

function listPiSessions(home, cwd, limit) {
  // Fast path: Pi's live-maintained SQLite session-store.db (~10ms across 5,000+ sessions).
  const db = join(home, ".pi", "agent", "session-store.db");
  if (existsSync(db)) {
    const rows = sqliteJson(
      db,
      `SELECT id, path, cwd, name, last_activity_at, user_message_count, substr(search_text, 1, 320) AS head_text
       FROM sessions
       ORDER BY last_activity_at DESC
       LIMIT ${Number(limit) || 60};`,
    );
    if (rows.length > 0) {
      return rows.map((r) => ({
        id: r.id || r.path,
        agent: "pi",
        title: cleanLine(r.name) || cleanLine(r.head_text) || (r.id || "").slice(0, 8),
        preview: cleanLine(r.head_text, 280),
        cwd: r.cwd || "",
        updatedAt: parseTimestampMs(r.last_activity_at),
        file: r.path || "",
        meta: r.user_message_count ? `${r.user_message_count} msgs` : "",
      }));
    }
  }

  const base = join(home, ".pi", "agent", "sessions");
  if (!existsSync(base)) return [];
  const dirs = [];
  if (cwd) {
    const exact = piSessionDir(cwd, home);
    if (existsSync(exact)) dirs.push(exact);
  }
  try {
    for (const d of readdirSync(base)) {
      const full = join(base, d);
      if (!dirs.includes(full)) dirs.push(full);
    }
  } catch { /* ignore */ }

  const files = [];
  for (const dir of dirs) {
    let entries;
    try { entries = readdirSync(dir); } catch { continue; }
    for (const f of entries) {
      if (!f.endsWith(".jsonl")) continue;
      const full = join(dir, f);
      try {
        const st = statSync(full);
        files.push({ file: full, mtime: st.mtimeMs });
      } catch { /* ignore */ }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);

  const out = [];
  for (const { file, mtime } of files.slice(0, limit)) {
    let head = "", tail = "";
    try { head = readHead(file, 65_536); } catch { continue; }
    try { tail = readTail(file, 8_192); } catch { /* ignore */ }
    let id = "", sessCwd = "", customName = "", firstUser = "", modelName = "";
    for (const line of head.split("\n")) {
      if (!line.startsWith("{")) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (o.type === "session") { id = o.id || id; sessCwd = o.cwd || sessCwd; }
      else if (o.type === "session_info" && o.name) customName = o.name;
      else if (o.type === "model_change" && o.modelId) modelName = o.modelId;
      else if (!firstUser && o.type === "message" && o.message?.role === "user") {
        firstUser = extractTextBlock(o.message.content);
      }
    }
    for (const line of tail.split("\n")) {
      if (!line.includes('"session_info"')) continue;
      try {
        const o = JSON.parse(line);
        if (o.type === "session_info" && o.name) customName = o.name;
      } catch { /* ignore */ }
    }
    const title = cleanLine(customName) || cleanLine(firstUser) || id.slice(0, 8) || file.split("/").pop();
    out.push({
      id: id || file,
      agent: "pi",
      title,
      preview: cleanLine(firstUser, 280),
      cwd: sessCwd,
      updatedAt: mtime,
      file,
      meta: modelName,
    });
  }
  return out;
}

function listClaudeSessions(home, cwd, limit) {
  const base = join(home, ".claude", "projects");
  if (!existsSync(base)) return [];
  const dirs = [];
  if (cwd) {
    const exact = claudeProjectDir(cwd, home);
    if (existsSync(exact)) dirs.push(exact);
  }
  try {
    for (const d of readdirSync(base)) {
      const full = join(base, d);
      if (!dirs.includes(full)) dirs.push(full);
    }
  } catch { /* ignore */ }

  const files = [];
  for (const dir of dirs) {
    let entries;
    try { entries = readdirSync(dir); } catch { continue; }
    for (const f of entries) {
      if (!f.endsWith(".jsonl") || f.startsWith("agent-")) continue;
      const full = join(dir, f);
      try {
        const st = statSync(full);
        files.push({ file: full, id: f.slice(0, -6), mtime: st.mtimeMs });
      } catch { /* ignore */ }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);

  const out = [];
  for (const { file, id, mtime } of files.slice(0, limit)) {
    let head = "";
    try { head = readHead(file, 32_768); } catch { continue; }
    let sessCwd = "", summary = "", firstUser = "", branch = "";
    for (const line of head.split("\n")) {
      if (!line.startsWith("{")) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (!sessCwd && typeof o.cwd === "string") sessCwd = o.cwd;
      if (!branch && typeof o.gitBranch === "string") branch = o.gitBranch;
      if (o.type === "summary" && typeof o.summary === "string") summary = o.summary;
      if (!firstUser && o.type === "user" && !o.isSidechain && !o.isMeta && o.message) {
        if (Array.isArray(o.message.content) && o.message.content.some((x) => x?.type === "tool_result")) continue;
        const txt = extractTextBlock(o.message.content);
        if (cleanLine(txt)) firstUser = txt;
      }
    }
    const title = cleanLine(summary) || cleanLine(firstUser) || id.slice(0, 8);
    out.push({
      id,
      agent: "claude",
      title,
      preview: cleanLine(firstUser, 280),
      cwd: sessCwd,
      updatedAt: mtime,
      file,
      meta: branch,
    });
  }
  return out;
}

function listCursorSessions(home, cwd, limit) {
  const base = join(home, ".cursor", "projects");
  if (!existsSync(base)) return [];
  const projDirs = [];
  if (cwd) {
    const exact = cursorProjectDir(cwd, home);
    if (existsSync(exact)) projDirs.push(exact);
  }
  try {
    for (const d of readdirSync(base)) {
      const full = join(base, d);
      if (!projDirs.includes(full)) projDirs.push(full);
    }
  } catch { /* ignore */ }

  const files = [];
  for (const pdir of projDirs) {
    const tdir = join(pdir, "agent-transcripts");
    if (!existsSync(tdir)) continue;
    let entries;
    try { entries = readdirSync(tdir); } catch { continue; }
    for (const e of entries) {
      const direct = join(tdir, e);
      const nested = join(tdir, e, `${e}.jsonl`);
      const target = e.endsWith(".jsonl") ? direct : existsSync(nested) ? nested : null;
      if (!target) continue;
      const id = e.replace(/\.jsonl$/, "").replace(/^agent-/, "");
      try {
        const st = statSync(target);
        files.push({ file: target, id, mtime: st.mtimeMs });
      } catch { /* ignore */ }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);

  const out = [];
  for (const { file, id, mtime } of files.slice(0, limit)) {
    let head = "";
    try { head = readHead(file, 24_576); } catch { continue; }
    let firstUser = "";
    for (const line of head.split("\n")) {
      if (!line.startsWith("{")) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (o.role === "user" && o.message) {
        const raw = extractTextBlock(o.message.content);
        if (raw.trimStart().startsWith('[{"role":"system"')) continue;
        const m = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/.exec(raw);
        firstUser = m ? m[1] : raw;
        if (cleanLine(firstUser)) break;
      }
    }
    out.push({
      id,
      agent: "cursor",
      title: cleanLine(firstUser) || id.slice(0, 8),
      preview: cleanLine(firstUser, 280),
      cwd: "",
      updatedAt: mtime,
      file,
      meta: "",
    });
  }
  return out;
}

export function listSessions(agentId, cwd = "", limit = 50, home = homedir()) {
  const perLimit = Math.max(10, Number(limit) || 50);
  const all = [];
  const want = (id) => agentId === "shell" || agentId === "all" || agentId === id;
  if (want("agy")) all.push(...listAgySessions(home, perLimit));
  if (want("pi")) all.push(...listPiSessions(home, cwd, perLimit));
  if (want("claude")) all.push(...listClaudeSessions(home, cwd, perLimit));
  if (want("codex")) all.push(...listCodexSessions(home, perLimit));
  if (want("opencode")) all.push(...listOpencodeSessions(home, perLimit));
  if (want("cursor")) all.push(...listCursorSessions(home, cwd, perLimit));

  const seen = new Set();
  return all
    .filter((s) => {
      const k = `${s.agent}:${s.id}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, perLimit);
}

// ---- Federated full-text session search across all 6 harnesses ----
function likeEscape(s) {
  return String(s).replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function searchPiFts(query, home, cwd, limit) {
  const db = join(home, ".pi", "agent", "session-store.db");
  const fts = buildFtsQuery(query);
  if (!fts || !existsSync(db)) return [];
  const cwdFilter = cwd ? `AND s.cwd IN (${cwdVariants(cwd).map(sqlQuote).join(", ")})` : "";
  const rows = sqliteJson(
    db,
    `SELECT s.id, s.path, s.cwd, s.name, s.last_activity_at, s.user_message_count,
            substr(s.search_text, 1, 240) AS head_text,
            snippet(sessions_fts, 0, '«', '»', '…', 16) AS match_snip,
            bm25(sessions_fts) AS rank
     FROM sessions_fts f
     JOIN sessions s ON s.rowid = f.rowid
     WHERE sessions_fts MATCH ${sqlQuote(fts)} ${cwdFilter}
     ORDER BY rank ASC, s.last_activity_at DESC
     LIMIT ${Number(limit) || 40};`,
  );
  return rows.map((r) => ({
    id: r.id || r.path,
    agent: "pi",
    title: cleanLine(r.name) || cleanLine(r.head_text) || (r.id || "").slice(0, 8),
    preview: cleanLine(r.head_text, 240),
    snippet: String(r.match_snip || "").replace(/\s+/g, " ").trim(),
    cwd: r.cwd || "",
    updatedAt: parseTimestampMs(r.last_activity_at),
    file: r.path || "",
    meta: r.user_message_count ? `${r.user_message_count} msgs` : "",
    rank: Number(r.rank) || 0,
  }));
}

function searchAgyFts(query, home, cwd, limit) {
  const db = join(home, ".gemini", "antigravity-cli", "conversation_summaries.db");
  const fts = buildFtsQuery(query);
  if (!fts || !existsSync(db)) return [];
  const rows = sqliteJson(
    db,
    `SELECT f.conversation_id, c.title, c.preview, c.step_count, c.last_modified_time, c.workspace_uris,
            f.user_snip, f.agent_snip, f.rank
     FROM (
       SELECT conversation_id,
              snippet(conversations_fts, 13, '«', '»', '…', 16) AS user_snip,
              snippet(conversations_fts, 14, '«', '»', '…', 16) AS agent_snip,
              bm25(conversations_fts) AS rank
       FROM conversations_fts
       WHERE conversations_fts MATCH ${sqlQuote(fts)}
       ORDER BY rank ASC
       LIMIT 120
     ) f
     JOIN conversation_summaries c ON c.conversation_id = f.conversation_id
     WHERE c.parent_conversation_id = '';`,
  );
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    if (seen.has(r.conversation_id)) continue;
    let sessCwd = "";
    try {
      const uris = JSON.parse(r.workspace_uris || "[]");
      if (Array.isArray(uris) && uris[0]) sessCwd = fileUriToPath(uris[0]);
    } catch { /* ignore */ }
    if (cwd && !sameCwd(sessCwd, cwd)) continue;
    seen.add(r.conversation_id);
    const uSnip = String(r.user_snip || "").replace(/\s+/g, " ").trim();
    const aSnip = String(r.agent_snip || "").replace(/\s+/g, " ").trim();
    const snippet = uSnip.includes("«") ? uSnip : aSnip.includes("«") ? aSnip : (uSnip || aSnip);
    out.push({
      id: r.conversation_id,
      agent: "agy",
      title: cleanLine(r.title) || cleanLine(r.preview) || r.conversation_id.slice(0, 8),
      preview: cleanLine(r.preview, 240),
      snippet,
      cwd: sessCwd,
      updatedAt: parseTimestampMs(r.last_modified_time),
      meta: r.step_count ? `${r.step_count} steps` : "",
      rank: Number(r.rank) || 0,
    });
    if (out.length >= limit) break;
  }
  return out;
}

function searchCodexSql(query, home, cwd, limit) {
  const db = join(home, ".codex", "state_5.sqlite");
  const tokens = String(query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  if (!tokens.length || !existsSync(db)) return [];
  const clauses = tokens.map((tok) => {
    const pat = sqlQuote(`%${likeEscape(tok)}%`);
    return `(lower(title) LIKE ${pat} ESCAPE '\\' OR lower(first_user_message) LIKE ${pat} ESCAPE '\\' OR lower(preview) LIKE ${pat} ESCAPE '\\' OR lower(cwd) LIKE ${pat} ESCAPE '\\')`;
  });
  if (cwd) clauses.push(`cwd IN (${cwdVariants(cwd).map(sqlQuote).join(", ")})`);
  const rows = sqliteJson(
    db,
    `SELECT id, title, first_user_message, preview, cwd, git_branch, model,
            COALESCE(updated_at_ms, updated_at * 1000) AS updated_ms
     FROM threads
     WHERE archived = 0 AND ${clauses.join(" AND ")}
     ORDER BY updated_ms DESC
     LIMIT ${Number(limit) || 40};`,
  );
  return rows.map((r) => {
    const body = r.preview || r.first_user_message || r.title || "";
    return {
      id: r.id,
      agent: "codex",
      title: cleanLine(r.title) || cleanLine(r.first_user_message) || r.id.slice(0, 8),
      preview: cleanLine(body, 240),
      snippet: extractSnippet(body, query),
      cwd: r.cwd || "",
      updatedAt: parseTimestampMs(r.updated_ms),
      meta: [r.git_branch, r.model].filter(Boolean).join(" · "),
      rank: -1,
    };
  });
}

function searchOpencodeSql(query, home, cwd, limit) {
  const db = join(home, ".local", "share", "opencode", "opencode.db");
  const tokens = String(query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  if (!tokens.length || !existsSync(db)) return [];
  const firstPat = sqlQuote(`%${likeEscape(tokens[0])}%`);
  const cwdFilter = cwd ? `AND s.directory IN (${cwdVariants(cwd).map(sqlQuote).join(", ")})` : "";
  const rows = sqliteJson(
    db,
    `SELECT s.id, s.title, s.slug, s.directory, s.model, s.time_updated,
            json_extract(p.data, '$.text') AS part_text
     FROM session_v2 s
     LEFT JOIN session_part p ON p.session_id = s.id AND p.type = 'text' AND lower(json_extract(p.data, '$.text')) LIKE ${firstPat} ESCAPE '\\'
     WHERE (s.parent_id IS NULL OR s.parent_id = '')
       ${cwdFilter}
       AND (p.id IS NOT NULL OR lower(coalesce(s.title, '')) LIKE ${firstPat} ESCAPE '\\' OR lower(s.slug) LIKE ${firstPat} ESCAPE '\\')
     ORDER BY s.time_updated DESC
     LIMIT 120;`,
  );
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    if (seen.has(r.id)) continue;
    const hay = `${r.title || ""} ${r.slug || ""} ${r.directory || ""} ${r.part_text || ""}`.toLowerCase();
    if (!tokens.every((t) => hay.includes(t))) continue;
    seen.add(r.id);
    const body = r.part_text || r.title || "";
    out.push({
      id: r.id,
      agent: "opencode",
      title: cleanLine(r.title) || r.slug || r.id.slice(0, 8),
      preview: cleanLine(body, 240),
      snippet: extractSnippet(body, query),
      cwd: r.directory || "",
      updatedAt: parseTimestampMs(r.time_updated),
      meta: r.model || "",
      rank: -1,
    });
    if (out.length >= limit) break;
  }
  return out;
}

function searchJsonlHarness(agent, files, query, cwd, limit) {
  const tokens = String(query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const out = [];
  for (const { file, id, mtime } of files) {
    let raw = "";
    try { raw = readTail(file, 512_000); } catch { continue; }
    // Quick lowercase prefilter before JSON parsing.
    const rawLower = raw.toLowerCase();
    if (!tokens.every((t) => rawLower.includes(t))) continue;

    let sessCwd = "", summary = "", firstUser = "", branch = "", matchedText = "";
    for (const line of raw.split("\n")) {
      if (!line.startsWith("{")) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (agent === "claude") {
        if (!sessCwd && typeof o.cwd === "string") sessCwd = o.cwd;
        if (!branch && typeof o.gitBranch === "string") branch = o.gitBranch;
        if (o.type === "summary" && typeof o.summary === "string") summary = o.summary;
        if ((o.type === "user" || o.type === "assistant") && !o.isSidechain && !o.isMeta && o.message) {
          if (o.type === "user" && Array.isArray(o.message.content) && o.message.content.some((x) => x?.type === "tool_result")) continue;
          const txt = extractTextBlock(o.message.content);
          if (!firstUser && o.type === "user" && cleanLine(txt)) firstUser = txt;
          if (!matchedText && txt && tokens.every((t) => txt.toLowerCase().includes(t))) matchedText = txt;
        }
      } else if (agent === "cursor") {
        if ((o.role === "user" || o.role === "assistant") && o.message) {
          const txt = extractTextBlock(o.message.content);
          if (txt.trimStart().startsWith('[{"role":"system"')) continue;
          const m = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/.exec(txt);
          const clean = m ? m[1] : txt;
          if (!firstUser && o.role === "user" && cleanLine(clean)) firstUser = clean;
          if (!matchedText && clean && tokens.every((t) => clean.toLowerCase().includes(t))) matchedText = clean;
        }
      }
    }
    if (cwd && sessCwd && !sameCwd(sessCwd, cwd)) continue;
    if (!matchedText) {
      const metaHay = `${summary} ${firstUser} ${sessCwd}`.toLowerCase();
      if (!tokens.every((t) => metaHay.includes(t))) continue;
      matchedText = summary || firstUser;
    }
    out.push({
      id,
      agent,
      title: cleanLine(summary) || cleanLine(firstUser) || id.slice(0, 8),
      preview: cleanLine(firstUser, 240),
      snippet: extractSnippet(matchedText, query),
      cwd: sessCwd,
      updatedAt: mtime,
      file,
      meta: branch,
      rank: -1,
    });
    if (out.length >= limit) break;
  }
  return out;
}

function searchClaudeFiles(query, home, cwd, limit) {
  const base = join(home, ".claude", "projects");
  if (!existsSync(base)) return [];
  const files = [];
  const dirs = cwd && existsSync(claudeProjectDir(cwd, home))
    ? [claudeProjectDir(cwd, home)]
    : readdirSync(base).map((d) => join(base, d));
  for (const dir of dirs) {
    let entries;
    try { entries = readdirSync(dir); } catch { continue; }
    for (const f of entries) {
      if (!f.endsWith(".jsonl") || f.startsWith("agent-")) continue;
      const full = join(dir, f);
      try { files.push({ file: full, id: f.slice(0, -6), mtime: statSync(full).mtimeMs }); } catch { /* ignore */ }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  return searchJsonlHarness("claude", files.slice(0, 80), query, cwd, limit);
}

function searchCursorFiles(query, home, cwd, limit) {
  const base = join(home, ".cursor", "projects");
  if (!existsSync(base)) return [];
  const files = [];
  const dirs = cwd && existsSync(cursorProjectDir(cwd, home))
    ? [cursorProjectDir(cwd, home)]
    : readdirSync(base).map((d) => join(base, d));
  for (const pdir of dirs) {
    const tdir = join(pdir, "agent-transcripts");
    if (!existsSync(tdir)) continue;
    let entries;
    try { entries = readdirSync(tdir); } catch { continue; }
    for (const e of entries) {
      const direct = join(tdir, e);
      const nested = join(tdir, e, `${e}.jsonl`);
      const target = e.endsWith(".jsonl") ? direct : existsSync(nested) ? nested : null;
      if (!target) continue;
      const id = e.replace(/\.jsonl$/, "").replace(/^agent-/, "");
      try { files.push({ file: target, id, mtime: statSync(target).mtimeMs }); } catch { /* ignore */ }
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  return searchJsonlHarness("cursor", files.slice(0, 35), query, cwd, limit);
}

export function searchSessions(query, { agent = "all", cwd = "", limit = 40, home = homedir() } = {}) {
  const q = String(query ?? "").trim();
  if (!q) return listSessions(agent, cwd, limit, home);
  const per = Math.max(12, Math.min(Number(limit) || 40, 40));
  const want = (id) => agent === "all" || agent === "shell" || agent === id;
  const all = [];
  if (want("agy")) all.push(...searchAgyFts(q, home, cwd, per));
  if (want("pi")) all.push(...searchPiFts(q, home, cwd, per));
  if (want("codex")) all.push(...searchCodexSql(q, home, cwd, per));
  if (want("opencode")) all.push(...searchOpencodeSql(q, home, cwd, per));
  if (want("claude")) all.push(...searchClaudeFiles(q, home, cwd, per));
  if (want("cursor")) all.push(...searchCursorFiles(q, home, cwd, per));

  const qLower = q.toLowerCase();
  const seen = new Set();
  return all
    .filter((s) => {
      const k = `${s.agent}:${s.id}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .sort((a, b) => {
      const aTitle = (a.title || "").toLowerCase().includes(qLower) ? 1 : 0;
      const bTitle = (b.title || "").toLowerCase().includes(qLower) ? 1 : 0;
      return (bTitle - aTitle) || ((b.updatedAt || 0) - (a.updatedAt || 0));
    })
    .slice(0, Number(limit) || 40);
}

// ---- CLI entrypoint ----
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) { out[k] = next; i++; }
      else out[k] = true;
    } else {
      out._.push(a);
    }
  }
  return out;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === `file://${process.argv[1]}`;
  }
})();

if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  try {
    if (cmd === "skills") {
      const skills = scanSkills(args.agent || "shell", args.cwd || "");
      process.stdout.write(JSON.stringify({ ok: true, skills }));
    } else if (cmd === "sessions") {
      const sessions = listSessions(args.agent || "shell", args.cwd || "", Number(args.limit) || 50);
      process.stdout.write(JSON.stringify({ ok: true, sessions }));
    } else if (cmd === "search") {
      const sessions = searchSessions(args.query || "", {
        agent: args.agent || "all",
        cwd: args.cwd || "",
        limit: Number(args.limit) || 40,
      });
      process.stdout.write(JSON.stringify({ ok: true, sessions }));
    } else if (cmd === "last") {
      const session = args.file
        ? { agent: args.agent || "pi", cwd: args.cwd || "", file: args.file, how: "direct file" }
        : resolveTerminalSession(args.terminal);
      const text = readLastAssistantFromSession(session);
      process.stdout.write(JSON.stringify({ ok: true, agent: session.agent, cwd: session.cwd, how: session.how, text }));
    } else if (cmd === "resolve") {
      const session = resolveTerminalSession(args.terminal);
      process.stdout.write(JSON.stringify({ ok: true, session }));
    } else {
      process.stderr.write("Usage: session-extract.mjs <skills|last|resolve> [options]\n");
      process.exit(2);
    }
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    process.exit(1);
  }
}
