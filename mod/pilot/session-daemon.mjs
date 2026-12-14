#!/usr/bin/env node
// Warm loopback TCP NDJSON daemon for Pilot Session Search v2.
// Binds 127.0.0.1:0 with a 32-byte random hex token (mode 0600) and atomic daemon.json.
// Serves search/list/read/facets/skill-counts/stats/sync from a warm SQLite WAL connection
// while running chunked background sync off the keystroke path.

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  truncateSync,
  unlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DAEMON_PROTOCOL_VERSION,
  INDEX_SCHEMA_VERSION,
  defaultDbPath,
  defaultStateDir,
  discoverCandidates,
  findDirtyCandidates,
  getIndexStats,
  indexSinglePath,
  isRebuilding,
  openIndexDb,
  parseCliArgs,
  queryFacets,
  queryListSessions,
  queryReadSession,
  querySearchSessions,
  querySkillCounts,
  setMetaValue,
  syncCandidatesBatch,
} from "./session-index.mjs";

const MAX_NDJSON_BYTES = 256 * 1024;
const MAX_LOG_BYTES = 1024 * 1024;
const DEFAULT_IDLE_MS = 15 * 60 * 1000;
const CHUNK_SIZE = 25;
const CHUNK_YIELD_MS = 15;
const PERIODIC_POLL_MS = 20_000;
const WATCH_DEBOUNCE_MS = 1500;

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function readJsonFile(p) {
  try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
}

function readTokenFile(p) {
  try { return readFileSync(p, "utf8").trim(); } catch { return ""; }
}

function writeAtomic0600(targetPath, content) {
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, content, { mode: 0o600 });
  try { chmodSync(tmpPath, 0o600); } catch { /* ignore */ }
  renameSync(tmpPath, targetPath);
}

function tokensEqual(got, expected) {
  if (typeof got !== "string" || typeof expected !== "string" || !got || !expected) return false;
  const a = Buffer.from(got, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function daemonRpc(port, token, op, params = {}, timeoutMs = 500) {
  return new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1");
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
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try { finish(JSON.parse(buf.slice(0, nl))); } catch { finish(null); }
    });
  });
}

