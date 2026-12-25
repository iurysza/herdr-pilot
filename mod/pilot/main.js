// Pilot: fast harness-agnostic chord palette, categorized skill picker, session search, and Plannotator launcher.
// Works over Pi, Antigravity CLI, Claude Code, Codex, Cursor, OpenCode, and plain shells.
import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, ScrollHandle, Textarea, TextareaState, TextView } from "gpui-base";
import net from "net";
import {
  theme,
  settings,
  focused,
  agents,
  panes,
  spaces,
  terminals,
  exec,
  hc,
  home,
  appHome,
  checking,
  readTextFile,
  writeTextFile,
  run,
  notify,
  closeOverlay,
  props,
  nextCommand,
  shared,
} from "herdr";
import {
  AGENTS,
  EMPTY_SESSION_FILTERS,
  SKILL_SORTS,
  adapterFor,
  baseName,
  buildFastSendExec,
  buildFastSendWarmupExec,
  buildHomeSections,
  buildSequentialSendExec,
  collectAgentEntries,
  createUtf8StreamDecoder,
  cycleThinking,
  emptyStateRows,
  filterChipLabels,
  filterPickerOptions,
  groupItems,
  handoffPlacementFrom,
  settingsRows,
  SETTINGS_TABS,
  filterPaletteColumns,
  firstSelectable,
  hasActiveFilters,
  modelDisplayRows,
  modelSwitchCommands,
  moveSelectable,
  nextFilterState,
  paramsToCliArgs,
  pushRecentSearch,
  rowSession,
  searchParamsFromUi,
  sessionBackAction,
  sessionResultRows,
  THINKING_SHORTCUTS,
  categoriesForSkills,
  detectAgent,
  filterAgentEntries,
  filterSkills,
  flattenSections,
  formatAgentTag,
  formatRelativeAge,
  HANDOFF_TARGETS,
  menuChordHit,
  normalizeHandoffGoal,
  layoutStrip,
  parseSkillFrontmatter,
  parseTerminalAddress,
  resolveTerminalDimensions,
  resumeArgv,
  splitHighlightSegments,
  splitMarkdownBlocks,
} from "./model.js";

const MOD = "mods/pilot";
const SKILL_STATS_DOCS_URL = "https://github.com/iurysza/herdr-pilot/blob/main/ai-artifacts/architecture.md#skills-and-usage-stats";
const SKILL_ROW_H = 34;
const SKILL_LIST_H = 376;
const SESSION_BODY_H = 384;
const AGENT_ROW_H = 46;
const AGENT_LIST_H = 408;
const DETAIL_VIEW_H = 460;
const CACHE_TTL_MS = 15000;
let sessionsCmdCache = null; // Promise<[cmd, leadingArgs]>
const SESSION_CACHE_TTL_MS = 8000;
const SESSION_DAEMON_VERSION = 2;

const PROJECT_BADGE_COLORS = ["#6366f1", "#10b981", "#f59e0b", "#ec4899", "#06b6d4", "#8b5cf6", "#f97316", "#14b8a6"];
function projectBadgeColor(name) {
  let h = 0;
  const s = String(name || "");
  for (let i = 0; i < s.length; i++) h = ((h * 31) + s.charCodeAt(i)) >>> 0;
  return PROJECT_BADGE_COLORS[h % PROJECT_BADGE_COLORS.length];
}


const PILOT_TAB_KEYS = ["PilotList", "PilotDetail", "PilotSettings > Textarea"].flatMap((context) => [
  { keystroke: "tab", action: "pilot_tab_next", context },
  { keystroke: "shift-tab", action: "pilot_tab_prev", context },
]);

// Scoped above GPUI's built-in Input keymap so Tab / Shift+Tab / Ctrl+E / Ctrl+S / Ctrl+P / Ctrl+U / Cmd+Shift+Backspace / Cmd+Enter / Esc work while focused.
const PILOT_SEARCH_KEYS = [
  { keystroke: "tab", action: "pilot_tab_next", context: "PilotSearch > Input" },
  { keystroke: "shift-tab", action: "pilot_tab_prev", context: "PilotSearch > Input" },
  { keystroke: "ctrl-e", action: "pilot_skill_edit", context: "PilotSearch > Input" },
  { keystroke: "ctrl-s", action: "pilot_sort_next", context: "PilotSearch > Input" },
  { keystroke: "ctrl-p", action: "pilot_session_preview", context: "PilotSearch > Input" },
  { keystroke: "ctrl-u", action: "pilot_toggle_user_only", context: "PilotSearch > Input" },
  { keystroke: "cmd-shift-backspace", action: "pilot_clear_filters", context: "PilotSearch > Input" },
  { keystroke: "cmd-enter", action: "pilot_resume_split", context: "PilotSearch > Input" },
  { keystroke: "shift-enter", action: "pilot_resume_split", context: "PilotSearch > Input" },
  { keystroke: "escape", action: "pilot_back", context: "PilotSearch > Input" },
  { keystroke: "tab", action: "pilot_tab_next", context: "PilotSearch" },
  { keystroke: "shift-tab", action: "pilot_tab_prev", context: "PilotSearch" },
  { keystroke: "ctrl-e", action: "pilot_skill_edit", context: "PilotSearch" },
  { keystroke: "ctrl-s", action: "pilot_sort_next", context: "PilotSearch" },
  { keystroke: "ctrl-p", action: "pilot_session_preview", context: "PilotSearch" },
  { keystroke: "ctrl-u", action: "pilot_toggle_user_only", context: "PilotSearch" },
  { keystroke: "cmd-shift-backspace", action: "pilot_clear_filters", context: "PilotSearch" },
  { keystroke: "cmd-enter", action: "pilot_resume_split", context: "PilotSearch" },
  { keystroke: "shift-enter", action: "pilot_resume_split", context: "PilotSearch" },
  { keystroke: "escape", action: "pilot_back", context: "PilotSearch" },
  { keystroke: "escape", action: "pilot_back", context: "PilotDetail" },
];

// The agent picker's own context: every key here has one action, so none falls through to the Input's binding for it
// (Cmd+Enter would submit the input, Ctrl+K would delete to the end of the line).
const PILOT_AGENT_KEYS = [
  ["escape", "pilot_back"],
  ["cmd-enter", "pilot_agent_send"],
  ["shift-enter", "pilot_agent_insert"],
  ["ctrl-n", "pilot_agent_next"],
  ["ctrl-j", "pilot_agent_next"],
  ["ctrl-p", "pilot_agent_prev"],
  ["ctrl-k", "pilot_agent_prev"],
  ["tab", "pilot_tab_next"],
  ["shift-tab", "pilot_tab_prev"],
].flatMap(([keystroke, action]) => ["PilotAgents > Input", "PilotAgents"].map((context) => ({ keystroke, action, context })));

// Settings dialogs with a focused Input or Textarea. Enter reaches the Input as `submit` and stays a newline in the
// Textarea, where Cmd+Enter saves.
const PILOT_SETTINGS_INPUT_KEYS = [
  ["escape", "pilot_back"],
  ["tab", "pilot_tab_next"],
  ["shift-tab", "pilot_tab_prev"],
  ["ctrl-j", "pilot_settings_next"],
  ["ctrl-k", "pilot_settings_prev"],
  ["cmd-enter", "pilot_settings_confirm"],
].flatMap(([keystroke, action]) => ["PilotSettings > Input", "PilotSettings"].map((context) => ({ keystroke, action, context })));

const HARNESS_ICONS = {
  agy: { icon: "icons/antigravity.svg", tint: false },
  claude: { icon: "icons/claude.svg", tint: false },
  codex: { icon: "icons/codex.svg", tint: false },
  pi: { icon: "icons/pi.svg", tint: true },
  cursor: { icon: "icons/cursor.svg", tint: true },
  opencode: { icon: "icons/opencode.svg", tint: true },
  shell: { icon: "icons/shell.svg", tint: true },
};

function renderHarnessMark(program, agentId, size, color) {
  const spec = program?.icon ? program : (HARNESS_ICONS[agentId] ?? HARNESS_ICONS.shell);
  if (spec.icon) {
    return spec.tint
      ? svg(spec.icon).size(size).flex_none().text_color(color)
      : image(spec.icon).w(size).h(size).flex_none();
  }
  return svg(`${MOD}/icons/terminal.svg`).size(size).flex_none().text_color(color);
}

const monoFont = () => settings()?.font_family ?? "JetBrains Mono";
const mono = (el) => el.font_family(monoFont());

function alpha(color, share) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(color ?? "");
  if (!m) return color;
  const hex = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1];
  const own = hex.length === 8 ? parseInt(hex.slice(6), 16) : 255;
  return `#${hex.slice(0, 6)}${Math.round((own * parseInt(share, 16)) / 255).toString(16).padStart(2, "0")}`;
}

function renderEdgeFade(bgColor, side) {
  // GPUI's `.bg()` accepts hex Color strings (not Background objects).
  // Use flex_1() stops inside a fixed w(28) box so fractional zoom never leaves a subpixel gap on the right edge.
  const stops = ["ff", "f4", "e4", "d0", "b8", "9e", "82", "66", "4c", "34", "20", "12", "08", "02"];
  const ordered = side === "left" ? stops : [...stops].reverse();
  return h_flex()
    .id(`cat-fade-${side}`)
    .absolute()
    .top(2)
    .bottom(2)
    .w(28)
    .when(side === "left", (el) => el.left(0))
    .when(side === "right", (el) => el.right(0))
    .children(
      ordered.map((share) => div().flex_1().h_full().bg(alpha(bgColor, share))),
    );
}

const keycap = (t, label, active = false) =>
  div()
    .min_w(20)
    .h(20)
    .px(5)
    .flex()
    .flex_none()
    .items_center()
    .justify_center()
    .rounded(4)
    .bg(active ? alpha(t.accent, "26") : alpha(t.foreground, "12"))
    .text_size(11)
    .font_semibold()
    .text_color(active ? t.accent : alpha(t.foreground, "c8"))
    .child(label);

// Handle a press of any button on `el` and keep it from the handlers further out.
const onAnyPress = (el, handler = () => {}) =>
  ["left", "right", "middle"].reduce((acc, button) => acc.on_mouse_down(button, (_e, cx) => {
    handler();
    cx.stop_propagation();
  }), el);

function shortCategory(label) {
  const map = {
    "Writing & voice": "Writing",
    "Planning & architecture": "Planning",
    "Development": "Dev",
    "Review & verification": "Review",
    "Visual & media": "Media",
    "Browser & automation": "Browser",
    "Agents & workspace": "Agents",
  };
  return map[label] ?? label;
}

function skillCache() {
  return (globalThis.__pilotSkillCache ??= new Map());
}

function skillUsageCache() {
  return (globalThis.__pilotSkillUsageCache ??= new Map());
}

const MODEL_CACHE_TTL_MS = 20_000;

function modelCache() {
  return (globalThis.__pilotModelCache ??= new Map());
}

function sessionCache() {
  return (globalThis.__pilotSessionCache ??= new Map());
}

export default class Pilot extends View {
  init(_props, cx) {
    this.menuFocus = cx.focus_handle();
    this.detailFocus = cx.focus_handle();
    this.detailScroll = ScrollHandle.new();
    this.mode = "menu"; // "menu" | "picker" | "skill-detail" | "sessions" | "handoff" | "models" | "agents"
    this.modelRoster = null;
    this.modelLoading = false;
    this.modelError = null;
    this.modelIndex = 0;
    this.modelThinking = {}; // index -> level picked in this overlay
    this.groupStack = []; // [{ key, label }]
    this.menuIndex = 0;
    this.query = "";
    this.categoryId = "all";
    this.catWidths = {};
    this.catViewportW = 640;
    this.catManualLeft = null;
    this.skillIndex = 0;
    this.skillScrollTop = 0;
    this.detailSkill = null;
    this.detailBody = "";
    this.detailBlocks = [];
    this.detailLoading = false;
    this.detailCursor = 0;
    this.detailRev = 0;
    this.skillBodyCache = new Map();
    this.skillSort = "uses";
    this.skillUserOnly = false;
    this.showSkillInfo = false;
    this.sessions = [];
    this.loadingSessions = false;
    this.searchingSessions = false;
    this.indexingSessions = false;
    this.sessionError = null;
    this.sessionQuery = "";
    this.sessionViewMode = "results"; // "results" | "filters" | "preview"
    this.sessionSort = "best"; // "best" | "newest"
    this.sessionFilters = { ...EMPTY_SESSION_FILTERS };
    this.recentSearches = [];
    this.recentSearchesLoaded = false;
    this.sessionFacets = null;
    this.filterCol = 0; // 0 = Updated + Agent, 1 = Project
    this.filterIdx = 1;
    this.sessionSearchResults = null; // null when empty query; { sessions, messages } when active
    this.sessionSearchMeta = null;
    this.sessionSearchSeq = 0;
    this.sessionSearchTimer = null;
    this.sessionIndex = 0;
    this.sessionScrollTop = 0;
    this.sessionPreview = null;
    this.sessionPreviewLoading = false;
    this.sessionPreviewScroll = ScrollHandle.new();
    this.sessionPreviewCursor = 0;
    this.sessionPreviewTarget = null;
    this.closed = false;
    this.daemonSock = null;
    this.daemonToken = "";
    this.daemonConnecting = null;
    this.daemonPending = new Map();
    this.daemonReqId = 0;
    this.daemonFailures = 0;
    this.handoffPlacement = "split"; // "split" | "tab"
    this.handoffTarget = "pi";
    this.handoffBusy = false;
    this.handoffError = null;
    this.acting = false;
    this.lastBackAt = 0;
    this.lastTabAt = 0;
    this.lastTabDelta = 0;
    this.lastEditAt = 0;
    this.lastSortAt = 0;
    this.lastPreviewAt = 0;
    this.lastClearAt = 0;
    this.lastSplitAt = 0;
    this.lastUserFilterAt = 0;

    // Capture the focused terminal target once when the popup opens.
    const f = focused();
    const allAgents = agents();
    const allPanes = panes();
    const allTerminals = terminals();
    const allSpaces = spaces();
    const targetTerminal = f?.shown || f?.terminal || null;
    const spaceEntry = allSpaces.find((s) => s.id === f?.space);
    const parsedTerm = parseTerminalAddress(targetTerminal);
    const paneEntry = allPanes.find((p) => p.pane === f?.pane) || allPanes.find((p) => p.terminal === targetTerminal);
    const agentEntry = allAgents.find((a) => a.address === targetTerminal) || allAgents.find((a) => a.pane === f?.pane);
    const termEntry = allTerminals.find((t) => t.address === targetTerminal);

    this.target = {
      terminal: targetTerminal,
      machine: spaceEntry?.machine ?? parsedTerm.machine ?? null,
      pane: f?.pane ?? paneEntry?.pane ?? null,
      cwd: f?.cwd ?? paneEntry?.cwd ?? termEntry?.cwd ?? "",
      agent: detectAgent(termEntry ?? null, agentEntry ?? paneEntry ?? null),
      program: agentEntry?.program ?? paneEntry?.program ?? termEntry?.program ?? null,
    };

    // Taken again on entering the picker; here it feeds the home row's count.
    this.agentEntries = this.snapshotAgents();
    this.agentQuery = "";
    this.agentIndex = 0;
    this.agentScrollTop = 0;

    const cached = skillCache().get(`${this.target.agent}:${this.target.cwd}`);
    this.skills = cached ? cached.skills : [];
    this.loadingSkills = !cached;
    this.skillError = null;
    const cachedUsage = skillUsageCache().get("all");
    this.skillUsage = cachedUsage ? cachedUsage.counts : {};
    this.indexingSkillUsage = false;

    this.input = InputState.new({ placeholder: "Search skills…" });
    this.input.on("change", (_e, cx) => {
      this.query = this.input.value();
      this.skillIndex = 0;
      this.skillScrollTop = 0;
      cx.notify();
    });
    this.input.on("submit", (_e, cx) => {
      this.pickCurrentSkill("detail", cx);
    });

    this.sessionInput = InputState.new({ placeholder: "Search chats, messages, or agent:pi days:7…" });
    this.sessionInput.on("change", (_e, cx) => {
      this.sessionQuery = this.sessionInput.value();
      if (this.sessionViewMode === "preview") this.sessionViewMode = "results";
      this.sessionIndex = 0;
      this.sessionScrollTop = 0;
      this.scheduleSessionSearch(cx);
      cx.notify();
    });
    this.sessionInput.on("submit", (_e, cx) => {
      this.activateCurrentSessionRow("tab", cx);
    });

    this.agentInput = InputState.new({ placeholder: "Search agents by name, ID, project, branch or parent…" });
    this.agentInput.on("change", (_e, cx) => {
      this.agentQuery = this.agentInput.value();
      this.agentIndex = 0;
      this.agentScrollTop = 0;
      cx.notify();
    });
    this.agentInput.on("submit", (_e, cx) => {
      this.tagCurrentAgent(cx);
    });

    this.handoffInput = InputState.new({ placeholder: "Goal for the next session (optional)…" });
    this.handoffInput.on("submit", (_e, cx) => {
      this.launchHandoff(this.handoffPlacement, cx);
    });

    this.settingsTab = "compaction";
    this.settingsData = null; // payload of compaction-settings.mjs
    this.settingsIndex = { compaction: 0, handoff: 0 };
    this.settingsDialogs = []; // open pickers and inputs, innermost last
    this.settingsNotice = "";
    this.settingsBusy = false;
    this.settingsScroll = ScrollHandle.new();
    this.settingsInput = InputState.new({ placeholder: "" });
    this.settingsInput.on("change", (_e, cx) => {
      const dialog = this.settingsDialogs.at(-1);
      const query = this.settingsInput.value();
      if (!dialog || dialog.query === query) return;
      dialog.query = query;
      dialog.index = 0;
      this.settingsNotice = "";
      cx.notify();
    });
    this.settingsInput.on("submit", (_e, cx) => this.confirmSettings(cx));
    this.settingsTextarea = TextareaState.new({ placeholder: "Instructions for the summary…", rows: 14 });
    this.defaultPlacement = "split";

    cx.bind_keys([...PILOT_TAB_KEYS, ...PILOT_SEARCH_KEYS, ...PILOT_AGENT_KEYS, ...PILOT_SETTINGS_INPUT_KEYS]);
    this.menuFocus.focus();

    if (!checking()) {
      this.hydrateTargetAndSkills(cx);
      this.hydrateSkillUsage(cx);
      cx.spawn(async (cx) => {
        this.defaultPlacement = handoffPlacementFrom(await readTextFile(`${home()}/.pi/agent/pi-handoff.json`).catch(() => ""));
        cx.notify();
      });
      if (!globalThis.__pilotFastSendWarmed) {
        globalThis.__pilotFastSendWarmed = true;
        const warm = buildFastSendWarmupExec(`${this.scriptsDir()}/terminal-send.c`);
        exec(warm.command, warm.args, { timeout: 10000 }).catch(() => {});
      }
      cx.spawn(async (cx) => {
        for (;;) {
          const cmd = await nextCommand();
          if (cmd === "back") this.goBack(cx);
          else if (cmd === "tab-next") this.stepTab(1, cx);
          else if (cmd === "tab-prev") this.stepTab(-1, cx);
          else if (cmd === "agents" || cmd === "tag-agent") this.enterAgents(cx);
        }
      });
    }
  }

  scriptsDir() {
    return `${appHome()}/mods/pilot`;
  }

  // Prefer the native Go pilot-sessions binary; fall back to the Node indexer.
  // Resolved once per process: [cmd, leadingArgs].
  sessionsCommand() {
    const script = `${this.scriptsDir()}/session-index.mjs`;
    sessionsCmdCache ??= (async () => {
      const cands = [`${home()}/.local/bin/pilot-sessions-native`, `${home()}/.cache/pilot/pilot-sessions`, `${this.scriptsDir()}/../../bin/pilot-sessions-native`];
      for (const bin of cands) {
        const r = await exec("/bin/test", ["-x", bin], { timeout: 1000 }).catch(() => null);
        if (r?.code === 0) return [bin, []];
      }
      return ["node", [script]];
    })();
    return sessionsCmdCache;
  }

