import { quote, markToMarket, sidePrice, suggestedMaxLeverage, DEFAULT_PARAMS } from "/shared/risk.mjs";

// ---------------------------------------------------------------- state
const S = {
  markets: new Map(),
  history: new Map(),
  selected: null,
  side: "YES",
  league: "ALL",
  search: "",
  tab: "open",
  mode: "paper",
  config: null,
  paper: loadPaper(),
  chain: null, // { provider, signer, address, ex, usdc, positions, balance }
};
const $ = (id) => document.getElementById(id);
const pct = (p, d = 1) => (p == null ? "—" : `${(p * 100).toFixed(d)}%`);
const usd = (n, d = 2) => (n == null || Number.isNaN(n) ? "—" : `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d })}`);
const cents = (p) => (p == null ? "—" : `${(p * 100).toFixed(1)}¢`);

function loadPaper() {
  try {
    const s = JSON.parse(localStorage.getItem("leverbet.paper"));
    if (s && Array.isArray(s.positions)) return s;
  } catch {}
  return { balance: 10_000, positions: [], nextId: 1 };
}
function savePaper() { try { localStorage.setItem("leverbet.paper", JSON.stringify(S.paper)); } catch {} }

function toast(msg, kind = "") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.innerHTML = msg;
  $("toasts").appendChild(el);
  setTimeout(() => el.remove(), 6000);
}

// ---------------------------------------------------------------- feed
function connectFeed() {
  const es = new EventSource("/api/stream");
  const pill = $("feedPill");
  es.addEventListener("snapshot", (e) => { ingest(JSON.parse(e.data), false); refreshStatus(); });
  es.addEventListener("prices", (e) => { ingest(JSON.parse(e.data), true); });
  es.onopen = () => { pill.classList.add("ok"); refreshStatus(); };
  es.onerror = () => { pill.classList.remove("ok"); pill.querySelector("span").textContent = "reconnecting…"; };
}

async function refreshStatus() {
  try {
    const st = await (await fetch("/api/status")).json();
    const live = Object.entries(st.sources).filter(([, v]) => v.ok).map(([k, v]) => `${k} ${v.count}`);
    $("feedPill").querySelector("span").textContent = live.length ? `Live · ${live.join(" · ")}` : "No venue reachable";
  } catch {}
}
setInterval(refreshStatus, 3000);

function ingest(list, isUpdate) {
  for (const m of list) {
    const prev = S.markets.get(m.marketId);
    m._dir = prev ? Math.sign(m.price - prev.price) : 0;
    S.markets.set(m.marketId, m);
    const h = S.history.get(m.marketId) || [];
    h.push([m.updatedAt, m.price]);
    if (h.length > 900) h.shift();
    S.history.set(m.marketId, h);
  }
  if (!S.selected && S.markets.size) {
    // Open on the most-traded live game that's still competitive.
    const pick = [...S.markets.values()]
      .filter((m) => m.live && !m.resolved && m.price > 0.15 && m.price < 0.85)
      .sort((a, b) => (b.volume || 0) - (a.volume || 0))[0];
    selectMarket(pick?.marketId || list[0]?.marketId);
  }
  if (isUpdate) runPaperEngine();
  scheduleRender();
}

async function loadHistory(id) {
  try {
    const h = await (await fetch(`/api/history/${id}`)).json();
    if (h.length) S.history.set(id, h);
  } catch {}
  scheduleRender();
}

// ---------------------------------------------------------------- paper engine
function runPaperEngine() {
  let changed = false;
  for (const p of S.paper.positions) {
    if (p.status !== "open") continue;
    const m = S.markets.get(p.marketId);
    if (!m) continue;
    if (m.resolved && m.result) {
      const won = (p.side === "YES") === (m.result === "yes");
      const payout = Math.max(0, p.collateral + p.size * ((won ? 1 : 0) - p.entry));
      S.paper.balance += payout;
      Object.assign(p, { status: won ? "won" : "lost", exit: won ? 1 : 0, pnl: payout - p.collateral, closedAt: Date.now() });
      toast(`<b>${won ? "WIN" : "LOSS"}</b> · ${p.label}<br>${won ? "+" : ""}${usd(payout - p.collateral)}`, won ? "good" : "bad");
      changed = true;
      continue;
    }
    const v = markToMarket(p, m.price);
    if (v.liquidatable) {
      const reward = p.collateral * DEFAULT_PARAMS.liquidationReward; // goes to liquidator
      Object.assign(p, { status: "liquidated", exit: v.price, pnl: -p.collateral, closedAt: Date.now(), reward });
      toast(`<b>LIQUIDATED</b> · ${p.label}<br>${p.side === "YES" ? m.yesLabel : m.noLabel} hit ${cents(v.price)} (liq ${cents(p.liq)})`, "bad");
      changed = true;
    }
  }
  if (changed) savePaper();
}

