// LeverBet backend: aggregates live prices, streams them to the UI over SSE, serves the app,
// and (optionally) runs the MegaETH keeper.
//
//   npm run server            # live Kalshi + Polymarket (auto-falls back to simulator if unreachable)
//   npm run sim               # simulated games only
//   KEEPER_KEY=0x.. DEPLOYMENT=deployments/megaeth.json npm run server   # + on-chain keeper
import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Feed } from "./feed.mjs";
import { startKeeper } from "./keeper.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (existsSync(path.join(ROOT, ".env"))) process.loadEnvFile(path.join(ROOT, ".env"));

const PORT = Number(process.env.PORT || 8787);
if ((process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY) {
  console.warn("[server] HTTPS_PROXY is set but Node's fetch ignores it — start with NODE_USE_ENV_PROXY=1 (npm scripts already do).");
}
const sources = process.env.SIMULATE === "1"
  ? ["sim"]
  : (process.env.SOURCES || "polymarket,kalshi").split(",").map((s) => s.trim()).filter(Boolean);

const feed = new Feed({
  sources,
  intervalMs: Number(process.env.POLL_INTERVAL_MS || 2000),
  fallbackSim: process.env.FALLBACK_SIM !== "0",
});
feed.start();

const deploymentFile = path.resolve(ROOT, process.env.DEPLOYMENT || "deployments/megaeth.json");
const deployment = existsSync(deploymentFile) ? JSON.parse(readFileSync(deploymentFile, "utf8")) : null;
let keeper = null;
if (deployment && process.env.KEEPER_KEY) {
  startKeeper({ feed, deploymentFile, privateKey: process.env.KEEPER_KEY })
    .then((k) => { keeper = k; })
    .catch((e) => console.error("[keeper] failed to start:", e.message));
}

// ---- SSE ----
const clients = new Set();
feed.on("update", (changed) => {
  const payload = `event: prices\ndata: ${JSON.stringify(changed.map(slim))}\n\n`;
  for (const res of clients) res.write(payload);
});
setInterval(() => { for (const res of clients) res.write(": ping\n\n"); }, 15_000);

function slim(m) {
  const { _pushedAt, ...rest } = m;
  return { ...rest, onchain: keeper ? keeper.listed.has(m.marketId) : false };
}

const MIME = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json" };

async function serveStatic(res, rel) {
  if (rel === "/vendor/ethers.min.js") rel = "/node_modules/ethers/dist/ethers.min.js";
  const base = rel.startsWith("/shared/") || rel.startsWith("/node_modules/ethers/") ? ROOT : path.join(ROOT, "app");
  const file = path.normalize(path.join(base, rel === "/" ? "index.html" : rel));
  if (!file.startsWith(ROOT)) return send(res, 403, "forbidden");
  try {
    if (!(await stat(file)).isFile()) throw new Error();
    res.writeHead(200, { "content-type": MIME[path.extname(file)] || "application/octet-stream", "cache-control": "no-cache" });
    res.end(await readFile(file));
  } catch { send(res, 404, "not found"); }
}

function send(res, code, body, type = "text/plain") {
  res.writeHead(code, { "content-type": type, "access-control-allow-origin": "*" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}
const json = (res, body) => send(res, 200, body, "application/json");

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;
  if (p === "/api/markets") return json(res, feed.list().map(slim));
  if (p === "/api/status") return json(res, { sources: feed.status, keeper: keeper && { ...keeper, listed: keeper.listed.size } });
  if (p === "/api/config") return json(res, { deployment, keeper: Boolean(keeper) });
  if (p.startsWith("/api/history/")) return json(res, feed.history.get(p.split("/").pop()) || []);
  if (p === "/api/stream") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "access-control-allow-origin": "*" });
    res.write(`event: snapshot\ndata: ${JSON.stringify(feed.list().map(slim))}\n\n`);
    clients.add(res);
    req.on("close", () => clients.delete(res));
    return;
  }
  return serveStatic(res, p);
}).listen(PORT, () => {
  console.log(`LeverBet running → http://localhost:${PORT}  (sources: ${sources.join(", ")})`);
  if (!deployment) console.log(`No deployment at ${path.relative(ROOT, deploymentFile)} — UI runs in paper-trading mode.`);
});
