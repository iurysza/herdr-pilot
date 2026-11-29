#!/usr/bin/env node
// Fast Node helper for herdr-leader:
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
  claudeProjectDir,
  cursorProjectDir,
  detectAgent,
  extractFlag,
  extractLastAssistantText,
  parseSkillFrontmatter,
  piSessionDir,
  previewOfBody,
  resolveCategory,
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
  return runCmd("sqlite3", ["-cmd", ".timeout 1000", `file:${db}?mode=ro`, sql]);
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
        path: resolve(skillFile),
        scope,
        preview: previewOfBody(fm.body),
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

export function resolveTerminalSession(terminal, home = homedir()) {
  const r = runCmd("hc", ["get", terminal, "--json"]);
  if (r.code !== 0) throw new Error(`hc get ${terminal} failed: ${r.stderr.trim()}`);
  const info = JSON.parse(r.stdout);
  const agent = detectAgent(info);
  const argv = [...(info.argv ?? []), ...(info.foreground?.argv ?? [])];
  const pid = info.foreground?.pid;
  const cwd = info.foreground?.cwd || info.cwd || "";
  if (agent === "pi") return resolvePi(info, argv, cwd, pid, home);
  if (agent === "agy") return resolveAgy(argv, cwd, pid, home);
  if (agent === "claude") return resolveClaude(argv, cwd, pid, home);
  if (agent === "codex") return resolveCodex(argv, cwd, pid, home);
  if (agent === "cursor") return resolveCursor(argv, cwd, pid, home);
  if (agent === "opencode") return resolveOpencode(argv, cwd, pid, home);
  throw new Error(`No supported agent running in ${terminal} (${info.foreground?.name || "shell"}).`);
}

export function readLastAssistantFromSession(session) {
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
  } else {
    if (!existsSync(session.file)) throw new Error(`Session file not found: ${session.file}`);
    raw = readTail(session.file);
  }
  const text = extractLastAssistantText(raw);
  if (!text) throw new Error(`No assistant message found in ${AGENTS[session.agent]?.label ?? session.agent} session.`);
  return text;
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