function paperOpen(m, q, lev) {
  if (q.collateral + q.fee > S.paper.balance) return toast("Insufficient paper balance", "bad");
  S.paper.balance -= q.collateral + q.fee;
  S.paper.positions.unshift({
    id: S.paper.nextId++, marketId: m.marketId, label: `${m.title}`, side: S.side,
    team: S.side === "YES" ? m.yesLabel : m.noLabel,
    entry: q.entry, size: q.size, collateral: q.collateral, leverage: lev, liq: q.liqSidePrice,
    status: "open", openedAt: Date.now(),
  });
  savePaper();
  toast(`Opened <b>${lev}x ${S.side === "YES" ? m.yesLabel : m.noLabel}</b> @ ${cents(q.entry)}<br>Liquidation at ${cents(q.liqSidePrice)}`, "good");
}

function paperClose(id) {
  const p = S.paper.positions.find((x) => x.id === id);
  const m = S.markets.get(p?.marketId);
  if (!p || !m) return;
  const v = markToMarket(p, m.price);
  const fee = p.size * v.price * DEFAULT_PARAMS.closeFee;
  const payout = Math.max(0, v.equity - fee);
  S.paper.balance += payout;
  Object.assign(p, { status: "closed", exit: v.price, pnl: payout - p.collateral, closedAt: Date.now() });
  savePaper();
  toast(`Closed ${p.team} · ${payout - p.collateral >= 0 ? "+" : ""}${usd(payout - p.collateral)}`, payout >= p.collateral ? "good" : "bad");
  scheduleRender();
}

// ---------------------------------------------------------------- on-chain (MegaETH)
const EX_ABI = [
  "function openPosition(bytes32 marketId, uint8 side, uint256 collateral, uint256 leverage, uint256 maxEntry) returns (uint256)",
  "function closePosition(uint256 id, uint256 minExit)",
  "function addCollateral(uint256 id, uint256 amount)",
  "function traderPositions(address) view returns (uint256[])",
  "function getTraderPositions(address trader, uint256 offset, uint256 limit) view returns (tuple(uint256 id, tuple(address trader, bytes32 marketId, uint8 side, bool open, uint64 entryPrice, uint64 openedAt, uint128 collateral, uint128 size, uint128 reserved) position, uint256 liqPrice)[])",
  "function positions(uint256) view returns (address trader, bytes32 marketId, uint8 side, bool open, uint64 entryPrice, uint64 openedAt, uint128 collateral, uint128 size, uint128 reserved)",
  "function liquidationPrice(uint256) view returns (uint256)",
  "function markets(bytes32) view returns (bool listed, bool paused, uint32 maxLeverage, uint64 tradingCutoff, uint64 minPrice, uint64 maxPrice, uint256 openInterest, uint256 maxOpenInterest, string label)",
  "function availableLiquidity() view returns (uint256)",
  "event PositionLiquidated(uint256 indexed id, address indexed liquidator, uint256 price, uint256 reward)",
];
const USDC_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function faucet(address,uint256)",
];

