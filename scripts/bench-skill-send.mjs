#!/usr/bin/env node
// Repeatable before/after benchmark for Herdr Pilot skill sending on an isolated Pi terminal.
// Never touches ~/.pi/agent or any live user session (uses a temp PI_CODING_AGENT_DIR in /tmp).
//
// Usage:
//   node scripts/bench-skill-send.mjs
//   node scripts/bench-skill-send.mjs --runs 3 --assert-speedup 10
//   node scripts/bench-skill-send.mjs --json

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const SENDER_C = join(REPO_ROOT, "mod", "pilot", "terminal-send.c");

function compileSender(outPath) {
  let r = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-o", outPath, SENDER_C], { encoding: "utf8", timeout: 10000 });
  if (r.status !== 0) {
    r = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-o", outPath, SENDER_C, "-lutil"], { encoding: "utf8", timeout: 10000 });
  }
  if (r.status !== 0) throw new Error(`Failed to compile terminal-send.c: ${r.stderr}`);
  return outPath;
}

function parseArgs(argv) {
  const opts = { runs: 3, json: false, assertSpeedup: 0, skills: 97 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--runs" && argv[i + 1]) { opts.runs = Math.max(1, Number(argv[++i]) || 3); }
    else if (a === "--skills" && argv[i + 1]) { opts.skills = Math.max(1, Number(argv[++i]) || 97); }
    else if (a === "--assert-speedup" && argv[i + 1]) { opts.assertSpeedup = Number(argv[++i]) || 0; }
    else if (a === "--json") { opts.json = true; }
  }
  return opts;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function resolvePython() {
  for (const cand of ["/usr/bin/python3", "python3"]) {
    const r = spawnSync(cand, ["-S", "-c", ""], { stdio: "ignore", timeout: 2000 });
    if (r.status === 0) return cand;
  }
  throw new Error("python3 is required to run this benchmark");
}

function startTerminal(name, cwd, argv) {
  const out = execFileSync(
    "hc",
    ["run", "--bg", "--json", "--no-notify", "--rm", "--cwd", cwd, "--name", name, "--", ...argv],
    { encoding: "utf8", timeout: 10000 },
  );
  return JSON.parse(out).address;
}

function getTerminalInfo(term) {
  return JSON.parse(execFileSync("hc", ["get", term, "--json"], { encoding: "utf8", timeout: 5000 }));
}

function readScreen(term) {
  return spawnSync("hc", ["read", term], { encoding: "utf8", timeout: 3000 }).stdout || "";
}

// Persistent viewer simulating Herdr App's live `terminal.attach` stream.
function startAttachedViewer(pythonBin, term, cols, rows) {
  const code = `
import fcntl, os, pty, select, signal, struct, sys, termios, time
term, cols, rows = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
pid = os.fork()
if pid == 0:
    os.close(master)
    os.setsid()
    try: fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    except OSError: pass
    os.dup2(slave, 0); os.dup2(slave, 1); os.dup2(slave, 2)
    if slave > 2: os.close(slave)
    os.execvp("hc", ["hc", "attach", term])
os.close(slave)
# Answer DA1 immediately so viewer attaches cleanly
buf = b""
deadline = time.perf_counter() + 3.0
while time.perf_counter() < deadline:
    r, _, _ = select.select([master], [], [], 0.2)
    if not r: break
    c = os.read(master, 65536)
    if not c: break
    buf += c
    if b"\\x1b[c" in buf:
        os.write(master, b"\\x1b[?62;c")
        break
time.sleep(0.05)
while select.select([master], [], [], 0.01)[0]:
    os.read(master, 65536)
print("READY", flush=True)
for line in sys.stdin:
    cmd = line.strip()
    if cmd == "KEY":
        os.write(master, b"x")
        time.sleep(0.02)
        os.write(master, b"\\x7f")
        print("OK", flush=True)
    elif cmd == "DRAFT":
        os.write(master, b"check ")
        print("OK", flush=True)
    elif cmd == "CLEAR":
        os.write(master, b"\\x15")
        print("OK", flush=True)
    elif cmd == "QUIT":
        break
    while select.select([master], [], [], 0.01)[0]:
        os.read(master, 65536)
os.close(master)
try: os.kill(pid, signal.SIGTERM)
except ProcessLookupError: pass
try: os.waitpid(pid, 0)
except ChildProcessError: pass
`;
  const proc = spawn(pythonBin, ["-S", "-u", "-c", code, term, String(cols), String(rows)], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const waiters = [];
  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line && waiters.length) waiters.shift()(line);
    }
  });
  const nextLine = () =>
    new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error("attached viewer timed out")), 5000);
      waiters.push((line) => {
        clearTimeout(timer);
        res(line);
      });
    });
  return {
    ready: () => nextLine(),
    sendCmd: async (cmd) => {
      proc.stdin.write(cmd + "\n");
      return nextLine();
    },
    stop: () => {
      try { proc.stdin.write("QUIT\n"); } catch { /* ignore */ }
      try { proc.kill("SIGTERM"); } catch { /* ignore */ }
    },
  };
}