  hydrateTargetAndSkills(cx) {
    cx.spawn(async (cx) => {
      // Refine harness detection via `hc get` in case the terminal's foreground argv is richer than `terminals()`.
      if (this.target.terminal) {
        try {
          const r = await hc(["get", this.target.terminal, "--json"]);
          if (r.code === 0 && r.stdout.trim()) {
            const info = JSON.parse(r.stdout);
            const detected = detectAgent(info);
            const cwd = info.foreground?.cwd || info.cwd || this.target.cwd;
            if (detected !== this.target.agent || cwd !== this.target.cwd) {
              this.target = { ...this.target, agent: detected, cwd };
              cx.notify();
            }
          }
        } catch { /* keep initial detection */ }
      }

      const key = `${this.target.agent}:${this.target.cwd}`;
      const hit = skillCache().get(key);
      if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
        this.skills = hit.skills;
        this.loadingSkills = false;
        cx.notify();
        return;
      }

      try {
        const script = `${this.scriptsDir()}/session-extract.mjs`;
        const args = [script, "skills", "--agent", this.target.agent];
        if (this.target.cwd) args.push("--cwd", this.target.cwd);
        const r = await exec("node", args, { timeout: 8000 });
        if (r.code === 0 && r.stdout.trim()) {
          const data = JSON.parse(r.stdout);
          if (data.ok && Array.isArray(data.skills)) {
            this.skills = data.skills;
            this.skillError = null;
            skillCache().set(key, { at: Date.now(), skills: data.skills });
          } else {
            this.skillError = data.error || "Could not load skills";
          }
        } else {
          this.skillError = (r.stderr || "Skill scan failed").trim();
        }
      } catch (err) {
        this.skillError = String(err);
      } finally {
        this.loadingSkills = false;
        cx.notify();
      }
    });
  }

  hydrateSkillUsage(cx) {
    const hit = skillUsageCache().get("all");
    if (hit && Date.now() - hit.at < CACHE_TTL_MS && !hit.indexing) {
      this.skillUsage = hit.counts;
      this.indexingSkillUsage = false;
      return;
    }
    cx.spawn(async (cx) => {
      try {
        const [cmd, lead] = await this.sessionsCommand();
        const r = await exec(cmd, [...lead, "skill-counts", "--agent", this.target.agent || "all"], { timeout: 6000 });
        if (r.code === 0 && r.stdout.trim()) {
          const data = JSON.parse(r.stdout);
          if (data.ok && data.counts && typeof data.counts === "object") {
            this.skillUsage = data.counts;
            this.indexingSkillUsage = Boolean(data.indexing);
            skillUsageCache().set("all", { at: Date.now(), counts: data.counts, indexing: this.indexingSkillUsage });
            cx.notify();
          }
        }
      } catch { /* non-fatal */ }
    });
  }

  skillUsageFor(skillName) {
    const entry = this.skillUsage?.[String(skillName || "").toLowerCase()] ?? null;
    const total = Number(entry?.total) || 0;
    const userTotal = Number(entry?.userTotal) || 0;
    const agentTotal = Number(entry?.agentTotal) || 0;
    const lastUsedAt = Number(entry?.lastUsedAt) || 0;
    const byAgent = entry?.byAgent && typeof entry.byAgent === "object" ? entry.byAgent : {};
    const byAgentDetail = entry?.byAgentDetail && typeof entry.byAgentDetail === "object" ? entry.byAgentDetail : {};
    const agent = this.target.agent;
    const isRealHarness = Boolean(agent && agent !== "shell");
    const harnessDetail = isRealHarness ? (byAgentDetail[agent] ?? null) : null;
    const harnessCount = isRealHarness ? (Number(byAgent[agent]) || 0) : total;
    const harnessUser = isRealHarness ? (Number(harnessDetail?.user) || 0) : userTotal;
    const harnessAgent = isRealHarness ? (Number(harnessDetail?.agent) || 0) : agentTotal;
    const harnessLastUsedAt = isRealHarness ? (Number(harnessDetail?.lastUsedAt) || 0) : lastUsedAt;
    const breakdown = Object.entries(byAgent)
      .filter(([, n]) => Number(n) > 0)
      .map(([id, n]) => ({
        id,
        label: AGENTS[id]?.label ?? id,
        count: Number(n),
        user: Number(byAgentDetail[id]?.user) || 0,
        agent: Number(byAgentDetail[id]?.agent) || 0,
        lastUsedAt: Number(byAgentDetail[id]?.lastUsedAt) || 0,
      }))
      .sort((a, b) => (a.id === agent ? -1 : b.id === agent ? 1 : b.count - a.count || a.label.localeCompare(b.label)));
    return {
      harnessCount,
      harnessUser,
      harnessAgent,
      harnessLastUsedAt,
      total,
      userTotal,
      agentTotal,
      lastUsedAt,
      byAgent,
      breakdown,
    };
  }

  cycleSkillSort(cx) {
    const now = Date.now();
    if (now - this.lastSortAt < 50) return;
    this.lastSortAt = now;
    const idx = Math.max(0, SKILL_SORTS.findIndex((s) => s.id === this.skillSort));
    this.skillSort = SKILL_SORTS[(idx + 1) % SKILL_SORTS.length].id;
    this.skillIndex = 0;
    this.skillScrollTop = 0;
    cx.notify();
  }

  toggleSkillUserOnly(cx) {
    const now = Date.now();
    if (now - this.lastUserFilterAt < 50) return;
    this.lastUserFilterAt = now;
    this.skillUserOnly = !this.skillUserOnly;
    if (this.categoryId !== "all") {
      const cats = categoriesForSkills(this.activeSkillPool());
      if (!cats.some((c) => c.id === this.categoryId)) {
        this.categoryId = "all";
        this.catManualLeft = null;
      }
    }
    this.skillIndex = 0;
    this.skillScrollTop = 0;
    cx.notify();
  }

  activeSkillPool() {
    return this.skillUserOnly ? this.skills.filter((s) => Boolean(s.userOnly)) : this.skills;
  }

  close() {
    this.closed = true;
    this.closeDaemonSocket();
    closeOverlay(props().overlay);
  }

  closeDaemonSocket() {
    const sock = this.daemonSock;
    this.daemonSock = null;
    this.daemonToken = "";
    if (sock) {
      try { sock.close(); } catch { /* ignore */ }
    }
    for (const [, p] of this.daemonPending) {
      p.timer?.cancel?.();
      p.reject(new Error("Daemon socket closed"));
    }
    this.daemonPending.clear();
  }

  async ensureSessionDaemon(cx) {
    if (this.daemonSock) return true;
    if (this.daemonConnecting) return this.daemonConnecting;
    this.daemonConnecting = (async () => {
      const connectWith = async (port, token) => {
        const sock = await net.connect("127.0.0.1", port);
        if (this.closed) {
          try { sock.close(); } catch { /* ignore */ }
          return false;
        }
        this.daemonSock = sock;
        this.daemonToken = token;
        cx.spawn(async () => this.daemonReadLoop(sock));
        return true;
      };
      try {
        // Fast path (~2 ms): read daemon.json + daemon.token and connect directly.
        try {
          const cacheDir = `${home()}/.cache/pilot`;
          const [rawSt, rawTok] = await Promise.all([
            readTextFile(`${cacheDir}/daemon.json`).catch(() => null),
            readTextFile(`${cacheDir}/daemon.token`).catch(() => null),
          ]);
          const st = rawSt ? JSON.parse(rawSt) : null;
          const tok = (rawTok || "").trim();
          if (st?.port && st?.version === SESSION_DAEMON_VERSION && tok && await connectWith(st.port, tok)) {
            return true;
          }
        } catch { /* fall through to cold start */ }

        // Cold path: start detached warm daemon once.
        const [cmd, lead] = await this.sessionsCommand();
        const r = await exec(cmd, [...lead, "serve", "--detach"], { timeout: 6000 });
        if (this.closed || r.code !== 0 || !r.stdout.trim()) return false;
        const info = JSON.parse(r.stdout.trim());
        if (!info?.ok || !info.port) return false;
        const tok = info.token || (await readTextFile(`${home()}/.cache/pilot/daemon.token`).catch(() => ""))?.trim();
        if (!tok) return false;
        return await connectWith(info.port, tok);
      } catch {
        return false;
      } finally {
        this.daemonConnecting = null;
      }
    })();
    return this.daemonConnecting;
  }

  async daemonReadLoop(sock) {
    let buf = "";
    const decoder = createUtf8StreamDecoder();
    try {
      for (;;) {
        const chunk = await sock.read(1 << 18).catch(() => null);
        if (!chunk || this.closed || this.daemonSock !== sock) return;
        buf += decoder.push(chunk);
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          const entry = this.daemonPending.get(msg.id);
          if (entry) {
            this.daemonPending.delete(msg.id);
            entry.timer?.cancel?.();
            entry.resolve(msg);
          }
        }
      }
    } finally {
      if (this.daemonSock === sock) {
        this.closeDaemonSocket();
      }
    }
  }

  async cliFallbackRequest(op, params) {
    const [cmd, lead] = await this.sessionsCommand();
    const argv = [...lead, op, ...paramsToCliArgs(params), "--direct", "--no-daemon"];
    const r = await exec(cmd, argv, { timeout: 8000 });
    if (r.code !== 0 || !r.stdout.trim()) {
      throw new Error((r.stderr || r.stdout || `session-index ${op} failed`).trim());
    }
    return JSON.parse(r.stdout);
  }

  async daemonRequest(op, params, cx, timeoutMs = 4000) {
    if (this.daemonFailures < 2) {
      try {
        const connected = await this.ensureSessionDaemon(cx);
        if (connected && this.daemonSock) {
          const id = ++this.daemonReqId;
          const sock = this.daemonSock;
          const token = this.daemonToken;
          const res = await new Promise((resolve, reject) => {
            const timer = cx.timer.after(timeoutMs, () => {
              this.daemonPending.delete(id);
              reject(new Error("Daemon request timed out"));
            });
            this.daemonPending.set(id, { resolve, reject, timer });
            sock.write(JSON.stringify({ id, token, op, params }) + "\n").catch((err) => {
              this.daemonPending.delete(id);
              timer?.cancel?.();
              reject(err);
            });
          });
          this.daemonFailures = 0;
          return res;
        }
      } catch {
        this.daemonFailures++;
        this.closeDaemonSocket();
      }
    }
    return this.cliFallbackRequest(op, params);
  }

  recentSearchesPath() {
    return `${appHome()}/data/pilot/recent-searches.json`;
  }

  loadRecentSearches(cx) {
    if (this.recentSearchesLoaded || checking()) return;
    this.recentSearchesLoaded = true;
    cx.spawn(async (cx) => {
      try {
        const raw = await readTextFile(this.recentSearchesPath());
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) {
            this.recentSearches = parsed.filter((x) => typeof x === "string" && x.trim()).slice(0, 8);
            cx.notify();
          }
        }
      } catch { /* ignore */ }
    });
  }

  persistRecentSearches(nextList, cx) {
    this.recentSearches = nextList;
    if (checking()) return;
    const p = this.recentSearchesPath();
    const body = JSON.stringify(nextList, null, 2) + "\n";
    cx.spawn(async () => {
      try {
        const prev = await readTextFile(p).catch(() => null);
        await writeTextFile(p, body, prev);
      } catch { /* best effort */ }
    });
  }

  currentMenuRows() {
    const sections = buildHomeSections(this.target.agent, {
      skillCount: this.skills.length,
      agentCount: this.agentEntries.length,
      machine: this.target.machine,
      defaultPlacement: this.defaultPlacement,
    });
    if (!this.groupStack.length) return flattenSections(sections);
    return groupItems(sections, this.groupStack.map((g) => g.key)).map((item) => ({ isSection: false, ...item }));
  }

  selectableMenuIndices(rows) {
    const out = [];
    for (let i = 0; i < rows.length; i++) {
      if (!rows[i].isSection && !rows[i].disabled) out.push(i);
    }
    return out;
  }

  clampMenuIndex(rows) {
    const valid = this.selectableMenuIndices(rows);
    if (!valid.length) return -1;
    if (valid.includes(this.menuIndex)) return this.menuIndex;
    return valid[0];
  }

  moveMenu(delta, cx) {
    const rows = this.currentMenuRows();
    const valid = this.selectableMenuIndices(rows);
    if (!valid.length) return;
    const pos = valid.indexOf(this.menuIndex);
    const nextPos = pos < 0 ? 0 : (pos + delta + valid.length) % valid.length;
    this.menuIndex = valid[nextPos];
    cx.notify();
  }

  enterPicker(cx) {
    this.mode = "picker";
    this.categoryId = "all";
    this.catManualLeft = null;
    this.query = "";
    this.showSkillInfo = false;
    this.skillIndex = 0;
    this.skillScrollTop = 0;
    this.input.set_value("");
    this.input.focus();
    cx.notify();
  }

  sessionScopes() {
    const scopes = [];
    if (this.target.cwd) {
      scopes.push({ id: "folder", label: baseName(this.target.cwd) || "This folder" });
    }
    if (this.target.agent !== "shell") {
      scopes.push({ id: "harness", label: AGENTS[this.target.agent]?.label ?? this.target.agent });
    }
    scopes.push({ id: "all", label: "All chats" });
    return scopes;
  }

  enterSessions(cx, initialScope = "folder") {
    this.mode = "sessions";
    this.sessionViewMode = "results";
    this.sessionSort = "best";
    this.sessionQuery = "";
    this.sessionSearchResults = null;
    this.sessionSearchMeta = null;
    this.sessionPreview = null;
    this.sessionPreviewTarget = null;
    this.searchingSessions = false;
    this.sessionScrollTop = 0;
    this.filterCol = 0;
    this.filterIdx = 1;

    if (initialScope === "folder" && this.target.cwd) {
      this.sessionFilters = { ...EMPTY_SESSION_FILTERS, cwd: this.target.cwd };
    } else if (initialScope === "harness" && this.target.agent !== "shell") {
      this.sessionFilters = { ...EMPTY_SESSION_FILTERS, agent: this.target.agent };
    } else {
      this.sessionFilters = { ...EMPTY_SESSION_FILTERS };
    }

    this.sessionInput.set_value("");
    this.sessionInput.focus();
    this.loadRecentSearches(cx);
    this.fetchRecentSessions(cx, initialScope === "folder" && Boolean(this.target.cwd));
    this.fetchSessionFacets(cx);
  }

  sessionListParams() {
    const f = this.sessionFilters;
    return {
      agent: f.agent || "all",
      ...(f.project ? { project: f.project } : {}),
      ...(f.cwd ? { cwd: f.cwd } : {}),
      ...(f.days ? { days: f.days } : {}),
      ...(f.branch ? { branch: f.branch } : {}),
      limit: 50,
      subagents: "exclude",
    };
  }

  fetchRecentSessions(cx, allowAutoFallback = false) {
    const params = this.sessionListParams();
    const key = JSON.stringify(params);
    const hit = sessionCache().get(key);
    if (hit && Date.now() - hit.at < SESSION_CACHE_TTL_MS) {
      this.sessions = hit.sessions;
      this.loadingSessions = false;
      this.sessionError = null;
      if (allowAutoFallback && this.sessionFilters.cwd && this.sessions.length === 0) {
        this.sessionFilters = { ...EMPTY_SESSION_FILTERS };
        this.fetchRecentSessions(cx, false);
        return;
      }
      this.sessionIndex = firstSelectable(this.currentSessionRows());
      cx.notify();
      return;
    }

    this.loadingSessions = true;
    this.sessionError = null;
    const seq = ++this.sessionSearchSeq;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const data = await this.daemonRequest("list", params, cx, 6000);
        if (seq !== this.sessionSearchSeq) return;
        if (data?.ok && Array.isArray(data.sessions)) {
          this.sessions = data.sessions;
          this.indexingSessions = Boolean(data.indexing);
          this.sessionError = null;
          sessionCache().set(key, { at: Date.now(), sessions: data.sessions });
          if (allowAutoFallback && this.sessionFilters.cwd && data.sessions.length === 0) {
            this.sessionFilters = { ...EMPTY_SESSION_FILTERS };
            this.loadingSessions = false;
            this.fetchRecentSessions(cx, false);
            return;
          }
          this.sessionIndex = firstSelectable(this.currentSessionRows());
        } else {
          this.sessionError = data?.error || "Could not load sessions";
        }
      } catch (err) {
        if (seq === this.sessionSearchSeq) this.sessionError = String(err);
      } finally {
        if (seq === this.sessionSearchSeq) {
          this.loadingSessions = false;
          cx.notify();
        }
      }
    });
  }

  fetchSessionFacets(cx) {
    if (checking()) return;
    const f = this.sessionFilters;
    const params = {
      ...(this.sessionQuery.trim().length >= 2 ? { query: this.sessionQuery.trim() } : {}),
      agent: f.agent || "all",
      ...(f.project ? { project: f.project } : {}),
      ...(f.cwd ? { cwd: f.cwd } : {}),
      ...(f.days ? { days: f.days } : {}),
      ...(f.branch ? { branch: f.branch } : {}),
    };
    cx.spawn(async (cx) => {
      try {
        const data = await this.daemonRequest("facets", params, cx, 4000);
        if (data?.ok) {
          this.sessionFacets = data;
          this.indexingSessions = Boolean(data.indexing);
          cx.notify();
        }
      } catch { /* non-fatal */ }
    });
  }

  scheduleSessionSearch(cx) {
    this.sessionSearchTimer?.cancel?.();
    this.sessionSearchTimer = null;
    const q = this.sessionQuery.trim();
    if (q.length < 2) {
      this.sessionSearchSeq++;
      this.sessionSearchResults = null;
      this.sessionSearchMeta = null;
      this.searchingSessions = false;
      this.sessionIndex = firstSelectable(this.currentSessionRows());
      return;
    }
    this.searchingSessions = true;
    const seq = ++this.sessionSearchSeq;
    const params = searchParamsFromUi({
      query: q,
      sort: this.sessionSort,
      filters: this.sessionFilters,
      limit: 12,
      messageLimit: 20,
    });

    this.sessionSearchTimer = cx.timer.after(35, async (cx) => {
      try {
        const data = await this.daemonRequest("search", params, cx, 6000);
        if (seq !== this.sessionSearchSeq) return;
        if (data?.ok && Array.isArray(data.sessions)) {
          this.sessionSearchResults = {
            sessions: data.sessions,
            messages: Array.isArray(data.messages) ? data.messages : [],
          };
          this.sessionSearchMeta = data;
          this.indexingSessions = Boolean(data.indexing);
          this.sessionError = null;
          this.sessionIndex = firstSelectable(this.currentSessionRows());
          this.sessionScrollTop = 0;
        } else {
          this.sessionError = data?.error || "Search failed";
        }
      } catch (err) {
        if (seq === this.sessionSearchSeq) this.sessionError = String(err);
      } finally {
        if (seq === this.sessionSearchSeq) {
          this.searchingSessions = false;
          cx.notify();
        }
      }
    });
  }

  refreshSessionsAfterFilterChange(cx) {
    this.sessionScrollTop = 0;
    this.sessionSearchResults = null;
    if (this.sessionQuery.trim().length >= 2) {
      this.scheduleSessionSearch(cx);
    } else {
      this.fetchRecentSessions(cx, false);
    }
    this.fetchSessionFacets(cx);
    cx.notify();
  }

  openSessionPreview(cx, explicitSession = null) {
    const now = Date.now();
    if (!explicitSession && now - this.lastPreviewAt < 50) return;
    this.lastPreviewAt = now;
    if (this.sessionViewMode === "preview" && !explicitSession) {
      this.sessionViewMode = "results";
      this.sessionInput.focus();
      cx.notify();
      return;
    }
    const target = explicitSession || this.selectedSession();
    if (!target) return;
    const ref = target.key || target.file || target.id;
    if (!ref) return;
    this.sessionViewMode = "preview";
    this.sessionPreviewTarget = target;
    this.sessionPreview = null;
    this.sessionPreviewLoading = true;
    this.sessionPreviewCursor = 0;
    cx.notify();

    const params = target.matchedMsgIdx != null
      ? { session: ref, around: target.matchedMsgIdx, window: 3, maxTurnChars: 2000, maxChars: 12000 }
      : { session: ref, tail: 8, maxTurnChars: 2000, maxChars: 12000 };

    cx.spawn(async (cx) => {
      try {
        const data = await this.daemonRequest("read", params, cx, 5000);
        if (this.sessionViewMode !== "preview") return;
        if (data?.ok) {
          this.sessionPreview = data;
          const anchorPos = (data.messages || []).findIndex((m) => m.isAnchor);
          this.sessionPreviewCursor = anchorPos >= 0 ? anchorPos : Math.max(0, (data.messages || []).length - 1);
          this.sessionPreviewScroll.scroll_to_item(this.sessionPreviewCursor);
        } else {
          this.sessionPreview = { ok: false, error: data?.error || "Preview unavailable", session: target, messages: [] };
        }
      } catch (err) {
        if (this.sessionViewMode === "preview") {
          this.sessionPreview = { ok: false, error: String(err), session: target, messages: [] };
        }
      } finally {
        this.sessionPreviewLoading = false;
        cx.notify();
      }
    });
  }

  enterSkillDetail(skill, cx) {
    if (!skill) return;
    this.mode = "skill-detail";
    this.detailSkill = skill;
    this.detailCursor = 0;
    this.detailRev++;
    const cached = this.skillBodyCache.get(skill.path);
    if (cached) {
      this.detailBody = cached.body;
      this.detailBlocks = cached.blocks;
      this.detailLoading = false;
      this.detailScroll.scroll_to_item(0);
      this.detailFocus.focus();
      cx.notify();
      return;
    }
    this.detailBody = "";
    this.detailBlocks = [];
    this.detailLoading = true;
    this.detailFocus.focus();
    cx.notify();

    const targetPath = skill.path;
    const rev = this.detailRev;
    cx.spawn(async (cx) => {
      let raw = null;
      try {
        const res = await readTextFile(targetPath);
        if (typeof res === "string") raw = res;
      } catch { /* fall through to cat */ }
      if (raw === null) {
        try {
          const r = await exec("cat", [targetPath], { timeout: 3000 });
          if (r.code === 0 && typeof r.stdout === "string") raw = r.stdout;
        } catch { /* fall back to preview */ }
      }
      const body = typeof raw === "string"
        ? parseSkillFrontmatter(raw).body.trim()
        : (skill.preview || "");
      const blocks = splitMarkdownBlocks(body);
      if (typeof raw === "string") {
        this.skillBodyCache.set(targetPath, { body, blocks });
      }
      if (this.mode === "skill-detail" && this.detailSkill?.path === targetPath && this.detailRev === rev) {
        this.detailBody = body;
        this.detailBlocks = blocks;
        this.detailLoading = false;
        this.detailRev++;
        this.detailScroll.scroll_to_item(0);
        cx.notify();
      }
    });
  }

  leaveSkillDetail(cx) {
    this.mode = "picker";
    this.detailSkill = null;
    this.detailCursor = 0;
    this.input.focus();
    cx.notify();
  }

  detailScrollCount() {
    return this.detailBlocks.length + (this.detailSkill?.description ? 1 : 0);
  }

  scrollDetail(delta, cx) {
    const count = this.detailScrollCount();
    if (count <= 0) return;
    const next = Math.max(0, Math.min(count - 1, this.detailCursor + delta));
    this.detailCursor = next;
    this.detailScroll.scroll_to_item(next);
    cx.notify();
  }

  leavePicker(cx) {
    this.mode = "menu";
    this.menuFocus.focus();
    cx.notify();
  }

  goBack(cx) {
    const now = Date.now();
    if (now - this.lastBackAt < 50) return;
    this.lastBackAt = now;
    if (this.mode === "skill-detail") {
      this.leaveSkillDetail(cx);
      return;
    }
    if (this.mode === "picker" && this.showSkillInfo) {
      this.showSkillInfo = false;
      this.input.focus();
      cx.notify();
      return;
    }
    if (this.mode === "sessions") {
      const act = sessionBackAction({ viewMode: this.sessionViewMode, query: this.sessionQuery });
      if (act === "results") {
        this.sessionViewMode = "results";
        this.sessionInput.focus();
        cx.notify();
        return;
      }
      if (act === "clear-query") {
        this.sessionQuery = "";
        this.sessionInput.set_value("");
        this.sessionSearchResults = null;
        this.sessionSearchMeta = null;
        this.searchingSessions = false;
        this.sessionIndex = firstSelectable(this.currentSessionRows());
        this.sessionScrollTop = 0;
        this.sessionInput.focus();
        cx.notify();
        return;
      }
      this.leavePicker(cx);
      return;
    }
    if (this.mode === "compaction-settings" && this.settingsDialogs.length) {
      this.settingsDialogs.pop();
      this.settingsNotice = "";
      this.focusSettings(cx);
      return;
    }
    if (this.mode === "picker" || this.mode === "handoff" || this.mode === "models" || this.mode === "agents" || this.mode === "compaction-settings") {
      this.leavePicker(cx);
      return;
    }
    if (this.groupStack.length > 0) {
      this.groupStack.pop();
      this.menuIndex = 0;
      this.menuFocus.focus();
      cx.notify();
      return;
    }
    this.close();
  }

  // Chrome and controls can take focus on press. Restore the mounted target
  // without resetting the dialog query or selecting its text again.
  activeFocus() {
    switch (this.mode) {
      case "picker": return this.input;
      case "sessions": return this.sessionInput;
      case "handoff": return this.handoffInput;
      case "agents": return this.agentInput;
      case "skill-detail": return this.detailFocus;
      case "compaction-settings":
        if (this.settingsTakesKeys()) return this.menuFocus;
        return this.settingsDialogs.at(-1).input?.multiline ? this.settingsTextarea : this.settingsInput;
      default: return this.menuFocus;
    }
  }

  consumeTab(e, cx) {
    if (e.key !== "tab" || e.modifiers.platform || e.modifiers.control || e.modifiers.alt) return false;
    cx.stop_propagation();
    this.stepTab(e.modifiers.shift ? -1 : 1, cx);
    return true;
  }

  stepTab(delta, cx) {
    const now = Date.now();
    if (delta === this.lastTabDelta && now - this.lastTabAt < 50) return;
    this.lastTabDelta = delta;
    this.lastTabAt = now;
    switch (this.mode) {
      case "menu": this.moveMenu(delta, cx); break;
      case "models": this.cycleModelThinking(delta, cx); break;
      case "agents": this.moveAgent(delta, cx); break;
      case "picker": this.cycleCategory(delta, cx); break;
      case "sessions":
        if (delta < 0) this.cycleSessionPreset(cx);
        else this.toggleSessionFiltersMode(cx);
        break;
      case "handoff": this.cycleHandoffTarget(delta, cx); break;
      case "compaction-settings":
        if (this.settingsDialogs.length) this.moveSettings(delta, cx);
        else this.showSettingsTab(this.settingsTab === "handoff" ? "compaction" : "handoff", cx);
        break;
    }
    this.activeFocus().focus();
  }

  // ---- Tag agent ----
  // A snapshot, not a live read: rows must not move under the cursor between looking and pressing Enter.
  snapshotAgents() {
    return collectAgentEntries(
      { agents: agents(), terminals: terminals(), panes: panes(), spaces: spaces() },
      {
        self: this.target.terminal,
        chiefAlias: shared("t3.settings")?.chiefAlias ?? "",
        sessionTitles: globalThis.t3SessionTitles?.byAddress ?? null,
      },
    );
  }

  enterAgents(cx) {
    this.mode = "agents";
    this.agentEntries = this.snapshotAgents();
    this.agentQuery = "";
    this.agentIndex = 0;
    this.agentScrollTop = 0;
    this.agentInput.set_value("");
    this.agentInput.focus();
    cx.notify();
  }

  moveAgent(delta, cx) {
    const count = filterAgentEntries(this.agentEntries, this.agentQuery).length;
    if (!count) return;
    this.agentIndex = (this.agentIndex + delta + count) % count;
    const rowTop = this.agentIndex * AGENT_ROW_H;
    if (rowTop < this.agentScrollTop) this.agentScrollTop = rowTop;
    else if (rowTop + AGENT_ROW_H > this.agentScrollTop + AGENT_LIST_H) this.agentScrollTop = rowTop + AGENT_ROW_H - AGENT_LIST_H;
    cx.notify();
  }

  // Insert the selected agent's tag at the cursor, keeping any draft; `submit` also presses Enter.
  tagCurrentAgent(cx, { submit = false } = {}) {
    const entry = filterAgentEntries(this.agentEntries, this.agentQuery)[this.agentIndex];
    if (!entry) return;
    const text = formatAgentTag(entry, this.target.agent);
    if (submit) this.sendText(text, { prepend: false });
    else this.stageText(text, cx, { prepend: false, cursorEnd: false });
  }

  // Keys without an action in PILOT_AGENT_KEYS. Plain Enter arrives as the input's submit event.
  handleAgentKey(e, cx) {
    if (this.consumeTab(e, cx)) return;
    if (e.key === "down" || e.key === "up") {
      cx.stop_propagation();
      this.moveAgent(e.key === "down" ? 1 : -1, cx);
      return;
    }
    if (e.modifiers.control && e.key === "h" && !this.agentQuery) {
      cx.stop_propagation();
      this.goBack(cx);
    }
  }

  renderAgentRow(t, entry, index, top) {
    const active = index === this.agentIndex;
    const badges = [
      ...(entry.role === "agent" ? [] : [{ chief: "Chief", lead: "Lead", subagent: "subagent" }[entry.role]]),
      ...(entry.isSelf ? ["current"] : []),
    ];
    const places = [entry.project, entry.spaceName].filter(Boolean);
    const samePlace = places.length === 2 && places[0].toLowerCase().replace(/[^a-z0-9]+/g, " ") === places[1].toLowerCase().replace(/[^a-z0-9]+/g, " ");
    const checkout = [...new Set([entry.worktree, entry.branch].filter(Boolean))];
    const detail = [
      ...(entry.parentName ? [`↳ ${entry.parentName}`] : []),
      samePlace ? entry.spaceName : places.join(" / "),
      ...(checkout.length ? checkout : [baseName(entry.cwd)]),
    ].filter(Boolean).join("  ·  ");

    return h_flex()
      .id(`agent-row-${entry.address}`)
      .absolute()
      .left(8)
      .right(8)
      .top(top)
      .h(AGENT_ROW_H - 2)
      .px(10)
      .gap(10)
      .rounded(6)
      .items_center()
      .cursor_pointer()
      .when(active, (el) => el.bg(t.selected))
      .on_hover((over, cx) => {
        if (over && this.agentIndex !== index) {
          this.agentIndex = index;
          cx.notify();
        }
      })
      .on_click((_e, cx) => {
        this.agentIndex = index;
        this.tagCurrentAgent(cx);
      })
      .child(div().size(7).flex_none().rounded_full().bg(t[entry.status] ?? t.dim))
      .child(renderHarnessMark(entry.program, entry.agentId, 16, active ? t.foreground : t.muted))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .child(
            h_flex()
              .gap(7)
              .min_w(0)
              .items_center()
              .child(div().min_w(0).truncate().text_size(13).font_semibold().text_color(t.foreground).child(entry.name))
              .child(mono(div().flex_none().text_size(10.5).text_color(t.dim).child(entry.address)))
              .children(
                badges.map((label) =>
                  div()
                    .px(5)
                    .flex_none()
                    .rounded(4)
                    .bg(alpha(label === "current" ? t.accent : t.foreground, label === "current" ? "20" : "0c"))
                    .text_size(9.5)
                    .line_height("15px")
                    .font_medium()
                    .text_color(label === "current" ? t.accent : t.muted)
                    .child(label),
                ),
              ),
          )
          .child(div().min_w(0).truncate().text_size(11).line_height("16px").text_color(t.dim).child(detail)),
      );
  }

  renderAgentsBody(t) {
    const list = filterAgentEntries(this.agentEntries, this.agentQuery);
    const maxTop = Math.max(0, list.length * AGENT_ROW_H - AGENT_LIST_H);
    const top = Math.max(0, Math.min(this.agentScrollTop, maxTop));
    this.agentScrollTop = top;
    const first = Math.floor(top / AGENT_ROW_H);
    const end = Math.min(list.length, Math.ceil((top + AGENT_LIST_H) / AGENT_ROW_H));

    return v_flex()
      .flex_1()
      .min_h(0)
      .key_context("PilotAgents")
      .on_action("pilot_back", (_e, cx) => {
        cx.stop_propagation();
        this.goBack(cx);
      })
      .on_action("pilot_agent_next", (_e, cx) => {
        cx.stop_propagation();
        this.moveAgent(1, cx);
      })
      .on_action("pilot_agent_prev", (_e, cx) => {
        cx.stop_propagation();
        this.moveAgent(-1, cx);
      })
      .on_action("pilot_agent_insert", (_e, cx) => {
        cx.stop_propagation();
        this.tagCurrentAgent(cx);
      })
      .on_action("pilot_agent_send", (_e, cx) => {
        cx.stop_propagation();
        this.tagCurrentAgent(cx, { submit: true });
      })
      .on_key_down((e, cx) => this.handleAgentKey(e, cx))
      .child(
        h_flex()
          .h(40)
          .px(14)
          .gap(8)
          .flex_none()
          .items_center()
          .border_b(1)
          .border_color(alpha(t.foreground, "10"))
          .child(svg(`${MOD}/icons/search.svg`).size(15).flex_none().text_color(t.dim))
          .child(Input.new(this.agentInput).flex_1().h_full().text_size(13).text_color(t.foreground))
          .child(
            div()
              .flex_none()
              .text_size(11)
              .text_color(t.dim)
              .child(this.agentQuery.trim() ? `${list.length} of ${this.agentEntries.length}` : `${list.length} open`),
          ),
      )
      .child(
        list.length
          ? div()
              .id("agent-list")
              .w_full()
              .h(AGENT_LIST_H)
              .my(4)
              .flex_none()
              .relative()
              .overflow_hidden()
              .on_scroll_wheel((e, cx) => {
                cx.stop_propagation();
                const zoom = Number(settings()?.zoom) || 1;
                const next = Math.max(0, Math.min(this.agentScrollTop - e.delta.y / zoom, maxTop));
                if (next !== this.agentScrollTop) {
                  this.agentScrollTop = next;
                  cx.notify();
                }
              })
              .children(list.slice(first, end).map((entry, i) => this.renderAgentRow(t, entry, first + i, (first + i) * AGENT_ROW_H - top)))
          : v_flex()
              .h(AGENT_LIST_H)
              .flex_none()
              .items_center()
              .justify_center()
              .text_size(12)
              .text_color(t.dim)
              .child(this.agentEntries.length ? "No matching agents" : "No open agents"),
      );
  }

  // ---- Model picker ----
  enterModels(cx) {
    this.mode = "models";
    this.modelThinking = {};
    this.modelError = null;
    this.menuFocus.focus();
    const agent = this.target.agent;
    const key = `${agent}:${this.target.terminal ?? ""}`;
    const hit = modelCache().get(key);
    if (hit && Date.now() - hit.at < MODEL_CACHE_TTL_MS) {
      this.setModelRoster(hit.roster);
      cx.notify();
      return;
    }
    this.modelRoster = null;
    this.modelLoading = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const args = [`${this.scriptsDir()}/model-roster.mjs`, "--agent", agent];
        if (this.target.terminal) args.push("--terminal", this.target.terminal);
        const r = await exec("node", args, { timeout: 8000 });
        const data = r.stdout.trim() ? JSON.parse(r.stdout) : null;
        if (data?.ok && data.roster) {
          modelCache().set(key, { at: Date.now(), roster: data.roster });
          if (this.mode === "models") this.setModelRoster(data.roster);
        } else {
          this.modelError = data?.error || (r.stderr || "Could not load models").trim();
        }
      } catch (err) {
        this.modelError = String(err);
      } finally {
        this.modelLoading = false;
        cx.notify();
      }
    });
  }

  setModelRoster(roster) {
    this.modelRoster = roster;
    const cur = roster.entries.findIndex((e) => e.current);
    this.modelIndex = cur >= 0 ? cur : 0;
  }

  modelEntryThinking(index) {
    const entry = this.modelRoster?.entries[index];
    if (!entry) return null;
    return this.modelThinking[index] ?? entry.thinking ?? null;
  }

  moveModel(delta, cx) {
    const n = this.modelRoster?.entries.length ?? 0;
    if (!n) return;
    this.modelIndex = (this.modelIndex + delta + n) % n;
    cx.notify();
  }

  setModelThinking(level, cx) {
    const levels = this.modelRoster?.levels ?? [];
    if (!levels.includes(level)) return false;
    this.modelThinking = { ...this.modelThinking, [this.modelIndex]: level };
    cx.notify();
    return true;
  }

  switchModel(index) {
    const roster = this.modelRoster;
    const entry = roster?.entries[index];
    if (!entry) return;
    const thinking = this.modelEntryThinking(index);
    const commands = modelSwitchCommands(roster.agent, entry, thinking, { codexInline: roster.codexInline !== false });
    if (!commands.length) return;
    modelCache().delete(`${roster.agent}:${this.target.terminal ?? ""}`);
    const summary = entry.native ? commands[0] : `${entry.label}${thinking ? ` · ${thinking}` : ""}`;
    if (commands.length === 1) {
      this.deliverText(commands[0], { submit: true });
    } else {
      if (!this.target.terminal) {
        notify({ title: "No focused terminal", body: "Focus an agent terminal first.", level: "warning" });
        this.close();
        return;
      }
      const t = this.target.terminal;
      const dims = resolveTerminalDimensions(terminals(), t);
      const { command, args } = buildSequentialSendExec(`${this.scriptsDir()}/terminal-send.c`, t, commands, dims);
      exec(command, args); // detached: closing the overlay never cancels delivery
      this.close();
      if (this.target.pane) run("pane.focus", { pane: this.target.pane });
      else run("pane.focus", { terminal: t });
    }
    notify({ title: "Model", body: summary, level: "success" });
  }

  cycleModelThinking(delta, cx) {
    const levels = this.modelRoster?.levels ?? [];
    const next = cycleThinking(levels, this.modelEntryThinking(this.modelIndex), delta);
    if (next) this.setModelThinking(next, cx);
  }

  handleModelKey(e, cx) {
    if (this.consumeTab(e, cx)) return;
    const plain = !e.modifiers.control && !e.modifiers.platform && !e.modifiers.alt && !e.modifiers.shift;
    const ch = (e.key_char || "").toLowerCase();
    if (e.key === "escape" || e.key === "backspace" || (e.modifiers.control && e.key === "h")) {
      cx.stop_propagation();
      this.goBack(cx);
      return;
    }
    if (plain && /^[1-9]$/.test(ch)) {
      cx.stop_propagation();
      const idx = (this.modelRoster?.entries ?? []).findIndex((x) => x.key === ch);
      if (idx >= 0) this.switchModel(idx);
      return;
    }
    if (plain && THINKING_SHORTCUTS[ch]) {
      cx.stop_propagation();
      this.setModelThinking(THINKING_SHORTCUTS[ch], cx);
      return;
    }
    if (e.key === "down" || (plain && e.key === "j") || (e.modifiers.control && (e.key === "j" || e.key === "n"))) {
      cx.stop_propagation();
      this.moveModel(1, cx);
      return;
    }
    if (e.key === "up" || (plain && e.key === "k") || (e.modifiers.control && (e.key === "k" || e.key === "p"))) {
      cx.stop_propagation();
      this.moveModel(-1, cx);
      return;
    }
    if (e.key === "left" || e.key === "right") {
      cx.stop_propagation();
      this.cycleModelThinking(e.key === "left" ? -1 : 1, cx);
      return;
    }
    if (e.key === "enter") {
      cx.stop_propagation();
      this.switchModel(this.modelIndex);
    }
  }

  renderModelsBody(t) {
    const roster = this.modelRoster;
    const status = (text, tone = t.dim) =>
      v_flex().flex_1().min_h(0).items_center().justify_center().text_size(12).text_color(tone).child(text);
    if (!roster) {
      if (this.modelError) return status(this.modelError, t.blocked ?? t.dim);
      return status(this.modelLoading ? "Loading models…" : "No models");
    }
    if (!roster.entries.length) return status(roster.note || "No models for this harness");
    const levels = roster.levels ?? [];
    const rows = modelDisplayRows(roster.entries);
    return v_flex()
      .flex_1()
      .min_h(0)
      .px(10)
      .py(8)
      .gap(2)
      .overflow_y_scroll()
      .children(
        rows.map((row, ridx) => {
          if (row.isSection) {
            return div()
              .px(8)
              .pt(ridx === 0 ? 2 : 7)
              .pb(2)
              .text_size(10)
              .font_semibold()
              .text_color(t.dim)
              .child(row.title.toUpperCase());
          }
          const { entry, index } = row;
          const active = index === this.modelIndex;
          const thinking = this.modelEntryThinking(index);
          const id = entry.native ? "" : entry.provider ? `${entry.provider}/${entry.model}` : entry.model;
          return h_flex()
            .id(`model-row-${index}`)
            .h(31)
            .px(8)
            .gap(10)
            .rounded(6)
            .items_center()
            .flex_none()
            .cursor_pointer()
            .when(active, (el) => el.bg(t.selected))
            .on_hover((over, cx) => {
              if (over && this.modelIndex !== index) {
                this.modelIndex = index;
                cx.notify();
              }
            })
            .on_click((_e, _cx) => this.switchModel(index))
            .child(keycap(t, entry.key || "·", active))
            .child(
              div()
                .w(156)
                .flex_none()
                .truncate()
                .font_medium()
                .text_color(active ? t.foreground : alpha(t.foreground, "e6"))
                .child(entry.label),
            )
            .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(id))
            .when(Boolean(thinking) && levels.length > 0, (el) =>
              el.child(
                div()
                  .px(6)
                  .py(1)
                  .rounded(4)
                  .flex_none()
                  .text_size(10.5)
                  .font_medium()
                  .bg(active ? alpha(t.accent, "22") : alpha(t.foreground, "0a"))
                  .text_color(active ? t.accent : t.muted)
                  .child(active && levels.length > 1 ? `‹ ${thinking} ›` : thinking),
              ),
            )
            .child(
              div()
                .w(8)
                .flex_none()
                .text_size(10)
                .text_color(t.accent)
                .child(entry.current ? "●" : ""),
            );
        }),
      );
  }

  // ---- Compaction and handoff settings ----
  enterSettings(tab, cx) {
    this.mode = "compaction-settings";
    this.settingsTab = tab === "handoff" ? "handoff" : "compaction";
    this.settingsDialogs = [];
    this.settingsNotice = "";
    this.focusSettings(cx);
    this.runSettings(["load"], "", cx);
  }

  // Run compaction-settings.mjs and show the fresh settings it returns. A failed save keeps the open dialog.
  runSettings(args, notice, cx) {
    if (this.settingsBusy || checking()) return;
    this.settingsBusy = true;
    // A remote folder has no project settings on this machine.
    const cwd = this.target.cwd && !this.target.machine ? ["--cwd", this.target.cwd] : [];
    cx.spawn(async (cx) => {
      try {
        const r = await exec("node", [`${this.scriptsDir()}/compaction-settings.mjs`, ...args, ...cwd], { timeout: 8000 });
        const data = r.stdout.trim() ? JSON.parse(r.stdout) : null;
        if (!data?.ok) throw new Error(data?.error || r.stderr.trim() || "Could not load settings");
        this.settingsData = data;
        this.defaultPlacement = data.handoff.effective.defaultPlacement;
        this.settingsNotice = notice;
        if (args[0] !== "load" && this.mode === "compaction-settings") {
          this.settingsDialogs = [];
          this.focusSettings(cx);
        }
      } catch (err) {
        this.settingsNotice = err instanceof Error ? err.message : String(err);
      } finally {
        this.settingsBusy = false;
        cx.notify();
      }
    });
  }

  // The settings list and menu pickers have no text field, so the popup itself takes the keys.
  settingsTakesKeys() {
    const dialog = this.settingsDialogs.at(-1);
    return !dialog || Boolean(dialog.picker?.menu);
  }

  // Put the keyboard on the innermost dialog, or on the settings list.
  focusSettings(cx) {
    const dialog = this.settingsDialogs.at(-1);
    const target = this.activeFocus();
    if (target === this.settingsInput) target.set_value(dialog.query);
    target.focus();
    if (target === this.settingsInput && dialog.input) {
      target.set_selected_range({ start: 0, end: dialog.query.length });
    }
    cx.notify();
  }

  applySettingsEffect(effect, cx) {
    if (!effect || this.settingsBusy) return;
    this.settingsNotice = "";
    if (effect.picker) {
      const index = Math.max(0, effect.picker.options.findIndex((o) => o.selected));
      this.settingsDialogs.push({ picker: effect.picker, query: "", index });
      this.settingsScroll.scroll_to_item(index);
      this.focusSettings(cx);
    } else if (effect.input) {
      this.settingsDialogs.push({ input: effect.input, query: effect.input.value });
      if (effect.input.multiline) this.settingsTextarea.set_value(effect.input.value);
      this.focusSettings(cx);
    } else if (effect.save) {
      this.runSettings([`save-${this.settingsTab}`, "--json", JSON.stringify(effect.save)], effect.notice ?? "", cx);
    } else if (effect.reset) {
      this.runSettings([`reset-${this.settingsTab}`], effect.notice ?? "", cx);
    } else {
      this.settingsNotice = effect.notice ?? "";
    }
    cx.notify();
  }

  settingsOptions(dialog) {
    return filterPickerOptions(dialog.picker, dialog.query);
  }

  confirmSettings(cx) {
    const dialog = this.settingsDialogs.at(-1);
    if (!dialog) {
      const row = settingsRows(this.settingsTab, this.settingsData)[this.settingsIndex[this.settingsTab]];
      this.applySettingsEffect(row?.activate(), cx);
    } else if (dialog.picker) {
      this.applySettingsEffect(this.settingsOptions(dialog)[dialog.index]?.effect, cx);
    } else {
      const state = dialog.input.multiline ? this.settingsTextarea : this.settingsInput;
      this.applySettingsEffect(dialog.input.parse(state.value()), cx);
    }
  }

  moveSettings(delta, cx) {
    const dialog = this.settingsDialogs.at(-1);
    if (dialog?.input) return;
    const count = dialog ? this.settingsOptions(dialog).length : settingsRows(this.settingsTab, this.settingsData).length;
    if (!count) return;
    if (dialog) {
      dialog.index = (dialog.index + delta + count) % count;
      this.settingsScroll.scroll_to_item(dialog.index);
    } else {
      this.settingsIndex[this.settingsTab] = (this.settingsIndex[this.settingsTab] + delta + count) % count;
      this.settingsNotice = "";
    }
    cx.notify();
  }

  showSettingsTab(id, cx) {
    if (this.settingsBusy) return;
    this.settingsTab = id;
    this.settingsDialogs = [];
    this.settingsNotice = "";
    this.focusSettings(cx);
  }

  handleSettingsKey(e, cx) {
    if (this.consumeTab(e, cx)) return;
    const dialog = this.settingsDialogs.at(-1);
    const { control, platform, alt, shift } = e.modifiers;
    const plain = !control && !platform && !alt && !shift;
    const takesKeys = this.settingsTakesKeys();
    const letters = plain && takesKeys; // in other dialogs, letters are typed text
    const down = e.key === "down" || (letters && e.key === "j") || (control && (e.key === "j" || e.key === "n"));
    const up = e.key === "up" || (letters && e.key === "k") || (control && (e.key === "k" || e.key === "p"));
    if (e.key === "escape" || (takesKeys && (e.key === "backspace" || (control && e.key === "h")))) {
      cx.stop_propagation();
      this.goBack(cx);
    } else if ((down || up) && !dialog?.input) {
      cx.stop_propagation();
      this.moveSettings(down ? 1 : -1, cx);
    } else if (!dialog && ["left", "right"].includes(e.key)) {
      cx.stop_propagation();
      this.showSettingsTab(this.settingsTab === "handoff" ? "compaction" : "handoff", cx);
    } else if (takesKeys && (e.key === "enter" || e.key === "space")) {
      cx.stop_propagation();
      this.confirmSettings(cx);
    }
  }

  enterHandoff(placement, cx) {
    if (this.handoffBusy) return;
    this.mode = "handoff";
    this.handoffPlacement = placement === "tab" ? "tab" : "split";
    this.handoffTarget = HANDOFF_TARGETS.includes(this.target.agent) ? this.target.agent : HANDOFF_TARGETS[0];
    this.handoffError = null;
    this.handoffInput.set_value("");
    this.handoffInput.focus();
    cx.notify();
  }

  cycleHandoffTarget(delta, cx) {
    const idx = Math.max(0, HANDOFF_TARGETS.indexOf(this.handoffTarget));
    this.handoffTarget = HANDOFF_TARGETS[(idx + delta + HANDOFF_TARGETS.length) % HANDOFF_TARGETS.length];
    cx.notify();
  }

  // Build the handoff with handoff.mjs (transcript, redaction, git state, artifact), then open the target harness.
  launchHandoff(placement, cx) {
    if (this.handoffBusy || this.acting) return;
    if (!this.target.terminal) {
      this.handoffError = "Focus an agent terminal first.";
      cx.notify();
      return;
    }
    this.handoffBusy = true;
    this.handoffError = null;
    cx.notify();
    const goal = normalizeHandoffGoal(this.handoffInput.value());
    const target = this.handoffTarget;
    const args = [`${this.scriptsDir()}/handoff.mjs`, "prepare", "--terminal", this.target.terminal, "--target", target, "--goal", goal];
    if (this.target.cwd) args.push("--cwd", this.target.cwd);
    cx.spawn(async (cx) => {
      try {
        const r = await exec("node", args, { timeout: 20000 });
        const data = r.stdout.trim() ? JSON.parse(r.stdout) : null;
        if (r.code !== 0 || !data?.ok || !Array.isArray(data.argv)) {
          this.handoffBusy = false;
          this.handoffError = data?.error || r.stderr.trim() || "Handoff failed";
          cx.notify();
          return;
        }
        this.acting = true;
        const folder = data.cwd || this.target.cwd || undefined;
        const name = `Handoff ${AGENTS[target]?.label ?? target}`.slice(0, 36);
        this.close();
        if (placement === "tab") {
          run("tab.new", { argv: data.argv, ...(folder ? { folder } : {}), name });
        } else {
          run("terminal.open", { argv: data.argv, ...(folder ? { folder } : {}), place: "right" });
        }
        notify({ title: "Handoff started", body: `${AGENTS[data.source]?.label ?? data.source} → ${AGENTS[target]?.label ?? target} · ${data.turns} turns`, level: "success" });
      } catch (err) {
        this.handoffBusy = false;
        this.handoffError = String(err);
        cx.notify();
      }
    });
  }

  handleHandoffKey(e, cx) {
    if (e.key === "escape") {
      cx.stop_propagation();
      this.goBack(cx);
      return;
    }
    if (this.consumeTab(e, cx)) return;
    if (e.key === "enter" && e.modifiers.shift) {
      cx.stop_propagation();
      this.launchHandoff(this.handoffPlacement === "split" ? "tab" : "split", cx);
    }
  }

  // Deliver text to the focused terminal via size-matched `hc attach` (without touching the clipboard).
  // Supports `--prepend` (Ctrl+A before paste), `--no-submit` + `--cursor-end` (Ctrl+E after paste),
  // and `--submit` (Enter), with safe fallback to `hc send` on submit.
  deliverText(text, { submit = true, prepend = false, cursorEnd = false } = {}) {
    if (!text) return;
    if (!this.target.terminal) {
      notify({ title: "No focused terminal", body: "Focus an agent terminal first.", level: "warning" });
      this.close();
      return;
    }
    if (this.acting) return;
    this.acting = true;
    const t = this.target.terminal;
    const dims = resolveTerminalDimensions(terminals(), t);
    const sender = `${this.scriptsDir()}/terminal-send.c`;
    const { command, args } = buildFastSendExec(sender, t, text, {
      ...dims,
      submit,
      prepend,
      cursorEnd,
    });
    // Detached so closing the overlay never cancels delivery.
    exec(command, args);
    this.close();
    if (this.target.pane) run("pane.focus", { pane: this.target.pane });
    else if (this.target.terminal) run("pane.focus", { terminal: t });
  }

  // Stage text into the focused terminal's prompt without pressing Enter.
  stageText(text, _cx, opts = {}) {
    this.deliverText(text, { submit: false, prepend: Boolean(opts.prepend), cursorEnd: Boolean(opts.cursorEnd) });
  }

  // Send text + Enter immediately to the focused terminal.
  sendText(text, opts = {}) {
    this.deliverText(text, { submit: true, prepend: Boolean(opts.prepend), cursorEnd: false });
  }

  // Prepend a skill trigger at column 0 of the terminal input, leaving any draft intact and cursor at end.
  insertSkill(skill, cx) {
    if (!skill) return;
    const text = adapterFor(this.target.agent).skillText(skill.name);
    this.stageText(text, cx, { prepend: true, cursorEnd: true });
  }

  // Prepend a skill trigger at column 0 and submit it together with any existing draft text.
  sendSkill(skill) {
    if (!skill) return;
    const text = adapterFor(this.target.agent).skillText(skill.name);
    this.sendText(text, { prepend: true });
  }

  launchDetachedBridge(subcommand, extraArgs = [], toast = null) {
    if (this.acting) return;
    this.acting = true;
    const bridge = `${this.scriptsDir()}/plannotator-bridge.mjs`;
    exec("sh", [
      "-c",
      'nohup node "$1" "$2" "${@:3}" >/dev/null 2>&1 </dev/null &',
      "sh",
      bridge,
      subcommand,
      ...extraArgs,
    ]);
    if (toast) notify(toast);
    this.close();
  }

  openInFiles(absPath) {
    if (!absPath) return;
    this.close();
    run("layout.select", { stack: "panel-body", child: "files" });
    run("layout.show", { id: "panel" });
    run(`t3-files.open:${absPath}`);
  }

  openInEditor(skill) {
    if (!skill?.path) return;
    const extra = ["--path", skill.path, "--name", skill.name];
    if (this.target.terminal) extra.push("--parent", this.target.terminal);
    this.launchDetachedBridge("edit-file", extra);
  }

  runCopyOrSaveLast(kind, cx) {
    if (!this.target.terminal) {
      notify({ title: "No focused terminal", body: "Focus an agent terminal first.", level: "warning" });
      this.close();
      return;
    }
    if (this.acting) return;
    this.acting = true;
    const bridge = `${this.scriptsDir()}/plannotator-bridge.mjs`;
    const args = [bridge, kind, "--terminal", this.target.terminal];
    if (this.target.cwd) args.push("--cwd", this.target.cwd);
    if (this.target.machine) args.push("--machine", this.target.machine);

    cx.spawn(async () => {
      try {
        const r = await exec("node", args, { timeout: 10000 });
        const data = r.stdout.trim() ? JSON.parse(r.stdout) : null;
        if (r.code !== 0 || !data?.ok) {
          notify({
            title: kind === "copy-last" ? "Copy last response failed" : "Save last response failed",
            body: data?.error || r.stderr.trim() || "Unknown error",
            level: "error",
          });
          this.close();
          return;
        }
        if (kind === "copy-last") {
          notify({ title: "Copied last response", body: `${data.chars} chars (${AGENTS[data.agent]?.label ?? data.agent})`, level: "success" });
          this.close();
        } else {
          notify({ title: "Saved last response", body: data.path, level: "success" });
          this.openInFiles(data.path);
        }
      } catch (err) {
        notify({ title: "Pilot", body: String(err), level: "error" });
        this.close();
      }
    });
  }

  activateMenuItem(item, cx) {
    if (!item || item.isSection || item.disabled) return;
    if (item.kind === "picker") {
      this.enterPicker(cx);
      return;
    }
    if (item.kind === "sessions") {
      this.enterSessions(cx, item.initialScope || "folder");
      return;
    }
    if (item.kind === "handoff") {
      this.enterHandoff(item.placement || this.defaultPlacement, cx);
      return;
    }
    if (item.kind === "compaction-settings") {
      this.enterSettings(item.initialTab, cx);
      return;
    }
    if (item.kind === "models") {
      this.enterModels(cx);
      return;
    }
    if (item.kind === "agents") {
      this.enterAgents(cx);
      return;
    }
    if (item.kind === "group") {
      this.groupStack.push({ key: item.key, label: item.label });
      this.menuIndex = 0;
      cx.notify();
      return;
    }
    const act = item.action;
    if (!act) return;

    if (act.type === "stage") {
      this.stageText(act.text, cx);
      return;
    }
    if (act.type === "send") {
      this.sendText(act.text);
      return;
    }
    if (act.type === "plannotator-review") {
      const cwd = this.target.cwd;
      if (!cwd) {
        notify({ title: "Plannotator Review", body: "No workspace directory on focused terminal.", level: "warning" });
        this.close();
        return;
      }
      const extra = ["--cwd", cwd];
      if (this.target.terminal) extra.push("--terminal", this.target.terminal);
      if (this.target.machine) extra.push("--machine", this.target.machine);
      if (act.diffType) extra.push("--diff-type", act.diffType);
      this.launchDetachedBridge("review", extra, {
        title: "Opening Plannotator Review",
        body: `${baseName(cwd)}${this.target.machine ? ` on ${this.target.machine}` : ""}${act.diffType ? ` (${act.diffType})` : ""}`,
        level: "info",
      });
      return;
    }
    if (act.type === "plannotator-last") {
      if (!this.target.terminal) {
        notify({ title: "Plannotator Annotate Last", body: "Focus an agent terminal first.", level: "warning" });
        this.close();
        return;
      }
      const extra = ["--terminal", this.target.terminal];
      if (this.target.cwd) extra.push("--cwd", this.target.cwd);
      if (this.target.machine) extra.push("--machine", this.target.machine);
      this.launchDetachedBridge("annotate-last", extra, {
        title: "Opening Plannotator",
        body: `Annotating last ${AGENTS[this.target.agent]?.label ?? "agent"} response${this.target.machine ? ` (${this.target.machine})` : ""}`,
        level: "info",
      });
      return;
    }
    if (act.type === "plannotator-inbox") {
      this.launchDetachedBridge("inbox");
      return;
    }
    if (act.type === "plannotator-archive") {
      this.launchDetachedBridge("archive");
      return;
    }
    if (act.type === "copy-last") {
      this.runCopyOrSaveLast("copy-last", cx);
      return;
    }
    if (act.type === "save-last") {
      this.runCopyOrSaveLast("save-last", cx);
    }
  }

  filteredSkills() {
    return filterSkills(
      this.skills,
      this.query,
      this.categoryId,
      this.skillSort,
      this.skillUsage,
      this.target.agent,
      this.skillUserOnly,
    );
  }

  ensureSkillVisible(index, count) {
    const maxTop = Math.max(0, count * SKILL_ROW_H - SKILL_LIST_H);
    let top = Math.max(0, Math.min(this.skillScrollTop, maxTop));
    if (index * SKILL_ROW_H < top) top = index * SKILL_ROW_H;
    else if ((index + 1) * SKILL_ROW_H > top + SKILL_LIST_H) top = (index + 1) * SKILL_ROW_H - SKILL_LIST_H;
    this.skillScrollTop = Math.max(0, Math.min(top, maxTop));
  }

  moveSkill(delta, cx) {
    const list = this.filteredSkills();
    if (!list.length) return;
    this.skillIndex = (this.skillIndex + delta + list.length) % list.length;
    this.ensureSkillVisible(this.skillIndex, list.length);
    cx.notify();
  }

  cycleCategory(delta, cx) {
    const cats = categoriesForSkills(this.activeSkillPool());
    if (cats.length <= 1) return;
    const idx = Math.max(0, cats.findIndex((c) => c.id === this.categoryId));
    const next = cats[(idx + delta + cats.length) % cats.length];
    this.categoryId = next.id;
    this.catManualLeft = null;
    this.skillIndex = 0;
    this.skillScrollTop = 0;
    cx.notify();
  }

  editCurrentSkill(cx) {
    const now = Date.now();
    if (now - this.lastEditAt < 50) return;
    this.lastEditAt = now;
    if (this.mode !== "picker") return;
    this.pickCurrentSkill("edit", cx);
  }

  pickCurrentSkill(how, cx) {
    const list = this.filteredSkills();
    const skill = list[this.skillIndex];
    if (!skill) return;
    if (how === "detail") {
      this.enterSkillDetail(skill, cx);
      return;
    }
    if (how === "edit") {
      this.openInEditor(skill);
      return;
    }
    if (how === "files") {
      this.openInFiles(skill.path);
      return;
    }
    if (how === "send") {
      this.sendSkill(skill);
      return;
    }
    this.insertSkill(skill, cx);
  }

  handleSkillDetailKey(e, cx) {
    if (this.consumeTab(e, cx)) return;
    const skill = this.detailSkill;
    if (!skill) return;
    const plain = !e.modifiers.control && !e.modifiers.platform && !e.modifiers.alt && !e.modifiers.shift;
    if (e.key === "escape" || e.key === "backspace" || e.key === "left" || (plain && e.key === "h") || (e.modifiers.control && e.key === "h")) {
      cx.stop_propagation();
      this.goBack(cx);
      return;
    }
    if (e.key === "down" || (plain && e.key === "j") || (e.modifiers.control && (e.key === "j" || e.key === "n"))) {
      cx.stop_propagation();
      this.scrollDetail(1, cx);
      return;
    }
    if (e.key === "up" || (plain && e.key === "k") || (e.modifiers.control && (e.key === "k" || e.key === "p"))) {
      cx.stop_propagation();
      this.scrollDetail(-1, cx);
      return;
    }
    if (e.key === "pagedown" || e.key === "space" || (plain && e.key === "d") || (e.modifiers.control && e.key === "d")) {
      cx.stop_propagation();
      this.scrollDetail(4, cx);
      return;
    }
    if (e.key === "pageup" || (plain && e.key === "u") || (e.modifiers.control && e.key === "u")) {
      cx.stop_propagation();
      this.scrollDetail(-4, cx);
      return;
    }
    if (e.key === "home" || (plain && e.key === "g")) {
      cx.stop_propagation();
      this.scrollDetail(-this.detailScrollCount(), cx);
      return;
    }
    if (e.key === "end" || (e.modifiers.shift && e.key === "g")) {
      cx.stop_propagation();
      this.scrollDetail(this.detailScrollCount(), cx);
      return;
    }
    if ((plain && e.key === "e") || (e.modifiers.control && e.key === "e")) {
      cx.stop_propagation();
      this.openInEditor(skill);
      return;
    }
    if ((plain && e.key === "o") || (e.modifiers.control && e.key === "o")) {
      cx.stop_propagation();
      this.openInFiles(skill.path);
      return;
    }
    if (e.key === "enter") {
      cx.stop_propagation();
      if (e.modifiers.platform || e.modifiers.control) this.sendSkill(skill);
      else this.insertSkill(skill, cx);
    }
  }

  handleMenuKey(e, cx) {
    if (this.consumeTab(e, cx)) return;
    const rows = this.currentMenuRows();
    const plain = !e.modifiers.control && !e.modifiers.platform && !e.modifiers.alt && !e.modifiers.shift;
    // Shift+letter picks a row's alternate placement (e.g. `⇧O` = Handoff in a new tab).
    const shiftOnly = e.modifiers.shift && !e.modifiers.control && !e.modifiers.platform && !e.modifiers.alt;
    if (shiftOnly && (e.key_char || e.key)) {
      const hit = menuChordHit(rows, e.key_char || e.key, { shift: true });
      if (hit) {
        cx.stop_propagation();
        if (hit.row.kind === "handoff") this.enterHandoff(hit.placement, cx);
        else this.activateMenuItem(hit.row, cx);
        return;
      }
    }
    // Direct single-letter chord takes precedence when claimed by a row (e.g. `k` for Skills on Home).
    if (plain && e.key_char && /^[a-zA-Z]$/.test(e.key_char)) {
      const ch = e.key_char.toLowerCase();
      const hit = rows.find((r) => !r.isSection && !r.disabled && r.key === ch);
      if (hit) {
        cx.stop_propagation();
        this.activateMenuItem(hit, cx);
        return;
      }
    }
    if (e.key === "escape" || e.key === "backspace" || e.key === "left" || (plain && e.key === "h") || (e.key === "h" && e.modifiers.control)) {
      cx.stop_propagation();
      this.goBack(cx);
      return;
    }
    if (e.key === "down" || (plain && e.key === "j") || (e.modifiers.control && (e.key === "j" || e.key === "n"))) {
      cx.stop_propagation();
      this.moveMenu(1, cx);
      return;
    }
    if (e.key === "up" || (plain && e.key === "k") || (e.modifiers.control && (e.key === "k" || e.key === "p"))) {
      cx.stop_propagation();
      this.moveMenu(-1, cx);
      return;
    }
    if (e.key === "enter" || e.key === "right" || (plain && e.key === "l") || (e.modifiers.control && e.key === "l")) {
      cx.stop_propagation();
      const idx = this.clampMenuIndex(rows);
      if (idx >= 0) this.activateMenuItem(rows[idx], cx);
    }
  }

  handlePickerKey(e, cx) {
    if (e.key === "escape") {
      cx.stop_propagation();
      this.goBack(cx);
      return;
    }
    if (e.modifiers.control && e.key === "h" && !this.query) {
      cx.stop_propagation();
      this.goBack(cx);
      return;
    }
    if (e.key === "down" || (e.modifiers.control && (e.key === "j" || e.key === "n"))) {
      cx.stop_propagation();
      this.moveSkill(1, cx);
      return;
    }
    if (e.key === "up" || (e.modifiers.control && (e.key === "k" || e.key === "p"))) {
      cx.stop_propagation();
      this.moveSkill(-1, cx);
      return;
    }
    if (this.consumeTab(e, cx)) return;
    if (e.key === "enter" && e.modifiers.shift) {
      cx.stop_propagation();
      this.pickCurrentSkill("insert", cx);
      return;
    }
    if (e.key === "e" && e.modifiers.control) {
      cx.stop_propagation();
      this.editCurrentSkill(cx);
      return;
    }
    if (e.key === "s" && e.modifiers.control) {
      cx.stop_propagation();
      this.cycleSkillSort(cx);
      return;
    }
    if (e.key === "u" && e.modifiers.control) {
      cx.stop_propagation();
      this.toggleSkillUserOnly(cx);
      return;
    }
    if (e.key === "o" && e.modifiers.control) {
      cx.stop_propagation();
      this.pickCurrentSkill("files", cx);
      return;
    }
    if (e.key === "enter" && (e.modifiers.platform || e.modifiers.control)) {
      cx.stop_propagation();
      this.pickCurrentSkill("send", cx);
    }
  }

  currentSessionRows() {
    if (this.sessionQuery.trim().length >= 2) {
      return sessionResultRows(this.sessionSearchResults, { sessionLimit: 3, messageLimit: 20 });
    }
    return emptyStateRows(this.recentSearches, this.sessions, { searchLimit: 5 });
  }

  selectedSession() {
    if (this.sessionViewMode === "preview" && this.sessionPreviewTarget) {
      return this.sessionPreviewTarget;
    }
    const rows = this.currentSessionRows();
    const row = rows[this.sessionIndex];
    return rowSession(row);
  }

  sessionRowHeight(row) {
    if (!row) return 46;
    if (row.kind === "header") return 26;
    if (row.kind === "recent-search") return 32;
    if (row.kind === "message") return 70;
    return 50;
  }

  sessionRowMetrics(rows) {
    let y = 0;
    const offsets = [];
    for (let i = 0; i < rows.length; i++) {
      const h = this.sessionRowHeight(rows[i]);
      offsets.push({ top: y, h });
      y += h;
    }
    return { offsets, totalH: y };
  }

  ensureSessionVisible(index, rows) {
    const { offsets, totalH } = this.sessionRowMetrics(rows);
    const maxTop = Math.max(0, totalH - SESSION_BODY_H);
    if (index < 0 || index >= offsets.length) {
      this.sessionScrollTop = Math.max(0, Math.min(this.sessionScrollTop, maxTop));
      return;
    }
    const m = offsets[index];
    let top = Math.max(0, Math.min(this.sessionScrollTop, maxTop));
    if (m.top < top) top = Math.max(0, m.top - 26);
    else if (m.top + m.h > top + SESSION_BODY_H) top = m.top + m.h - SESSION_BODY_H;
    this.sessionScrollTop = Math.max(0, Math.min(top, maxTop));
  }

  moveSession(delta, cx) {
    if (this.sessionViewMode === "filters") {
      this.moveFilterSelection(delta, cx);
      return;
    }
    if (this.sessionViewMode === "preview") {
      const msgs = this.sessionPreview?.messages || [];
      if (!msgs.length) return;
      this.sessionPreviewCursor = Math.max(0, Math.min(msgs.length - 1, this.sessionPreviewCursor + delta));
      this.sessionPreviewScroll.scroll_to_item(this.sessionPreviewCursor);
      cx.notify();
      return;
    }
    const rows = this.currentSessionRows();
    if (!rows.length) return;
    this.sessionIndex = moveSelectable(rows, this.sessionIndex, delta);
    this.ensureSessionVisible(this.sessionIndex, rows);
    cx.notify();
  }

  toggleSessionFiltersMode(cx, focusSection = null) {
    if (this.sessionViewMode === "filters" && !focusSection) {
      this.sessionViewMode = "results";
      this.sessionInput.focus();
      cx.notify();
      return;
    }
    this.sessionViewMode = "filters";
    const cols = filterPaletteColumns(this.sessionFacets, this.sessionFilters);
    if (focusSection === "project") {
      this.filterCol = 1;
      this.filterIdx = firstSelectable(cols[1]);
    } else if (focusSection === "agent") {
      this.filterCol = 0;
      const agentIdx = cols[0].findIndex((r) => r.kind === "agent");
      this.filterIdx = agentIdx >= 0 ? agentIdx : firstSelectable(cols[0]);
    } else if (focusSection === "days") {
      this.filterCol = 0;
      this.filterIdx = firstSelectable(cols[0]);
    } else {
      const curCol = cols[this.filterCol] || cols[0];
      if (!curCol[this.filterIdx] || curCol[this.filterIdx].kind === "header") {
        this.filterIdx = firstSelectable(curCol);
      }
    }
    this.fetchSessionFacets(cx);
    cx.notify();
  }

  moveFilterSelection(delta, cx) {
    const cols = filterPaletteColumns(this.sessionFacets, this.sessionFilters);
    const colRows = cols[this.filterCol] || [];
    if (!colRows.length) return;
    this.filterIdx = moveSelectable(colRows, this.filterIdx, delta);
    cx.notify();
  }

  switchFilterColumn(nextCol, cx) {
    const cols = filterPaletteColumns(this.sessionFacets, this.sessionFilters);
    const targetCol = nextCol === 1 && cols[1].some((r) => r.kind !== "header") ? 1 : 0;
    if (targetCol === this.filterCol) return;
    this.filterCol = targetCol;
    this.filterIdx = firstSelectable(cols[targetCol]);
    cx.notify();
  }

  toggleFilterItem(item, cx) {
    if (!item || item.kind === "header") return;
    this.sessionFilters = nextFilterState(this.sessionFilters, item.kind, item.value);
    this.refreshSessionsAfterFilterChange(cx);
  }

  toggleSessionSort(cx) {
    const now = Date.now();
    if (now - this.lastSortAt < 50) return;
    this.lastSortAt = now;
    this.sessionSort = this.sessionSort === "best" ? "newest" : "best";
    if (this.sessionQuery.trim().length >= 2) {
      this.scheduleSessionSearch(cx);
    }
    cx.notify();
  }

  clearSessionFiltersOrQuery(cx) {
    const now = Date.now();
    if (now - this.lastClearAt < 50) return;
    this.lastClearAt = now;
    if (hasActiveFilters(this.sessionFilters)) {
      this.sessionFilters = nextFilterState(this.sessionFilters, "clear");
      this.refreshSessionsAfterFilterChange(cx);
      return;
    }
    if (this.sessionQuery.length > 0) {
      this.sessionQuery = "";
      this.sessionInput.set_value("");
      this.sessionSearchResults = null;
      this.sessionSearchMeta = null;
      this.searchingSessions = false;
      this.sessionIndex = firstSelectable(this.currentSessionRows());
      this.sessionScrollTop = 0;
      cx.notify();
    }
  }

  cycleSessionPreset(cx) {
    // Shift+Tab quick-cycles: This folder -> Current harness -> All chats.
    const f = this.sessionFilters;
    if (f.cwd && this.target.agent !== "shell") {
      this.sessionFilters = { ...EMPTY_SESSION_FILTERS, agent: this.target.agent };
    } else if (f.cwd || f.agent) {
      this.sessionFilters = { ...EMPTY_SESSION_FILTERS };
    } else if (this.target.cwd) {
      this.sessionFilters = { ...EMPTY_SESSION_FILTERS, cwd: this.target.cwd };
    } else if (this.target.agent !== "shell") {
      this.sessionFilters = { ...EMPTY_SESSION_FILTERS, agent: this.target.agent };
    }
    this.refreshSessionsAfterFilterChange(cx);
  }

  applyRecentSearch(q, cx) {
    if (!q) return;
    this.sessionViewMode = "results";
    this.sessionQuery = q;
    this.sessionInput.set_value(q);
    this.sessionInput.focus();
    this.sessionIndex = 0;
    this.sessionScrollTop = 0;
    this.scheduleSessionSearch(cx);
    cx.notify();
  }

  activateCurrentSessionRow(place, cx) {
    if (this.sessionViewMode === "filters") {
      const cols = filterPaletteColumns(this.sessionFacets, this.sessionFilters);
      const item = (cols[this.filterCol] || [])[this.filterIdx];
      this.toggleFilterItem(item, cx);
      return;
    }
    if (this.sessionViewMode === "preview") {
      this.resumeCurrentSession(place, cx);
      return;
    }
    const rows = this.currentSessionRows();
    const row = rows[this.sessionIndex];
    if (!row) return;
    if (row.kind === "recent-search") {
      this.applyRecentSearch(row.query, cx);
      return;
    }
    this.resumeCurrentSession(place, cx);
  }

  resumeCurrentSession(place, cx) {
    if (place === "split") {
      const now = Date.now();
      if (now - this.lastSplitAt < 50) return;
      this.lastSplitAt = now;
    }
    const session = this.selectedSession();
    if (!session || this.acting) return;
    const argv = resumeArgv(session);
    if (!argv) {
      notify({ title: "Resume session", body: `Cannot resume ${session.agent} session`, level: "warning" });
      return;
    }
    if (this.sessionQuery.trim().length >= 2) {
      const nextRecent = pushRecentSearch(this.recentSearches, this.sessionQuery);
      this.persistRecentSearches(nextRecent, cx);
    }
    this.acting = true;
    const folder = session.cwd || this.target.cwd || undefined;
    const name = (session.title || "").slice(0, 36) || undefined;
    this.close();
    if (place === "split") {
      run("terminal.open", { argv, ...(folder ? { folder } : {}), place: "right" });
    } else {
      run("tab.new", { argv, ...(folder ? { folder } : {}), ...(name ? { name } : {}) });
    }
  }

  handleSessionKey(e, cx) {
    if (this.consumeTab(e, cx)) return;
    if (e.key === "escape") {
      cx.stop_propagation();
      this.goBack(cx);
      return;
    }
    if (this.sessionViewMode === "filters") {
      if (e.key === "left" || (e.modifiers.control && e.key === "h")) {
        cx.stop_propagation();
        this.switchFilterColumn(0, cx);
        return;
      }
      if (e.key === "right" || (e.modifiers.control && e.key === "l")) {
        cx.stop_propagation();
        this.switchFilterColumn(1, cx);
        return;
      }
      if (e.key === "down" || (e.modifiers.control && (e.key === "j" || e.key === "n"))) {
        cx.stop_propagation();
        this.moveFilterSelection(1, cx);
        return;
      }
      if (e.key === "up" || (e.modifiers.control && e.key === "k")) {
        cx.stop_propagation();
        this.moveFilterSelection(-1, cx);
        return;
      }
      if (e.key === "enter") {
        cx.stop_propagation();
        this.activateCurrentSessionRow("tab", cx);
        return;
      }
    }
    if (this.sessionViewMode === "preview") {
      if (e.key === "left" || (e.modifiers.control && e.key === "h")) {
        cx.stop_propagation();
        this.sessionViewMode = "results";
        this.sessionInput.focus();
        cx.notify();
        return;
      }
      if (e.key === "down" || e.key === "j" || (e.modifiers.control && e.key === "j")) {
        cx.stop_propagation();
        this.moveSession(1, cx);
        return;
      }
      if (e.key === "up" || e.key === "k" || (e.modifiers.control && e.key === "k")) {
        cx.stop_propagation();
        this.moveSession(-1, cx);
        return;
      }
      if (e.key === "enter" && (e.modifiers.platform || e.modifiers.shift)) {
        cx.stop_propagation();
        this.resumeCurrentSession("split", cx);
        return;
      }
      if (e.key === "enter") {
        cx.stop_propagation();
        this.resumeCurrentSession("tab", cx);
        return;
      }
      return;
    }
    if (e.modifiers.control && e.key === "h" && !this.sessionQuery) {
      cx.stop_propagation();
      this.goBack(cx);
      return;
    }
    if (e.key === "right" && !this.sessionQuery) {
      cx.stop_propagation();
      this.openSessionPreview(cx);
      return;
    }
    if (e.key === "down" || (e.modifiers.control && (e.key === "j" || e.key === "n"))) {
      cx.stop_propagation();
      this.moveSession(1, cx);
      return;
    }
    if (e.key === "up" || (e.modifiers.control && e.key === "k")) {
      cx.stop_propagation();
      this.moveSession(-1, cx);
      return;
    }
    if (e.key === "enter" && (e.modifiers.shift || e.modifiers.platform)) {
      cx.stop_propagation();
      this.resumeCurrentSession("split", cx);
    }
  }

  renderHeader(t) {
    const agentMeta = AGENTS[this.target.agent] ?? AGENTS.shell;
    const parts = ["Pilot"];
    if (this.mode === "picker") {
      parts.push("Skills");
    } else if (this.mode === "skill-detail") {
      parts.push("Skills");
      if (this.detailSkill?.name) parts.push(this.detailSkill.name);
    } else if (this.mode === "sessions") {
      parts.push("Chats");
    } else if (this.mode === "handoff") {
      parts.push("Session", "Handoff");
    } else if (this.mode === "models") {
      parts.push("Model");
      if (this.modelRoster?.note) parts.push(this.modelRoster.note);
    } else if (this.mode === "agents") {
      parts.push("Tag agent");
    } else if (this.mode === "compaction-settings") {
      parts.push("Compaction & Handoff Settings");
    } else {
      for (const g of this.groupStack) parts.push(g.label);
    }
    const isNested = parts.length > 1;
    const folder = baseName(this.target.cwd);

    return h_flex()
      .h(42)
      .px(16)
      .gap(8)
      .flex_none()
      .items_center()
      .justify_between()
      .border_b(1)
      .border_color(alpha(t.foreground, "10"))
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .min_w(0)
          .when(isNested, (el) =>
            el.child(
              div()
                .id("pilot-back")
                .px(5)
                .py(2)
                .rounded(4)
                .cursor_pointer()
                .text_size(12)
                .text_color(t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => this.goBack(cx))
                .child("←"),
            ),
          )
          .child(
            div()
              .text_size(13)
              .font_semibold()
              .text_color(t.foreground)
              .truncate()
              .child(parts.join("  ›  ")),
          ),
      )
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .flex_none()
          .when(Boolean(this.target.machine), (el) =>
            el.child(
              div()
                .px(6)
                .py(2)
                .rounded(4)
                .bg(alpha(t.accent, "18"))
                .text_size(10)
                .font_medium()
                .text_color(t.accent)
                .child(this.target.machine),
            ),
          )
          .when(Boolean(folder), (el) =>
            el.child(
              h_flex()
                .gap(4)
                .items_center()
                .text_size(11)
                .text_color(t.dim)
                .child(svg(`${MOD}/icons/folder.svg`).size(12).flex_none().text_color(t.dim))
                .child(div().max_w(160).truncate().child(folder)),
            ),
          )
          .child(
            h_flex()
              .size(24)
              .flex_none()
              .items_center()
              .justify_center()
              .rounded(6)
              .bg(alpha(t.foreground, "0a"))
              .accessibility_label(agentMeta.label)
              .child(renderHarnessMark(this.target.program, this.target.agent, 15, t.muted)),
          ),
      );
  }

  renderMenuBody(t) {
    const rows = this.currentMenuRows();
    const lit = this.clampMenuIndex(rows);
    this.menuIndex = lit;

    return v_flex()
      .flex_1()
      .min_h(0)
      .px(10)
      .py(8)
      .gap(2)
      .overflow_y_scroll()
      .children(
        rows.map((row, idx) => {
          if (row.isSection) {
            return div()
              .px(8)
              .pt(idx === 0 ? 2 : 7)
              .pb(2)
              .text_size(10)
              .font_semibold()
              .text_color(t.dim)
              .child(row.title.toUpperCase());
          }
          const active = idx === lit;
          const hasSub = row.kind === "group" || row.kind === "picker" || row.kind === "sessions" || row.kind === "agents" || row.kind === "compaction-settings";
          return h_flex()
            .id(`menu-row-${this.groupStack.length}-${row.key}-${idx}`)
            .h(31)
            .px(8)
            .gap(10)
            .rounded(6)
            .items_center()
            .flex_none()
            .when(!row.disabled, (el) => el.cursor_pointer())
            .when(row.disabled, (el) => el.opacity(0.42))
            .when(active && !row.disabled, (el) => el.bg(t.selected))
            .on_hover((over, cx) => {
              if (over && !row.disabled && this.menuIndex !== idx) {
                this.menuIndex = idx;
                cx.notify();
              }
            })
            .on_click((_e, cx) => this.activateMenuItem(row, cx))
            .child(keycap(t, row.key, active))
            .child(
              div()
                .w(156)
                .flex_none()
                .truncate()
                .font_medium()
                .text_color(active ? t.foreground : alpha(t.foreground, "e6"))
                .child(row.label),
            )
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(12)
                .text_color(t.dim)
                .child(row.description ?? ""),
            )
            .when(hasSub, (el) =>
              el.child(svg(`${MOD}/icons/chevron-right.svg`).size(13).flex_none().text_color(active ? t.foreground : t.dim)),
            );
        }),
      );
  }

  renderCategoryBar(t) {
    const cats = categoriesForSkills(this.activeSkillPool());
    if (cats.length <= 2) return null;

    const zoom = Number(settings()?.zoom) || 1;
    const activeIdx = Math.max(0, cats.findIndex((c) => c.id === this.categoryId));
    const labels = cats.map((c) => shortCategory(c.label));
    const widths = cats.map((c, i) => {
      const measured = this.catWidths[c.id];
      return measured > 0 ? measured : Math.ceil(20 + labels[i].length * 6.8 + String(c.count).length * 6.4);
    });
    const { positions, maxLeft, left: autoLeft } = layoutStrip(widths, activeIdx, this.catViewportW, 6);
    const left = this.catManualLeft !== null ? Math.max(0, Math.min(this.catManualLeft, maxLeft)) : autoLeft;
    const canLeft = left > 1;
    const canRight = left < maxLeft - 1;
    const overflows = maxLeft > 1;

    const arrowBtn = (id, glyph, enabled, delta) =>
      div()
        .id(id)
        .w(20)
        .h(22)
        .flex()
        .flex_none()
        .items_center()
        .justify_center()
        .rounded(4)
        .text_size(13)
        .text_color(enabled ? t.muted : alpha(t.dim, "40"))
        .when(enabled, (el) =>
          el
            .cursor_pointer()
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .on_click((_e, cx) => {
              this.cycleCategory(delta, cx);
              this.input.focus();
            }),
        )
        .child(glyph);

    return h_flex()
      .h(34)
      .px(10)
      .gap(4)
      .flex_none()
      .items_center()
      .border_b(1)
      .border_color(alpha(t.foreground, "0d"))
      .when(overflows, (el) => el.child(arrowBtn("cat-prev", "‹", canLeft, -1)))
      .child(
        div()
          .id("cat-track")
          .flex_1()
          .min_w(0)
          .h_full()
          .relative()
          .overflow_hidden()
          .on_size_change((size, cx) => {
            const w = size.width / zoom;
            if (w > 0 && Math.abs(w - this.catViewportW) > 0.5) {
              this.catViewportW = w;
              cx.notify();
            }
          })
          .on_scroll_wheel((e, cx) => {
            if (maxLeft <= 0) return;
            cx.stop_propagation();
            const delta = Math.abs(e.delta.x) > Math.abs(e.delta.y) ? -e.delta.x : -e.delta.y;
            const next = Math.max(0, Math.min(left + delta / zoom, maxLeft));
            if (Math.abs(next - left) > 0.5) {
              this.catManualLeft = next;
              cx.notify();
            }
          })
          .children(
            cats.map((cat, i) => {
              const active = cat.id === this.categoryId;
              const pos = positions[i];
              return h_flex()
                .id(`cat-${cat.id}`)
                .absolute()
                .left(Math.round(pos.x - left))
                .top(5)
                .h(22)
                .px(8)
                .gap(4)
                .flex_none()
                .items_center()
                .whitespace_nowrap()
                .rounded(999)
                .cursor_pointer()
                .text_size(11)
                .font_medium()
                .when(active, (el) => el.bg(t.solid).text_color(t.solid_foreground))
                .when(!active, (el) =>
                  el
                    .bg(alpha(t.foreground, "0a"))
                    .text_color(t.muted)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground)),
                )
                .on_size_change((size, cx) => {
                  const w = size.width / zoom;
                  if (w > 0 && Math.abs(w - (this.catWidths[cat.id] ?? 0)) > 0.5) {
                    this.catWidths[cat.id] = w;
                    cx.notify();
                  }
                })
                .on_click((_e, cx) => {
                  this.categoryId = cat.id;
                  this.catManualLeft = null;
                  this.skillIndex = 0;
                  this.skillScrollTop = 0;
                  this.input.focus();
                  cx.notify();
                })
                .child(labels[i])
                .child(
                  div()
                    .text_size(10)
                    .text_color(active ? alpha(t.solid_foreground, "b8") : t.dim)
                    .child(String(cat.count)),
                );
            }),
          )
          .when(canLeft, (el) => el.child(renderEdgeFade(t.popover, "left")))
          .when(canRight, (el) => el.child(renderEdgeFade(t.popover, "right"))),
      )
      .when(overflows, (el) => el.child(arrowBtn("cat-next", "›", canRight, 1)));
  }

  renderSkillList(t, list) {
    if (this.loadingSkills && !list.length) {
      return v_flex().w(304).h(SKILL_LIST_H).flex_none().p(16).items_center().justify_center().text_color(t.dim).child("Scanning skills…");
    }
    if (this.skillError && !list.length) {
      return v_flex().w(304).h(SKILL_LIST_H).flex_none().p(16).text_size(12).text_color(t.blocked).child(this.skillError);
    }
    if (!list.length) {
      return v_flex().w(304).h(SKILL_LIST_H).flex_none().p(16).items_center().justify_center().text_color(t.dim).child("No matching skills");
    }

    const total = list.length;
    const maxTop = Math.max(0, total * SKILL_ROW_H - SKILL_LIST_H);
    const top = Math.max(0, Math.min(this.skillScrollTop, maxTop));
    this.skillScrollTop = top;
    const first = Math.floor(top / SKILL_ROW_H);
    const end = Math.min(total, Math.ceil((top + SKILL_LIST_H) / SKILL_ROW_H));
    const rows = [];

    for (let i = first; i < end; i++) {
      const sk = list[i];
      const active = i === this.skillIndex;
      const usage = this.skillUsageFor(sk.name);
      let rowStat = "";
      let rowStatBright = false;
      if (this.skillSort === "recent" && usage.lastUsedAt > 0) {
        rowStat = formatRelativeAge(usage.lastUsedAt);
        rowStatBright = usage.harnessCount > 0;
      } else if (usage.harnessCount > 0) {
        rowStat = `${usage.harnessCount}×`;
        rowStatBright = true;
      } else if (usage.total > 0 && this.skillSort === "uses") {
        rowStat = `${usage.total}×`;
      }

      rows.push(
        h_flex()
          .id(`skill-row-${sk.name}`)
          .absolute()
          .left(6)
          .right(6)
          .top(i * SKILL_ROW_H - top)
          .h(SKILL_ROW_H - 2)
          .px(10)
          .gap(6)
          .rounded(6)
          .items_center()
          .cursor_pointer()
          .when(active, (el) => el.bg(t.selected))
          .on_hover((over, cx) => {
            if (over && this.skillIndex !== i) {
              this.skillIndex = i;
              cx.notify();
            }
          })
          .on_click((_e, cx) => {
            this.skillIndex = i;
            if (this.showSkillInfo) {
              this.showSkillInfo = false;
              cx.notify();
              return;
            }
            this.pickCurrentSkill("detail", cx);
          })
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(12.5)
              .when(active, (el) => el.font_medium().text_color(t.foreground))
              .when(!active, (el) => el.text_color(alpha(t.foreground, "d8")))
              .child(sk.name),
          )
          .when(sk.scope === "project", (el) =>
            el.child(
              div()
                .px(5)
                .py(1)
                .flex_none()
                .rounded(4)
                .bg(alpha(t.accent, "20"))
                .text_size(9.5)
                .font_semibold()
                .text_color(t.accent)
                .child("local"),
            ),
          )
          .when(Boolean(sk.userOnly), (el) =>
            el.child(
              div()
                .px(4)
                .py(1)
                .flex_none()
                .rounded(4)
                .bg(alpha(t.foreground, "0c"))
                .text_size(9.5)
                .font_medium()
                .text_color(t.muted)
                .child("user"),
            ),
          )
          .when(Boolean(rowStat), (el) =>
            el.child(
              mono(
                div()
                  .flex_none()
                  .text_size(10.5)
                  .text_color(rowStatBright ? (active ? t.foreground : t.muted) : t.dim)
                  .child(rowStat),
              ),
            ),
          ),
      );
    }

    return div()
      .id("skill-list")
      .w(304)
      .h(SKILL_LIST_H)
      .flex_none()
      .relative()
      .overflow_hidden()
      .on_scroll_wheel((e, cx) => {
        cx.stop_propagation();
        const zoom = Number(settings()?.zoom) || 1;
        const next = Math.max(0, Math.min(this.skillScrollTop - e.delta.y / zoom, maxTop));
        if (next !== this.skillScrollTop) {
          this.skillScrollTop = next;
          cx.notify();
        }
      })
      .children(rows);
  }

  renderStatCell(t, label, value, sub = "", valueColor = null) {
    return v_flex()
      .flex_1()
      .min_w(0)
      .gap(2)
      .child(
        div()
          .text_size(10)
          .text_color(t.dim)
          .child(label),
      )
      .child(
        h_flex()
          .gap(5)
          .items_baseline()
          .min_w(0)
          .child(
            div()
              .flex_none()
              .text_size(13)
              .font_medium()
              .text_color(valueColor ?? t.foreground)
              .child(value),
          )
          .when(Boolean(sub), (el) =>
            el.child(
              div()
                .min_w(0)
                .truncate()
                .text_size(10.5)
                .text_color(t.dim)
                .child(sub),
            ),
          ),
      );
  }

  formatLastUsed(ts) {
    if (ts > 0) {
      const age = formatRelativeAge(ts);
      return age === "now" ? "Just now" : `${age} ago`;
    }
    return this.indexingSkillUsage ? "Indexing…" : "Never";
  }

  renderSkillMetaRow(t, skill, detailed = false) {
    const usage = this.skillUsageFor(skill.name);
    const harnessLabel = AGENTS[this.target.agent]?.label ?? "this harness";
    const isRealHarness = this.target.agent && this.target.agent !== "shell";

    let summary = "";
    if (usage.total > 0) {
      const parts = [
        `${usage.total}× total`,
        `${usage.userTotal} user`,
        `${usage.agentTotal} agent`,
        `last ${this.formatLastUsed(usage.lastUsedAt).toLowerCase()}`,
      ];
      summary = parts.join(" · ");
    } else if (this.indexingSkillUsage) {
      summary = "Indexing usage…";
    } else {
      summary = isRealHarness ? `0× in ${harnessLabel}` : "Not activated yet";
    }

    return h_flex()
      .gap(6)
      .items_center()
      .min_w(0)
      .child(
        div()
          .px(6)
          .py(1)
          .flex_none()
          .rounded(4)
          .bg(skill.userOnly ? alpha(t.accent, "1a") : alpha(t.foreground, "0c"))
          .text_size(10)
          .font_medium()
          .text_color(skill.userOnly ? t.accent : t.muted)
          .child(skill.userOnly ? "User only" : "Agent + user"),
      )
      .when(detailed && usage.breakdown.length > 0, (el) =>
        el.child(
          h_flex()
            .gap(8)
            .items_center()
            .flex_none()
            .children(
              usage.breakdown.slice(0, 4).map((b) =>
                h_flex()
                  .gap(3)
                  .items_center()
                  .flex_none()
                  .child(renderHarnessMark(null, b.id, 11, t.muted))
                  .child(mono(div().text_size(10.5).text_color(t.muted).child(`${b.count}×`))),
              ),
            ),
        ),
      )
      .child(
        div()
          .min_w(0)
          .truncate()
          .text_size(11)
          .text_color(usage.total > 0 ? t.muted : t.dim)
          .child(summary),
      );
  }

  renderSkillInfoPanel(t) {
    const agentId = this.target.agent || "shell";
    const harnessLabel = AGENTS[agentId]?.label ?? "this harness";
    const shortCwd = this.target.cwd ? this.target.cwd.replace(/^\/Users\/[^/]+/, "~") : "";
    const dirs = adapterFor(agentId).skillDirs("~", shortCwd);
    const projectDirs = shortCwd ? dirs.filter((d) => d.startsWith(shortCwd)) : [];
    const globalDirs = dirs.filter((d) => !shortCwd || !d.startsWith(shortCwd));

    const section = (title, body, extra = null) =>
      v_flex()
        .flex_none()
        .gap(4)
        .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child(title))
        .child(div().text_size(11.5).line_height("17px").text_color(t.muted).child(body))
        .when(Boolean(extra), (el) => el.child(extra));

    const pathGroup = (tag, list) =>
      h_flex()
        .gap(6)
        .items_start()
        .child(div().w(44).flex_none().text_size(10).text_color(t.dim).child(tag))
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .gap(2)
            .children(
              list.map((p) =>
                mono(div().min_w(0).truncate().text_size(10.5).text_color(t.muted).child(p)),
              ),
            ),
        );

    return v_flex()
      .flex_1()
      .min_w(0)
      .h(SKILL_LIST_H)
      .px(16)
      .py(12)
      .gap(10)
      .overflow_hidden()
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .justify_between()
          .gap(8)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(svg(`${MOD}/icons/info.svg`).size(14).flex_none().text_color(t.accent))
              .child(div().text_size(14).font_semibold().text_color(t.foreground).child("About skills & stats")),
          )
          .child(
            div()
              .id("skill-info-close")
              .px(7)
              .py(2)
              .flex_none()
              .rounded(5)
              .bg(t.raised)
              .border_1()
              .border_color(t.input)
              .cursor_pointer()
              .text_size(10.5)
              .font_medium()
              .text_color(t.foreground)
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.showSkillInfo = false;
                this.input.focus();
                cx.notify();
              })
              .child("Done"),
          ),
      )
      .child(
        v_flex()
          .id("skill-info-scroll")
          .flex_1()
          .min_h(0)
          .gap(12)
          .pr(2)
          .overflow_y_scrollbar()
          .child(
            section(
              `Where ${harnessLabel} skills come from`,
              "Scanned directly from SKILL.md files on disk, not a harness API. Project skills override global skills with the same name.",
              v_flex()
                .flex_none()
                .mt(2)
                .p(8)
                .gap(5)
                .rounded(7)
                .bg(alpha(t.foreground, "04"))
                .border_1()
                .border_color(alpha(t.foreground, "0c"))
                .when(projectDirs.length > 0, (el) => el.child(pathGroup("Project", projectDirs)))
                .when(globalDirs.length > 0, (el) => el.child(pathGroup("Global", globalDirs))),
            ),
          )
          .child(
            section(
              "User only vs Agent + user",
              "Read from disable-model-invocation: true in each skill's YAML frontmatter.",
            ),
          )
          .child(
            section(
              "Activation counts & last used",
              "Parsed incrementally from local session logs across all 6 harnesses. Counts unique sessions per skill: User = explicit prompt triggers (/skill, $skill), Agent = SKILL.md reads or skill tool calls.",
            ),
          ),
      )
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .justify_between()
          .gap(8)
          .pt(6)
          .border_t(1)
          .border_color(alpha(t.foreground, "0c"))
          .child(mono(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child("~/.cache/pilot/sessions.sqlite")))
          .child(
            div()
              .id("skill-info-docs-btn")
              .px(8)
              .py(3)
              .flex_none()
              .rounded(5)
              .bg(t.raised)
              .border_1()
              .border_color(t.input)
              .cursor_pointer()
              .text_size(11)
              .font_medium()
              .text_color(t.foreground)
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                exec("open", [SKILL_STATS_DOCS_URL]);
              })
              .child("Read docs ↗"),
          ),
      );
  }

  renderSkillDetail(t, skill) {
    if (!skill) {
      return v_flex()
        .flex_1()
        .min_w(0)
        .p(16)
        .items_center()
        .justify_center()
        .text_size(12)
        .text_color(t.dim)
        .child("Select a skill to inspect");
    }

    const shortPath = skill.path.replace(/^\/Users\/[^/]+/, "~");
    const usage = this.skillUsageFor(skill.name);
    const isRealHarness = Boolean(this.target.agent && this.target.agent !== "shell");
    const harnessLabel = AGENTS[this.target.agent]?.label ?? "Harness";
    const activeLastTs = isRealHarness && usage.harnessLastUsedAt > 0 ? usage.harnessLastUsedAt : usage.lastUsedAt;
    const lastUsedSub = isRealHarness && usage.harnessLastUsedAt > 0 && usage.lastUsedAt > usage.harnessLastUsedAt
      ? `(${formatRelativeAge(usage.lastUsedAt)} overall)`
      : "";
    const userSub = isRealHarness && usage.harnessCount > 0 && usage.total !== usage.harnessCount
      ? `${usage.harnessUser} in ${harnessLabel}`
      : "";
    const agentSub = isRealHarness && usage.harnessCount > 0 && usage.total !== usage.harnessCount
      ? `${usage.harnessAgent} in ${harnessLabel}`
      : "";

    return v_flex()
      .flex_1()
      .min_w(0)
      .h(SKILL_LIST_H)
      .px(16)
      .py(12)
      .gap(10)
      .overflow_hidden()
      .child(
        h_flex()
          .flex_none()
          .gap(8)
          .items_center()
          .justify_between()
          .min_w(0)
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .min_w(0)
              .child(
                div()
                  .min_w(0)
                  .truncate()
                  .text_size(15.5)
                  .font_semibold()
                  .text_color(t.foreground)
                  .child(skill.name),
              )
              .when(skill.scope === "project", (el) =>
                el.child(
                  div()
                    .px(5)
                    .py(1)
                    .flex_none()
                    .rounded(4)
                    .bg(alpha(t.accent, "20"))
                    .text_size(9.5)
                    .font_semibold()
                    .text_color(t.accent)
                    .child("local"),
                ),
              ),
          )
          .when(Boolean(skill.categoryLabel), (el) =>
            el.child(
              div()
                .flex_none()
                .text_size(10.5)
                .text_color(t.dim)
                .child(skill.categoryLabel),
            ),
          ),
      )
      .child(
        v_flex()
          .id(`skill-inspector-scroll-${skill.name}`)
          .flex_1()
          .min_h(0)
          .gap(10)
          .pr(2)
          .overflow_y_scrollbar()
          .when(Boolean(skill.description), (el) =>
            el.child(
              div()
                .flex_none()
                .text_size(12.5)
                .line_height("18px")
                .text_color(t.muted)
                .child(skill.description),
            ),
          )
          .child(
            v_flex()
              .flex_none()
              .p(12)
              .gap(10)
              .rounded(10)
              .bg(alpha(t.foreground, "04"))
              .border_1()
              .border_color(alpha(t.foreground, "0e"))
              .child(
                h_flex()
                  .gap(12)
                  .child(
                    v_flex()
                      .flex_1()
                      .min_w(0)
                      .gap(3)
                      .child(div().text_size(10).text_color(t.dim).child("Invocation"))
                      .child(
                        h_flex()
                          .child(
                            div()
                              .px(6)
                              .py(1)
                              .flex_none()
                              .rounded(4)
                              .bg(skill.userOnly ? alpha(t.accent, "1c") : alpha(t.foreground, "0c"))
                              .text_size(10.5)
                              .font_medium()
                              .text_color(skill.userOnly ? t.accent : t.foreground)
                              .child(skill.userOnly ? "User only" : "Agent + user"),
                          ),
                      ),
                  )
                  .child(
                    this.renderStatCell(
                      t,
                      "Last used",
                      this.formatLastUsed(activeLastTs),
                      lastUsedSub,
                      activeLastTs > 0 ? t.foreground : t.dim,
                    ),
                  ),
              )
              .child(
                h_flex()
                  .gap(12)
                  .child(
                    this.renderStatCell(
                      t,
                      isRealHarness ? `Uses in ${harnessLabel}` : "Uses",
                      `${usage.harnessCount}×`,
                      isRealHarness && usage.total > usage.harnessCount ? `of ${usage.total}× total` : "",
                      usage.harnessCount > 0 ? t.foreground : t.dim,
                    ),
                  )
                  .child(
                    this.renderStatCell(
                      t,
                      "Total uses",
                      `${usage.total}×`,
                      usage.breakdown.length > 1 ? `across ${usage.breakdown.length} harnesses` : "",
                      usage.total > 0 ? t.foreground : t.dim,
                    ),
                  ),
              )
              .child(
                h_flex()
                  .gap(12)
                  .child(
                    this.renderStatCell(
                      t,
                      "User invocations",
                      `${usage.userTotal}×`,
                      userSub,
                      usage.userTotal > 0 ? t.foreground : t.dim,
                    ),
                  )
                  .child(
                    this.renderStatCell(
                      t,
                      "Agent invocations",
                      `${usage.agentTotal}×`,
                      agentSub,
                      usage.agentTotal > 0 ? t.foreground : t.dim,
                    ),
                  ),
              )
              .when(usage.breakdown.length > 0, (el) =>
                el
                  .child(div().h(1).w_full().bg(alpha(t.foreground, "0c")))
                  .child(
                    h_flex()
                      .gap(10)
                      .items_center()
                      .children(
                        usage.breakdown.slice(0, 5).map((b) =>
                          h_flex()
                            .gap(4)
                            .items_center()
                            .flex_none()
                            .child(renderHarnessMark(null, b.id, 12, b.id === this.target.agent ? t.foreground : t.muted))
                            .child(
                              div()
                                .text_size(11)
                                .text_color(b.id === this.target.agent ? t.foreground : t.muted)
                                .child(`${b.label}`),
                            )
                            .child(
                              mono(
                                div()
                                  .text_size(10.5)
                                  .text_color(t.dim)
                                  .child(`${b.count}×`),
                              ),
                            ),
                        ),
                      ),
                  ),
              ),
          ),
      )
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .justify_between()
          .gap(8)
          .pt(6)
          .border_t(1)
          .border_color(alpha(t.foreground, "0c"))
          .child(mono(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(shortPath)))
          .child(
            h_flex()
              .gap(6)
              .flex_none()
              .items_center()
              .child(
                div()
                  .id("read-skill-btn")
                  .px(8)
                  .py(3)
                  .flex_none()
                  .rounded(5)
                  .bg(t.solid)
                  .cursor_pointer()
                  .text_size(11)
                  .font_medium()
                  .text_color(t.solid_foreground)
                  .hover((s) => s.opacity(0.88))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.enterSkillDetail(skill, cx);
                  })
                  .child("Read"),
              )
              .child(
                div()
                  .id("edit-skill-btn")
                  .px(7)
                  .py(3)
                  .flex_none()
                  .rounded(5)
                  .bg(t.raised)
                  .border_1()
                  .border_color(t.input)
                  .cursor_pointer()
                  .text_size(11)
                  .font_medium()
                  .text_color(t.foreground)
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.openInEditor(skill);
                  })
                  .child("Edit"),
              )
              .child(
                div()
                  .id("open-skill-btn")
                  .px(7)
                  .py(3)
                  .flex_none()
                  .rounded(5)
                  .bg(t.raised)
                  .border_1()
                  .border_color(t.input)
                  .cursor_pointer()
                  .text_size(11)
                  .font_medium()
                  .text_color(t.foreground)
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.openInFiles(skill.path);
                  })
                  .child("Open"),
              ),
          ),
      );
  }

  renderSkillDetailView(t) {
    const skill = this.detailSkill;
    if (!skill) return v_flex().flex_1().min_h(0);

    const shortPath = skill.path.replace(/^\/Users\/[^/]+/, "~");
    const blocks = this.detailBlocks;

    return v_flex()
      .id("pilot-skill-detail")
      .h(DETAIL_VIEW_H)
      .w_full()
      .flex_none()
      .overflow_hidden()
      .track_focus(this.detailFocus)
      .key_context("PilotDetail")
      .on_action("pilot_back", (_e, cx) => {
        cx.stop_propagation();
        this.goBack(cx);
      })
      .on_key_down((e, cx) => this.handleSkillDetailKey(e, cx))
      .child(
        h_flex()
          .flex_none()
          .px(18)
          .py(10)
          .gap(12)
          .items_center()
          .justify_between()
          .border_b(1)
          .border_color(alpha(t.foreground, "10"))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(4)
              .child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .min_w(0)
                  .child(
                    div()
                      .min_w(0)
                      .truncate()
                      .text_size(15.5)
                      .font_semibold()
                      .text_color(t.foreground)
                      .child(skill.name),
                  )
                  .when(skill.scope === "project", (el) =>
                    el.child(
                      div()
                        .px(5)
                        .py(1)
                        .flex_none()
                        .rounded(4)
                        .bg(alpha(t.accent, "20"))
                        .text_size(9.5)
                        .font_semibold()
                        .text_color(t.accent)
                        .child("local"),
                    ),
                  ),
              )
              .child(this.renderSkillMetaRow(t, skill, true)),
          )
          .child(
            h_flex()
              .gap(6)
              .flex_none()
              .items_center()
              .child(
                div()
                  .id("detail-insert-btn")
                  .px(9)
                  .py(4)
                  .flex_none()
                  .rounded(5)
                  .bg(t.solid)
                  .cursor_pointer()
                  .text_size(11.5)
                  .font_medium()
                  .text_color(t.solid_foreground)
                  .hover((s) => s.opacity(0.88))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.insertSkill(skill, cx);
                  })
                  .child("Insert"),
              )
              .child(
                div()
                  .id("detail-send-btn")
                  .px(8)
                  .py(4)
                  .flex_none()
                  .rounded(5)
                  .bg(t.raised)
                  .border_1()
                  .border_color(t.input)
                  .cursor_pointer()
                  .text_size(11.5)
                  .font_medium()
                  .text_color(t.foreground)
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.sendSkill(skill);
                  })
                  .child("Send"),
              )
              .child(
                div()
                  .id("detail-edit-btn")
                  .px(8)
                  .py(4)
                  .flex_none()
                  .rounded(5)
                  .bg(t.raised)
                  .border_1()
                  .border_color(t.input)
                  .cursor_pointer()
                  .text_size(11.5)
                  .font_medium()
                  .text_color(t.foreground)
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.openInEditor(skill);
                  })
                  .child("Edit"),
              )
              .child(
                div()
                  .id("detail-open-btn")
                  .px(8)
                  .py(4)
                  .flex_none()
                  .rounded(5)
                  .bg(t.raised)
                  .border_1()
                  .border_color(t.input)
                  .cursor_pointer()
                  .text_size(11.5)
                  .font_medium()
                  .text_color(t.foreground)
                  .hover((s) => s.bg(t.hover))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.openInFiles(skill.path);
                  })
                  .child("Open"),
              ),
          ),
      )
      .child(
        v_flex()
          .id(`skill-detail-scroll-${skill.name}`)
          .flex_1()
          .w_full()
          .min_h(0)
          .overflow_y_scrollbar()
          .track_scroll(this.detailScroll)
          .px(18)
          .py(14)
          .gap(12)
          .when(Boolean(skill.description), (el) =>
            el.child(
              v_flex()
                .id(`skill-detail-desc-${skill.name}-${this.detailRev}`)
                .flex_none()
                .w_full()
                .min_w(0)
                .pb(12)
                .border_b(1)
                .border_color(alpha(t.foreground, "10"))
                .child(
                  div()
                    .w_full()
                    .text_size(13)
                    .line_height("20px")
                    .text_color(t.muted)
                    .child(skill.description),
                ),
            ),
          )
          .when(this.detailLoading && !blocks.length, (el) =>
            el.child(div().flex_none().text_size(12.5).text_color(t.dim).child("Loading skill…")),
          )
          .when(!this.detailLoading && !blocks.length, (el) =>
            el.child(div().flex_none().text_size(12.5).text_color(t.dim).child("No content in SKILL.md.")),
          )
          .when(blocks.length > 0, (el) =>
            el.children(
              // The text takes focus itself, so Cmd+C can copy a selection. Keep the root from taking it back.
              blocks.map((block, i) =>
                onAnyPress(div())
                  .id(`skill-detail-block-${skill.name}-${this.detailRev}-${i}`)
                  .flex_none()
                  .w_full()
                  .min_w(0)
                  .child(
                    TextView.markdown(`skill-detail-md-${skill.name}-${this.detailRev}-${i}`, block)
                      .selectable(true)
                      .scrollable(false)
                      .raw_html(false)
                      .text_size(13),
                  ),
              ),
            ),
          ),
      )
      .child(
        h_flex()
          .flex_none()
          .px(18)
          .py(6)
          .border_t(1)
          .border_color(alpha(t.foreground, "0c"))
          .child(mono(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(shortPath))),
      );
  }

  renderPickerBody(t) {
    const list = this.filteredSkills();
    if (this.skillIndex >= list.length) this.skillIndex = Math.max(0, list.length - 1);
    const activeSkill = list[this.skillIndex] ?? null;
    const catBar = this.renderCategoryBar(t);
    const activeSort = SKILL_SORTS.find((s) => s.id === this.skillSort) ?? SKILL_SORTS[0];

    return v_flex()
      .flex_1()
      .min_h(0)
      .key_context("PilotSearch")
      .on_action("pilot_skill_edit", (_e, cx) => {
        cx.stop_propagation();
        this.editCurrentSkill(cx);
      })
      .on_action("pilot_sort_next", (_e, cx) => {
        cx.stop_propagation();
        this.cycleSkillSort(cx);
      })
      .on_action("pilot_toggle_user_only", (_e, cx) => {
        cx.stop_propagation();
        this.toggleSkillUserOnly(cx);
      })
      .on_action("pilot_back", (_e, cx) => {
        cx.stop_propagation();
        this.goBack(cx);
      })
      .on_key_down((e, cx) => this.handlePickerKey(e, cx))
      .child(
        h_flex()
          .h(40)
          .px(14)
          .gap(8)
          .flex_none()
          .items_center()
          .border_b(1)
          .border_color(alpha(t.foreground, "10"))
          .child(svg(`${MOD}/icons/search.svg`).size(15).flex_none().text_color(t.dim))
          .child(Input.new(this.input).flex_1().h_full().text_size(13).text_color(t.foreground))
          .child(
            h_flex()
              .id("skill-sort-pill")
              .h(22)
              .w(104)
              .px(8)
              .gap(4)
              .flex_none()
              .items_center()
              .justify_center()
              .rounded(5)
              .bg(alpha(t.foreground, "0a"))
              .border_1()
              .border_color(alpha(t.foreground, "12"))
              .cursor_pointer()
              .text_size(10.5)
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.cycleSkillSort(cx);
                this.input.focus();
              })
              .child(div().flex_none().text_color(t.dim).child("Sort:"))
              .child(div().flex_none().font_medium().text_color(t.foreground).child(activeSort.label)),
          )
          .child(
            h_flex()
              .id("skill-user-only-pill")
              .h(22)
              .px(8)
              .gap(5)
              .flex_none()
              .items_center()
              .rounded(5)
              .border_1()
              .cursor_pointer()
              .text_size(10.5)
              .font_medium()
              .when(this.skillUserOnly, (el) =>
                el
                  .bg(alpha(t.accent, "22"))
                  .border_color(alpha(t.accent, "55"))
                  .text_color(t.accent),
              )
              .when(!this.skillUserOnly, (el) =>
                el
                  .bg(alpha(t.foreground, "0a"))
                  .border_color(alpha(t.foreground, "12"))
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground)),
              )
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.toggleSkillUserOnly(cx);
                this.input.focus();
              })
              .child(
                div()
                  .size(6)
                  .flex_none()
                  .rounded_full()
                  .bg(this.skillUserOnly ? t.accent : alpha(t.dim, "80")),
              )
              .child("User only"),
          )
          .child(
            h_flex()
              .id("skill-info-btn")
              .size(22)
              .flex_none()
              .items_center()
              .justify_center()
              .rounded(5)
              .border_1()
              .cursor_pointer()
              .accessibility_label("How skills and stats are collected")
              .when(this.showSkillInfo, (el) =>
                el
                  .bg(alpha(t.accent, "22"))
                  .border_color(alpha(t.accent, "55"))
                  .text_color(t.accent),
              )
              .when(!this.showSkillInfo, (el) =>
                el
                  .bg(alpha(t.foreground, "0a"))
                  .border_color(alpha(t.foreground, "12"))
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground)),
              )
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.showSkillInfo = !this.showSkillInfo;
                this.input.focus();
                cx.notify();
              })
              .child(svg(`${MOD}/icons/info.svg`).size(12.5).flex_none()),
          ),
      )
      .when(Boolean(catBar), (el) => el.child(catBar))
      .child(
        h_flex()
          .flex_1()
          .min_h(0)
          .py(4)
          .child(this.renderSkillList(t, list))
          .child(div().w(1).h_full().flex_none().bg(alpha(t.foreground, "10")))
          .child(this.showSkillInfo ? this.renderSkillInfoPanel(t) : this.renderSkillDetail(t, activeSkill)),
      );
  }

  renderInlineHighlights(t, text, { size = 12.5, lineHeight = "18px", color = null, weight = "normal", wrap = false } = {}) {
    const segs = splitHighlightSegments(text || "");
    const baseColor = color ?? alpha(t.foreground, "e0");
    return h_flex()
      .when(wrap, (el) => el.flex_wrap())
      .items_center()
      .min_w(0)
      .when(!wrap, (el) => el.overflow_hidden())
      .text_size(size)
      .line_height(lineHeight)
      .children(
        segs.map((seg) =>
          seg.hit
            ? div()
                .px(3)
                .rounded(3)
                .bg(alpha(t.accent, "26"))
                .font_semibold()
                .text_color(t.accent)
                .child(seg.text)
            : div()
                .when(weight === "semibold", (el) => el.font_semibold())
                .when(weight === "medium", (el) => el.font_medium())
                .text_color(baseColor)
                .child(seg.text),
        ),
      );
  }

  renderHighlightedExcerpt(t, snippet) {
    return this.renderInlineHighlights(t, snippet, {
      size: 12,
      lineHeight: "17px",
      color: alpha(t.foreground, "cc"),
      wrap: true,
    });
  }

  renderSortToggle(t) {
    const dimmed = this.sessionQuery.trim().length < 2;
    const items = [
      { id: "best", label: "Best match" },
      { id: "newest", label: "Newest" },
    ];
    return h_flex()
      .p(2)
      .gap(2)
      .flex_none()
      .items_center()
      .rounded(7)
      .bg(alpha(t.foreground, "0a"))
      .when(dimmed, (el) => el.opacity(0.55))
      .children(
        items.map((opt) => {
          const active = this.sessionSort === opt.id;
          return div()
            .id(`sess-sort-${opt.id}`)
            .px(8)
            .py(3)
            .rounded(5)
            .cursor_pointer()
            .text_size(11)
            .font_medium()
            .when(active, (el) => el.bg(t.raised).text_color(t.foreground))
            .when(!active, (el) => el.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
            .on_click((_e, cx) => {
              cx.stop_propagation();
              if (this.sessionSort !== opt.id) {
                this.sessionSort = opt.id;
                if (this.sessionQuery.trim().length >= 2) this.scheduleSessionSearch(cx);
                cx.notify();
              }
              this.sessionInput.focus();
            })
            .child(opt.label);
        }),
      );
  }

  renderSessionFilterChips(t) {
    const labels = filterChipLabels(this.sessionFilters);
    const f = this.sessionFilters;
    const hasAny = hasActiveFilters(f);
    const isQuery = this.sessionQuery.trim().length >= 2;
    const totalMatched = isQuery
      ? (this.sessionSearchMeta?.totalSessionsMatched ?? (this.sessionSearchResults?.sessions?.length || 0))
      : this.sessions.length;
    const relaxed = isQuery && this.sessionSearchMeta?.relaxedFrom === "and";

    const statusText = this.searchingSessions
      ? "searching…"
      : isQuery
        ? `${totalMatched} match${totalMatched === 1 ? "" : "es"}${this.indexingSessions ? " · indexing…" : ""}`
        : `${this.sessions.length}${this.indexingSessions ? " · indexing…" : ""}`;

    const chip = (id, label, active, section, clearKind, agentId = null) =>
      h_flex()
        .id(`sess-chip-${id}`)
        .h(22)
        .px(8)
        .gap(5)
        .flex_none()
        .items_center()
        .rounded(999)
        .cursor_pointer()
        .text_size(11)
        .font_medium()
        .when(active, (el) => el.bg(alpha(t.accent, "22")).text_color(t.accent))
        .when(!active, (el) => el.bg(alpha(t.foreground, "0a")).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.toggleSessionFiltersMode(cx, section);
        })
        .when(Boolean(agentId), (el) => el.child(renderHarnessMark(null, agentId, 12, t.accent)))
        .child(label)
        .when(!active, (el) => el.child(div().text_size(10).text_color(t.dim).child("▾")))
        .when(active, (el) =>
          el.child(
            div()
              .id(`sess-chip-clear-${id}`)
              .pl(2)
              .text_size(11.5)
              .text_color(t.accent)
              .hover((s) => s.text_color(t.foreground))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.sessionFilters = nextFilterState(this.sessionFilters, clearKind, null);
                this.refreshSessionsAfterFilterChange(cx);
              })
              .child("×"),
          ),
        );

    return h_flex()
      .h(34)
      .px(14)
      .gap(6)
      .flex_none()
      .items_center()
      .justify_between()
      .border_b(1)
      .border_color(alpha(t.foreground, "0d"))
      .child(
        h_flex()
          .gap(6)
          .items_center()
          .min_w(0)
          .child(chip("agent", labels.agent, Boolean(f.agent), "agent", "agent", f.agent))
          .child(chip("project", labels.project, Boolean(f.project || f.cwd), "project", f.cwd ? "cwd" : "project"))
          .child(chip("days", labels.days, Boolean(f.days), "days", "days"))
          .when(hasAny, (el) =>
            el.child(
              div()
                .id("sess-chip-clear-all")
                .h(22)
                .px(7)
                .flex()
                .items_center()
                .rounded(999)
                .cursor_pointer()
                .text_size(11)
                .text_color(t.dim)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  this.clearSessionFiltersOrQuery(cx);
                })
                .child("Clear"),
            ),
          ),
      )
      .child(
        h_flex()
          .gap(6)
          .flex_none()
          .items_center()
          .when(relaxed, (el) =>
            el.child(
              div()
                .px(6)
                .py(1)
                .rounded(4)
                .bg(alpha(t.foreground, "0c"))
                .text_size(10)
                .text_color(t.dim)
                .child("OR fallback"),
            ),
          )
          .child(div().text_size(11).text_color(t.dim).child(statusText)),
      );
  }

  renderSessionResultsList(t) {
    const rows = this.currentSessionRows();
    const isQuery = this.sessionQuery.trim().length >= 2;

    if ((this.loadingSessions || this.searchingSessions) && !rows.length) {
      return v_flex()
        .w_full()
        .flex_none()
        .h(SESSION_BODY_H)
        .p(20)
        .items_center()
        .justify_center()
        .text_size(12.5)
        .text_color(t.dim)
        .child(this.searchingSessions ? "Searching transcripts…" : "Loading sessions…");
    }

    if (this.sessionError && !rows.length) {
      return v_flex()
        .w_full()
        .flex_none()
        .h(SESSION_BODY_H)
        .p(20)
        .items_center()
        .justify_center()
        .text_size(12)
        .text_color(t.blocked)
        .child(this.sessionError);
    }

    if (!rows.length) {
      return v_flex()
        .w_full()
        .flex_none()
        .h(SESSION_BODY_H)
        .p(24)
        .gap(8)
        .items_center()
        .justify_center()
        .child(
          div()
            .text_size(13)
            .font_medium()
            .text_color(t.muted)
            .child(isQuery ? `No matches for "${this.sessionQuery.trim()}"` : "No recent sessions"),
        )
        .child(
          div()
            .text_size(11.5)
            .text_color(t.dim)
            .child('Try "exact phrase", agent:pi, project:name, days:7, or Tab for filters'),
        );
    }

    if (this.sessionIndex < 0 || this.sessionIndex >= rows.length || rows[this.sessionIndex]?.kind === "header") {
      this.sessionIndex = firstSelectable(rows);
    }

    const { offsets, totalH } = this.sessionRowMetrics(rows);
    const maxTop = Math.max(0, totalH - SESSION_BODY_H);
    const top = Math.max(0, Math.min(this.sessionScrollTop, maxTop));
    this.sessionScrollTop = top;
    const now = Date.now();
    const rendered = [];

    for (let i = 0; i < rows.length; i++) {
      const m = offsets[i];
      if (m.top + m.h < top - 4 || m.top > top + SESSION_BODY_H + 4) continue;
      const row = rows[i];
      const active = i === this.sessionIndex;

      if (row.kind === "header") {
        rendered.push(
          h_flex()
            .id(`sess-hdr-${i}-${row.label}`)
            .absolute()
            .left(14)
            .right(14)
            .top(m.top - top)
            .h(m.h)
            .items_center()
            .justify_between()
            .child(
              div()
                .text_size(10.5)
                .font_semibold()
                .text_color(t.dim)
                .child(row.label),
            )
            .when(Boolean(row.clearable), (el) =>
              el.child(
                div()
                  .id("sess-clear-recent-searches")
                  .px(4)
                  .py(1)
                  .rounded(4)
                  .cursor_pointer()
                  .text_size(11)
                  .text_color(t.dim)
                  .hover((s) => s.text_color(t.foreground))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.persistRecentSearches([], cx);
                    this.sessionIndex = firstSelectable(this.currentSessionRows());
                    cx.notify();
                  })
                  .child("Clear"),
              ),
            ),
        );
        continue;
      }

      if (row.kind === "recent-search") {
        rendered.push(
          h_flex()
            .id(`sess-recent-q-${i}`)
            .absolute()
            .left(8)
            .right(8)
            .top(m.top - top)
            .h(m.h - 2)
            .px(10)
            .gap(8)
            .items_center()
            .rounded(7)
            .cursor_pointer()
            .when(active, (el) => el.bg(t.selected))
            .on_hover((over, cx) => {
              if (over && this.sessionIndex !== i) {
                this.sessionIndex = i;
                cx.notify();
              }
            })
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.applyRecentSearch(row.query, cx);
            })
            .child(svg(`${MOD}/icons/search.svg`).size(12.5).flex_none().text_color(t.dim))
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(12.5)
                .text_color(active ? t.foreground : alpha(t.foreground, "cc"))
                .child(row.query),
            ),
        );
        continue;
      }

      if (row.kind === "session") {
        const s = row.item;
        const age = formatRelativeAge(s.updatedAt, now);
        const subParts = isQuery
          ? [s.project || baseName(s.cwd), s.branch, AGENTS[s.agent]?.label ?? s.agent].filter(Boolean)
          : [
              s.project || baseName(s.cwd),
              s.branch,
              s.model,
              s.messageCount ? `${s.messageCount} msgs` : s.meta,
            ].filter(Boolean);
        const titleDisplay = isQuery && s.titleSnippet ? s.titleSnippet : s.title;

        rendered.push(
          v_flex()
            .id(`sess-item-${i}-${s.agent}-${s.id}`)
            .absolute()
            .left(8)
            .right(8)
            .top(m.top - top)
            .h(m.h - 4)
            .px(10)
            .py(5)
            .gap(2)
            .rounded(8)
            .justify_center()
            .cursor_pointer()
            .when(active, (el) => el.bg(t.selected).border_1().border_color(alpha(t.foreground, "14")))
            .on_hover((over, cx) => {
              if (over && this.sessionIndex !== i) {
                this.sessionIndex = i;
                cx.notify();
              }
            })
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.sessionIndex = i;
              this.resumeCurrentSession("tab", cx);
            })
            .child(
              h_flex()
                .gap(8)
                .items_center()
                .min_w(0)
                .child(renderHarnessMark(null, s.agent, 14, active ? t.foreground : t.muted))
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .overflow_hidden()
                    .child(
                      isQuery && s.titleSnippet
                        ? this.renderInlineHighlights(t, titleDisplay, {
                            size: 12.5,
                            lineHeight: "17px",
                            color: active ? t.foreground : alpha(t.foreground, "e6"),
                            weight: "semibold",
                          })
                        : div()
                            .truncate()
                            .text_size(12.5)
                            .font_semibold()
                            .text_color(active ? t.foreground : alpha(t.foreground, "e6"))
                            .child(s.title),
                    ),
                )
                .when(Boolean(s.isSubagent), (el) =>
                  el.child(
                    div()
                      .px(5)
                      .py(1)
                      .rounded(4)
                      .flex_none()
                      .bg(alpha(t.foreground, "0c"))
                      .text_size(9.5)
                      .text_color(t.dim)
                      .child("subagent"),
                  ),
                )
                .when(Boolean(age), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(age))),
            )
            .child(
              div()
                .pl(22)
                .min_w(0)
                .truncate()
                .text_size(11)
                .text_color(t.dim)
                .child(subParts.join(" · ") || s.id.slice(0, 12)),
            ),
        );
        continue;
      }

      if (row.kind === "message") {
        const h = row.item;
        const age = formatRelativeAge(h.ts, now);
        const agentLabel = AGENTS[h.agent]?.label ?? h.agent;
        const sub = [h.sessionTitle, agentLabel, h.project || baseName(h.cwd)].filter(Boolean).join(" · ");

        rendered.push(
          v_flex()
            .id(`sess-msg-${i}-${h.sessionId}-${h.msgIdx}`)
            .absolute()
            .left(8)
            .right(8)
            .top(m.top - top)
            .h(m.h - 4)
            .px(10)
            .py(5)
            .gap(3)
            .rounded(8)
            .justify_center()
            .cursor_pointer()
            .when(active, (el) => el.bg(t.selected).border_1().border_color(alpha(t.foreground, "14")))
            .on_hover((over, cx) => {
              if (over && this.sessionIndex !== i) {
                this.sessionIndex = i;
                cx.notify();
              }
            })
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.sessionIndex = i;
              this.resumeCurrentSession("tab", cx);
            })
            .child(
              h_flex()
                .gap(8)
                .items_start()
                .min_w(0)
                .child(div().pt(2).flex_none().child(renderHarnessMark(null, h.agent, 14, active ? t.foreground : t.muted)))
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .h(34)
                    .overflow_hidden()
                    .child(this.renderHighlightedExcerpt(t, h.snippet)),
                )
                .when(Boolean(age), (el) => el.child(div().flex_none().pt(1).text_size(11).text_color(t.dim).child(age))),
            )
            .child(
              div()
                .pl(22)
                .min_w(0)
                .flex_none()
                .truncate()
                .text_size(11)
                .line_height("16px")
                .text_color(t.dim)
                .child(sub),
            ),
        );
      }
    }

    return div()
      .id("session-results-list")
      .w_full()
      .flex_none()
      .h(SESSION_BODY_H)
      .relative()
      .overflow_hidden()
      .on_scroll_wheel((e, cx) => {
        cx.stop_propagation();
        const zoom = Number(settings()?.zoom) || 1;
        const next = Math.max(0, Math.min(this.sessionScrollTop - e.delta.y / zoom, maxTop));
        if (next !== this.sessionScrollTop) {
          this.sessionScrollTop = next;
          cx.notify();
        }
      })
      .children(rendered);
  }

  renderSessionFilterPalette(t) {
    const [leftRows, rightRows] = filterPaletteColumns(this.sessionFacets, this.sessionFilters, { projectLimit: 12 });
    const hasAny = hasActiveFilters(this.sessionFilters);

    const renderColRow = (colIdx, row, rowIdx) => {
      if (row.kind === "header") {
        return div()
          .id(`flt-hdr-${colIdx}-${rowIdx}`)
          .pt(rowIdx === 0 ? 4 : 10)
          .pb(4)
          .px(10)
          .text_size(10.5)
          .font_semibold()
          .text_color(t.dim)
          .child(row.label);
      }
      const selected = this.filterCol === colIdx && this.filterIdx === rowIdx;
      const letter = String(row.label || "?").slice(0, 1).toUpperCase();
      const badgeBg = projectBadgeColor(row.label);

      return h_flex()
        .id(`flt-row-${colIdx}-${rowIdx}-${row.kind}-${row.value}`)
        .h(30)
        .px(10)
        .gap(8)
        .items_center()
        .justify_between()
        .rounded(6)
        .cursor_pointer()
        .when(selected, (el) => el.bg(t.selected))
        .when(!selected, (el) => el.hover((s) => s.bg(t.hover)))
        .on_hover((over, cx) => {
          if (over && (this.filterCol !== colIdx || this.filterIdx !== rowIdx)) {
            this.filterCol = colIdx;
            this.filterIdx = rowIdx;
            cx.notify();
          }
        })
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.filterCol = colIdx;
          this.filterIdx = rowIdx;
          this.toggleFilterItem(row, cx);
          this.sessionInput.focus();
        })
        .child(
          h_flex()
            .gap(8)
            .items_center()
            .min_w(0)
            .flex_1()
            .when(row.kind === "agent", (el) => el.child(renderHarnessMark(null, row.value, 13, row.active ? t.accent : t.muted)))
            .when(row.kind === "project", (el) =>
              el.child(
                div()
                  .size(18)
                  .flex()
                  .flex_none()
                  .items_center()
                  .justify_center()
                  .rounded(4)
                  .bg(alpha(badgeBg, "30"))
                  .text_size(10)
                  .font_semibold()
                  .text_color(badgeBg)
                  .child(letter),
              ),
            )
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(12.5)
                .font_medium()
                .text_color(row.active ? t.accent : selected ? t.foreground : alpha(t.foreground, "dd"))
                .child(row.label),
            ),
        )
        .child(
          h_flex()
            .gap(6)
            .flex_none()
            .items_center()
            .child(div().text_size(11).text_color(t.dim).child(String(row.count)))
            .when(row.active, (el) => el.child(div().text_size(12).font_semibold().text_color(t.accent).child("✓"))),
        );
    };

    return v_flex()
      .w_full()
      .flex_none()
      .h(SESSION_BODY_H)
      .min_h(0)
      .child(
        h_flex()
          .flex_1()
          .min_h(0)
          .child(
            v_flex()
              .id("flt-col-left")
              .w(260)
              .flex_none()
              .p(8)
              .gap(1)
              .border_r(1)
              .border_color(alpha(t.foreground, "10"))
              .overflow_y_scrollbar()
              .children(leftRows.map((r, i) => renderColRow(0, r, i))),
          )
          .child(
            v_flex()
              .id("flt-col-right")
              .flex_1()
              .min_w(0)
              .p(8)
              .gap(1)
              .overflow_y_scrollbar()
              .children(
                rightRows.length > 1
                  ? rightRows.map((r, i) => renderColRow(1, r, i))
                  : [
                      renderColRow(1, rightRows[0], 0),
                      div().px(10).py(8).text_size(12).text_color(t.dim).child("No projects indexed yet"),
                    ],
              ),
          ),
      )
      .child(
        h_flex()
          .h(34)
          .px(12)
          .flex_none()
          .items_center()
          .justify_between()
          .border_t(1)
          .border_color(alpha(t.foreground, "10"))
          .bg(alpha(t.foreground, "04"))
          .child(
            h_flex()
              .id("flt-clear-btn")
              .gap(6)
              .px(6)
              .py(3)
              .rounded(5)
              .items_center()
              .cursor_pointer()
              .when(!hasAny, (el) => el.opacity(0.45))
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.clearSessionFiltersOrQuery(cx);
                this.sessionInput.focus();
              })
              .child(div().text_size(12).text_color(t.muted).child("× Clear filters"))
              .child(keycap(t, "⇧⌘⌫")),
          )
          .child(
            div()
              .id("flt-done-btn")
              .px(8)
              .py(3)
              .rounded(5)
              .cursor_pointer()
              .bg(alpha(t.foreground, "0c"))
              .text_size(11)
              .font_medium()
              .text_color(t.foreground)
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => {
                cx.stop_propagation();
                this.sessionViewMode = "results";
                this.sessionInput.focus();
                cx.notify();
              })
              .child("Show results"),
          ),
      );
  }

  renderSessionPreview(t) {
    const sess = this.sessionPreview?.session || this.sessionPreviewTarget;
    if (!sess) {
      return v_flex().w_full().flex_none().h(SESSION_BODY_H).items_center().justify_center().text_color(t.dim).child("No session selected");
    }
    const argv = this.sessionPreview?.session?.resumeArgv ?? resumeArgv(sess) ?? [];
    const cmdPreview = argv
      .map((a) => (a.length > 44 && a.includes("/") ? `…/${baseName(a)}` : a))
      .join(" ");
    const shortCwd = (sess.cwd || "").replace(/^\/Users\/[^/]+/, "~");
    const age = formatRelativeAge(sess.updatedAt);
    const msgs = this.sessionPreview?.messages || [];
    const range = this.sessionPreview?.range;
    const totalMessages = this.sessionPreview?.totalMessages ?? sess.messageCount ?? 0;

    return v_flex()
      .w_full()
      .flex_none()
      .h(SESSION_BODY_H)
      .min_h(0)
      .p(12)
      .gap(8)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .justify_between()
          .flex_none()
          .child(
            h_flex()
              .gap(8)
              .items_center()
              .min_w(0)
              .flex_1()
              .child(
                div()
                  .id("preview-back-btn")
                  .px(6)
                  .py(2)
                  .rounded(5)
                  .flex_none()
                  .cursor_pointer()
                  .bg(alpha(t.foreground, "0a"))
                  .text_size(11)
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.sessionViewMode = "results";
                    this.sessionInput.focus();
                    cx.notify();
                  })
                  .child("← Back"),
              )
              .child(renderHarnessMark(null, sess.agent, 14, t.muted))
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(13.5)
                  .font_semibold()
                  .text_color(t.foreground)
                  .child(sess.title || sess.id),
              ),
          )
          .child(
            div()
              .flex_none()
              .text_size(11)
              .text_color(t.dim)
              .child([shortCwd, sess.branch, age].filter(Boolean).join(" · ")),
          ),
      )
      .child(
        h_flex()
          .px(9)
          .py(5)
          .gap(8)
          .flex_none()
          .items_center()
          .rounded(6)
          .bg(alpha(t.foreground, "08"))
          .border_1()
          .border_color(alpha(t.foreground, "10"))
          .child(div().text_size(10).font_semibold().text_color(t.dim).child("RUNS"))
          .child(mono(div().flex_1().min_w(0).truncate().text_size(11).font_medium().text_color(t.accent).child(cmdPreview || "—"))),
      )
      .child(
        this.sessionPreviewLoading
          ? v_flex().flex_1().items_center().justify_center().text_size(12).text_color(t.dim).child("Loading turns…")
          : this.sessionPreview?.error
            ? v_flex().flex_1().p(12).text_size(12).text_color(t.blocked).child(this.sessionPreview.error)
            : v_flex()
                .id("session-preview-turns")
                .flex_1()
                .min_h(0)
                .gap(6)
                .overflow_y_scrollbar()
                .track_scroll(this.sessionPreviewScroll)
                .children(
                  msgs.length
                    ? msgs.map((m, idx) =>
                        v_flex()
                          .id(`preview-turn-${m.msgIdx}-${idx}`)
                          .p(9)
                          .gap(4)
                          .rounded(7)
                          .bg(m.isAnchor ? alpha(t.accent, "14") : alpha(t.foreground, "06"))
                          .border_1()
                          .border_color(m.isAnchor ? alpha(t.accent, "55") : alpha(t.foreground, "0e"))
                          .child(
                            h_flex()
                              .gap(6)
                              .items_center()
                              .justify_between()
                              .child(
                                h_flex()
                                  .gap(6)
                                  .items_center()
                                  .child(
                                    div()
                                      .text_size(10.5)
                                      .font_semibold()
                                      .text_color(m.role === "user" ? t.accent : t.muted)
                                      .child(m.role === "user" ? "USER" : "ASSISTANT"),
                                  )
                                  .child(div().text_size(10.5).text_color(t.dim).child(`#${m.msgIdx}`))
                                  .when(Boolean(m.isAnchor), (el) =>
                                    el.child(
                                      div()
                                        .px(5)
                                        .py(1)
                                        .rounded(4)
                                        .bg(alpha(t.accent, "28"))
                                        .text_size(9.5)
                                        .font_semibold()
                                        .text_color(t.accent)
                                        .child("MATCH"),
                                    ),
                                  ),
                              )
                              .child(div().text_size(10.5).text_color(t.dim).child(formatRelativeAge(m.ts))),
                          )
                          .child(
                            div()
                              .text_size(12)
                              .line_height("17px")
                              .text_color(alpha(t.foreground, "dd"))
                              .child(m.text),
                          ),
                      )
                    : [div().p(12).text_size(12).text_color(t.dim).child("No indexed turns for this session.")],
                ),
      )
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .justify_between()
          .pt(2)
          .child(
            div()
              .text_size(11)
              .text_color(t.dim)
              .child(
                range && msgs.length
                  ? `Turns #${range.startIdx}–#${range.endIdx} of ${totalMessages}`
                  : `${totalMessages} turns`,
              ),
          )
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .child(
                div()
                  .id("preview-open-tab")
                  .px(9)
                  .py(4)
                  .rounded(5)
                  .bg(t.solid)
                  .cursor_pointer()
                  .text_size(11)
                  .font_medium()
                  .text_color(t.solid_foreground)
                  .hover((s) => s.opacity(0.88))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.resumeCurrentSession("tab", cx);
                  })
                  .child("Open tab"),
              )
              .child(
                div()
                  .id("preview-open-split")
                  .px(9)
                  .py(4)
                  .rounded(5)
                  .bg(t.raised)
                  .border_1()
                  .border_color(t.input)
                  .cursor_pointer()
                  .text_size(11)
                  .font_medium()
                  .text_color(t.foreground)
                  .hover((s) => s.opacity(0.85))
                  .on_click((_e, cx) => {
                    cx.stop_propagation();
                    this.resumeCurrentSession("split", cx);
                  })
                  .child("Split"),
              ),
          ),
      );
  }

  renderSessionsBody(t) {
    return v_flex()
      .flex_1()
      .min_h(0)
      .key_context("PilotSearch")
      .on_action("pilot_sort_next", (_e, cx) => {
        cx.stop_propagation();
        this.toggleSessionSort(cx);
      })
      .on_action("pilot_session_preview", (_e, cx) => {
        cx.stop_propagation();
        this.openSessionPreview(cx);
      })
      .on_action("pilot_clear_filters", (_e, cx) => {
        cx.stop_propagation();
        this.clearSessionFiltersOrQuery(cx);
      })
      .on_action("pilot_resume_split", (_e, cx) => {
        cx.stop_propagation();
        this.resumeCurrentSession("split", cx);
      })
      .on_action("pilot_back", (_e, cx) => {
        cx.stop_propagation();
        this.goBack(cx);
      })
      .on_key_down((e, cx) => this.handleSessionKey(e, cx))
      .child(
        h_flex()
          .h(40)
          .px(14)
          .gap(8)
          .flex_none()
          .items_center()
          .border_b(1)
          .border_color(alpha(t.foreground, "10"))
          .child(svg(`${MOD}/icons/search.svg`).size(15).flex_none().text_color(t.dim))
          .child(Input.new(this.sessionInput).flex_1().h_full().text_size(13).text_color(t.foreground))
          .child(this.renderSortToggle(t)),
      )
      .child(this.renderSessionFilterChips(t))
      .child(
        this.sessionViewMode === "filters"
          ? this.renderSessionFilterPalette(t)
          : this.sessionViewMode === "preview"
            ? this.renderSessionPreview(t)
            : this.renderSessionResultsList(t),
      );
  }

  renderHandoffBody(t) {
    const source = AGENTS[this.target.agent]?.label ?? this.target.agent;
    const where = this.handoffPlacement === "tab" ? "new tab" : "split right";
    const status = this.handoffBusy
      ? "Reading transcript and building handoff…"
      : this.handoffError
        ? this.handoffError
        : `From ${source} in ${baseName(this.target.cwd) || "this folder"} · opens in a ${where}. The full transcript is saved as a file the new session can read.`;

    return v_flex()
      .flex_1()
      .min_h(0)
      .key_context("PilotSearch")
      .on_action("pilot_back", (_e, cx) => {
        cx.stop_propagation();
        this.goBack(cx);
      })
      .on_key_down((e, cx) => this.handleHandoffKey(e, cx))
      .child(
        h_flex()
          .h(40)
          .px(14)
          .gap(8)
          .flex_none()
          .items_center()
          .border_b(1)
          .border_color(alpha(t.foreground, "10"))
          .child(Input.new(this.handoffInput).flex_1().h_full().text_size(13).text_color(t.foreground)),
      )
      .child(
        h_flex()
          .h(34)
          .px(14)
          .gap(6)
          .flex_none()
          .items_center()
          .border_b(1)
          .border_color(alpha(t.foreground, "0d"))
          .children(
            HANDOFF_TARGETS.map((id) => {
              const active = id === this.handoffTarget;
              return h_flex()
                .id(`handoff-target-${id}`)
                .h(22)
                .px(8)
                .gap(4)
                .flex_none()
                .items_center()
                .rounded(999)
                .cursor_pointer()
                .text_size(11)
                .font_medium()
                .when(active, (el) => el.bg(t.solid).text_color(t.solid_foreground))
                .when(!active, (el) => el.bg(alpha(t.foreground, "0a")).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
                .on_click((_e, cx) => {
                  this.handoffTarget = id;
                  this.handoffInput.focus();
                  cx.notify();
                })
                .child(AGENTS[id]?.label ?? id);
            }),
          ),
      )
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .p(16)
          .gap(8)
          .text_size(12)
          .text_color(this.handoffError ? t.blocked : t.muted)
          .child(status),
      );
  }

  settingsPill(t, id, label, tone, bg) {
    return div().id(id).px(7).py(2).rounded(999).flex_none().text_size(10.5).font_medium().bg(bg).text_color(tone).child(label);
  }

  renderSettingsTabs(t) {
    const data = this.settingsData;
    return h_flex()
      .h(40)
      .px(14)
      .gap(6)
      .flex_none()
      .items_center()
      .border_b(1)
      .border_color(alpha(t.foreground, "0d"))
      .children(
        SETTINGS_TABS.map(({ id, label }) => {
          const active = id === this.settingsTab;
          const overrides = Object.keys(data?.[id].userOverrides ?? {}).length;
          return h_flex()
            .id(`settings-tab-${id}`)
            .h(24)
            .px(10)
            .gap(6)
            .flex_none()
            .items_center()
            .rounded(999)
            .cursor_pointer()
            .text_size(11.5)
            .font_medium()
            .when(active, (el) => el.bg(t.solid).text_color(t.solid_foreground))
            .when(!active, (el) => el.bg(alpha(t.foreground, "0a")).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
            .on_click((_e, cx) => this.showSettingsTab(id, cx))
            .child(label)
            .when(overrides > 0, (el) => el.child(div().text_size(10).opacity(0.7).child(`${overrides} changed`)));
        }),
      )
      .child(div().flex_1())
      .when(this.settingsTab === "compaction" && Boolean(data?.compaction.hasProjectOverride), (el) =>
        el.child(this.settingsPill(t, "settings-project", "Project settings override some values", t.blocked, alpha(t.blocked, "1c"))),
      );
  }

  // `value` is a chip on the right; `description` is plain text next to the label.
  renderSettingsRow(t, { id, active, label, value, description, chosen = false, onHover, onClick }) {
    return h_flex()
      .id(id)
      .h(31)
      .px(10)
      .gap(12)
      .rounded(6)
      .items_center()
      .flex_none()
      .cursor_pointer()
      .when(active, (el) => el.bg(t.selected))
      .on_hover((over, cx) => {
        if (over && !active) onHover(cx);
      })
      .on_click((_e, cx) => onClick(cx))
      .child(div().w(170).flex_none().truncate().font_medium().text_color(active ? t.foreground : alpha(t.foreground, "e6")).child(label))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(description ?? ""))
      .when(Boolean(value), (el) =>
        el.child(
          mono(
            div()
              .max_w(440)
              .px(7)
              .py(1)
              .rounded(4)
              .truncate()
              .text_size(11)
              .bg(active ? alpha(t.accent, "22") : alpha(t.foreground, "0a"))
              .text_color(active ? t.accent : t.muted),
          ).child(value),
        ),
      )
      .when(chosen, (el) => el.child(div().flex_none().text_size(10).text_color(t.accent).child("●")));
  }

  renderSettingsDialog(t, dialog) {
    const { picker, input } = dialog;
    const column = v_flex()
      .flex_1()
      .min_h(0)
      .key_context("PilotSettings")
      .on_action("pilot_back", (_e, cx) => {
        cx.stop_propagation();
        this.goBack(cx);
      })
      .on_action("pilot_settings_next", (_e, cx) => {
        cx.stop_propagation();
        this.moveSettings(1, cx);
      })
      .on_action("pilot_settings_prev", (_e, cx) => {
        cx.stop_propagation();
        this.moveSettings(-1, cx);
      })
      .on_action("pilot_settings_confirm", (_e, cx) => {
        cx.stop_propagation();
        this.confirmSettings(cx);
      })
      .on_key_down((e, cx) => this.handleSettingsKey(e, cx))
      .child(div().px(16).pt(10).pb(4).flex_none().text_size(12).font_semibold().text_color(t.foreground).child((picker ?? input).title));
    const field = (el) => el.mx(14).px(8).flex_none().rounded(6).border(1).border_color(alpha(t.foreground, "1c"));
    if (input?.multiline) {
      return column.child(field(v_flex()).h(300).py(6).child(Textarea.new(this.settingsTextarea).size_full().text_size(12.5).text_color(t.foreground)));
    }
    if (!picker?.menu) column.child(field(h_flex()).h(32).items_center().child(Input.new(this.settingsInput).flex_1().h_full().text_size(13).text_color(t.foreground)));
    if (input) return column.child(div().px(16).py(8).text_size(12).text_color(t.dim).child(input.hint));

    const options = this.settingsOptions(dialog);
    return column.child(
      v_flex()
        .id("settings-options")
        .flex_1()
        .min_h(0)
        .px(10)
        .py(6)
        .gap(1)
        .track_scroll(this.settingsScroll)
        .overflow_y_scroll()
        .children(
          options.length
            ? options.map((option, i) =>
                this.renderSettingsRow(t, {
                  id: `settings-option-${this.settingsDialogs.length}-${i}`,
                  active: i === dialog.index,
                  label: option.label,
                  [picker.menu ? "description" : "value"]: option.detail,
                  chosen: Boolean(option.selected),
                  onHover: (cx) => {
                    dialog.index = i;
                    cx.notify();
                  },
                  onClick: (cx) => this.applySettingsEffect(option.effect, cx),
                }))
            : [div().px(10).py(8).text_size(12).text_color(t.dim).child(picker.custom ? "No match. Type a full provider/model to use it." : "No match")],
        ),
    );
  }

  renderSettingsBody(t) {
    const dialog = this.settingsDialogs.at(-1);
    const tab = this.settingsTab;
    const rows = settingsRows(tab, this.settingsData);
    const index = this.settingsIndex[tab];
    const help = this.settingsNotice || (dialog ? "" : rows[index]?.help ?? "");
    const list = () =>
      v_flex()
        .id(`settings-rows-${tab}`)
        .flex_1()
        .min_h(0)
        .px(10)
        .py(6)
        .gap(1)
        .overflow_y_scroll()
        .children(
          rows.map((row, i) =>
            this.renderSettingsRow(t, {
              id: `settings-row-${tab}-${row.id}`,
              active: i === index,
              label: row.label,
              value: row.value,
              onHover: (cx) => {
                this.settingsIndex[tab] = i;
                this.settingsNotice = "";
                cx.notify();
              },
              onClick: (cx) => {
                this.settingsIndex[tab] = i;
                this.applySettingsEffect(row.activate(), cx);
              },
            })),
        );
    const empty = () =>
      v_flex().flex_1().min_h(0).items_center().justify_center().text_size(12).text_color(t.dim).child(this.settingsNotice ? "Settings unavailable" : "Loading settings…");

    return v_flex()
      .flex_1()
      .min_h(0)
      .child(this.renderSettingsTabs(t))
      .child(dialog ? this.renderSettingsDialog(t, dialog) : rows.length ? list() : empty())
      .child(
        h_flex()
          .h(44)
          .px(16)
          .flex_none()
          .items_center()
          .border_t(1)
          .border_color(alpha(t.foreground, "0d"))
          .text_size(11.5)
          .line_height("16px")
          .text_color(this.settingsNotice ? t.foreground : t.dim)
          .child(div().flex_1().min_w(0).child(help)),
      );
  }

  settingsHints() {
    const dialog = this.settingsDialogs.at(-1);
    if (!dialog) return [["↑ ↓", "move"], ["↵", "change"], ["← →", "tab"], ["esc", "back"]];
    if (dialog.picker) return [["↑ ↓", "move"], ["↵", "choose"], ["esc", "back"]];
    return [[dialog.input.multiline ? "⌘ ↵" : "↵", "save"], ["esc", "cancel"]];
  }

  renderFooter(t) {
    const hints =
      this.mode === "compaction-settings"
        ? this.settingsHints()
        : this.mode === "picker"
        ? [
            ["↵", "open"],
            ["⇧ ↵", "insert"],
            ["⌘ ↵", "send"],
            ["⌃ e", "edit"],
            ["⌃ s", "sort"],
            ["⌃ u", "user"],
            ["tab", "cat"],
            ["esc", "back"],
          ]
        : this.mode === "skill-detail"
          ? [
              ["⇧ ↵", "insert"],
              ["⌘ ↵", "send"],
              ["⌃ e", "edit"],
              ["o", "open"],
              ["j/k", "scroll"],
              ["esc", "back"],
            ]
        : this.mode === "handoff"
          ? [
              ["↵", this.handoffPlacement === "tab" ? "tab" : "split"],
              ["⇧ ↵", this.handoffPlacement === "tab" ? "split" : "tab"],
              ["tab", "harness"],
              ["esc", "back"],
            ]
        : this.mode === "models"
          ? [
              ["↵", "switch"],
              ["1-9", "jump"],
              ...((this.modelRoster?.levels ?? []).length ? [["← →", "thinking"], ["o i l m h x a", "set"]] : []),
              ["esc", "back"],
            ]
        : this.mode === "agents"
          ? [
              ["↑ ↓", "move"],
              ["↵", "insert"],
              ["⌘ ↵", "insert & send"],
              ["esc", "back"],
            ]
        : this.mode === "sessions"
          ? this.sessionViewMode === "filters"
            ? [
                ["↑ ↓", "move"],
                ["← →", "col"],
                ["↵", "toggle"],
                ["tab", "results"],
                ["esc", "pop"],
              ]
            : this.sessionViewMode === "preview"
              ? [
                  ["↵", "open tab"],
                  ["⌘ ↵", "split"],
                  ["j/k", "scroll"],
                  ["esc", "back"],
                ]
              : [
                  ["↑ ↓", "move"],
                  ["↵", "open"],
                  ["⌘ ↵", "split"],
                  ["⌃ p", "preview"],
                  ["⌃ s", "sort"],
                  ["tab", "filters"],
                  ["esc", "close"],
                ]
          : [
              ["↵", "select"],
              ["esc", this.groupStack.length ? "back" : "close"],
            ];

    return h_flex()
      .h(38)
      .px(14)
      .gap(12)
      .flex_none()
      .items_center()
      .justify_between()
      .rounded_b(15)
      .border_t(1)
      .border_color(alpha(t.foreground, "10"))
      .bg(alpha(t.foreground, "05"))
      .text_size(11.5)
      .text_color(t.muted)
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .children(
            hints.map(([keys, what]) =>
              h_flex()
                .gap(4)
                .items_center()
                .children(keys.split(" ").map((k) => keycap(t, k)))
                .child(what),
            ),
          ),
      )
      .child(
        div()
          .text_size(11)
          .text_color(t.dim)
          .child("⌘⇧K"),
      );
  }

  render() {
    const t = theme();
    const isMenu = this.mode === "menu";
    const isModels = this.mode === "models";
    const isSettings = this.mode === "compaction-settings";
    const onListKey = isModels ? this.handleModelKey : isSettings ? this.handleSettingsKey : this.handleMenuKey;

    return onAnyPress(v_flex(), () => this.activeFocus().focus())
      .id("pilot-root")
      .on_action("pilot_tab_next", (_e, cx) => {
        cx.stop_propagation();
        this.stepTab(1, cx);
      })
      .on_action("pilot_tab_prev", (_e, cx) => {
        cx.stop_propagation();
        this.stepTab(-1, cx);
      })
      .size_full()
      .min_h(0)
      .rounded(16)
      .border(1)
      .border_color(t.border)
      .bg(t.popover)
      .shadow_2xl()
      .text_size(13)
      .line_height("18px")
      .when(isMenu || isModels || (isSettings && this.settingsTakesKeys()), (el) =>
        el.track_focus(this.menuFocus).key_context("PilotList").on_key_down((e, cx) => onListKey.call(this, e, cx)),
      )
      .child(this.renderHeader(t))
      .child(
        isMenu
          ? this.renderMenuBody(t)
          : isModels
            ? this.renderModelsBody(t)
          : isSettings
            ? this.renderSettingsBody(t)
          : this.mode === "skill-detail"
            ? this.renderSkillDetailView(t)
            : this.mode === "sessions"
              ? this.renderSessionsBody(t)
              : this.mode === "handoff"
                ? this.renderHandoffBody(t)
              : this.mode === "agents"
                ? this.renderAgentsBody(t)
                : this.renderPickerBody(t),
      )
      .child(this.renderFooter(t));
  }
}