async function connectWallet() {
  const d = S.config?.deployment;
  if (!d) return toast("No contracts deployed yet — run <code>npm run deploy:megaeth</code>. Staying in paper mode.", "bad");
  if (!window.ethereum) return toast("No browser wallet found (install MetaMask / Rabby).", "bad");
  const { BrowserProvider, Contract } = await import("/vendor/ethers.min.js");
  const hexId = "0x" + d.chainId.toString(16);
  await window.ethereum.request({ method: "eth_requestAccounts" });
  try {
    await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hexId }] });
  } catch (e) {
    if (e.code !== 4902) throw e;
    await window.ethereum.request({
      method: "wallet_addEthereumChain",
      params: [{
        chainId: hexId,
        chainName: d.networkName || "MegaETH Testnet",
        rpcUrls: [d.rpcUrl],
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        ...(d.explorerUrl ? { blockExplorerUrls: [d.explorerUrl] } : {}),
      }],
    });
  }
  const provider = new BrowserProvider(window.ethereum, d.chainId);
  // MegaETH confirms in ~10ms mini-blocks; ethers' default 4s receipt polling would hide that.
  provider.pollingInterval = 250;
  const signer = await provider.getSigner();
  S.chain = {
    provider, signer, address: await signer.getAddress(),
    ex: new Contract(d.exchange, EX_ABI, signer),
    usdc: new Contract(d.usdc, USDC_ABI, signer),
    positions: [], balance: 0, marketInfo: new Map(),
  };
  S.mode = "chain";
  $("modePill").textContent = `${(d.networkName || "Chain " + d.chainId).replace(" Testnet", "")} · ${S.chain.address.slice(0, 6)}…${S.chain.address.slice(-4)}`;
  $("modePill").classList.add("chain");
  $("connectBtn").textContent = "Connected";
  $("connectBtn").disabled = true;
  $("faucetBtn").classList.remove("hidden");
  window.ethereum.on?.("accountsChanged", () => location.reload());
  await refreshChain();
  setInterval(refreshChain, 4000);
  const eth = await provider.getBalance(S.chain.address);
  toast(eth === 0n && d.faucetUrl
    ? `Connected. You need testnet ETH for gas: <a href="${d.faucetUrl}" target="_blank" rel="noopener">MegaETH faucet ↗</a>`
    : "Wallet connected to MegaETH testnet", eth === 0n ? "bad" : "good");
}

async function refreshChain() {
  const c = S.chain;
  if (!c) return;
  try {
    c.balance = Number(await c.usdc.balanceOf(c.address)) / 1e6;
    const prevOpen = new Set(c.positions.filter((p) => p.status === "open").map((p) => p.id));
    // One eth_call for the 50 newest positions (public MegaETH RPC allows ~20 eth_call/s per IP).
    const rows = await c.ex.getTraderPositions(c.address, 0, 50);
    c.positions = rows.map(({ id, position: r, liqPrice }) => {
      const m = S.markets.get(r.marketId);
      const side = Number(r.side) === 0 ? "YES" : "NO";
      return {
        id: Number(id), marketId: r.marketId, side,
        label: m?.title || r.marketId.slice(0, 10), team: m ? (side === "YES" ? m.yesLabel : m.noLabel) : "",
        entry: Number(r.entryPrice) / 1e6, size: Number(r.size) / 1e6, collateral: Number(r.collateral) / 1e6,
        leverage: (Number(r.size) * Number(r.entryPrice)) / 1e6 / Number(r.collateral),
        liq: Number(liqPrice) / 1e6, status: r.open ? "open" : "closed",
      };
    });
    for (const p of c.positions) if (prevOpen.has(p.id) && p.status !== "open") toast(`Position #${p.id} closed on-chain (${p.team})`, "");
    if (S.selected && !c.marketInfo.has(S.selected)) c.marketInfo.set(S.selected, await c.ex.markets(S.selected));
  } catch (e) { console.warn(e); }
  scheduleRender();
}

const txLink = (r) => {
  const base = S.config?.deployment?.explorerUrl;
  const h = r?.hash || r?.transactionHash;
  return base && h ? ` · <a href="${base}/tx/${h}" target="_blank" rel="noopener">view tx ↗</a>` : "";
};

async function chainOpen(m, q, lev) {
  const c = S.chain;
  const raw = BigInt(Math.round((q.collateral + q.fee) * 1e6));
  try {
    if ((await c.usdc.allowance(c.address, c.ex.target)) < raw) {
      toast("Approving mUSDC…");
      await (await c.usdc.approve(c.ex.target, 2n ** 255n)).wait();
    }
    const maxEntry = BigInt(Math.min(1e6, Math.round(q.entry * 1.02 * 1e6))); // 2% slippage
    toast("Sending openPosition…");
    const t0 = performance.now();
    const tx = await c.ex.openPosition(m.marketId, S.side === "YES" ? 0 : 1, raw, BigInt(Math.round(lev * 100)), maxEntry);
    const rc = await tx.wait();
    toast(`Opened <b>${lev}x ${S.side === "YES" ? m.yesLabel : m.noLabel}</b> on MegaETH in ${((performance.now() - t0) / 1000).toFixed(1)}s${txLink(rc)}`, "good");
    refreshChain();
  } catch (e) { toast(`Tx failed: ${e.shortMessage || e.reason || e.message}`, "bad"); }
}