// Measure baseline `hc send`: tracks screen appearance, submit (clear), and process exit.
async function measureHcSend(term, text) {
  const t0 = performance.now();
  let seenMs = null;
  let submitMs = null;
  let done = false;
  const child = spawn("hc", ["send", "--json", term, text], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  const exitP = new Promise((res) =>
    child.on("close", (code) => {
      done = true;
      res({ code, exitMs: performance.now() - t0, out: out.trim() });
    }),
  );

  while (!done) {
    const cur = readScreen(term);
    const now = performance.now() - t0;
    if (seenMs === null && cur.includes(text)) seenMs = now;
    else if (seenMs !== null && submitMs === null && !cur.includes(text)) submitMs = now;
    await sleep(20);
  }
  const res = await exitP;
  return {
    code: res.code,
    seenMs: seenMs ?? res.exitMs,
    submitMs: submitMs ?? res.exitMs,
    exitMs: res.exitMs,
  };
}

// Measure new compiled `terminal-send` C helper end-to-end wall clock + internal phases.
function measureFastSend(senderBin, term, text, cols, rows) {
  const t0 = performance.now();
  const r = spawnSync(
    senderBin,
    ["--terminal", term, "--text", text, "--cols", String(cols), "--rows", String(rows), "--submit", "--json"],
    { encoding: "utf8", timeout: 5000 },
  );
  const wallMs = performance.now() - t0;
  const parsed = r.stdout.trim() ? JSON.parse(r.stdout.trim()) : { ok: false, error: r.stderr.trim() };
  return {
    ok: r.status === 0 && Boolean(parsed.ok),
    wallMs,
    attachMs: parsed.attachMs ?? null,
    pasteMs: parsed.pasteMs ?? null,
    submitMs: parsed.submitMs ?? wallMs,
    bracketedPaste: parsed.bracketedPaste ?? null,
    method: parsed.method ?? "unknown",
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pythonBin = resolvePython();
  const root = mkdtempSync(join(tmpdir(), "pilot-skill-bench-"));
  const senderBin = compileSender(join(root, "terminal-send"));
  const suffix = String(process.pid).slice(-4);
  let piTerm = null;
  let catTerm = null;
  let viewer = null;

  try {
    for (let i = 0; i < opts.skills; i++) {
      const name = i === 0 ? "demo-skill" : `skill-${String(i).padStart(3, "0")}`;
      mkdirSync(join(root, "skills", name), { recursive: true });
      writeFileSync(
        join(root, "skills", name, "SKILL.md"),
        `---\nname: ${name}\ndescription: Benchmark skill ${i}\n---\n# ${name}\nSay ok.\n`,
      );
    }
    writeFileSync(join(root, "settings.json"), JSON.stringify({ quietStartup: true }));

    piTerm = startTerminal(`pilot-bpi-${suffix}`, root, [
      "env",
      `PI_CODING_AGENT_DIR=${root}`,
      "pi",
      "--no-session",
      "--offline",
      "--no-mcp",
      "--no-extensions",
      "--no-context-files",
    ]);
    catTerm = startTerminal(`pilot-bcat-${suffix}`, root, ["cat"]);

    // Wait for Pi to reach idle prompt.
    let ready = false;
    for (let i = 0; i < 80; i++) {
      const info = getTerminalInfo(piTerm);
      if (info.status?.state === "idle") {
        ready = true;
        break;
      }
      await sleep(150);
    }
    if (!ready) throw new Error("Isolated Pi did not become idle in time");

    const cols = 120;
    const rows = 36;
    viewer = startAttachedViewer(pythonBin, piTerm, cols, rows);
    await viewer.ready();

    // 1. Interactive Pi (after recent keystroke on attached viewer — matches Herdr App usage).
    const interactiveBefore = [];
    const interactiveAfter = [];
    for (let i = 0; i < opts.runs; i++) {
      await viewer.sendCmd("KEY");
      await sleep(150);
      interactiveBefore.push(await measureHcSend(piTerm, "/skill:demo-skill"));

      await viewer.sendCmd("KEY");
      await sleep(150);
      interactiveAfter.push(measureFastSend(senderBin, piTerm, "/skill:demo-skill", cols, rows));
      await sleep(120);
    }

    // 2. Quiet Pi (>3.5s idle, no draft).
    const quietBefore = [];
    const quietAfter = [];
    for (let i = 0; i < opts.runs; i++) {
      await sleep(3600);
      quietBefore.push(await measureHcSend(piTerm, "/skill:demo-skill"));
      await sleep(200);
      quietAfter.push(measureFastSend(senderBin, piTerm, "/skill:demo-skill", cols, rows));
    }

    // 3. Unsent draft in Pi prompt (hc send blocks until cleared; fast-send submits immediately).
    await viewer.sendCmd("DRAFT");
    await sleep(150);
    const clearTimer = setTimeout(() => { viewer.sendCmd("CLEAR").catch(() => {}); }, 2500);
    const draftBefore = await measureHcSend(piTerm, "/skill:demo-skill");
    clearTimeout(clearTimer);
    await sleep(150);
    await viewer.sendCmd("DRAFT");
    await sleep(150);
    const draftAfter = measureFastSend(senderBin, piTerm, "/skill:demo-skill", cols, rows);

    // 4. Plain non-bracketed-paste terminal (`cat`).
    const catInfo = getTerminalInfo(catTerm);
    const catAfter = measureFastSend(senderBin, catTerm, "/skill:demo-skill", catInfo.cols, catInfo.rows);
    await sleep(50);
    const catScreen = readScreen(catTerm).trim();
    const sizeAfter = getTerminalInfo(piTerm);

    const summary = {
      skills: opts.skills,
      runs: opts.runs,
      sizePreserved: sizeAfter.cols === cols && sizeAfter.rows === rows,
      catClean: catAfter.bracketedPaste === false && catScreen.includes("/skill:demo-skill") && !catScreen.includes("200~"),
      interactive: {
        beforeSubmitMedianMs: round1(median(interactiveBefore.map((r) => r.submitMs))),
        beforeExitMedianMs: round1(median(interactiveBefore.map((r) => r.exitMs))),
        afterWallMedianMs: round1(median(interactiveAfter.map((r) => r.wallMs))),
        afterAttachToSubmitMedianMs: round1(median(interactiveAfter.map((r) => r.submitMs))),
        speedupSubmit: round1(median(interactiveBefore.map((r) => r.submitMs)) / median(interactiveAfter.map((r) => r.wallMs))),
        speedupExit: round1(median(interactiveBefore.map((r) => r.exitMs)) / median(interactiveAfter.map((r) => r.wallMs))),
        samples: { before: interactiveBefore, after: interactiveAfter },
      },
      quiet: {
        beforeSubmitMedianMs: round1(median(quietBefore.map((r) => r.submitMs))),
        beforeExitMedianMs: round1(median(quietBefore.map((r) => r.exitMs))),
        afterWallMedianMs: round1(median(quietAfter.map((r) => r.wallMs))),
        speedupSubmit: round1(median(quietBefore.map((r) => r.submitMs)) / median(quietAfter.map((r) => r.wallMs))),
        speedupExit: round1(median(quietBefore.map((r) => r.exitMs)) / median(quietAfter.map((r) => r.wallMs))),
      },
      unsentDraft: {
        beforeSubmitMs: round1(draftBefore.submitMs),
        beforeExitMs: round1(draftBefore.exitMs),
        afterWallMs: round1(draftAfter.wallMs),
        speedupSubmit: round1(draftBefore.submitMs / draftAfter.wallMs),
      },
      cat: {
        wallMs: round1(catAfter.wallMs),
        bracketedPaste: catAfter.bracketedPaste,
        clean: catAfter.bracketedPaste === false && !catScreen.includes("200~"),
      },
    };

    if (opts.json) {
      process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
    } else {
      console.log(`Pilot skill-send benchmark (isolated Pi, ${opts.skills} skills, ${opts.runs} runs/scenario):`);
      console.log("");
      console.log("| Scenario | Before (`hc send` submit) | Before (`hc send` exit) | After (`terminal-send` C wall) | Speedup (submit) | Speedup (exit) |");
      console.log("| --- | ---: | ---: | ---: | ---: | ---: |");
      console.log(
        `| Interactive Pi (recent key) | ${summary.interactive.beforeSubmitMedianMs} ms | ${summary.interactive.beforeExitMedianMs} ms | ${summary.interactive.afterWallMedianMs} ms | ${summary.interactive.speedupSubmit}x | ${summary.interactive.speedupExit}x |`,
      );
      console.log(
        `| Quiet Pi (>3.5 s idle) | ${summary.quiet.beforeSubmitMedianMs} ms | ${summary.quiet.beforeExitMedianMs} ms | ${summary.quiet.afterWallMedianMs} ms | ${summary.quiet.speedupSubmit}x | ${summary.quiet.speedupExit}x |`,
      );
      console.log(
        `| Pi with unsent draft (cleared @ 2.5 s) | ${summary.unsentDraft.beforeSubmitMs} ms | ${summary.unsentDraft.beforeExitMs} ms | ${summary.unsentDraft.afterWallMs} ms | ${summary.unsentDraft.speedupSubmit}x | - |`,
      );
      console.log("");
      console.log(`Checks: sizePreserved=${summary.sizePreserved}, catClean=${summary.catClean}, piBracketedPaste=${interactiveAfter.every((r) => r.bracketedPaste === true)}`);
    }

    if (!summary.sizePreserved || !summary.catClean || !interactiveAfter.every((r) => r.ok && r.bracketedPaste === true)) {
      process.stderr.write("Benchmark correctness assertion failed.\n");
      process.exitCode = 1;
    }
    if (opts.assertSpeedup > 0 && summary.interactive.speedupSubmit < opts.assertSpeedup) {
      process.stderr.write(
        `Speedup guard failed: ${summary.interactive.speedupSubmit}x < required ${opts.assertSpeedup}x\n`,
      );
      process.exitCode = 1;
    }
  } finally {
    if (viewer) viewer.stop();
    if (piTerm) spawnSync("hc", ["kill", piTerm], { stdio: "ignore", timeout: 3000 });
    if (catTerm) spawnSync("hc", ["kill", catTerm], { stdio: "ignore", timeout: 3000 });
    rmSync(root, { recursive: true, force: true });
  }
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
