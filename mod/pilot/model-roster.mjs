#!/usr/bin/env node
// Pilot model picker data: `model-roster.mjs --agent <id> [--terminal <t>]` prints
// { ok, roster } with the harness roster and, when detectable, the current model marked.
// Pi reads its scoped models from the agents2 catalog (or settings.json enabledModels).

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildModelRoster, currentModelFromSession, launchModelFromArgv, parseVersion } from "./model.js";

const TAIL_BYTES = 400_000;

const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

function readTail(file, maxBytes = TAIL_BYTES) {
  const buf = readFileSync(file);
  return buf.subarray(Math.max(0, buf.length - maxBytes)).toString("utf8");
}

// Codex version from the agents2 launcher path, falling back to `codex --version`.
export function codexVersion(home = homedir()) {
  const launcher = `${home}/.local/bin/codex`;
  try {
    const v = parseVersion((readFileSync(launcher, "utf8").match(/\/codex\/(\d+\.\d+\.\d+)\//) ?? [])[1]);
    if (v) return v;
  } catch { /* binary launcher */ }
  try {
    return parseVersion(execFileSync("codex", ["--version"], { encoding: "utf8", timeout: 3000 }));
  } catch {
    return null;
  }
}

async function currentFor(agent, terminal) {
  if (!terminal) return null;
  try {
    const { resolveTerminalSession } = await import("./session-extract.mjs");
    const session = resolveTerminalSession(terminal);
    if (session?.file && !session.machine && existsSync(session.file)) {
      const hit = currentModelFromSession(agent, readTail(session.file));
      if (hit) return hit;
    }
  } catch { /* no session yet: fall back to argv */ }
  try {
    const info = JSON.parse(execFileSync("hc", ["get", terminal, "--json"], { encoding: "utf8", timeout: 3000 }));
    return launchModelFromArgv([...(info.foreground?.argv ?? []), ...(info.argv ?? [])]);
  } catch {
    return null;
  }
}

export async function loadRoster(agent, { terminal = "", home = homedir() } = {}) {
  const piSettings = agent === "pi" ? readJson(`${home}/.pi/agent/settings.json`) : null;
  const piCatalog = agent === "pi" ? readJson(`${home}/.pi/agent/model-catalog.json`) : null;
  const current = await currentFor(agent, terminal);
  return buildModelRoster(agent, {
    piSettings,
    piCatalog,
    current,
    codexVersion: agent === "codex" ? codexVersion(home) : null,
  });
}

const isMain = (() => {
  try {
    return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  const argv = process.argv.slice(2);
  const flag = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : "";
  };
  loadRoster(flag("agent") || "shell", { terminal: flag("terminal") })
    .then((roster) => process.stdout.write(JSON.stringify({ ok: true, roster })))
    .catch((err) => {
      process.stdout.write(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
      process.exit(1);
    });
}
