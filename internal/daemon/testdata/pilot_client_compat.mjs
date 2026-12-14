// Cross-runtime check: the real Pi pilot-client.ts talks to the Go daemon.
// Usage: XDG_CACHE_HOME=<dir> node pilot_client_compat.mjs <pilot-client.ts>
import { pathToFileURL } from "node:url";

const mod = await import(pathToFileURL(process.argv[2]).href);
const env = process.env;
const out = {};
const st = mod.readDaemonState(env);
out.detect = mod.detectPilot(env).kind ?? mod.detectPilot(env);
out.state = st ? { version: st.info.version, schemaVersion: st.info.schemaVersion, tokenLen: st.token.length } : null;
const ping = await mod.callDaemon("ping", {}, { env });
out.ping = { ok: ping.ok, version: ping.version, schemaVersion: ping.schemaVersion };
const search = await mod.callDaemon("search", { query: "grinder", group: true, limit: 10, messageLimit: 5, days: undefined }, { env });
out.search = { ok: search.ok, sessions: search.sessions.length, firstId: search.sessions[0]?.id, messages: search.messages?.length, matchMode: search.matchMode };
const list = await mod.callDaemon("list", { limit: 10, subagents: "include" }, { env });
out.list = { ok: list.ok, total: list.total, sessions: list.sessions.length };
const read = await mod.callDaemon("read", { session: search.sessions[0].key, tail: 1, maxChars: 4000 }, { env });
out.read = { ok: read.ok, totalMessages: read.totalMessages, messages: read.messages.length };
const facets = await mod.callDaemon("facets", {}, { env });
out.facets = { ok: facets.ok, total: facets.total };
const t0 = performance.now();
const N = 200;
for (let i = 0; i < N; i++) await mod.callDaemon("search", { query: "grinder", limit: 20 }, { env });
out.rttMsAvg = Number(((performance.now() - t0) / N).toFixed(3));
try {
  await mod.callDaemon("read", { session: "does-not-exist" }, { env });
  out.notFound = "no error";
} catch (e) {
  out.notFound = e.code;
}
console.log(JSON.stringify(out));
