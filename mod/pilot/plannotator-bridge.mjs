#!/usr/bin/env node
// Detached bridge for Pilot so closing the Herdr overlay never kills a live Plannotator session.
// Launches Plannotator (`review`, `annotate-last`, `inbox`, `archive`), waits for user decision,
// and pipes returned annotations/feedback directly into the target terminal via `hc send`.

import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { AGENTS, isTerminalEditor, parseEditorCommand, parsePlannotatorOutput, parseTerminalAddress } from "./model.js";
import { readLastAssistantFromSession, resolveTerminalSession } from "./session-extract.mjs";

const LOG = "/tmp/pilot.log";

function log(msg) {
  try {
    appendFileSync(LOG, `[${new Date().toISOString()}] ${msg}\n`);
  } catch { /* ignore */ }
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

function notifyMac(title, body) {
  try {
    const esc = (s) => String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').slice(0, 180);
    execFileSync("osascript", ["-e", `display notification "${esc(body)}" with title "${esc(title)}"`], { stdio: "ignore" });
  } catch { /* ignore */ }
}

function sendToTerminal(terminal, message) {
  if (!terminal || !message) return false;
  const r = spawnSync("hc", ["send", terminal, message], { encoding: "utf8" });
  if (r.status !== 0) {
    log(`hc send ${terminal} failed (${r.status}): ${(r.stderr || "").trim()}`);
    notifyMac("Pilot", `Could not deliver feedback to ${terminal}`);
    return false;
  }
  log(`hc send ${terminal} ok (${message.length} chars)`);
  return true;
}

function localSafeCwd(cwd) {
  return cwd && existsSync(cwd) ? cwd : homedir();
}

function fetchRemoteGitDiff(machine, cwd, diffType) {
  let script;
  if (diffType === "last-commit") {
    script = "git diff HEAD~1..HEAD";
  } else if (diffType === "staged") {
    script = "git diff --cached";
  } else if (diffType === "unstaged") {
    script = "git diff";
  } else if (diffType === "branch" || diffType === "merge-base") {
    script = [
      'base=""',
      'for ref in origin/main origin/master main master; do',
      '  if git rev-parse --verify --quiet "$ref" >/dev/null; then',
      '    base=$(git merge-base "$ref" HEAD 2>/dev/null || true)',
      '    [ -n "$base" ] && break',
      "  fi",
      "done",
      'if [ -n "$base" ]; then git diff "$base"...HEAD; else git diff HEAD 2>/dev/null || git diff; fi',
    ].join("\n");
  } else {
    script = "git diff HEAD 2>/dev/null || git diff";
  }
  const r = spawnSync("hc", ["exec", "--on", machine, "--cwd", cwd, "--", "sh", "-c", script], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.status !== 0) {
    throw new Error(`Remote git diff failed on ${machine}: ${(r.stderr || `exit ${r.status}`).trim()}`);
  }
  return r.stdout || "";
}

function runReview(args) {
  const cwd = args.cwd || process.cwd();
  const terminal = args.terminal || "";
  const machine = args.machine || parseTerminalAddress(terminal).machine;
  const diffType = args["diff-type"] || "";
  const title = args.title || `${basename(cwd)}${machine ? ` (${machine})` : ""} · Code Review`;

  let res;
  if (machine) {
    let patch = "";
    try {
      patch = fetchRemoteGitDiff(machine, cwd, diffType);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`remote review diff failed (${machine}:${cwd}): ${msg}`);
      notifyMac("Plannotator Review", msg);
      process.exit(1);
    }
    if (!patch.trim()) {
      const msg = `No git diff changes in ${basename(cwd)} on ${machine}.`;
      log(`remote review empty diff (${machine}:${cwd})`);
      notifyMac("Plannotator Review", msg);
      return;
    }
    const cliArgs = ["review", "--patch-file", "-", "--json", "--title", title];
    log(`start remote review: plannotator ${cliArgs.join(" ")} (${patch.length} bytes from ${machine}:${cwd}, terminal=${terminal})`);
    res = spawnSync("plannotator", cliArgs, {
      cwd: homedir(),
      input: patch,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
  } else {
    const cliArgs = ["review", "--json", "--title", title];
    if (diffType) cliArgs.push("--diff-type", diffType);
    cliArgs.push(cwd);

    log(`start: plannotator ${cliArgs.join(" ")} (terminal=${terminal})`);
    res = spawnSync("plannotator", cliArgs, {
      cwd: localSafeCwd(cwd),
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
  }

  if (res.error) {
    log(`plannotator review spawn error: ${res.error.message}`);
    notifyMac("Plannotator Review", res.error.message);
    process.exit(1);
  }

  const parsed = parsePlannotatorOutput(res.stdout);
  log(`review finished: status=${res.status} decision=${parsed.decision} shouldSend=${parsed.shouldSend} chars=${parsed.message.length}`);
  if (parsed.shouldSend && terminal) {
    sendToTerminal(terminal, parsed.message);
  }
}

function runAnnotateLast(args) {
  const terminal = args.terminal || "";
  if (!terminal) {
    log("annotate-last called without --terminal");
    process.exit(2);
  }

  let session, text;
  try {
    session = resolveTerminalSession(terminal);
    text = readLastAssistantFromSession(session);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`annotate-last extract failed (${terminal}): ${msg}`);
    notifyMac("Plannotator Annotate Last", msg);
    process.exit(1);
  }

  const agentLabel = AGENTS[session.agent]?.label ?? session.agent;
  const machine = session.machine || args.machine || parseTerminalAddress(terminal).machine;
  const title = args.title || `${agentLabel}${machine ? ` (${machine})` : ""} · Last response`;
  const cliArgs = ["annotate-last", "--stdin", "--json", "--title", title];

  log(`start: plannotator ${cliArgs.join(" ")} (${text.length} chars from ${session.agent} via ${session.how})`);
  const res = spawnSync("plannotator", cliArgs, {
    cwd: localSafeCwd(session.cwd || args.cwd),
    input: text,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

  if (res.error) {
    log(`plannotator annotate-last spawn error: ${res.error.message}`);
    notifyMac("Plannotator Annotate Last", res.error.message);
    process.exit(1);
  }

  const parsed = parsePlannotatorOutput(res.stdout);
  log(`annotate-last finished: status=${res.status} decision=${parsed.decision} shouldSend=${parsed.shouldSend} chars=${parsed.message.length}`);
  if (parsed.shouldSend) {
    sendToTerminal(terminal, parsed.message);
  }
}

function runCopyLast(args) {
  const terminal = args.terminal || "";
  const session = resolveTerminalSession(terminal);
  const text = readLastAssistantFromSession(session);
  const r = spawnSync("pbcopy", [], { input: text, encoding: "utf8" });
  if (r.status !== 0) throw new Error("pbcopy failed");
  process.stdout.write(JSON.stringify({ ok: true, agent: session.agent, chars: text.length }));
}

function runSaveLast(args) {
  const terminal = args.terminal || "";
  const session = resolveTerminalSession(terminal);
  const text = readLastAssistantFromSession(session);
  const root = session.cwd || args.cwd || "";
  const dir = (!session.machine && root && existsSync(root))
    ? join(root, "ai-artifacts", "chat")
    : join(homedir(), ".cache", "pilot", "responses");
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const filePath = join(dir, `${stamp}-${session.agent}.md`);
  writeFileSync(filePath, `${text}\n`, "utf8");
  process.stdout.write(JSON.stringify({ ok: true, agent: session.agent, path: filePath, chars: text.length }));
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const GUI_FALLBACK_APPS = [
  "Visual Studio Code",
  "Cursor",
  "Zed",
  "VSCodium",
  "Visual Studio Code - Insiders",
  "Sublime Text",
];

function resolveEditorLaunch() {
  let raw = (process.env.EDITOR || process.env.VISUAL || "").trim();
  if (!raw) {
    const probe = spawnSync("zsh", ["-lc", 'printf %s "${EDITOR:-${VISUAL:-}}"'], { encoding: "utf8", timeout: 2000 });
    if (probe.status === 0 && probe.stdout.trim()) raw = probe.stdout.trim();
  }
  const parsed = parseEditorCommand(raw);
  if (parsed.length > 0) {
    return { kind: isTerminalEditor(parsed) ? "terminal" : "gui", argv: parsed };
  }
  if (process.platform === "darwin") {
    for (const app of GUI_FALLBACK_APPS) {
      if (spawnSync("open", ["-Ra", app], { stdio: "ignore" }).status === 0) {
        return { kind: "gui", argv: ["open", "-a", app, "--"] };
      }
    }
  }
  const whichNvim = spawnSync("sh", ["-c", "command -v nvim"], { encoding: "utf8" });
  if (whichNvim.status === 0 && whichNvim.stdout.trim()) {
    return { kind: "terminal", argv: [whichNvim.stdout.trim()] };
  }
  if (process.platform === "darwin") return { kind: "gui", argv: ["open", "--"] };
  return { kind: "terminal", argv: ["vi"] };
}

function runEditFile(args) {
  const filePath = args.path || "";
  if (!filePath || !existsSync(filePath)) {
    const msg = `File not found: ${filePath || "(empty)"}`;
    log(`edit-file: ${msg}`);
    notifyMac("Pilot", msg);
    process.exit(1);
  }
  const launch = resolveEditorLaunch();
  const editorArgv = launch.argv;

  // GUI editors (VS Code, Cursor, Zed, macOS `open`) launch directly without a blank terminal peek overlay.
  if (launch.kind === "gui") {
    const res = spawnSync(editorArgv[0], [...editorArgv.slice(1), filePath], {
      cwd: dirname(filePath),
      encoding: "utf8",
      env: process.env,
    });
    if (res.error || res.status !== 0) {
      const msg = (res.error?.message || res.stderr || `${editorArgv[0]} exited with code ${res.status}`).trim();
      log(`edit-file gui failed: ${msg}`);
      notifyMac("Open Skill in Editor", msg);
      process.exit(1);
    }
    log(`edit-file gui ok: ${editorArgv.join(" ")} ${filePath}`);
    return;
  }

  const slug = String(args.name || basename(dirname(filePath)) || "skill")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 20);
  const termName = `skill-${slug || "edit"}-${randomBytes(2).toString("hex")}`.slice(0, 32);
  const env = { ...process.env };
  if (args.parent) env.HC_TERMINAL_ID = args.parent;

  const started = spawnSync(
    "hc",
    ["run", "--bg", "--json", "--no-notify", "--rm", "--cwd", dirname(filePath), "--name", termName, "--", ...editorArgv, filePath],
    { encoding: "utf8", env },
  );
  if (started.status !== 0 || !started.stdout.trim()) {
    const msg = (started.stderr || "hc run failed").trim();
    log(`edit-file hc run failed: ${msg}`);
    notifyMac("Open Skill in Editor", msg);
    process.exit(1);
  }
  let terminal = "";
  try {
    terminal = JSON.parse(started.stdout).address || "";
  } catch { /* handled below */ }
  if (!terminal) {
    log(`edit-file: missing terminal address in ${started.stdout.trim()}`);
    process.exit(1);
  }

  // Wait briefly for Herdr App to register the new terminal, then open it as a floating peek overlay.
  const deadline = Date.now() + 3000;
  for (;;) {
    const peek = spawnSync("herdr-app", ["do", "terminal.peek", "--terminal", terminal], { encoding: "utf8", env });
    if (peek.status === 0) {
      log(`edit-file peek ok: ${terminal} (${editorArgv.join(" ")} ${filePath})`);
      return;
    }
    const combined = `${peek.stdout || ""}\n${peek.stderr || ""}`;
    if (!/no running terminal/i.test(combined) || Date.now() >= deadline) {
      log(`edit-file peek failed (${terminal}): ${combined.trim()}`);
      spawnSync("hc", ["kill", terminal], { stdio: "ignore", env });
      spawnSync("hc", ["rm", terminal], { stdio: "ignore", env });
      notifyMac("Open Skill in Editor", "Herdr could not open the editor overlay.");
      process.exit(1);
    }
    sleepMs(100);
  }
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];

try {
  if (cmd === "review") runReview(args);
  else if (cmd === "annotate-last") runAnnotateLast(args);
  else if (cmd === "copy-last") runCopyLast(args);
  else if (cmd === "save-last") runSaveLast(args);
  else if (cmd === "edit-file") runEditFile(args);
  else if (cmd === "inbox") spawnSync("plannotator", ["inbox", "--open"], { stdio: "ignore" });
  else if (cmd === "archive") spawnSync("plannotator", ["archive"], { stdio: "ignore" });
  else {
    process.stderr.write("Usage: plannotator-bridge.mjs <review|annotate-last|copy-last|save-last|edit-file|inbox|archive>\n");
    process.exit(2);
  }
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  log(`${cmd || "unknown"} error: ${msg}`);
  process.stdout.write(JSON.stringify({ ok: false, error: msg }));
  process.exit(1);
}
