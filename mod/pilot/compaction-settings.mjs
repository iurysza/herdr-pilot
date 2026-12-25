#!/usr/bin/env node
// Compaction and handoff settings for Pilot. Reads and writes the files Pi's own settings UI uses,
// so an edit in either place shows up in both. Layering and parsing mirror pi-extensions:
// packages/pi-ext/extensions/{compaction-model,handoff}/config.ts.
//
//   node compaction-settings.mjs load [--cwd <dir>]
//   node compaction-settings.mjs save-compaction --json <patch> [--cwd <dir>]
//   node compaction-settings.mjs reset-compaction [--cwd <dir>]
//   node compaction-settings.mjs save-handoff --json <patch> [--cwd <dir>]
//   node compaction-settings.mjs reset-handoff [--cwd <dir>]
//
// Prints one JSON line: { ok, compaction, handoff } or { ok: false, error }.
// A save changes only the fields in the patch. In compaction, null turns off a profile default.

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  COMPACTION_REASONS,
  HANDOFF_DEFAULTS,
  HANDOFF_MODEL_SELECTIONS,
  PI_THINKING,
  buildModelRoster,
} from "./model.js";

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isText = (v) => typeof v === "string" && v.trim().length > 0;
const isPercent = (v) => typeof v === "number" && v >= 10 && v <= 99;

// [{ id, label, description, prompt }]. Must match the presets in pi-extensions: Pi resolves the saved id.
export const COMPACTION_PROMPT_PRESETS = JSON.parse(readFileSync(new URL("./compaction-presets.json", import.meta.url), "utf8"));
const PRESET_IDS = new Set(COMPACTION_PROMPT_PRESETS.map((preset) => preset.id));
const PROMPT_KEYS = ["prompt", "promptFile", "promptPreset"];

// ---- Files ----

export function agentDir(env = process.env, home = homedir()) {
  const dir = env.PI_CODING_AGENT_DIR;
  return dir ? resolve(dir.replace(/^~(?=\/|$)/, home)) : join(home, ".pi", "agent");
}

export const compactionPath = (env = process.env) => env.PI_COMPACTION_MODEL_CONFIG || join(agentDir(env), "pi-compaction-model.json");
export const handoffPath = (env = process.env) => env.PI_HANDOFF_CONFIG || join(agentDir(env), "pi-handoff.json");

// The stored object, or {} when the file is missing or unusable.
function readObject(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// Like readObject, but refuses to continue when a save would overwrite a file it cannot read.
function readForUpdate(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw err;
  }
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* reported below */ }
  if (!isObject(parsed)) throw new Error(`${path} is not a JSON object. Fix it, or use Reset to delete it.`);
  return parsed;
}

