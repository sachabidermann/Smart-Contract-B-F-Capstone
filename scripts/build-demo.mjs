// Bundles the trading UI + in-browser game simulator into one self-contained HTML file
// (paper-trading demo, no backend needed).
//   node scripts/build-demo.mjs [out.html]                                  simulated games
//   node scripts/build-demo.mjs out.html --snapshot http://localhost:8787   real games + prices captured
//                                                                          from a running server
import { readFileSync, writeFileSync } from "node:fs";
const r = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const args = process.argv.slice(2);
const snapIdx = args.indexOf("--snapshot");
const snapUrl = snapIdx >= 0 ? args[snapIdx + 1] : null;
const out = args.find((a, i) => !a.startsWith("--") && args[i - 1] !== "--snapshot") || "demo.html";

let snapshot = null;
if (snapUrl) {
  const all = await (await fetch(`${snapUrl}/api/markets`)).json();
  // Keep the live and soon-starting games that are still tradable, most traded first.
  const pick = all
    .filter((m) => !m.resolved && m.price >= 0.04 && m.price <= 0.96)
    .sort((a, b) => Number(b.live) - Number(a.live) || (b.volume || 0) - (a.volume || 0))
    .slice(0, 40);
  for (const m of pick) m.history = await (await fetch(`${snapUrl}/api/history/${m.marketId}`)).json();
  snapshot = { at: Date.now(), markets: pick };
  console.log(`snapshot: ${pick.length} markets (${pick.filter((m) => m.live).length} live)`);
}

const html = r("app/index.html");
const body = html.split("<body>")[1].split("</body>")[0].replace(/<script[^>]*src="\/app.js"[^>]*><\/script>/, "");
const css = r("app/styles.css")
  .replace(":root {", ":root {\n  color-scheme: dark;")
  .replace("position: sticky; top: 0;", "position: sticky; top: env(safe-area-inset-top, 0px);")
  .replace("html, body { margin: 0; height: 100%; }", "html, body { margin: 0; height: 100%; }\nbody { background-color: var(--bg); }");
const strip = (s) => s.replace(/^export /gm, "");
const risk = strip(r("shared/risk.mjs"));
const sim = strip(r("oracle/adapters/simulator.mjs")).replace(/process\.env\.\w+/g, "undefined");
let app = r("app/app.js").replace(/^import .*$/m, "");
if (snapUrl) app = app.replace("`Live · ${live.join(\" · \")}`", "live.join(\" · \")");

const snapshotFeed = snapshot ? `
// ---- snapshot of real Kalshi / Polymarket games; prices drift by simulation from there ----
const __SNAP = ${JSON.stringify(snapshot)};
const __snapAt = new Date(__SNAP.at).toISOString().slice(11, 16) + " UTC";
let __snapQs = __SNAP.markets.map((m) => ({ ...m }));
const __fetchSim = async () => {
  __snapQs = __snapQs.map((m) => {
    const lg = Math.log(m.price / (1 - m.price)) + (Math.random() - 0.5) * 0.04 + (Math.random() < 0.01 ? (Math.random() - 0.5) * 0.5 : 0);
    const p = Math.min(0.99, Math.max(0.01, 1 / (1 + Math.exp(-lg))));
    return { ...m, price: p, bid: p - 0.005, ask: p + 0.005 };
  });
  return __snapQs;
};
for (const m of __SNAP.markets) if (m.history?.length) __hist_seed.set("sim:" + m.ticker, m.history);
` : `const __fetchSim = createSimulator(10);`;

const shim = `
// ---- in-browser feed (replaces the Node server's SSE + REST API) ----
const __hist_seed = new Map();
${snapshotFeed}
const __hist = new Map(), __mk = new Map(), __subs = [];
function __ingest(qs, t) {
  const changed = [];
  for (const q of qs) {
    const price = q.resolved && q.result ? (q.result === "yes" ? 1 : 0) : (q.bid + q.ask) / 2;
    const id = "sim:" + q.ticker;
    const m = { ...q, source: q.source && q.source !== "sim" ? q.source : "demo", marketId: id, price, updatedAt: t, onchain: false };
    __mk.set(id, m);
    const h = __hist.get(id) || (__hist_seed.get(id) || []).slice(); h.push([t, price]); if (h.length > 900) h.shift(); __hist.set(id, h);
    changed.push(m);
  }
  return changed;
}
// warm up price history (simulated mode only; snapshot mode ships real history)
if (!${Boolean(snapshot)}) { const now = Date.now(); for (let i = 180; i > 0; i--) { __fetchSim().then((qs) => __ingest(qs, now - i * 1500)); } }
else __fetchSim().then((qs) => __ingest(qs, Date.now()));
setInterval(async () => { const c = __ingest(await __fetchSim(), Date.now()); __subs.forEach((f) => f(c)); }, 1500);
window.EventSource = class {
  constructor() {
    this.l = {};
    setTimeout(() => { this.onopen && this.onopen(); this.l.snapshot && this.l.snapshot({ data: JSON.stringify([...__mk.values()]) }); }, 50);
    __subs.push((c) => this.l.prices && this.l.prices({ data: JSON.stringify(c) }));
  }
  addEventListener(t, f) { this.l[t] = f; }
};
const __realFetch = window.fetch.bind(window);
window.fetch = async (u, o) => {
  const s = String(u), J = (x) => new Response(JSON.stringify(x), { headers: { "content-type": "application/json" } });
  if (s.startsWith("/api/status")) return J({ sources: ${snapshot ? '{ ["Snapshot " + __snapAt + " · real games"]: { ok: true, count: __mk.size } }' : '{ "simulated games": { ok: true, count: __mk.size } }'} });
  if (s.startsWith("/api/config")) return J({ deployment: null, keeper: false });
  if (s.startsWith("/api/history/")) return J(__hist.get(decodeURIComponent(s.split("/").pop())) || []);
  return __realFetch(u, o);
};
`;

const page = `<title>LeverBet</title>
<meta name="claude:viewport-fit-sides" content="cover">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;700&family=JetBrains+Mono:wght@400;600&display=swap" rel="stylesheet">
<style>
${css}
.topbar { padding-left: max(20px, env(safe-area-inset-left, 0px)); padding-right: max(20px, env(safe-area-inset-right, 0px)); }
.layout { padding-left: max(14px, env(safe-area-inset-left, 0px)); padding-right: max(14px, env(safe-area-inset-right, 0px)); }
.toasts { right: max(18px, env(safe-area-inset-right, 0px)); bottom: calc(18px + env(safe-area-inset-bottom, 0px)); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
@media (prefers-reduced-motion: reduce) { *, *::before { animation: none !important; transition: none !important; } }
</style>
${body}
<script type="module">
${risk}
${sim}
${shim}
${app}
document.getElementById("modePill").textContent = "Paper · demo";
${snapshot ? `document.querySelector(".fineprint").textContent = "Games and starting prices are a snapshot of Kalshi and Polymarket taken at " + __snapAt + "; prices move by simulation after that. Live streaming needs the LeverBet server (npm run server). Testnet only, no real money.";` : ""}
document.getElementById("connectBtn").textContent = "Wallet (needs deploy)";
</script>
`;
writeFileSync(out, page);
console.log("wrote", out, (page.length / 1024).toFixed(1) + " KB");
