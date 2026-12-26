#!/usr/bin/env node
// Unit checks for Pilot (model.js + session-extract.mjs + session-index.mjs).
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const { appendFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } = require("node:fs");
const { registerHooks } = require("node:module");
const net = require("node:net");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Runs the shell launchers from model.js against a fake `cc` and `hc` that log their argv.
// macOS is slow to start each new executable, so every fake is a symlink to one script and the checks share it.
function launcherSandbox() {
  const root = mkdtempSync(join(tmpdir(), "pilot-launch-"));
  const cache = join(root, "cache");
  const source = join(root, "terminal-send.c");
  const log = join(root, "calls.log");
  const fake = join(root, "fake");
  writeFileSync(source, "");
  // `cc -O2 -o <out> <src>` installs the fake as the compiled sender.
  writeFileSync(fake, `#!/bin/sh
{ printf '%s\\n' "\${0##*/}" "$@"; echo --end--; } >> "${log}"
case "$0" in */cc) [ -z "$CC_FAILS" ] && ln -s "${fake}" "$3";; esac
`, { mode: 0o755 });
  symlinkSync(fake, join(root, "cc"));
  symlinkSync(fake, join(root, "hc"));
  const calls = (name) => (existsSync(log) ? readFileSync(log, "utf8") : "")
    .split("--end--\n").slice(0, -1).map((c) => c.split("\n").slice(0, -1))
    .filter((c) => c[0] === name).map((c) => c.slice(1));
  return {
    source,
    calls,
    reset: () => {
      rmSync(cache, { recursive: true, force: true });
      rmSync(log, { force: true });
    },
    run: (spec, { ccFails = false } = {}) => {
      const env = { ...process.env, PATH: `${root}:/usr/bin:/bin`, XDG_CACHE_HOME: cache, CC_FAILS: ccFails ? "1" : "" };
      const r = spawnSync(spec.command, spec.args, { encoding: "utf8", timeout: 10000, env });
      assert.equal(r.status, 0, r.stderr);
    },
    // The launchers deliver in the background.
    waitForCalls: (name, n) => {
      const deadline = Date.now() + 10000;
      while (calls(name).length < n && Date.now() < deadline) sleepSync(10);
      return calls(name);
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

// Loads the real main.js view with recording stand-ins for the Herdr host modules.
// Each element keeps its builder calls as [method, ...args].
async function loadPilotView() {
  globalThis.__recordElement = () => {
    const calls = [];
    const el = new Proxy({}, {
      get: (_, name) => {
        if (name === "calls") return calls;
        if (typeof name !== "string" || name === "then") return undefined;
        return (...args) => {
          if (name !== "when") calls.push([name, ...args]);
          else if (args[0]) args[1](el);
          return el;
        };
      },
    });
    return el;
  };
  const constants = (names, value) => names.map((n) => `export const ${n} = () => (${value});`).join("\n");
  const host = {
    "gpui-kit": "export class View {}\nconst e = globalThis.__recordElement;\nexport { e as div, e as image, e as svg };",
    "gpui-base": `const e = globalThis.__recordElement;\nconst c = { new: e, markdown: e };\nexport { e as h_flex, e as v_flex, c as Input, c as InputState, c as ScrollHandle, c as Popup, c as Textarea, c as TextareaState, c as TextView };`,
    herdr: [
      constants(["agents", "keys", "panes", "spaces", "terminals"], "[]"),
      constants(["settings", "props", "shared"], "{}"),
      constants(["focused", "window"], "null"),
      constants(["checking"], "true"),
      constants(["theme"], 'new Proxy({}, { get: () => "#000000" })'),
      ...["exec", "hc", "home", "appHome", "readTextFile", "writeTextFile", "run", "notify", "closeOverlay", "nextCommand"]
        .map((n) => `export const ${n} = () => { throw new Error("unexpected host call: ${n}"); };`),
    ].join("\n"),
  };
  const hooks = registerHooks({
    resolve: (spec, ctx, next) => (host[spec] ? { url: `host:${spec}`, shortCircuit: true } : next(spec, ctx)),
    load: (url, ctx, next) => (url.startsWith("host:") ? { format: "module", source: host[url.slice(5)], shortCircuit: true } : next(url, ctx)),
  });
  try {
    const { default: Pilot } = await import("./main.js");
    const view = new Pilot();
    view.init({}, { focus_handle: () => ({ focus() {} }), bind_keys(keys) { view.bindings = keys; }, notify() {} });
    return view;
  } finally {
    hooks.deregister();
  }
}

async function main() {
  const model = await import("./model.js");
  const extract = await import("./session-extract.mjs");
  const index = await import("./session-index.mjs");

  let passed = 0;
  const test = (name, fn) => {
    fn();
    passed++;
    console.log(`  ok  ${name}`);
  };
  const testAsync = async (name, fn) => {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  };

  console.log("pilot checks:");

  test("detectAgent identifies all 6 harnesses and shell fallback", () => {
    assert.equal(model.detectAgent({ labels: { "pi.session.file": "/tmp/a.jsonl" } }), "pi");
    assert.equal(model.detectAgent({ status: { app: "claude-code" } }), "claude");
    assert.equal(model.detectAgent({ foreground: { argv: ["codex"] } }), "codex");
    assert.equal(model.detectAgent({ foreground: { argv: ["agy", "--resume", "abc"] } }), "agy");
    assert.equal(model.detectAgent({ foreground: { argv: ["cursor-agent"] } }), "cursor");
    assert.equal(model.detectAgent({ foreground: { argv: ["opencode"] } }), "opencode");
    assert.equal(model.detectAgent({ foreground: { argv: ["-zsh"] } }), "shell");
  });

  const compactionRows = (agent, opts) => model.groupItems(model.buildHomeSections(agent, opts), ["s", "c"]);

  test("Session holds four rows and Compaction holds the rest", () => {
    const keys = (rows) => rows.map((r) => r.key).join("");
    assert.equal(keys(model.groupItems(model.buildHomeSections("pi"), ["s"])), "sncq");
    const pi = compactionRows("pi");
    assert.equal(keys(pi), "chpsod");
    assert.deepEqual(model.menuChordHit(pi, "C", { shift: true }).row.action, { type: "stage", text: "/compact " });
    assert.equal(model.menuChordHit(pi, "p").row.action.text, "/compact-model prepare");
    assert.equal(model.menuChordHit(pi, "s").row.action.text, "/compact-model");
    assert.deepEqual(pi.slice(4).map((r) => r.initialTab), ["compaction", "handoff"]);
    const claude = compactionRows("claude");
    assert.equal(model.menuChordHit(claude, "C", { shift: true }), null);
    assert.deepEqual(claude.filter((r) => r.description === "Pi only" && r.disabled).map((r) => r.key), ["p", "s"]);
    assert.ok(compactionRows("shell")[0].disabled, "nothing to compact in a shell");
  });

  test("handoff row follows the saved default placement and is off for shell and remote", () => {
    const find = (sections) => model.groupItems(sections, ["s", "c"]).find((r) => r.kind === "handoff");
    const swapped = find(model.buildHomeSections("pi", { defaultPlacement: model.handoffPlacementFrom('{"defaultPlacement":"tab"}') }));
    assert.deepEqual([swapped.placement, swapped.shiftPlacement, swapped.description], ["tab", "split", "tab; ⇧ split"]);
    for (const text of ["", "null", '{"defaultPlacement":"window"}']) assert.equal(model.handoffPlacementFrom(text), "split");
    const row = find(model.buildHomeSections("pi"));
    assert.ok(row, "handoff row exists");
    assert.equal(row.key, "h");
    assert.equal(row.placement, "split");
    assert.equal(row.shiftPlacement, "tab");
    assert.ok(find(model.buildHomeSections("shell")).disabled);
    assert.ok(find(model.buildHomeSections("pi", { machine: "work" })).disabled);
    assert.deepEqual(model.menuChordHit([row], "H", { shift: true }), { row, placement: "tab" });
    assert.deepEqual(model.menuChordHit([row], "h"), { row, placement: "split" });
  });

  test("handoff normalizes turns per harness and keeps edited files", () => {
    const pi = [
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "fix bug" }] } }),
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }, { type: "toolCall", name: "edit", arguments: { path: "/r/a.js" } }] } }),
      JSON.stringify({ type: "message", message: { role: "toolResult", content: [{ type: "text", text: "huge output" }] } }),
    ].join("\n");
    const t = model.normalizeTurns("pi", pi);
    assert.deepEqual(t.map((x) => x.role), ["user", "assistant"]);
    assert.ok(!JSON.stringify(t).includes("huge output"), "tool output dropped");
    assert.deepEqual(model.workingFiles(t), ["/r/a.js"]);
    const codex = [
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions\nnoise" }] } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "real ask" }] } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] } }),
    ].join("\n");
    assert.deepEqual(model.normalizeTurns("codex", codex).map((x) => x.text), ["real ask", "ok"]);
  });

  test("handoff redacts each secret shape and keeps the text around it", () => {
    const jwt = `eyJ${"a".repeat(12)}.eyJ${"b".repeat(12)}.${"c".repeat(12)}`;
    const googleKey = `AIza${"0".repeat(35)}`;
    for (const [input, secret] of [
      ["api_key=plainvalue123", "plainvalue123"],
      ['{"api_key": "jsonsecret99"}', "jsonsecret99"],
      ["password: hunter22", "hunter22"],
      ["key sk-" + "a".repeat(24), "sk-aaaa"],
      ["pat ghp_" + "a".repeat(36), "ghp_aaaa"],
      [`google ${googleKey}`, googleKey],
      [`jwt ${jwt}`, jwt],
      ["Authorization: Bearer shortToken12", "shortToken12"],
      ["postgres://app:dbpass99@db.local/prod", "dbpass99"],
    ]) {
      const out = model.redact(`before ${input} after`);
      assert.ok(!out.includes(secret), `${input} -> ${out}`);
      assert.match(out, /^before .*\[REDACTED\].* after$/);
    }
  });

  test("parseGitPorcelain splits staged, modified and untracked files", () => {
    assert.deepEqual(model.parseGitPorcelain("M  a.js\n M b.js\n?? c.js\n", "main\n"), {
      branch: "main", staged: ["a.js"], modified: ["b.js"], untracked: ["c.js"],
    });
  });

  test("handoff prompt stays under the cap and keeps newest turns", () => {
    const turns = Array.from({ length: 200 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: `turn ${i} ` + "x".repeat(400), files: [] }));
    const p = model.buildHandoffPrompt({ goal: "", source: "pi", turns, git: null, workingFiles: [], artifactPath: "/tmp/h.md" });
    assert.ok(Buffer.byteLength(p) <= model.HANDOFF_PROMPT_CAP, `prompt ${Buffer.byteLength(p)} bytes`);
    assert.ok(p.includes("turn 199"));
    assert.ok(!p.includes("turn 0 "));
    assert.ok(p.includes("earlier turns omitted"));
    assert.ok(p.includes("/tmp/h.md"));
    assert.ok(p.includes(model.DEFAULT_HANDOFF_GOAL));
  });

  test("handoff argv pre-sets folder trust for every handoff target", () => {
    const expected = {
      pi: ["pi", "--approve", "--", "P"],
      claude: ["claude", "--", "P"],
      codex: ["codex", "-c", 'projects."/a b/c".trust_level="trusted"', "--", "P"],
      agy: ["agy", "--settings", '{"trustedWorkspaces":["/a b/c"]}', "-i", "P"],
      cursor: ["agent", "--trust", "--", "P"],
      opencode: ["opencode", "--prompt", "P"],
    };
    assert.deepEqual(Object.fromEntries(model.HANDOFF_TARGETS.map((id) => [id, model.handoffArgv(id, "/a b/c", "P")])), expected);
  });

  test("harness adapters format skill syntax per harness", () => {
    assert.equal(model.adapterFor("pi").skillText("pr-review"), "/skill:pr-review ");
    assert.equal(model.adapterFor("codex").skillText("pr-review"), "$pr-review ");
    assert.equal(model.adapterFor("claude").skillText("pr-review"), "/pr-review ");
    assert.equal(model.adapterFor("agy").skillText("pr-review"), "/pr-review ");
    assert.equal(model.adapterFor("opencode").skillText("pr-review"), "/pr-review ");
    assert.equal(model.adapterFor("cursor").skillText("pr-review"), "/pr-review ");
  });

  test("parseSkillFrontmatter handles quotes, folded blocks, and metadata.category", () => {
    const md = [
      "---",
      "name: pr-review",
      'description: "Reviews GitHub pull requests end to end."',
      "metadata:",
      "  category: review-verification",
      "---",
      "# PR Review",
      "First line of body.",
    ].join("\n");
    const parsed = model.parseSkillFrontmatter(md);
    assert.equal(parsed.name, "pr-review");
    assert.equal(parsed.description, "Reviews GitHub pull requests end to end.");
    assert.equal(parsed.category, "review-verification");
    assert.match(parsed.body, /First line of body/);

    const folded = [
      "---",
      "name: multi",
      "description: >",
      "  Line one",
      "  line two",
      "---",
      "Body",
    ].join("\n");
    assert.equal(model.parseSkillFrontmatter(folded).description, "Line one line two");
  });

  test("filterSkills scores prefix > substring > subsequence and filters by category", () => {
    const skills = [
      { name: "expr-tools", description: "Expressions", categoryId: "development", categoryLabel: "Development", categoryOrder: 2, scope: "global" },
      { name: "writing", description: "Plain English", categoryId: "writing-style", categoryLabel: "Writing & voice", categoryOrder: 0, scope: "global" },
      { name: "pr-review", description: "GitHub PR review", categoryId: "review-verification", categoryLabel: "Review & verification", categoryOrder: 3, scope: "global" },
      { name: "plannotator-review", description: "Browser diff review", categoryId: "review-verification", categoryLabel: "Review & verification", categoryOrder: 3, scope: "project" },
    ];
    assert.deepEqual(
      model.filterSkills(skills, "pr").map((s) => s.name),
      ["pr-review", "expr-tools", "plannotator-review"],
    );
    assert.deepEqual(
      model.filterSkills(skills, "", "writing-style").map((s) => s.name),
      ["writing"],
    );
  });

  test("layoutStrip centers active category pill and clamps at both ends", () => {
    // 6 pills of 100px each, 10px gap => totalW = 650, viewport = 300 => maxLeft = 350
    const widths = [100, 100, 100, 100, 100, 100];
    // First item clamps to 0
    assert.equal(model.layoutStrip(widths, 0, 300, 10).left, 0);
    // Middle item (index 2: x=220, center=270) => ideal = 270 - 150 = 120
    const mid = model.layoutStrip(widths, 2, 300, 10);
    assert.equal(mid.left, 120);
    assert.ok(mid.positions[2].x - mid.left >= 0 && mid.positions[2].x + mid.positions[2].w - mid.left <= 300);
    // Last item (index 5: x=550, right=650) clamps to maxLeft=350 so full pill stays visible
    const last = model.layoutStrip(widths, 5, 300, 10);
    assert.equal(last.left, 350);
    assert.equal(last.positions[5].x + last.positions[5].w - last.left, 300);
    // Fits within viewport => no scroll
    assert.equal(model.layoutStrip([80, 80], 1, 300, 10).left, 0);
  });

  test("parsePlannotatorOutput respects dismissed, bare approved, annotated, and approval-with-notes", () => {
    assert.deepEqual(model.parsePlannotatorOutput(""), { shouldSend: false, decision: "dismissed", message: "" });
    assert.deepEqual(
      model.parsePlannotatorOutput(JSON.stringify({ decision: "dismissed", message: "ignored" })),
      { shouldSend: false, decision: "dismissed", message: "" },
    );
    assert.deepEqual(
      model.parsePlannotatorOutput(JSON.stringify({ decision: "approved", message: "" })),
      { shouldSend: false, decision: "approved", message: "" },
    );
    assert.deepEqual(
      model.parsePlannotatorOutput(JSON.stringify({ decision: "approved", feedback: "Keep this naming." })),
      { shouldSend: true, decision: "approved", message: "Keep this naming." },
    );
    assert.deepEqual(
      model.parsePlannotatorOutput(JSON.stringify({ decision: "annotated", message: "Fix line 12." })),
      { shouldSend: true, decision: "annotated", message: "Fix line 12." },
    );
    assert.deepEqual(
      model.parsePlannotatorOutput("Review session closed without feedback."),
      { shouldSend: false, decision: "dismissed", message: "" },
    );
  });

  test("extractLastAssistantText supports all 6 harness transcript formats", () => {
    // Pi
    const piRaw = [
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "first" }] } }),
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "latest pi" }] } }),
    ].join("\n");
    assert.equal(model.extractLastAssistantText(piRaw), "latest pi");

    // Antigravity CLI
    const agyRaw = [
      JSON.stringify({ type: "USER_INPUT", content: "hi" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", content: "latest agy" }),
    ].join("\n");
    assert.equal(model.extractLastAssistantText(agyRaw), "latest agy");

    // Claude Code (ignores sidechain)
    const claudeRaw = [
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "latest claude" }] } }),
      JSON.stringify({ type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "sidechain" }] } }),
    ].join("\n");
    assert.equal(model.extractLastAssistantText(claudeRaw), "latest claude");

    // Codex
    const codexRaw = [
      JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "latest codex" } }),
    ].join("\n");
    assert.equal(model.extractLastAssistantText(codexRaw), "latest codex");

    // Cursor
    const cursorRaw = [
      JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text: "latest cursor" }] } }),
    ].join("\n");
    assert.equal(model.extractLastAssistantText(cursorRaw), "latest cursor");

    // OpenCode
    const ocRaw = [
      JSON.stringify({ oc_type: "user", ts: 1, data: { text: "q" } }),
      JSON.stringify({ oc_type: "assistant", ts: 2, data: {} }),
      JSON.stringify({ oc_type: "part", ts: 3, data: { type: "text", text: "part 1" } }),
      JSON.stringify({ oc_type: "part", ts: 4, data: { type: "text", text: "part 2" } }),
    ].join("\n");
    assert.equal(model.extractLastAssistantText(ocRaw), "part 1\npart 2");
  });

  test("scanSkills prioritizes project skills over global and dedupes by name", () => {
    const root = mkdtempSync(join(tmpdir(), "herdr-leader-test-"));
    try {
      const fakeHome = join(root, "home");
      const fakeCwd = join(root, "repo");
      mkdirSync(join(fakeHome, ".claude", "skills", "shared"), { recursive: true });
      mkdirSync(join(fakeCwd, ".claude", "skills", "shared"), { recursive: true });
      mkdirSync(join(fakeHome, ".agents", "skills", "only-global"), { recursive: true });

      writeFileSync(join(fakeHome, ".claude", "skills", "shared", "SKILL.md"), "---\nname: shared\ndescription: global copy\n---\n");
      writeFileSync(join(fakeCwd, ".claude", "skills", "shared", "SKILL.md"), "---\nname: shared\ndescription: project copy\nmetadata:\n  category: development\n---\n");
      writeFileSync(join(fakeHome, ".agents", "skills", "only-global", "SKILL.md"), "---\nname: only-global\ndescription: extra\n---\n");

      const found = extract.scanSkills("claude", fakeCwd, fakeHome);
      assert.equal(found.length, 2);
      const shared = found.find((s) => s.name === "shared");
      assert.equal(shared.scope, "project");
      assert.equal(shared.description, "project copy");
      assert.equal(shared.categoryId, "development");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("buildHomeSections maps k to Skills, reserves h/j/l, and has unique sibling keys", () => {
    const reserved = new Set(["h", "j", "l"]);
    const checkItems = (items, path) => {
      const seen = new Set();
      for (const item of items) {
        // Handoff takes `h` as in Pi's leader menu; Left and Esc still go back.
        if (item.kind !== "handoff") assert.ok(!reserved.has(item.key), `${path}: key '${item.key}' collides with Vim h/j/l`);
        if (path !== "root") assert.notEqual(item.key, "k", `${path}: submenu key 'k' collides with Vim k`);
        assert.ok(!seen.has(item.key), `${path}: duplicate key '${item.key}'`);
        seen.add(item.key);
        if (item.kind === "group") checkItems(item.items, `${path}/${item.label}`);
      }
    };
    const rootItems = model.buildHomeSections("pi").flatMap((s) => s.items);
    assert.equal(rootItems.find((i) => i.label === "Skills")?.key, "k");
    checkItems(rootItems, "root");
  });

  test("parseEditorCommand splits flags and quoted paths", () => {
    assert.deepEqual(model.parseEditorCommand("/opt/homebrew/bin/nvim"), ["/opt/homebrew/bin/nvim"]);
    assert.deepEqual(model.parseEditorCommand("nvim -u NONE"), ["nvim", "-u", "NONE"]);
    assert.deepEqual(model.parseEditorCommand('"/Applications/My Editor/bin" --wait'), ["/Applications/My Editor/bin", "--wait"]);
    assert.deepEqual(model.parseEditorCommand(""), []);
  });

  test("isTerminalEditor distinguishes terminal editors from GUI editors like VS Code", () => {
    assert.equal(model.isTerminalEditor(["/opt/homebrew/bin/nvim"]), true);
    assert.equal(model.isTerminalEditor(["vim", "-u", "NONE"]), true);
    assert.equal(model.isTerminalEditor(["hx"]), true);
    assert.equal(model.isTerminalEditor(["emacs", "-nw"]), true);
    assert.equal(model.isTerminalEditor(["code"]), false);
    assert.equal(model.isTerminalEditor(["code", "--wait"]), false);
    assert.equal(model.isTerminalEditor(["cursor"]), false);
    assert.equal(model.isTerminalEditor(["zed"]), false);
    assert.equal(model.isTerminalEditor(["open", "-a", "Visual Studio Code", "--"]), false);
  });

  test("resumeArgv builds the right CLI invocation for all 6 harnesses", () => {
    assert.deepEqual(model.resumeArgv({ agent: "agy", id: "abc" }), ["agy", "--resume", "abc"]);
    assert.deepEqual(model.resumeArgv({ agent: "claude", id: "abc" }), ["claude", "--resume", "abc"]);
    assert.deepEqual(model.resumeArgv({ agent: "codex", id: "abc" }), ["codex", "resume", "abc"]);
    assert.deepEqual(model.resumeArgv({ agent: "pi", id: "abc", file: "/tmp/s.jsonl" }), ["pi", "--session", "/tmp/s.jsonl"]);
    assert.deepEqual(model.resumeArgv({ agent: "opencode", id: "abc" }), ["opencode", "-s", "abc"]);
    assert.deepEqual(model.resumeArgv({ agent: "cursor", id: "abc" }), ["agent", "--resume", "abc"]);
  });

  test("buildFtsQuery escapes special characters into safe prefix tokens", () => {
    assert.equal(model.buildFtsQuery("leader key"), '"leader"* "key"*');
    assert.equal(model.buildFtsQuery('foo-bar "quoted" (a:b)'), '"foo-bar"* "quoted"* "ab"*');
    assert.equal(model.buildFtsQuery("   "), "");
  });

  test("extractSnippet centers the match and splitHighlightSegments isolates it", () => {
    const snip = model.extractSnippet("Earlier we discussed plannotator integration in Herdr", "plannotator", 12);
    assert.equal(snip, "…e discussed «plannotator» integration…");
    assert.deepEqual(model.splitHighlightSegments(snip), [
      { text: "…e discussed ", hit: false },
      { text: "plannotator", hit: true },
      { text: " integration…", hit: false },
    ]);
  });

  test("session-index incrementally indexes, skips unchanged, re-indexes edits, and runs FTS5 search", () => {
    const root = mkdtempSync(join(tmpdir(), "herdr-leader-idx-"));
    try {
      const fakeHome = join(root, "home");
      const dbPath = join(root, "sessions.sqlite");
      const piDir = join(fakeHome, ".pi", "agent", "sessions", "--Users-me-repo--");
      const clDir = join(fakeHome, ".claude", "projects", "-Users-me-repo");
      mkdirSync(piDir, { recursive: true });
      mkdirSync(clDir, { recursive: true });

      const piFile = join(piDir, "2026-11-29T10-00-00-000Z_pi-1.jsonl");
      writeFileSync(piFile, [
        JSON.stringify({ type: "session", id: "pi-1", cwd: "/Users/me/repo" }),
        JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "Fix the espresso grinder alignment" }] } }),
        JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Aligned burr carrier cleanly." }] } }),
      ].join("\n"));

      const clFile = join(clDir, "cl-1.jsonl");
      writeFileSync(clFile, [
        JSON.stringify({ type: "user", cwd: "/Users/me/other", message: { content: "Debug plannotator overlay focus" } }),
        JSON.stringify({ type: "assistant", cwd: "/Users/me/other", message: { content: [{ type: "text", text: "Routed Esc through leader.back" }] } }),
      ].join("\n"));

      const db = index.openIndexDb(dbPath);
      try {
        const s1 = index.syncIndex(db, { home: fakeHome });
        assert.equal(s1.indexed, 2);
        assert.equal(s1.skipped, 0);

        // Second sync skips both untouched files
        const s2 = index.syncIndex(db, { home: fakeHome });
        assert.equal(s2.indexed, 0);
        assert.equal(s2.skipped, 2);

        // Full-text search matches across both harnesses with highlighted snippets
        const hits = index.querySearchSessions(db, "espresso", { agent: "all" });
        assert.equal(hits.sessions.length, 1);
        assert.equal(hits.sessions[0].agent, "pi");
        assert.match(hits.sessions[0].snippet, /«espresso»/i);
        assert.equal(hits.matchMode, "fts_and");

        const clHits = index.querySearchSessions(db, "leader.back", { agent: "claude" });
        assert.equal(clHits.sessions.length, 1);
        assert.equal(clHits.sessions[0].id, "cl-1");

        // Folder scoping restricts results
        assert.deepEqual(index.queryListSessions(db, { cwd: "/Users/me/repo" }).sessions.map((s) => s.id), ["pi-1"]);
        assert.equal(index.queryListSessions(db, {}).sessions.length, 2);

        // An edited file is re-indexed alone, and rows that cascade from its session survive.
        // The Go binary owns session_tags in this shared database.
        const key = `pi:${piFile}`;
        db.exec("CREATE TABLE session_tags (session_key TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE, k TEXT NOT NULL, v TEXT NOT NULL)");
        db.prepare("INSERT INTO session_tags VALUES (?, 'project', 'demo')").run(key);
        appendFileSync(piFile, "\n" + JSON.stringify({ type: "message", message: { role: "user", content: "Now calibrate the portafilter" } }));
        const s3 = index.syncIndex(db, { home: fakeHome });
        assert.equal(s3.indexed, 1);
        assert.equal(s3.skipped, 1);
        assert.deepEqual(index.querySearchSessions(db, "portafilter").sessions.map((s) => s.key), [key]);
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM session_tags WHERE session_key = ?").get(key).n, 1);
      } finally {
        db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("stripLeadingTitle, previewOfBody, and splitMarkdownBlocks keep Markdown fences intact", () => {
    const raw = "# Git worktrees\n\nUse this layout:\n\n```text\n~/dev/worktrees/<repo>/<wt>\n```\n\n## Rules\n\n- Keep clean\n- Verify paths\n";
    const stripped = model.stripLeadingTitle(raw, "git-worktrees");
    assert.ok(stripped.startsWith("Use this layout:"), "drops duplicate H1 matching skill name");
    assert.equal(model.stripLeadingTitle("# Something Else\n\nBody", "git-worktrees"), "# Something Else\n\nBody");

    const cut = model.previewOfBody("Intro\n\n```sh\necho 1\necho 2\necho 3\n```", 4, 200);
    const fenceCount = (cut.match(/```/g) || []).length;
    assert.equal(fenceCount % 2, 0, "closes truncated code fences cleanly");

    const blocks = model.splitMarkdownBlocks(stripped);
    assert.equal(blocks.length, 4);
    assert.equal(blocks[0], "Use this layout:");
    assert.ok(blocks[1].startsWith("```text") && blocks[1].endsWith("```"));
    assert.equal(blocks[2], "## Rules");
    assert.ok(blocks[3].startsWith("- Keep clean"));
  });

  test("parseSkillFrontmatter, skillNameFromPath, extractPromptSkillNames, and skill_uses counts", () => {
    const uo = model.parseSkillFrontmatter("---\nname: bro\ndisable-model-invocation: true\n---\n# Bro\n");
    assert.equal(uo.userOnly, true);
    const auto = model.parseSkillFrontmatter("---\nname: writing\n---\n# Writing\n");
    assert.equal(auto.userOnly, false);

    assert.equal(model.skillNameFromPath('"/Users/me/.agents/skills/better-ui/SKILL.md"'), "better-ui");
    assert.equal(model.skillNameFromPath("https://example.com/skills/bro/SKILL.md"), null);

    assert.deepEqual(
      model.extractPromptSkillNames('<skill name="writing" location="/x/SKILL.md">body</skill>', "pi"),
      ["writing"],
    );
    assert.deepEqual(model.extractPromptSkillNames("/skill:git-worktrees fix branch", "pi"), ["git-worktrees"]);
    assert.deepEqual(model.extractPromptSkillNames("$adr record decision", "codex"), ["adr"]);
    assert.deepEqual(model.extractPromptSkillNames("/clear", "claude"), []);

    const root = mkdtempSync(join(tmpdir(), "pilot-skills-usage-"));
    try {
      const piDir = join(root, ".pi", "agent", "sessions", "--Users-me-repo--");
      const clDir = join(root, ".claude", "projects", "-Users-me-repo");
      mkdirSync(piDir, { recursive: true });
      mkdirSync(clDir, { recursive: true });

      writeFileSync(join(piDir, "s1.jsonl"), [
        JSON.stringify({ type: "session", id: "pi-1", cwd: "/Users/me/repo" }),
        JSON.stringify({ type: "message", message: { role: "user", content: "/skill:bro rewrite this" } }),
        JSON.stringify({ type: "message", message: { role: "assistant", content: [
          { type: "toolCall", name: "read", arguments: { path: "/Users/me/.agents/skills/writing/SKILL.md" } },
          { type: "toolCall", name: "read", arguments: { path: "/Users/me/.agents/skills/writing/SKILL.md" } },
          { type: "toolCall", name: "write", arguments: { path: "/Users/me/.agents/skills/ignored-edit/SKILL.md" } },
        ] } }),
      ].join("\n"));

      writeFileSync(join(clDir, "cl-1.jsonl"), [
        JSON.stringify({ type: "assistant", cwd: "/Users/me/repo", message: { content: [
          { type: "tool_use", name: "Skill", input: { skill: "writing" } },
          { type: "tool_use", name: "Read", input: { file_path: "/Users/me/.claude/skills/git-worktrees/SKILL.md" } },
        ] } }),
      ].join("\n"));

      const db = index.openIndexDb(join(root, "idx.sqlite"));
      try {
        index.syncIndex(db, { home: root, agent: "all" });
        const { counts } = index.querySkillCounts(db);
        assert.equal(counts.writing.total, 2);
        assert.equal(counts.writing.userTotal, 0);
        assert.equal(counts.writing.agentTotal, 2);
        assert.deepEqual(counts.writing.byAgent, { pi: 1, claude: 1 });
        assert.ok(counts.writing.lastUsedAt > 0);
        assert.equal(counts.bro.total, 1);
        assert.equal(counts.bro.userTotal, 1);
        assert.equal(counts.bro.agentTotal, 0);
        assert.deepEqual(counts.bro.byAgent, { pi: 1 });
        assert.equal(counts["git-worktrees"].total, 1);
        assert.equal(counts["git-worktrees"].agentTotal, 1);
        assert.equal(counts["ignored-edit"], undefined, "write tool on SKILL.md does not count as activation");
      } finally {
        db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("parseTerminalAddress and sortSkills order by uses, recency, name, and category", () => {
    assert.deepEqual(model.parseTerminalAddress("jetson-nano/t101"), {
      machine: "jetson-nano",
      localId: "t101",
      address: "jetson-nano/t101",
    });
    assert.deepEqual(model.parseTerminalAddress("t101"), {
      machine: null,
      localId: "t101",
      address: "t101",
    });

    const skills = [
      { name: "zeta", categoryOrder: 0, scope: "global", userOnly: false },
      { name: "alpha", categoryOrder: 2, scope: "global", userOnly: true },
      { name: "beta", categoryOrder: 1, scope: "global", userOnly: false },
    ];
    const usage = {
      zeta: { total: 1, lastUsedAt: 300, byAgent: { pi: 1 } },
      alpha: { total: 10, lastUsedAt: 100, byAgent: { pi: 2 } },
      beta: { total: 5, lastUsedAt: 200, byAgent: { pi: 5 } },
    };
    assert.deepEqual(model.sortSkills(skills, "category", usage, "pi").map((s) => s.name), ["zeta", "beta", "alpha"]);
    assert.deepEqual(model.sortSkills(skills, "uses", usage, "pi").map((s) => s.name), ["beta", "alpha", "zeta"]);
    assert.deepEqual(model.sortSkills(skills, "recent", usage, "pi").map((s) => s.name), ["zeta", "beta", "alpha"]);
    assert.deepEqual(model.sortSkills(skills, "name", usage, "pi").map((s) => s.name), ["alpha", "beta", "zeta"]);
    assert.deepEqual(model.filterSkills(skills, "", "all", "uses", usage, "pi", true).map((s) => s.name), ["alpha"]);
  });

  test("resolveTerminalDimensions falls back to 0x0 for unknown or invalid sizes", () => {
    const terms = [
      { address: "t1", cols: 132, rows: 40 },
      { address: "work/t2", cols: 0, rows: -1 },
    ];
    assert.deepEqual(model.resolveTerminalDimensions(terms, "t1"), { cols: 132, rows: 40 });
    assert.deepEqual(model.resolveTerminalDimensions(terms, "work/t2"), { cols: 0, rows: 0 });
    assert.deepEqual(model.resolveTerminalDimensions(terms, "missing"), { cols: 0, rows: 0 });
  });

  const box = launcherSandbox();
  const testLauncher = (name, fn) => test(name, () => {
    box.reset();
    fn();
  });

  testLauncher("fast send launcher passes text and flags to the compiled sender unchanged", () => {
    const text = `/skill:writing it's "$HOME"; $(x) `;
    const sentWith = (opts, nth) => {
      box.run(model.buildFastSendExec(box.source, "t1", text, opts));
      return box.waitForCalls("terminal-send", nth)[nth - 1];
    };
    const argv = (cols, rows, ...flags) => ["--terminal", "t1", "--text", text, "--cols", cols, "--rows", rows, ...flags, "--fallback"];
    assert.deepEqual(sentWith({ cols: 132, rows: 40 }, 1), argv("132", "40", "--submit"));
    assert.deepEqual(sentWith({ submit: false, prepend: true, cursorEnd: true }, 2), argv("0", "0", "--no-submit", "--prepend", "--cursor-end"));
    assert.deepEqual(sentWith({ cols: 120, rows: 36, prepend: true, cursorEnd: true }, 3), argv("120", "36", "--submit", "--prepend"));
  });

  testLauncher("fast send launcher without a compiler submits through hc send and never submits staged text", () => {
    box.run(model.buildFastSendExec(box.source, "t1", "staged", { submit: false }), { ccFails: true });
    box.run(model.buildFastSendExec(box.source, "t1", "submitted"), { ccFails: true });
    box.waitForCalls("hc", 1);
    sleepSync(100); // a wrongly submitted staged text would also be in flight
    assert.deepEqual(box.calls("hc"), [["send", "t1", "submitted"]]);
    assert.deepEqual(box.calls("terminal-send"), []);
  });

  testLauncher("fast send warmup compiles once and again only when the source is newer", () => {
    const compilesAfterWarmup = (sourceAgeMs) => {
      const at = new Date(Date.now() - sourceAgeMs);
      utimesSync(box.source, at, at);
      box.run(model.buildFastSendWarmupExec(box.source));
      return box.calls("cc").length;
    };
    assert.equal(compilesAfterWarmup(60_000), 1);
    assert.equal(compilesAfterWarmup(60_000), 1, "fresh binary is reused");
    assert.equal(compilesAfterWarmup(-60_000), 2, "newer source recompiles");
    utimesSync(box.source, new Date(0), new Date(0));
  });

  test("model selection: Pi scoped models, catalog tiers and enabledModels fallback", () => {
    assert.deepEqual(model.parseModelRef("claude-code/claude-sonnet-5-5:medium"), { provider: "claude-code", model: "claude-sonnet-5-5", thinking: "medium" });
    assert.deepEqual(model.parseModelRef("cursor/grok-4.7@256k:high"), { provider: "cursor", model: "grok-4.7@256k", thinking: "high" });
    assert.deepEqual(model.parseModelRef("openrouter/deepseek/deepseek-v4.1-flash-1017"), { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1017", thinking: null });
    assert.equal(model.parseModelRef("no-provider"), null);
    assert.equal(model.parseModelRef(""), null);

    const settings = { enabledModels: ["claude-code/claude-sonnet-5-5:medium", "bogus", "agy/gemini-4-neon"] };
    const fromSettings = model.piScopedModels(settings, null);
    assert.equal(fromSettings.length, 2);
    assert.equal(fromSettings[1].label, "agy/gemini-4-neon");
    assert.equal(fromSettings[1].thinking, null);
    assert.deepEqual(model.piScopedModels(null, null), []);

    const catalog = { entries: [
      { nickname: "Budget Haiku", provider: "claude-code", model: "claude-haiku-5-5", thinking: "low", tier: "budget" },
      { nickname: "Workhorse Opus", provider: "claude-code", model: "claude-opus-5-5", thinking: "medium", tier: "workhorse" },
      { nickname: "Frontier Fable", provider: "claude-code", model: "claude-fable-5-2", thinking: "medium", tier: "frontier" },
    ] };
    const roster = model.buildModelRoster("pi", { piSettings: settings, piCatalog: catalog, current: { provider: "claude-code", model: "claude-opus-5-5", thinking: "high" } });
    assert.deepEqual(roster.entries.map((e) => e.label), ["Workhorse Opus", "Frontier Fable", "Budget Haiku"]);
    assert.deepEqual(roster.entries.map((e) => e.key), ["1", "2", "3"]);
    assert.equal(roster.entries[0].current, true);
    assert.equal(roster.entries[0].thinking, "high", "current model keeps its live thinking level");
    assert.equal(roster.entries[2].thinking, "low");
    assert.deepEqual(model.modelDisplayRows(roster.entries).filter((r) => r.isSection).map((r) => r.title), ["Workhorse", "Frontier", "Budget"]);
  });

  test("model selection: current model from Pi, Codex and Claude transcripts and argv", () => {
    const pi = [
      '{"type":"model_change","provider":"agy","modelId":"gemini-4-neon"}',
      '{"type":"message"}',
      '{"type":"model_change","provider":"claude-code","modelId":"claude-opus-5-5"}',
      '{"type":"thinking_level_change","thinkingLevel":"high"}',
    ].join("\n");
    assert.deepEqual(model.currentModelFromSession("pi", `partial line"}\n${pi}`), { provider: "claude-code", model: "claude-opus-5-5", thinking: "high" });
    assert.equal(model.currentModelFromSession("pi", ""), null);
    const codex = '{"type":"turn_context","payload":{"model":"gpt-6.1-sol","effort":"xhigh"}}';
    assert.deepEqual(model.currentModelFromSession("codex", codex), { provider: null, model: "gpt-6.1-sol", thinking: "xhigh" });
    const claude = '{"type":"assistant","message":{"model":"claude-opus-5-5","content":[]}}\n{"type":"assistant","message":{"model":"<synthetic>"}}';
    assert.deepEqual(model.currentModelFromSession("claude", claude), { provider: null, model: "claude-opus-5-5", thinking: null });
    assert.deepEqual(model.launchModelFromArgv(["claude", "--model", "claude-fable-5-2", "--effort", "high"]), { provider: null, model: "claude-fable-5-2", thinking: "high" });
    assert.deepEqual(model.launchModelFromArgv(["pi", "--model", "agy/gemini-4-neon:high"]), { provider: "agy", model: "gemini-4-neon", thinking: "high" });
    assert.equal(model.launchModelFromArgv(["codex"]), null);
  });

  test("model selection: Claude roster keeps both 5.6 workhorses, Fable and Haiku", () => {
    const { entries } = model.buildModelRoster("claude");
    assert.deepEqual(entries.map(({ label, model, thinking, tier }) => ({ label, model, thinking, tier })), [
      { label: "Sonnet 5.6", model: "claude-sonnet-5-6", thinking: "medium", tier: "workhorse" },
      { label: "Opus 5.6", model: "claude-opus-5-6", thinking: "medium", tier: "workhorse" },
      { label: "Fable 5.2", model: "claude-fable-5-2", thinking: "medium", tier: "frontier" },
      { label: "Haiku 5.5", model: "claude-haiku-5-5", thinking: "low", tier: "budget" },
    ]);
    assert.deepEqual(model.modelSwitchCommands("claude", entries[0], entries[0].thinking), ["/model claude-sonnet-5-6", "/effort medium"]);
    assert.deepEqual(model.modelSwitchCommands("claude", entries[1], entries[1].thinking), ["/model claude-opus-5-6", "/effort medium"]);
  });

  test("model selection: per-harness rosters and exact switch commands", () => {
    const pick = (agent, opts = {}) => model.buildModelRoster(agent, opts);
    for (const agent of ["claude", "codex", "agy", "cursor", "opencode"]) {
      const r = pick(agent, { codexVersion: [0, 170, 0] });
      assert.ok(r.supported && r.entries.length >= 1 && r.entries.length <= 5, `${agent} has a short roster`);
    }
    assert.equal(pick("shell").supported, false);
    assert.equal(pick("unknown").supported, false);

    const pi = { provider: "claude-code", model: "claude-opus-5-5" };
    assert.deepEqual(model.modelSwitchCommands("pi", pi, "high"), ["/model claude-code/claude-opus-5-5", "/thinking high"]);
    assert.deepEqual(model.modelSwitchCommands("pi", pi, null), ["/model claude-code/claude-opus-5-5"]);
    assert.deepEqual(model.modelSwitchCommands("claude", { model: "claude-fable-5-2" }, "xhigh"), ["/model claude-fable-5-2", "/effort xhigh"]);
    assert.deepEqual(model.modelSwitchCommands("claude", { model: "claude-fable-5-2" }, "minimal"), ["/model claude-fable-5-2"], "unsupported level is dropped");
    assert.deepEqual(model.modelSwitchCommands("agy", { model: "gemini-4-neon" }, "high"), ["/model gemini-4-neon", "/effort high"]);
    assert.deepEqual(model.modelSwitchCommands("cursor", { model: "grok-4.7@256k" }, "high"), ["/model grok-4.7@256k"]);
    assert.deepEqual(model.modelSwitchCommands("opencode", { native: true }, null), ["/models"]);
    assert.deepEqual(model.modelSwitchCommands("shell", { model: "x" }, null), []);

    // Codex inline `/model <id> --reasoning=<lvl>` only from 0.164.0; older or unknown versions open the native picker.
    const codexCommands = (codexVersion) => {
      const roster = pick("codex", { codexVersion });
      return model.modelSwitchCommands("codex", roster.entries[0], "high", roster);
    };
    assert.deepEqual(codexCommands(model.parseVersion("codex-cli 0.159.0")), ["/model"]);
    assert.deepEqual(codexCommands(null), ["/model"]);
    assert.deepEqual(codexCommands(model.parseVersion("codex-cli 0.164.0")), ["/model gpt-6.2-sol --reasoning=high"]);

    assert.equal(model.cycleThinking(["low", "medium", "high"], "high", 1), "low");
    assert.equal(model.cycleThinking(["low", "medium", "high"], "low", -1), "high");
    assert.equal(model.cycleThinking([], "low", 1), null);

    const home = model.flattenSections(model.buildHomeSections("pi", {}));
    const row = home.find((r) => r.kind === "models");
    assert.ok(row && row.key === "m" && !row.disabled);
    assert.ok(model.flattenSections(model.buildHomeSections("shell", {})).find((r) => r.kind === "models").disabled);
  });

  testLauncher("sequential send delivers commands in order with a gap and skips empty ones", () => {
    const t0 = Date.now();
    box.run(model.buildSequentialSendExec(box.source, "t1", ["/model a/b", "", "/thinking high"], { cols: 100, rows: 30, gapMs: 300 }));
    const sent = box.waitForCalls("terminal-send", 2);
    assert.ok(Date.now() - t0 >= 300, "waits between commands");
    const argv = (text) => ["--terminal", "t1", "--text", text, "--cols", "100", "--rows", "30", "--submit", "--fallback"];
    assert.deepEqual(sent, [argv("/model a/b"), argv("/thinking high")]);
  });
  box.cleanup();

  const hasCc = spawnSync("cc", ["--version"], { stdio: "ignore", timeout: 2000 }).status === 0;
  let compiledSender = null;
  let senderTmpDir = null;
  if (hasCc) {
    test("terminal-send.c compiles cleanly with strict warnings and passes DEC 2004 self-test", () => {
      senderTmpDir = mkdtempSync(join(tmpdir(), "pilot-ts-bin-"));
      compiledSender = join(senderTmpDir, "terminal-send");
      const src = join(__dirname, "terminal-send.c");
      let r = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-Werror", "-o", compiledSender, src], { encoding: "utf8", timeout: 10000 });
      if (r.status !== 0) {
        r = spawnSync("cc", ["-O2", "-Wall", "-Wextra", "-Werror", "-o", compiledSender, src, "-lutil"], { encoding: "utf8", timeout: 10000 });
      }
      assert.equal(r.status, 0, r.stderr || "terminal-send.c failed to compile");
      const st = spawnSync(compiledSender, ["--self-test"], { encoding: "utf8", timeout: 3000 });
      assert.equal(st.status, 0, st.stderr || "terminal-send --self-test failed");
    });
  }

  const hasHc = Boolean(compiledSender) && spawnSync("hc", ["--version"], { stdio: "ignore", timeout: 2000 }).status === 0;
  if (hasHc) {
    test("terminal-send C binary delivers fast without escape garbage or resize on live cat terminal", () => {
      const srcPath = join(__dirname, "terminal-send.c");
      const catTerm = JSON.parse(
        execFileSync("hc", ["run", "--bg", "--json", "--no-notify", "--rm", "--", "cat"], { encoding: "utf8", timeout: 5000 }),
      ).address;
      const cacheRoot = mkdtempSync(join(tmpdir(), "pilot-cache-test-"));
      try {
        const before = JSON.parse(execFileSync("hc", ["get", catTerm, "--json"], { encoding: "utf8", timeout: 3000 }));
        const t0 = performance.now();
        const r = spawnSync(
          compiledSender,
          ["--terminal", catTerm, "--text", "/skill:check-fast", "--cols", String(before.cols), "--rows", String(before.rows), "--submit", "--json"],
          { encoding: "utf8", timeout: 5000 },
        );
        const wallMs = performance.now() - t0;
        assert.equal(r.status, 0, r.stderr);
        const data = JSON.parse(r.stdout.trim());
        assert.equal(data.ok, true);
        assert.equal(data.method, "attach");
        assert.equal(data.bracketedPaste, false);
        assert.ok(wallMs < 250, `expected < 250 ms, got ${wallMs.toFixed(1)} ms`);

        const after = JSON.parse(execFileSync("hc", ["get", catTerm, "--json"], { encoding: "utf8", timeout: 3000 }));
        assert.equal(after.cols, before.cols, "terminal cols must not change");
        assert.equal(after.rows, before.rows, "terminal rows must not change");

        const screen = spawnSync("hc", ["read", catTerm], { encoding: "utf8", timeout: 3000 }).stdout || "";
        assert.ok(screen.includes("/skill:check-fast"), "skill text must appear on terminal");
        assert.ok(!screen.includes("200~"), "must not emit bracketed-paste escapes when mode 2004 is off");

        // Also verify the exact detached auto-compiling shell launcher used by main.js delivers cleanly.
        const spec = model.buildFastSendExec(srcPath, catTerm, "/skill:detached-ok", { cols: before.cols, rows: before.rows });
        const shRes = spawnSync(spec.command, spec.args, {
          encoding: "utf8",
          timeout: 10000,
          env: { ...process.env, XDG_CACHE_HOME: cacheRoot },
        });
        assert.equal(shRes.status, 0, shRes.stderr);
        const deadline = Date.now() + 10000; // first launch of a new binary is slow on a loaded Mac
        let sawDetached = false;
        while (Date.now() < deadline) {
          const s = spawnSync("hc", ["read", catTerm], { encoding: "utf8", timeout: 2000 }).stdout || "";
          if (s.includes("/skill:detached-ok")) { sawDetached = true; break; }
          sleepSync(20);
        }
        assert.ok(sawDetached, "detached buildFastSendExec command must auto-compile and deliver text");
      } finally {
        spawnSync("hc", ["kill", catTerm], { stdio: "ignore", timeout: 3000 });
        rmSync(cacheRoot, { recursive: true, force: true });
      }
    });

    test("terminal-send --prepend and --cursor-end preserve draft text on interactive bracketed-paste editor", () => {
      // Minimal DEC 2004 line editor (Ctrl+A = line start, Ctrl+E = line end, Enter = print JSON line).
      const editorScript = [
        'process.stdin.setRawMode(true);',
        'process.stdin.resume();',
        'process.stdout.write("\\x1b[?2004hREADY\\r\\n");',
        'let buf = "", cur = 0, rem = "";',
        'function insert(s) { buf = buf.slice(0, cur) + s + buf.slice(cur); cur += s.length; }',
        'process.stdin.on("data", (chunk) => {',
        '  rem += chunk.toString("utf8");',
        '  while (rem.length > 0) {',
        '    if (rem.startsWith("\\x1b[200~")) {',
        '      const end = rem.indexOf("\\x1b[201~", 6);',
        '      if (end < 0) break;',
        '      insert(rem.slice(6, end));',
        '      rem = rem.slice(end + 6);',
        '      process.stdout.write("\\x1b[0m");',
        '      continue;',
        '    }',
        '    if (rem.startsWith("\\x1b")) { rem = rem.slice(1); continue; }',
        '    const ch = rem[0]; rem = rem.slice(1);',
        '    if (ch === "\\x01") { cur = 0; process.stdout.write("\\x1b[0m"); }',
        '    else if (ch === "\\x05") { cur = buf.length; process.stdout.write("\\x1b[0m"); }',
        '    else if (ch === "\\r" || ch === "\\n") {',
        '      process.stdout.write("LINE:" + JSON.stringify(buf) + "\\r\\n");',
        '      buf = ""; cur = 0;',
        '    } else if (ch >= " ") { insert(ch); }',
        '  }',
        '});',
      ].join("");

      const edTerm = JSON.parse(
        execFileSync("hc", ["run", "--bg", "--json", "--no-notify", "--rm", "--", "node", "-e", editorScript], {
          encoding: "utf8",
          timeout: 5000,
        }),
      ).address;

      const waitForScreen = (needle, ms = 2500) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
          const out = spawnSync("hc", ["read", edTerm], { encoding: "utf8", timeout: 2000 }).stdout || "";
          if (out.includes(needle)) return out;
          sleepSync(20);
        }
        return spawnSync("hc", ["read", edTerm], { encoding: "utf8", timeout: 2000 }).stdout || "";
      };

      try {
        assert.ok(waitForScreen("READY").includes("READY"), "interactive editor must become ready");
        const dims = JSON.parse(execFileSync("hc", ["get", edTerm, "--json"], { encoding: "utf8", timeout: 3000 }));
        const baseArgs = ["--terminal", edTerm, "--cols", String(dims.cols), "--rows", String(dims.rows), "--json"];

        // 1. Send skill while a draft is already in the input box -> submits "<skill> <draft>" in one prompt.
        let r = spawnSync(compiledSender, [...baseArgs, "--text", "review this diff", "--no-submit"], { encoding: "utf8", timeout: 5000 });
        assert.equal(r.status, 0, r.stderr);
        r = spawnSync(compiledSender, [...baseArgs, "--text", "/skill:writing ", "--prepend", "--submit"], { encoding: "utf8", timeout: 5000 });
        assert.equal(r.status, 0, r.stderr);
        let meta = JSON.parse(r.stdout.trim());
        assert.equal(meta.ok, true);
        assert.equal(meta.bracketedPaste, true);
        assert.equal(meta.prepend, true);
        assert.equal(meta.cursorEnd, false);
        assert.ok(
          waitForScreen('LINE:"/skill:writing review this diff"').includes('LINE:"/skill:writing review this diff"'),
          "prepend + submit must place skill before existing draft",
        );

        // 2. Insert skill while a draft is in the input box -> prepends skill, keeps draft, puts cursor at end.
        r = spawnSync(compiledSender, [...baseArgs, "--text", "fix the bug", "--no-submit"], { encoding: "utf8", timeout: 5000 });
        assert.equal(r.status, 0, r.stderr);
        r = spawnSync(compiledSender, [...baseArgs, "--text", "/skill:testing ", "--no-submit", "--prepend", "--cursor-end"], { encoding: "utf8", timeout: 5000 });
        assert.equal(r.status, 0, r.stderr);
        meta = JSON.parse(r.stdout.trim());
        assert.equal(meta.ok, true);
        assert.equal(meta.prepend, true);
        assert.equal(meta.cursorEnd, true);
        // Simulate user continuing to type at the cursor and pressing Enter.
        r = spawnSync(compiledSender, [...baseArgs, "--text", " now", "--submit"], { encoding: "utf8", timeout: 5000 });
        assert.equal(r.status, 0, r.stderr);
        assert.ok(
          waitForScreen('LINE:"/skill:testing fix the bug now"').includes('LINE:"/skill:testing fix the bug now"'),
          "insert with --prepend --cursor-end must prepend skill and return cursor to end of draft",
        );

        // 3. Send skill with an empty input box -> submits cleanly.
        r = spawnSync(compiledSender, [...baseArgs, "--text", "/skill:declutter ", "--prepend", "--submit"], { encoding: "utf8", timeout: 5000 });
        assert.equal(r.status, 0, r.stderr);
        assert.ok(
          waitForScreen('LINE:"/skill:declutter "').includes('LINE:"/skill:declutter "'),
          "prepend + submit on empty input must submit skill cleanly",
        );
      } finally {
        spawnSync("hc", ["kill", edTerm], { stdio: "ignore", timeout: 3000 });
      }
    });
  }
  if (!hasCc) console.log("  skip  terminal-send checks: cc not found");
  else if (!hasHc) console.log("  skip  live terminal-send checks: hc not found");
  if (senderTmpDir) rmSync(senderTmpDir, { recursive: true, force: true });

  // ---- Session Search v2 checks ----

  test("session search v2: query parser, FTS builder, highlight spans, and CLI arg mapping", () => {
    const p = model.parseSearchQuery('native rust agent:pi project:pilot days:7 branch:main role:user herdr-t3 session-index.mjs "exact phrase" "unclosed');
    assert.deepEqual(p.filters, { agent: "pi", project: "pilot", days: 7, branch: "main", role: "user" });
    assert.ok(p.terms.some((t) => t.text === "exact phrase" && t.exact));
    assert.ok(p.terms.some((t) => t.text === "herdr-t3" && t.phrase && !t.exact));
    assert.ok(p.terms.some((t) => t.text === "session-index.mjs" && t.phrase));
    assert.ok(p.terms.some((t) => t.text === "unclosed" && !t.exact));

    const andExpr = model.buildFtsMatch(p.terms, "and");
    assert.match(andExpr, /"native"\* AND "rust"\*/);
    assert.match(andExpr, /"exact phrase"/);
    assert.ok(!andExpr.includes('"exact phrase"*'), "exact phrases do not get prefix wildcard");
    const orExpr = model.buildFtsMatch([{ text: "alpha", exact: false }, { text: "beta", exact: false }], "or");
    assert.equal(orExpr, '"alpha"* OR "beta"*');
    assert.equal(model.buildFtsMatch([{ text: "on" }, { text: "video" }], "or"), '"on" OR "video"*', "no prefix wildcard under 3 chars");
    const nl = model.contentTerms(model.parseSearchQuery("Agent that worked on my workflow setup video").terms);
    assert.deepEqual(nl.map((t) => t.text), ["Agent", "worked", "workflow", "setup", "video"]);
    assert.deepEqual(model.relaxedTerms(nl).map((t) => t.text), ["workflow", "setup", "video"]);
    assert.deepEqual(model.contentTerms(model.parseSearchQuery("the on my").terms).map((t) => t.text), ["the", "on", "my"]);
    const qm = model.buildQuorum([{ text: "on" }, { text: "video" }]);
    assert.equal(qm.mask("only one videos here"), 0b10);

    const spans = model.computeHighlightSpans("Hello «Native» «Rust» world");
    assert.equal(spans.plain, "Hello Native Rust world");
    assert.deepEqual(spans.highlights, [{ start: 6, end: 12 }, { start: 13, end: 17 }]);

    const clamped = model.clampMarkedSnippet("a ".repeat(150) + "«target» tail " + "b ".repeat(150), 80);
    assert.ok(clamped.plain.length <= 80);
    assert.match(clamped.snippet, /«target»/);
    assert.equal(clamped.highlights.length, 1);
    assert.equal(clamped.plain.slice(clamped.highlights[0].start, clamped.highlights[0].end), "target");

    const cliFlags = model.paramsToCliArgs({
      query: "rust",
      messageLimit: 20,
      group: true,
      excludeSession: ["pi:/a.jsonl", "id-1"],
      empty: "",
      ignored: false,
    });
    assert.deepEqual(cliFlags, [
      "--query", "rust",
      "--message-limit", "20",
      "--group",
      "--exclude-session", "pi:/a.jsonl",
      "--exclude-session", "id-1",
    ]);
  });

  test("session search v2: v3 -> v4 schema migration preserves skill_uses and creates v4 FTS tables", () => {
    const root = mkdtempSync(join(tmpdir(), "pilot-v3-mig-"));
    try {
      const dbPath = join(root, "sessions.sqlite");
      // Build a fixture v3 database with a legacy sessions table and skill_uses row.
      const v3 = new DatabaseSync(dbPath);
      v3.exec(`
        CREATE TABLE index_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
        INSERT INTO index_meta VALUES ('schema_version', '3');
        CREATE TABLE sessions (key TEXT PRIMARY KEY, agent TEXT NOT NULL, id TEXT NOT NULL, search_text TEXT NOT NULL DEFAULT '');
        INSERT INTO sessions VALUES ('pi:/old.jsonl', 'pi', 'old', 'legacy body');
        CREATE TABLE skill_uses (
          session_key TEXT NOT NULL, agent TEXT NOT NULL, skill_name TEXT NOT NULL,
          user_invoked INTEGER NOT NULL DEFAULT 0, agent_invoked INTEGER NOT NULL DEFAULT 0,
          used_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (session_key, skill_name)
        );
        INSERT INTO skill_uses VALUES ('pi:/old.jsonl', 'pi', 'writing', 1, 0, 1700000000000);
      `);
      v3.close();

      const db = index.openIndexDb(dbPath);
      try {
        assert.equal(index.getMetaValue(db, "schema_version"), "4");
        assert.equal(index.getMetaValue(db, "rebuilding"), "1");
        // skill_uses preserved across migration
        const { counts } = index.querySkillCounts(db);
        assert.equal(counts.writing.total, 1);
        // v4 tables exist
        const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
        for (const t of ["sessions", "messages", "sessions_fts", "sessions_trigram", "messages_fts", "skill_uses"]) {
          assert.ok(tables.has(t), `missing v4 table ${t}`);
        }
      } finally {
        db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("session search v2: streaming >600KB transcript, nested Pi subagents, search cascade, read, and facets", () => {
    const root = mkdtempSync(join(tmpdir(), "pilot-v4-full-"));
    try {
      const fakeHome = join(root, "home");
      const dbPath = join(root, "sessions.sqlite");
      const piDir = join(fakeHome, ".pi", "agent", "sessions", "--Users-me-pilot--");
      const clDir = join(fakeHome, ".claude", "projects", "-Users-me-thoughtbox");
      mkdirSync(piDir, { recursive: true });
      mkdirSync(clDir, { recursive: true });

      const now = Date.now();
      const parentStem = "2026-12-14T10-00-00-000Z_parent-big";
      const bigFile = join(piDir, `${parentStem}.jsonl`);
      const padLine = (n, txt) => JSON.stringify({
        type: "message",
        timestamp: new Date(now - (40 - n) * 60_000).toISOString(),
        message: { role: n % 2 === 0 ? "user" : "assistant", content: [{ type: "text", text: txt }] },
      });
      // Build a > 650 KB JSONL with a unique token right in the middle (~330 KB) that v3's 512KB/48KB cap would miss.
      const lines = [
        JSON.stringify({ type: "session", id: "parent-big", cwd: "/Users/me/pilot", branch: "feat/search-v2" }),
        JSON.stringify({ type: "model_change", modelId: "claude-opus-4-6" }),
      ];
      for (let i = 0; i < 20; i++) {
        const body = i === 10
          ? `Middle anchor turn containing UNIQUE_MIDFILE_QUASAR_TOKEN and herdr-t3 details. ${"filler ".repeat(4800)}`
          : `Turn ${i} routine log data ${"alpha ".repeat(5500)}`;
        lines.push(padLine(i, body));
      }
      writeFileSync(bigFile, lines.join("\n") + "\n");
      assert.ok(statSync(bigFile).size > 600 * 1024, "fixture Pi transcript must exceed 600 KB");

      // Nested Pi subagent run under <cwd>/<parent-stem>/<sub-id>/run-0/session.jsonl
      const subDir = join(piDir, parentStem, "sub-abc", "run-0");
      mkdirSync(subDir, { recursive: true });
      const subFile = join(subDir, "session.jsonl");
      writeFileSync(subFile, [
        JSON.stringify({ type: "session", id: "sub-run-0", cwd: "/Users/me/pilot" }),
        JSON.stringify({ type: "message", timestamp: new Date(now - 5000).toISOString(), message: { role: "user", content: [{ type: "text", text: "Subagent analyzing UNIQUE_MIDFILE_QUASAR_TOKEN in native code" }] } }),
      ].join("\n") + "\n");

      // Claude session with title "Thoughtbox RS" (for trigram substring test: "box")
      const clFile = join(clDir, "cl-thoughtbox.jsonl");
      writeFileSync(clFile, [
        JSON.stringify({ type: "summary", summary: "Thoughtbox RS native GPUI benchmark", cwd: "/Users/me/thoughtbox", gitBranch: "main" }),
        JSON.stringify({ type: "user", timestamp: new Date(now - 5 * 86_400_000).toISOString(), cwd: "/Users/me/thoughtbox", gitBranch: "main", message: { content: "Compare native rust render speed" } }),
        JSON.stringify({ type: "assistant", timestamp: new Date(now - 5 * 86_400_000 + 1000).toISOString(), cwd: "/Users/me/thoughtbox", gitBranch: "main", message: { model: "claude-sonnet-4-5", content: [{ type: "text", text: "Native GPUI build achieved 0px diff with obsidian-substring-needle." }] } }),
      ].join("\n") + "\n");
      const fiveDaysAgo = new Date(now - 5 * 86_400_000);
      utimesSync(clFile, fiveDaysAgo, fiveDaysAgo);

      const db = index.openIndexDb(dbPath);
      try {
        const s = index.syncIndex(db, { home: fakeHome });
        assert.equal(s.indexed, 3);
        assert.equal(index.isRebuilding(db), false);

        // 1. Mid-file token at ~330KB found in full streaming transcript + subagent linked via parent_key
        const midRes = index.querySearchSessions(db, "UNIQUE_MIDFILE_QUASAR_TOKEN", { group: true, subagents: "demote" });
        assert.equal(midRes.matchMode, "fts_and");
        assert.equal(midRes.relaxedFrom, null);
        assert.equal(midRes.sessions.length, 2);
        const parentHit = midRes.sessions.find((x) => x.id === "parent-big");
        const subHit = midRes.sessions.find((x) => x.id === "sub-run-0");
        assert.ok(parentHit && parentHit.matchedMsgIdx === 10, "exact mid-file msgIdx found");
        assert.equal(parentHit.isSubagent, false);
        assert.ok(parentHit.matchCount >= 1);
        assert.ok(subHit && subHit.isSubagent === true);
        assert.equal(subHit.parentKey, `pi:${bigFile}`);
        assert.ok(midRes.messages.length >= 2);

        // 2. excludeSession hides parent session by path, pi:<path>, or id and increments hiddenExcluded
        const exclRes = index.querySearchSessions(db, "UNIQUE_MIDFILE_QUASAR_TOKEN", {
          excludeSession: [bigFile, `pi:${bigFile}`, "parent-big"],
        });
        assert.equal(exclRes.hiddenExcluded, 1);
        assert.equal(exclRes.sessions.length, 1);
        assert.equal(exclRes.sessions[0].id, "sub-run-0");

        // 3. OR fallback sets relaxedFrom: "and"
        const orRes = index.querySearchSessions(db, "UNIQUE_MIDFILE_QUASAR_TOKEN nonexistentxyztoken");
        assert.equal(orRes.matchMode, "fts_or");
        assert.equal(orRes.relaxedFrom, "and");
        assert.ok(orRes.sessions.length >= 1);

        // 4. sessions_trigram finds mid-word substring "box" -> "Thoughtbox"
        const triRes = index.querySearchSessions(db, "box");
        assert.equal(triRes.matchMode, "trigram");
        assert.equal(triRes.sessions.length, 1);
        assert.equal(triRes.sessions[0].id, "cl-thoughtbox");

        // 5. Bounded recent LIKE fallback finds mid-word substring in message body
        const likeRes = index.querySearchSessions(db, "sidian-substr");
        assert.equal(likeRes.matchMode, "substring");
        assert.equal(likeRes.sessions.length, 1);
        assert.equal(likeRes.sessions[0].id, "cl-thoughtbox");

        // 6. "best" puts the title hit first, "newest" the latest turn; demoting costs a subagent score
        const order = (sort) => index.querySearchSessions(db, "native", { sort }).sessions.map((x) => x.id);
        assert.deepEqual(order("best"), ["cl-thoughtbox", "sub-run-0"]);
        assert.deepEqual(order("newest"), ["sub-run-0", "cl-thoughtbox"]);
        const subScore = (subagents) => index.querySearchSessions(db, "native", { subagents }).sessions.find((x) => x.isSubagent).score;
        assert.ok(subScore("demote") < subScore("include"));

        // 7. Bounded `read` around msgIdx 10 with window 2
        const rd = index.queryReadSession(db, {
          session: `pi:${bigFile}`,
          around: 10,
          window: 2,
          maxTurnChars: 300,
          maxChars: 12000,
        });
        assert.equal(rd.ok, true);
        assert.equal(rd.totalMessages, 20);
        assert.deepEqual(rd.range, { startIdx: 8, endIdx: 12 });
        assert.equal(rd.hasBefore, true);
        assert.equal(rd.hasAfter, true);
        assert.equal(rd.nextFrom, 13);
        const anchor = rd.messages.find((m) => m.msgIdx === 10);
        assert.ok(anchor && anchor.isAnchor === true);
        assert.ok(anchor.text.length <= 4000, "anchor turn respects >=4000 cap");
        const neighbor = rd.messages.find((m) => m.msgIdx === 9);
        assert.ok(neighbor && neighbor.truncated === true && neighbor.text.length <= 300);
        assert.deepEqual(rd.session.resumeArgv, ["pi", "--session", bigFile]);

        // read missing session -> NOT_FOUND
        const missing = index.queryReadSession(db, { session: "nope:missing" });
        assert.equal(missing.ok, false);
        assert.equal(missing.code, "NOT_FOUND");

        // 8. `facets` counts windows, agents, projects, branches accurately
        const fac = index.queryFacets(db, { subagents: "exclude" });
        assert.equal(fac.total, 2);
        assert.equal(fac.windows.today, 1);
        assert.equal(fac.windows["7d"], 2);
        assert.equal(fac.agents.find((a) => a.id === "pi")?.count, 1);
        assert.equal(fac.agents.find((a) => a.id === "claude")?.count, 1);
        assert.ok(fac.projects.some((p) => p.project === "pilot"));
        assert.ok(fac.projects.some((p) => p.project === "thoughtbox"));
        assert.ok(fac.branches.some((b) => b.branch === "feat/search-v2"));

        // 9. `list` excludes subagents by default
        const listed = index.queryListSessions(db, {});
        assert.equal(listed.sessions.length, 2);
        assert.ok(listed.sessions.every((x) => !x.isSubagent));
      } finally {
        db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("session search v2: UI pure state machine, header skipping, filter palette, and resumeArgv", () => {
    const rows = model.sessionResultRows({
      sessions: [{ key: "pi:/a.jsonl", id: "a", agent: "pi", title: "Alpha", file: "/a.jsonl" }],
      messages: [{ sessionKey: "claude:c1", sessionId: "c1", agent: "claude", sessionTitle: "Beta", msgIdx: 4, snippet: "«hit»" }],
    });
    assert.equal(rows[0].kind, "header");
    assert.equal(model.firstSelectable(rows), 1);
    assert.equal(model.moveSelectable(rows, 1, 1), 3, "skips Messages header");
    assert.equal(model.moveSelectable(rows, 3, 1), 1, "wraps cleanly back to first selectable");

    const fromMsg = model.rowSession(rows[3]);
    assert.deepEqual(model.resumeArgv(fromMsg), ["claude", "--resume", "c1"]);
    assert.equal(fromMsg.matchedMsgIdx, 4);

    // Escape pop ladder
    assert.equal(model.sessionBackAction({ viewMode: "preview", query: "foo" }), "results");
    assert.equal(model.sessionBackAction({ viewMode: "filters", query: "foo" }), "results");
    assert.equal(model.sessionBackAction({ viewMode: "results", query: "foo" }), "clear-query");
    assert.equal(model.sessionBackAction({ viewMode: "results", query: "" }), "exit");

    // Filter state mutual exclusion + toggle off + clear
    let flt = model.nextFilterState(model.EMPTY_SESSION_FILTERS, "cwd", "/Users/me/pilot");
    assert.equal(flt.cwd, "/Users/me/pilot");
    flt = model.nextFilterState(flt, "project", "agents2");
    assert.equal(flt.project, "agents2");
    assert.equal(flt.cwd, null);
    flt = model.nextFilterState(flt, "project", "agents2");
    assert.equal(flt.project, null);
    flt = model.nextFilterState(flt, "agent", "pi");
    assert.equal(model.hasActiveFilters(flt), true);
    flt = model.nextFilterState(flt, "clear");
    assert.equal(model.hasActiveFilters(flt), false);

    // Recent searches dedupe + cap
    assert.deepEqual(model.pushRecentSearch(["Rust", "sqlite"], "rust", 8), ["rust", "sqlite"]);

    // Filter palette columns
    const [left, right] = model.filterPaletteColumns(
      { windows: { today: 2, "3d": 4, "7d": 8, "30d": 12 }, agents: [{ id: "pi", count: 9 }], projects: [{ project: "pilot", count: 5 }] },
      { agent: "pi", days: 7 },
    );
    assert.ok(left.some((r) => r.kind === "days" && r.value === 7 && r.active && r.count === 8));
    assert.ok(left.some((r) => r.kind === "agent" && r.value === "pi" && r.active && r.count === 9));
    assert.ok(right.some((r) => r.kind === "project" && r.value === "pilot" && r.count === 5));
  });

  await testAsync("session search v2: warm TCP daemon auth, pipelining, sync --path, and clean stop", async () => {
    const root = mkdtempSync(join(tmpdir(), "pilot-daemon-test-"));
    const stateDir = join(root, "state");
    const fakeHome = join(root, "home");
    const dbPath = join(root, "sessions.sqlite");
    const piDir = join(fakeHome, ".pi", "agent", "sessions", "--Users-me-demo--");
    mkdirSync(piDir, { recursive: true });

    const s1 = join(piDir, "2026-12-14T11-00-00-000Z_d1.jsonl");
    writeFileSync(s1, [
      JSON.stringify({ type: "session", id: "d1", cwd: "/Users/me/demo", branch: "main" }),
      JSON.stringify({ type: "message", timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: "Warm daemon latency benchmark query" }] } }),
      JSON.stringify({ type: "message", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "Loopback TCP NDJSON responded in 2ms." }] } }),
    ].join("\n") + "\n");

    const script = join(__dirname, "session-index.mjs");
    try {
      // Seed DB first so daemon starts with data ready
      const syncRun = spawnSync(process.execPath, [script, "sync", "--db", dbPath, "--path", s1], { encoding: "utf8", timeout: 8000 });
      assert.equal(syncRun.status, 0, syncRun.stderr);

      // Start detached warm daemon in isolated temp stateDir + dbPath
      const startRun = spawnSync(
        process.execPath,
        [script, "serve", "--detach", "--state-dir", stateDir, "--db", dbPath, "--home", fakeHome, "--idle-ms", "60000", "--no-watch"],
        { encoding: "utf8", timeout: 8000 },
      );
      assert.equal(startRun.status, 0, startRun.stderr || startRun.stdout);
      const started = JSON.parse(startRun.stdout.trim());
      assert.equal(started.ok, true);
      assert.equal(started.reused, false);
      assert.ok(started.port > 0 && started.token);

      // Verify daemon.json + daemon.token permissions (0600) and version === 2
      const stateJson = JSON.parse(readFileSync(join(stateDir, "daemon.json"), "utf8"));
      assert.equal(stateJson.version, 2);
      assert.equal(stateJson.schemaVersion, "4");
      assert.equal(statSync(join(stateDir, "daemon.token")).mode & 0o777, 0o600);

      // Second --detach reuses the running daemon
      const reuseRun = spawnSync(
        process.execPath,
        [script, "serve", "--detach", "--state-dir", stateDir, "--db", dbPath, "--home", fakeHome, "--no-watch"],
        { encoding: "utf8", timeout: 5000 },
      );
      assert.equal(reuseRun.status, 0);
      assert.equal(JSON.parse(reuseRun.stdout.trim()).reused, true);

      // Wrong token must return UNAUTHORIZED and close socket
      const badRes = await new Promise((resolve, reject) => {
        const sock = net.connect(started.port, "127.0.0.1");
        let buf = "";
        sock.on("error", reject);
        sock.on("connect", () => sock.write(JSON.stringify({ id: 1, token: "0".repeat(64), op: "ping" }) + "\n"));
        sock.on("data", (d) => { buf += d.toString("utf8"); });
        sock.on("close", () => resolve(JSON.parse(buf.trim())));
      });
      assert.equal(badRes.ok, false);
      assert.equal(badRes.code, "UNAUTHORIZED");

      // Valid persistent socket pipelines search, read, facets, and targeted sync
      const s2 = join(piDir, "2026-12-14T11-05-00-000Z_d2.jsonl");
      writeFileSync(s2, [
        JSON.stringify({ type: "session", id: "d2", cwd: "/Users/me/demo" }),
        JSON.stringify({ type: "message", timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: "Freshly nudged zephyr turn" }] } }),
      ].join("\n") + "\n");

      const responses = await new Promise((resolve, reject) => {
        const sock = net.connect(started.port, "127.0.0.1");
        const out = new Map();
        let buf = "";
        const send = (obj) => sock.write(JSON.stringify(obj) + "\n");
        sock.on("error", reject);
        sock.on("connect", () => {
          send({ id: 1, token: started.token, op: "search", params: { query: "latency benchmark", group: true } });
          send({ id: 2, op: "read", params: { session: `pi:${s1}`, around: 1, window: 1 } });
          send({ id: 3, op: "facets", params: {} });
          send({ id: 4, op: "sync", params: { path: s2 } });
          send({ id: 5, op: "search", params: { query: "zephyr" } });
        });
        sock.on("data", (d) => {
          buf += d.toString("utf8");
          let nl;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const msg = JSON.parse(buf.slice(0, nl));
            buf = buf.slice(nl + 1);
            out.set(msg.id, msg);
            if (out.size === 5) {
              sock.end();
              resolve(out);
            }
          }
        });
      });

      assert.equal(responses.get(1).ok, true);
      assert.equal(responses.get(1).sessions.length, 1);
      assert.equal(responses.get(1).messages.length, 1);
      assert.equal(responses.get(2).ok, true);
      assert.equal(responses.get(2).messages.find((m) => m.isAnchor)?.msgIdx, 1);
      assert.equal(responses.get(3).ok, true);
      assert.equal(responses.get(3).total, 1);
      assert.equal(responses.get(4).ok, true);
      assert.equal(responses.get(4).indexed, 1);
      assert.equal(responses.get(5).ok, true);
      assert.equal(responses.get(5).sessions[0].id, "d2");
    } finally {
      spawnSync(process.execPath, [script, "serve", "--stop", "--state-dir", stateDir], { stdio: "ignore", timeout: 5000 });
      rmSync(root, { recursive: true, force: true });
    }
  });

  const view = await loadPilotView();
  test("Pilot captures both Tab actions and raw list keys in both directions", () => {
    const popup = Object.create(view);
    const root = popup.render();
    const handler = (method, key) => root.calls.find(([m, k]) => m === method && k === key)?.[2];
    let stops = 0;
    const cx = { spawn() {}, notify() {}, stop_propagation() { stops++; } };
    const start = popup.menuIndex;
    for (const context of ["PilotList", "PilotDetail", "PilotSearch > Input", "PilotSettings > Input", "PilotSettings > Textarea", "PilotAgents > Input"]) {
      for (const keystroke of ["tab", "shift-tab"]) {
        const binding = view.bindings.find(b => b.context === context && b.keystroke === keystroke);
        assert.equal(binding.action, keystroke === "tab" ? "pilot_tab_next" : "pilot_tab_prev");
      }
    }
    for (const shift of [false, true]) {
      handler("on_action", shift ? "pilot_tab_prev" : "pilot_tab_next")({}, cx);
      if (!shift) assert.notEqual(popup.menuIndex, start);
    }
    assert.equal(popup.menuIndex, start);
    for (const shift of [false, true]) {
      popup.handleMenuKey({ key: "tab", modifiers: { shift } }, cx);
      if (!shift) assert.notEqual(popup.menuIndex, start);
    }
    assert.equal(popup.menuIndex, start);
    assert.equal(stops, 4);
  });

  test("Popup presses and Tab retain the currently mounted focus target across transitions", () => {
    const popup = Object.create(view);
    const press = popup.render().calls.find(([m]) => m === "on_mouse_down")[2];
    let focused;
    let stops = 0;
    const cx = { spawn() {}, notify() {}, stop_propagation() { stops++; } };
    for (const [mode, field, dialog] of [
      ["menu", "menuFocus"], ["models", "menuFocus"], ["skill-detail", "detailFocus"],
      ["picker", "input"], ["sessions", "sessionInput"], ["handoff", "handoffInput"], ["agents", "agentInput"],
      ["compaction-settings", "menuFocus", { picker: { menu: true, options: [] } }],
      ["compaction-settings", "settingsInput", { picker: { options: [] } }],
      ["compaction-settings", "settingsInput", { input: {} }],
      ["compaction-settings", "settingsTextarea", { input: { multiline: true } }],
    ]) {
      popup.mode = mode;
      popup.settingsDialogs = dialog ? [{ ...dialog, query: "", index: 0 }] : [];
      popup[field] = { focus() { focused = this; } };
      focused = null;
      press({}, cx);
      assert.equal(focused, popup[field], mode);
      for (const delta of [1, -1]) {
        focused = null;
        popup.lastTabAt = 0;
        popup.stepTab(delta, cx);
        assert.equal(focused, popup[field], mode);
      }
    }
    assert.equal(stops, 11);
  });

  test("Every mouse button keeps focus, and selectable skill text keeps its own", () => {
    const popup = Object.create(view);
    let focused = 0;
    let stops = 0;
    const cx = { notify() {}, stop_propagation() { stops++; } };
    const presses = (el) => el.calls.filter(([m]) => m === "on_mouse_down");
    popup.menuFocus = { focus() { focused++; } };
    const root = presses(popup.render());
    assert.deepEqual(root.map(([, button]) => button), ["left", "right", "middle"]);
    for (const [, , handler] of root) handler({}, cx);
    assert.deepEqual([focused, stops], [3, 3]);

    popup.detailFocus = { focus() { focused++; } };
    Object.assign(popup, { mode: "skill-detail", detailSkill: { name: "x", path: "/x/SKILL.md" }, detailBlocks: ["text"] });
    const find = (el) => {
      if (!el?.calls) return null;
      if (el.calls.some(([m, id]) => m === "id" && String(id).startsWith("skill-detail-block-"))) return el;
      for (const [m, arg] of el.calls) {
        const hit = m === "child" ? find(arg) : m === "children" ? arg.map(find).find(Boolean) : null;
        if (hit) return hit;
      }
      return null;
    };
    const block = presses(find(popup.render()));
    assert.equal(block.length, 3);
    for (const [, , handler] of block) handler({}, cx);
    assert.deepEqual([focused, stops], [3, 6], "stops the press without moving focus");
  });

  test("Chips, segments and buttons keep their clicks, and Chats filter chips have 4px corners", () => {
    const cx = { notify() {}, spawn() {}, stop_propagation() { cx.stops++; }, stops: 0 };
    const find = (el, id) => {
      if (!el?.calls) return null;
      if (el.calls.some(([m, v]) => m === "id" && v === id)) return el;
      for (const [m, arg] of el.calls) {
        const hit = m === "child" ? find(arg, id) : m === "children" ? arg.map((c) => find(c, id)).find(Boolean) : null;
        if (hit) return hit;
      }
      return null;
    };
    const arg = (el, method) => el.calls.findLast(([m]) => m === method)?.[1];
    const did = [];
    const popup = Object.create(view);
    for (const name of ["sessionInput", "handoffInput", "input"]) popup[name] = { focus() { did.push(name); } };
    for (const name of ["toggleSessionFiltersMode", "refreshSessionsAfterFilterChange", "resumeCurrentSession", "showSettingsTab", "toggleSkillUserOnly", "cycleSkillSort", "enterSkillDetail", "insertSkill", "sendSkill", "openInEditor", "openInFiles"]) popup[name] = () => did.push(name);
    const click = (id, expected) => {
      did.length = 0;
      const stops = cx.stops;
      const el = find(popup.render(), id);
      assert.ok(el, id);
      assert.equal(el.calls.filter(([m]) => m === "on_click").length, 1, id);
      arg(el, "on_click")({}, cx);
      assert.deepEqual(did, expected, id);
      assert.ok(cx.stops > stops, `${id} stops its click`);
    };

    const session = { key: "pi:/a.jsonl", id: "a", agent: "pi", title: "Alpha", file: "/a.jsonl", cwd: "/w", updatedAt: 1 };
    Object.assign(popup, { mode: "sessions", sessionViewMode: "results", sessionSort: "best", sessionQuery: "", sessions: [session], sessionFilters: { ...model.EMPTY_SESSION_FILTERS, agent: "pi" } });
    for (const id of ["sess-chip-agent", "sess-chip-project", "sess-chip-days", "sess-chip-clear-all"]) assert.equal(arg(find(popup.render(), id), "rounded"), 4, id);
    click("sess-chip-agent", ["toggleSessionFiltersMode"]);
    click("sess-chip-clear-agent", ["refreshSessionsAfterFilterChange"]);
    assert.ok(!popup.sessionFilters.agent);
    click("sess-sort-newest", ["sessionInput"]);
    assert.equal(popup.sessionSort, "newest");
    popup.sessionViewMode = "filters";
    click("flt-done-btn", ["sessionInput"]);
    assert.equal(popup.sessionViewMode, "results");
    Object.assign(popup, { sessionViewMode: "preview", sessionPreviewTarget: session });
    click("preview-open-tab", ["resumeCurrentSession"]);
    click("preview-open-split", ["resumeCurrentSession"]);
    click("preview-back-btn", ["sessionInput"]);

    Object.assign(popup, { mode: "handoff", handoffTarget: "pi" });
    click("handoff-target-codex", ["handoffInput"]);
    assert.equal(popup.handoffTarget, "codex");
    popup.mode = "compaction-settings";
    click("settings-tab-handoff", ["showSettingsTab"]);

    const skill = { name: "x", path: "/x/SKILL.md", scope: "global" };
    Object.assign(popup, { mode: "picker", showSkillInfo: false, skillIndex: 0, filteredSkills: () => [skill] });
    click("skill-sort-pill", ["cycleSkillSort", "input"]);
    click("skill-user-only-pill", ["toggleSkillUserOnly", "input"]);
    click("read-skill-btn", ["enterSkillDetail"]);
    click("edit-skill-btn", ["openInEditor"]);
    click("open-skill-btn", ["openInFiles"]);
    click("skill-info-btn", ["input"]);
    assert.equal(popup.showSkillInfo, true);
    click("skill-info-close", ["input"]);
    assert.equal(popup.showSkillInfo, false);
    Object.assign(popup, { mode: "skill-detail", detailSkill: skill, detailBlocks: ["text"] });
    click("detail-insert-btn", ["insertSkill"]);
    click("detail-send-btn", ["sendSkill"]);
    click("detail-edit-btn", ["openInEditor"]);
    click("detail-open-btn", ["openInFiles"]);
  });

  test("Raw Tab is consumed in every session view", () => {
    for (const from of ["results", "filters", "preview"]) {
      const popup = Object.create(view);
      let stops = 0;
      Object.assign(popup, { mode: "sessions", sessionViewMode: from, lastTabAt: 0 });
      popup.handleSessionKey({ key: "tab", modifiers: {} }, { notify() {}, spawn() {}, stop_propagation() { stops++; } });
      assert.equal(stops, 1, from);
      assert.equal(popup.sessionViewMode, from === "filters" ? "results" : "filters");
    }
  });

  test("Chats bodies keep a fixed non-collapsing height inside the popup budget", () => {
    const overlay = JSON.parse(readFileSync(join(__dirname, "mod.json"), "utf8")).overlay;
    const childrenOf = (el) => el.calls.filter(([m]) => m === "child").map(([, c]) => c);
    const arg = (el, method) => el.calls.findLast(([m]) => m === method)?.[1];
    const session = { key: "pi:/a.jsonl", id: "a", agent: "pi", title: "Alpha", file: "/a.jsonl", cwd: "/w", updatedAt: 1 };
    const states = {
      empty: {},
      loading: { loadingSessions: true },
      error: { sessionError: "boom" },
      "no matches": { sessionQuery: "zzz", sessionSearchResults: { sessions: [], messages: [] } },
      results: { sessions: [session] },
      filters: { sessionViewMode: "filters" },
      "empty preview": { sessionViewMode: "preview" },
      preview: { sessionViewMode: "preview", sessionPreviewTarget: session },
    };
    const reset = { mode: "sessions", loadingSessions: false, sessionError: null, sessionQuery: "", sessionSearchResults: null, sessions: [], sessionViewMode: "results", sessionPreviewTarget: null };
    for (const [name, state] of Object.entries(states)) {
      Object.assign(view, reset, state);
      const root = view.render();
      const [header, chats, footer] = childrenOf(root);
      const column = [header, ...childrenOf(chats), footer];
      assert.equal(column.length, 5, `${name}: header, search, chips, body, footer`);
      for (const el of column) {
        // flex_1 sets flex-basis 0 and overrides h() on a v_flex main axis: the body collapsed to 0 px.
        const methods = el.calls.map(([m]) => m);
        assert.ok(arg(el, "h") > 0 && methods.includes("flex_none") && !methods.includes("flex_1"), `${name}: every section has a fixed height`);
      }
      const needed = column.reduce((sum, el) => sum + arg(el, "h"), 2 * arg(root, "border"));
      assert.ok(needed <= overlay.height, `${name}: needs ${needed}px, overlay is ${overlay.height}px`);
    }
  });

  // A throwaway Pi agent folder. Nothing here touches the real ~/.pi.
  const settings = await import("./compaction-settings.mjs");
  const handoff = await import("./handoff.mjs");
  const withPiHome = (fn) => {
    const root = mkdtempSync(join(tmpdir(), "pilot-settings-"));
    const agent = join(root, "agent");
    const project = join(root, "project");
    mkdirSync(agent);
    mkdirSync(join(project, ".pi"), { recursive: true });
    const env = { PI_CODING_AGENT_DIR: agent };
    const put = (path, value) => writeFileSync(join(root, path), typeof value === "string" ? value : JSON.stringify(value));
    const load = () => settings.loadSettings({ cwd: project, env });
    try {
      fn({ agent, project, env, put, load });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  test("compaction settings layer profile, overrides and a trusted project", () => withPiHome(({ project, env, put, load }) => {
    const profile = { models: [{ model: "a/one" }], thresholdPercent: 70, prompt: "profile" };
    put("agent/settings.json", { compactionModel: profile });
    settings.saveCompaction({ hardThresholdPercent: 80, promptFile: "p.md" }, env);
    const { compaction } = load();
    assert.equal(compaction.profileDefaults.hardThresholdPercent, 70);
    assert.equal(compaction.effective.hardThresholdPercent, 80);
    assert.equal(compaction.effective.promptFile, "p.md", "promptFile replaces the profile prompt");
    assert.equal(compaction.effective.prompt, undefined);

    put("project/.pi/settings.json", { compactionModel: { model: "b/two" } });
    assert.equal(load().compaction.hasProjectOverride, false, "untrusted project is ignored");
    put("agent/trust.json", { [realpathSync(project)]: true });
    assert.deepEqual(load().compaction.effective.models, [{ model: "b/two" }]);
    assert.deepEqual(load().compaction.editable.models, [{ model: "a/one" }], "the UI edits the user's values");
    put("project/.pi/settings.json", { compactionModel: false });
    assert.equal(load().compaction.effective, null);
  }));

  test("compaction saves are strict, keep other fields and never touch settings.json", () => withPiHome(({ agent, env, put, load }) => {
    const profile = JSON.stringify({ compactionModel: { model: "a/one", backgroundThresholdPercent: 55, hardThresholdPercent: 70 } });
    put("agent/settings.json", profile);
    const file = join(agent, "pi-compaction-model.json");
    const bad = [
      [{ hardThresholdPercent: 55 }, /must be below/], [{ backgroundThresholdPercent: 70 }, /must be below/],
      [{ hardThresholdPercent: 100 }, /10 to 99/], [{ models: [] }, /at least one/], [{ models: [{ model: "bare" }] }, /provider\/model/],
      [{ reasons: ["never"] }, /reasons/], [{ nope: 1 }, /Unknown setting/], [{ prompt: "x", promptFile: "y" }, /only one of/],
      [{ prompt: "x", promptPreset: "lean-fast" }, /only one of/], [{ promptPreset: "nope" }, /known preset/],
    ];
    for (const [patch, message] of bad) assert.throws(() => settings.saveCompaction(patch, env), message);
    assert.ok(!existsSync(file), "a rejected save writes nothing");

    settings.saveCompaction({ backgroundThresholdPercent: null }, env);
    settings.saveCompaction({ hardThresholdPercent: 50, compactOnExitMinTokens: 120000 }, env);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { backgroundThresholdPercent: null, hardThresholdPercent: 50, compactOnExitMinTokens: 120000 });
    assert.equal(load().compaction.effective.backgroundThresholdPercent, undefined, "null turns off a profile default");
    assert.deepEqual(readdirSync(agent).sort(), ["pi-compaction-model.json", "settings.json"], "no temp files left");
    assert.equal(readFileSync(join(agent, "settings.json"), "utf8"), profile);

    put("agent/pi-compaction-model.json", "{broken");
    assert.throws(() => settings.saveCompaction({ enabled: false }, env), /not a JSON object/);
    assert.equal(readFileSync(file, "utf8"), "{broken", "an unreadable file is not overwritten");
    const cli = spawnSync(process.execPath, [join(__dirname, "compaction-settings.mjs"), "reset-compaction"], { encoding: "utf8", env: { ...process.env, ...env } });
    assert.deepEqual(JSON.parse(cli.stdout).compaction.userOverrides, {});
    assert.ok(!existsSync(file));
  }));

  const presets = settings.COMPACTION_PROMPT_PRESETS;
  test("prompt presets are complete and their prompts hold the promised sections", () => {
    const sections = {
      "factory-anchored": ["Session Intent", "Decisions & Rationale", "File & Code State", "Verification & Errors", "Next Steps"],
      "claude-9-section": ["1. Primary Request and Intent", "2. Key Technical Concepts", "3. Files and Code Sections", "4. Errors and Fixes", "5. Problem Solving", "6. All User Messages", "7. Pending Tasks", "8. Current Work", "9. Next Step"],
      "codex-handoff": ["Goal & Constraints", "Progress", "Key Decisions", "Next Steps", "Critical References"],
      "debug-forensics": ["Symptom & Repro", "Exact Errors & Logs", "Hypotheses Tested", "Confirmed Findings", "Changes Tried", "Next Diagnostic Step"],
      "lead-orchestration": ["Active Goal & Scope", "Workers, Branches & Commits", "User Decisions & Standing Constraints", "Open Threads & Cards", "Verified vs Unverified", "Immediate Next Actions"],
      "lean-fast": ["Active Task", "Decisions & Constraints", "State", "Next"],
    };
    assert.deepEqual(presets.map((p) => p.id), Object.keys(sections));
    for (const preset of presets) {
      assert.deepEqual(Object.keys(preset), ["id", "label", "description", "prompt"]);
      assert.ok(preset.label && preset.description);
      assert.deepEqual([...preset.prompt.matchAll(/^## (.+)$/gm)].map((m) => m[1]), sections[preset.id], preset.id);
    }
    // Pi adds its own carry-over rule to every prompt; this preset must also merge in place.
    assert.match(presets[0].prompt, /<previous-summary>/);
  });

  test("promptPreset layers with prompt and promptFile as one setting", () => withPiHome(({ agent, env, put, load }) => {
    put("agent/settings.json", { compactionModel: { model: "a/one", promptPreset: "lean-fast" } });
    const saved = () => JSON.parse(readFileSync(join(agent, "pi-compaction-model.json"), "utf8"));
    const active = () => {
      const { prompt, promptFile, promptPreset } = load().compaction.effective;
      return { ...(prompt && { prompt }), ...(promptFile && { promptFile }), ...(promptPreset && { promptPreset }) };
    };
    assert.deepEqual(active(), { promptPreset: "lean-fast" });
    assert.deepEqual(load().compaction.presets, presets);
    for (const patch of [{ prompt: "mine" }, { promptPreset: "codex-handoff" }, { promptFile: "p.md" }, { promptPreset: "debug-forensics" }]) {
      settings.saveCompaction(patch, env);
      assert.deepEqual(saved(), patch, "the other two are cleared");
      assert.deepEqual(active(), patch, "and it beats the profile");
    }
    settings.saveCompaction({ prompt: null, promptFile: null, promptPreset: null }, env);
    assert.deepEqual(active(), {}, "null turns off the profile preset");
    for (const bad of [{ promptPreset: "nope" }, { promptPreset: "lean-fast", prompt: "x" }, { promptPreset: "lean-fast", prompt: "x", promptFile: "y" }]) {
      put("agent/pi-compaction-model.json", bad);
      assert.deepEqual(active(), {}, `${JSON.stringify(bad)} falls back to Pi's prompt`);
    }
  }));

  test("handoff settings save, fall back per field and shape the artifact", () => withPiHome(({ project, env, put, load }) => {
    settings.saveHandoff({ defaultPlacement: "tab", fixedModel: { provider: "a", model: "one", thinking: "low" } }, env);
    settings.saveHandoff({ fixedModel: null }, env);
    assert.deepEqual(load().handoff.userOverrides, { defaultPlacement: "tab" });
    assert.throws(() => settings.saveHandoff({ maxWorkingFiles: 0 }, env), /1 to 50/);
    put("agent/pi-handoff.json", { maxWorkingFiles: "many", includeTasks: false });
    assert.deepEqual(load().handoff.effective, { ...model.HANDOFF_DEFAULTS, includeTasks: false });

    const edits = ["/r/a.js", "/r/b.js"].map((path) => ({ type: "toolCall", name: "edit", arguments: { path } }));
    put("project/s.jsonl", [
      { role: "user", content: [{ type: "text", text: "fix it" }] },
      { role: "assistant", content: [{ type: "text", text: "done" }, ...edits] },
    ].map((message) => JSON.stringify({ type: "message", message })).join("\n"));
    execFileSync("git", ["init", "-q", "-b", "flag-branch", project]);
    const prompt = (config) => handoff.prepareHandoff({
      file: join(project, "s.jsonl"), agent: "pi", cwd: project, target: "pi", artifactDir: join(project, "out"), config: { ...model.HANDOFF_DEFAULTS, ...config },
    }).argv.join("\n");
    const listed = (text) => ["/r/a.js", "/r/b.js"].filter((path) => text.includes(path)).length;
    assert.match(prompt({}), /flag-branch/);
    assert.equal(listed(prompt({})), 2);
    assert.doesNotMatch(prompt({ includeGitState: false }), /flag-branch/);
    assert.equal(listed(prompt({ maxWorkingFiles: 1 })), 1);
    assert.equal(listed(prompt({ includeWorkingFiles: false })), 0);
  }));

  test("settings rows cycle, validate and report through effects", () => {
    const data = {
      compaction: { editable: { enabled: true, models: [{ model: "a/one", thinking: "low" }], reasons: ["manual", "threshold", "overflow"], attemptTimeoutSeconds: 90, backgroundThresholdPercent: 55, hardThresholdPercent: 70 }, userOverrides: {}, presets, models: [{ label: "One", provider: "a", model: "one", tier: "fast" }] },
      handoff: { effective: model.HANDOFF_DEFAULTS, userOverrides: {} },
    };
    const act = (tab, id) => model.settingsRows(tab, data).find((r) => r.id === id).activate();
    assert.deepEqual(act("compaction", "thinking"), { save: { models: [{ model: "a/one", thinking: "medium" }] } });
    assert.deepEqual(act("compaction", "reasons"), { save: { reasons: ["threshold", "overflow"] } });
    const background = act("compaction", "background").picker.options;
    assert.deepEqual(background.find((o) => o.label === "Off").effect, { save: { backgroundThresholdPercent: null } });
    const custom = background.at(-1).effect.input.parse;
    assert.deepEqual(custom("62%"), { save: { backgroundThresholdPercent: 62 } });
    for (const text of ["70", "abc", ""]) assert.match(custom(text).notice, /^Not saved/);
    assert.deepEqual(act("compaction", "exit").picker.options.at(-1).effect.input.parse("120k"), { save: { compactOnExitMinTokens: 120000 } });
    const picker = act("compaction", "model").picker;
    assert.equal(model.filterPickerOptions(picker, "one").length, 1);
    assert.deepEqual(model.filterPickerOptions(picker, "b/two").at(-1).effect, { save: { models: [{ model: "b/two", thinking: "low" }] } });
    assert.deepEqual(act("handoff", "maxWorkingFiles"), { save: { maxWorkingFiles: 10 } });
    assert.ok(act("handoff", "reset").notice, "nothing to reset");

    const promptRow = (config) => model.settingsRows("compaction", { compaction: { ...data.compaction, editable: { ...data.compaction.editable, ...config } } }).find((r) => r.id === "prompt");
    for (const [config, value, selected] of [
      [{}, "Pi default", "Pi default"],
      [{ promptPreset: "factory-anchored" }, "Factory anchored", "Factory anchored"],
      [{ prompt: "mine" }, "Custom inline", "Edit custom prompt…"],
      [{ promptFile: "p.md" }, "File: p.md", "Set prompt file path…"],
    ]) {
      assert.equal(promptRow(config).value, value);
      const { options } = promptRow(config).activate().picker;
      assert.deepEqual(options.map((o) => o.label), ["Pi default", ...presets.map((p) => p.label), "Edit custom prompt…", "Set prompt file path…"]);
      assert.deepEqual(options.filter((o) => o.selected).map((o) => o.label), [selected]);
      assert.equal(options.at(-2).effect.input.value, config.prompt ?? (config.promptPreset ? presets[0].prompt : ""), `${value}: editor text`);
    }

    // The same data drives the view: tabs, pickers and Back.
    const cx = { notify() {}, spawn() {}, stop_propagation() {} };
    const press = (key) => {
      view.lastBackAt = 0;
      view.handleSettingsKey({ key, modifiers: {} }, cx);
      assert.ok(view.render(), `${key}: renders`);
    };
    Object.assign(view, { settingsData: data, groupStack: [{ key: "s", label: "Session" }, { key: "c", label: "Compaction" }] });
    view.enterSettings("compaction", cx);
    press("tab");
    assert.equal(view.settingsTab, "handoff");
    view.stepTab(1, cx); // the same keypress, delivered again through keys.json
    assert.equal(view.settingsTab, "handoff", "one keypress switches once");
    press("left");
    press("down");
    press("enter");
    assert.equal(view.settingsDialogs.at(-1).picker.title, "Primary model");
    press("escape");
    assert.equal(view.settingsDialogs.length, 0);

    // The preset picker: j, k and Enter work, a choice saves, and the editor starts from the active preset.
    const runs = [];
    view.runSettings = (args) => runs.push([args[0], JSON.parse(args[2])]);
    data.compaction.editable.promptPreset = "factory-anchored";
    view.settingsIndex.compaction = model.settingsRows("compaction", data).findIndex((r) => r.id === "prompt");
    press("enter");
    assert.equal(view.settingsDialogs.at(-1).index, 1, "opens on the active preset");
    view.lastTabAt = 0;
    view.stepTab(1, cx);
    assert.equal(view.settingsDialogs.at(-1).index, 2);
    view.stepTab(-1, cx);
    assert.equal(view.settingsDialogs.at(-1).index, 1);
    press("j");
    press("enter");
    press("k");
    press("up");
    press("enter");
    assert.deepEqual(runs, [
      ["save-compaction", { promptPreset: "claude-9-section" }],
      ["save-compaction", { prompt: null, promptFile: null, promptPreset: null }],
    ]);
    press("up");
    press("up");
    press("enter");
    assert.equal(view.settingsDialogs.at(-1).input.value, presets[0].prompt);
    assert.equal(view.activeFocus(), view.settingsTextarea);
    view.stepTab(1, cx);
    view.stepTab(-1, cx);
    assert.equal(view.settingsDialogs.length, 2);
    assert.equal(view.activeFocus(), view.settingsTextarea);
    press("escape");
    assert.equal(view.settingsDialogs.length, 1, "Back returns to the picker");
    press("escape");
    delete view.runSettings;
    delete data.compaction.editable.promptPreset;
    press("escape");
    assert.deepEqual([view.mode, view.groupStack.length], ["menu", 2], "Back lands on the Compaction submenu");
    view.groupStack = [];
  });

  test("Chats search turns daemon-shape results into visible grouped rows", () => {
    const root = mkdtempSync(join(tmpdir(), "pilot-chats-rows-"));
    try {
      const fakeHome = join(root, "home");
      const piDir = join(fakeHome, ".pi", "agent", "sessions", "--Users-me-pods--");
      mkdirSync(piDir, { recursive: true });
      for (let n = 0; n < 4; n++) {
        writeFileSync(join(piDir, `2026-11-2${n}T10-00-00-000Z_pod-${n}.jsonl`), [
          JSON.stringify({ type: "session", id: `pod-${n}`, cwd: "/Users/me/pods" }),
          JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: `Cut podcast episode ${n} intro` }] } }),
          JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `Podcast episode ${n} trimmed.` }] } }),
        ].join("\n"));
      }
      const db = index.openIndexDb(join(root, "s.sqlite"));
      try {
        index.syncIndex(db, { home: fakeHome });
        const params = model.searchParamsFromUi({ query: "Podcast", limit: 12, messageLimit: 20 });
        const res = index.querySearchSessions(db, params.query, params);
        // Same normalization main.js applies to the daemon reply.
        const results = { sessions: res.sessions, messages: Array.isArray(res.messages) ? res.messages : [] };
        assert.ok(res.totalSessionsMatched >= 4);
        const rows = model.sessionResultRows(results, { sessionLimit: 3, messageLimit: 20 });
        const kinds = rows.map((r) => r.kind);
        assert.deepEqual(kinds.slice(0, 4), ["header", "session", "session", "session"]);
        assert.ok(kinds.includes("message"), "message hits render as rows");
        assert.ok(model.firstSelectable(rows) > 0, "a selectable row exists");
        assert.ok(rows.filter((r) => r.kind === "message").every((r) => /«podcast»/i.test(r.item.snippet || "")), "message rows carry highlights");
      } finally {
        db.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("UTF-8 stream decoder survives chunk boundaries without Latin-1 mojibake", () => {
    const text = "Lead «Job» «Hunt» briefs/\u2026 👑 ação »fim";
    const bytes = new Uint8Array(Buffer.from(JSON.stringify({ snippet: text }) + "\n", "utf8"));
    for (let size = 1; size <= 7; size++) {
      const dec = model.createUtf8StreamDecoder();
      let out = "";
      for (let i = 0; i < bytes.length; i += size) out += dec.push(bytes.subarray(i, i + size));
      out += dec.flush();
      assert.equal(JSON.parse(out).snippet, text, `chunk size ${size}`);
    }
    const dec = model.createUtf8StreamDecoder();
    assert.equal(dec.push(Array.from(Buffer.from("«x»", "utf8"))), "«x»", "plain byte arrays decode too");
    assert.equal(dec.push("already a string"), "already a string");
    assert.equal(model.decodeUtf8Bytes(new Uint8Array([0x41, 0xff, 0x42])), "A\ufffdB", "invalid bytes become U+FFFD");
  });

  // ---- Tag agent ----
  const prog = (key, name) => ({ key, name, agent: !["shell", "node"].includes(key), icon: null });
  const PI = prog("pi", "Pi"), CLAUDE = prog("claude", "Claude Code"), CODEX = prog("codex", "Codex"), SHELL = prog("shell", "zsh");
  const terminal = (address, extra = {}) => ({ address, state: "live", status: "idle", program: PI, labels: {}, parent: null, cwd: "/w/x", title: "", created_ms: 1, status_ms: 1, ...extra });
  const tagFixture = () => {
    const terminals = [
      terminal("t1", { program: SHELL, status: null, title: "me@host:~" }),
      terminal("t2", { labels: { "project.role": "lead", project: "agent-infra", "project.title": "Agent Infra" }, cwd: "/w/agent-infra" }),
      terminal("t3", { parent: "t2", status: "working", name: "ci-under-1min", labels: { project: "agent-infra", "project.role": "worker", "project.title": "Fast CI" }, cwd: "/u/dev/worktrees/agents2/ci-under-1min" }),
      terminal("t4", { parent: "t2", program: SHELL, status: null }),
      terminal("t5", { parent: "t4", program: CODEX, name: "nested-review", status: "error" }),
      terminal("t6", { labels: { "project.role": "chief", "project.title": "Shepherd" } }),
      terminal("t7", { program: CLAUDE, cwd: "/u/dev/worktrees/herdr/kb-docs-update", title: "✳ Refresh docs", status: "done" }),
      terminal("t8", { state: "exited", status: "done" }),
      terminal("t9", { parent: "t8", name: "orphan" }),
      terminal("jetson-herdr/t4", { program: CODEX, status: null }),
      terminal("t10", { created_ms: 5, program: CLAUDE, title: "Second in tab", status: "idle" }),
    ];
    const inTab = { t1: "tb0", t2: "tb1", t6: "tb2", t7: "tb3", t10: "tb3", "jetson-herdr/t4": "tb4" };
    const panes = Object.entries(inTab).map(([address, tab]) => ({ pane: `p-${address}`, terminal: address, tab, name: null, cwd: null, branch: address === "t7" ? "docs/kb-refresh" : null }));
    const tab = (id, name, named = true) => ({ id, name, named });
    const spaces = [
      { id: "s1", name: "Agent Infra", tabs: [tab("tb0", "1", false), tab("tb1", "👑 Agent Infra Lead")] },
      { id: "s2", name: "Shepherd", tabs: [tab("tb2", "Restore TalkTo Delivery")] },
      { id: "s3", name: "Herdr Extensions", tabs: [tab("tb3", "📚 Knowledge Base")] },
      { id: "s4", name: "iurysza", tabs: [tab("tb4", "Remote Worker")] },
    ];
    return { terminals, panes, spaces, agents: [] };
  };
  const collect = (opts) => model.collectAgentEntries(tagFixture(), opts);
  const byId = (list) => Object.fromEntries(list.map((e) => [e.address, e]));

  test("collectAgentEntries lists live agents with sidebar names and drops shells and finished terminals", () => {
    const at = byId(collect());
    assert.deepEqual(Object.keys(at).sort(), ["jetson-herdr/t4", "t10", "t2", "t3", "t5", "t6", "t7", "t9"]);
    assert.equal(at.t6.name, "Shepherd");
    assert.equal(at.t6.role, "chief");
    assert.equal(byId(collect({ chiefAlias: "HAL" })).t6.name, "HAL");
    assert.equal(at.t2.name, "Agent Infra", "a Lead goes by its project");
    assert.equal(at.t2.role, "lead");
    assert.equal(at.t7.name, "Knowledge Base", "tab name without its emoji");
    assert.equal(at.t7.worktree, "kb-docs-update");
    assert.equal(at.t7.branch, "docs/kb-refresh");
    assert.equal(at.t10.name, "Second in tab", "a later agent in the tab keeps its own title");
    assert.equal(at["jetson-herdr/t4"].name, "Remote Worker");
    assert.equal(at["jetson-herdr/t4"].agentId, "codex");
  });

  test("collectAgentEntries nests pane-less sub-agents, through shells, and drops dead parents", () => {
    const at = byId(collect());
    assert.deepEqual([at.t3.name, at.t3.role, at.t3.parentAddress, at.t3.parentName, at.t3.spaceName], ["Fast CI", "subagent", "t2", "Agent Infra", "Agent Infra"]);
    assert.deepEqual([at.t5.name, at.t5.parentAddress, at.t5.status], ["nested-review", "t2", "blocked"]);
    assert.deepEqual([at.t9.role, at.t9.name], ["agent", "orphan"]);
    const [bridge] = model.collectAgentEntries({ terminals: [terminal("t1", { name: "grokbot-bridge", title: "pi | grokbot-task-1", cwd: "/w/grokbot-bridge" })] });
    assert.equal(bridge.name, "grokbot-bridge", "pane-less top-level agent goes by its own name");
    const loop = model.collectAgentEntries({ terminals: [terminal("t1", { parent: "t2" }), terminal("t2", { parent: "t1" })] });
    assert.equal(loop.length, 2, "a parent loop terminates and loses nobody");
  });

  test("collectAgentEntries orders Chief, urgent groups with their sub-agents, then self", () => {
    const list = collect({ self: "t7" });
    assert.deepEqual(list.slice(0, 4).map((e) => e.address), ["t6", "t2", "t3", "t5"]);
    assert.equal(list[1].status, "blocked", "a stuck sub-agent marks its parent");
    assert.equal(list.at(-1).address, "t7");
    assert.deepEqual(list.filter((e) => e.isSelf).map((e) => e.address), ["t7"]);
  });

  test("collectAgentEntries follows sidebar name precedence and skips untelling titles", () => {
    const one = (k, { tabName = null, pane = {}, opts } = {}) => model.collectAgentEntries({
      terminals: [terminal("t1", k)],
      panes: [{ pane: "p", terminal: "t1", tab: "tb", name: null, ...pane }],
      spaces: [{ id: "s", name: "Space", tabs: [{ id: "tb", name: tabName ?? "1", named: Boolean(tabName) }] }],
    }, opts)[0].name;
    assert.equal(one({ labels: { "pi.session": "Pi name", "smart-rename.pane": "Smart" } }, { tabName: "Tab", pane: { name: "Smart" } }), "Smart");
    assert.equal(one({ labels: { "pi.session": "Pi name" } }, { tabName: "Tab", pane: { name: "Typed" } }), "Pi name");
    assert.equal(one({}, { tabName: "Tab", pane: { name: "Typed" } }), "Typed");
    assert.equal(one({ title: "Some work" }, { tabName: "Tab" }), "Tab");
    assert.equal(one({ title: "π - Fix login - x" }), "Fix login");
    for (const title of ["pi", "~/dev/x", "me@host:~/dev", "x", "agy --conversation f63b269d", "f63b269d-ce04-4314-8687-2ee15f200000"]) {
      assert.equal(one({ title }), "Pi", title);
    }
    assert.equal(one({ title: "OC | Old session" }), "Pi", "another harness's leftover title");
    assert.equal(one({ title: "pi" }, { opts: { sessionTitles: { t1: "Resolved title" } } }), "Resolved title");
  });

  test("filterAgentEntries searches every sidebar field and needs all words", () => {
    const list = collect();
    const ids = (q) => model.filterAgentEntries(list, q).map((e) => e.address);
    assert.equal(ids("").length, list.length);
    assert.equal(ids("knowledge")[0], "t7");
    assert.deepEqual(ids("refresh docs"), ["t7"], "raw title");
    assert.equal(ids("t3")[0], "t3");
    assert.deepEqual(ids("jetson-herdr/t4"), ["jetson-herdr/t4"]);
    assert.equal(ids("t4")[0], "jetson-herdr/t4", "remote id without its machine");
    assert.deepEqual(ids("herdr extensions knowledge"), ["t7", "t10"], "space, then its tab name");
    assert.deepEqual(ids("kb-docs"), ["t7"], "worktree");
    assert.deepEqual(ids("docs/kb"), ["t7"], "branch");
    assert.deepEqual(ids("agent infra ci"), ["t3"], "parent or project with name");
    assert.deepEqual(ids("kb t7"), ["t7"], "initials with id");
    assert.equal(ids("agent infra")[0], "t2", "name match outranks parent match");
    assert.ok(ids("antigravity").length === 0 && ids("claude-code").includes("t7"), "harness aliases");
    assert.equal(ids("chief")[0], "t6");
    assert.deepEqual(ids("@Fast CI"), ["t3"]);
    assert.deepEqual(ids("knowledge zzz"), []);
  });

  test("formatAgentTag matches the contract per harness", () => {
    const e = { name: "Knowledge Base", address: "t336" };
    assert.equal(model.formatAgentTag(e, "pi"), "@Knowledge Base - t336 ");
    for (const id of ["claude", "codex", "agy", "cursor", "opencode"]) {
      assert.equal(model.formatAgentTag(e, id), "@Knowledge Base - t336 [Herdr agent: hc get/read/send/wait t336] ");
    }
    assert.equal(model.formatAgentTag(e, "shell"), "@Knowledge Base - t336 ");
    assert.equal(model.formatAgentTag({ name: "Remote", address: "jetson-herdr/t4" }, "pi"), "@Remote - jetson-herdr/t4 ");
    assert.equal(model.formatAgentTag({ name: "👑 A\nb\u001b[201~ @c", address: "t1" }, "pi"), "@A b [201~ c - t1 ", "one line, no control characters");
    assert.equal(model.formatAgentTag({ name: "Cash & `rm` $(x); [y]", address: "t1" }, "shell"), "@Cash rm x y - t1 ");
    assert.equal(model.formatAgentTag(null, "pi"), "");
  });

  test("home menu wires t to Tag agent for every harness", () => {
    for (const id of Object.keys(model.AGENTS)) {
      const find = model.buildHomeSections(id, { agentCount: 8 }).find((s) => s.title === "Find");
      const hit = model.menuChordHit(find.items, "t");
      assert.equal(hit.row.label, "Tag agent");
      assert.equal(hit.row.kind, "agents");
      assert.match(hit.row.description, /\b8\b/, "shows the live agent count");
    }
  });

  console.log(`All ${passed} checks passed.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
