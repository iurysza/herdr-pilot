// Pure logic for Pilot (zero `herdr` or `gpui-kit` imports so Node checks run directly).
// Harness detection, per-harness command/skill adapters, skill frontmatter & categories,
// fuzzy search, home chord menu, last-response extraction, and Plannotator result parsing.

export const AGENTS = {
  pi: { id: "pi", label: "Pi", tone: "ansi5" },
  agy: { id: "agy", label: "Antigravity", tone: "ansi4" },
  claude: { id: "claude", label: "Claude Code", tone: "ansi3" },
  codex: { id: "codex", label: "Codex", tone: "ansi2" },
  cursor: { id: "cursor", label: "Cursor", tone: "ansi6" },
  opencode: { id: "opencode", label: "OpenCode", tone: "ansi4" },
  shell: { id: "shell", label: "Shell", tone: "dim" },
};

const APP_MAP = {
  pi: "pi",
  antigravity: "agy", agy: "agy",
  "claude-code": "claude", claude: "claude",
  codex: "codex",
  cursor: "cursor", "cursor-agent": "cursor",
  opencode: "opencode",
};

const BIN_MAP = { ...APP_MAP, agent: "cursor" };

export const baseName = (p) => (p ? String(p).replace(/\/+$/, "").split("/").pop() || "" : "");

export function parseTerminalAddress(terminal) {
  const raw = String(terminal || "").trim();
  const slash = raw.indexOf("/");
  if (slash > 0 && slash < raw.length - 1) {
    return { machine: raw.slice(0, slash), localId: raw.slice(slash + 1), address: raw };
  }
  return { machine: null, localId: raw, address: raw };
}

export function detectAgent(info, agentEntry = null) {
  if (info?.labels?.["pi.session.file"] || info?.labels?.["pi.session"]?.startsWith("/")) return "pi";
  for (const raw of [info?.status?.app, agentEntry?.app, agentEntry?.program?.key]) {
    const hit = typeof raw === "string" ? APP_MAP[raw.toLowerCase()] : null;
    if (hit) return hit;
  }
  const cmds = [info?.foreground?.argv?.[0], info?.foreground?.name, info?.argv?.[0]];
  for (const raw of cmds) {
    if (typeof raw !== "string" || !raw) continue;
    const base = baseName(raw).replace(/^-+/, "").toLowerCase();
    if (BIN_MAP[base]) return BIN_MAP[base];
  }
  for (const arg of [...(info?.foreground?.argv ?? []), ...(info?.argv ?? [])]) {
    if (typeof arg !== "string" || !arg || arg.startsWith("-")) continue;
    const base = baseName(arg).toLowerCase();
    if (APP_MAP[base]) return APP_MAP[base];
  }
  return "shell";
}

export function extractFlag(argv, flags) {
  if (!Array.isArray(argv)) return null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (typeof a !== "string") continue;
    if (flags.includes(a) && typeof argv[i + 1] === "string" && !argv[i + 1].startsWith("-")) return argv[i + 1];
    for (const f of flags) {
      if (a.startsWith(f + "=")) return a.slice(f.length + 1) || null;
    }
  }
  return null;
}

// Per-harness adapters: skill invocation syntax, skill directories, and session commands.
export const HARNESS_ADAPTERS = {
  pi: {
    skillText: (name) => `/skill:${name} `,
    skillDirs: (home, cwd) => [
      ...(cwd ? [`${cwd}/.pi/skills`, `${cwd}/.agents/skills`] : []),
      `${home}/.pi/agent/skills`,
      `${home}/.agents/skills`,
    ],
    session: { new: "/new", resume: "/resume", compact: "/compact", quit: "/quit" },
  },
  claude: {
    skillText: (name) => `/${name} `,
    skillDirs: (home, cwd) => [
      ...(cwd ? [`${cwd}/.claude/skills`, `${cwd}/.agents/skills`] : []),
      `${home}/.claude/skills`,
      `${home}/.agents/skills`,
    ],
    session: { new: "/clear", resume: "/resume", compact: "/compact", quit: "/exit" },
  },
  codex: {
    skillText: (name) => `$${name} `,
    skillDirs: (home, cwd) => [
      ...(cwd ? [`${cwd}/.agents/skills`] : []),
      `${home}/.codex/skills`,
      `${home}/.agents/skills`,
    ],
    session: { new: "/new", resume: "/resume", compact: "/compact", quit: "/exit" },
  },
  agy: {
    skillText: (name) => `/${name} `,
    skillDirs: (home, cwd) => [
      ...(cwd ? [`${cwd}/.agents/skills`] : []),
      `${home}/.gemini/config/skills`,
      `${home}/.agents/skills`,
    ],
    session: { new: "/new", resume: null, compact: "/compact", quit: "/exit" },
  },
  cursor: {
    skillText: (name) => `/${name} `,
    skillDirs: (home, cwd) => [
      ...(cwd ? [`${cwd}/.cursor/skills`, `${cwd}/.agents/skills`] : []),
      `${home}/.cursor/skills`,
      `${home}/.agents/skills`,
    ],
    session: { new: "/new", resume: null, compact: "/compact", quit: "/exit" },
  },
  opencode: {
    skillText: (name) => `/${name} `,
    skillDirs: (home, cwd) => [
      ...(cwd ? [`${cwd}/.opencode/skills`, `${cwd}/.agents/skills`] : []),
      `${home}/.config/opencode/skills`,
      `${home}/.agents/skills`,
    ],
    session: { new: "/new", resume: "/sessions", compact: "/compact", quit: "/exit" },
  },
  shell: {
    skillText: (name) => `/${name} `,
    skillDirs: (home, cwd) => [
      ...(cwd ? [`${cwd}/.agents/skills`, `${cwd}/.claude/skills`, `${cwd}/.pi/skills`] : []),
      `${home}/.agents/skills`,
      `${home}/.claude/skills`,
      `${home}/.pi/agent/skills`,
    ],
    session: { new: null, resume: null, compact: null, quit: null },
  },
};

export const adapterFor = (agentId) => HARNESS_ADAPTERS[agentId] ?? HARNESS_ADAPTERS.shell;

// Skill categories matching Pi Leader Key's ordering.
export const SKILL_CATEGORIES = [
  { id: "writing-style", label: "Writing & voice", order: 0 },
  { id: "planning-architecture", label: "Planning & architecture", order: 1 },
  { id: "development", label: "Development", order: 2 },
  { id: "review-verification", label: "Review & verification", order: 3 },
  { id: "visual-media", label: "Visual & media", order: 4 },
  { id: "browser-automation", label: "Browser & automation", order: 5 },
  { id: "agent-workspace", label: "Agents & workspace", order: 6 },
];

export const OTHER_CATEGORY = { id: "other", label: "Other", order: 9999 };
const CATEGORY_BY_ID = new Map(SKILL_CATEGORIES.map((c) => [c.id, c]));

function titleize(id) {
  return id.split(/[^a-zA-Z0-9]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") || id;
}

export function resolveCategory(categoryId) {
  if (!categoryId || categoryId === OTHER_CATEGORY.id) return OTHER_CATEGORY;
  return CATEGORY_BY_ID.get(categoryId) ?? { id: categoryId, label: titleize(categoryId), order: SKILL_CATEGORIES.length };
}

function unquoteYaml(val) {
  const s = val.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, " ");
  }
  return s;
}

// Lightweight frontmatter parser for SKILL.md (handles quoted strings, folded/literal blocks, nested metadata.category, and disable-model-invocation).
export function parseSkillFrontmatter(content) {
  if (typeof content !== "string" || !content.startsWith("---")) {
    return { name: "", description: "", category: undefined, userOnly: false, body: content ?? "" };
  }
  const end = content.indexOf("\n---", 3);
  if (end < 0) return { name: "", description: "", category: undefined, userOnly: false, body: content };
  const fm = content.slice(3, end).replace(/^\r?\n/, "");
  const body = content.slice(end + 4).replace(/^\r?\n/, "");

  let name = "", description = "", category = undefined, userOnly = false;
  let inMetadata = false;
  const lines = fm.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) inMetadata = false;
    const m = /^(\s*)([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const [, pad, key, rawVal] = m;
    if (pad.length === 0) {
      if (key === "metadata") { inMetadata = true; continue; }
      if (key === "name") { name = unquoteYaml(rawVal); continue; }
      if (key === "disable-model-invocation") {
        userOnly = unquoteYaml(rawVal).toLowerCase() === "true";
        continue;
      }
      if (key === "description") {
        if (rawVal === "|" || rawVal === ">" || rawVal === "|-" || rawVal === ">-" || rawVal === "") {
          const buf = [];
          while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || !lines[i + 1].trim())) {
            i++;
            if (lines[i].trim()) buf.push(lines[i].trim());
          }
          description = buf.join(" ");
        } else {
          description = unquoteYaml(rawVal);
        }
      }
    } else if (inMetadata && key === "category") {
      const c = unquoteYaml(rawVal);
      if (c) category = c;
    }
  }
  return { name, description, category, userOnly, body };
}

const BUILTIN_SLASH_COMMANDS = new Set([
  "new", "clear", "compact", "exit", "quit", "help", "model", "status", "login", "logout",
  "resume", "cost", "settings", "config", "init", "memory", "doctor", "bug", "review",
  "mcp", "agents", "hooks", "permissions", "vim", "theme", "terminal-setup", "upgrade",
  "release-notes", "ide", "add-dir", "export", "context", "todos", "bashes", "plugin",
  "reload", "session", "tree", "fork", "name", "hotkeys", "scoped-models", "share", "copy",
]);

