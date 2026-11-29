#!/usr/bin/env node
// Detached bridge for herdr-leader so closing the Herdr overlay never kills a live Plannotator session.
// Launches Plannotator (`review`, `annotate-last`, `inbox`, `archive`), waits for user decision,
// and pipes returned annotations/feedback directly into the target terminal via `hc send`.

import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { AGENTS, parsePlannotatorOutput } from "./model.js";
import { readLastAssistantFromSession, resolveTerminalSession } from "./session-extract.mjs";

const LOG = "/tmp/herdr-leader.log";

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
    notifyMac("Herdr Leader", `Could not deliver feedback to ${terminal}`);
    return false;
  }
  log(`hc send ${terminal} ok (${message.length} chars)`);
  return true;
}

function runReview(args) {
  const cwd = args.cwd || process.cwd();
  const terminal = args.terminal || "";
  const diffType = args["diff-type"] || "";
  const title = args.title || `${basename(cwd)} · Code Review`;

  const cliArgs = ["review", "--json", "--title", title];
  if (diffType) cliArgs.push("--diff-type", diffType);
  cliArgs.push(cwd);

  log(`start: plannotator ${cliArgs.join(" ")} (terminal=${terminal})`);
  const res = spawnSync("plannotator", cliArgs, {
    cwd,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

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
  const title = args.title || `${agentLabel} · Last response`;
  const cliArgs = ["annotate-last", "--stdin", "--json", "--title", title];

  log(`start: plannotator ${cliArgs.join(" ")} (${text.length} chars from ${session.agent} via ${session.how})`);
  const res = spawnSync("plannotator", cliArgs, {
    cwd: session.cwd || args.cwd || process.cwd(),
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
  const root = session.cwd || args.cwd || process.cwd();
  const dir = join(root, "ai-artifacts", "chat");
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const filePath = join(dir, `${stamp}-${session.agent}.md`);
  writeFileSync(filePath, `${text}\n`, "utf8");
  process.stdout.write(JSON.stringify({ ok: true, agent: session.agent, path: filePath, chars: text.length }));
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0];

try {
  if (cmd === "review") runReview(args);
  else if (cmd === "annotate-last") runAnnotateLast(args);
  else if (cmd === "copy-last") runCopyLast(args);
  else if (cmd === "save-last") runSaveLast(args);
  else if (cmd === "inbox") spawnSync("plannotator", ["inbox", "--open"], { stdio: "ignore" });
  else if (cmd === "archive") spawnSync("plannotator", ["archive"], { stdio: "ignore" });
  else {
    process.stderr.write("Usage: plannotator-bridge.mjs <review|annotate-last|copy-last|save-last|inbox|archive>\n");
    process.exit(2);
  }
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  log(`${cmd || "unknown"} error: ${msg}`);
  process.stdout.write(JSON.stringify({ ok: false, error: msg }));
  process.exit(1);
}
