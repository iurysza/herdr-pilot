#!/usr/bin/env node
// Standalone incremental SQLite FTS5 session index for Pilot (Schema v4).
// Zero external dependencies (Node built-in `node:sqlite`), works across
// Pi, Antigravity CLI, Claude Code, Codex, OpenCode, and Cursor.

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
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import {
  baseName,
  buildFtsMatch,
  buildQuorum,
  clampMarkedSnippet,
  contentTerms,
  extractPromptSkillNames,
  highlightTerms,
  normalizeCwd,
  parseSearchQuery,
  relaxedTerms,
  resumeArgv,
  skillNameFromPath,
  stemTerm,
} from "./model.js";

export const INDEX_SCHEMA_VERSION = "4";
export const DAEMON_PROTOCOL_VERSION = 2;

const MAX_TURN_CHARS = 65_536;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const STREAM_CHUNK_BYTES = 64 * 1024;
const DAY_MS = 86_400_000;
const READ_TOOL_NAMES = new Set(["read", "read_file", "view_file", "open_file"]);
const SHELL_TOOL_NAMES = new Set(["bash", "sh", "exec_command", "shell_command", "run_command", "run_shell_command"]);
const CODEX_BOILERPLATE = /^\s*(?:# AGENTS\.md instructions|<recommended_plugins>|<environment_context>|<INSTRUCTIONS>|<permissions instructions>|<collaboration_mode>|<turn_aborted>)/;
const LOCK_FILE = join(tmpdir(), "pilot-index.lock");

export function defaultStateDir(home = homedir()) {
  const base = process.env.XDG_CACHE_HOME || join(home, ".cache");
  return join(base, "pilot");
}

export function defaultDbPath(home = homedir()) {
  return join(defaultStateDir(home), "sessions.sqlite");
}

// ---- Skill extraction helpers (preserved from v3) ----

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

// ---- Text & streaming helpers ----

function cleanLine(text, max = 96) {
  if (typeof text !== "string") return "";
  const stripped = text.replace(/<\/?[A-Za-z][^>\n]*>/g, " ");
  for (const raw of stripped.split(/\r?\n/)) {
    const s = raw.replace(/\s+/g, " ").trim();
    if (s) return s.length > max ? s.slice(0, max - 1).trimEnd() + "…" : s;
  }
  return "";
}

function normalizeTurnText(text) {
  if (typeof text !== "string") return "";
  const s = text.replace(/\r\n/g, "\n").trim();
  if (!s) return "";
  return s.length > MAX_TURN_CHARS ? s.slice(0, MAX_TURN_CHARS) : s;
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

function parseRelativeOrIsoMs(raw) {
  if (raw == null || raw === "") return 0;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw < 1e12 ? raw * 1000 : raw;
  const s = String(raw).trim();
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n < 1e12 ? n * 1000 : n;
  }
  const rel = /^(\d+)\s*([hdwm])$/i.exec(s);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const mult = unit === "h" ? 3_600_000 : unit === "d" ? DAY_MS : unit === "w" ? 7 * DAY_MS : 30 * DAY_MS;
    return Date.now() - n * mult;
  }
  return parseTimestampMs(s);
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
    else if ((b.type === "text" || b.type === "output_text" || b.type === "input_text") && typeof b.text === "string") {
      parts.push(b.text);
    }
  }
  return parts.join("\n").trim();
}

function deriveProject(cwd, fallbackSlug = "") {
  const norm = normalizeCwd(cwd);
  if (norm) return baseName(norm);
  if (!fallbackSlug) return "";
  const cleaned = String(fallbackSlug).replace(/^-+|-+$/g, "");
  const parts = cleaned.split("-").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : cleaned;
}

