#!/usr/bin/env node
// Standalone incremental SQLite FTS5 session index for Pilot.
// Zero external dependencies (uses Node's built-in `node:sqlite`), works across
// Pi, Antigravity CLI, Claude Code, Codex, OpenCode, and Cursor without requiring
// any harness-specific extension or background daemon.

import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  buildFtsQuery,
  claudeProjectDir,
  cursorProjectDir,
  extractPromptSkillNames,
  extractSnippet,
  normalizeCwd,
  piSessionDir,
  skillNameFromPath,
} from "./model.js";

const INDEX_SCHEMA_VERSION = "3";
const READ_TOOL_NAMES = new Set(["read", "read_file", "view_file", "open_file"]);
const SHELL_TOOL_NAMES = new Set(["bash", "sh", "exec_command", "shell_command", "run_command", "run_shell_command"]);

function addSkills(set, list) {
  if (!list) return;
  for (const name of list) {
    if (name) set.add(name);
  }
}

function mergeSkillUses(userSet, agentSet) {
  const names = new Set([...userSet, ...agentSet]);
  const out = [];
  for (const name of names) {
    const user = userSet.has(name) ? 1 : 0;
    // Attribute a session's activation to the user when they explicitly invoked it,
    // so user + agent always equals total sessions without double-counting follow-up SKILL.md reads.
    const agent = user ? 0 : (agentSet.has(name) ? 1 : 0);
    out.push({ name, user, agent });
  }
  return out;
}

function addSkillFromTool(set, rawToolName, rawArgs) {
  const tool = String(rawToolName || "").trim().toLowerCase();
  if (!tool) return;
  let args = rawArgs;
  if (typeof args === "string") {
    try { args = JSON.parse(args); } catch { args = { raw: args }; }
  }
  if (!args || typeof args !== "object") return;

  if (tool === "skill") {
    const val = args.skill ?? args.name;
    if (typeof val === "string" && val.trim()) {
      const clean = val.trim().replace(/^\/+/, "");
      const leaf = clean.includes(":") ? clean.split(":").pop() : clean;
      if (leaf) set.add(leaf.toLowerCase());
    }
    return;
  }

  if (READ_TOOL_NAMES.has(tool)) {
    for (const key of ["path", "Path", "file_path", "filePath", "AbsolutePath", "target_file"]) {
      const sk = skillNameFromPath(args[key]);
      if (sk) set.add(sk);
    }
    return;
  }

  if (SHELL_TOOL_NAMES.has(tool)) {
    const cmd = args.command ?? args.cmd ?? args.CommandLine ?? args.script ?? "";
    if (typeof cmd === "string" && cmd.includes("SKILL.md") && /\b(?:cat|head|tail|sed|awk|less|bat|nl)\b/.test(cmd)) {
      for (const m of cmd.matchAll(/["']?([^\s"']+[\\/]SKILL\.md)["']?/gi)) {
        const sk = skillNameFromPath(m[1]);
        if (sk) set.add(sk);
      }
    }
  }
}

