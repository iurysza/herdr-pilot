#!/usr/bin/env node
// Benchmarks the warm pilot-sessions daemon (Go or Node) on a DB copy.
// Usage: node scripts/bench-sessions.mjs --engine go|node --db <copy.sqlite>
//          [--bin bin/pilot-sessions-native] [--n 200] [--watch] [--settle-ms 3000]
//          [--queries "q1|q2"]
// Never point --db at the live ~/.cache/pilot/sessions.sqlite.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = (k, d) => {
  const i = argv.indexOf(`--${k}`);
  return i < 0 ? d : argv[i + 1];
};
const engine = opt("engine", "go");
const db = resolve(opt("db", ""));
if (!opt("db") || db.startsWith(join(homedir(), ".cache/pilot"))) {
  console.error("--db must be a temp copy, not the live cache");
  process.exit(2);
}
const N = Number(opt("n", 200));
const watch = argv.includes("--watch");
const settleMs = Number(opt("settle-ms", 3000));
const bin = resolve(opt("bin", join(root, "bin/pilot-sessions-native")));
const stateDir = mkdtempSync(join(tmpdir(), `psb-${engine}-`));
const QUERIES = opt("queries") ? opt("queries").split("|") : ["herdr", "pilot daemon", "sqlite fts5", "worktree rebase", "inbox question",
  "memory leak", "agents2 pin", "golden parity", "tags jsonl", "thoughtbox", "neon", "compaction"];

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const p95 = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length * 0.95)]; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const footprintMb = (pid) => {
  const out = execFileSync("footprint", [String(pid)], { encoding: "utf8" });
  const m = out.match(/Footprint:\s*([\d.]+)\s*(KB|MB|GB)/);
  return m ? Number(m[1]) / (m[2] === "KB" ? 1024 : m[2] === "GB" ? 1 / 1024 : 1) : NaN;
};
const rssMb = (pid) => Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim()) / 1024;

function startArgs() {
  const extra = ["--state-dir", stateDir, "--db", db, "--idle-ms", "600000"];
  if (!watch) extra.push("--no-watch");
  return engine === "go"
    ? [bin, ["serve", "--detach", ...extra, "--no-hc"]]
    : [process.execPath, [join(root, "mod/pilot/session-daemon.mjs"), "--detach", ...extra]];
}

function client(port, token) {
  const sock = connect(port, "127.0.0.1");
  sock.setNoDelay(true);
  let buf = "";
  const waiters = new Map();
  let id = 0;
  sock.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const m = JSON.parse(line);
      waiters.get(m.id)?.(m);
      waiters.delete(m.id);
    }
  });
  const ready = new Promise((r) => sock.once("connect", r));
  return {
    ready,
    close: () => sock.end(),
    rpc(op, params = {}) {
      const rid = ++id;
      const t0 = process.hrtime.bigint();
      return new Promise((res) => {
        waiters.set(rid, (m) => res({ m, rtt: Number(process.hrtime.bigint() - t0) / 1e6 }));
        sock.write(JSON.stringify({ id: rid, token, op, params }) + "\n");
      });
    },
  };
}

const [cmd, args] = startArgs();
const t0 = performance.now();
const out = execFileSync(cmd, args, { encoding: "utf8" });
const detachMs = performance.now() - t0;
const st = JSON.parse(out.trim().split("\n").pop());
const token = st.token || readFileSync(join(stateDir, "daemon.token"), "utf8").trim();
const pid = st.pid;
const c = client(st.port, token);
await c.ready;
await c.rpc("ping");
await sleep(settleMs);
const idleFp = footprintMb(pid);
const idleRss = rssMb(pid);

const pings = [];
for (let i = 0; i < 50; i++) pings.push((await c.rpc("ping")).rtt);
const srv = [], rtt = [];
let sessionKey;
for (let i = 0; i < N; i++) {
  const { m, rtt: r } = await c.rpc("search", { query: QUERIES[i % QUERIES.length], limit: 20, group: true });
  if (!m.ok) throw new Error(JSON.stringify(m));
  const res = m.result ?? m;
  srv.push(res.ms);
  rtt.push(r);
  sessionKey ??= res.sessions?.[0]?.key;
}
const reads = [];
for (let i = 0; i < 50 && sessionKey; i++) reads.push((await c.rpc("read", { session: sessionKey, tail: 20 })).rtt);
const activeFp = footprintMb(pid);
const activeRss = rssMb(pid);
await c.rpc("shutdown").catch(() => {});
c.close();

const r2 = (x) => Math.round(x * 100) / 100;
console.log(JSON.stringify({
  engine, watch, n: N, detachMs: r2(detachMs),
  idleFootprintMb: r2(idleFp), idleRssMb: r2(idleRss),
  activeFootprintMb: r2(activeFp), activeRssMb: r2(activeRss),
  pingMedianMs: r2(median(pings)),
  searchServerMedianMs: r2(median(srv)), searchServerP95Ms: r2(p95(srv)),
  searchRttMedianMs: r2(median(rtt)), searchRttP95Ms: r2(p95(rtt)),
  readRttMedianMs: r2(median(reads)),
}));
process.exit(0);