// Memory-bounded streaming JSONL reader (64 KB chunks; never loads full file into one string).
export function forEachJsonlLine(filePath, onLine) {
  const fd = openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  const decoder = new StringDecoder("utf8");
  let carry = "";
  let skippingOversized = false;
  try {
    let bytesRead;
    while ((bytesRead = readSync(fd, buf, 0, STREAM_CHUNK_BYTES, null)) > 0) {
      const chunk = decoder.write(buf.subarray(0, bytesRead));
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf("\n", start);
        if (nl < 0) {
          if (!skippingOversized) {
            carry += chunk.slice(start);
            if (carry.length > MAX_LINE_BYTES) {
              carry = "";
              skippingOversized = true;
            }
          }
          break;
        }
        if (skippingOversized) {
          skippingOversized = false;
          carry = "";
        } else {
          const line = carry ? carry + chunk.slice(start, nl) : chunk.slice(start, nl);
          carry = "";
          if (line.length > 0) onLine(line);
        }
        start = nl + 1;
      }
    }
    const tail = decoder.end();
    if (!skippingOversized) {
      const last = carry + tail;
      if (last.length > 0) onLine(last);
    }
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

// ---- SQLite v4 schema & migration ----

const V4_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS sessions (
    key TEXT PRIMARY KEY,
    agent TEXT NOT NULL,
    id TEXT NOT NULL,
    path TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '',
    project TEXT NOT NULL DEFAULT '',
    branch TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    preview TEXT NOT NULL DEFAULT '',
    meta TEXT NOT NULL DEFAULT '',
    parent_key TEXT NOT NULL DEFAULT '',
    is_subagent INTEGER NOT NULL DEFAULT 0,
    message_count INTEGER NOT NULL DEFAULT 0,
    user_message_count INTEGER NOT NULL DEFAULT 0,
    assistant_message_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    file_mtime INTEGER NOT NULL DEFAULT 0,
    file_size INTEGER NOT NULL DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_agent_updated ON sessions(agent, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_project_updated ON sessions(project COLLATE NOCASE, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_cwd_updated ON sessions(cwd, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_sessions_branch ON sessions(branch COLLATE NOCASE);
  CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_key);

  CREATE TABLE IF NOT EXISTS messages (
    rowid INTEGER PRIMARY KEY,
    session_key TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
    msg_idx INTEGER NOT NULL,
    role TEXT NOT NULL,
    ts INTEGER NOT NULL DEFAULT 0,
    text TEXT NOT NULL,
    UNIQUE(session_key, msg_idx)
  );

  CREATE INDEX IF NOT EXISTS idx_messages_session_idx ON messages(session_key, msg_idx);

  CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
    title, project, cwd, branch, preview,
    content='sessions',
    content_rowid='rowid',
    tokenize='unicode61 remove_diacritics 2'
  );

  CREATE VIRTUAL TABLE IF NOT EXISTS sessions_trigram USING fts5(
    title, project, cwd, branch, preview,
    content='sessions',
    content_rowid='rowid',
    tokenize='trigram case_sensitive 0'
  );

  CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    text,
    content='messages',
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
    INSERT INTO sessions_fts(rowid, title, project, cwd, branch, preview)
    VALUES (new.rowid, new.title, new.project, new.cwd, new.branch, new.preview);
    INSERT INTO sessions_trigram(rowid, title, project, cwd, branch, preview)
    VALUES (new.rowid, new.title, new.project, new.cwd, new.branch, new.preview);
  END;

  CREATE TRIGGER IF NOT EXISTS sessions_ad AFTER DELETE ON sessions BEGIN
    INSERT INTO sessions_fts(sessions_fts, rowid, title, project, cwd, branch, preview)
    VALUES ('delete', old.rowid, old.title, old.project, old.cwd, old.branch, old.preview);
    INSERT INTO sessions_trigram(sessions_trigram, rowid, title, project, cwd, branch, preview)
    VALUES ('delete', old.rowid, old.title, old.project, old.cwd, old.branch, old.preview);
  END;

  CREATE TRIGGER IF NOT EXISTS sessions_au AFTER UPDATE ON sessions BEGIN
    INSERT INTO sessions_fts(sessions_fts, rowid, title, project, cwd, branch, preview)
    VALUES ('delete', old.rowid, old.title, old.project, old.cwd, old.branch, old.preview);
    INSERT INTO sessions_fts(rowid, title, project, cwd, branch, preview)
    VALUES (new.rowid, new.title, new.project, new.cwd, new.branch, new.preview);
    INSERT INTO sessions_trigram(sessions_trigram, rowid, title, project, cwd, branch, preview)
    VALUES ('delete', old.rowid, old.title, old.project, old.cwd, old.branch, old.preview);
    INSERT INTO sessions_trigram(rowid, title, project, cwd, branch, preview)
    VALUES (new.rowid, new.title, new.project, new.cwd, new.branch, new.preview);
  END;

  CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
  END;

  CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
  END;

  CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
    INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
  END;
`;

export function openIndexDb(dbPath = defaultDbPath(), { forceRebuild = false } = {}) {
  if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS index_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  `);

  const verRow = db.prepare("SELECT v FROM index_meta WHERE k = 'schema_version'").get();
  if (forceRebuild || verRow?.v !== INDEX_SCHEMA_VERSION) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        DROP TRIGGER IF EXISTS sessions_ai;
        DROP TRIGGER IF EXISTS sessions_ad;
        DROP TRIGGER IF EXISTS sessions_au;
        DROP TRIGGER IF EXISTS messages_ai;
        DROP TRIGGER IF EXISTS messages_ad;
        DROP TRIGGER IF EXISTS messages_au;
        DROP TABLE IF EXISTS messages_fts;
        DROP TABLE IF EXISTS sessions_trigram;
        DROP TABLE IF EXISTS sessions_fts;
        DROP TABLE IF EXISTS messages;
        DROP TABLE IF EXISTS sessions;
      `);
      db.exec(V4_SCHEMA_SQL);
      const skillCols = new Set(db.prepare("PRAGMA table_info(skill_uses)").all().map((c) => c.name));
      if (!skillCols.has("user_invoked")) db.exec("ALTER TABLE skill_uses ADD COLUMN user_invoked INTEGER NOT NULL DEFAULT 0;");
      if (!skillCols.has("agent_invoked")) db.exec("ALTER TABLE skill_uses ADD COLUMN agent_invoked INTEGER NOT NULL DEFAULT 0;");
      if (!skillCols.has("used_at")) db.exec("ALTER TABLE skill_uses ADD COLUMN used_at INTEGER NOT NULL DEFAULT 0;");

      const setMeta = db.prepare("INSERT OR REPLACE INTO index_meta (k, v) VALUES (?, ?)");
      setMeta.run("schema_version", INDEX_SCHEMA_VERSION);
      setMeta.run("rebuilding", "1");
      setMeta.run("rebuild_done", "0");
      setMeta.run("rebuild_total", "0");
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw err;
    }
  } else {
    db.exec(V4_SCHEMA_SQL);
  }
  return db;
}

export function getMetaValue(db, key, fallback = "") {
  try {
    const row = db.prepare("SELECT v FROM index_meta WHERE k = ?").get(key);
    return row ? String(row.v) : fallback;
  } catch {
    return fallback;
  }
}

export function setMetaValue(db, key, value) {
  db.prepare("INSERT OR REPLACE INTO index_meta (k, v) VALUES (?, ?)").run(key, String(value));
}

export function isRebuilding(db) {
  return getMetaValue(db, "rebuilding", "0") === "1";
}

// ---- Per-harness candidate discovery & streaming extraction ----

function discoverPiNested(cwdDir, parentStem, subDir, depth, out) {
  if (depth > 3) return;
  let entries;
  try { entries = readdirSync(subDir, { withFileTypes: true }); } catch { return; }
  const parentKey = `pi:${join(cwdDir, `${parentStem}.jsonl`)}`;
  for (const ent of entries) {
    const full = join(subDir, ent.name);
    if (ent.isDirectory()) {
      discoverPiNested(cwdDir, parentStem, full, depth + 1, out);
    } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
      try {
        const st = statSync(full);
        out.push({
          key: `pi:${full}`,
          agent: "pi",
          file: full,
          parentKey,
          isSubagent: 1,
          mtime: Math.floor(st.mtimeMs),
          size: st.size,
          updatedAt: Math.floor(st.mtimeMs),
        });
      } catch { /* ignore */ }
    }
  }
}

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
    let entries;
    try { entries = readdirSync(fullDir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = join(fullDir, ent.name);
      if (ent.isDirectory()) {
        // Nested Pi subagent runs: <cwd-slug>/<parent-stem>/<sub-id>/run-<n>/session.jsonl
        discoverPiNested(fullDir, ent.name, full, 1, out);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        try {
          const st = statSync(full);
          out.push({
            key: `pi:${full}`,
            agent: "pi",
            file: full,
            parentKey: "",
            isSubagent: 0,
            mtime: Math.floor(st.mtimeMs),
            size: st.size,
            updatedAt: Math.floor(st.mtimeMs),
          });
        } catch { /* ignore */ }
      }
    }
  }
  return out;
}

function parsePiCandidate(cand) {
  let id = "", cwd = "", branch = "", customName = "", firstUser = "", modelName = "";
  let createdAt = 0;
  let userCount = 0;
  let assistantCount = 0;
  const messages = [];
  const userSkills = new Set();
  const agentSkills = new Set();

  forEachJsonlLine(cand.file, (line) => {
    if (!line.startsWith("{")) return;
    // Fast skip for bulky toolResult lines that never carry user/assistant text or toolCalls.
    const head = line.length > 320 ? line.slice(0, 320) : line;
    if (head.includes('"role":"toolResult"') || head.includes('"role": "toolResult"')) return;
    let o;
    try { o = JSON.parse(line); } catch { return; }
    const ts = parseTimestampMs(o.timestamp);
    if (ts > 0 && (!createdAt || ts < createdAt)) createdAt = ts;

    if (o.type === "session") {
      id = o.id || id;
      cwd = o.cwd || cwd;
      if (typeof o.branch === "string" && o.branch) branch = o.branch;
      else if (typeof o.gitBranch === "string" && o.gitBranch) branch = o.gitBranch;
    } else if (o.type === "session_info") {
      if (o.name) customName = o.name;
      if (typeof o.branch === "string" && o.branch) branch = o.branch;
    } else if (o.type === "model_change" && o.modelId) {
      modelName = o.modelId;
    } else if (o.type === "message" && (o.message?.role === "user" || o.message?.role === "assistant")) {
      const role = o.message.role;
      if (role === "assistant" && Array.isArray(o.message.content)) {
        for (const b of o.message.content) {
          if (b && (b.type === "toolCall" || b.type === "tool_use")) {
            addSkillFromTool(agentSkills, b.name, b.arguments ?? b.input);
          }
        }
      }
      const txt = normalizeTurnText(extractTextBlock(o.message.content));
      if (!txt) return;
      if (role === "user") {
        userCount++;
        if (!firstUser && cleanLine(txt)) firstUser = txt;
        addSkills(userSkills, extractPromptSkillNames(txt, "pi"));
      } else {
        assistantCount++;
      }
      messages.push({ msgIdx: messages.length, role, ts: ts || cand.updatedAt, text: txt });
    }
  });

  const normCwd = normalizeCwd(cwd);
  const project = deriveProject(normCwd);
  const title = cleanLine(customName) || cleanLine(firstUser) || id.slice(0, 8) || basename(cand.file);
  return {
    key: cand.key,
    agent: "pi",
    id: id || cand.file,
    path: cand.file,
    cwd: normCwd,
    project,
    branch,
    model: modelName,
    title,
    preview: cleanLine(firstUser, 260),
    meta: [userCount ? `${userCount} msgs` : "", modelName].filter(Boolean).join(" · "),
    parentKey: cand.parentKey || "",
    isSubagent: cand.isSubagent ? 1 : 0,
    messageCount: messages.length,
    userMessageCount: userCount,
    assistantMessageCount: assistantCount,
    createdAt: createdAt || cand.updatedAt,
    updatedAt: cand.updatedAt,
    mtime: cand.mtime,
    size: cand.size,
    messages,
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
  let cwd = "", summary = "", firstUser = "", branch = "", model = "";
  let createdAt = 0;
  let userCount = 0;
  let assistantCount = 0;
  const messages = [];
  const userSkills = new Set();
  const agentSkills = new Set();

  forEachJsonlLine(cand.file, (line) => {
    if (!line.startsWith("{")) return;
    let o;
    try { o = JSON.parse(line); } catch { return; }
    const ts = parseTimestampMs(o.timestamp);
    if (ts > 0 && (!createdAt || ts < createdAt)) createdAt = ts;
    if (!cwd && typeof o.cwd === "string") cwd = o.cwd;
    if (!branch && typeof o.gitBranch === "string") branch = o.gitBranch;
    if (o.type === "summary" && typeof o.summary === "string") summary = o.summary;
    if ((o.type === "user" || o.type === "assistant") && !o.isSidechain && !o.isMeta && o.message) {
      if (o.type === "assistant") {
        if (typeof o.message.model === "string" && o.message.model && !o.message.model.startsWith("<")) {
          model = o.message.model;
        }
        if (Array.isArray(o.message.content)) {
          for (const b of o.message.content) {
            if (b && b.type === "tool_use") addSkillFromTool(agentSkills, b.name, b.input);
          }
        }
      }
      if (o.type === "user" && Array.isArray(o.message.content) && o.message.content.some((x) => x?.type === "tool_result")) {
        return;
      }
      const txt = normalizeTurnText(extractTextBlock(o.message.content));
      if (!txt) return;
      if (o.type === "user") {
        userCount++;
        if (!firstUser && cleanLine(txt)) firstUser = txt;
        addSkills(userSkills, extractPromptSkillNames(txt, "claude"));
      } else {
        assistantCount++;
      }
      messages.push({ msgIdx: messages.length, role: o.type, ts: ts || cand.updatedAt, text: txt });
    }
  });

  const normCwd = normalizeCwd(cwd);
  const project = deriveProject(normCwd);
  const title = cleanLine(summary) || cleanLine(firstUser) || cand.id.slice(0, 8);
  return {
    key: cand.key,
    agent: "claude",
    id: cand.id,
    path: cand.file,
    cwd: normCwd,
    project,
    branch,
    model,
    title,
    preview: cleanLine(firstUser || summary, 260),
    meta: [branch, model].filter(Boolean).join(" · "),
    parentKey: "",
    isSubagent: 0,
    messageCount: messages.length,
    userMessageCount: userCount,
    assistantMessageCount: assistantCount,
    createdAt: createdAt || cand.updatedAt,
    updatedAt: cand.updatedAt,
    mtime: cand.mtime,
    size: cand.size,
    messages,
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
          projectSlug: d,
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
  let firstUser = "";
  let createdAt = 0;
  let userCount = 0;
  let assistantCount = 0;
  const messages = [];
  const userSkills = new Set();
  const agentSkills = new Set();

  forEachJsonlLine(cand.file, (line) => {
    if (!line.startsWith("{")) return;
    let o;
    try { o = JSON.parse(line); } catch { return; }
    const ts = parseTimestampMs(o.timestamp || o.createdAt);
    if (ts > 0 && (!createdAt || ts < createdAt)) createdAt = ts;
    if ((o.role === "user" || o.role === "assistant") && o.message) {
      if (o.role === "assistant" && Array.isArray(o.message.content)) {
        for (const b of o.message.content) {
          if (b && b.type === "tool_use") addSkillFromTool(agentSkills, b.name, b.input);
        }
      }
      const txt = extractTextBlock(o.message.content);
      if (!txt || txt.trimStart().startsWith('[{"role":"system"')) return;
      const m = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/.exec(txt);
      const clean = normalizeTurnText(m ? m[1] : txt);
      if (!clean) return;
      if (o.role === "user") {
        userCount++;
        if (!firstUser && cleanLine(clean)) firstUser = clean;
        addSkills(userSkills, extractPromptSkillNames(clean, "cursor"));
      } else {
        assistantCount++;
      }
      messages.push({ msgIdx: messages.length, role: o.role, ts: ts || cand.updatedAt, text: clean });
    }
  });

  const project = deriveProject("", cand.projectSlug || "");
  const title = cleanLine(firstUser) || cand.id.slice(0, 8);
  return {
    key: cand.key,
    agent: "cursor",
    id: cand.id,
    path: cand.file,
    cwd: "",
    project,
    branch: "",
    model: "",
    title,
    preview: cleanLine(firstUser, 260),
    meta: "",
    parentKey: "",
    isSubagent: 0,
    messageCount: messages.length,
    userMessageCount: userCount,
    assistantMessageCount: assistantCount,
    createdAt: createdAt || cand.updatedAt,
    updatedAt: cand.updatedAt,
    mtime: cand.mtime,
    size: cand.size,
    messages,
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
      const hasFile = existsSync(file);
      let fileSize = Number(r.step_count) || 0;
      let fileMtime = updatedAt;
      if (hasFile) {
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
        file: hasFile ? file : "",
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
  const r = cand.row || {};
  let cwd = "";
  try {
    const uris = JSON.parse(r.workspace_uris || "[]");
    if (Array.isArray(uris) && uris[0]) cwd = fileUriToPath(uris[0]);
  } catch { /* ignore */ }
  let createdAt = 0;
  let userCount = 0;
  let assistantCount = 0;
  const messages = [];
  const userSkills = new Set();
  const agentSkills = new Set();

  if (cand.file && existsSync(cand.file)) {
    try {
      forEachJsonlLine(cand.file, (line) => {
        if (!line.startsWith("{")) return;
        let o;
        try { o = JSON.parse(line); } catch { return; }
        const ts = parseTimestampMs(o.timestamp || o.created_at);
        if (ts > 0 && (!createdAt || ts < createdAt)) createdAt = ts;
        if (o.type === "USER_INPUT" && typeof o.content === "string") {
          const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(o.content);
          const userTxt = normalizeTurnText(m ? m[1] : o.content);
          if (userTxt) {
            userCount++;
            messages.push({ msgIdx: messages.length, role: "user", ts: ts || cand.updatedAt, text: userTxt });
            addSkills(userSkills, extractPromptSkillNames(userTxt, "agy"));
          }
        } else if (o.type === "PLANNER_RESPONSE") {
          if (typeof o.content === "string") {
            const txt = normalizeTurnText(o.content);
            if (txt) {
              assistantCount++;
              messages.push({ msgIdx: messages.length, role: "assistant", ts: ts || cand.updatedAt, text: txt });
            }
          }
          if (Array.isArray(o.tool_calls)) {
            for (const tc of o.tool_calls) {
              if (tc) addSkillFromTool(agentSkills, tc.name, tc.args ?? tc.arguments);
            }
          }
        }
      });
    } catch { /* ignore */ }
  }

  if (messages.length === 0 && r.preview) {
    const fallback = normalizeTurnText(String(r.preview));
    if (fallback) {
      userCount = 1;
      messages.push({ msgIdx: 0, role: "user", ts: cand.updatedAt, text: fallback });
    }
  }

  const normCwd = normalizeCwd(cwd);
  const project = deriveProject(normCwd);
  const title = cleanLine(r.title) || cleanLine(r.preview) || cand.id.slice(0, 8);
  return {
    key: cand.key,
    agent: "agy",
    id: cand.id,
    path: cand.file || "",
    cwd: normCwd,
    project,
    branch: "",
    model: "",
    title,
    preview: cleanLine(r.preview, 260),
    meta: r.step_count ? `${r.step_count} steps` : "",
    parentKey: "",
    isSubagent: 0,
    messageCount: messages.length,
    userMessageCount: userCount,
    assistantMessageCount: assistantCount,
    createdAt: createdAt || cand.updatedAt,
    updatedAt: cand.updatedAt,
    mtime: cand.mtime,
    size: cand.size,
    messages,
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
  const r = cand.row || {};
  let createdAt = 0;
  let userCount = 0;
  let assistantCount = 0;
  const messages = [];
  const userSkills = new Set();
  const agentSkills = new Set();

  if (r.first_user_message) addSkills(userSkills, extractPromptSkillNames(r.first_user_message, "codex"));

  const pushCodexMessage = (role, rawText, ts) => {
    const txt = normalizeTurnText(rawText);
    if (!txt || CODEX_BOILERPLATE.test(txt)) return;
    const prev = messages[messages.length - 1];
    // Avoid duplicating event_msg + response_item turns with identical text at adjacent timestamps.
    if (prev && prev.role === role && prev.text === txt && Math.abs((ts || cand.updatedAt) - prev.ts) <= 10_000) {
      return;
    }
    if (role === "user") {
      userCount++;
      addSkills(userSkills, extractPromptSkillNames(txt, "codex"));
    } else {
      assistantCount++;
    }
    messages.push({ msgIdx: messages.length, role, ts: ts || cand.updatedAt, text: txt });
  };

  if (cand.file && existsSync(cand.file)) {
    try {
      forEachJsonlLine(cand.file, (line) => {
        if (!line.startsWith("{")) return;
        let o;
        try { o = JSON.parse(line); } catch { return; }
        const ts = parseTimestampMs(o.timestamp);
        if (ts > 0 && (!createdAt || ts < createdAt)) createdAt = ts;
        if (o.type === "event_msg" && (o.payload?.type === "user_message" || o.payload?.type === "agent_message")) {
          if (typeof o.payload.message === "string") {
            pushCodexMessage(o.payload.type === "user_message" ? "user" : "assistant", o.payload.message, ts);
          }
        } else if (o.type === "response_item" && o.payload?.type === "message" && (o.payload.role === "user" || o.payload.role === "assistant")) {
          const txt = extractTextBlock(o.payload.content);
          if (txt) pushCodexMessage(o.payload.role, txt, ts);
        } else if (o.type === "response_item" && o.payload?.type === "function_call") {
          addSkillFromTool(agentSkills, o.payload.name, o.payload.arguments);
        }
      });
    } catch { /* ignore */ }
  }

  if (messages.length === 0 && r.first_user_message) {
    pushCodexMessage("user", r.first_user_message, cand.updatedAt);
  }

  const normCwd = normalizeCwd(r.cwd || "");
  const project = deriveProject(normCwd);
  const title = cleanLine(r.title) || cleanLine(r.first_user_message) || cand.id.slice(0, 8);
  return {
    key: cand.key,
    agent: "codex",
    id: cand.id,
    path: cand.file || "",
    cwd: normCwd,
    project,
    branch: r.git_branch || "",
    model: r.model || "",
    title,
    preview: cleanLine(r.preview || r.first_user_message, 260),
    meta: [r.git_branch, r.model].filter(Boolean).join(" · "),
    parentKey: "",
    isSubagent: 0,
    messageCount: messages.length,
    userMessageCount: userCount,
    assistantMessageCount: assistantCount,
    createdAt: createdAt || cand.updatedAt,
    updatedAt: cand.updatedAt,
    mtime: cand.mtime,
    size: cand.size,
    messages,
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
  const r = cand.row || {};
  const userSkills = new Set();
  const agentSkills = new Set();
  const messages = [];
  let firstText = "";
  let createdAt = 0;
  let userCount = 0;
  let assistantCount = 0;

  if (ocDb) {
    let parts = [];
    try {
      parts = ocDb.prepare(`
        SELECT p.type, p.message_id, p.time_created, m.type AS msg_role,
               json_extract(p.data, '$.text') AS txt,
               json_extract(p.data, '$.tool') AS tool_name,
               json_extract(p.data, '$.state.input') AS tool_input
        FROM session_part p
        LEFT JOIN session_message m ON m.id = p.message_id
        WHERE p.session_id = ? AND p.type IN ('text', 'tool')
        ORDER BY COALESCE(m.seq, 0) ASC, p.time_created ASC, p.ordinal ASC
      `).all(cand.id);
    } catch {
      try {
        parts = ocDb.prepare(`
          SELECT type, message_id, time_created, NULL AS msg_role,
                 json_extract(data, '$.text') AS txt,
                 json_extract(data, '$.tool') AS tool_name,
                 json_extract(data, '$.state.input') AS tool_input
          FROM session_part
          WHERE session_id = ? AND type IN ('text', 'tool')
          ORDER BY time_created ASC
        `).all(cand.id);
      } catch {
        parts = [];
      }
    }

    let curMsgId = null;
    let curRole = "user";
    let curTs = 0;
    let curBuf = [];

    const flush = () => {
      if (!curBuf.length) return;
      const txt = normalizeTurnText(curBuf.join("\n"));
      curBuf = [];
      if (!txt) return;
      if (!firstText) firstText = txt;
      if (curRole === "user") {
        userCount++;
        addSkills(userSkills, extractPromptSkillNames(txt, "opencode"));
      } else {
        assistantCount++;
      }
      messages.push({ msgIdx: messages.length, role: curRole, ts: curTs || cand.updatedAt, text: txt });
    };

    for (const p of parts) {
      const ts = parseTimestampMs(p.time_created);
      if (ts > 0 && (!createdAt || ts < createdAt)) createdAt = ts;
      if (p.type === "tool" && p.tool_name) {
        addSkillFromTool(agentSkills, p.tool_name, p.tool_input);
        continue;
      }
      if (p.type === "text" && typeof p.txt === "string" && p.txt.trim()) {
        const msgId = p.message_id || String(messages.length);
        const role = p.msg_role === "user" || p.msg_role === "assistant"
          ? p.msg_role
          : (messages.length === 0 && !curBuf.length ? "user" : "assistant");
        if (curMsgId !== null && msgId !== curMsgId) flush();
        curMsgId = msgId;
        curRole = role;
        curTs = ts || curTs;
        curBuf.push(p.txt);
      }
    }
    flush();
  }

  const normCwd = normalizeCwd(r.directory || "");
  const project = deriveProject(normCwd);
  return {
    key: cand.key,
    agent: "opencode",
    id: cand.id,
    path: "",
    cwd: normCwd,
    project,
    branch: "",
    model: r.model || "",
    title: cleanLine(r.title) || r.slug || cand.id.slice(0, 8),
    preview: cleanLine(firstText || r.title, 260),
    meta: r.model || "",
    parentKey: "",
    isSubagent: 0,
    messageCount: messages.length,
    userMessageCount: userCount,
    assistantMessageCount: assistantCount,
    createdAt: createdAt || cand.updatedAt,
    updatedAt: cand.updatedAt,
    mtime: cand.mtime,
    size: cand.size,
    messages,
    skills: mergeSkillUses(userSkills, agentSkills),
  };
}

// ---- Candidate discovery & upsert helpers ----

export function discoverCandidates({ agent = "all", home = homedir(), recentOnly = false } = {}) {
  const want = (id) => agent === "all" || agent === "shell" || agent === id;
  const candidates = [];
  if (want("agy")) candidates.push(...discoverAgy(home));
  if (want("claude")) candidates.push(...discoverClaude(home));
  if (want("codex")) candidates.push(...discoverCodex(home));
  if (want("opencode")) candidates.push(...discoverOpencode(home));
  if (want("cursor")) candidates.push(...discoverCursor(home));
  if (want("pi")) candidates.push(...discoverPi(home, recentOnly ? 16 : Infinity));
  candidates.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return candidates;
}

export function findDirtyCandidates(db, candidates, { agent = "all" } = {}) {
  const wantAll = agent === "all" || agent === "shell";
  const existing = new Map();
  const rows = wantAll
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
  return { dirty, skipped };
}

function parseCandidate(c, ocDb) {
  if (c.agent === "pi") return parsePiCandidate(c);
  if (c.agent === "claude") return parseClaudeCandidate(c);
  if (c.agent === "cursor") return parseCursorCandidate(c);
  if (c.agent === "agy") return parseAgyCandidate(c);
  if (c.agent === "codex") return parseCodexCandidate(c);
  if (c.agent === "opencode") return parseOpencodeCandidate(c, ocDb);
  return null;
}

function makeUpsertStatements(db) {
  return {
    delMessages: db.prepare("DELETE FROM messages WHERE session_key = ?"),
    upsertSession: db.prepare(`
      INSERT INTO sessions (
        key, agent, id, path, cwd, project, branch, model, title, preview, meta,
        parent_key, is_subagent, message_count, user_message_count, assistant_message_count,
        created_at, updated_at, file_mtime, file_size
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        path = excluded.path,
        cwd = excluded.cwd,
        project = excluded.project,
        branch = excluded.branch,
        model = excluded.model,
        title = excluded.title,
        preview = excluded.preview,
        meta = excluded.meta,
        parent_key = excluded.parent_key,
        is_subagent = excluded.is_subagent,
        message_count = excluded.message_count,
        user_message_count = excluded.user_message_count,
        assistant_message_count = excluded.assistant_message_count,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        file_mtime = excluded.file_mtime,
        file_size = excluded.file_size
    `),
    insMessage: db.prepare(`
      INSERT INTO messages (session_key, msg_idx, role, ts, text)
      VALUES (?, ?, ?, ?, ?)
    `),
    delSkills: db.prepare("DELETE FROM skill_uses WHERE session_key = ?"),
    insSkill: db.prepare(`
      INSERT OR IGNORE INTO skill_uses (session_key, agent, skill_name, user_invoked, agent_invoked, used_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
  };
}

function writeRecord(stmts, rec) {
  stmts.delMessages.run(rec.key);
  stmts.upsertSession.run(
    rec.key, rec.agent, rec.id, rec.path, rec.cwd, rec.project, rec.branch, rec.model,
    rec.title, rec.preview, rec.meta, rec.parentKey, rec.isSubagent ? 1 : 0,
    rec.messageCount, rec.userMessageCount, rec.assistantMessageCount,
    rec.createdAt, rec.updatedAt, rec.mtime, rec.size,
  );
  if (Array.isArray(rec.messages)) {
    for (let i = 0; i < rec.messages.length; i++) {
      const m = rec.messages[i];
      stmts.insMessage.run(rec.key, i, m.role, m.ts || rec.updatedAt || 0, m.text);
    }
  }
  stmts.delSkills.run(rec.key);
  if (Array.isArray(rec.skills)) {
    for (const sk of rec.skills) {
      if (!sk) continue;
      const name = typeof sk === "string" ? sk : sk.name;
      const user = typeof sk === "string" ? 0 : (sk.user ? 1 : 0);
      const ag = typeof sk === "string" ? 1 : (sk.agent ? 1 : 0);
      if (name) stmts.insSkill.run(rec.key, rec.agent, name, user, ag, rec.updatedAt || 0);
    }
  }
}

export function syncCandidatesBatch(db, batch, { home = homedir() } = {}) {
  if (!batch.length) return { indexed: 0 };
  const stmts = makeUpsertStatements(db);
  const ocDb = batch.some((c) => c.agent === "opencode")
    ? openExternalSqlite(join(home, ".local", "share", "opencode", "opencode.db"))
    : null;
  let indexed = 0;
  try {
    db.exec("BEGIN IMMEDIATE");
    for (const c of batch) {
      let rec = null;
      try { rec = parseCandidate(c, ocDb); } catch { continue; }
      if (!rec) continue;
      writeRecord(stmts, rec);
      indexed++;
    }
    db.exec("COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw err;
  } finally {
    ocDb?.close();
  }
  return { indexed };
}

function candidateFromPath(filePath, home = homedir()) {
  if (!filePath || !existsSync(filePath)) return null;
  let st;
  try { st = statSync(filePath); } catch { return null; }
  if (!st.isFile()) return null;
  const mtime = Math.floor(st.mtimeMs);
  const size = st.size;
  const norm = filePath.replace(/\\/g, "/");

  if (norm.includes("/.claude/projects/")) {
    const id = basename(filePath).replace(/\.jsonl$/, "");
    return { key: `claude:${id}`, agent: "claude", id, file: filePath, mtime, size, updatedAt: mtime };
  }
  if (norm.includes("/.cursor/projects/")) {
    const m = /\/\.cursor\/projects\/([^/]+)\//.exec(norm);
    const id = basename(filePath).replace(/\.jsonl$/, "").replace(/^agent-/, "");
    return { key: `cursor:${id}`, agent: "cursor", id, file: filePath, projectSlug: m ? m[1] : "", mtime, size, updatedAt: mtime };
  }
  if (norm.includes("/.gemini/antigravity-cli/brain/")) {
    const m = /\/\.gemini\/antigravity-cli\/brain\/([^/]+)\//.exec(norm);
    const id = m ? m[1] : basename(dirname(filePath));
    return { key: `agy:${id}`, agent: "agy", id, file: filePath, row: { title: "", preview: "" }, mtime, size, updatedAt: mtime };
  }
  if (norm.includes("/.codex/")) {
    const id = basename(filePath).replace(/\.jsonl$/, "");
    return { key: `codex:${id}`, agent: "codex", id, file: filePath, row: { title: "", first_user_message: "", preview: "" }, mtime, size, updatedAt: mtime };
  }

  // Default to Pi (supports both top-level and nested run-*/session.jsonl)
  let parentKey = "";
  let isSubagent = 0;
  const piBase = join(home, ".pi", "agent", "sessions").replace(/\\/g, "/");
  if (norm.startsWith(piBase + "/")) {
    const rel = norm.slice(piBase.length + 1).split("/");
    if (rel.length >= 3) {
      isSubagent = 1;
      parentKey = `pi:${join(home, ".pi", "agent", "sessions", rel[0], `${rel[1]}.jsonl`)}`;
    }
  }
  return {
    key: `pi:${filePath}`,
    agent: "pi",
    file: filePath,
    parentKey,
    isSubagent,
    mtime,
    size,
    updatedAt: mtime,
  };
}

export function indexSinglePath(db, filePath, { home = homedir() } = {}) {
  const t0 = performance.now();
  const cand = candidateFromPath(filePath, home);
  if (!cand) return { indexed: 0, remaining: 0, ms: Number((performance.now() - t0).toFixed(2)) };
  const { indexed } = syncCandidatesBatch(db, [cand], { home });
  return { indexed, key: cand.key, remaining: 0, ms: Number((performance.now() - t0).toFixed(2)) };
}

export function syncIndex(db, {
  agent = "all",
  home = homedir(),
  budgetMs = Infinity,
  maxToIndex = Infinity,
  recentOnly = false,
  path: singlePath = "",
} = {}) {
  if (singlePath) return indexSinglePath(db, singlePath, { home });

  const t0 = Date.now();
  const candidates = discoverCandidates({ agent, home, recentOnly });
  const { dirty, skipped } = findDirtyCandidates(db, candidates, { agent });
  if (dirty.length === 0) {
    if (agent === "all" && !recentOnly && isRebuilding(db)) {
      setMetaValue(db, "rebuilding", "0");
      setMetaValue(db, "last_full_sync_at", String(Date.now()));
      try { db.exec("PRAGMA optimize;"); } catch { /* ignore */ }
    }
    return { indexed: 0, skipped, remaining: 0, ms: Date.now() - t0 };
  }

  const stmts = makeUpsertStatements(db);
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
      try { rec = parseCandidate(c, ocDb); } catch { continue; }
      if (!rec) continue;
      writeRecord(stmts, rec);
      indexed++;
    }
    db.exec("COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw err;
  } finally {
    ocDb?.close();
  }

  const remaining = Math.max(0, dirty.length - indexed);
  if (agent === "all" && !recentOnly) {
    setMetaValue(db, "rebuild_done", String(skipped + indexed));
    setMetaValue(db, "rebuild_total", String(candidates.length));
    if (remaining === 0) {
      setMetaValue(db, "rebuilding", "0");
      setMetaValue(db, "last_full_sync_at", String(Date.now()));
      try { db.exec("PRAGMA optimize;"); } catch { /* ignore */ }
    }
  }

  return { indexed, skipped, remaining, ms: Date.now() - t0 };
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

// ---- Query builders & DTO formatters ----

function normalizeExcludeSet(excludeSession) {
  const set = new Set();
  if (!excludeSession) return set;
  const list = Array.isArray(excludeSession) ? excludeSession : [excludeSession];
  for (const raw of list) {
    const s = String(raw || "").trim();
    if (!s) continue;
    set.add(s);
    if (s.startsWith("pi:")) set.add(s.slice(3));
  }
  return set;
}

function isExcludedSession(row, excludeSet) {
  if (!excludeSet.size) return false;
  if (excludeSet.has(row.key) || excludeSet.has(row.id)) return true;
  if (row.path && excludeSet.has(row.path)) return true;
  return false;
}

function buildSessionWhere({
  agent = "all",
  project = "",
  cwd = "",
  days = null,
  after = null,
  before = null,
  branch = "",
  subagents = "demote",
  alias = "s",
  now = Date.now(),
} = {}) {
  const pfx = alias ? `${alias}.` : "";
  const conds = [];
  const params = [];
  if (agent && agent !== "all" && agent !== "shell") {
    conds.push(`${pfx}agent = ?`);
    params.push(agent);
  }
  if (project) {
    conds.push(`${pfx}project = ? COLLATE NOCASE`);
    params.push(project);
  }
  if (cwd) {
    conds.push(`${pfx}cwd = ?`);
    params.push(normalizeCwd(cwd));
  }
  if (days != null && Number(days) > 0) {
    conds.push(`${pfx}updated_at >= ?`);
    params.push(Math.floor(now - Number(days) * DAY_MS));
  }
  const afterMs = parseRelativeOrIsoMs(after);
  if (afterMs > 0) {
    conds.push(`${pfx}updated_at >= ?`);
    params.push(Math.floor(afterMs));
  }
  const beforeMs = parseRelativeOrIsoMs(before);
  if (beforeMs > 0) {
    conds.push(`${pfx}updated_at <= ?`);
    params.push(Math.floor(beforeMs));
  }
  if (branch) {
    conds.push(`${pfx}branch = ? COLLATE NOCASE`);
    params.push(branch);
  }
  if (subagents === "exclude") {
    conds.push(`${pfx}is_subagent = 0`);
  }
  return { conds, params };
}

function rowToSessionSummary(r, extras = {}) {
  return {
    key: r.key,
    id: r.id,
    agent: r.agent,
    title: r.title || r.id.slice(0, 8),
    ...(extras.titleSnippet ? { titleSnippet: extras.titleSnippet, titleHighlights: extras.titleHighlights || [] } : {}),
    preview: r.preview || "",
    ...(extras.snippet ? { snippet: extras.snippet, snippetHighlights: extras.snippetHighlights || [] } : {}),
    matchedMsgIdx: extras.matchedMsgIdx ?? null,
    matchedRole: extras.matchedRole ?? null,
    cwd: r.cwd || "",
    project: r.project || "",
    branch: r.branch || "",
    model: r.model || "",
    meta: r.meta || "",
    ...(r.path ? { file: r.path } : {}),
    updatedAt: Number(r.updated_at) || 0,
    createdAt: Number(r.created_at) || 0,
    messageCount: Number(r.message_count) || 0,
    isSubagent: Boolean(r.is_subagent),
    parentKey: r.parent_key || null,
    ...(extras.matchCount != null ? { matchCount: extras.matchCount } : {}),
    ...(extras.score != null ? { score: Number(extras.score.toFixed(4)) } : {}),
  };
}

export function queryListSessions(db, {
  agent = "all",
  project = "",
  cwd = "",
  days = null,
  after = null,
  before = null,
  branch = "",
  limit = 50,
  subagents = "exclude",
  excludeSession = [],
} = {}) {
  const { conds, params } = buildSessionWhere({ agent, project, cwd, days, after, before, branch, subagents, alias: "" });
  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const excludeSet = normalizeExcludeSet(excludeSession);
  const effLimit = Math.max(1, Math.min(200, Number(limit) || 50));
  const fetchLimit = excludeSet.size ? effLimit + excludeSet.size + 10 : effLimit;

  const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM sessions ${where}`).get(...params);
  const rows = db.prepare(`
    SELECT key, agent, id, path, cwd, project, branch, model, title, preview, meta,
           parent_key, is_subagent, message_count, created_at, updated_at
    FROM sessions
    ${where}
    ORDER BY updated_at DESC
    LIMIT ?
  `).all(...params, fetchLimit);

  let hiddenExcluded = 0;
  const sessions = [];
  for (const r of rows) {
    if (isExcludedSession(r, excludeSet)) {
      hiddenExcluded++;
      continue;
    }
    sessions.push(rowToSessionSummary(r));
    if (sessions.length >= effLimit) break;
  }

  return {
    sessions,
    total: Math.max(0, (Number(totalRow?.cnt) || 0) - hiddenExcluded),
    hiddenExcluded,
    indexing: isRebuilding(db),
    remaining: Math.max(0, Number(getMetaValue(db, "rebuild_total", "0")) - Number(getMetaValue(db, "rebuild_done", "0"))),
  };
}

// Backward-compatible helper returning SessionSummary[] directly.
export function queryRecentSessions(db, opts = {}) {
  return queryListSessions(db, opts).sessions;
}

function makeSnippet(text, terms, ftsSnippet = "", substring = false) {
  const hl = highlightTerms(text, terms, { max: 240, substring });
  if (hl.hit) return { snippet: hl.snippet, highlights: hl.highlights };
  if (ftsSnippet && ftsSnippet.includes("«")) {
    const clamped = clampMarkedSnippet(ftsSnippet, 240);
    return { snippet: clamped.snippet, highlights: clamped.highlights };
  }
  return { snippet: hl.snippet, highlights: hl.highlights };
}

function estimateHitChars(hit) {
  return (hit.title?.length || hit.sessionTitle?.length || 0) + (hit.snippet?.length || hit.preview?.length || 0) + 120;
}

function applyMaxCharsBudget(sessions, messages, maxChars) {
  if (!maxChars || maxChars <= 0) return { sessions, messages, truncated: false };
  let used = 0;
  let truncated = false;
  const keptSessions = [];
  for (const s of sessions) {
    const cost = estimateHitChars(s);
    if (keptSessions.length > 0 && used + cost > maxChars) {
      truncated = true;
      break;
    }
    keptSessions.push(s);
    used += cost;
  }
  const keptMessages = [];
  for (const m of messages) {
    const cost = estimateHitChars(m);
    if (keptMessages.length > 0 && used + cost > maxChars) {
      truncated = true;
      break;
    }
    keptMessages.push(m);
    used += cost;
  }
  return { sessions: keptSessions, messages: keptMessages, truncated };
}

export function querySearchSessions(db, rawQuery = "", opts = {}) {
  const t0 = performance.now();
  const query = typeof rawQuery === "string" ? rawQuery : String(opts.query ?? "");
  const parsed = parseSearchQuery(query);
  const sort = opts.sort === "newest" ? "newest" : "best";
  const group = Boolean(opts.group);
  const subagents = opts.subagents === "include" || opts.subagents === "exclude" ? opts.subagents : "demote";
  const limit = Math.max(1, Math.min(100, Number(opts.limit) || 20));
  const messageLimit = Math.max(1, Math.min(100, Number(opts.messageLimit) || 20));
  const maxChars = opts.maxChars ? Number(opts.maxChars) : 0;
  const excludeSet = normalizeExcludeSet(opts.excludeSession);

  // Explicit flags override inline operators of the same kind.
  const effAgent = opts.agent && opts.agent !== "all" && opts.agent !== "shell"
    ? opts.agent
    : (parsed.filters.agent || "all");
  const effProject = opts.project || parsed.filters.project || "";
  const effCwd = opts.cwd ? normalizeCwd(opts.cwd) : "";
  const effDays = opts.days != null && Number(opts.days) > 0 ? Number(opts.days) : parsed.filters.days;
  const effBranch = opts.branch || parsed.filters.branch || "";
  const effRole = opts.role && opts.role !== "all" ? opts.role : (parsed.filters.role || "all");
  const now = Date.now();

  const indexing = isRebuilding(db);
  const remaining = indexing
    ? Math.max(0, Number(getMetaValue(db, "rebuild_total", "0")) - Number(getMetaValue(db, "rebuild_done", "0")))
    : 0;

  if (!parsed.terms.length) {
    const listRes = queryListSessions(db, {
      agent: effAgent,
      project: effProject,
      cwd: effCwd,
      days: effDays,
      after: opts.after,
      before: opts.before,
      branch: effBranch,
      limit,
      subagents,
      excludeSession: opts.excludeSession,
    });
    const budgeted = applyMaxCharsBudget(listRes.sessions, [], maxChars);
    return {
      ms: Number((performance.now() - t0).toFixed(2)),
      query,
      parsedQuery: { text: parsed.text, filters: parsed.filters },
      sort,
      matchMode: "recent",
      relaxedFrom: null,
      indexing,
      remaining,
      truncated: budgeted.truncated,
      hiddenExcluded: listRes.hiddenExcluded,
      totalSessionsMatched: listRes.total,
      sessions: budgeted.sessions,
      ...(group ? { messages: [] } : {}),
    };
  }

  const baseWhere = buildSessionWhere({
    agent: effAgent,
    project: effProject,
    cwd: effCwd,
    days: effDays,
    after: opts.after,
    before: opts.before,
    branch: effBranch,
    subagents,
    alias: "s",
    now,
  });

  const runFtsPass = (ftsExpr, withText = false) => {
    if (!ftsExpr) return { msgRows: [], sessRows: [] };
    const msgConds = ["messages_fts MATCH ?", ...baseWhere.conds];
    const msgParams = [ftsExpr, ...baseWhere.params];
    if (effRole === "user" || effRole === "assistant") {
      msgConds.push("m.role = ?");
      msgParams.push(effRole);
    }
    const orderSql = sort === "newest" ? "m.ts DESC, s.updated_at DESC" : "rank ASC, m.ts DESC";
    let msgRows = [];
    try {
      // Fetch lightweight columns only; hydrate full text + highlights only for top winning rows.
      const sessCols = `s.key, s.agent, s.id, s.path, s.cwd, s.project, s.branch, s.model,
               s.title, s.preview, s.meta, s.parent_key, s.is_subagent,
               s.message_count, s.created_at, s.updated_at,
               m.rowid AS msg_rowid, m.msg_idx, m.role, m.ts${withText ? ", m.text" : ""}`;
      if (withText && msgConds.length === 1 && sort !== "newest") {
        // Unfiltered relaxed pass: FTS5 picks the top rows by rank before the
        // joins (sorting every OR match after the join costs 10x more).
        msgRows = db.prepare(`
          SELECT ${sessCols}, f.rank AS rank
          FROM (SELECT rowid, rank FROM messages_fts WHERE messages_fts MATCH ? ORDER BY rank LIMIT 250) f
          JOIN messages m ON m.rowid = f.rowid
          JOIN sessions s ON s.key = m.session_key
          ORDER BY f.rank ASC, m.ts DESC
        `).all(...msgParams);
      } else {
        msgRows = db.prepare(`
          SELECT ${sessCols},
                 bm25(messages_fts) AS rank
          FROM messages_fts f
          JOIN messages m ON m.rowid = f.rowid
          JOIN sessions s ON s.key = m.session_key
          WHERE ${msgConds.join(" AND ")}
          ORDER BY ${orderSql}
          LIMIT 250
        `).all(...msgParams);
      }
    } catch {
      msgRows = [];
    }

    let sessRows = [];
    if (effRole === "all") {
      const sessConds = ["sessions_fts MATCH ?", ...baseWhere.conds];
      const sessParams = [ftsExpr, ...baseWhere.params];
      const sessOrder = sort === "newest" ? "s.updated_at DESC" : "rank ASC, s.updated_at DESC";
      try {
        sessRows = db.prepare(`
          SELECT s.key, s.agent, s.id, s.path, s.cwd, s.project, s.branch, s.model,
                 s.title, s.preview, s.meta, s.parent_key, s.is_subagent,
                 s.message_count, s.created_at, s.updated_at,
                 bm25(sessions_fts, 4.0, 2.0, 0.5, 1.5, 1.0) AS rank
          FROM sessions_fts f
          JOIN sessions s ON s.rowid = f.rowid
          WHERE ${sessConds.join(" AND ")}
          ORDER BY ${sessOrder}
          LIMIT 120
        `).all(...sessParams);
      } catch {
        sessRows = [];
      }
    }
    return { msgRows, sessRows };
  };

  let matchMode = "fts_and";
  let relaxedFrom = null;
  let substringMode = false;
  // Stopwords never reach FTS, title boosts or highlights.
  const content = contentTerms(parsed.terms);
  let hlTerms = content;
  let quorum = null;
  const nonExactCount = content.filter((t) => !t.exact).length;
  // Natural-language queries (>= 3 content terms) rarely have every word in
  // one message: merge strict AND hits with a relaxed OR pass, ranked by
  // distinct-term coverage. Otherwise OR is only the 0-hit fallback.
  const nl = nonExactCount >= 3 && sort !== "newest";
  let { msgRows, sessRows } = runFtsPass(buildFtsMatch(content, "and"));
  let orRes = { msgRows: [], sessRows: [] };
  if (nl || (msgRows.length === 0 && sessRows.length === 0 && nonExactCount >= 2)) {
    orRes = runFtsPass(buildFtsMatch(relaxedTerms(content), "or"), true);
  }
  if (orRes.msgRows.length > 0 || orRes.sessRows.length > 0) {
    if (msgRows.length === 0 && sessRows.length === 0) {
      msgRows = orRes.msgRows;
      sessRows = orRes.sessRows;
      matchMode = "fts_or";
      relaxedFrom = "and";
    } else {
      for (const r of msgRows) r.allTerms = true;
      for (const r of sessRows) r.allTerms = true;
      const seenMsg = new Set(msgRows.map((r) => r.msg_rowid));
      const seenSess = new Set(sessRows.map((r) => r.key));
      msgRows = [...msgRows, ...orRes.msgRows.filter((r) => !seenMsg.has(r.msg_rowid))];
      sessRows = [...sessRows, ...orRes.sessRows.filter((r) => !seenSess.has(r.key))];
      matchMode = "fts_quorum";
    }
    quorum = buildQuorum(content);
    hlTerms = content.map(stemTerm);
  }

  // Trigram fallback on sessions_trigram for substrings >= 3 chars.
  const longTerms = content.filter((t) => t.text.length >= 3);
  if (msgRows.length === 0 && sessRows.length === 0 && longTerms.length > 0) {
    substringMode = true;
    const triQueries = [
      longTerms.map((t) => `"${t.text.replace(/"/g, " ")}"`).join(" AND "),
      ...(longTerms.length > 1 ? [longTerms.map((t) => `"${t.text.replace(/"/g, " ")}"`).join(" OR ")] : []),
    ];
    for (const tri of triQueries) {
      const triConds = ["sessions_trigram MATCH ?", ...baseWhere.conds];
      const triParams = [tri, ...baseWhere.params];
      try {
        const triRows = db.prepare(`
          SELECT s.key, s.agent, s.id, s.path, s.cwd, s.project, s.branch, s.model,
                 s.title, s.preview, s.meta, s.parent_key, s.is_subagent,
                 s.message_count, s.created_at, s.updated_at,
                 bm25(sessions_trigram) AS rank
          FROM sessions_trigram f
          JOIN sessions s ON s.rowid = f.rowid
          WHERE ${triConds.join(" AND ")}
          ORDER BY ${sort === "newest" ? "s.updated_at DESC" : "rank ASC, s.updated_at DESC"}
          LIMIT 100
        `).all(...triParams);
        if (triRows.length > 0) {
          sessRows = triRows;
          matchMode = "trigram";
          break;
        }
      } catch { /* ignore */ }
    }
  }

  // Bounded recent LIKE fallback (most recent 2,000 messages).
  if (msgRows.length === 0 && sessRows.length === 0 && longTerms.length > 0) {
    substringMode = true;
    const longest = [...longTerms].sort((a, b) => b.text.length - a.text.length)[0].text.toLowerCase();
    const needles = longTerms.map((t) => t.text.toLowerCase());
    const likeConds = [...baseWhere.conds];
    const likeParams = [...baseWhere.params];
    if (effRole === "user" || effRole === "assistant") {
      likeConds.push("m.role = ?");
      likeParams.push(effRole);
    }
    const whereSql = likeConds.length ? `WHERE ${likeConds.join(" AND ")}` : "";
    const recentMsgs = db.prepare(`
      SELECT s.key, s.agent, s.id, s.path, s.cwd, s.project, s.branch, s.model,
             s.title, s.preview, s.meta, s.parent_key, s.is_subagent,
             s.message_count, s.created_at, s.updated_at,
             m.rowid AS msg_rowid, m.msg_idx, m.role, m.ts, m.text
      FROM (
        SELECT rowid, session_key, msg_idx, role, ts, text
        FROM messages
        ORDER BY ts DESC
        LIMIT 2000
      ) m
      JOIN sessions s ON s.key = m.session_key
      ${whereSql}
    `).all(...likeParams);

    const matched = [];
    for (const r of recentMsgs) {
      const low = r.text.toLowerCase();
      if (!low.includes(longest)) continue;
      if (needles.every((n) => low.includes(n))) {
        matched.push({ ...r, rank: -1.0 });
      }
    }
    if (matched.length > 0) {
      msgRows = matched;
      matchMode = "substring";
    }
  }

  const scoreItem = (negBm25, updatedAt, titleMatched, isSubagent) => {
    const ageDays = Math.max(0, (now - (Number(updatedAt) || 0)) / DAY_MS);
    const recencyBoost = 1 + 0.25 * Math.exp(-ageDays / 30);
    return Math.max(0.1, negBm25) * recencyBoost
      + (titleMatched ? 2.0 : 0)
      - (isSubagent && subagents === "demote" ? 0.5 : 0);
  };

  // Fast title-match check per session key (memoized).
  const titleMatchCache = new Map();
  const hasTitleHit = (key, title) => {
    if (titleMatchCache.has(key)) return titleMatchCache.get(key);
    const low = String(title || "").toLowerCase();
    const hit = hlTerms.some((t) => low.includes(t.text.toLowerCase()));
    titleMatchCache.set(key, hit);
    return hit;
  };

  // Aggregate by session + collect lightweight message hit candidates.
  const sessionMap = new Map();
  const excludedKeys = new Set();
  const rawMessageHits = [];

  for (const r of sessRows) {
    if (isExcludedSession(r, excludeSet)) {
      excludedKeys.add(r.key);
      continue;
    }
    const titleMatched = hasTitleHit(r.key, r.title);
    let sc = scoreItem(-Number(r.rank || -1), r.updated_at, titleMatched, Boolean(r.is_subagent));
    const base = sc;
    let mask = 0;
    if (quorum) {
      mask = r.allTerms ? quorum.full : quorum.mask(`${r.title} ${r.project} ${r.cwd} ${r.branch} ${r.preview}`);
      sc *= quorum.mul(mask);
    }
    sessionMap.set(r.key, {
      base,
      mask,
      row: r,
      titleMatched,
      bestMsgRowid: null,
      bestMsgText: null,
      matchedMsgIdx: null,
      matchedRole: null,
      bestMsgTs: 0,
      matchCount: 1,
      score: sc,
    });
  }

  for (const r of msgRows) {
    if (isExcludedSession(r, excludeSet)) {
      excludedKeys.add(r.key);
      continue;
    }
    const titleMatched = hasTitleHit(r.key, r.title);
    let msgScore = scoreItem(-Number(r.rank || -1), r.ts || r.updated_at, titleMatched, Boolean(r.is_subagent));
    const base = msgScore;
    let mask = 0;
    if (quorum) {
      mask = r.allTerms ? quorum.full : quorum.mask(r.text);
      msgScore *= quorum.mul(mask);
    }

    if (group) {
      rawMessageHits.push({
        row: r,
        msgRowid: r.msg_rowid,
        text: r.text ?? null,
        ts: Number(r.ts) || Number(r.updated_at) || 0,
        score: msgScore,
      });
    }

    const cur = sessionMap.get(r.key);
    if (!cur) {
      sessionMap.set(r.key, {
        row: r,
        titleMatched,
        bestMsgRowid: r.msg_rowid,
        bestMsgText: r.text ?? null,
        matchedMsgIdx: Number(r.msg_idx),
        matchedRole: r.role,
        bestMsgTs: Number(r.ts) || 0,
        matchCount: 1,
        score: msgScore,
        base,
        mask,
      });
    } else {
      cur.matchCount++;
      cur.mask |= mask;
      if (base > cur.base) cur.base = base;
      const better = sort === "newest"
        ? (Number(r.ts) || 0) > (cur.bestMsgTs || 0)
        : (cur.matchedMsgIdx === null || msgScore > cur.score);
      if (better) {
        cur.bestMsgRowid = r.msg_rowid;
        cur.bestMsgText = r.text ?? null;
        cur.matchedMsgIdx = Number(r.msg_idx);
        cur.matchedRole = r.role;
        cur.bestMsgTs = Number(r.ts) || 0;
        if (msgScore > cur.score) cur.score = msgScore;
      }
    }
  }

  const allSessions = [...sessionMap.values()];
  // Relaxed mode: a session's coverage is the union of its hits, so terms
  // spread across messages still count toward the quorum.
  if (quorum) {
    for (const e of allSessions) {
      const sc = e.base * quorum.mul(e.mask);
      if (sc > e.score) e.score = sc;
    }
  }
  if (sort === "newest") {
    allSessions.sort((a, b) => (Number(b.row.updated_at) || 0) - (Number(a.row.updated_at) || 0));
  } else {
    allSessions.sort((a, b) => (b.score - a.score) || ((Number(b.row.updated_at) || 0) - (Number(a.row.updated_at) || 0)));
  }

  const totalSessionsMatched = allSessions.length;
  const winningSessions = allSessions.slice(0, limit);

  let winningMessages = [];
  if (group) {
    if (sort === "newest") {
      rawMessageHits.sort((a, b) => b.ts - a.ts);
    } else {
      rawMessageHits.sort((a, b) => (b.score - a.score) || (b.ts - a.ts));
    }
    const perSess = new Map();
    for (const h of rawMessageHits) {
      const c = perSess.get(h.row.key) || 0;
      if (c >= 3) continue;
      perSess.set(h.row.key, c + 1);
      winningMessages.push(h);
      if (winningMessages.length >= messageLimit) break;
    }
  }

  // Hydrate message body text ONLY for the winning session & message rowids (~5-25 rows).
  const needRowids = new Set();
  for (const e of winningSessions) {
    if (e.bestMsgRowid != null && e.bestMsgText == null) needRowids.add(e.bestMsgRowid);
  }
  for (const h of winningMessages) {
    if (h.msgRowid != null && h.text == null) needRowids.add(h.msgRowid);
  }
  const textByRowid = new Map();
  if (needRowids.size > 0) {
    const ids = [...needRowids];
    const rows = db.prepare(`SELECT rowid, text FROM messages WHERE rowid IN (${ids.map(() => "?").join(",")})`).all(...ids);
    for (const r of rows) textByRowid.set(r.rowid, r.text);
  }

  const topSessions = winningSessions.map((e) => {
    const titleHl = highlightTerms(e.row.title || "", hlTerms, { max: 180, substring: substringMode });
    const bodyText = e.bestMsgText ?? (e.bestMsgRowid != null ? textByRowid.get(e.bestMsgRowid) : null) ?? e.row.preview ?? e.row.title ?? "";
    const snip = makeSnippet(bodyText, hlTerms, "", substringMode);
    return rowToSessionSummary(e.row, {
      titleSnippet: titleHl.hit ? titleHl.snippet : "",
      titleHighlights: titleHl.hit ? titleHl.highlights : [],
      snippet: snip.snippet,
      snippetHighlights: snip.highlights,
      matchedMsgIdx: e.matchedMsgIdx,
      matchedRole: e.matchedRole,
      matchCount: e.matchCount,
      score: e.score,
    });
  });

  const topMessages = winningMessages.map((h) => {
    const r = h.row;
    const bodyText = h.text ?? textByRowid.get(h.msgRowid) ?? "";
    const snip = makeSnippet(bodyText, hlTerms, "", substringMode);
    return {
      sessionKey: r.key,
      sessionId: r.id,
      agent: r.agent,
      sessionTitle: r.title || r.id.slice(0, 8),
      cwd: r.cwd || "",
      project: r.project || "",
      branch: r.branch || "",
      ...(r.path ? { file: r.path } : {}),
      msgIdx: Number(r.msg_idx),
      role: r.role,
      ts: h.ts,
      snippet: snip.snippet,
      highlights: snip.highlights,
      isSubagent: Boolean(r.is_subagent),
      parentKey: r.parent_key || null,
      score: Number(h.score.toFixed(4)),
    };
  });

  const budgeted = applyMaxCharsBudget(topSessions, topMessages, maxChars);

  return {
    ms: Number((performance.now() - t0).toFixed(2)),
    query,
    parsedQuery: { text: parsed.text, filters: parsed.filters },
    sort,
    matchMode,
    relaxedFrom,
    indexing,
    remaining,
    truncated: budgeted.truncated,
    hiddenExcluded: excludedKeys.size,
    totalSessionsMatched,
    sessions: budgeted.sessions,
    ...(group ? { messages: budgeted.messages } : {}),
  };
}