async function chainClose(id) {
  try {
    const rc = await (await S.chain.ex.closePosition(id, 0)).wait();
    toast(`Closed #${id}${txLink(rc)}`, "good");
    refreshChain();
  } catch (e) { toast(`Close failed: ${e.shortMessage || e.message}`, "bad"); }
}

// ---------------------------------------------------------------- UI: ticket
function currentQuote() {
  const m = S.markets.get(S.selected);
  if (!m) return null;
  const collateral = Math.max(0, Number($("collateral").value) || 0);
  const leverage = Number($("leverage").value);
  return { m, leverage, q: quote({ yes: m.price, side: S.side, collateral, leverage }) };
}

function levCap(m) {
  const secs = m.closeTime ? (new Date(m.closeTime) - Date.now()) / 1000 : null;
  let cap = suggestedMaxLeverage({ yes: m.price, secondsToClose: secs, hardCap: 20 });
  const info = S.chain?.marketInfo.get(m.marketId);
  if (S.mode === "chain" && info?.listed) cap = Math.min(cap, Number(info.maxLeverage) / 100);
  return cap;
}

function renderTicket() {
  const cur = currentQuote();
  if (!cur) return;
  const { m, leverage, q } = cur;
  const [yesBtn, noBtn] = $("sideToggle").children;
  yesBtn.querySelector(".lbl").textContent = m.yesLabel;
  yesBtn.querySelector(".px").textContent = cents(m.price);
  noBtn.querySelector(".lbl").textContent = m.noLabel;
  noBtn.querySelector(".px").textContent = cents(1 - m.price);

  const cap = levCap(m);
  const slider = $("leverage");
  slider.max = String(Math.max(1, cap));
  if (Number(slider.value) > cap) slider.value = String(cap);
  $("levLabel").textContent = `${Number(slider.value)}x`;
  $("levCap").textContent = `max ${cap}x now`;
  $("levCap").className = cap < 5 ? "down" : "muted";
  const ticks = [1, ...[2, 5, 10, 15, 20].filter((t) => t <= cap && t > 1)];
  $("levTicks").innerHTML = ticks.map((t) => `<span data-lev="${t}">${t}x</span>`).join("");

  const team = S.side === "YES" ? m.yesLabel : m.noLabel;
  $("liqTeam").textContent = team;
  $("liqPrice").textContent = q.liqSidePrice > 0 ? pct(q.liqSidePrice) : "never";
  $("liqBarFill").style.width = `${q.liqSidePrice * 100}%`;
  $("liqBarNow").style.left = `${q.entry * 100}%`;
  $("liqDistance").textContent = q.liqSidePrice > 0
    ? `${(q.distanceToLiq * 100).toFixed(1)}% drop from ${pct(q.entry)} wipes your margin`
    : "1x on a binary outcome can't be liquidated — max loss is your stake";
  $("qEntry").textContent = cents(q.entry);
  $("qNotional").textContent = usd(q.notional);
  $("qShares").textContent = q.size.toFixed(2);
  $("qFee").textContent = usd(q.fee);
  $("qMax").textContent = `${usd(q.maxPayout)} (${q.maxReturn >= 0 ? "+" : ""}${(q.maxReturn * 100).toFixed(0)}%)`;
  $("qLoss").textContent = usd(-(q.collateral + q.fee));

  const btn = $("openBtn");
  btn.classList.toggle("no", S.side === "NO");
  btn.textContent = `Long ${team} · ${Number(slider.value)}x`;
  const warn = $("ticketWarn");
  let w = "";
  if (m.resolved) w = "Game is over — market resolved.";
  else if (m.closeTime && new Date(m.closeTime) - Date.now() < 300_000) w = "Trading cutoff: entries close 5 min before the final whistle.";
  else if (q.entry < 0.03 || q.entry > 0.97) w = "Price outside the 3%–97% band — too close to certain to lever.";
  else if (S.mode === "chain" && !m.onchain && !S.chain?.marketInfo.get(m.marketId)?.listed) w = "This game isn't listed on-chain yet (keeper lists live games automatically).";
  else if (q.distanceToLiq > 0 && q.distanceToLiq < 0.08) w = `High risk: a ${(q.distanceToLiq * 100).toFixed(1)}% move — one score — liquidates you.`;
  warn.textContent = w;
  warn.classList.toggle("hidden", !w);
  const inCutoff = m.closeTime && new Date(m.closeTime) - Date.now() < 300_000;
  const blocking = m.resolved || inCutoff || q.entry < 0.03 || q.entry > 0.97 || q.collateral <= 0;
  btn.disabled = blocking;
}

