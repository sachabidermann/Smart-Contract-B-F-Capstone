// Builds a static, fully client-side LeverBet site into docs/ for GitHub Pages (or any static host).
//   node scripts/build-site.mjs [deployments/megaeth.json]
//
// The browser talks to everything directly — both allow cross-origin requests:
//   * Polymarket Gamma API → live game prices, scores, clocks (polled every few seconds)
//   * MegaETH testnet RPC  → which games are listed on-chain (trading needs a wallet)
// Kalshi blocks browser (CORS) requests, so the static site uses Polymarket only. The keeper
// (npm run server, run anywhere) still pushes prices on-chain and liquidates/settles.
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";

const r = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const depFile = process.argv[2] || "deployments/megaeth.json";
const deployment = JSON.parse(r(depFile));
const outDir = new URL("../docs/", import.meta.url);
mkdirSync(new URL("vendor/", outDir), { recursive: true });
copyFileSync(new URL("../node_modules/ethers/dist/ethers.min.js", import.meta.url), new URL("vendor/ethers.min.js", outDir));
writeFileSync(new URL(".nojekyll", outDir), "");

const strip = (s) => s.replace(/^export /gm, "").replace(/^import .*$/gm, "");
const risk = strip(r("shared/risk.mjs"));
const leagues = strip(r("oracle/adapters/leagues.mjs"));
const poly = strip(r("oracle/adapters/polymarket.mjs")).replace(/process\.env\.\w+/g, "undefined");
const app = r("app/app.js")
  .replace(/^import .*$/m, "")
  .replace(/import\("\/vendor\/ethers\.min\.js"\)/g, 'import("./vendor/ethers.min.js")');

const html = r("app/index.html");
const head = html.split("<body>")[0]
  .replace(/<link rel="stylesheet" href="\/styles.css" \/>/, `<style>\n${r("app/styles.css")}\n</style>`)
  .replace("<title>LeverBet — Live Leveraged Sports Markets</title>", "<title>LeverBet</title>");
const body = html.split("<body>")[1].split("</body>")[0].replace(/<script[^>]*src="\/app.js"[^>]*><\/script>/, "");

const feed = `
import { id as __keccak, JsonRpcProvider as __Rpc, Contract as __Contract } from "./vendor/ethers.min.js";
const __DEP = ${JSON.stringify(deployment)};
const __MAX_SPREAD = 0.12;
function __fair(q) {
  if (q.resolved && q.result) return q.result === "yes" ? 1 : 0;
  if (q.bid != null && q.ask != null && q.ask > 0 && q.ask - q.bid <= __MAX_SPREAD) return (q.bid + q.ask) / 2;
  if (q.last != null && q.last > 0) return q.last;
  return q.indicative;
}
const __mk = new Map(), __hist = new Map(), __subs = [];
const __status = { polymarket: { ok: false, count: 0 } };
let __onchain = new Set();

// Which games are listed on the MegaETH exchange (public RPC allows cross-origin reads).
const __rpc = new __Rpc(__DEP.rpcUrl, __DEP.chainId, { staticNetwork: true });
const __ex = new __Contract(__DEP.exchange, ["function marketCount() view returns (uint256)", "function marketIds(uint256) view returns (bytes32)"], __rpc);
async function __syncOnchain() {
  try {
    const n = Number(await __ex.marketCount());
    const idx = [];
    for (let i = __onchain.size; i < n; i++) idx.push(i);
    // Concurrent calls are sent as JSON-RPC batches by ethers.
    for (let k = 0; k < idx.length; k += 50) {
      const ids = await Promise.all(idx.slice(k, k + 50).map((i) => __ex.marketIds(i)));
      ids.forEach((id) => __onchain.add(id));
    }
    // Re-flag markets already on screen.
    const changed = [];
    for (const m of __mk.values()) if (!m.onchain && __onchain.has(m.marketId)) { m.onchain = true; changed.push(m); }
    if (changed.length) __subs.forEach((f) => f(changed));
  } catch (e) { console.warn("on-chain market sync failed", e); }
}

async function __poll() {
  try {
    const qs = await fetchPolymarket({ signal: AbortSignal.timeout(8000) });
    const t = Date.now(), changed = [];
    for (const q of qs) {
      const price = __fair(q);
      if (price == null || Number.isNaN(price)) continue;
      const id = __keccak(q.source + ":" + q.ticker);
      const prev = __mk.get(id);
      const m = { ...q, marketId: id, price, updatedAt: t, onchain: __onchain.has(id) };
      __mk.set(id, m);
      const h = __hist.get(id) || [];
      if (!prev || prev.price !== price || t - (h.at(-1)?.[0] || 0) > 10000) { h.push([t, price]); if (h.length > 1800) h.shift(); __hist.set(id, h); changed.push(m); }
    }
    __status.polymarket = { ok: true, count: qs.length, at: t };
    if (changed.length) __subs.forEach((f) => f(changed));
  } catch (e) {
    __status.polymarket = { ok: false, error: String(e.message || e), at: Date.now() };
  }
}
__poll();
__syncOnchain();
setInterval(__poll, 4000);
setInterval(__syncOnchain, 30000);

window.EventSource = class {
  constructor() {
    this.l = {};
    const snap = () => this.l.snapshot && this.l.snapshot({ data: JSON.stringify([...__mk.values()]) });
    const trySnap = () => (__mk.size ? snap() : setTimeout(trySnap, 300));
    setTimeout(() => { this.onopen && this.onopen(); trySnap(); }, 50);
    __subs.push((c) => this.l.prices && this.l.prices({ data: JSON.stringify(c) }));
  }
  addEventListener(t, f) { this.l[t] = f; }
};
const __realFetch = window.fetch.bind(window);
window.fetch = async (u, o) => {
  const s = String(u), J = (x) => new Response(JSON.stringify(x), { headers: { "content-type": "application/json" } });
  if (s.startsWith("/api/status")) return J({ sources: __status.polymarket.ok ? { "Polymarket (live)": __status.polymarket } : __status });
  if (s.startsWith("/api/config")) return J({ deployment: __DEP, keeper: true });
  if (s.startsWith("/api/history/")) return J(__hist.get(s.split("/").pop()) || []);
  if (s.startsWith("/api/markets")) return J([...__mk.values()]);
  return __realFetch(u, o);
};
`;

const page = `${head}<body>
${body}
<script type="module">
${risk}
${leagues}
${poly}
${feed}
${app}
document.querySelector(".fineprint").innerHTML = 'Live prices from Polymarket. Trades settle on <a href="${deployment.explorerUrl}/address/${deployment.exchange}" target="_blank" rel="noopener">MegaETH testnet</a> with test USDC. Need gas? <a href="${deployment.faucetUrl}" target="_blank" rel="noopener">MegaETH faucet</a>. No real money.';
</script>
</body>
</html>
`;
writeFileSync(new URL("index.html", outDir), page);
console.log(`wrote docs/index.html (${(page.length / 1024).toFixed(1)} KB) for chain ${deployment.chainId}, exchange ${deployment.exchange}`);