// ---- Progressive-disclosure `read` (zero JSONL disk reads) ----

export function queryReadSession(db, opts = {}) {
  const t0 = performance.now();
  const ref = String(opts.session ?? opts.sessionId ?? "").trim();
  if (!ref) return { ok: false, code: "INVALID_REQUEST", error: "Missing --session parameter" };

  const sessionRow = db.prepare(`
    SELECT key, agent, id, path, cwd, project, branch, model, title, preview, meta,
           parent_key, is_subagent, message_count, created_at, updated_at
    FROM sessions
    WHERE key = ? OR id = ? OR path = ?
    ORDER BY updated_at DESC
    LIMIT 1
  `).get(ref, ref, ref);

  if (!sessionRow) {
    return { ok: false, code: "NOT_FOUND", error: `Session not found: ${ref}` };
  }

  const role = opts.role === "user" || opts.role === "assistant" ? opts.role : "all";
  const roleCond = role === "all" ? "" : " AND role = ?";
  const roleParams = role === "all" ? [] : [role];

  const countRow = db.prepare(`SELECT COUNT(*) AS cnt, MIN(msg_idx) AS min_idx, MAX(msg_idx) AS max_idx FROM messages WHERE session_key = ?${roleCond}`).get(sessionRow.key, ...roleParams);
  const totalMessages = Number(countRow?.cnt) || 0;
  const maxAvailableIdx = countRow?.max_idx ?? -1;
  const minAvailableIdx = countRow?.min_idx ?? 0;

  const hasAround = opts.around !== undefined && opts.around !== null && opts.around !== "";
  const hasTail = opts.tail !== undefined && opts.tail !== null && opts.tail !== "";
  const hasHead = opts.head !== undefined && opts.head !== null && opts.head !== "";
  const hasFrom = opts.from !== undefined && opts.from !== null && opts.from !== "";

  const win = Math.max(0, Math.min(20, opts.window != null ? Math.floor(Number(opts.window)) : 3));
  const limit = Math.max(1, Math.min(40, opts.limit != null ? Math.floor(Number(opts.limit)) : 12));
  const maxTurnChars = Math.max(100, Number(opts.maxTurnChars) || 2000);
  const anchorTurnCap = Math.max(4000, maxTurnChars);
  const maxChars = Math.max(200, Number(opts.maxChars) || 12000);
  const anchorIdx = hasAround ? Math.floor(Number(opts.around)) : null;

  let rawRows = [];
  if (hasAround) {
    const lo = Math.max(0, anchorIdx - win);
    const hi = anchorIdx + win;
    rawRows = db.prepare(`
      SELECT msg_idx, role, ts, text
      FROM messages
      WHERE session_key = ? AND msg_idx BETWEEN ? AND ?${roleCond}
      ORDER BY msg_idx ASC
    `).all(sessionRow.key, lo, hi, ...roleParams);
  } else if (hasTail) {
    const n = Math.max(1, Math.min(40, Math.floor(Number(opts.tail))));
    rawRows = db.prepare(`
      SELECT msg_idx, role, ts, text
      FROM messages
      WHERE session_key = ?${roleCond}
      ORDER BY msg_idx DESC
      LIMIT ?
    `).all(sessionRow.key, ...roleParams, n).reverse();
  } else if (hasHead) {
    const n = Math.max(1, Math.min(40, Math.floor(Number(opts.head))));
    rawRows = db.prepare(`
      SELECT msg_idx, role, ts, text
      FROM messages
      WHERE session_key = ?${roleCond}
      ORDER BY msg_idx ASC
      LIMIT ?
    `).all(sessionRow.key, ...roleParams, n);
  } else {
    const fromIdx = hasFrom ? Math.max(0, Math.floor(Number(opts.from))) : 0;
    rawRows = db.prepare(`
      SELECT msg_idx, role, ts, text
      FROM messages
      WHERE session_key = ? AND msg_idx >= ?${roleCond}
      ORDER BY msg_idx ASC
      LIMIT ?
    `).all(sessionRow.key, fromIdx, ...roleParams, limit);
  }

  // Format each turn with per-turn cap.
  const formatted = rawRows.map((r) => {
    const isAnchor = anchorIdx !== null && Number(r.msg_idx) === anchorIdx;
    const cap = isAnchor ? anchorTurnCap : maxTurnChars;
    const rawText = String(r.text || "");
    const turnTrunc = rawText.length > cap;
    const text = turnTrunc ? rawText.slice(0, cap - 1).trimEnd() + "…" : rawText;
    return {
      msgIdx: Number(r.msg_idx),
      role: r.role,
      ts: Number(r.ts) || 0,
      text,
      truncated: turnTrunc,
      originalChars: rawText.length,
      isAnchor,
    };
  });

  // Enforce total maxChars budget (preserving anchor if present).
  let totalChars = 0;
  let truncated = false;
  let kept = [];

  if (anchorIdx !== null && formatted.some((m) => m.isAnchor)) {
    const aPos = formatted.findIndex((m) => m.isAnchor);
    const chosen = new Set([aPos]);
    totalChars = formatted[aPos].text.length;
    if (totalChars > maxChars) {
      formatted[aPos].text = formatted[aPos].text.slice(0, Math.max(40, maxChars - 1)) + "…";
      formatted[aPos].truncated = true;
      totalChars = formatted[aPos].text.length;
      truncated = true;
    }
    let left = aPos - 1;
    let right = aPos + 1;
    while (left >= 0 || right < formatted.length) {
      let progressed = false;
      if (right < formatted.length) {
        const len = formatted[right].text.length;
        if (totalChars + len <= maxChars) {
          chosen.add(right);
          totalChars += len;
          progressed = true;
        } else {
          truncated = true;
        }
        right++;
      }
      if (left >= 0) {
        const len = formatted[left].text.length;
        if (totalChars + len <= maxChars) {
          chosen.add(left);
          totalChars += len;
          progressed = true;
        } else {
          truncated = true;
        }
        left--;
      }
      if (!progressed && truncated) break;
    }
    kept = formatted.filter((_, idx) => chosen.has(idx));
  } else {
    for (const m of formatted) {
      if (kept.length > 0 && totalChars + m.text.length > maxChars) {
        truncated = true;
        break;
      }
      if (kept.length === 0 && m.text.length > maxChars) {
        m.text = m.text.slice(0, Math.max(40, maxChars - 1)) + "…";
        m.truncated = true;
        truncated = true;
      }
      kept.push(m);
      totalChars += m.text.length;
    }
  }

  const startIdx = kept.length ? kept[0].msgIdx : 0;
  const endIdx = kept.length ? kept[kept.length - 1].msgIdx : -1;
  const hasBefore = kept.length > 0 && startIdx > minAvailableIdx;
  const hasAfter = kept.length > 0 && endIdx < maxAvailableIdx;
  const prevFrom = hasBefore ? Math.max(0, startIdx - limit) : 0;
  const nextFrom = hasAfter ? endIdx + 1 : endIdx + 1;

  const sessionObj = {
    key: sessionRow.key,
    id: sessionRow.id,
    agent: sessionRow.agent,
    title: sessionRow.title || sessionRow.id.slice(0, 8),
    cwd: sessionRow.cwd || "",
    project: sessionRow.project || "",
    branch: sessionRow.branch || "",
    model: sessionRow.model || "",
    ...(sessionRow.path ? { file: sessionRow.path } : {}),
    updatedAt: Number(sessionRow.updated_at) || 0,
    messageCount: Number(sessionRow.message_count) || totalMessages,
    isSubagent: Boolean(sessionRow.is_subagent),
    parentKey: sessionRow.parent_key || null,
    resumeArgv: resumeArgv({ agent: sessionRow.agent, id: sessionRow.id, file: sessionRow.path }),
  };

  return {
    ok: true,
    ms: Number((performance.now() - t0).toFixed(2)),
    session: sessionObj,
    totalMessages,
    range: { startIdx, endIdx },
    hasBefore,
    hasAfter,
    prevFrom,
    nextFrom,
    truncated,
    totalChars,
    messages: kept,
  };
}