// ---------------------------------------------------------------- UI: market list
let prevPrices = new Map();
function renderList() {
  const leagues = ["ALL", ...new Set([...S.markets.values()].map((m) => m.league))];
  $("leagueChips").innerHTML = leagues.map((l) => `<button class="chip ${l === S.league ? "active" : ""}" data-league="${l}">${l}</button>`).join("");
  const q = S.search.toLowerCase();
  const list = [...S.markets.values()]
    .filter((m) => S.league === "ALL" || m.league === S.league)
    .filter((m) => !q || `${m.title} ${m.yesLabel} ${m.noLabel} ${m.league}`.toLowerCase().includes(q))
    .sort((a, b) => Number(b.live && !b.resolved) - Number(a.live && !a.resolved) || (b.volume || 0) - (a.volume || 0))
    .slice(0, 150);
  $("marketList").innerHTML = list.map((m) => {
    const prev = prevPrices.get(m.marketId);
    const flash = prev == null || prev === m.price ? "" : m.price > prev ? "flash-up" : "flash-down";
    return `<li class="mkt ${m.marketId === S.selected ? "sel" : ""} ${flash}" data-id="${m.marketId}">
      <div class="t">${esc(m.title)}</div>
      <div class="px">${cents(m.price)}<small>${esc(short(m.yesLabel))}</small></div>
      <div class="meta"><span class="tag">${esc(m.league)}</span><span class="tag">${m.source}</span>
        ${m.resolved ? `<span>FINAL</span>` : m.live ? `<span class="live">LIVE</span>${m.score ? `<span class="score">${esc(m.score)} ${esc(m.period || "")}</span>` : ""}` : startsIn(m)}
        <canvas width="64" height="22" data-spark="${m.marketId}"></canvas></div>
    </li>`;
  }).join("");
  prevPrices = new Map(list.map((m) => [m.marketId, m.price]));
  document.querySelectorAll("canvas[data-spark]").forEach((c) => drawSpark(c, S.history.get(c.dataset.spark) || []));
}
function startsIn(m) {
  if (!m.startTime) return "";
  const ms = new Date(m.startTime) - Date.now();
  if (ms <= 0) return "";
  const h = Math.floor(ms / 3600_000), min = Math.floor((ms % 3600_000) / 60_000);
  return `<span>in ${h ? h + "h " : ""}${min}m</span>`;
}
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const short = (s) => (s && s.length > 14 ? s.slice(0, 13) + "…" : s);

function drawSpark(c, h) {
  const ctx = c.getContext("2d");
  const pts = h.slice(-60);
  if (pts.length < 2) return;
  const ys = pts.map((p) => p[1]);
  const lo = Math.min(...ys), hi = Math.max(...ys), r = hi - lo || 0.01;
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.strokeStyle = ys.at(-1) >= ys[0] ? "#2ee59d" : "#ff4d6d";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  pts.forEach((p, i) => {
    const x = (i / (pts.length - 1)) * c.width, y = c.height - 2 - ((p[1] - lo) / r) * (c.height - 4);
    i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
  });
  ctx.stroke();
}