const MAX_READ_BYTES = 512 * 1024;
const MAX_SEARCH_TEXT = 48 * 1024;
const CODEX_BOILERPLATE = /^\s*(?:# AGENTS\.md instructions|<recommended_plugins>|<environment_context>|<INSTRUCTIONS>|<permissions instructions>|<collaboration_mode>|<turn_aborted>)/;
const LOCK_FILE = join(tmpdir(), "pilot-index.lock");

export function defaultDbPath(home = homedir()) {
  const base = process.env.XDG_CACHE_HOME || join(home, ".cache");
  return join(base, "pilot", "sessions.sqlite");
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

function extractTextBlock(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const b of content) {
    if (!b) continue;
    if (typeof b === "string") parts.push(b);
    else if ((b.type === "text" || b.type === "output_text") && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n").trim();
}

function readBounded(filePath, maxBytes = MAX_READ_BYTES) {
  const st = statSync(filePath);
  if (st.size <= maxBytes) return readFileSync(filePath, "utf8");
  // Keep head (for session metadata & opening prompt) + tail (for recent turns & session_info).
  const headBytes = Math.min(32 * 1024, Math.floor(maxBytes / 4));
  const tailBytes = maxBytes - headBytes;
  const fd = openSync(filePath, "r");
  try {
    const headBuf = Buffer.allocUnsafe(headBytes);
    const tailBuf = Buffer.allocUnsafe(tailBytes);
    const hRead = readSync(fd, headBuf, 0, headBytes, 0);
    const tRead = readSync(fd, tailBuf, 0, tailBytes, st.size - tailBytes);
    const headStr = headBuf.subarray(0, hRead).toString("utf8");
    const tailStr = tailBuf.subarray(0, tRead).toString("utf8");
    const cutHead = headStr.lastIndexOf("\n");
    const cutTail = tailStr.indexOf("\n");
    return `${cutHead > 0 ? headStr.slice(0, cutHead) : headStr}\n${cutTail >= 0 ? tailStr.slice(cutTail + 1) : tailStr}`;
  } finally {
    closeSync(fd);
  }
}

function openExternalSqlite(dbPath) {
  if (!existsSync(dbPath)) return null;
  try {
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 2000; PRAGMA query_only = ON;");
    return db;
  } catch {
    return null;
  }
}

export function openIndexDb(dbPath = defaultDbPath()) {
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 3000;

    CREATE TABLE IF NOT EXISTS sessions (
      key TEXT PRIMARY KEY,
      agent TEXT NOT NULL,
      id TEXT NOT NULL,
      path TEXT NOT NULL DEFAULT '',
      cwd TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      meta TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0,
      file_mtime INTEGER NOT NULL DEFAULT 0,
      file_size INTEGER NOT NULL DEFAULT 0,
      search_text TEXT NOT NULL DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sessions_agent_updated ON sessions(agent, updated_at DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
      search_text, title, cwd,
      content='sessions',
      content_rowid='rowid',
      tokenize='unicode61 remove_diacritics 2'
    );

    CREATE TABLE IF NOT EXISTS index_meta (
      k TEXT PRIMARY KEY,
      v TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS skill_uses (
      session_key TEXT NOT NULL,
      agent TEXT NOT NULL,
      skill_name TEXT NOT NULL,
      user_invoked INTEGER NOT NULL DEFAULT 0,
      agent_invoked INTEGER NOT NULL DEFAULT 0,
      used_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (session_key, skill_name)
    );

    CREATE INDEX IF NOT EXISTS idx_skill_uses_agent_skill ON skill_uses(agent, skill_name);

    CREATE TRIGGER IF NOT EXISTS sessions_ai AFTER INSERT ON sessions BEGIN
      INSERT INTO sessions_fts(rowid, search_text, title, cwd)
      VALUES (new.rowid, new.search_text, new.title, new.cwd);
    END;

    CREATE TRIGGER IF NOT EXISTS sessions_ad AFTER DELETE ON sessions BEGIN
      INSERT INTO sessions_fts(sessions_fts, rowid, search_text, title, cwd)
      VALUES ('delete', old.rowid, old.search_text, old.title, old.cwd);
    END;

    CREATE TRIGGER IF NOT EXISTS sessions_au AFTER UPDATE ON sessions BEGIN
      INSERT INTO sessions_fts(sessions_fts, rowid, search_text, title, cwd)
      VALUES ('delete', old.rowid, old.search_text, old.title, old.cwd);
      INSERT INTO sessions_fts(rowid, search_text, title, cwd)
      VALUES (new.rowid, new.search_text, new.title, new.cwd);
    END;
  `);

  const cols = new Set(db.prepare("PRAGMA table_info(skill_uses)").all().map((c) => c.name));
  if (!cols.has("user_invoked")) db.exec("ALTER TABLE skill_uses ADD COLUMN user_invoked INTEGER NOT NULL DEFAULT 0;");
  if (!cols.has("agent_invoked")) db.exec("ALTER TABLE skill_uses ADD COLUMN agent_invoked INTEGER NOT NULL DEFAULT 0;");
  if (!cols.has("used_at")) db.exec("ALTER TABLE skill_uses ADD COLUMN used_at INTEGER NOT NULL DEFAULT 0;");

  const verRow = db.prepare("SELECT v FROM index_meta WHERE k = 'schema_version'").get();
  if (verRow?.v !== INDEX_SCHEMA_VERSION) {
    // Preserve existing FTS rows while scheduling a one-time incremental backfill for skill_uses.
    db.exec("UPDATE sessions SET file_mtime = 0");
    db.prepare("INSERT OR REPLACE INTO index_meta (k, v) VALUES ('schema_version', ?)").run(INDEX_SCHEMA_VERSION);
  }
  return db;
}

function capSearchText(chunks) {
  const out = [];
  let total = 0;
  for (const raw of chunks) {
    const s = String(raw || "").replace(/\s+/g, " ").trim();
    if (!s) continue;
    if (total + s.length > MAX_SEARCH_TEXT) {
      const rem = MAX_SEARCH_TEXT - total;
      if (rem > 40) out.push(s.slice(0, rem));
      break;
    }
    out.push(s);
    total += s.length + 1;
  }
  return out.join("\n");
}

// ---- Per-harness candidate discovery & text extraction ----

function discoverPi(home, recentDirsLimit = Infinity) {
  const base = join(home, ".pi", "agent", "sessions");
  if (!existsSync(base)) return [];
  const out = [];
  let dirs;
  try { dirs = readdirSync(base); } catch { return []; }
  let dirEntries = dirs.map((d) => {
    const fullDir = join(base, d);
    let mtime = 0;
    if (Number.isFinite(recentDirsLimit)) {
      try { mtime = statSync(fullDir).mtimeMs; } catch { /* ignore */ }
    }
    return { fullDir, mtime };
  });
  if (Number.isFinite(recentDirsLimit) && dirEntries.length > recentDirsLimit) {
    dirEntries.sort((a, b) => b.mtime - a.mtime);
    dirEntries = dirEntries.slice(0, recentDirsLimit);
  }
  for (const { fullDir } of dirEntries) {
    let files;
    try { files = readdirSync(fullDir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const file = join(fullDir, f);
      try {
        const st = statSync(file);
        out.push({
          key: `pi:${file}`,
          agent: "pi",
          file,
          mtime: Math.floor(st.mtimeMs),
          size: st.size,
          updatedAt: Math.floor(st.mtimeMs),
        });
      } catch { /* ignore */ }
    }
  }
  return out;
}

function parsePiCandidate(cand) {
  const raw = readBounded(cand.file);
  let id = "", cwd = "", customName = "", firstUser = "", modelName = "";
  let userCount = 0;
  const chunks = [];
  const userSkills = new Set();
  const agentSkills = new Set();
  for (const line of raw.split("\n")) {
    if (!line.startsWith("{")) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === "session") { id = o.id || id; cwd = o.cwd || cwd; }
    else if (o.type === "session_info" && o.name) customName = o.name;
    else if (o.type === "model_change" && o.modelId) modelName = o.modelId;
    else if (o.type === "message" && (o.message?.role === "user" || o.message?.role === "assistant")) {
      if (o.message.role === "assistant" && Array.isArray(o.message.content)) {
        for (const b of o.message.content) {
          if (b && (b.type === "toolCall" || b.type === "tool_use")) {
            addSkillFromTool(agentSkills, b.name, b.arguments ?? b.input);
          }
        }
      }
      const txt = extractTextBlock(o.message.content);
      if (!txt) continue;
      if (o.message.role === "user") {
        userCount++;
        if (!firstUser && cleanLine(txt)) firstUser = txt;
        addSkills(userSkills, extractPromptSkillNames(txt, "pi"));
      }
      chunks.push(txt);
    }
  }
  const title = cleanLine(customName) || cleanLine(firstUser) || id.slice(0, 8) || cand.file.split("/").pop();
  return {
    key: cand.key,
    agent: "pi",
    id: id || cand.file,
    path: cand.file,
    cwd: normalizeCwd(cwd),
    title,
    preview: cleanLine(firstUser, 260),
    meta: [userCount ? `${userCount} msgs` : "", modelName].filter(Boolean).join(" · "),
    updatedAt: cand.updatedAt,
    mtime: cand.mtime,
    size: cand.size,
    searchText: capSearchText([customName, ...chunks]),
    skills: mergeSkillUses(userSkills, agentSkills),
  };
}

function discoverClaude(home) {
  const base = join(home, ".claude", "projects");
  if (!existsSync(base)) return [];
  const out = [];
  let dirs;
  try { dirs = readdirSync(base); } catch { return []; }
  for (const d of dirs) {
    const fullDir = join(base, d);
    let files;
    try { files = readdirSync(fullDir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith(".jsonl") || f.startsWith("agent-")) continue;
      const file = join(fullDir, f);
      const id = f.slice(0, -6);
      try {
        const st = statSync(file);
        out.push({
          key: `claude:${id}`,
          agent: "claude",
          id,
          file,
          mtime: Math.floor(st.mtimeMs),
          size: st.size,
          updatedAt: Math.floor(st.mtimeMs),
        });
      } catch { /* ignore */ }
    }
  }
  return out;
}

function parseClaudeCandidate(cand) {
  const raw = readBounded(cand.file);
  let cwd = "", summary = "", firstUser = "", branch = "";
  const chunks = [];
  const userSkills = new Set();
  const agentSkills = new Set();
  for (const line of raw.split("\n")) {
    if (!line.startsWith("{")) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!cwd && typeof o.cwd === "string") cwd = o.cwd;
    if (!branch && typeof o.gitBranch === "string") branch = o.gitBranch;
    if (o.type === "summary" && typeof o.summary === "string") summary = o.summary;
    if ((o.type === "user" || o.type === "assistant") && !o.isSidechain && !o.isMeta && o.message) {
      if (o.type === "assistant" && Array.isArray(o.message.content)) {
        for (const b of o.message.content) {
          if (b && b.type === "tool_use") addSkillFromTool(agentSkills, b.name, b.input);
        }
      }
      if (o.type === "user" && Array.isArray(o.message.content) && o.message.content.some((x) => x?.type === "tool_result")) continue;
      const txt = extractTextBlock(o.message.content);
      if (!txt) continue;
      if (o.type === "user") {
        if (!firstUser && cleanLine(txt)) firstUser = txt;
        addSkills(userSkills, extractPromptSkillNames(txt, "claude"));
      }
      chunks.push(txt);
    }
  }
  const title = cleanLine(summary) || cleanLine(firstUser) || cand.id.slice(0, 8);
  return {
    key: cand.key,
    agent: "claude",
    id: cand.id,
    path: cand.file,
    cwd: normalizeCwd(cwd),
    title,
    preview: cleanLine(firstUser || summary, 260),
    meta: branch,
    updatedAt: cand.updatedAt,
    mtime: cand.mtime,
    size: cand.size,
    searchText: capSearchText([summary, ...chunks]),
    skills: mergeSkillUses(userSkills, agentSkills),
  };
}

function discoverCursor(home) {
  const base = join(home, ".cursor", "projects");
  if (!existsSync(base)) return [];
  const out = [];
  let dirs;
  try { dirs = readdirSync(base); } catch { return []; }
  for (const d of dirs) {
    const tdir = join(base, d, "agent-transcripts");
    if (!existsSync(tdir)) continue;
    let entries;
    try { entries = readdirSync(tdir); } catch { continue; }
    for (const e of entries) {
      const direct = join(tdir, e);
      const nested = join(tdir, e, `${e}.jsonl`);
      const file = e.endsWith(".jsonl") ? direct : existsSync(nested) ? nested : null;
      if (!file) continue;
      const id = e.replace(/\.jsonl$/, "").replace(/^agent-/, "");
      try {
        const st = statSync(file);
        out.push({
          key: `cursor:${id}`,
          agent: "cursor",
          id,
          file,
          mtime: Math.floor(st.mtimeMs),
          size: st.size,
          updatedAt: Math.floor(st.mtimeMs),
        });
      } catch { /* ignore */ }
    }
  }
  return out;
}

function parseCursorCandidate(cand) {
  const raw = readBounded(cand.file);
  let firstUser = "";
  const chunks = [];
  const userSkills = new Set();
  const agentSkills = new Set();
  for (const line of raw.split("\n")) {
    if (!line.startsWith("{")) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if ((o.role === "user" || o.role === "assistant") && o.message) {
      if (o.role === "assistant" && Array.isArray(o.message.content)) {
        for (const b of o.message.content) {
          if (b && b.type === "tool_use") addSkillFromTool(agentSkills, b.name, b.input);
        }
      }
      const txt = extractTextBlock(o.message.content);
      if (!txt || txt.trimStart().startsWith('[{"role":"system"')) continue;
      const m = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/.exec(txt);
      const clean = m ? m[1] : txt;
      if (o.role === "user") {
        if (!firstUser && cleanLine(clean)) firstUser = clean;
        addSkills(userSkills, extractPromptSkillNames(clean, "cursor"));
      }
      chunks.push(clean);
    }
  }
  const title = cleanLine(firstUser) || cand.id.slice(0, 8);
  return {
    key: cand.key,
    agent: "cursor",
    id: cand.id,
    path: cand.file,
    cwd: "",
    title,
    preview: cleanLine(firstUser, 260),
    meta: "",
    updatedAt: cand.updatedAt,
    mtime: cand.mtime,
    size: cand.size,
    searchText: capSearchText(chunks),
    skills: mergeSkillUses(userSkills, agentSkills),
  };
}

function discoverAgy(home) {
  const agyHome = join(home, ".gemini", "antigravity-cli");
  const db = openExternalSqlite(join(agyHome, "conversation_summaries.db"));
  if (!db) return [];
  try {
    const rows = db.prepare(`
      SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris
      FROM conversation_summaries
      WHERE parent_conversation_id = ''
      ORDER BY last_modified_time DESC
    `).all();
    return rows.map((r) => {
      const file = join(agyHome, "brain", r.conversation_id, ".system_generated", "logs", "transcript.jsonl");
      const updatedAt = parseTimestampMs(r.last_modified_time);
      let fileSize = Number(r.step_count) || 0;
      let fileMtime = updatedAt;
      if (existsSync(file)) {
        try {
          const st = statSync(file);
          fileSize = st.size;
          fileMtime = Math.max(updatedAt, Math.floor(st.mtimeMs));
        } catch { /* ignore */ }
      }
      return {
        key: `agy:${r.conversation_id}`,
        agent: "agy",
        id: r.conversation_id,
        file: existsSync(file) ? file : "",
        row: r,
        mtime: fileMtime,
        size: fileSize,
        updatedAt,
      };
    });
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function parseAgyCandidate(cand) {
  const r = cand.row;
  let cwd = "";
  try {
    const uris = JSON.parse(r.workspace_uris || "[]");
    if (Array.isArray(uris) && uris[0]) cwd = fileUriToPath(uris[0]);
  } catch { /* ignore */ }
  const chunks = [r.title, r.preview];
  const userSkills = new Set();
  const agentSkills = new Set();
  if (cand.file && existsSync(cand.file)) {
    try {
      const raw = readBounded(cand.file);
      for (const line of raw.split("\n")) {
        if (!line.startsWith("{")) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (o.type === "USER_INPUT" && typeof o.content === "string") {
          const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(o.content);
          const userTxt = m ? m[1] : o.content;
          chunks.push(userTxt);
          addSkills(userSkills, extractPromptSkillNames(userTxt, "agy"));
        } else if (o.type === "PLANNER_RESPONSE") {
          if (typeof o.content === "string") chunks.push(o.content);
          if (Array.isArray(o.tool_calls)) {
            for (const tc of o.tool_calls) {
              if (tc) addSkillFromTool(agentSkills, tc.name, tc.args ?? tc.arguments);
            }
          }
        }
      }
    } catch { /* ignore */ }
  }
  const title = cleanLine(r.title) || cleanLine(r.preview) || cand.id.slice(0, 8);
  return {
    key: cand.key,
    agent: "agy",
    id: cand.id,
    path: cand.file,
    cwd: normalizeCwd(cwd),
    title,
    preview: cleanLine(r.preview, 260),
    meta: r.step_count ? `${r.step_count} steps` : "",
    updatedAt: cand.updatedAt,
    mtime: cand.mtime,
    size: cand.size,
    searchText: capSearchText(chunks),
    skills: mergeSkillUses(userSkills, agentSkills),
  };
}

function discoverCodex(home) {
  const db = openExternalSqlite(join(home, ".codex", "state_5.sqlite"));
  if (!db) return [];
  try {
    const rows = db.prepare(`
      SELECT id, rollout_path, title, first_user_message, preview, cwd, git_branch, model,
             COALESCE(updated_at_ms, updated_at * 1000) AS updated_ms
      FROM threads
      WHERE archived = 0
      ORDER BY updated_ms DESC
    `).all();
    return rows.map((r) => {
      const updatedAt = parseTimestampMs(r.updated_ms);
      const file = r.rollout_path && existsSync(r.rollout_path) ? r.rollout_path : "";
      let size = 0;
      let mtime = updatedAt;
      if (file) {
        try {
          const st = statSync(file);
          size = st.size;
          mtime = Math.max(updatedAt, Math.floor(st.mtimeMs));
        } catch { /* ignore */ }
      }
      return {
        key: `codex:${r.id}`,
        agent: "codex",
        id: r.id,
        file,
        row: r,
        mtime,
        size,
        updatedAt,
      };
    });
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function parseCodexCandidate(cand) {
  const r = cand.row;
  const chunks = [r.title, r.first_user_message, r.preview];
  const userSkills = new Set();
  const agentSkills = new Set();
  if (r.first_user_message) addSkills(userSkills, extractPromptSkillNames(r.first_user_message, "codex"));
  if (cand.file && existsSync(cand.file)) {
    try {
      const raw = readBounded(cand.file);
      for (const line of raw.split("\n")) {
        if (!line.startsWith("{")) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (o.type === "event_msg" && (o.payload?.type === "user_message" || o.payload?.type === "agent_message")) {
          if (typeof o.payload.message === "string") {
            chunks.push(o.payload.message);
            if (o.payload.type === "user_message") addSkills(userSkills, extractPromptSkillNames(o.payload.message, "codex"));
          }
        } else if (o.type === "response_item" && o.payload?.type === "message" && (o.payload.role === "user" || o.payload.role === "assistant")) {
          const txt = extractTextBlock(o.payload.content);
          if (txt && !CODEX_BOILERPLATE.test(txt)) {
            chunks.push(txt);
            if (o.payload.role === "user") addSkills(userSkills, extractPromptSkillNames(txt, "codex"));
          }
        } else if (o.type === "response_item" && o.payload?.type === "function_call") {
          addSkillFromTool(agentSkills, o.payload.name, o.payload.arguments);
        }
      }
    } catch { /* ignore */ }
  }
  const title = cleanLine(r.title) || cleanLine(r.first_user_message) || cand.id.slice(0, 8);
  return {
    key: cand.key,
    agent: "codex",
    id: cand.id,
    path: cand.file,
    cwd: normalizeCwd(r.cwd || ""),
    title,
    preview: cleanLine(r.preview || r.first_user_message, 260),
    meta: [r.git_branch, r.model].filter(Boolean).join(" · "),
    updatedAt: cand.updatedAt,
    mtime: cand.mtime,
    size: cand.size,
    searchText: capSearchText(chunks),
    skills: mergeSkillUses(userSkills, agentSkills),
  };
}

function discoverOpencode(home) {
  const dbPath = join(home, ".local", "share", "opencode", "opencode.db");
  const db = openExternalSqlite(dbPath);
  if (!db) return [];
  try {
    const rows = db.prepare(`
      SELECT id, title, slug, directory, model, time_updated
      FROM session_v2
      WHERE parent_id IS NULL OR parent_id = ''
      ORDER BY time_updated DESC
    `).all();
    return rows.map((r) => {
      const updatedAt = parseTimestampMs(r.time_updated);
      return {
        key: `opencode:${r.id}`,
        agent: "opencode",
        id: r.id,
        dbPath,
        row: r,
        mtime: updatedAt,
        size: 0,
        updatedAt,
      };
    });
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function parseOpencodeCandidate(cand, ocDb) {
  const r = cand.row;
  const chunks = [r.title, r.slug];
  const userSkills = new Set();
  const agentSkills = new Set();
  let firstText = "";
  if (ocDb) {
    try {
      const parts = ocDb.prepare(`
        SELECT type, json_extract(data, '$.text') AS txt,
               json_extract(data, '$.tool') AS tool_name,
               json_extract(data, '$.state.input') AS tool_input
        FROM session_part
        WHERE session_id = ? AND type IN ('text', 'tool')
        ORDER BY time_created ASC
        LIMIT 120
      `).all(cand.id);
      for (const p of parts) {
        if (p.type === "text" && typeof p.txt === "string" && p.txt.trim()) {
          if (!firstText) firstText = p.txt;
          chunks.push(p.txt);
          addSkills(userSkills, extractPromptSkillNames(p.txt, "opencode"));
        } else if (p.type === "tool" && p.tool_name) {
          addSkillFromTool(agentSkills, p.tool_name, p.tool_input);
        }
      }
    } catch { /* ignore */ }
  }
  return {
    key: cand.key,
    agent: "opencode",
    id: cand.id,
    path: "",
    cwd: normalizeCwd(r.directory || ""),
    title: cleanLine(r.title) || r.slug || cand.id.slice(0, 8),
    preview: cleanLine(firstText || r.title, 260),
    meta: r.model || "",
    updatedAt: cand.updatedAt,
    mtime: cand.mtime,
    size: cand.size,
    searchText: capSearchText(chunks),
    skills: mergeSkillUses(userSkills, agentSkills),
  };
}

// ---- Incremental sync ----

export function syncIndex(db, { agent = "all", home = homedir(), budgetMs = Infinity, maxToIndex = Infinity, recentOnly = false } = {}) {
  const t0 = Date.now();
  const want = (id) => agent === "all" || agent === "shell" || agent === id;
  const candidates = [];
  if (want("agy")) candidates.push(...discoverAgy(home));
  if (want("claude")) candidates.push(...discoverClaude(home));
  if (want("codex")) candidates.push(...discoverCodex(home));
  if (want("opencode")) candidates.push(...discoverOpencode(home));
  if (want("cursor")) candidates.push(...discoverCursor(home));
  if (want("pi")) candidates.push(...discoverPi(home, recentOnly ? 16 : Infinity));

  candidates.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  const existing = new Map();
  const rows = want("all")
    ? db.prepare("SELECT key, file_mtime, file_size FROM sessions").all()
    : db.prepare("SELECT key, file_mtime, file_size FROM sessions WHERE agent = ?").all(agent);
  for (const r of rows) existing.set(r.key, { mtime: r.file_mtime, size: r.file_size });

  const dirty = [];
  let skipped = 0;
  for (const c of candidates) {
    const prev = existing.get(c.key);
    if (prev && prev.mtime === c.mtime && prev.size === c.size) {
      skipped++;
      continue;
    }
    dirty.push(c);
  }

  if (dirty.length === 0) {
    return { indexed: 0, skipped, remaining: 0, ms: Date.now() - t0 };
  }

  const upsert = db.prepare(`
    INSERT INTO sessions (key, agent, id, path, cwd, title, preview, meta, updated_at, file_mtime, file_size, search_text)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      path = excluded.path,
      cwd = excluded.cwd,
      title = excluded.title,
      preview = excluded.preview,
      meta = excluded.meta,
      updated_at = excluded.updated_at,
      file_mtime = excluded.file_mtime,
      file_size = excluded.file_size,
      search_text = excluded.search_text
  `);

  const delSkills = db.prepare("DELETE FROM skill_uses WHERE session_key = ?");
  const insSkill = db.prepare(`
    INSERT OR IGNORE INTO skill_uses (session_key, agent, skill_name, user_invoked, agent_invoked, used_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const ocDb = dirty.some((c) => c.agent === "opencode")
    ? openExternalSqlite(join(home, ".local", "share", "opencode", "opencode.db"))
    : null;

  let indexed = 0;
  const parseStart = Date.now();
  try {
    db.exec("BEGIN IMMEDIATE");
    for (const c of dirty) {
      if (indexed >= maxToIndex) break;
      if (indexed > 0 && Date.now() - parseStart >= budgetMs) break;
      let rec = null;
      try {
        if (c.agent === "pi") rec = parsePiCandidate(c);
        else if (c.agent === "claude") rec = parseClaudeCandidate(c);
        else if (c.agent === "cursor") rec = parseCursorCandidate(c);
        else if (c.agent === "agy") rec = parseAgyCandidate(c);
        else if (c.agent === "codex") rec = parseCodexCandidate(c);
        else if (c.agent === "opencode") rec = parseOpencodeCandidate(c, ocDb);
      } catch { continue; }
      if (!rec) continue;
      upsert.run(
        rec.key, rec.agent, rec.id, rec.path, rec.cwd,
        rec.title, rec.preview, rec.meta, rec.updatedAt,
        rec.mtime, rec.size, rec.searchText,
      );
      delSkills.run(rec.key);
      if (Array.isArray(rec.skills)) {
        for (const sk of rec.skills) {
          if (!sk) continue;
          const name = typeof sk === "string" ? sk : sk.name;
          const user = typeof sk === "string" ? 0 : (sk.user ? 1 : 0);
          const agent = typeof sk === "string" ? 1 : (sk.agent ? 1 : 0);
          if (name) insSkill.run(rec.key, rec.agent, name, user, agent, rec.updatedAt || 0);
        }
      }
      indexed++;
    }
    db.exec("COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw err;
  } finally {
    ocDb?.close();
  }

  return {
    indexed,
    skipped,
    remaining: Math.max(0, dirty.length - indexed),
    ms: Date.now() - t0,
  };
}

function triggerBackgroundBackfill(dbPath) {
  try {
    if (existsSync(LOCK_FILE)) {
      const st = statSync(LOCK_FILE);
      if (Date.now() - st.mtimeMs < 120_000) return;
    }
    writeFileSync(LOCK_FILE, String(process.pid));
    const self = fileURLToPath(import.meta.url);
    const child = spawn(process.execPath, [self, "sync", "--all", "--db", dbPath, "--unlock"], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  } catch { /* best effort */ }
}

// ---- Querying ----

function rowToSession(r) {
  return {
    id: r.id,
    agent: r.agent,
    title: r.title || r.id.slice(0, 8),
    preview: r.preview || "",
    ...(r.snippet ? { snippet: r.snippet } : {}),
    cwd: r.cwd || "",
    updatedAt: Number(r.updated_at) || 0,
    ...(r.path ? { file: r.path } : {}),
    meta: r.meta || "",
  };
}

export function queryRecentSessions(db, { agent = "all", cwd = "", limit = 50 } = {}) {
  const conds = [];
  const params = [];
  if (agent && agent !== "all" && agent !== "shell") {
    conds.push("agent = ?");
    params.push(agent);
  }
  if (cwd) {
    conds.push("cwd = ?");
    params.push(normalizeCwd(cwd));
  }
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const rows = db.prepare(`
    SELECT id, agent, path, cwd, title, preview, meta, updated_at
    FROM sessions
    ${where}
    ORDER BY updated_at DESC
    LIMIT ?
  `).all(...params, Number(limit) || 50);
  return rows.map(rowToSession);
}

export function querySearchSessions(db, query, { agent = "all", cwd = "", limit = 40 } = {}) {
  const fts = buildFtsQuery(query);
  if (!fts) return queryRecentSessions(db, { agent, cwd, limit });

  const conds = ["sessions_fts MATCH ?"];
  const params = [fts];
  if (agent && agent !== "all" && agent !== "shell") {
    conds.push("s.agent = ?");
    params.push(agent);
  }
  if (cwd) {
    conds.push("s.cwd = ?");
    params.push(normalizeCwd(cwd));
  }

  const rows = db.prepare(`
    SELECT s.id, s.agent, s.path, s.cwd, s.title, s.preview, s.meta, s.updated_at,
           snippet(sessions_fts, 0, '«', '»', '…', 16) AS body_snip,
           snippet(sessions_fts, 1, '«', '»', '…', 16) AS title_snip,
           bm25(sessions_fts, 1.0, 4.0, 0.5) AS rank
    FROM sessions_fts f
    JOIN sessions s ON s.rowid = f.rowid
    WHERE ${conds.join(" AND ")}
    ORDER BY rank ASC, s.updated_at DESC
    LIMIT ?
  `).all(...params, Number(limit) || 40);

  return rows.map((r) => {
    const bSnip = String(r.body_snip || "").replace(/\s+/g, " ").trim();
    const tSnip = String(r.title_snip || "").replace(/\s+/g, " ").trim();
    const snippet = bSnip.includes("«") ? bSnip : tSnip.includes("«") ? tSnip : extractSnippet(r.preview || r.title, query);
    return rowToSession({ ...r, snippet });
  });
}

export function querySkillCounts(db) {
  const rows = db.prepare(`
    SELECT skill_name,
           agent,
           COUNT(*) AS count,
           SUM(user_invoked) AS user_count,
           SUM(agent_invoked) AS agent_count,
           MAX(used_at) AS last_used_at
    FROM skill_uses
    GROUP BY skill_name, agent
  `).all();
  const counts = {};
  for (const r of rows) {
    const name = String(r.skill_name || "").toLowerCase();
    if (!name) continue;
    const n = Number(r.count) || 0;
    const u = Number(r.user_count) || 0;
    const a = Number(r.agent_count) || 0;
    const lastUsedAt = Number(r.last_used_at) || 0;
    if (!counts[name]) {
      counts[name] = {
        total: 0,
        userTotal: 0,
        agentTotal: 0,
        lastUsedAt: 0,
        byAgent: {},
        byAgentDetail: {},
      };
    }
    counts[name].byAgent[r.agent] = n;
    counts[name].byAgentDetail[r.agent] = { total: n, user: u, agent: a, lastUsedAt };
    counts[name].total += n;
    counts[name].userTotal += u;
    counts[name].agentTotal += a;
    if (lastUsedAt > counts[name].lastUsedAt) counts[name].lastUsedAt = lastUsedAt;
  }
  const staleRow = db.prepare("SELECT COUNT(*) AS stale FROM sessions WHERE file_mtime = 0").get();
  return { counts, stale: Number(staleRow?.stale) || 0 };
}

export function getIndexStats(db, dbPath) {
  const byAgent = db.prepare("SELECT agent, COUNT(*) AS count FROM sessions GROUP BY agent ORDER BY count DESC").all();
  const total = byAgent.reduce((acc, r) => acc + Number(r.count), 0);
  const skillRow = db.prepare("SELECT COUNT(*) AS uses, COUNT(DISTINCT skill_name) AS skills FROM skill_uses").get();
  let sizeBytes = 0;
  if (dbPath && dbPath !== ":memory:" && existsSync(dbPath)) {
    try { sizeBytes = statSync(dbPath).size; } catch { /* ignore */ }
  }
  return {
    total,
    byAgent,
    skillUses: Number(skillRow?.uses) || 0,
    distinctSkills: Number(skillRow?.skills) || 0,
    sizeBytes,
    dbPath,
  };
}

// ---- CLI ----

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
  const dbPath = args.db || defaultDbPath();
  const db = openIndexDb(dbPath);
  try {
    if (cmd === "sync") {
      const res = syncIndex(db, {
        agent: args.agent || "all",
        budgetMs: args.all ? Infinity : Number(args["budget-ms"] || Infinity),
        maxToIndex: args.limit ? Number(args.limit) : Infinity,
      });
      if (args.unlock && existsSync(LOCK_FILE)) {
        try { unlinkSync(LOCK_FILE); } catch { /* ignore */ }
      }
      process.stdout.write(JSON.stringify({ ok: true, ...res, dbPath }) + "\n");
    } else if (cmd === "list") {
      const sync = args["no-sync"] ? { indexed: 0, remaining: 0 } : syncIndex(db, {
        agent: args.agent || "all",
        budgetMs: 80,
        maxToIndex: 30,
        recentOnly: true,
      });
      if (sync.remaining > 0 || (getIndexStats(db).total === 0)) triggerBackgroundBackfill(dbPath);
      const sessions = queryRecentSessions(db, {
        agent: args.agent || "all",
        cwd: args.cwd || "",
        limit: Number(args.limit) || 50,
      });
      process.stdout.write(JSON.stringify({ ok: true, sessions, indexing: sync.remaining > 0, remaining: sync.remaining }));
    } else if (cmd === "search") {
      const q = args.query || args._.slice(1).join(" ");
      const sync = args["no-sync"] ? { indexed: 0, remaining: 0 } : syncIndex(db, {
        agent: args.agent || "all",
        budgetMs: 80,
        maxToIndex: 30,
        recentOnly: true,
      });
      if (sync.remaining > 0) triggerBackgroundBackfill(dbPath);
      const sessions = querySearchSessions(db, q, {
        agent: args.agent || "all",
        cwd: args.cwd || "",
        limit: Number(args.limit) || 40,
      });
      process.stdout.write(JSON.stringify({ ok: true, sessions, indexing: sync.remaining > 0, remaining: sync.remaining }));
    } else if (cmd === "skill-counts") {
      const sync = args["no-sync"] ? { indexed: 0, remaining: 0 } : syncIndex(db, {
        agent: args.agent || "all",
        budgetMs: 60,
        maxToIndex: 25,
        recentOnly: true,
      });
      const res = querySkillCounts(db);
      if (sync.remaining > 0 || res.stale > 0 || getIndexStats(db).total === 0) {
        triggerBackgroundBackfill(dbPath);
      }
      process.stdout.write(JSON.stringify({ ok: true, counts: res.counts, indexing: sync.remaining > 0 || res.stale > 0 }));
    } else if (cmd === "stats") {
      process.stdout.write(JSON.stringify({ ok: true, ...getIndexStats(db, dbPath) }, null, 2) + "\n");
    } else {
      process.stderr.write("Usage: session-index.mjs <sync|list|search|skill-counts|stats> [--agent all|pi|agy|claude|codex|opencode|cursor] [--cwd dir] [--query text] [--limit n] [--db path]\n");
      process.exit(2);
    }
  } catch (err) {
    if (args.unlock && existsSync(LOCK_FILE)) {
      try { unlinkSync(LOCK_FILE); } catch { /* ignore */ }
    }
    process.stdout.write(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    process.exit(1);
  } finally {
    db.close();
  }
}