// ---- Facets ----

export function queryFacets(db, opts = {}) {
  const t0 = performance.now();
  const query = typeof opts.query === "string" ? opts.query : "";
  const parsed = parseSearchQuery(query);
  const now = Date.now();
  const subagents = opts.subagents === "include" || opts.subagents === "exclude" ? opts.subagents : "demote";

  const effAgent = opts.agent && opts.agent !== "all" && opts.agent !== "shell"
    ? opts.agent
    : (parsed.filters.agent || "all");
  const effProject = opts.project || parsed.filters.project || "";
  const effCwd = opts.cwd ? normalizeCwd(opts.cwd) : "";
  const effDays = opts.days != null && Number(opts.days) > 0 ? Number(opts.days) : parsed.filters.days;
  const effBranch = opts.branch || parsed.filters.branch || "";

  // If a free-text query is active, narrow facets to sessions matching that query.
  let matchedKeys = null;
  if (parsed.terms.length > 0) {
    const content = contentTerms(parsed.terms);
    const ftsAnd = buildFtsMatch(content, "and");
    const keys = new Set();
    const collect = (expr) => {
      if (!expr) return;
      try {
        for (const r of db.prepare("SELECT DISTINCT m.session_key AS k FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE messages_fts MATCH ? LIMIT 2000").all(expr)) {
          keys.add(r.k);
        }
      } catch { /* ignore */ }
      try {
        for (const r of db.prepare("SELECT s.key AS k FROM sessions_fts f JOIN sessions s ON s.rowid = f.rowid WHERE sessions_fts MATCH ? LIMIT 500").all(expr)) {
          keys.add(r.k);
        }
      } catch { /* ignore */ }
    };
    collect(ftsAnd);
    const nonExact = content.filter((t) => !t.exact).length;
    if (nonExact >= 3 || (keys.size === 0 && nonExact >= 2)) {
      collect(buildFtsMatch(relaxedTerms(content), "or"));
    }
    if (keys.size === 0) {
      const longTerms = content.filter((t) => t.text.length >= 3);
      if (longTerms.length > 0) {
        const tri = longTerms.map((t) => `"${t.text.replace(/"/g, " ")}"`).join(" AND ");
        try {
          for (const r of db.prepare("SELECT s.key AS k FROM sessions_trigram f JOIN sessions s ON s.rowid = f.rowid WHERE sessions_trigram MATCH ? LIMIT 500").all(tri)) {
            keys.add(r.k);
          }
        } catch { /* ignore */ }
      }
    }
    matchedKeys = [...keys];
    if (matchedKeys.length === 0) {
      return {
        ms: Number((performance.now() - t0).toFixed(2)),
        total: 0,
        indexing: isRebuilding(db),
        windows: { today: 0, "3d": 0, "7d": 0, "30d": 0, all: 0 },
        agents: [],
        projects: [],
        branches: [],
      };
    }
  }

  const runFiltered = (override) => {
    const w = buildSessionWhere({
      agent: "agent" in override ? override.agent : effAgent,
      project: "project" in override ? override.project : effProject,
      cwd: "cwd" in override ? override.cwd : effCwd,
      days: "days" in override ? override.days : effDays,
      branch: "branch" in override ? override.branch : effBranch,
      subagents,
      alias: "",
      now,
    });
    if (matchedKeys) {
      w.conds.push(`key IN (${matchedKeys.map(() => "?").join(",")})`);
      w.params.push(...matchedKeys);
    }
    return {
      where: w.conds.length ? `WHERE ${w.conds.join(" AND ")}` : "",
      params: w.params,
    };
  };

  const allF = runFiltered({});
  const total = Number(db.prepare(`SELECT COUNT(*) AS cnt FROM sessions ${allF.where}`).get(...allF.params)?.cnt) || 0;

  // Windows (exclude `days` filter so users can switch windows while seeing accurate counts).
  const winF = runFiltered({ days: null });
  const winRow = db.prepare(`
    SELECT
      COUNT(*) AS all_cnt,
      SUM(CASE WHEN updated_at >= ? THEN 1 ELSE 0 END) AS d1,
      SUM(CASE WHEN updated_at >= ? THEN 1 ELSE 0 END) AS d3,
      SUM(CASE WHEN updated_at >= ? THEN 1 ELSE 0 END) AS d7,
      SUM(CASE WHEN updated_at >= ? THEN 1 ELSE 0 END) AS d30
    FROM sessions ${winF.where}
  `).get(now - DAY_MS, now - 3 * DAY_MS, now - 7 * DAY_MS, now - 30 * DAY_MS, ...winF.params);

  const windows = {
    today: Number(winRow?.d1) || 0,
    "3d": Number(winRow?.d3) || 0,
    "7d": Number(winRow?.d7) || 0,
    "30d": Number(winRow?.d30) || 0,
    all: Number(winRow?.all_cnt) || 0,
  };

  // Agents (exclude `agent` filter).
  const agentF = runFiltered({ agent: "all" });
  const agents = db.prepare(`
    SELECT agent AS id, COUNT(*) AS count
    FROM sessions ${agentF.where}
    GROUP BY agent
    ORDER BY count DESC
  `).all(...agentF.params).map((r) => ({ id: r.agent ?? r.id, count: Number(r.count) || 0 }));

  // Projects (exclude `project` and `cwd` filter).
  const projF = runFiltered({ project: "", cwd: "" });
  const projWhere = projF.where ? `${projF.where} AND project != ''` : "WHERE project != ''";
  const projects = db.prepare(`
    SELECT project, MAX(cwd) AS cwd, COUNT(*) AS count
    FROM sessions ${projWhere}
    GROUP BY project COLLATE NOCASE
    ORDER BY count DESC, MAX(updated_at) DESC
    LIMIT 30
  `).all(...projF.params).map((r) => ({ project: r.project, cwd: r.cwd || "", count: Number(r.count) || 0 }));

  // Branches (exclude `branch` filter).
  const brF = runFiltered({ branch: "" });
  const brWhere = brF.where ? `${brF.where} AND branch != ''` : "WHERE branch != ''";
  const branches = db.prepare(`
    SELECT branch, COUNT(*) AS count
    FROM sessions ${brWhere}
    GROUP BY branch COLLATE NOCASE
    ORDER BY count DESC
    LIMIT 20
  `).all(...brF.params).map((r) => ({ branch: r.branch, count: Number(r.count) || 0 }));

  return {
    ms: Number((performance.now() - t0).toFixed(2)),
    total,
    indexing: isRebuilding(db),
    windows,
    agents,
    projects,
    branches,
  };
}

