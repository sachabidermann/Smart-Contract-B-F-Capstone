// Bundles the trading UI + in-browser game simulator into one self-contained HTML file
// (paper-trading demo, no backend needed).  node scripts/build-demo.mjs [out.html]
import { readFileSync, writeFileSync } from "node:fs";
const r = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const out = process.argv[2] || "demo.html";

const html = r("app/index.html");
const body = html.split("<body>")[1].split("</body>")[0].replace(/<script[^>]*src="\/app.js"[^>]*><\/script>/, "");
const css = r("app/styles.css")
  .replace(":root {", ":root {\n  color-scheme: dark;")
  .replace("position: sticky; top: 0;", "position: sticky; top: env(safe-area-inset-top, 0px);")
  .replace("html, body { margin: 0; height: 100%; }", "html, body { margin: 0; height: 100%; }\nbody { background-color: var(--bg); }");
const strip = (s) => s.replace(/^export /gm, "");
const risk = strip(r("shared/risk.mjs"));
const sim = strip(r("oracle/adapters/simulator.mjs")).replace(/process\.env\.\w+/g, "undefined");
const app = r("app/app.js").replace(/^import .*$/m, "");

const shim = `
// ---- in-browser feed (replaces the Node server's SSE + REST API) ----
const __fetchSim = createSimulator(10);
const __hist = new Map(), __mk = new Map(), __subs = [];
function __ingest(qs, t) {
  const changed = [];
  for (const q of qs) {
    const price = q.resolved && q.result ? (q.result === "yes" ? 1 : 0) : (q.bid + q.ask) / 2;
    const id = "sim:" + q.ticker;
    const m = { ...q, source: "demo", marketId: id, price, updatedAt: t, onchain: false };
    __mk.set(id, m);
    const h = __hist.get(id) || []; h.push([t, price]); if (h.length > 900) h.shift(); __hist.set(id, h);
    changed.push(m);
  }
  return changed;
}
// warm up a few minutes of price history
{ const now = Date.now(); for (let i = 180; i > 0; i--) { __fetchSim().then((qs) => __ingest(qs, now - i * 1500)); } }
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
  if (s.startsWith("/api/status")) return J({ sources: { "simulated games": { ok: true, count: __mk.size } } });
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
document.getElementById("connectBtn").textContent = "Wallet (needs deploy)";
</script>
`;
writeFileSync(out, page);
console.log("wrote", out, (page.length / 1024).toFixed(1) + " KB");