// ---------------------------------------------------------------- UI: header + chart
function renderHeader() {
  const m = S.markets.get(S.selected);
  if (!m) return;
  const close = m.closeTime ? new Date(m.closeTime) : null;
  const left = close ? Math.max(0, close - Date.now()) : null;
  const fmt = (ms) => { const s = Math.floor(ms / 1000); const h = Math.floor(s / 3600); return `${h ? h + "h " : ""}${Math.floor((s % 3600) / 60)}m ${s % 60}s`; };
  $("marketHeader").innerHTML = `
    <div>
      <h1>${esc(m.title)}</h1>
      <div class="sub"><span class="tag">${esc(m.league)}</span><span>via ${m.source}</span>
        ${m.live && m.score ? `<span class="live-score">● ${esc(m.score)} · ${esc([m.period, m.clock].filter(Boolean).join(" "))}</span>` : ""}
        ${m.resolved ? `<b>FINAL · ${esc(m.result === "yes" ? m.yesLabel : m.noLabel)} won</b>` : left != null ? `<span>closes in <span class="countdown">${fmt(left)}</span></span>` : ""}
        ${m.url ? `<a href="${m.url}" target="_blank" rel="noopener">source ↗</a>` : ""}</div>
      ${feedLine(m)}
    </div>
    <div class="big-prices">
      <div class="bp yes"><small>${esc(m.yesLabel)}</small><b>${pct(m.price)}</b></div>
      <div class="bp no"><small>${esc(m.noLabel)}</small><b>${pct(1 - m.price)}</b></div>
    </div>`;
}

// Where the displayed price comes from: the on-chain oracle (what trades execute at) and/or the live venue book.
function feedLine(m) {
  const parts = [];
  if (m.oracle != null) {
    const age = Math.max(0, (Date.now() - m.oracleAt) / 1000);
    const cls = age < 5 ? "ok" : age < 30 ? "warn" : "bad";
    parts.push(`<span class="feed ${cls}">● On-chain oracle ${cents(m.oracle)} · ${age < 10 ? age.toFixed(1) : Math.round(age)}s ago</span>`);
  }
  if (m.venuePrice != null) parts.push(`<span class="feed">${m.streaming ? "⚡ " : ""}${m.source} ${m.streaming ? "live book" : "snapshot"} ${cents(m.venuePrice)}</span>`);
  return parts.length ? `<div class="sub feeds">${parts.join("")}</div>` : "";
}

