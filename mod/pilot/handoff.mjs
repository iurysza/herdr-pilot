#!/usr/bin/env node
// Handoff helper for Pilot: build an algorithmic (no LLM) handoff from the focused agent session
// and return the argv to launch the target harness. Launching is left to main.js (Herdr commands).
//
//   node handoff.mjs prepare --terminal <t> [--goal <text>] [--target <harness>] [--cwd <dir>]
//                            [--artifact-dir <dir>] [--no-trust-write]
//   node handoff.mjs prepare --file <transcript> --agent <harness> --cwd <dir> ...   (tests)
//   node handoff.mjs prepare --db <opencode.db> --session <id> --cwd <dir> ...        (tests)
//
// Prints one JSON line: { ok, source, target, cwd, artifact, argv, promptBytes, artifactBytes, turns, trust }.

import { execFileSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENTS,
  HANDOFF_TARGETS,
  buildHandoffArtifact,
  buildHandoffPrompt,
  handoffArgv,
  handoffArtifactName,
  normalizeTurns,
  parseGitPorcelain,
  workingFiles,
} from "./model.js";
import { loadHandoffConfig } from "./compaction-settings.mjs";
import { resolveTerminalSession } from "./session-extract.mjs";

const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;

export function defaultArtifactDir(env = process.env, home = homedir()) {
  const cache = env.XDG_CACHE_HOME && env.XDG_CACHE_HOME.startsWith("/") ? env.XDG_CACHE_HOME : join(home, ".cache");
  return join(cache, "pilot", "handoffs");
}

// Read a transcript file; keep the newest MAX bytes when it is bigger.
function readTranscriptFile(file) {
  if (!existsSync(file)) throw new Error(`Session file not found: ${file}`);
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, MAX_TRANSCRIPT_BYTES);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    let text = buf.toString("utf8");
    if (size > len) text = text.slice(text.indexOf("\n") + 1);
    return text;
  } finally {
    closeSync(fd);
  }
}

const sqlQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;

function readOpencodeRows(db, sessionId) {
  const sid = sqlQuote(sessionId);
  const sql = `SELECT line FROM (
    SELECT seq AS s, 0 AS o, json_object('oc_type', type, 'data', json(data)) AS line
    FROM session_message WHERE session_id = ${sid} AND type IN ('user', 'assistant')
    UNION ALL
    SELECT m.seq AS s, p.ordinal + 1 AS o, json_object('oc_type', 'part', 'data', json(p.data)) AS line
    FROM session_part p JOIN session_message m ON m.id = p.message_id
    WHERE p.session_id = ${sid} AND p.type IN ('text', 'tool')
  ) ORDER BY s ASC, o ASC;`;
  return execFileSync("sqlite3", ["-readonly", db, sql], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

export function readSessionRaw(session) {
  if (session.agent === "opencode") return readOpencodeRows(session.db, session.sessionId);
  return readTranscriptFile(session.file);
}

export function readGitState(cwd) {
  if (!cwd) return null;
  try {
    const opts = { cwd, encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] };
    const branch = execFileSync("git", ["branch", "--show-current"], opts);
    const status = execFileSync("git", ["status", "--porcelain"], opts);
    return parseGitPorcelain(status, branch);
  } catch {
    return null;
  }
}

// Mark `dir` trusted for Claude Code (no CLI flag exists). Atomic temp + rename; no-op when already trusted.
export function ensureClaudeTrust(dir, claudeJson = join(homedir(), ".claude.json")) {
  let data = {};
  if (existsSync(claudeJson)) data = JSON.parse(readFileSync(claudeJson, "utf8"));
  data.projects ??= {};
  if (data.projects[dir]?.hasTrustDialogAccepted === true) return false;
  data.projects[dir] = { ...(data.projects[dir] ?? {}), hasTrustDialogAccepted: true };
  const tmp = `${claudeJson}.pilot-${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, claudeJson);
  return true;
}

export function prepareHandoff(opts) {
  const session = opts.db && opts.sessionId
    ? { agent: "opencode", cwd: opts.cwd || "", db: opts.db, sessionId: opts.sessionId, how: "direct db" }
    : opts.file
      ? { agent: opts.agent || "pi", cwd: opts.cwd || "", file: opts.file, how: "direct file" }
      : resolveTerminalSession(opts.terminal);
  if (session.machine) throw new Error("Handoff supports local sessions only.");
  const source = session.agent;
  const target = opts.target || source;
  if (!HANDOFF_TARGETS.includes(target)) throw new Error(`Unknown handoff target: ${target}`);
  const cwd = opts.cwd || session.cwd || "";
  if (!cwd || !existsSync(cwd)) throw new Error("No working directory for this session.");

  const turns = normalizeTurns(source, readSessionRaw(session));
  if (!turns.some((t) => t.text && t.role !== "assistant") || !turns.some((t) => t.text)) {
    throw new Error(`No conversation to hand off in this ${AGENTS[source]?.label ?? source} session.`);
  }

  const config = opts.config ?? loadHandoffConfig();
  const ctx = {
    goal: opts.goal,
    source,
    sessionRef: session.file || session.sessionId || "",
    git: config.includeGitState ? readGitState(cwd) : null,
    workingFiles: config.includeWorkingFiles ? workingFiles(turns, config.maxWorkingFiles) : [],
    turns,
    artifactPath: "",
  };

  const dir = opts.artifactDir || defaultArtifactDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const artifact = join(dir, handoffArtifactName(new Date().toISOString(), source, target));
  const artifactText = buildHandoffArtifact(ctx);
  writeFileSync(artifact, artifactText, { mode: 0o600 });

  const prompt = buildHandoffPrompt({ ...ctx, artifactPath: artifact });
  const argv = handoffArgv(target, cwd, prompt);

  let claudeJsonUpdated = false;
  if (target === "claude" && !opts.noTrustWrite) claudeJsonUpdated = ensureClaudeTrust(cwd, opts.claudeJson);

  return {
    ok: true,
    source,
    target,
    cwd,
    how: session.how,
    artifact,
    argv,
    promptBytes: Buffer.byteLength(prompt),
    artifactBytes: Buffer.byteLength(artifactText),
    turns: turns.length,
    trust: { claudeJsonUpdated },
  };
}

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
  try {
    if (args._[0] !== "prepare") {
      process.stderr.write("Usage: handoff.mjs prepare (--terminal <t> | --file <f> --agent <a> | --db <opencode.db> --session <id>) [--goal <g>] [--target <h>] [--cwd <d>] [--artifact-dir <d>] [--no-trust-write]\n");
      process.exit(2);
    }
    const result = prepareHandoff({
      terminal: args.terminal,
      file: typeof args.file === "string" ? args.file : "",
      agent: args.agent,
      db: typeof args.db === "string" ? args.db : "",
      sessionId: typeof args.session === "string" ? args.session : "",
      goal: typeof args.goal === "string" ? args.goal : "",
      target: typeof args.target === "string" ? args.target : "",
      cwd: typeof args.cwd === "string" ? args.cwd : "",
      artifactDir: typeof args["artifact-dir"] === "string" ? args["artifact-dir"] : "",
      noTrustWrite: args["no-trust-write"] === true,
      claudeJson: typeof args["claude-json"] === "string" ? args["claude-json"] : undefined,
    });
    process.stdout.write(JSON.stringify(result));
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    process.exit(1);
  }
}