// ---- Skill counts & stats (preserved v1 shapes + v2 stats fields) ----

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
  const msgRow = db.prepare("SELECT COUNT(*) AS cnt FROM messages").get();
  const skillRow = db.prepare("SELECT COUNT(*) AS uses, COUNT(DISTINCT skill_name) AS skills FROM skill_uses").get();
  let sizeBytes = 0;
  if (dbPath && dbPath !== ":memory:" && existsSync(dbPath)) {
    try { sizeBytes = statSync(dbPath).size; } catch { /* ignore */ }
  }
  return {
    total,
    messagesCount: Number(msgRow?.cnt) || 0,
    byAgent,
    skillUses: Number(skillRow?.uses) || 0,
    distinctSkills: Number(skillRow?.skills) || 0,
    schemaVersion: getMetaValue(db, "schema_version", INDEX_SCHEMA_VERSION),
    rebuilding: isRebuilding(db),
    sizeBytes,
    dbPath,
  };
}

// ---- Warm daemon client fast-path for CLI ----

function tryDaemonRpc(op, params, { stateDir = defaultStateDir(), dbPath = defaultDbPath(), timeoutMs = 300 } = {}) {
  return new Promise((resolve) => {
    const stateFile = join(stateDir, "daemon.json");
    const tokenFile = join(stateDir, "daemon.token");
    let st, token;
    try {
      st = JSON.parse(readFileSync(stateFile, "utf8"));
      token = readFileSync(tokenFile, "utf8").trim();
    } catch {
      resolve(null);
      return;
    }
    if (!st?.port || st.version !== DAEMON_PROTOCOL_VERSION || !token) {
      resolve(null);
      return;
    }
    if (st.dbPath && dbPath && st.dbPath !== dbPath) {
      resolve(null);
      return;
    }
    if (st.pid) {
      try { process.kill(st.pid, 0); } catch { resolve(null); return; }
    }

    const sock = net.connect(st.port, "127.0.0.1");
    let buf = "";
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    sock.on("error", () => finish(null));
    sock.on("connect", () => {
      sock.write(JSON.stringify({ id: 1, token, op, params }) + "\n");
    });
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try {
        const res = JSON.parse(buf.slice(0, nl));
        finish(res);
      } catch {
        finish(null);
      }
    });
  });
}