function renderChart() {
  const canvas = $("chart");
  const m = S.markets.get(S.selected);
  const dpr = window.devicePixelRatio || 1;
  const { width: W, height: H } = canvas.getBoundingClientRect();
  if (!W || !H) return;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H);
  if (!m) return;
  const h = S.history.get(m.marketId) || [];
  const padL = 12, padR = 58, padT = 34, padB = 22;
  const cur = currentQuote();
  // Chart is in YES probability. Liquidation lines are converted to YES terms.
  const lines = [];
  if (cur && cur.q.liqSidePrice > 0) lines.push({ y: cur.q.liqYesPrice, color: "#ff4d6d", label: "liq (quote)", dash: [6, 4] });
  for (const p of openPositions().filter((p) => p.marketId === m.marketId)) {
    lines.push({ y: p.side === "YES" ? p.entry : 1 - p.entry, color: p.side === "YES" ? "#c6ff3d" : "#3dd9ff", label: `entry #${p.id}`, dash: [2, 3] });
    if (p.liq > 0) lines.push({ y: p.side === "YES" ? p.liq : 1 - p.liq, color: "#ff4d6d", label: `liq #${p.id}`, dash: [] });
  }
  const ys = [...h.map((p) => p[1]), ...lines.map((l) => l.y)];
  let lo = Math.max(0, Math.min(...ys, m.price) - 0.04), hi = Math.min(1, Math.max(...ys, m.price) + 0.04);
  if (hi - lo < 0.1) { const c = (hi + lo) / 2; lo = Math.max(0, c - 0.05); hi = Math.min(1, c + 0.05); }
  const X = (i) => padL + (i / Math.max(1, h.length - 1)) * (W - padL - padR);
  const Y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);

  // grid
  ctx.font = "11px JetBrains Mono, monospace";
  ctx.textAlign = "left";
  for (let i = 0; i <= 4; i++) {
    const v = lo + ((hi - lo) * i) / 4, y = Y(v);
    ctx.strokeStyle = "#1c2430"; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
    ctx.fillStyle = "#7d8a99"; ctx.fillText(pct(v, 0), W - padR + 8, y + 4);
  }
  // danger zone below quoted liquidation
  if (cur && cur.q.liqSidePrice > 0) {
    const ly = Y(cur.q.liqYesPrice);
    ctx.fillStyle = "rgba(255,77,109,0.07)";
    if (S.side === "YES") ctx.fillRect(padL, ly, W - padL - padR, H - padB - ly);
    else ctx.fillRect(padL, padT, W - padL - padR, ly - padT);
  }
  // price area + line
  if (h.length > 1) {
    const grad = ctx.createLinearGradient(0, padT, 0, H - padB);
    grad.addColorStop(0, "rgba(198,255,61,0.25)"); grad.addColorStop(1, "rgba(198,255,61,0)");
    ctx.beginPath();
    h.forEach((p, i) => (i ? ctx.lineTo(X(i), Y(p[1])) : ctx.moveTo(X(i), Y(p[1]))));
    ctx.lineTo(X(h.length - 1), H - padB); ctx.lineTo(X(0), H - padB); ctx.closePath();
    ctx.fillStyle = grad; ctx.fill();
    ctx.beginPath();
    h.forEach((p, i) => (i ? ctx.lineTo(X(i), Y(p[1])) : ctx.moveTo(X(i), Y(p[1]))));
    ctx.strokeStyle = "#c6ff3d"; ctx.lineWidth = 2; ctx.stroke();
    const lx = X(h.length - 1), ly = Y(h.at(-1)[1]);
    ctx.fillStyle = "#c6ff3d"; ctx.beginPath(); ctx.arc(lx, ly, 4, 0, 7); ctx.fill();
    ctx.fillStyle = "rgba(198,255,61,.2)"; ctx.beginPath(); ctx.arc(lx, ly, 9 + Math.sin(Date.now() / 200) * 2, 0, 7); ctx.fill();
  }
  // overlay lines (labels nudged apart so they never overlap)
  lines.sort((a, b) => b.y - a.y);
  let lastLabelY = -Infinity;
  for (const l of lines) {
    const y = Y(l.y);
    const ty = Math.max(y, lastLabelY + 16);
    lastLabelY = ty;
    ctx.setLineDash(l.dash); ctx.strokeStyle = l.color; ctx.lineWidth = 1.2;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = l.color; ctx.fillRect(W - padR + 2, ty - 8, padR - 4, 16);
    ctx.fillStyle = "#07090d"; ctx.fillText(pct(l.y, 1), W - padR + 6, ty + 4);
    ctx.fillStyle = l.color; ctx.textAlign = "right"; ctx.fillText(l.label, W - padR - 6, ty + 4 - (ty === y ? 8 : 0)); ctx.textAlign = "left";
  }
  $("chartLegend").innerHTML = `<span><i style="background:#c6ff3d"></i>${esc(m.yesLabel)} win prob.</span><span><i style="background:#ff4d6d"></i>liquidation</span>`;
}

// ---------------------------------------------------------------- UI: positions
function allPositions() { return S.mode === "chain" ? S.chain?.positions || [] : S.paper.positions; }
function openPositions() { return allPositions().filter((p) => p.status === "open"); }

function renderPositions() {
  const rows = S.tab === "open" ? openPositions() : allPositions().filter((p) => p.status !== "open").slice(0, 50);
  $("emptyPositions").classList.toggle("hidden", rows.length > 0);
  $("positionRows").innerHTML = rows.map((p) => {
    const m = S.markets.get(p.marketId);
    const mark = m ? sidePrice(m.price, p.side) : p.exit;
    let pnl = p.pnl, health = 0, healthColor = "#2ee59d";
    if (p.status === "open" && m) {
      const v = markToMarket(p, m.price);
      pnl = v.pnl;
      // health: 100% at entry (or better), 0% at liquidation
      health = p.liq > 0 ? Math.max(0, Math.min(1, (v.price - p.liq) / (p.entry - p.liq))) : 1;
      healthColor = health > 0.5 ? "#2ee59d" : health > 0.25 ? "#ffb547" : "#ff4d6d";
    }
    const status = p.status === "open" ? `<button class="ghost sm" data-close="${p.id}">Close</button>`
      : `<span class="badge ${p.status === "liquidated" || p.status === "lost" ? "liq" : p.status === "won" ? "won" : "closed"}">${p.status.toUpperCase()}</span>`;
    return `<tr>
      <td class="name" title="${esc(p.label)}">${esc(p.label)}</td>
      <td style="color:${p.side === "YES" ? "#c6ff3d" : "#3dd9ff"}">${esc(short(p.team))}</td>
      <td>${Number(p.leverage).toFixed(1)}x</td>
      <td>${usd(p.collateral)}</td>
      <td>${cents(p.entry)}</td>
      <td>${cents(mark)}</td>
      <td class="down">${p.liq > 0 ? cents(p.liq) : "—"}</td>
      <td>${p.status === "open" ? `<div class="health"><div style="width:${health * 100}%;background:${healthColor}"></div></div>` : ""}</td>
      <td class="${pnl >= 0 ? "up" : "down"}">${pnl == null ? "—" : `${pnl >= 0 ? "+" : ""}${usd(pnl)} <small>${((pnl / p.collateral) * 100).toFixed(0)}%</small>`}</td>
      <td>${status}</td></tr>`;
  }).join("");
  $("balance").textContent = usd(S.mode === "chain" ? S.chain?.balance : S.paper.balance);
}

