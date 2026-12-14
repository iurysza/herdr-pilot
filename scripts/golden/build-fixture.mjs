// Builds a golden-parity fixture DB with the real Node indexer.
// Usage: node scripts/golden/build-fixture.mjs <outDir>
// Writes <outDir>/home (fake $HOME) and <outDir>/sessions.sqlite.
import { mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const index = await import(resolve(here, "../../mod/pilot/session-index.mjs"));

const out = resolve(process.argv[2] || "");
if (!process.argv[2]) { console.error("usage: build-fixture.mjs <outDir>"); process.exit(2); }
const home = join(out, "home");
const dbPath = join(out, "sessions.sqlite");
const now = Date.now();
const H = 3_600_000, D = 24 * H;

const piText = (text) => [{ type: "text", text }];
const iso = (ms) => new Date(ms).toISOString();

function pi(dirSlug, name, { id, cwd, branch, label, turns, ageMs, tools = [] }) {
  const dir = join(home, ".pi", "agent", "sessions", dirSlug);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  const t = now - ageMs;
  const lines = [JSON.stringify({ type: "session", id, cwd, branch, timestamp: iso(t - turns.length * 1000) })];
  if (label) lines.push(JSON.stringify({ type: "session_info", name: label }));
  lines.push(JSON.stringify({ type: "model_change", modelId: "claude-opus-5-5" }));
  turns.forEach(([role, text], i) => {
    const content = piText(text);
    if (role === "assistant" && tools[i]) content.push({ type: "toolCall", ...tools[i] });
    lines.push(JSON.stringify({ type: "message", timestamp: iso(t - (turns.length - i) * 1000), message: { role, content } }));
  });
  writeFileSync(file, lines.join("\n") + "\n");
  utimesSync(file, t / 1000, t / 1000);
  return file;
}

function claude(slug, id, { cwd, branch, summary, turns, ageMs }) {
  const dir = join(home, ".claude", "projects", slug);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.jsonl`);
  const t = now - ageMs;
  const lines = [];
  if (summary) lines.push(JSON.stringify({ type: "summary", summary }));
  turns.forEach(([role, text], i) => {
    lines.push(JSON.stringify({
      type: role, cwd, gitBranch: branch, timestamp: iso(t - (turns.length - i) * 1000),
      message: role === "assistant" ? { model: "claude-fable-5-1", content: [{ type: "text", text }] } : { content: text },
    }));
  });
  writeFileSync(file, lines.join("\n") + "\n");
  utimesSync(file, t / 1000, t / 1000);
  return file;
}

const long = Array.from({ length: 60 }, (_, i) => `Paragraph ${i} about the espresso grinder burr carrier and its alignment shims.`).join(" ");

pi("--Users-me-pilot--", "2026-12-14T10-00-00-000Z_aaaa.jsonl", {
  id: "11111111-aaaa-4aaa-8aaa-111111111111", cwd: "/Users/me/pilot", branch: "main",
  label: "Espresso grinder alignment 👑", ageMs: 2 * H,
  turns: [
    ["user", "Fix the espresso grinder alignment, the burr carrier wobbles 👑 badly"],
    ["assistant", "Aligned the burr carrier cleanly. Ação concluída em São Paulo."],
    ["user", "Now check leader.back routing and the session-index cache"],
    ["assistant", long],
    ["user", "/skill:writing tighten the README intro"],
    ["assistant", "Tightened. Loaded the writing skill."],
  ],
  tools: { 5: { name: "skill", arguments: { skill: "writing" } } },
});
pi("--Users-me-pilot--", "2026-12-12T09-00-00-000Z_bbbb.jsonl", {
  id: "22222222-bbbb-4bbb-8bbb-222222222222", cwd: "/Users/me/pilot", branch: "feat/search",
  ageMs: 2 * D,
  turns: [
    ["user", "Design the session search ranking: bm25 plus recency"],
    ["assistant", "Best match blends bm25 with a recency boost; newest sorts by time."],
    ["user", "What about São Paulo and ação with diacritics?"],
    ["assistant", "unicode61 remove_diacritics 2 folds them: sao paulo matches São Paulo, acao matches ação."],
  ],
});
pi("--Users-me-thoughtbox--", "2026-12-01T09-00-00-000Z_cccc.jsonl", {
  id: "33333333-cccc-4ccc-8ccc-333333333333", cwd: "/Users/me/thoughtbox", branch: "quiet-md",
  label: "Thoughtbox editor rewrite", ageMs: 13 * D,
  turns: [
    ["user", "Port the markdown editor to Rust, keep the caret behaviour"],
    ["assistant", "Ported the caret model; grinderless build passes. Read ~/.agents/skills/frontend-design/SKILL.md first."],
  ],
  tools: { 1: { name: "read", arguments: { path: "/Users/me/.agents/skills/frontend-design/SKILL.md" } } },
});
claude("-Users-me-pilot", "cl-0001", {
  cwd: "/Users/me/pilot", branch: "main", summary: "Plannotator overlay focus", ageMs: 5 * H,
  turns: [
    ["user", "Debug plannotator overlay focus, Esc does nothing"],
    ["assistant", "Routed Esc through leader.back; overlay focus restored."],
    ["user", "Also espresso? no, just the grinder joke"],
    ["assistant", "Noted the grinder joke."],
  ],
});
claude("-Users-me-dotfiles", "cl-0002", {
  cwd: "/private/tmp/dotfiles/", branch: "", ageMs: 40 * D,
  turns: [
    ["user", "Set up chezmoi for neovim config"],
    ["assistant", "chezmoi add ~/.config/nvim done."],
  ],
});

const db = index.openIndexDb(dbPath);
const res = index.syncIndex(db, { home });
db.close();
process.stdout.write(JSON.stringify({ ok: true, dbPath, home, indexed: res.indexed }) + "\n");