function writeObject(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    renameSync(temp, path);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

// ---- Compaction layers ----

// Keys that set the same thing. A value in a later layer replaces the whole group.
const KEY_GROUPS = [
  ["models", "model"],
  ["thinking", "thinkingLevel"],
  ["hardThresholdPercent", "thresholdPercent"],
  PROMPT_KEYS,
];

export function mergeLayers(base, layer) {
  const out = { ...base };
  for (const group of KEY_GROUPS) {
    if (group.some((key) => layer[key] !== undefined)) for (const key of group) delete out[key];
  }
  return { ...out, ...layer };
}

function parseModels(raw) {
  const list = raw.models ?? [{ model: raw.model, thinking: raw.thinking ?? raw.thinkingLevel }];
  if (!Array.isArray(list)) return [];
  return list
    .filter((item) => isObject(item) && isText(item.model))
    .map((item) => ({ model: item.model.trim(), ...(PI_THINKING.includes(item.thinking) ? { thinking: item.thinking } : {}) }));
}

// Lenient, like Pi: a bad field falls back to its own default.
function parseCompaction(raw) {
  const models = parseModels(raw);
  const out = { enabled: models.length > 0 && raw.enabled !== false, models };
  const validReasons = Array.isArray(raw.reasons) && raw.reasons.every((r) => COMPACTION_REASONS.includes(r));
  out.reasons = validReasons ? [...new Set(raw.reasons)] : [...COMPACTION_REASONS];
  const timeout = raw.attemptTimeoutSeconds;
  out.attemptTimeoutSeconds = Number.isFinite(timeout) && timeout > 0 ? timeout : 90;

  const hard = raw.hardThresholdPercent ?? raw.thresholdPercent;
  const background = raw.backgroundThresholdPercent;
  if (isPercent(hard)) out.hardThresholdPercent = hard;
  if (isPercent(background) && !(isPercent(hard) && background >= hard)) out.backgroundThresholdPercent = background;

  const [promptKey, ...conflicting] = PROMPT_KEYS.filter((key) => isText(raw[key]));
  if (promptKey && !conflicting.length && (promptKey !== "promptPreset" || PRESET_IDS.has(raw.promptPreset))) out[promptKey] = raw[promptKey];
  const exit = raw.compactOnExitMinTokens;
  if (typeof exit === "number" && exit > 0) out.compactOnExitMinTokens = exit;
  return out;
}

// What compaction uses, or null when it falls back to the session model.
function resolveActive(section) {
  if (!isObject(section)) return null;
  const { enabled, ...config } = parseCompaction(section);
  return enabled ? config : null;
}

function withOverrides(profile, overrides) {
  if (!Object.keys(overrides).length) return profile;
  // A profile that says `false` stays off until an override says `enabled: true`.
  return mergeLayers(isObject(profile) ? profile : profile === false ? { enabled: false } : {}, overrides);
}

// Profile, then the user's overrides, then the trusted project. Later layers win.
export function layerCompaction(profile, overrides, project) {
  const user = withOverrides(profile, overrides);
  const effective = project === false ? null
    : project === undefined ? resolveActive(user)
      : resolveActive(mergeLayers(isObject(user) ? user : {}, isObject(project) ? project : {}));
  return {
    effective,
    profileDefaults: resolveActive(profile),
    userOverrides: overrides,
    hasProjectOverride: project !== undefined,
    // Profile plus overrides: the values the UI edits, filled in even while the custom model is off.
    editable: parseCompaction(isObject(user) ? user : {}),
  };
}

// Pi's order: the nearest saved decision, then defaultProjectTrust. "ask" counts as untrusted here.
export function isProjectTrusted(cwd, settings, trust) {
  let dir;
  try { dir = realpathSync(cwd); } catch { return false; }
  for (;;) {
    if (typeof trust[dir] === "boolean") return trust[dir];
    const parent = dirname(dir);
    if (parent === dir) return settings.defaultProjectTrust === "always";
    dir = parent;
  }
}

function projectSection(cwd, settings, dir) {
  if (!cwd || !isProjectTrusted(cwd, settings, readObject(join(dir, "trust.json")))) return undefined;
  return readObject(join(cwd, ".pi", "settings.json")).compactionModel;
}

// ---- Validation: a save is strict, so the UI can say what is wrong ----

const compactionRules = {
  enabled: [(v) => typeof v === "boolean", "must be true or false"],
  models: [
    (v) => Array.isArray(v) && v.length > 0 && v.every((m) => isObject(m) && /^[^/\s]+\/\S+$/.test(m.model) && (m.thinking === undefined || PI_THINKING.includes(m.thinking))),
    "must list at least one provider/model, each with a known thinking level",
  ],
  backgroundThresholdPercent: [(v) => v === null || isPercent(v), "must be a number from 10 to 99"],
  hardThresholdPercent: [(v) => v === null || isPercent(v), "must be a number from 10 to 99"],
  compactOnExitMinTokens: [(v) => v === null || (Number.isInteger(v) && v > 0), "must be a positive whole number"],
  reasons: [(v) => Array.isArray(v) && v.length > 0 && v.every((r) => COMPACTION_REASONS.includes(r)), `must use ${COMPACTION_REASONS.join(", ")}`],
  attemptTimeoutSeconds: [(v) => Number.isFinite(v) && v > 0, "must be a positive number"],
  prompt: [(v) => v === null || isText(v), "must not be empty"],
  promptFile: [(v) => v === null || isText(v), "must not be empty"],
  promptPreset: [(v) => v === null || PRESET_IDS.has(v), "must be a known preset id"],
};

const flag = [(v) => typeof v === "boolean", "must be true or false"];
const handoffRules = {
  defaultPlacement: [(v) => v === "split" || v === "tab", "must be split or tab"],
  modelSelection: [(v) => HANDOFF_MODEL_SELECTIONS.includes(v), `must be ${HANDOFF_MODEL_SELECTIONS.join(", ")}`],
  fixedModel: [(v) => v === null || parseFixedModel(v, true) !== undefined, "needs a provider, a model and a known thinking level"],
  includeGitState: flag,
  includeWorkingFiles: flag,
  maxWorkingFiles: [(v) => Number.isInteger(v) && v >= 1 && v <= 50, "must be a whole number from 1 to 50"],
  includeTasks: flag,
  saveArtifact: flag,
};

function checkPatch(patch, rules) {
  if (!isObject(patch)) throw new Error("Settings must be a JSON object.");
  for (const [key, value] of Object.entries(patch)) {
    if (!Object.hasOwn(rules, key)) throw new Error(`Unknown setting: ${key}`);
    const [valid, message] = rules[key];
    if (!valid(value)) throw new Error(`${key} ${message}.`);
  }
}

export function saveCompaction(patch, env = process.env) {
  checkPatch(patch, compactionRules);
  if (PROMPT_KEYS.filter((key) => isText(patch[key])).length > 1) throw new Error("Set only one of prompt, promptFile and promptPreset.");
  const path = compactionPath(env);
  const next = mergeLayers(readForUpdate(path), patch);
  if ("backgroundThresholdPercent" in patch || "hardThresholdPercent" in patch) {
    const profile = readObject(join(agentDir(env), "settings.json")).compactionModel;
    const merged = withOverrides(profile, next);
    const background = merged.backgroundThresholdPercent;
    const hard = merged.hardThresholdPercent ?? merged.thresholdPercent;
    if (isPercent(background) && isPercent(hard) && background >= hard) {
      throw new Error(`Background summary (${background}%) must be below the hard threshold (${hard}%).`);
    }
  }
  writeObject(path, next);
}

// ---- Handoff ----

function parseFixedModel(value, strict = false) {
  if (!isObject(value) || !isText(value.provider) || !isText(value.model)) return undefined;
  const known = PI_THINKING.includes(value.thinking);
  if (strict && value.thinking !== undefined && !known) return undefined;
  return { provider: value.provider.trim(), model: value.model.trim(), ...(known ? { thinking: value.thinking } : {}) };
}

export function parseHandoffConfig(raw) {
  const out = { ...HANDOFF_DEFAULTS };
  for (const key of Object.keys(HANDOFF_DEFAULTS)) {
    if (raw[key] !== undefined && handoffRules[key][0](raw[key])) out[key] = raw[key];
  }
  const fixedModel = parseFixedModel(raw.fixedModel);
  return fixedModel ? { ...out, fixedModel } : out;
}

export const loadHandoffConfig = (env = process.env) => parseHandoffConfig(readObject(handoffPath(env)));

export function saveHandoff(patch, env = process.env) {
  checkPatch(patch, handoffRules);
  const path = handoffPath(env);
  const next = { ...readForUpdate(path), ...patch };
  if (next.fixedModel === null) delete next.fixedModel;
  writeObject(path, next);
}

// ---- Load ----

export function loadSettings({ cwd = "", env = process.env } = {}) {
  const dir = agentDir(env);
  const settings = readObject(join(dir, "settings.json"));
  const handoffOverrides = readObject(handoffPath(env));
  const roster = buildModelRoster("pi", { piSettings: settings, piCatalog: readObject(join(dir, "model-catalog.json")) });
  return {
    ok: true,
    compaction: {
      ...layerCompaction(settings.compactionModel, readObject(compactionPath(env)), projectSection(cwd, settings, dir)),
      overridePath: compactionPath(env),
      presets: COMPACTION_PROMPT_PRESETS,
      models: roster.entries.map(({ label, provider, model, tier }) => ({ label, provider, model, tier })),
    },
    handoff: {
      effective: parseHandoffConfig(handoffOverrides),
      userOverrides: handoffOverrides,
      overridePath: handoffPath(env),
    },
  };
}

// ---- CLI ----

const COMMANDS = {
  load: () => {},
  "save-compaction": (patch) => saveCompaction(patch()),
  "reset-compaction": () => rmSync(compactionPath(), { force: true }),
  "save-handoff": (patch) => saveHandoff(patch()),
  "reset-handoff": () => rmSync(handoffPath(), { force: true }),
};

const isMain = (() => {
  try {
    return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  const [command, ...rest] = process.argv.slice(2);
  const option = (name) => {
    const i = rest.indexOf(`--${name}`);
    return i >= 0 ? rest[i + 1] ?? "" : "";
  };
  if (!Object.hasOwn(COMMANDS, command ?? "")) {
    process.stderr.write(`Usage: compaction-settings.mjs <${Object.keys(COMMANDS).join("|")}> [--json <patch>] [--cwd <dir>]\n`);
    process.exit(2);
  }
  try {
    COMMANDS[command](() => {
      try {
        return JSON.parse(option("json"));
      } catch {
        throw new Error("--json must be valid JSON.");
      }
    });
    process.stdout.write(JSON.stringify(loadSettings({ cwd: option("cwd") })));
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
    process.exitCode = 1;
  }
}