function kickOffWarmDaemon(stateDir, dbPath) {
  try {
    const daemonScript = join(dirname(fileURLToPath(import.meta.url)), "session-daemon.mjs");
    if (!existsSync(daemonScript)) return;
    const child = spawn(process.execPath, [daemonScript, "--detach", "--state-dir", stateDir, "--db", dbPath], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  } catch { /* best effort */ }
}

// ---- CLI ----

const REPEATABLE_FLAGS = new Set(["exclude-session"]);
const BOOLEAN_FLAGS = new Set(["group", "direct", "no-sync", "no-daemon", "rebuild", "all", "unlock", "detach", "stop", "status", "no-watch"]);

export function parseCliArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      if (BOOLEAN_FLAGS.has(k)) {
        out[k] = true;
        continue;
      }
      const next = argv[i + 1];
      const hasVal = next !== undefined && !next.startsWith("--");
      const val = hasVal ? (i++, next) : true;
      if (REPEATABLE_FLAGS.has(k)) {
        if (!Array.isArray(out[k])) out[k] = [];
        if (val !== true) out[k].push(val);
      } else {
        out[k] = val;
      }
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

async function runCliMain() {
  const rawArgv = process.argv.slice(2);
  const args = parseCliArgs(rawArgv);
  const cmd = args._[0];

  if (cmd === "serve") {
    const { runDaemonCli } = await import("./session-daemon.mjs");
    await runDaemonCli(rawArgv.slice(1));
    process.exit(0);
  }

  const stateDir = args["state-dir"] || defaultStateDir();
  const dbPath = args.db || defaultDbPath();
  const isDefaultDb = !args.db || args.db === defaultDbPath();
  const daemonEligible = ["search", "list", "read", "context", "facets", "skill-counts", "stats"].includes(cmd)
    || (cmd === "sync" && Boolean(args.path));
  const useDaemon = !args.direct && isDefaultDb && daemonEligible;

  const buildRpcParams = () => {
    if (cmd === "search") {
      return {
        query: args.query ?? args._.slice(1).join(" "),
        sort: args.sort || "best",
        agent: args.agent || "all",
        project: args.project || "",
        cwd: args.cwd || "",
        days: args.days ? Number(args.days) : null,
        after: args.after || null,
        before: args.before || null,
        branch: args.branch || "",
        role: args.role || "all",
        limit: args.limit ? Number(args.limit) : 40,
        messageLimit: args["message-limit"] ? Number(args["message-limit"]) : 20,
        group: Boolean(args.group),
        subagents: args.subagents || "demote",
        excludeSession: args["exclude-session"] || [],
        maxChars: args["max-chars"] ? Number(args["max-chars"]) : 0,
      };
    }
    if (cmd === "list") {
      return {
        agent: args.agent || "all",
        project: args.project || "",
        cwd: args.cwd || "",
        days: args.days ? Number(args.days) : null,
        after: args.after || null,
        before: args.before || null,
        branch: args.branch || "",
        limit: args.limit ? Number(args.limit) : 50,
        subagents: args.subagents || "exclude",
        excludeSession: args["exclude-session"] || [],
      };
    }
    if (cmd === "read" || cmd === "context") {
      return {
        session: args.session || args._[1] || "",
        around: args.around !== undefined ? Number(args.around) : undefined,
        window: args.window !== undefined ? Number(args.window) : undefined,
        from: args.from !== undefined ? Number(args.from) : undefined,
        limit: args.limit !== undefined ? Number(args.limit) : undefined,
        head: args.head !== undefined ? Number(args.head) : undefined,
        tail: args.tail !== undefined ? Number(args.tail) : undefined,
        role: args.role || "all",
        maxTurnChars: args["max-turn-chars"] !== undefined ? Number(args["max-turn-chars"]) : undefined,
        maxChars: args["max-chars"] !== undefined ? Number(args["max-chars"]) : undefined,
      };
    }
    if (cmd === "facets") {
      return {
        query: args.query ?? "",
        agent: args.agent || "all",
        project: args.project || "",
        cwd: args.cwd || "",
        days: args.days ? Number(args.days) : null,
        branch: args.branch || "",
        subagents: args.subagents || "demote",
      };
    }
    if (cmd === "sync") {
      return { path: args.path || "" };
    }
    return {};
  };

  if (useDaemon) {
    const op = cmd === "context" ? "read" : cmd;
    const rpc = await tryDaemonRpc(op, buildRpcParams(), { stateDir, dbPath, timeoutMs: 300 });
    if (rpc && typeof rpc.ok === "boolean") {
      const { id: _id, ...payload } = rpc;
      process.stdout.write(JSON.stringify(payload) + "\n");
      process.exit(rpc.ok ? 0 : 1);
    }
  }

  const db = openIndexDb(dbPath, { forceRebuild: Boolean(args.rebuild) });
  try {
    if (cmd === "sync") {
      const res = syncIndex(db, {
        agent: args.agent || "all",
        budgetMs: args.all ? Infinity : Number(args["budget-ms"] || Infinity),
        maxToIndex: args.limit ? Number(args.limit) : Infinity,
        path: args.path || "",
      });
      if (args.unlock && existsSync(LOCK_FILE)) {
        try { unlinkSync(LOCK_FILE); } catch { /* ignore */ }
      }
      process.stdout.write(JSON.stringify({ ok: true, ...res, dbPath }) + "\n");
    } else if (cmd === "list") {
      const sync = args["no-sync"] ? { indexed: 0, remaining: 0 } : syncIndex(db, {
        agent: args.agent || "all",
        budgetMs: 80,
        maxToIndex: isRebuilding(db) ? 100 : 30,
        recentOnly: true,
      });
      if ((sync.remaining > 0 || getIndexStats(db).total === 0) && !args["no-daemon"]) {
        if (!args.db || args.db === defaultDbPath()) kickOffWarmDaemon(stateDir, dbPath);
        else triggerBackgroundBackfill(dbPath);
      }
      const res = queryListSessions(db, buildRpcParams());
      process.stdout.write(JSON.stringify({
        ok: true,
        ...res,
        indexing: res.indexing || sync.remaining > 0,
        remaining: Math.max(res.remaining, sync.remaining),
      }) + "\n");
    } else if (cmd === "search") {
      const sync = args["no-sync"] ? { indexed: 0, remaining: 0 } : syncIndex(db, {
        agent: args.agent || "all",
        budgetMs: 80,
        maxToIndex: isRebuilding(db) ? 100 : 30,
        recentOnly: true,
      });
      if (sync.remaining > 0 && !args["no-daemon"]) {
        if (!args.db || args.db === defaultDbPath()) kickOffWarmDaemon(stateDir, dbPath);
        else triggerBackgroundBackfill(dbPath);
      }
      const p = buildRpcParams();
      const res = querySearchSessions(db, p.query, p);
      process.stdout.write(JSON.stringify({
        ok: true,
        ...res,
        indexing: res.indexing || sync.remaining > 0,
        remaining: Math.max(res.remaining, sync.remaining),
      }) + "\n");
    } else if (cmd === "read" || cmd === "context") {
      const res = queryReadSession(db, buildRpcParams());
      process.stdout.write(JSON.stringify(res) + "\n");
      if (!res.ok) process.exit(res.code === "INVALID_REQUEST" ? 2 : 1);
    } else if (cmd === "facets") {
      const res = queryFacets(db, buildRpcParams());
      process.stdout.write(JSON.stringify({ ok: true, ...res }) + "\n");
    } else if (cmd === "skill-counts") {
      const sync = args["no-sync"] ? { indexed: 0, remaining: 0 } : syncIndex(db, {
        agent: args.agent || "all",
        budgetMs: 60,
        maxToIndex: 25,
        recentOnly: true,
      });
      const res = querySkillCounts(db);
      if ((sync.remaining > 0 || res.stale > 0 || getIndexStats(db).total === 0) && !args["no-daemon"]) {
        if (!args.db || args.db === defaultDbPath()) kickOffWarmDaemon(stateDir, dbPath);
        else triggerBackgroundBackfill(dbPath);
      }
      process.stdout.write(JSON.stringify({ ok: true, counts: res.counts, indexing: sync.remaining > 0 || res.stale > 0 }) + "\n");
    } else if (cmd === "stats") {
      process.stdout.write(JSON.stringify({ ok: true, ...getIndexStats(db, dbPath) }, null, 2) + "\n");
    } else {
      process.stderr.write(
        "Usage: session-index.mjs <search|read|facets|list|sync|skill-counts|stats|serve> [flags]\n",
      );
      process.exit(2);
    }
  } catch (err) {
    if (args.unlock && existsSync(LOCK_FILE)) {
      try { unlinkSync(LOCK_FILE); } catch { /* ignore */ }
    }
    process.stdout.write(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }) + "\n");
    process.exit(1);
  } finally {
    db.close();
  }
}

if (isMain) {
  runCliMain().catch((err) => {
    process.stdout.write(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }) + "\n");
    process.exit(1);
  });
}