// Extract a skill folder name from a local SKILL.md path (ignoring remote URLs).
export function skillNameFromPath(rawPath) {
  if (typeof rawPath !== "string") return null;
  let p = rawPath.trim();
  while (p.length >= 2 && ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'")))) {
    p = p.slice(1, -1).trim();
  }
  if (!p || /^https?:\/\//i.test(p)) return null;
  const m = /(?:^|[\\/])([A-Za-z0-9._-]+)[\\/]SKILL\.md$/i.exec(p);
  if (!m) return null;
  const name = m[1].trim();
  if (!name || name === "." || name === "..") return null;
  return name.toLowerCase();
}

// Extract explicitly invoked skill names from a user prompt or Pi expanded <skill name="..."> block.
export function extractPromptSkillNames(text, agent = "") {
  if (typeof text !== "string" || !text.trim()) return [];
  const found = new Set();
  const add = (raw) => {
    const clean = String(raw || "").trim().toLowerCase();
    if (clean && !BUILTIN_SLASH_COMMANDS.has(clean)) found.add(clean);
  };

  // Pi expanded skill XML: <skill name="writing" location="...">
  for (const m of text.matchAll(/<skill\s+[^>]*\bname=["']([A-Za-z0-9._-]+)["']/gi)) {
    add(m[1]);
  }
  // Pi explicit command: /skill:<name>
  for (const m of text.matchAll(/(?:^|\s)\/skill:([A-Za-z0-9._-]+)(?=$|\s|[,.:;!?])/gi)) {
    add(m[1]);
  }
  // Claude slash command wrapper: <command-name>/writing</command-name>
  for (const m of text.matchAll(/<command-name>\s*\/?([A-Za-z0-9._:-]+)\s*<\/command-name>/gi)) {
    const raw = m[1].includes(":") ? m[1].split(":").pop() : m[1];
    add(raw);
  }
  // Codex $skill trigger (only lowercase kebab/slug tokens, avoiding $HOME / $PATH / $1)
  if (agent === "codex") {
    for (const m of text.matchAll(/(?:^|\s)\$([a-z][a-z0-9-]{1,48})(?=$|\s|[,.:;!?])/g)) {
      add(m[1]);
    }
  }
  // Leading /<skill-name> slash command at the start of a user prompt
  const lead = /^\s*\/([a-z][a-z0-9._-]{1,48})(?=$|\s)/i.exec(text);
  if (lead && !lead[1].includes("/")) {
    add(lead[1]);
  }
  return [...found];
}

function normalizeTitleKey(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

// Drop a redundant leading `# Heading` when it repeats the skill name shown right above.
export function stripLeadingTitle(body, skillName = "") {
  if (typeof body !== "string" || !body.trim()) return "";
  const lines = body.split(/\r?\n/);
  let first = 0;
  while (first < lines.length && !lines[first].trim()) first++;
  const m = /^#\s+(.+?)\s*$/.exec(lines[first] || "");
  if (m && skillName && normalizeTitleKey(m[1]) === normalizeTitleKey(skillName)) {
    first++;
    while (first < lines.length && !lines[first].trim()) first++;
    return lines.slice(first).join("\n");
  }
  return lines.slice(first).join("\n");
}

export function previewOfBody(body, maxLines = 22, maxChars = 1200) {
  if (typeof body !== "string" || !body.trim()) return "";
  const rawLines = body
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l, idx, arr) => !(l === "" && (idx === 0 || arr[idx - 1] === "")));

  const out = [];
  let chars = 0;
  let inFence = false;
  let truncated = false;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (out.length >= maxLines || (chars > 0 && chars + line.length + 1 > maxChars)) {
      truncated = true;
      break;
    }
    if (/^\s*```/.test(line)) inFence = !inFence;
    out.push(line);
    chars += line.length + 1;
  }
  if (inFence) out.push("```");
  const joined = out.join("\n").trim();
  if (!truncated && rawLines.length <= out.length) return joined;
  return joined;
}

// Split a Markdown document into top-level renderable blocks while keeping fenced code blocks and tables intact.
export function splitMarkdownBlocks(body) {
  if (typeof body !== "string" || !body.trim()) return [];
  const lines = body.split(/\r?\n/);
  const blocks = [];
  let buf = [];
  let inFence = false;

  const flush = () => {
    const text = buf.join("\n").trim();
    if (text) blocks.push(text);
    buf = [];
  };

  for (const line of lines) {
    const isFence = /^\s*```/.test(line);
    if (isFence) {
      inFence = !inFence;
      buf.push(line);
      if (!inFence) flush();
      continue;
    }
    if (inFence) {
      buf.push(line);
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    // Start a new block on headings so each section is a clean scroll target.
    if (/^#{1,6}\s+/.test(line) && buf.length > 0) {
      flush();
    }
    buf.push(line);
  }
  if (inFence) buf.push("```");
  flush();
  return blocks;
}

// Fuzzy scoring: exact prefix > substring > ordered subsequence across name, category, description.
export function scoreSkill(skill, rawQuery) {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return 1;
  const name = skill.name.toLowerCase();
  const cat = (skill.categoryLabel ?? "").toLowerCase();
  const desc = (skill.description ?? "").toLowerCase();
  if (name === q) return 1000;
  if (name.startsWith(q)) return 800 - (name.length - q.length);
  const idx = name.indexOf(q);
  if (idx >= 0) return 600 - idx * 4;
  // Ordered subsequence on name
  let ni = 0, span = 0, first = -1;
  for (let qi = 0; qi < q.length; qi++) {
    const pos = name.indexOf(q[qi], ni);
    if (pos < 0) { ni = -1; break; }
    if (first < 0) first = pos;
    span = pos - first;
    ni = pos + 1;
  }
  if (ni >= 0) return 400 - span * 2;
  const hay = `${cat} ${desc}`;
  const tokens = q.split(/\s+/).filter(Boolean);
  if (tokens.every((t) => hay.includes(t) || name.includes(t))) {
    return 200 + (cat.includes(q) ? 50 : 0);
  }
  return 0;
}

export const SKILL_SORTS = [
  { id: "uses", label: "Most used" },
  { id: "recent", label: "Recent" },
  { id: "category", label: "Category" },
  { id: "name", label: "A–Z" },
];

export function sortSkills(skills, sortMode = "category", usageMap = null, activeAgent = "shell") {
  const list = [...skills];
  const get = (name) => usageMap?.[String(name || "").toLowerCase()] ?? null;
  const harnessCount = (entry) => {
    if (!entry) return 0;
    if (activeAgent && activeAgent !== "shell") return Number(entry.byAgent?.[activeAgent]) || 0;
    return Number(entry.total) || 0;
  };
  const totalCount = (entry) => Number(entry?.total) || 0;
  const lastUsed = (entry) => Number(entry?.lastUsedAt) || 0;

  if (sortMode === "name") {
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }
  if (sortMode === "uses") {
    return list.sort((a, b) => {
      const ea = get(a.name), eb = get(b.name);
      return (harnessCount(eb) - harnessCount(ea))
        || (totalCount(eb) - totalCount(ea))
        || (lastUsed(eb) - lastUsed(ea))
        || a.name.localeCompare(b.name);
    });
  }
  if (sortMode === "recent") {
    return list.sort((a, b) => {
      const ea = get(a.name), eb = get(b.name);
      return (lastUsed(eb) - lastUsed(ea))
        || (totalCount(eb) - totalCount(ea))
        || a.name.localeCompare(b.name);
    });
  }
  return list.sort((a, b) =>
    (a.categoryOrder ?? 9999) - (b.categoryOrder ?? 9999)
    || (a.scope === "project" ? 0 : 1) - (b.scope === "project" ? 0 : 1)
    || a.name.localeCompare(b.name));
}

export function filterSkills(skills, query = "", categoryId = "all", sortMode = "uses", usageMap = null, activeAgent = "shell", userOnly = false) {
  const pool = userOnly ? skills.filter((s) => Boolean(s.userOnly)) : skills;
  const scoped = categoryId && categoryId !== "all"
    ? pool.filter((s) => s.categoryId === categoryId)
    : pool;
  const q = query.trim();
  if (!q) {
    return sortSkills(scoped, sortMode, usageMap, activeAgent);
  }
  return scoped
    .map((s) => ({ s, score: scoreSkill(s, q) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.s.name.localeCompare(b.s.name))
    .map(({ s }) => s);
}

export function categoriesForSkills(skills) {
  const counts = new Map();
  for (const s of skills) {
    const prev = counts.get(s.categoryId);
    if (prev) prev.count++;
    else counts.set(s.categoryId, { id: s.categoryId, label: s.categoryLabel, order: s.categoryOrder, count: 1 });
  }
  const sorted = [...counts.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
  return [{ id: "all", label: "All", order: -1, count: skills.length }, ...sorted];
}

// Compute horizontal pill positions and the scroll offset that keeps the active pill centered and visible.
export function layoutStrip(widths, activeIndex, viewportW, gap = 6) {
  const positions = [];
  let x = 0;
  for (let i = 0; i < widths.length; i++) {
    const w = Math.max(0, Number(widths[i]) || 0);
    positions.push({ x, w });
    x += w + gap;
  }
  const totalW = widths.length ? x - gap : 0;
  const maxLeft = Math.max(0, totalW - viewportW);
  if (activeIndex < 0 || activeIndex >= positions.length || maxLeft === 0) {
    return { positions, totalW, maxLeft, left: 0 };
  }
  const active = positions[activeIndex];
  const ideal = active.x + active.w / 2 - viewportW / 2;
  const left = Math.max(0, Math.min(ideal, maxLeft));
  return { positions, totalW, maxLeft, left };
}

// Home chord menu definition.
export function buildHomeSections(agentId, { skillCount = 0, agentCount = 0, machine = null, defaultPlacement = "split" } = {}) {
  const adapter = adapterFor(agentId);
  const sess = adapter.session;
  const hasAgent = agentId !== "shell";
  const handoffBlocked = !hasAgent ? "no agent session" : machine ? "local sessions only" : "";
  const isPi = agentId === "pi";
  const shiftPlacement = defaultPlacement === "tab" ? "split" : "tab";

  return [
    {
      title: "Find",
      items: [
        {
          key: "k",
          label: "Skills",
          description: skillCount ? `${skillCount} skills · search & preview` : "search & insert a skill",
          kind: "picker",
        },
        {
          key: "c",
          label: "Chats",
          description: "full-text search across all harnesses & resume",
          kind: "sessions",
          initialScope: "all",
        },
        {
          key: "m",
          label: "Model",
          description: !hasAgent
            ? "no agent in this terminal"
            : agentId === "pi"
              ? "switch to a scoped model"
              : `switch ${AGENTS[agentId]?.label ?? agentId} model`,
          kind: "models",
          disabled: !hasAgent || !MODEL_HARNESSES[agentId],
        },
        {
          key: "t",
          label: "Tag agent",
          description: agentCount ? `${agentCount} open agent${agentCount === 1 ? "" : "s"} · search & tag` : "search & tag an open agent",
          kind: "agents",
        },
      ],
    },
    {
      title: "Plannotator",
      items: [
        {
          key: "r",
          label: "Review",
          description: "open diff review → send feedback to agent",
          kind: "action",
          action: { type: "plannotator-review" },
        },
        {
          key: "a",
          label: "Annotate last",
          description: hasAgent ? "annotate latest assistant reply → feed back" : "extract & annotate latest assistant reply",
          kind: "action",
          action: { type: "plannotator-last" },
        },
        {
          key: "p",
          label: "Plannotator",
          description: "diff modes, inbox & archive",
          kind: "group",
          items: [
            { key: "r", label: "Review (default)", description: "workspace default diff", kind: "action", action: { type: "plannotator-review" } },
            { key: "u", label: "Uncommitted diff", description: "staged + unstaged changes", kind: "action", action: { type: "plannotator-review", diffType: "uncommitted" } },
            { key: "c", label: "Last commit", description: "HEAD~1..HEAD", kind: "action", action: { type: "plannotator-review", diffType: "last-commit" } },
            { key: "b", label: "Branch diff", description: "all changes on branch", kind: "action", action: { type: "plannotator-review", diffType: "branch" } },
            { key: "m", label: "Since merge-base", description: "diff from base branch", kind: "action", action: { type: "plannotator-review", diffType: "merge-base" } },
            { key: "i", label: "Open Inbox", description: "open Plannotator Inbox window", kind: "action", action: { type: "plannotator-inbox" } },
            { key: "a", label: "Archive", description: "browse archived plan decisions", kind: "action", action: { type: "plannotator-archive" } },
          ],
        },
      ],
    },
    {
      title: "This session",
      items: [
        {
          key: "y",
          label: "Copy last response",
          description: "copy latest assistant message to clipboard",
          kind: "action",
          action: { type: "copy-last" },
        },
        {
          key: "w",
          label: "Save last response",
          description: "write to ai-artifacts/chat & open in Files",
          kind: "action",
          action: { type: "save-last" },
        },
        {
          key: "s",
          label: "Session",
          description: hasAgent ? `${AGENTS[agentId].label} commands` : "resume & session commands",
          kind: "group",
          items: [
            { key: "s", label: "Resume session", description: hasAgent ? `pick ${AGENTS[agentId].label} session` : "pick recent agent session", kind: "sessions" },
            { key: "n", label: "New session", description: sess.new ?? "not mapped", disabled: !sess.new, kind: "action", action: { type: "send", text: sess.new } },
            {
              key: "c",
              label: "Compaction",
              description: "compact, handoff & settings",
              kind: "group",
              items: [
                {
                  key: "c",
                  label: "Compact now",
                  description: !sess.compact ? "not mapped" : isPi ? `${sess.compact}; ⇧ add focus` : sess.compact,
                  disabled: !sess.compact,
                  kind: "action",
                  action: { type: "send", text: sess.compact },
                  ...(isPi ? { shiftAction: { type: "stage", text: `${sess.compact} ` } } : {}),
                },
                {
                  key: "h",
                  label: "Handoff",
                  description: handoffBlocked || `${defaultPlacement}; ⇧ ${shiftPlacement}`,
                  kind: "handoff",
                  placement: defaultPlacement,
                  shiftPlacement,
                  disabled: Boolean(handoffBlocked),
                },
                { key: "p", label: "Prepare summary", description: isPi ? "warm background summary now" : "Pi only", disabled: !isPi, kind: "action", action: { type: "send", text: "/compact-model prepare" } },
                { key: "s", label: "Status", description: isPi ? "models, thresholds & background state" : "Pi only", disabled: !isPi, kind: "action", action: { type: "send", text: "/compact-model" } },
                { key: "o", label: "Compaction settings", description: "model, thresholds, exit & prompt", kind: "compaction-settings", initialTab: "compaction" },
                { key: "d", label: "Handoff settings", description: "placement, model & context", kind: "compaction-settings", initialTab: "handoff" },
              ],
            },
            { key: "q", label: "Exit agent", description: sess.quit ?? "not mapped", disabled: !sess.quit, kind: "action", action: { type: "send", text: sess.quit } },
          ],
        },
      ],
    },
  ];
}

// Rows of an open submenu, found by its key path so they always reflect current options.
export function groupItems(sections, path) {
  let items = sections.flatMap((sec) => sec.items);
  for (const key of path) items = items.find((it) => it.kind === "group" && it.key === key)?.items ?? [];
  return items;
}

export function flattenSections(sections) {
  const rows = [];
  for (const sec of sections) {
    rows.push({ isSection: true, title: sec.title });
    for (const item of sec.items) rows.push({ isSection: false, ...item });
  }
  return rows;
}

// Parse Plannotator `--json` (or plaintext fallback) into `{ shouldSend, decision, message }`.
export function parsePlannotatorOutput(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) return { shouldSend: false, decision: "dismissed", message: "" };
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object") {
      const decision = String(parsed.decision ?? "").toLowerCase();
      const message = String(parsed.message ?? parsed.feedback ?? "").trim();
      if (decision === "dismissed") return { shouldSend: false, decision: "dismissed", message: "" };
      if (decision === "approved" && !message) return { shouldSend: false, decision: "approved", message: "" };
      if (message) return { shouldSend: true, decision: decision || "annotated", message };
      return { shouldSend: false, decision: decision || "dismissed", message: "" };
    }
  } catch {
    // Plaintext fallback (older subcommand or non-JSON output)
  }
  if (/^Review session closed without feedback\.?$/i.test(trimmed)) {
    return { shouldSend: false, decision: "dismissed", message: "" };
  }
  return { shouldSend: true, decision: "annotated", message: trimmed };
}

// Extract text from Claude / Pi / Codex / Cursor / OpenCode content blocks.
function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === "string") parts.push(block);
    else if ((block.type === "text" || block.type === "output_text") && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

// Extract the latest non-empty assistant response from a raw transcript tail across all 6 harnesses.
export function extractLastAssistantText(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "";
  const lines = raw.split("\n");
  let lastText = "";
  let ocParts = [];

  for (const line of lines) {
    if (!line.startsWith("{")) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }

    // OpenCode exported rows (`{ oc_type, ts, data }`)
    if (typeof o.oc_type === "string") {
      const d = o.data ?? {};
      if (o.oc_type === "user") { ocParts = []; continue; }
      if (o.oc_type === "assistant") {
        ocParts = [];
        const t = textFromContent(d.content);
        if (t) { ocParts.push(t); lastText = t; }
      } else if (o.oc_type === "part" && d.type === "text" && typeof d.text === "string" && d.text.trim()) {
        ocParts.push(d.text.trim());
        lastText = ocParts.join("\n").trim();
      }
      continue;
    }

    // Antigravity CLI (`transcript.jsonl`)
    if (o.type === "PLANNER_RESPONSE") {
      const t = typeof o.content === "string" ? o.content.trim() : "";
      if (t) lastText = t;
      continue;
    }

    // Codex (`rollout-*.jsonl`)
    if (o.type === "event_msg" && o.payload?.type === "agent_message" && typeof o.payload.message === "string") {
      const t = o.payload.message.trim();
      if (t) lastText = t;
      continue;
    }
    if (o.type === "response_item" && o.payload?.type === "message" && o.payload.role === "assistant") {
      const t = textFromContent(o.payload.content);
      if (t) lastText = t;
      continue;
    }

    // Claude Code (`~/.claude/projects/<slug>/<id>.jsonl`)
    if (o.type === "assistant" && o.message && !o.isSidechain && !o.isMeta) {
      const t = textFromContent(o.message.content);
      if (t) lastText = t;
      continue;
    }

    // Cursor (`agent-transcripts/<id>/<id>.jsonl`)
    if (!o.type && o.role === "assistant" && o.message) {
      const t = textFromContent(o.message.content);
      if (t) lastText = t;
      continue;
    }

    // Pi (`~/.pi/agent/sessions/.../*.jsonl`)
    if (o.type === "message" && o.message?.role === "assistant") {
      const t = textFromContent(o.message.content);
      if (t) lastText = t;
    }
  }

  return lastText;
}

export const piSessionDir = (cwd, home) => `${home}/.pi/agent/sessions/--${cwd.replace(/^\//, "").replace(/\//g, "-")}--`;
export const claudeProjectDir = (cwd, home) => `${home}/.claude/projects/${cwd.replace(/[^A-Za-z0-9-]/g, "-")}`;
export const cursorProjectDir = (cwd, home) => `${home}/.cursor/projects/${cwd.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`;

// Split an $EDITOR / $VISUAL string into argv tokens (respects single/double quotes).
export function parseEditorCommand(spec) {
  if (typeof spec !== "string" || !spec.trim()) return [];
  const tokens = [];
  let cur = "", quote = null;
  for (let i = 0; i < spec.length; i++) {
    const ch = spec[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < spec.length) cur += spec[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ""; }
    } else if (ch === "\\" && i + 1 < spec.length) {
      cur += spec[++i];
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

const TERMINAL_EDITORS = new Set([
  "nvim", "vim", "vi", "nano", "hx", "helix", "micro", "kak", "joe", "pico", "mg", "ne", "ed", "ex",
]);

// True when an editor command should run inside a Herdr floating terminal overlay (`terminal.peek`).
// GUI editors (`code`, `cursor`, `zed`, `subl`, `open`, ...) return immediately and belong outside a terminal peek.
export function isTerminalEditor(argv) {
  if (!Array.isArray(argv) || !argv.length) return false;
  const bin = baseName(argv[0]).toLowerCase();
  if (TERMINAL_EDITORS.has(bin)) return true;
  if (bin === "emacs" || bin === "emacsclient") {
    return argv.some((a) => a === "-nw" || a === "-t" || a === "--tty");
  }
  return false;
}

// Build the CLI argv that resumes a saved session for each supported harness.
export function resumeArgv(session) {
  if (!session?.agent || !session?.id) return null;
  switch (session.agent) {
    case "agy": return ["agy", "--resume", session.id];
    case "claude": return ["claude", "--resume", session.id];
    case "codex": return ["codex", "resume", session.id];
    case "pi": return ["pi", "--session", session.file || session.id];
    case "opencode": return ["opencode", "-s", session.id];
    case "cursor": return ["agent", "--resume", session.id];
    default: return null;
  }
}

export function normalizeCwd(p) {
  if (!p) return "";
  let s = String(p).replace(/\/+$/, "");
  if (s.startsWith("/private/tmp")) s = s.slice(8);
  return s;
}

export function sameCwd(a, b) {
  const na = normalizeCwd(a), nb = normalizeCwd(b);
  return Boolean(na && nb && na === nb);
}

export function filterSessions(sessions, query = "", scope = "folder", cwd = "", agentId = "shell") {
  const scoped = sessions.filter((s) => {
    if (scope === "folder") {
      if (cwd && !sameCwd(s.cwd, cwd)) return false;
      if (agentId && agentId !== "shell" && s.agent !== agentId) return false;
      return true;
    }
    if (scope === "harness") {
      return !agentId || agentId === "shell" || s.agent === agentId;
    }
    return true;
  });
  const q = query.trim().toLowerCase();
  if (!q) return scoped;
  const tokens = q.split(/\s+/).filter(Boolean);
  return scoped.filter((s) => {
    const hay = `${s.title ?? ""} ${s.snippet ?? ""} ${s.preview ?? ""} ${baseName(s.cwd)} ${s.id ?? ""} ${AGENTS[s.agent]?.label ?? ""}`.toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
}

// Build a safe SQLite FTS5 prefix MATCH expression from arbitrary user input.
export function buildFtsQuery(raw) {
  if (typeof raw !== "string") return "";
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["'`*():^\\]/g, "").trim())
    .filter((t) => t.length > 0)
    .slice(0, 8);
  if (!tokens.length) return "";
  return tokens.map((t) => `"${t}"*`).join(" ");
}

// Extract a centered snippet around the first query token with «» highlight markers.
export function extractSnippet(text, query, radius = 84) {
  if (typeof text !== "string" || !text.trim()) return "";
  const flat = text.replace(/\s+/g, " ").trim();
  const tokens = String(query ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return flat.slice(0, radius * 2);
  const lower = flat.toLowerCase();
  let hitAt = -1, hitLen = 0;
  for (const tok of tokens) {
    const i = lower.indexOf(tok);
    if (i >= 0 && (hitAt < 0 || i < hitAt)) { hitAt = i; hitLen = tok.length; }
  }
  if (hitAt < 0) return flat.slice(0, radius * 2);
  const start = Math.max(0, hitAt - radius);
  const end = Math.min(flat.length, hitAt + hitLen + radius);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < flat.length ? "…" : "";
  const before = flat.slice(start, hitAt);
  const match = flat.slice(hitAt, hitAt + hitLen);
  const after = flat.slice(hitAt + hitLen, end);
  return `${prefix}${before}«${match}»${after}${suffix}`;
}

export function splitHighlightSegments(text) {
  if (typeof text !== "string" || !text) return [];
  const out = [];
  const re = /«([^»]+)»/g;
  let last = 0, m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push({ text: text.slice(last, m.index), hit: false });
    out.push({ text: m[1], hit: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), hit: false });
  return out;
}

export function formatRelativeAge(tsMs, now = Date.now()) {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return "";
  const diffSec = Math.max(0, Math.floor((now - tsMs) / 1000));
  if (diffSec < 60) return "now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  if (days < 14) return `${days}d`;
  return `${Math.floor(days / 7)}w`;
}

// Read live cols/rows for a terminal address from Herdr's `terminals()` snapshot.
export function resolveTerminalDimensions(terminalsList, terminalAddress) {
  if (!Array.isArray(terminalsList) || !terminalAddress) return { cols: 0, rows: 0 };
  const hit = terminalsList.find((t) => t && t.address === terminalAddress);
  const cols = Number(hit?.cols);
  const rows = Number(hit?.rows);
  return {
    cols: Number.isInteger(cols) && cols > 0 ? cols : 0,
    rows: Number.isInteger(rows) && rows > 0 ? rows : 0,
  };
}

// Build detached shell exec args for fast interactive terminal delivery via auto-compiled C helper
// (with safe fallback to `hc send` on submit if `cc` is unavailable or compile/attach fails).
export function buildFastSendExec(
  sourcePath,
  terminal,
  text,
  { cols = 0, rows = 0, submit = true, prepend = false, cursorEnd = false } = {},
) {
  const submitFlag = submit ? "--submit" : "--no-submit";
  const extraFlags = [];
  if (prepend) extraFlags.push("--prepend");
  if (!submit && cursorEnd) extraFlags.push("--cursor-end");
  const script = [
    'trap "" HUP',
    'SRC="$1"; TERM_ID="$2"; TEXT="$3"; COLS="$4"; ROWS="$5"; SUBMIT_FLAG="$6"',
    'shift 6',
    'CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/pilot"',
    'BIN="$CACHE/terminal-send"',
    'if [ -f "$SRC" ] && { [ ! -x "$BIN" ] || [ "$SRC" -nt "$BIN" ]; }; then',
    '  mkdir -p "$CACHE" 2>/dev/null || true',
    '  TMP="$BIN.$$"',
    '  if cc -O2 -o "$TMP" "$SRC" 2>/dev/null || cc -O2 -o "$TMP" "$SRC" -lutil 2>/dev/null; then',
    '    mv -f "$TMP" "$BIN" 2>/dev/null || rm -f "$TMP"',
    '  else',
    '    rm -f "$TMP" 2>/dev/null || true',
    '  fi',
    'fi',
    'if [ -x "$BIN" ]; then',
    '  "$BIN" --terminal "$TERM_ID" --text "$TEXT" --cols "$COLS" --rows "$ROWS" "$SUBMIT_FLAG" "$@" --fallback >/dev/null 2>&1 </dev/null &',
    'elif [ "$SUBMIT_FLAG" = "--submit" ]; then',
    '  hc send "$TERM_ID" "$TEXT" >/dev/null 2>&1 </dev/null &',
    'fi',
  ].join("\n");
  return {
    command: "sh",
    args: [
      "-c",
      script,
      "sh",
      String(sourcePath || ""),
      String(terminal || ""),
      String(text ?? ""),
      String(Number.isInteger(cols) && cols > 0 ? cols : 0),
      String(Number.isInteger(rows) && rows > 0 ? rows : 0),
      submitFlag,
      ...extraFlags,
    ],
  };
}

// Pre-compile `terminal-send.c` into `~/.cache/pilot/terminal-send` when missing or stale.
export function buildFastSendWarmupExec(sourcePath) {
  const script = [
    'CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/pilot"',
    'BIN="$CACHE/terminal-send"',
    '[ -f "$1" ] || exit 0',
    '[ -x "$BIN" ] && [ ! "$1" -nt "$BIN" ] && exit 0',
    'mkdir -p "$CACHE" 2>/dev/null || exit 0',
    'TMP="$BIN.$$"',
    'if cc -O2 -o "$TMP" "$1" 2>/dev/null || cc -O2 -o "$TMP" "$1" -lutil 2>/dev/null; then',
    '  mv -f "$TMP" "$BIN" 2>/dev/null || rm -f "$TMP"',
    'else',
    '  rm -f "$TMP" 2>/dev/null || true',
    'fi',
  ].join("\n");
  return {
    command: "sh",
    args: ["-c", script, "sh", String(sourcePath || "")],
  };
}





// ---- Handoff (pure) ----
// Algorithmic (no LLM) context transfer from the focused agent session to a new one, in any of the 6 harnesses.

export const HANDOFF_TARGETS = ["pi", "claude", "codex", "agy", "cursor", "opencode"];
export const DEFAULT_HANDOFF_GOAL = "Continue from the previous session and pick up the next sensible step.";
export const HANDOFF_PROMPT_CAP = 12 * 1024;
const HANDOFF_BLOCK_CAP = 2048;
const HANDOFF_CODEX_NOISE = /^\s*(?:# AGENTS\.md instructions|<recommended_plugins>|<environment_context>|<INSTRUCTIONS>|<permissions instructions>|<collaboration_mode>|<turn_aborted>|<user_instructions>)/;
const HANDOFF_CLAUDE_NOISE = /^\s*(?:<local-command-stdout>|<local-command-caveat>|<command-name>|<command-message>|Caveat: The messages below)/;
const PATH_KEYS = ["path", "file_path", "filePath", "file", "notebook_path", "target_file", "TargetFile", "AbsolutePath", "targetFile"];

export function normalizeHandoffGoal(goal) {
  const g = String(goal ?? "").trim();
  return g || DEFAULT_HANDOFF_GOAL;
}

// Pick the handoff placement for a chord: Shift + letter uses the row's shift placement.
export function menuChordHit(rows, keyChar, { shift = false } = {}) {
  if (!keyChar || !/^[a-zA-Z]$/.test(keyChar)) return null;
  const ch = keyChar.toLowerCase();
  const row = (rows ?? []).find((r) => !r.isSection && !r.disabled && r.key === ch);
  if (!row) return null;
  if (shift && row.shiftAction) return { row: { ...row, action: row.shiftAction }, placement: null };
  if (shift) return row.shiftPlacement ? { row, placement: row.shiftPlacement } : null;
  return { row, placement: row.placement ?? null };
}

function unquoteArg(v) {
  if (typeof v !== "string") return v;
  const s = v.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s); } catch { return s.slice(1, -1); }
  }
  return s;
}

// Touched file paths from one tool call's arguments (object or JSON string), plus apply_patch headers.
export function filesFromToolArgs(args) {
  let a = args;
  if (typeof a === "string") {
    const patch = [...a.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => m[1].trim());
    if (patch.length) return patch;
    try { a = JSON.parse(a); } catch { return []; }
  }
  if (!a || typeof a !== "object") return [];
  const out = [];
  for (const k of PATH_KEYS) {
    const v = unquoteArg(a[k]);
    if (typeof v === "string" && v && !v.includes("\n") && v.length < 400) out.push(v);
  }
  if (!out.length && typeof a.input === "string") return filesFromToolArgs(a.input);
  return out;
}

// Pi sessions are trees; follow parentId from the last entry so abandoned branches are dropped.
function piActiveBranch(rows) {
  const byId = new Map();
  let last = null;
  for (const o of rows) {
    if (o && typeof o.id === "string") { byId.set(o.id, o); last = o; }
  }
  if (!last || !rows.some((o) => o && "parentId" in o)) return rows;
  const path = [];
  const seen = new Set();
  for (let cur = last; cur && !seen.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : null) {
    seen.add(cur.id);
    path.push(cur);
  }
  return path.reverse();
}

// Like textFromContent, but also keeps Codex `input_text` user blocks.
function turnText(content) {
  if (!Array.isArray(content)) return textFromContent(content);
  return content
    .filter((b) => b && (typeof b === "string" || ((b.type === "text" || b.type === "output_text" || b.type === "input_text") && typeof b.text === "string")))
    .map((b) => (typeof b === "string" ? b : b.text))
    .join("\n")
    .trim();
}

function parseJsonl(raw) {
  const rows = [];
  for (const line of String(raw ?? "").split("\n")) {
    if (!line.startsWith("{")) continue;
    try { rows.push(JSON.parse(line)); } catch { /* partial line */ }
  }
  return rows;
}

// Normalize a raw transcript into ordered turns: [{ role: "user"|"assistant"|"summary", text, files }].
// Tool output is dropped; consecutive same-role turns are merged.
export function normalizeTurns(agent, raw) {
  const turns = [];
  const push = (role, text, files = []) => {
    const t = typeof text === "string" ? text.trim() : "";
    if (!t && !files.length) return;
    const prev = turns[turns.length - 1];
    if (prev && prev.role === role && role !== "summary") {
      if (t) prev.text = prev.text ? `${prev.text}\n\n${t}` : t;
      prev.files.push(...files);
      return;
    }
    turns.push({ role, text: t, files: [...files] });
  };
  const addFiles = (files) => {
    if (!files.length) return;
    const prev = turns[turns.length - 1];
    if (prev && prev.role === "assistant") prev.files.push(...files);
    else turns.push({ role: "assistant", text: "", files: [...files] });
  };
  let rows = parseJsonl(raw);

  if (agent === "pi") {
    rows = piActiveBranch(rows);
    for (const o of rows) {
      if (o.type === "compaction" && typeof o.summary === "string") { push("summary", o.summary); continue; }
      if (o.type !== "message" || !o.message) continue;
      const m = o.message;
      if (m.role === "user") push("user", turnText(m.content));
      else if (m.role === "assistant") {
        push("assistant", turnText(m.content));
        if (Array.isArray(m.content)) {
          for (const b of m.content) {
            if (b && (b.type === "toolCall" || b.type === "tool_use")) addFiles(filesFromToolArgs(b.arguments ?? b.input));
          }
        }
      }
    }
  } else if (agent === "claude") {
    for (const o of rows) {
      if ((o.type !== "user" && o.type !== "assistant") || o.isSidechain || !o.message) continue;
      const content = o.message.content;
      if (o.type === "user") {
        if (o.isCompactSummary) { push("summary", turnText(content)); continue; }
        if (o.isMeta) continue;
        if (Array.isArray(content) && content.some((b) => b?.type === "tool_result")) continue;
        const txt = turnText(content);
        if (HANDOFF_CLAUDE_NOISE.test(txt)) continue;
        push("user", txt);
      } else {
        push("assistant", turnText(content));
        if (Array.isArray(content)) {
          for (const b of content) if (b?.type === "tool_use") addFiles(filesFromToolArgs(b.input));
        }
      }
    }
  } else if (agent === "codex") {
    const hasEvents = rows.some((o) => o.type === "event_msg" && (o.payload?.type === "user_message" || o.payload?.type === "agent_message"));
    for (const o of rows) {
      const p = o.payload ?? {};
      if (o.type === "event_msg" && hasEvents) {
        if (p.type === "user_message" && !HANDOFF_CODEX_NOISE.test(p.message ?? "")) push("user", p.message);
        else if (p.type === "agent_message") push("assistant", p.message);
      } else if (o.type === "response_item") {
        if (p.type === "message" && !hasEvents && (p.role === "user" || p.role === "assistant")) {
          const txt = turnText(p.content);
          if (!HANDOFF_CODEX_NOISE.test(txt)) push(p.role, txt);
        } else if (p.type === "function_call") addFiles(filesFromToolArgs(p.arguments));
        else if (p.type === "custom_tool_call" && p.name === "apply_patch") addFiles(filesFromToolArgs(p.input));
      } else if (o.type === "compacted" && typeof p.message === "string") push("summary", p.message);
    }
  } else if (agent === "agy") {
    for (const o of rows) {
      if (o.type === "USER_INPUT" && typeof o.content === "string") {
        const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(o.content);
        push("user", m ? m[1] : o.content);
      } else if (o.type === "PLANNER_RESPONSE") {
        if (typeof o.content === "string") push("assistant", o.content);
        if (Array.isArray(o.tool_calls)) for (const tc of o.tool_calls) addFiles(filesFromToolArgs(tc?.args ?? tc?.arguments));
      }
    }
  } else if (agent === "cursor") {
    for (const o of rows) {
      if ((o.role !== "user" && o.role !== "assistant") || !o.message) continue;
      const txt = turnText(o.message.content);
      if (o.role === "user") {
        if (txt.trimStart().startsWith('[{"role":"system"')) continue;
        const m = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/.exec(txt);
        push("user", m ? m[1] : txt);
      } else {
        push("assistant", txt);
        if (Array.isArray(o.message.content)) {
          for (const b of o.message.content) if (b?.type === "tool_use") addFiles(filesFromToolArgs(b.input));
        }
      }
    }
  } else if (agent === "opencode") {
    // Rows exported by handoff.mjs: { oc_type: "user"|"assistant"|"part", data }.
    let role = null;
    for (const o of rows) {
      const d = o.data ?? {};
      if (o.oc_type === "user" || o.oc_type === "assistant") {
        role = o.oc_type;
        const txt = typeof d.text === "string" ? d.text : turnText(d.content);
        push(role, txt);
        if (Array.isArray(d.content)) {
          for (const b of d.content) if (b?.type === "tool") addFiles(filesFromToolArgs(b.state?.input ?? b.input));
        }
      } else if (o.oc_type === "part" && role) {
        if (d.type === "text") push(role, d.text);
        else if (d.type === "tool") addFiles(filesFromToolArgs(d.state?.input));
      }
    }
  }
  for (const t of turns) t.files = [...new Set(t.files)];
  return turns;
}

// Secret redaction aligned with Go session inspector (internal/query/inspect.go):
// PEM keys, provider tokens, Google keys, JWTs, Bearer/Basic headers, URL creds, sshpass/-i, and KV/JSON keys.
const REDACT_PEM_CLOSED = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const REDACT_PEM_UNCLOSED = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g;
const REDACT_TOKENS = /(?:\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b|\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bglpat-[A-Za-z0-9_-]{20,}\b|\bnpm_[A-Za-z0-9]{30,}\b|\bxox[abprs]-[A-Za-z0-9-]{10,}\b|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}\b|\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b)/g;
const REDACT_AUTH_HEADER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi;
const REDACT_URL_CREDS = /\b(https?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?|amqp|ftp):\/\/([^/\s:@]+):([^/\s@]+)@/gi;
const REDACT_SSHPASS = /\bsshpass\s+-p\s*(?:'[^']*'|"[^"]*"|\S+)/gi;
const REDACT_SSH_KEY = /(^|\s)-i\s+\S+\.pem\b/gi;
const REDACT_KV_SECRET = /(["']?[A-Za-z0-9_.-]*(?:password|passwd|api[_-]?key|apikey|secret(?:[_-]?key)?|client[_-]?secret|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|signing[_-]?key|encryption[_-]?key|session[_-]?token|bearer[_-]?token)["']?\s*[=:]\s*)(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s,;'"`}\])]{4,}))/gi;
const REDACT_KV_TOKEN = /(["']?(?:[A-Za-z0-9_.-]*[_-])?token["']?\s*[=:]\s*)(?:"([^"\r\n]{8,})"|'([^'\r\n]{8,})'|([A-Za-z0-9_./+~-]{8,}))/gi;

function replaceKvSecret(_match, prefix, dq, sq) {
  if (dq !== undefined) return `${prefix}"[REDACTED]"`;
  if (sq !== undefined) return `${prefix}'[REDACTED]'`;
  return `${prefix}[REDACTED]`;
}

export function redact(text) {
  return String(text ?? "")
    .replace(REDACT_PEM_CLOSED, "[REDACTED]")
    .replace(REDACT_PEM_UNCLOSED, "[REDACTED]")
    .replace(REDACT_TOKENS, "[REDACTED]")
    .replace(REDACT_AUTH_HEADER, "$1 [REDACTED]")
    .replace(REDACT_URL_CREDS, "$1://$2:[REDACTED]@")
    .replace(REDACT_SSHPASS, "sshpass -p [REDACTED]")
    .replace(REDACT_SSH_KEY, "$1-i [REDACTED]")
    .replace(REDACT_KV_SECRET, replaceKvSecret)
    .replace(REDACT_KV_TOKEN, replaceKvSecret);
}

function capBlock(text, cap) {
  if (!cap || text.length <= cap) return text;
  const head = Math.floor(cap * 0.65);
  const tail = Math.floor(cap * 0.3);
  return `${text.slice(0, head)}\n[… ${text.length - head - tail} chars cut …]\n${text.slice(-tail)}`;
}

// Render turns as `[user]` / `[assistant]` blocks, cap each block, then redact.
export function renderTranscript(turns, { blockCap = HANDOFF_BLOCK_CAP } = {}) {
  return (turns ?? [])
    .filter((t) => t.text)
    .map((t) => redact(`[${t.role}]\n${capBlock(t.text.replace(/\n{3,}/g, "\n\n"), blockCap)}`))
    .join("\n\n");
}

export function workingFiles(turns, max = 10) {
  const out = [];
  const seen = new Set();
  for (let i = (turns ?? []).length - 1; i >= 0 && out.length < max; i--) {
    const files = turns[i].files ?? [];
    for (let j = files.length - 1; j >= 0 && out.length < max; j--) {
      if (seen.has(files[j])) continue;
      seen.add(files[j]);
      out.push(files[j]);
    }
  }
  return out;
}

export function parseGitPorcelain(raw, branch = "") {
  const staged = [], modified = [], untracked = [];
  for (const line of String(raw ?? "").split("\n")) {
    if (line.length < 4) continue;
    const idx = line[0], wt = line[1], file = line.slice(3);
    if (idx === "?" && wt === "?") { untracked.push(file); continue; }
    if (idx !== " " && idx !== "?") staged.push(file);
    if (wt !== " " && wt !== "?") modified.push(file);
  }
  return { branch: String(branch ?? "").trim(), staged, modified, untracked };
}

export function formatGitState(git) {
  if (!git) return "";
  const list = (xs) => `${xs.slice(0, 10).join(", ")}${xs.length > 10 ? ` (+${xs.length - 10} more)` : ""}`;
  const lines = [];
  if (git.branch) lines.push(`Branch: ${git.branch}`);
  if (git.staged.length) lines.push(`Staged: ${list(git.staged)}`);
  if (git.modified.length) lines.push(`Modified (unstaged): ${list(git.modified)}`);
  if (git.untracked.length) lines.push(`Untracked: ${git.untracked.length} file(s)`);
  if (!git.staged.length && !git.modified.length && !git.untracked.length) lines.push("Working tree clean");
  return lines.join("\n");
}

const utf8Len = (s) => new TextEncoder().encode(s).length;

function handoffHeader(ctx) {
  const src = AGENTS[ctx.source]?.label ?? ctx.source;
  const parts = [normalizeHandoffGoal(ctx.goal)];
  parts.push(`\n**Handoff from:** ${src}${ctx.sessionRef ? ` session \`${ctx.sessionRef}\`` : ""}`);
  if (ctx.artifactPath) {
    parts.push(`**Handoff artifact:** \`${ctx.artifactPath}\`. It holds the full redacted transcript; read it when the summary below is not enough.`);
  }
  parts.push(
    "\n## Instructions\n\n**FIRST STEP: Before doing ANY work, read the context below."
    + " Identify the key decisions, agreements and chosen approach from the previous session."
    + " State them back briefly, then proceed with the goal."
    + " Honor previous decisions unless the user explicitly changes direction."
    + " Pay special attention to [user] entries: that is where decisions are. Do not redo work already completed.**",
  );
  const git = formatGitState(ctx.git);
  if (git) parts.push(`\n## Git state\n\n${git}`);
  if (ctx.workingFiles?.length) {
    parts.push(`\n## Current working files (most recently touched)\n\n${ctx.workingFiles.map((f) => `- ${f}`).join("\n")}`);
  }
  return redact(parts.join("\n"));
}

// Launch prompt: header + newest turns that fit in `cap` bytes (oldest dropped first).
export function buildHandoffPrompt(ctx, { cap = HANDOFF_PROMPT_CAP, blockCap = HANDOFF_BLOCK_CAP } = {}) {
  const header = handoffHeader(ctx);
  const title = "\n\n## Context from previous session\n\n";
  const turns = (ctx.turns ?? []).filter((t) => t.text);
  let budget = cap - utf8Len(header) - utf8Len(title) - 120;
  const kept = [];
  for (let i = turns.length - 1; i >= 0; i--) {
    const block = renderTranscript([turns[i]], { blockCap });
    const size = utf8Len(block) + 2;
    if (size > budget) break;
    kept.unshift(block);
    budget -= size;
  }
  const dropped = turns.length - kept.length;
  const note = dropped > 0
    ? `[… ${dropped} earlier turn${dropped === 1 ? "" : "s"} omitted; read the handoff artifact for them …]\n\n`
    : "";
  return `${header}${title}${note}${kept.join("\n\n")}`.trimEnd();
}

// Full artifact: header + whole transcript with a looser per-block cap.
export function buildHandoffArtifact(ctx) {
  return `${handoffHeader({ ...ctx, artifactPath: "" })}\n\n## Full transcript\n\n${renderTranscript(ctx.turns, { blockCap: 16 * 1024 })}\n`;
}

export function handoffArtifactName(isoStamp, source, target) {
  return `${String(isoStamp).replace(/[:.]/g, "-").slice(0, 19)}-${source}-to-${target}.md`;
}

// Interactive launch argv with folder trust pre-set (verified against each CLI's --help, 4 Dec 2026).
// Never print mode. `--` keeps a prompt that starts with `-` from being read as a flag.
export function handoffArgv(target, dir, prompt) {
  const p = String(prompt ?? "");
  switch (target) {
    case "pi": return ["pi", "--approve", "--", p];
    case "claude": return ["claude", "--", p]; // trust via ~/.claude.json, written by handoff.mjs
    case "codex": return ["codex", "-c", `projects.${JSON.stringify(dir)}.trust_level="trusted"`, "--", p];
    case "agy": return ["agy", "--settings", JSON.stringify({ trustedWorkspaces: [dir] }), "-i", p];
    case "cursor": return ["agent", "--trust", "--", p];
    case "opencode": return ["opencode", "--prompt", p];
    default: return null;
  }
}

// ---- Model selection (pure) ----
// Pi shows its scoped models (profile catalog or `enabledModels`); other harnesses show a short,
// verified roster. Switching sends the harness's own slash commands to the focused terminal.

export const THINKING_SHORTCUTS = { o: "off", i: "minimal", l: "low", m: "medium", h: "high", x: "xhigh", a: "max" };
export const PI_THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const TIER_ORDER = ["workhorse", "frontier", "budget"];
export const TIER_LABELS = { workhorse: "Workhorse", frontier: "Frontier", budget: "Budget" };

// First Codex release whose TUI accepts `/model <id> --reasoning=<level>` inline (openai/codex#54378).
export const CODEX_INLINE_MODEL_MIN = [0, 164, 0];

// Per-harness switch syntax. `levels` empty = the harness has no effort command.
export const MODEL_HARNESSES = {
  pi: { levels: PI_THINKING, defaultThinking: "medium", note: "scoped models" },
  claude: { levels: ["low", "medium", "high", "xhigh", "max"], defaultThinking: "medium", note: "/model + /effort" },
  codex: { levels: ["low", "medium", "high", "xhigh", "max"], defaultThinking: "high", note: "/model --reasoning" },
  agy: { levels: ["low", "medium", "high", "xhigh"], defaultThinking: "high", note: "/model + /effort · saves as default" },
  cursor: { levels: [], defaultThinking: null, note: "/model" },
  opencode: { levels: [], defaultThinking: null, note: "native /models picker" },
};

// Short Pareto rosters. Every id is checked against the installed CLI or the agents2 profile.
export const HARNESS_ROSTERS = {
  claude: [
    { label: "Sonnet 5.6", model: "claude-sonnet-5-6", thinking: "medium", tier: "workhorse" },
    { label: "Opus 5.6", model: "claude-opus-5-6", thinking: "medium", tier: "workhorse" },
    { label: "Fable 5.2", model: "claude-fable-5-2", thinking: "medium", tier: "frontier" },
    { label: "Haiku 5.5", model: "claude-haiku-5-5", thinking: "low", tier: "budget" },
  ],
  codex: [
    { label: "Sol 6.2", model: "gpt-6.2-sol", thinking: "high", tier: "workhorse" },
    { label: "Astra 6.3", model: "gpt-6.3-astra", thinking: "medium", tier: "frontier" },
    { label: "Astra 6.2", model: "gpt-6.2-astra", thinking: "medium", tier: "frontier" },
    { label: "Luna 6", model: "gpt-6-luna", thinking: "medium", tier: "budget" },
  ],
  agy: [
    { label: "Gemini 4 Neon", model: "gemini-4-neon", thinking: "high", tier: "workhorse" },
    { label: "Gemini 4 Carbon", model: "gemini-4-carbon", thinking: "medium", tier: "frontier" },
    { label: "Gemini 4 Hydrogen", model: "gemini-4-hydrogen", thinking: "medium", tier: "budget" },
  ],
  cursor: [
    { label: "Auto", model: "auto", tier: "workhorse" },
    { label: "Composer 2.5", model: "composer-2.5", tier: "workhorse" },
    { label: "Grok 4.7 (256k)", model: "grok-4.7@256k", tier: "budget" },
  ],
  opencode: [
    { label: "Open OpenCode model picker", model: null, tier: null, native: true },
  ],
};

// `claude-code/claude-sonnet-5-6:medium` → { provider, model, thinking }. Only a known level counts as a suffix.
export function parseModelRef(ref) {
  const raw = String(ref ?? "").trim();
  if (!raw) return null;
  let base = raw;
  let thinking = null;
  const colon = raw.lastIndexOf(":");
  if (colon > 0 && PI_THINKING.includes(raw.slice(colon + 1))) {
    base = raw.slice(0, colon);
    thinking = raw.slice(colon + 1);
  }
  const slash = base.indexOf("/");
  if (slash <= 0 || slash === base.length - 1) return null;
  return { provider: base.slice(0, slash), model: base.slice(slash + 1), thinking };
}

// Pi scoped models: the agents2 catalog (nicknames + tiers) wins; `enabledModels` is the fallback.
export function piScopedModels(settings, catalog) {
  const entries = Array.isArray(catalog?.entries) ? catalog.entries : [];
  const fromCatalog = entries
    .filter((e) => e && typeof e.provider === "string" && typeof e.model === "string")
    .map((e) => ({
      label: String(e.nickname || `${e.provider}/${e.model}`),
      provider: e.provider,
      model: e.model,
      thinking: PI_THINKING.includes(e.thinking) ? e.thinking : null,
      tier: TIER_ORDER.includes(e.tier) ? e.tier : null,
    }));
  if (fromCatalog.length) return fromCatalog;
  const enabled = Array.isArray(settings?.enabledModels) ? settings.enabledModels : [];
  return enabled
    .map(parseModelRef)
    .filter(Boolean)
    .map((r) => ({ label: `${r.provider}/${r.model}`, provider: r.provider, model: r.model, thinking: r.thinking, tier: null }));
}

// Latest model and thinking level recorded in a Pi session JSONL (any tail slice works).
export function piCurrentFromSession(jsonl) {
  let provider = null;
  let model = null;
  let thinking = null;
  for (const line of String(jsonl ?? "").split("\n")) {
    if (!line.includes('"model_change"') && !line.includes('"thinking_level_change"')) continue;
    try {
      const e = JSON.parse(line);
      if (e.type === "model_change" && e.provider && e.modelId) {
        provider = e.provider;
        model = e.modelId;
      } else if (e.type === "thinking_level_change" && e.thinkingLevel) {
        thinking = e.thinkingLevel;
      }
    } catch { /* partial first line of a tail slice */ }
  }
  return model ? { provider, model, thinking } : null;
}

// Model the harness was launched with (`--model x` / `-m x`, `--effort`/`--reasoning` level).
export function launchModelFromArgv(argv) {
  const model = extractFlag(argv, ["--model", "-m"]);
  if (!model) return null;
  const thinking = extractFlag(argv, ["--effort", "--thinking", "--reasoning"]);
  const ref = parseModelRef(model.includes("/") ? model : `_/${model}`);
  return {
    provider: model.includes("/") ? ref?.provider ?? null : null,
    model: ref?.model ?? model,
    thinking: thinking ?? ref?.thinking ?? null,
  };
}

export function parseVersion(text) {
  const m = String(text ?? "").match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function versionAtLeast(version, min) {
  if (!Array.isArray(version)) return false;
  for (let i = 0; i < 3; i++) {
    if ((version[i] ?? 0) !== min[i]) return (version[i] ?? 0) > min[i];
  }
  return true;
}

// Full picker model for one harness: entries (with keys and default thinking) + current marker.
export function buildModelRoster(agentId, { piSettings = null, piCatalog = null, current = null, codexVersion = null } = {}) {
  const harness = MODEL_HARNESSES[agentId];
  if (!harness) return { agent: agentId, supported: false, entries: [], levels: [], note: "no agent in this terminal" };
  const base = agentId === "pi"
    ? piScopedModels(piSettings, piCatalog)
    : (HARNESS_ROSTERS[agentId] ?? []).map((e) => ({ ...e, provider: null }));
  const codexInline = agentId !== "codex" || versionAtLeast(codexVersion, CODEX_INLINE_MODEL_MIN);
  const entries = base.map((e, i) => {
    const isCurrent = Boolean(current?.model) && e.model === current.model && (!current.provider || !e.provider || e.provider === current.provider);
    const thinking = harness.levels.length
      ? (isCurrent && harness.levels.includes(current.thinking) ? current.thinking : null) ??
        (harness.levels.includes(e.thinking) ? e.thinking : harness.defaultThinking)
      : null;
    return { ...e, key: i < 9 ? String(i + 1) : "", current: isCurrent, thinking };
  });
  const tiered = entries.some((e) => e.tier);
  if (tiered) {
    const rank = (e) => (e.tier ? TIER_ORDER.indexOf(e.tier) : TIER_ORDER.length);
    entries.sort((a, b) => rank(a) - rank(b)); // stable: keeps catalog order inside a tier
    entries.forEach((e, i) => { e.key = i < 9 ? String(i + 1) : ""; });
  }
  return {
    agent: agentId,
    supported: entries.length > 0,
    entries,
    levels: harness.levels,
    note: agentId === "codex" && !codexInline ? "Codex < 0.164 opens its own picker" : harness.note,
    codexInline,
    tiered,
  };
}

// Group roster entries for display: [{ isSection, title } | { entry, index }].
export function modelDisplayRows(entries) {
  const rows = [];
  let lastTier;
  entries.forEach((entry, index) => {
    const tier = entry.tier ?? null;
    if (entries.some((e) => e.tier) && tier !== lastTier) {
      rows.push({ isSection: true, title: tier ? TIER_LABELS[tier] : "Other" });
      lastTier = tier;
    }
    rows.push({ isSection: false, entry, index });
  });
  return rows;
}

export function cycleThinking(levels, current, delta) {
  if (!levels?.length) return null;
  const idx = levels.indexOf(current);
  const start = idx < 0 ? 0 : idx;
  return levels[(start + delta + levels.length) % levels.length];
}

// Exact slash commands, in order, that switch the focused harness to `entry` at `thinking`.
export function modelSwitchCommands(agentId, entry, thinking, { codexInline = true } = {}) {
  if (!entry) return [];
  const lvl = MODEL_HARNESSES[agentId]?.levels.includes(thinking) ? thinking : null;
  switch (agentId) {
    case "pi":
      return [`/model ${entry.provider}/${entry.model}`, ...(lvl ? [`/thinking ${lvl}`] : [])];
    case "claude":
      return [`/model ${entry.model}`, ...(lvl ? [`/effort ${lvl}`] : [])];
    case "codex":
      return codexInline ? [`/model ${entry.model}${lvl ? ` --reasoning=${lvl}` : ""}`] : ["/model"];
    case "agy":
      return [`/model ${entry.model}`, ...(lvl ? [`/effort ${lvl}`] : [])];
    case "cursor":
      return [`/model ${entry.model}`];
    case "opencode":
      return ["/models"];
    default:
      return [];
  }
}

// Current model from a session transcript tail (Pi, Claude Code, Codex). Last record wins.
export function currentModelFromSession(agentId, jsonl) {
  if (agentId === "pi") return piCurrentFromSession(jsonl);
  let found = null;
  for (const line of String(jsonl ?? "").split("\n")) {
    if (!line.includes('"model"')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (agentId === "codex" && e.type === "turn_context" && e.payload?.model) {
      found = { provider: null, model: e.payload.model, thinking: e.payload.effort ?? null };
    } else if (agentId === "claude" && e.type === "assistant" && typeof e.message?.model === "string" && e.message.model.startsWith("claude-")) {
      found = { provider: null, model: e.message.model.replace(/-\d{8}$/, "").replace(/\[1m\]$/, ""), thinking: null };
    }
  }
  return found;
}

// Send several slash commands in order, each with Enter, waiting `gapMs` between them so the
// harness has applied `/model` before `/thinking` arrives. Detached; survives the overlay closing.
export function buildSequentialSendExec(sourcePath, terminal, commands, { cols = 0, rows = 0, gapMs = 600 } = {}) {
  const list = (commands ?? []).filter((c) => typeof c === "string" && c);
  const gap = (Math.max(0, Math.min(5000, Number(gapMs) || 0)) / 1000).toFixed(2);
  const script = [
    'trap "" HUP',
    'SRC="$1"; TERM_ID="$2"; COLS="$3"; ROWS="$4"; GAP="$5"',
    'shift 5',
    'CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/pilot"',
    'BIN="$CACHE/terminal-send"',
    'if [ -f "$SRC" ] && { [ ! -x "$BIN" ] || [ "$SRC" -nt "$BIN" ]; }; then',
    '  mkdir -p "$CACHE" 2>/dev/null || true',
    '  TMP="$BIN.$$"',
    '  if cc -O2 -o "$TMP" "$SRC" 2>/dev/null || cc -O2 -o "$TMP" "$SRC" -lutil 2>/dev/null; then',
    '    mv -f "$TMP" "$BIN" 2>/dev/null || rm -f "$TMP"',
    '  else',
    '    rm -f "$TMP" 2>/dev/null || true',
    '  fi',
    'fi',
    '(',
    '  FIRST=1',
    '  for CMD in "$@"; do',
    '    [ "$FIRST" = 1 ] || sleep "$GAP"',
    '    FIRST=0',
    '    if [ -x "$BIN" ]; then',
    '      "$BIN" --terminal "$TERM_ID" --text "$CMD" --cols "$COLS" --rows "$ROWS" --submit --fallback',
    '    else',
    '      hc send "$TERM_ID" "$CMD"',
    '    fi',
    '  done',
    ') >/dev/null 2>&1 </dev/null &',
  ].join("\n");
  return {
    command: "sh",
    args: [
      "-c",
      script,
      "sh",
      String(sourcePath || ""),
      String(terminal || ""),
      String(Number.isInteger(cols) && cols > 0 ? cols : 0),
      String(Number.isInteger(rows) && rows > 0 ? rows : 0),
      gap,
      ...list,
    ],
  };
}

// ---- Session Search v2: query parsing, FTS building, highlights, UI state (pure) ----

export const SEARCH_AGENT_IDS = ["pi", "claude", "codex", "cursor", "agy", "opencode"];
const QUERY_OP_ALIASES = { agent: "agent", harness: "agent", in: "agent", project: "project", proj: "project", days: "days", branch: "branch", role: "role" };
const AGENT_ALIASES = { "claude-code": "claude", antigravity: "agy", gemini: "agy", "cursor-agent": "cursor" };

function cleanTermText(s) {
  return String(s ?? "").replace(/["*():^\\{}[\]]/g, " ").replace(/\s+/g, " ").trim();
}

// Parse raw search box text into free-text terms plus inline filter operators.
// Terms: { text, phrase, exact } — `exact` for user-quoted phrases, `phrase` for identifiers with -./_ .
export function parseSearchQuery(raw) {
  const filters = { agent: null, project: null, days: null, branch: null, role: "all" };
  const terms = [];
  const src = typeof raw === "string" ? raw : "";
  const re = /([A-Za-z]+):("([^"]*)"?|\S*)|"([^"]*)("?)|(\S+)/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    if (m[1] !== undefined) {
      const op = QUERY_OP_ALIASES[m[1].toLowerCase()];
      const val = (m[3] !== undefined ? m[3] : m[2] || "").trim();
      if (op && val) {
        const low = val.toLowerCase();
        if (op === "agent") {
          const id = AGENT_ALIASES[low] || low;
          if (SEARCH_AGENT_IDS.includes(id)) filters.agent = id;
        } else if (op === "days") {
          const n = Math.floor(Number(val));
          if (Number.isFinite(n) && n > 0) filters.days = n;
        } else if (op === "role") {
          if (low === "user" || low === "assistant" || low === "all") filters.role = low;
        } else {
          filters[op] = val;
        }
        continue;
      }
      if (op && !val) continue; // half-typed operator ("agent:")
      const t = cleanTermText(m[0]);
      if (t) terms.push({ text: t, phrase: /[-./_:]/.test(m[0]), exact: false });
      continue;
    }
    if (m[4] !== undefined) {
      const closed = m[5] === '"';
      const t = cleanTermText(m[4]);
      if (!t) continue;
      if (closed) terms.push({ text: t, phrase: true, exact: true });
      else for (const w of t.split(" ")) terms.push({ text: w, phrase: /[-./_]/.test(w), exact: false });
      continue;
    }
    const tok = m[6];
    const t = cleanTermText(tok);
    if (!t) continue;
    terms.push({ text: /^(AND|OR|NOT|NEAR)$/.test(t) ? t.toLowerCase() : t, phrase: /[-./_]/.test(t) || t.includes(" "), exact: false });
  }
  const text = terms.map((x) => (x.exact ? `"${x.text}"` : x.text)).join(" ");
  return { text, terms: terms.slice(0, 12), filters };
}

// FTS5 MATCH expression from parsed terms. mode: "and" | "or".
export function buildFtsMatch(terms, mode = "and") {
  if (!Array.isArray(terms) || !terms.length) return "";
  const parts = terms
    .map((t) => String(t?.text ?? "").replace(/"/g, " ").trim())
    // Prefix wildcard only from 3 chars: "on"* would match one/only.
    .map((txt, i) => (txt ? (terms[i].exact || txt.length < 3 ? `"${txt}"` : `"${txt}"*`) : ""))
    .filter(Boolean);
  return parts.join(mode === "or" ? " OR " : " AND ");
}

// ---- Natural-language queries (mirrors internal/query/nl.go) ----

const STOPWORDS = new Set([
  "a", "an", "the", "that", "this", "these", "those", "which", "who", "whom", "what", "where", "when", "why", "how",
  "is", "am", "are", "was", "were", "be", "been", "being", "have", "has", "had", "do", "does", "did",
  "on", "in", "at", "to", "for", "of", "with", "about", "from", "by", "as", "into", "onto", "over", "than",
  "my", "me", "i", "we", "us", "our", "you", "your", "it", "its", "they", "them", "their", "he", "she", "his", "her",
  "and", "or", "but", "not", "so", "if", "then", "can", "could", "would", "should", "will", "there", "here",
]);
// Generic conversational words: half weight in quorum coverage, and left out
// of the relaxed OR expression when at least two strong terms exist.
const SOFT_TERMS = new Set([
  "agent", "agents", "session", "sessions", "chat", "chats", "conversation", "conversations",
  "work", "worked", "working", "works", "talk", "talked", "help", "helped", "make", "made",
  "build", "built", "find", "found", "show", "search", "thing", "things", "stuff", "something",
  "some", "just", "also", "like", "want", "wanted", "need", "needed", "use", "used", "using", "get", "got",
]);
const SOFT_WEIGHT = 0.5;
const plainToken = (t) => !t.exact && !t.phrase;
const isSoftTerm = (t) => plainToken(t) && SOFT_TERMS.has(String(t.text).toLowerCase());

// Drops stopwords; returns the input when nothing would remain.
export function contentTerms(terms) {
  const out = (terms || []).filter((t) => !(plainToken(t) && STOPWORDS.has(String(t.text).toLowerCase())));
  return out.length ? out : terms || [];
}

// Strips one inflection (ing/ed/s) so prefix queries match sibling forms.
export function stemTerm(t) {
  if (!plainToken(t)) return t;
  const w = String(t.text).toLowerCase();
  const n = [...w].length;
  let cut = 0;
  if (n >= 7 && w.endsWith("ing")) cut = 3;
  else if (n >= 6 && w.endsWith("ed")) cut = 2;
  else if (n >= 5 && w.endsWith("s") && !w.endsWith("ss")) cut = 1;
  return cut ? { text: w.slice(0, w.length - cut), phrase: false, exact: false } : t;
}

export function relaxedTerms(content) {
  const all = content.map(stemTerm);
  const strong = content.filter((t) => !isSoftTerm(t)).map(stemTerm);
  return strong.length >= 2 ? strong : all;
}

const isLN = (ch) => /[\p{L}\p{N}]/u.test(ch);
// Needles under 3 chars must be whole words (mirrors the FTS wildcard floor).
function containsWordPrefix(low, needle) {
  const whole = [...needle].length < 3;
  let from = 0;
  for (;;) {
    const i = low.indexOf(needle, from);
    if (i < 0) return false;
    const c = i > 0 ? low.charCodeAt(i - 1) : 0x20;
    const prev = c >= 0xdc00 && c <= 0xdfff && i >= 2 ? low.codePointAt(i - 2) : c;
    if (!isLN(String.fromCodePoint(prev))) {
      const e = i + needle.length;
      if (!whole || e >= low.length || !isLN(String.fromCodePoint(low.codePointAt(e)))) return true;
    }
    from = i + 1;
  }
}

// Scores relaxed matches by distinct weighted term coverage.
export function buildQuorum(content) {
  const needles = content.map((t) => String(stemTerm(t).text).toLowerCase());
  const plain = content.map(plainToken);
  const weights = content.map((t) => (isSoftTerm(t) ? SOFT_WEIGHT : 1));
  return {
    full: 2 ** needles.length - 1,
    mask(text) {
      if (!needles.length || !text) return 0;
      const low = String(text).toLowerCase();
      let m = 0;
      needles.forEach((n, i) => {
        if (n && (plain[i] ? containsWordPrefix(low, n) : low.includes(n))) m |= 1 << i;
      });
      return m;
    },
    mul(m) {
      let w = 0;
      weights.forEach((x, i) => { if (m & (1 << i)) w += x; });
      if (w < SOFT_WEIGHT) w = SOFT_WEIGHT;
      return w * w;
    },
  };
}

// Strip «» markers into plain text + UTF-16 highlight spans.
export function computeHighlightSpans(marked) {
  const src = typeof marked === "string" ? marked : "";
  let plain = "";
  const highlights = [];
  let open = -1;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === "«") { if (open < 0) open = plain.length; continue; }
    if (ch === "»") {
      if (open >= 0 && plain.length > open) highlights.push({ start: open, end: plain.length });
      open = -1;
      continue;
    }
    plain += ch;
  }
  if (open >= 0 && plain.length > open) highlights.push({ start: open, end: plain.length });
  return { plain, highlights };
}

export function markHighlightSpans(plain, highlights) {
  let out = "", last = 0;
  for (const h of highlights || []) {
    if (h.start < last || h.end <= h.start) continue;
    out += plain.slice(last, h.start) + "«" + plain.slice(h.start, h.end) + "»";
    last = h.end;
  }
  return out + plain.slice(last);
}

// Clamp a «»-marked snippet to max chars, centered on the first hit, keeping markers balanced.
export function clampMarkedSnippet(marked, max = 240) {
  const flat = String(marked ?? "").replace(/\s+/g, " ").trim();
  const { plain, highlights } = computeHighlightSpans(flat);
  if (plain.length <= max) return { snippet: flat, plain, highlights };
  const first = highlights[0]?.start ?? 0;
  let start = Math.max(0, Math.min(first - Math.floor(max / 3), plain.length - max));
  let end = Math.min(plain.length, start + max);
  const pre = start > 0 && !plain.slice(0, start).endsWith("…") ? "…" : "";
  const suf = end < plain.length && !plain.slice(end).startsWith("…") ? "…" : "";
  const body = plain.slice(start + (pre ? 1 : 0), end - (suf ? 1 : 0));
  const shift = start + (pre ? 1 : 0) - pre.length;
  const spans = highlights
    .map((h) => ({ start: h.start - shift, end: h.end - shift }))
    .map((h) => ({ start: Math.max(pre.length, h.start), end: Math.min(pre.length + body.length, h.end) }))
    .filter((h) => h.end > h.start);
  const p = pre + body + suf;
  return { snippet: markHighlightSpans(p, spans), plain: p, highlights: spans };
}

// Flatten grouped results into navigable rows. Headers are never selectable.
export function sessionResultRows(results, { sessionLimit = 3, messageLimit = 20 } = {}) {
  const rows = [];
  const sessions = (results?.sessions || []).slice(0, sessionLimit);
  const messages = (results?.messages || []).slice(0, messageLimit);
  if (sessions.length) {
    rows.push({ kind: "header", label: "Sessions" });
    for (const s of sessions) rows.push({ kind: "session", item: s });
  }
  if (messages.length) {
    rows.push({ kind: "header", label: "Messages" });
    for (const h of messages) rows.push({ kind: "message", item: h });
  }
  return rows;
}

export function emptyStateRows(recentSearches, recents, { searchLimit = 5 } = {}) {
  const rows = [];
  const qs = (recentSearches || []).slice(0, searchLimit);
  if (qs.length) {
    rows.push({ kind: "header", label: "Recent searches", action: "clear-searches" });
    for (const q of qs) rows.push({ kind: "recent-search", query: q });
  }
  if ((recents || []).length) {
    rows.push({ kind: "header", label: "Recent" });
    for (const s of recents) rows.push({ kind: "session", item: s });
  }
  return rows;
}

export const isSelectableRow = (r) => Boolean(r) && r.kind !== "header";

export function firstSelectable(rows) {
  const i = (rows || []).findIndex(isSelectableRow);
  return i < 0 ? -1 : i;
}

// Move selection by delta skipping headers (wraps).
export function moveSelectable(rows, idx, delta) {
  const n = rows?.length || 0;
  if (!n || !rows.some(isSelectableRow)) return -1;
  let i = idx < 0 ? (delta > 0 ? -1 : 0) : idx;
  for (let step = 0; step < n; step++) {
    i = (i + (delta > 0 ? 1 : -1) + n) % n;
    if (isSelectableRow(rows[i])) return i;
  }
  return idx;
}

// Session row → resumable session shape (preserves resumeArgv inputs for message hits too).
export function rowSession(row) {
  if (!row) return null;
  if (row.kind === "session") return row.item;
  if (row.kind === "message") {
    const h = row.item;
    return { key: h.sessionKey, id: h.sessionId, agent: h.agent, file: h.file, cwd: h.cwd, title: h.sessionTitle, matchedMsgIdx: h.msgIdx };
  }
  return null;
}

export const EMPTY_SESSION_FILTERS = Object.freeze({ agent: null, project: null, cwd: null, days: null, branch: null });

export function hasActiveFilters(f) {
  return Boolean(f && (f.agent || f.project || f.cwd || f.days || f.branch));
}

// Toggle one filter dimension; selecting the active value clears it.
export function nextFilterState(filters, kind, value) {
  const cur = { ...EMPTY_SESSION_FILTERS, ...(filters || {}) };
  if (kind === "clear") return { ...EMPTY_SESSION_FILTERS };
  if (!(kind in cur)) return cur;
  if (value === null || value === undefined || cur[kind] === value) cur[kind] = null;
  else cur[kind] = value;
  if (kind === "project" && cur.project) cur.cwd = null;
  if (kind === "cwd" && cur.cwd) cur.project = null;
  return cur;
}

// Escape ladder: preview -> results, filters -> results, query -> clear, else exit.
export function sessionBackAction({ viewMode = "results", query = "" } = {}) {
  if (viewMode === "preview" || viewMode === "filters") return "results";
  if (String(query).length > 0) return "clear-query";
  return "exit";
}

export function pushRecentSearch(list, query, max = 8) {
  const q = String(query ?? "").replace(/\s+/g, " ").trim();
  const prev = Array.isArray(list) ? list.filter((x) => typeof x === "string" && x.trim()) : [];
  if (q.length < 2) return prev.slice(0, max);
  return [q, ...prev.filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, max);
}

export const UPDATED_WINDOWS = [
  { days: 1, key: "today", label: "Today", chip: "Today" },
  { days: 3, key: "3d", label: "Last 3 days", chip: "Last 3d" },
  { days: 7, key: "7d", label: "Last 7 days", chip: "Last 7d" },
  { days: 30, key: "30d", label: "Last 30 days", chip: "Last 30d" },
];

const PALETTE_AGENT_ORDER = ["pi", "claude", "codex", "agy", "cursor", "opencode"];

// Two-column filter palette rows: col 0 = Updated + Agent, col 1 = Project.
export function filterPaletteColumns(facets, filters, { projectLimit = 12 } = {}) {
  const f = { ...EMPTY_SESSION_FILTERS, ...(filters || {}) };
  const left = [{ kind: "header", label: "Updated" }];
  for (const w of UPDATED_WINDOWS) {
    left.push({ kind: "days", value: w.days, label: w.label, count: Number(facets?.windows?.[w.key]) || 0, active: f.days === w.days });
  }
  left.push({ kind: "header", label: "Agent" });
  const agentCounts = new Map((facets?.agents || []).map((a) => [a.id, Number(a.count) || 0]));
  for (const id of PALETTE_AGENT_ORDER) {
    left.push({ kind: "agent", value: id, label: AGENTS[id]?.label || id, count: agentCounts.get(id) || 0, active: f.agent === id });
  }
  const right = [{ kind: "header", label: "Project" }];
  const projects = (facets?.projects || []).slice(0, projectLimit);
  if (f.project && !projects.some((p) => p.project === f.project)) projects.unshift({ project: f.project, count: 0 });
  for (const p of projects) {
    right.push({ kind: "project", value: p.project, label: p.project, cwd: p.cwd || "", count: Number(p.count) || 0, active: f.project === p.project });
  }
  return [left, right];
}

export function filterChipLabels(filters) {
  const f = { ...EMPTY_SESSION_FILTERS, ...(filters || {}) };
  const win = UPDATED_WINDOWS.find((w) => w.days === f.days);
  return {
    agent: f.agent ? AGENTS[f.agent]?.label || f.agent : "All agents",
    project: f.cwd ? baseName(f.cwd) || f.cwd : f.project || "All projects",
    days: win ? win.chip : f.days ? `Last ${f.days}d` : "Any time",
  };
}

// Daemon params (camelCase) from UI state.
export function searchParamsFromUi({ query, sort = "best", filters = {}, limit = 12, messageLimit = 20 } = {}) {
  const p = { query: String(query ?? ""), sort, group: true, limit, messageLimit, subagents: "demote" };
  if (filters.agent) p.agent = filters.agent;
  if (filters.project) p.project = filters.project;
  if (filters.cwd) p.cwd = filters.cwd;
  if (filters.days) p.days = filters.days;
  if (filters.branch) p.branch = filters.branch;
  return p;
}

// camelCase params -> CLI argv flags (arrays repeat, booleans true -> bare flag).
export function paramsToCliArgs(params) {
  const out = [];
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === false || v === "") continue;
    const flag = "--" + k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
    if (Array.isArray(v)) { for (const x of v) out.push(flag, String(x)); }
    else if (v === true) out.push(flag);
    else out.push(flag, String(v));
  }
  return out;
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Mark query term occurrences in text with «», centered and clamped to max chars.
// Non-exact terms match as word prefixes; `substring` matches anywhere (trigram/LIKE modes).
export function highlightTerms(text, terms, { max = 240, substring = false } = {}) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  const words = (terms || []).map((t) => String(t?.text ?? t ?? "").trim()).filter(Boolean);
  if (!flat || !words.length) return { ...clampMarkedSnippet(flat.slice(0, max * 2), max), hit: false };
  const alts = words
    .sort((a, b) => b.length - a.length)
    .map((w) => w.split(/[^\p{L}\p{N}]+/u).filter(Boolean).map(escapeRe).join("[^\\p{L}\\p{N}]+"))
    .filter(Boolean);
  if (!alts.length) return { ...clampMarkedSnippet(flat.slice(0, max * 2), max), hit: false };
  const body = `(?:${alts.join("|")})`;
  const re = substring
    ? new RegExp(body, "giu")
    : new RegExp(`(?<![\\p{L}\\p{N}])${body}[\\p{L}\\p{N}_]*`, "giu");
  let out = "", last = 0, hit = false, m;
  while ((m = re.exec(flat)) !== null) {
    if (!m[0]) { re.lastIndex++; continue; }
    hit = true;
    out += flat.slice(last, m.index) + "«" + m[0] + "»";
    last = m.index + m[0].length;
  }
  out += flat.slice(last);
  return { ...clampMarkedSnippet(out, max), hit };
}

// Streaming UTF-8 decoder. Herdr's Luau/JS runtime has no TextDecoder, so a
// byte-per-char fallback turned «, », … into Latin-1 mojibake (Â«, â¦).
// Carries incomplete multi-byte sequences across chunk boundaries.
export function decodeUtf8Bytes(bytes, start = 0, end = bytes.length) {
  let out = "";
  let i = start;
  while (i < end) {
    const b0 = bytes[i];
    let cp = 0xfffd;
    let len = 1;
    if (b0 < 0x80) {
      cp = b0;
    } else if (b0 >= 0xc2 && b0 < 0xe0 && i + 1 < end && (bytes[i + 1] & 0xc0) === 0x80) {
      cp = ((b0 & 0x1f) << 6) | (bytes[i + 1] & 0x3f);
      len = 2;
    } else if (b0 >= 0xe0 && b0 < 0xf0 && i + 2 < end && (bytes[i + 1] & 0xc0) === 0x80 && (bytes[i + 2] & 0xc0) === 0x80) {
      const c = ((b0 & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f);
      if (c >= 0x800 && (c < 0xd800 || c > 0xdfff)) { cp = c; len = 3; }
    } else if (b0 >= 0xf0 && b0 < 0xf5 && i + 3 < end && (bytes[i + 1] & 0xc0) === 0x80 && (bytes[i + 2] & 0xc0) === 0x80 && (bytes[i + 3] & 0xc0) === 0x80) {
      const c = ((b0 & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f);
      if (c >= 0x10000 && c <= 0x10ffff) { cp = c; len = 4; }
    }
    out += String.fromCodePoint(cp);
    i += len;
  }
  return out;
}

// Length of an incomplete UTF-8 sequence at the tail of `bytes` (0 if none).
function utf8IncompleteTail(bytes) {
  const n = bytes.length;
  for (let k = 1; k <= 3 && k <= n; k++) {
    const b = bytes[n - k];
    if ((b & 0xc0) === 0x80) continue; // continuation byte, keep looking back
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    return need > k ? k : 0;
  }
  return 0;
}

export function createUtf8StreamDecoder() {
  let pending = null;
  return {
    push(chunk) {
      if (chunk == null) return "";
      if (typeof chunk === "string") return chunk;
      let bytes = chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : chunk;
      if (pending && pending.length) {
        const merged = new Uint8Array(pending.length + chunk.length);
        merged.set(pending, 0);
        merged.set(bytes, pending.length);
        bytes = merged;
      }
      const tail = utf8IncompleteTail(bytes);
      pending = tail ? Uint8Array.from(bytes.slice(bytes.length - tail)) : null;
      return decodeUtf8Bytes(bytes, 0, bytes.length - tail);
    },
    flush() {
      const rest = pending ? decodeUtf8Bytes(pending) : "";
      pending = null;
      return rest;
    },
  };
}

// ---- Tag agent (pure) ----
// Every open agent under the name Herdr's sidebar gives it. Naming and nesting follow the Inbox mod's
// name.js, row-model.js and tree.js; the sandbox can't import those, so the rules are ported here.

const AGENT_TITLE_MARKS = { pi: /^π - /u, opencode: /^OC \| / };
const BARE_COMMANDS = new Set([
  ...Object.keys(BIN_MAP), "gemini", "aider", "goose", "amp", "droid", "node", "bun", "deno", "python", "python3", "ruby",
  "zsh", "bash", "sh", "fish", "dash", "ksh", "nu", "pwsh", "env", "npx", "bunx",
]);
const TITLE_UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const TITLE_OPAQUE_RE = /^(?:[0-9a-f]{8,}|[a-z]{1,6}_[0-9A-Za-z_-]{12,}|[0-9a-f_-]{16,})$/i;
const TITLE_CLI_RE = /^(?:\S*\/)?[a-z][a-z0-9._-]*\s+(?:--[a-z0-9][a-z0-9_-]*(?:=|\s|$)|-[a-zA-Z](?:\s|$))/;
const TITLE_ENV_RE = /^[A-Z_][A-Z0-9_]*=\S+\s+/;

const isAgentTerminal = (k) => k?.status != null || Boolean(k?.program?.agent);
const labelText = (k, key) => (typeof k?.labels?.[key] === "string" ? k.labels[key].trim() : "");

// One line, no control or zero-width characters, no leading emoji or symbols, and no "@" (it would split the tag).
export function cleanAgentName(raw) {
  return String(raw ?? "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}@]+/gu, " ")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Whether a title names work, rather than a program, path, command line, id, host prompt or folder.
function isTellingAgentTitle(title, { program, app, address, folder, spaceName }) {
  if (!title) return false;
  const low = title.toLowerCase();
  if ([program?.name, program?.key, app, address].some((x) => x && low === String(x).toLowerCase())) return false;
  if (title === folder || title === spaceName || BARE_COMMANDS.has(low)) return false;
  if (/^(?:~\/|\/|\.\.?\/|[a-z]:\\|file:\/\/|https?:\/\/)/i.test(title)) return false;
  if (!/\s/.test(title) && /[\\/]/.test(title)) return false;
  if (TITLE_UUID_RE.test(title) || TITLE_OPAQUE_RE.test(title)) return false;
  if (TITLE_CLI_RE.test(title) || TITLE_ENV_RE.test(title)) return false;
  return !(BARE_COMMANDS.has(low.split(/\s+/)[0]) && /\s--?[a-z0-9]/i.test(title));
}

// Checkout folder under a worktrees root: ~/dev/worktrees/<repo>/<name>, or <repo>/.worktrees/<name>.
export function worktreeName(cwd) {
  const parts = String(cwd ?? "").split("/").filter(Boolean);
  const at = parts.findIndex((p) => p === "worktrees" || p === ".worktrees");
  if (at < 0) return "";
  const inRepo = parts[at] === ".worktrees" || Boolean(parts[at - 1]?.startsWith("."));
  return (inRepo ? parts[at + 1] : parts[at + 2] ?? parts[at + 1]) ?? "";
}

const plainWords = (s) => String(s ?? "").normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// A Lead's card leads with its project: the space's name, unless its own title is the one that matches the project.
function leadCardName(title, spaceName, project) {
  const own = title.replace(/\s+lead$/iu, "").trim();
  const w = plainWords(own);
  const same = (s) => {
    const n = plainWords(s);
    return Boolean(n) && (n === w || n.startsWith(`${w} `) || w.startsWith(`${n} `));
  };
  if (!w || same(spaceName)) return spaceName || own || project;
  if (project && same(project)) return own;
  return spaceName || project || own;
}

const AGENT_STATUS_RANK = { blocked: 0, working: 1, done: 2, idle: 3 };

// Snapshot of every live agent, in picker order: Chief, then the most urgent and most recent agents, each followed by
// its sub-agents; the terminal being typed into comes last.
export function collectAgentEntries(
  { agents = [], terminals = [], panes = [], spaces = [] } = {},
  { self = null, chiefAlias = "", sessionTitles = null } = {},
) {
  const term = new Map(terminals.map((k) => [k.address, k]));
  const listed = new Map(agents.map((a) => [a.address, a]));
  const paneOf = new Map(panes.filter((p) => p.terminal).map((p) => [p.terminal, p]));
  const tabs = new Map(spaces.flatMap((s) => (s.tabs ?? []).map((tab) => [tab.id, { tab, space: s }])));

  // An agent Herdr lists whose terminal hasn't loaded yet (a remote machine) still counts.
  const live = [
    ...terminals.filter((k) => k.state === "live" && isAgentTerminal(k)),
    ...agents.filter((a) => !term.has(a.address)).map((a) => ({ ...a, state: "live", labels: {} })),
  ];

  // Nearest live agent above it, through any live shells between.
  const parentOf = (address) => {
    const seen = new Set([address]);
    let up = term.get(address)?.parent;
    while (up && !seen.has(up)) {
      const k = term.get(up);
      if (k?.state !== "live") return null;
      if (isAgentTerminal(k)) return up;
      seen.add(up);
      up = k.parent;
    }
    return null;
  };
  const parents = new Map(live.map((k) => [k.address, parentOf(k.address)]));

  // Oldest first: a named tab names only its oldest top-level agent.
  const tabIdOf = (address) => listed.get(address)?.tab ?? paneOf.get(address)?.tab ?? null;
  const tabOwner = new Map();
  for (const k of live) {
    const id = tabIdOf(k.address);
    if (!id || parents.get(k.address)) continue;
    const cur = tabOwner.get(id);
    if (!cur || (k.created_ms ?? Infinity) < (cur.created_ms ?? Infinity)) tabOwner.set(id, k);
  }

  const wordOf = (k) => {
    if (k.status === "error") return "blocked";
    const a = listed.get(k.address);
    const word = a?.status ?? k.status ?? "idle";
    // Herdr's agents() turns a read "done" into "idle"; a pane-less sub-agent isn't in it, so read the seen label.
    if (!a && word === "done" && Number(k.labels?.["herdr.seen"]) >= k.turn) return "idle";
    return word in AGENT_STATUS_RANK ? word : "idle";
  };

  const entries = live.map((k, order) => {
    const { address } = k;
    const a = listed.get(address);
    const pane = paneOf.get(address);
    const parentAddress = parents.get(address);
    const program = a?.program ?? k.program ?? null;
    const app = a?.app ?? k.report?.app ?? null;
    const cwd = pane?.cwd || k.foreground?.cwd || k.cwd || "";

    // A sub-agent without a pane lives where its nearest placed ancestor does.
    let place = null;
    for (let at = address, seen = new Set(); at && !seen.has(at) && !place; at = parents.get(at)) {
      seen.add(at);
      place = tabs.get(tabIdOf(at)) ?? null;
    }
    const spaceName = cleanAgentName(a?.space_name ?? place?.space.name ?? labelText(k, "where").split(" / ")[0]);
    const project = labelText(k, "project");
    const projectTitle = cleanAgentName(labelText(k, "project.title"));
    const roleLabel = labelText(k, "project.role");
    const role = roleLabel === "chief" && !project ? "chief" : roleLabel === "lead" ? "lead" : parentAddress ? "subagent" : "agent";

    const ctx = { program, app, address, folder: baseName(cwd), spaceName };
    const rawTitle = String(a?.title ?? k.title ?? "");
    const telling = (raw) => {
      const s = cleanAgentName(raw);
      // "@" marks a shell's user@host prompt, which cleaning would hide.
      return !String(raw ?? "").includes("@") && isTellingAgentTitle(s, ctx) ? s : "";
    };
    // Another program's title mark means the title was left behind by it.
    const key = program?.key;
    const stale = Object.entries(AGENT_TITLE_MARKS).some(([id, re]) => id !== key && re.test(rawTitle));
    let ownTitle = stale ? "" : rawTitle.replace(AGENT_TITLE_MARKS[key] ?? "", "");
    if (key === "pi" && ctx.folder && ownTitle.endsWith(` - ${ctx.folder}`)) ownTitle = ownTitle.slice(0, -ctx.folder.length - 3);

    const topLevelName = () => {
      const paneRaw = a?.pane_name ?? pane?.name;
      const paneName = telling(paneRaw);
      if (paneName && cleanAgentName(labelText(k, "smart-rename.pane")) === cleanAgentName(paneRaw)) return paneName;
      const session = labelText(k, "pi.session");
      if (key === "pi" && session && !session.startsWith("/")) return cleanAgentName(session);
      const tab = tabs.get(tabIdOf(address))?.tab;
      const tabName = tab?.named ? cleanAgentName(tab.name) : "";
      if (paneName) return paneName;
      if (tabName && tabOwner.get(tab.id) === k) return tabName;
      // Without a pane it has no sidebar row; the name it was started with beats a generated title.
      if (!a && !pane && !projectTitle && cleanAgentName(k.name)) return cleanAgentName(k.name);
      return projectTitle || telling(ownTitle) || telling(k.name) || telling(sessionTitles?.[address]) || tabName;
    };

    const fallback = cleanAgentName(program?.name) || address;
    let name;
    if (role === "chief") name = cleanAgentName(chiefAlias) || projectTitle || "Shepherd";
    else if (role === "subagent") name = projectTitle || cleanAgentName(k.name) || cleanAgentName(k.template) || fallback;
    else name = topLevelName();
    if (role === "lead") name = leadCardName(name, spaceName, project);

    return {
      name: cleanAgentName(name) || fallback,
      address,
      title: rawTitle.trim(),
      tabName: cleanAgentName(place?.tab.named ? place.tab.name : ""),
      spaceName,
      project,
      worktree: worktreeName(cwd),
      branch: pane?.branch ?? "",
      role,
      parentAddress: role === "subagent" ? parentAddress : null,
      parentName: "",
      program,
      agentId: APP_MAP[key] ?? APP_MAP[String(app ?? "").toLowerCase()] ?? detectAgent(k, a ?? null),
      status: wordOf(k),
      cwd,
      isSelf: address === self,
      at: a?.since ?? k.status_ms ?? k.created_ms ?? 0,
      order,
    };
  });

  const byAddress = new Map(entries.map((e) => [e.address, e]));
  const kids = new Map();
  const roots = [];
  for (const e of entries) {
    e.parentName = byAddress.get(e.parentAddress)?.name ?? "";
    if (!e.parentAddress) { roots.push(e); continue; }
    kids.set(e.parentAddress, [...(kids.get(e.parentAddress) ?? []), e]);
  }
  const groupOf = (e, seen = new Set()) => {
    if (seen.has(e.address)) return [];
    seen.add(e.address);
    return [e, ...(kids.get(e.address) ?? []).flatMap((kid) => groupOf(kid, seen))];
  };
  const groups = roots.map((root) => {
    const members = groupOf(root);
    const words = members.slice(1).map((e) => e.status);
    // As the sidebar's card: stuck anywhere under it needs the person; waiting on working sub-agents is working.
    if (words.includes("blocked")) root.status = "blocked";
    else if (root.status === "idle" && words.includes("working")) root.status = "working";
    return { root, members, at: Math.max(...members.map((e) => e.at)) };
  });
  groups.sort((x, y) =>
    Number(y.root.role === "chief") - Number(x.root.role === "chief")
    || AGENT_STATUS_RANK[x.root.status] - AGENT_STATUS_RANK[y.root.status]
    || y.at - x.at
    || x.root.order - y.root.order);
  const ordered = groups.flatMap((g) => g.members);
  // Parents that point at each other have no root; keep them rather than lose them.
  const placed = new Set(ordered);
  const all = [...ordered, ...entries.filter((e) => !placed.has(e))];
  return [...all.filter((e) => !e.isSelf), ...all.filter((e) => e.isSelf)].map(({ at: _at, order: _order, ...e }) => e);
}

const searchText = (s) => String(s ?? "").normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();

function agentTokenScore(token, name, address, hay) {
  if (address === token || address.endsWith(`/${token}`)) return 1000;
  if (name === token) return 900;
  if (name.startsWith(token)) return 800;
  if (address.startsWith(token) || address.includes(`/${token}`)) return 700;
  const words = name.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (words.some((w) => w.startsWith(token))) return 600;
  if (name.includes(token)) return 500;
  if (token.length >= 2 && words.map((w) => w[0]).join("").startsWith(token)) return 400; // "kb" -> Knowledge Base
  if (hay.includes(token)) return 200;
  // Skipped letters, on the name only and from a word's start, so short queries stay precise.
  if (token.length < 3) return 0;
  return words.some((_w, i) => {
    let at = 0;
    const rest = words.slice(i).join("");
    return rest[0] === token[0] && [...token].every((ch) => (at = rest.indexOf(ch, at) + 1) > 0);
  }) ? 50 : 0;
}

// Every word must match somewhere in what the sidebar shows; name and Herdr id matches rank first.
export function filterAgentEntries(entries, query = "") {
  const q = searchText(query).replace(/^[\s@]+/, "").replace(/\s+/g, " ").trim();
  if (!q) return [...(entries ?? [])];
  const tokens = q.split(" ");
  return (entries ?? [])
    .map((e, i) => {
      const name = searchText(e.name);
      const address = searchText(e.address);
      const aliases = Object.keys(APP_MAP).filter((k) => APP_MAP[k] === e.agentId);
      const hay = searchText([
        e.name, e.address, e.title, e.tabName, e.spaceName, e.project, e.worktree, e.branch, baseName(e.cwd),
        e.parentName, e.parentAddress, e.role, e.agentId, e.program?.name, ...aliases,
      ].filter(Boolean).join("\n"));
      const scores = tokens.map((token) => agentTokenScore(token, name, address, hay));
      if (scores.includes(0)) return null;
      const phrase = name === q ? 2000 : name.startsWith(q) ? 1000 : name.includes(q) ? 500 : 0;
      return { e, i, score: phrase + scores.reduce((sum, s) => sum + s, 0) / tokens.length };
    })
    .filter(Boolean)
    .sort((x, y) => y.score - x.score || x.i - y.i)
    .map(({ e }) => e);
}

const INLINE_ROUTED = new Set(["claude", "codex", "agy", "cursor", "opencode"]);

// The tag for one agent. Pi's leader-key extension looks the address up itself; the other harnesses carry the
// `hc` commands inline; a shell gets neither, and none of the characters it would act on.
export function formatAgentTag(entry, agentId) {
  if (!entry?.address) return "";
  const { address } = entry;
  const clean = cleanAgentName(entry.name) || address;
  if (INLINE_ROUTED.has(agentId)) {
    return `@${clean} - ${address} [Herdr agent: hc get/read/send/wait ${address}] `;
  }
  if (agentId === "pi") return `@${clean} - ${address} `;
  const safe = clean.replace(/[^\p{L}\p{N}\p{M} _.,:+=/-]+/gu, " ").replace(/\s+/g, " ").trim() || address;
  return `@${safe} - ${address} `;
}

export function handoffSettingsRows({ effective: config, userOverrides }, models) {
  const fixed = config.fixedModel;
  const overrides = Object.keys(userOverrides).length;
  const toggle = (id, label, help) => ({ id, label, value: onOff(config[id]), help, activate: () => ({ save: { [id]: !config[id] } }) });
  const selections = { ask: "Ask every time", current: "Current session", fixed: "Fixed model" };

  return [
    {
      id: "defaultPlacement", label: "Default placement", value: config.defaultPlacement === "tab" ? "Tab" : "Split",
      help: "Where a handoff opens the new session. Shift opens it the other way once.",
      activate: () => ({ save: { defaultPlacement: cycled(["split", "tab"], config.defaultPlacement) } }),
    },
    {
      id: "modelSelection", label: "Model selection", value: selections[config.modelSelection],
      help: "Used by /handoff in Pi. Ask opens a picker, Current keeps the session's model, Fixed uses the model below.",
      activate: () => {
        const modelSelection = cycled(HANDOFF_MODEL_SELECTIONS, config.modelSelection);
        return { save: { modelSelection }, ...(modelSelection === "fixed" && !fixed ? { notice: "Pick a fixed model below. Until then, handoff asks." } : {}) };
      },
    },
    {
      id: "fixedModel", label: "Fixed model", value: fixed ? describeModel({ ...fixed, model: `${fixed.provider}/${fixed.model}` }) : "Not set",
      help: "Used by /handoff in Pi when model selection is Fixed model.",
      activate: () => modelPicker("Fixed handoff model", models, fixed && `${fixed.provider}/${fixed.model}`, (ref) => {
        const slash = ref.indexOf("/");
        const base = { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
        return {
          picker: {
            title: "Thinking level",
            options: ["default", ...PI_THINKING].map((level) => ({
              label: level,
              selected: level === (fixed?.thinking ?? "default"),
              effect: {
                save: { fixedModel: { ...base, ...(level === "default" ? {} : { thinking: level }) } },
                ...(config.modelSelection === "fixed" ? {} : { notice: "Saved. Set model selection to Fixed model to use it." }),
              },
            })),
          },
        };
      }),
    },
    toggle("includeGitState", "Include git state", "Add the branch and changed files to the handoff."),
    toggle("includeWorkingFiles", "Include working files", "List the files this session touched last."),
    {
      id: "maxWorkingFiles", label: "Max working files", value: String(config.maxWorkingFiles),
      help: "How many recent files to list.",
      activate: () => ({ save: { maxWorkingFiles: cycled([3, 5, 10, 15], config.maxWorkingFiles) } }),
    },
    toggle("includeTasks", "Include tasks", "Used by /handoff in Pi. Carry the session's task list over to the new one."),
    toggle("saveArtifact", "Save handoff artifact", "Used by /handoff in Pi. Pilot always saves the transcript, because the new session reads it."),
    {
      id: "reset", label: "Reset to defaults", value: overrides ? `${overrides} changed` : "Using defaults",
      help: "Delete the handoff settings file.",
      activate: () => (overrides ? { reset: true, notice: "Back to the defaults." } : { notice: "Already using the defaults." }),
    },
  ];
}

export function settingsRows(tab, data) {
  if (!data) return [];
  return tab === "handoff" ? handoffSettingsRows(data.handoff, data.compaction.models) : compactionSettingsRows(data.compaction);
}

// Options matching every query word, plus the typed provider/model when the picker takes custom values.
export function filterPickerOptions(picker, query = "") {
  const text = query.trim();
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = picker.options.filter((o) => words.every((w) => `${o.label} ${o.detail ?? ""}`.toLowerCase().includes(w)));
  const effect = text && picker.custom?.(text);
  const known = picker.options.some((o) => (o.detail ?? "").split(" · ")[0] === text);
  return effect && !known ? [...hits, { label: "Use custom model", detail: text, effect }] : hits;
}

// ---- Compaction and handoff settings ----
// A row's activate() returns one effect for the view to carry out:
//   { save: patch, notice? } | { reset: true } | { notice }
//   | { picker: { title, options: [{ label, detail?, selected?, effect }], custom?: text => effect | null, menu?: true } }
//     (menu: a short fixed list with no filter field, so j and k move)
//   | { input: { title, hint, value, multiline?, parse: text => effect } }

export const COMPACTION_REASONS = ["manual", "threshold", "overflow"];
export const HANDOFF_MODEL_SELECTIONS = ["ask", "current", "fixed"];
export const HANDOFF_DEFAULTS = Object.freeze({
  defaultPlacement: "split",
  modelSelection: "ask",
  includeGitState: true,
  includeWorkingFiles: true,
  maxWorkingFiles: 5,
  includeTasks: true,
  saveArtifact: true,
});
export const SETTINGS_TABS = [{ id: "compaction", label: "Compaction" }, { id: "handoff", label: "Handoff" }];

const REASON_SETS = [
  ["All (manual, threshold, overflow)", ["manual", "threshold", "overflow"]],
  ["Threshold + overflow", ["threshold", "overflow"]],
  ["Manual + threshold", ["manual", "threshold"]],
  ["Manual only", ["manual"]],
  ["Threshold only", ["threshold"]],
  ["Overflow only", ["overflow"]],
];

// Default placement from the text of pi-handoff.json; "split" when it is missing or invalid.
export function handoffPlacementFrom(text) {
  try {
    return JSON.parse(text)?.defaultPlacement === "tab" ? "tab" : "split";
  } catch {
    return "split";
  }
}

export function parseTokenCount(text) {
  const m = /^(\d+(?:\.\d+)?)\s*(k)?$/i.exec(String(text ?? "").trim().replace(/[,_]/g, ""));
  return m ? Math.round(Number(m[1]) * (m[2] ? 1000 : 1)) : NaN;
}

export const formatTokenCount = (n) => (n % 1000 === 0 ? `${n / 1000}k tokens` : `${n} tokens`);

const onOff = (v) => (v ? "On" : "Off");
const cycled = (values, current) => values[(values.indexOf(current) + 1) % values.length];
const describeModel = (m) => `${m.model}${m.thinking ? ` (${m.thinking})` : ""}`;

function modelPicker(title, models, current, onPick) {
  return {
    picker: {
      title,
      options: models.map((m) => {
        const ref = `${m.provider}/${m.model}`;
        return { label: m.label, detail: [ref, TIER_LABELS[m.tier]].filter(Boolean).join(" · "), selected: ref === current, effect: onPick(ref) };
      }),
      custom: (text) => (/^[^/\s]+\/\S+$/.test(text) ? onPick(text) : null),
    },
  };
}

// Presets plus "Custom…", which opens an input. `check` returns a problem or "".
function numberPicker({ title, current, off, presets, format, hint, parse, check, save }) {
  const resolve = (value) => {
    const problem = check(value);
    return problem ? { notice: `Not saved: ${problem}` } : { save: save(value) };
  };
  const options = [
    ...(off ? [{ label: off, selected: current === undefined, effect: { save: save(null) } }] : []),
    ...presets.map((value) => ({ label: format(value), selected: value === current, effect: resolve(value) })),
  ];
  const isCustom = current !== undefined && !presets.includes(current);
  options.push({
    label: "Custom…",
    detail: isCustom ? format(current) : "",
    selected: isCustom,
    effect: { input: { title, hint, value: isCustom ? String(current) : "", parse: (text) => resolve(parse(text)) } },
  });
  return { picker: { title, options } };
}

export function compactionSettingsRows({ editable: config, userOverrides, models, presets }) {
  const [primary, ...fallbacks] = config.models;
  const { backgroundThresholdPercent: background, hardThresholdPercent: hard, compactOnExitMinTokens: exit } = config;
  const overrides = Object.keys(userOverrides).length;
  const withPrimary = (fn) => () => (primary ? fn() : { notice: "Pick a primary model first." });
  const percent = (value) => `${value}%`;
  const parsePercent = (text) => Number(text.trim().replace(/\s*%$/, "") || NaN);
  const inRange = (value) => (value >= 10 && value <= 99 ? "" : "enter a number from 10 to 99.");
  const reasons = COMPACTION_REASONS.filter((r) => config.reasons.includes(r)).join();
  const reasonIndex = REASON_SETS.findIndex(([, set]) => set.join() === reasons);
  const preset = presets.find((p) => p.id === config.promptPreset);

  return [
    {
      id: "enabled", label: "Custom model", value: onOff(config.enabled),
      help: "Write compaction summaries with the models below. Off uses the session model.",
      activate: withPrimary(() => ({ save: { enabled: !config.enabled } })),
    },
    {
      id: "model", label: "Primary model", value: primary?.model ?? "Not set",
      help: "The model that writes the summary. A small, fast model is usually enough.",
      activate: () => modelPicker("Primary model", models, primary?.model, (model) => ({
        save: { models: [{ ...primary, model }, ...fallbacks.filter((m) => m.model !== model)] },
      })),
    },
    {
      id: "thinking", label: "Primary thinking", value: primary?.thinking ?? "default",
      help: "Thinking level for the primary model. Default leaves it to the provider.",
      activate: withPrimary(() => {
        const level = cycled(["default", ...PI_THINKING], primary.thinking ?? "default");
        return { save: { models: [{ model: primary.model, ...(level === "default" ? {} : { thinking: level }) }, ...fallbacks] } };
      }),
    },
    {
      id: "fallbacks", label: "Fallback models",
      value: fallbacks.length ? `${fallbacks.length}: ${fallbacks.map(describeModel).join(", ")}` : "None",
      help: "Tried in order when the primary model fails. The session model is always the last resort.",
      activate: withPrimary(() => ({
        picker: {
          title: "Fallback models",
          options: [
            {
              label: "Add a model…",
              effect: modelPicker("Add fallback model", models.filter((m) => !config.models.some((c) => c.model === `${m.provider}/${m.model}`)), "", (model) => (
                config.models.some((m) => m.model === model) ? { notice: `${model} is already in the list.` } : { save: { models: [...config.models, { model }] } }
              )),
            },
            ...fallbacks.map((m, i) => ({ label: "Remove", detail: describeModel(m), effect: { save: { models: [primary, ...fallbacks.filter((_, j) => j !== i)] } } })),
            ...(fallbacks.length ? [{ label: "Clear all", effect: { save: { models: [primary] } } }] : []),
          ],
        },
      })),
    },
    {
      id: "background", label: "Background summary", value: background === undefined ? "Off" : percent(background),
      help: "Start the summary early, at this much context, so compaction does not have to wait. Must be below the hard threshold.",
      activate: () => numberPicker({
        title: "Background summary", current: background, off: "Off", presets: [45, 50, 55, 60, 65], format: percent,
        hint: "Percent of the context window, 10 to 99", parse: parsePercent,
        check: (v) => inRange(v) || (hard !== undefined && v >= hard ? `it must be below the hard threshold (${hard}%).` : ""),
        save: (v) => ({ backgroundThresholdPercent: v }),
      }),
    },
    {
      id: "hard", label: "Hard threshold", value: hard === undefined ? "Pi default" : percent(hard),
      help: "Compact once context reaches this share of the window. Must be above the background summary.",
      activate: () => numberPicker({
        title: "Hard threshold", current: hard, off: "Pi default", presets: [65, 70, 75, 80, 85], format: percent,
        hint: "Percent of the context window, 10 to 99", parse: parsePercent,
        check: (v) => inRange(v) || (background !== undefined && v <= background ? `it must be above the background summary (${background}%).` : ""),
        save: (v) => ({ hardThresholdPercent: v }),
      }),
    },
    {
      id: "exit", label: "Compact on exit", value: exit === undefined ? "Off" : formatTokenCount(exit),
      help: "When you quit, compact sessions of at least this size in the background, so a resume starts small.",
      activate: () => numberPicker({
        title: "Compact on exit", current: exit, off: "Off", presets: [50_000, 100_000, 150_000, 200_000], format: formatTokenCount,
        hint: "Tokens, for example 120k", parse: parseTokenCount,
        check: (v) => (v > 0 ? "" : "enter a number of tokens, such as 120k."),
        save: (v) => ({ compactOnExitMinTokens: v }),
      }),
    },
    {
      id: "reasons", label: "Reasons", value: REASON_SETS[reasonIndex]?.[0] ?? "None",
      help: "Which compactions use the custom model: /compact, the threshold, or a context overflow.",
      activate: () => ({ save: { reasons: REASON_SETS[(reasonIndex + 1) % REASON_SETS.length][1] } }),
    },
    {
      id: "timeout", label: "Attempt timeout", value: `${config.attemptTimeoutSeconds}s`,
      help: "How long each model may take before the next one is tried.",
      activate: () => numberPicker({
        title: "Attempt timeout", current: config.attemptTimeoutSeconds, presets: [30, 60, 90, 120, 180], format: (v) => `${v}s`,
        hint: "Seconds", parse: (text) => Number(text.trim().replace(/\s*s$/i, "") || NaN),
        check: (v) => (Number.isFinite(v) && v > 0 ? "" : "enter a positive number of seconds."),
        save: (v) => ({ attemptTimeoutSeconds: v }),
      }),
    },
    {
      id: "prompt", label: "Summary prompt", value: config.promptFile ? `File: ${config.promptFile}` : config.prompt ? "Custom inline" : preset?.label ?? "Pi default",
      help: "Instructions for the summary. The first message, file lists and session pointer are always added.",
      activate: () => {
        const field = (key, title, hint, multiline, value) => ({
          input: {
            title, hint, multiline, value,
            parse: (text) => (text.trim() ? { save: { [key]: multiline ? text : text.trim() } } : { notice: "Not saved: it is empty. Pick Pi default to remove a custom prompt." }),
          },
        });
        return {
          picker: {
            title: "Summary prompt",
            menu: true,
            options: [
              {
                label: "Pi default", detail: "Pi's built-in summary + Hermes extras",
                selected: !config.prompt && !config.promptFile && !preset,
                effect: { save: { prompt: null, promptFile: null, promptPreset: null } },
              },
              ...presets.map((p) => ({ label: p.label, detail: p.description, selected: p === preset, effect: { save: { promptPreset: p.id } } })),
              {
                label: "Edit custom prompt…", detail: preset ? `Starts from ${preset.label}` : "", selected: Boolean(config.prompt),
                effect: field("prompt", "Summary prompt", "Instructions for the summary…", true, config.prompt ?? preset?.prompt ?? ""),
              },
              {
                label: "Set prompt file path…", detail: config.promptFile ?? "", selected: Boolean(config.promptFile),
                effect: field("promptFile", "Prompt file path", "~/.pi/agent/prompts/compaction.md", false, config.promptFile ?? ""),
              },
            ],
          },
        };
      },
    },
    {
      id: "reset", label: "Reset overrides", value: overrides ? `${overrides} changed` : "Using profile defaults",
      help: "Delete the override file and go back to the profile defaults in settings.json.",
      activate: () => (overrides ? { reset: true, notice: "Back to the profile defaults." } : { notice: "Already using the profile defaults." }),
    },
  ];
}