async function stopExisting(stateDir) {
  const statePath = join(stateDir, "daemon.json");
  const tokenPath = join(stateDir, "daemon.token");
  const st = readJsonFile(statePath);
  const token = readTokenFile(tokenPath);
  let stopped = false;

  if (st?.port && token && isPidAlive(st.pid)) {
    const res = await daemonRpc(st.port, token, "shutdown", {}, 600);
    if (res?.ok) stopped = true;
  }
  if (st?.pid && isPidAlive(st.pid)) {
    for (let i = 0; i < 20 && isPidAlive(st.pid); i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (isPidAlive(st.pid)) {
      try { process.kill(st.pid, "SIGTERM"); stopped = true; } catch { /* ignore */ }
      for (let i = 0; i < 10 && isPidAlive(st.pid); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }
  if (st && !isPidAlive(st.pid)) {
    try { unlinkSync(statePath); } catch { /* ignore */ }
  }
  return stopped;
}

async function detachDaemon({ stateDir, dbPath, idleMs, home, noWatch }) {
  mkdirSync(stateDir, { recursive: true });
  const statePath = join(stateDir, "daemon.json");
  const tokenPath = join(stateDir, "daemon.token");
  const logPath = join(stateDir, "daemon.log");

  const existing = readJsonFile(statePath);
  const existingToken = readTokenFile(tokenPath);
  if (
    existing?.port
    && existingToken
    && existing.version === DAEMON_PROTOCOL_VERSION
    && existing.dbPath === dbPath
    && isPidAlive(existing.pid)
  ) {
    const pong = await daemonRpc(existing.port, existingToken, "ping", {}, 400);
    if (pong?.ok && pong.version === DAEMON_PROTOCOL_VERSION) {
      return { ok: true, port: existing.port, pid: existing.pid, dbPath: existing.dbPath, token: existingToken, reused: true };
    }
  }

  if (existing?.pid && isPidAlive(existing.pid)) {
    await stopExisting(stateDir);
  }

  const self = fileURLToPath(import.meta.url);
  const argv = [self, "--state-dir", stateDir, "--db", dbPath, "--idle-ms", String(idleMs)];
  if (home) argv.push("--home", home);
  if (noWatch) argv.push("--no-watch");

  const logFd = openSync(logPath, "a");
  const child = spawn(process.execPath, argv, {
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
  child.unref();
  closeSync(logFd);

  // Poll up to 3s for daemon.json + healthy ping.
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 25));
    const st = readJsonFile(statePath);
    const tk = readTokenFile(tokenPath);
    if (st?.port && tk && st.version === DAEMON_PROTOCOL_VERSION && st.dbPath === dbPath && isPidAlive(st.pid)) {
      const pong = await daemonRpc(st.port, tk, "ping", {}, 300);
      if (pong?.ok && pong.version === DAEMON_PROTOCOL_VERSION) {
        return { ok: true, port: st.port, pid: st.pid, dbPath: st.dbPath, token: tk, reused: false };
      }
    }
  }
  return { ok: false, error: "Pilot session daemon did not start within 3s." };
}

async function statusDaemon({ stateDir }) {
  const statePath = join(stateDir, "daemon.json");
  const tokenPath = join(stateDir, "daemon.token");
  const st = readJsonFile(statePath);
  const tk = readTokenFile(tokenPath);
  if (!st?.port || !tk || !isPidAlive(st.pid)) {
    return { ok: true, running: false, stateDir };
  }
  const pong = await daemonRpc(st.port, tk, "ping", {}, 400);
  if (!pong?.ok) {
    return { ok: true, running: false, stalePid: st.pid, stateDir };
  }
  return {
    ok: true,
    running: true,
    version: st.version,
    schemaVersion: st.schemaVersion,
    pid: st.pid,
    port: st.port,
    dbPath: st.dbPath,
    startedAt: st.startedAt,
    indexing: Boolean(pong.indexing),
    remaining: Number(pong.remaining) || 0,
  };
}

// ---- Foreground daemon server ----

function runForegroundDaemon({ stateDir, dbPath, idleMs, home, noWatch }) {
  mkdirSync(stateDir, { recursive: true });
  const statePath = join(stateDir, "daemon.json");
  const tokenPath = join(stateDir, "daemon.token");
  const logPath = join(stateDir, "daemon.log");

  // Rotate/truncate daemon.log at 1 MB on start.
  try {
    if (existsSync(logPath) && statSync(logPath).size > MAX_LOG_BYTES) {
      truncateSync(logPath, 0);
    }
  } catch { /* ignore */ }

  const log = (...parts) => {
    const line = `${new Date().toISOString()} [pid:${process.pid}] ${parts.join(" ")}\n`;
    try { appendFileSync(logPath, line); } catch { /* ignore */ }
  };

  const token = crypto.randomBytes(32).toString("hex");
  writeAtomic0600(tokenPath, token + "\n");

  const db = openIndexDb(dbPath);
  const activeSockets = new Set();
  const watchers = [];
  let closed = false;
  let lastActivityAt = Date.now();
  let lastQueryAt = 0;

  // Chunked background sync state (never blocks query path).
  let syncRunning = false;
  let syncPending = false;
  let syncDirtyQueue = [];
  let syncSkipped = 0;
  let syncIndexed = 0;
  let syncTotal = 0;
  let chunkTimer = null;
  let pollTimer = null;
  let watchDebounceTimer = null;
  let idleTimer = null;

  const isIndexingNow = () => syncRunning || syncDirtyQueue.length > 0 || isRebuilding(db);
  const remainingNow = () => syncDirtyQueue.length;

  function scheduleDrain(delayMs = CHUNK_YIELD_MS) {
    if (closed || chunkTimer) return;
    chunkTimer = setTimeout(() => {
      chunkTimer = null;
      drainSyncChunk();
    }, delayMs);
  }

  function startDiscoveryScan(recentOnly = false) {
    if (closed) return;
    if (syncRunning) {
      syncPending = true;
      return;
    }
    if (Date.now() - lastQueryAt < 2000 && !isRebuilding(db)) {
      setTimeout(() => startDiscoveryScan(recentOnly), 3000);
      return;
    }
    syncRunning = true;
    try {
      const candidates = discoverCandidates({ agent: "all", home, recentOnly });
      const { dirty, skipped } = findDirtyCandidates(db, candidates, { agent: "all" });
      syncDirtyQueue = dirty;
      syncSkipped = skipped;
      syncIndexed = 0;
      syncTotal = candidates.length;
      if (!recentOnly && dirty.length > 0) {
        setMetaValue(db, "rebuild_done", String(skipped));
        setMetaValue(db, "rebuild_total", String(candidates.length));
      }
      if (dirty.length === 0) {
        finishSyncCycle(recentOnly);
        return;
      }
      scheduleDrain(CHUNK_YIELD_MS);
    } catch (err) {
      log("discovery error:", err instanceof Error ? err.message : String(err));
      syncRunning = false;
    }
  }

  function finishSyncCycle(recentOnly) {
    syncRunning = false;
    if (!recentOnly) {
      setMetaValue(db, "rebuilding", "0");
      setMetaValue(db, "rebuild_done", String(syncTotal));
      setMetaValue(db, "rebuild_total", String(syncTotal));
      setMetaValue(db, "last_full_sync_at", String(Date.now()));
      try { db.exec("PRAGMA optimize;"); } catch { /* ignore */ }
    }
    if (syncPending && !closed) {
      syncPending = false;
      setTimeout(() => startDiscoveryScan(false), 100);
    }
  }

  function drainSyncChunk() {
    if (closed) return;
    if (syncDirtyQueue.length === 0) {
      finishSyncCycle(false);
      return;
    }
    // Pause briefly if a live query just arrived so keystrokes stay < 15 ms.
    if (Date.now() - lastQueryAt < 120) {
      scheduleDrain(120);
      return;
    }
    const batch = syncDirtyQueue.splice(0, CHUNK_SIZE);
    try {
      const { indexed } = syncCandidatesBatch(db, batch, { home });
      syncIndexed += indexed;
      setMetaValue(db, "rebuild_done", String(syncSkipped + syncIndexed));
    } catch (err) {
      log("chunk sync error:", err instanceof Error ? err.message : String(err));
    }
    if (syncDirtyQueue.length > 0) {
      scheduleDrain(CHUNK_YIELD_MS);
    } else {
      finishSyncCycle(false);
    }
  }

  function setupWatchers() {
    if (noWatch) return;
    const dirs = [
      join(home, ".pi", "agent", "sessions"),
      join(home, ".claude", "projects"),
      join(home, ".cursor", "projects"),
      join(home, ".codex"),
      join(home, ".gemini", "antigravity-cli"),
      join(home, ".local", "share", "opencode"),
    ];
    for (const dir of dirs) {
      if (!existsSync(dir)) continue;
      try {
        const w = watch(dir, { persistent: false }, () => {
          if (closed) return;
          if (watchDebounceTimer) clearTimeout(watchDebounceTimer);
          watchDebounceTimer = setTimeout(() => {
            watchDebounceTimer = null;
            if (syncRunning) syncPending = true;
            else startDiscoveryScan(true);
          }, WATCH_DEBOUNCE_MS);
        });
        w.on("error", () => { /* ignore */ });
        watchers.push(w);
      } catch { /* best effort */ }
    }
  }

  function handleOp(req) {
    const t0 = performance.now();
    const op = req.op;
    const p = (req.params && typeof req.params === "object") ? req.params : {};
    lastActivityAt = Date.now();

    if (op === "ping") {
      return {
        id: req.id,
        ok: true,
        ms: Number((performance.now() - t0).toFixed(2)),
        version: DAEMON_PROTOCOL_VERSION,
        schemaVersion: INDEX_SCHEMA_VERSION,
        pid: process.pid,
        dbPath,
        indexing: isIndexingNow(),
        remaining: remainingNow(),
      };
    }

    if (op === "search") {
      lastQueryAt = Date.now();
      const res = querySearchSessions(db, p.query ?? "", p);
      return {
        id: req.id,
        ok: true,
        ...res,
        indexing: res.indexing || isIndexingNow(),
        remaining: Math.max(res.remaining || 0, remainingNow()),
      };
    }

    if (op === "list") {
      lastQueryAt = Date.now();
      const res = queryListSessions(db, p);
      return {
        id: req.id,
        ok: true,
        ms: Number((performance.now() - t0).toFixed(2)),
        ...res,
        indexing: res.indexing || isIndexingNow(),
        remaining: Math.max(res.remaining || 0, remainingNow()),
      };
    }

    if (op === "read" || op === "context") {
      lastQueryAt = Date.now();
      const res = queryReadSession(db, p);
      return { id: req.id, ...res };
    }

    if (op === "facets") {
      lastQueryAt = Date.now();
      const res = queryFacets(db, p);
      return {
        id: req.id,
        ok: true,
        ...res,
        indexing: res.indexing || isIndexingNow(),
      };
    }

    if (op === "skill-counts") {
      lastQueryAt = Date.now();
      const res = querySkillCounts(db);
      return {
        id: req.id,
        ok: true,
        ms: Number((performance.now() - t0).toFixed(2)),
        counts: res.counts,
        stale: res.stale,
        indexing: isIndexingNow() || res.stale > 0,
      };
    }

    if (op === "stats") {
      const res = getIndexStats(db, dbPath);
      return {
        id: req.id,
        ok: true,
        ms: Number((performance.now() - t0).toFixed(2)),
        ...res,
      };
    }

    if (op === "sync") {
      if (p.path) {
        const res = indexSinglePath(db, String(p.path), { home });
        return { id: req.id, ok: true, ...res };
      }
      if (syncRunning) syncPending = true;
      else setImmediate(() => startDiscoveryScan(false));
      return {
        id: req.id,
        ok: true,
        ms: Number((performance.now() - t0).toFixed(2)),
        scheduled: true,
        indexing: true,
      };
    }

    if (op === "shutdown") {
      setTimeout(() => shutdown("rpc"), 15);
      return { id: req.id, ok: true, ms: 0 };
    }

    return { id: req.id, ok: false, code: "INVALID_REQUEST", error: `Unknown op: ${String(op)}` };
  }

  const server = net.createServer((sock) => {
    activeSockets.add(sock);
    sock.setNoDelay(true);
    let authed = false;
    let buf = "";

    const send = (obj) => {
      if (sock.destroyed) return;
      try { sock.write(JSON.stringify(obj) + "\n"); } catch { /* ignore */ }
    };

    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      if (Buffer.byteLength(buf, "utf8") > MAX_NDJSON_BYTES) {
        send({ id: null, ok: false, code: "INVALID_REQUEST", error: "Frame exceeded 256 KB limit" });
        sock.destroy();
        return;
      }
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let req;
        try {
          req = JSON.parse(line);
        } catch {
          send({ id: null, ok: false, code: "INVALID_REQUEST", error: "Malformed JSON" });
          continue;
        }
        if (!req || typeof req !== "object") {
          send({ id: null, ok: false, code: "INVALID_REQUEST", error: "Invalid request object" });
          continue;
        }
        const reqId = req.id ?? null;
        if (!authed) {
          if (!tokensEqual(req.token, token)) {
            send({ id: reqId, ok: false, code: "UNAUTHORIZED", error: "Invalid or missing token" });
            sock.end();
            return;
          }
          authed = true;
        } else if (req.token !== undefined && !tokensEqual(req.token, token)) {
          send({ id: reqId, ok: false, code: "UNAUTHORIZED", error: "Invalid token" });
          sock.end();
          return;
        }
        try {
          const res = handleOp(req);
          send(res);
        } catch (err) {
          log("op error:", req.op, err instanceof Error ? err.message : String(err));
          send({
            id: reqId,
            ok: false,
            code: "INTERNAL",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    });

    sock.on("close", () => { activeSockets.delete(sock); });
    sock.on("error", () => { activeSockets.delete(sock); });
  });

  function shutdown(reason = "signal") {
    if (closed) return;
    closed = true;
    log("shutting down:", reason);
    if (chunkTimer) clearTimeout(chunkTimer);
    if (pollTimer) clearInterval(pollTimer);
    if (watchDebounceTimer) clearTimeout(watchDebounceTimer);
    if (idleTimer) clearInterval(idleTimer);
    for (const w of watchers) { try { w.close(); } catch { /* ignore */ } }
    for (const s of activeSockets) { try { s.destroy(); } catch { /* ignore */ } }
    try {
      const cur = readJsonFile(statePath);
      if (cur?.pid === process.pid) unlinkSync(statePath);
    } catch { /* ignore */ }
    try { server.close(); } catch { /* ignore */ }
    try { db.close(); } catch { /* ignore */ }
    process.exit(0);
  }

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const state = {
      version: DAEMON_PROTOCOL_VERSION,
      schemaVersion: INDEX_SCHEMA_VERSION,
      pid: process.pid,
      port,
      dbPath,
      startedAt: Date.now(),
    };
    writeAtomic0600(statePath, JSON.stringify(state, null, 2) + "\n");
    log(`listening on 127.0.0.1:${port} db=${dbPath}`);

    // Startup background sync (off the bind/query path).
    setTimeout(() => startDiscoveryScan(!isRebuilding(db)), 200);
    setupWatchers();

    pollTimer = setInterval(() => {
      if (!closed && !syncRunning) startDiscoveryScan(true);
    }, PERIODIC_POLL_MS);
    pollTimer.unref?.();

    if (idleMs > 0) {
      const checkMs = Math.min(30_000, Math.max(250, Math.floor(idleMs / 2)));
      idleTimer = setInterval(() => {
        if (!closed && activeSockets.size === 0 && !syncRunning && Date.now() - lastActivityAt >= idleMs) {
          shutdown("idle");
        }
      }, checkMs);
      idleTimer.unref?.();
    }
  });
}

export async function runDaemonCli(argv = process.argv.slice(2)) {
  const args = parseCliArgs(argv);
  const stateDir = args["state-dir"] || defaultStateDir();
  const dbPath = args.db || defaultDbPath();
  const idleMs = args["idle-ms"] !== undefined ? Math.max(0, Number(args["idle-ms"])) : DEFAULT_IDLE_MS;
  const home = args.home || homedir();
  const noWatch = Boolean(args["no-watch"]);

  if (args.stop) {
    const stopped = await stopExisting(stateDir);
    process.stdout.write(JSON.stringify({ ok: true, stopped }) + "\n");
    return;
  }

  if (args.status) {
    const st = await statusDaemon({ stateDir });
    process.stdout.write(JSON.stringify(st) + "\n");
    return;
  }

  if (args.detach) {
    const res = await detachDaemon({ stateDir, dbPath, idleMs, home, noWatch });
    process.stdout.write(JSON.stringify(res) + "\n");
    if (!res.ok) process.exit(1);
    return;
  }

  runForegroundDaemon({ stateDir, dbPath, idleMs, home, noWatch });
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
  runDaemonCli(process.argv.slice(2)).catch((err) => {
    process.stdout.write(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }) + "\n");
    process.exit(1);
  });
}