// ---------------------------------------------------------------- render loop
let pending = false;
function scheduleRender() {
  if (pending) return;
  pending = true;
  requestAnimationFrame(() => {
    pending = false;
    renderList(); renderHeader(); renderTicket(); renderPositions(); renderChart();
  });
}
setInterval(() => { renderHeader(); renderChart(); }, 1000); // countdown + pulse

function selectMarket(id) {
  if (!id) return;
  S.selected = id;
  loadHistory(id);
  if (S.chain && !S.chain.marketInfo.has(id)) S.chain.ex.markets(id).then((info) => { S.chain.marketInfo.set(id, info); scheduleRender(); }).catch(() => {});
  scheduleRender();
}

// ---------------------------------------------------------------- events
$("marketList").addEventListener("click", (e) => { const li = e.target.closest(".mkt"); if (li) selectMarket(li.dataset.id); });
$("leagueChips").addEventListener("click", (e) => { if (e.target.dataset.league) { S.league = e.target.dataset.league; scheduleRender(); } });
$("search").addEventListener("input", (e) => { S.search = e.target.value; scheduleRender(); });
$("sideToggle").addEventListener("click", (e) => {
  const b = e.target.closest("button"); if (!b) return;
  S.side = b.dataset.side;
  [...$("sideToggle").children].forEach((x) => x.classList.toggle("active", x === b));
  scheduleRender();
});
$("collateral").addEventListener("input", scheduleRender);
$("leverage").addEventListener("input", scheduleRender);
$("levTicks").addEventListener("click", (e) => { if (e.target.dataset.lev) { $("leverage").value = e.target.dataset.lev; scheduleRender(); } });
$("maxBtn").addEventListener("click", () => {
  const bal = S.mode === "chain" ? S.chain?.balance || 0 : S.paper.balance;
  const lev = Number($("leverage").value);
  $("collateral").value = Math.floor(bal / (1 + lev * DEFAULT_PARAMS.openFee));
  scheduleRender();
});
document.querySelector(".tabs").addEventListener("click", (e) => {
  if (!e.target.dataset.tab) return;
  S.tab = e.target.dataset.tab;
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t === e.target));
  scheduleRender();
});
$("positionRows").addEventListener("click", (e) => {
  const id = Number(e.target.dataset.close);
  if (!id) return;
  S.mode === "chain" ? chainClose(id) : paperClose(id);
});
$("openBtn").addEventListener("click", () => {
  const cur = currentQuote(); if (!cur) return;
  const { m, leverage, q } = cur;
  S.mode === "chain" ? chainOpen(m, q, leverage) : paperOpen(m, q, leverage);
  scheduleRender();
});
$("connectBtn").addEventListener("click", () => connectWallet().catch((e) => toast(e.message, "bad")));
$("faucetBtn").addEventListener("click", async () => {
  try { const rc = await (await S.chain.usdc.faucet(S.chain.address, 10_000n * 1_000_000n)).wait(); toast(`+10,000 mUSDC${txLink(rc)}`, "good"); refreshChain(); }
  catch (e) { toast(e.shortMessage || e.message, "bad"); }
});
window.addEventListener("resize", scheduleRender);

// ---------------------------------------------------------------- boot
(async () => {
  try { S.config = await (await fetch("/api/config")).json(); } catch {}
  if (!S.config?.deployment) $("connectBtn").title = "Deploy contracts to MegaETH to enable on-chain trading";
  connectFeed();
})();
