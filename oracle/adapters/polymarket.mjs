// Polymarket adapter — public Gamma API (no auth). Docs: https://docs.polymarket.com
// Pulls active sports events and normalises each binary market to { yes/no labels, bid/ask/mid }.
// Upgrade path for tick-level latency: subscribe to wss://ws-subscriptions-clob.polymarket.com/ws/market
// with the market's clobTokenIds instead of polling.
const GAMMA = process.env.POLYMARKET_GAMMA_URL || "https://gamma-api.polymarket.com";
const TAGS = (process.env.POLYMARKET_TAGS || "nba,nfl,nhl,mlb,soccer,ncaab,cfb").split(",");

const parse = (v, fallback) => {
  if (Array.isArray(v)) return v;
  try { return JSON.parse(v); } catch { return fallback; }
};
const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));

export async function fetchPolymarket({ signal } = {}) {
  const out = [];
  const seen = new Set();
  for (const tag of TAGS) {
    const url = `${GAMMA}/events?tag_slug=${encodeURIComponent(tag)}&active=true&closed=false&limit=100`;
    const res = await fetch(url, { signal, headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`polymarket ${tag}: HTTP ${res.status}`);
    const events = await res.json();
    for (const ev of events) {
      for (const m of ev.markets || []) {
        if (seen.has(m.id) || m.closed || m.active === false) continue;
        const outcomes = parse(m.outcomes, ["Yes", "No"]);
        const prices = parse(m.outcomePrices, []).map(Number);
        if (outcomes.length !== 2) continue;
        // Prefer game-winner (moneyline) markets; skip props unless explicitly enabled.
        if (m.sportsMarketType && m.sportsMarketType !== "moneyline" && !process.env.POLYMARKET_ALL_TYPES) continue;
        seen.add(m.id);
        const bid = num(m.bestBid), ask = num(m.bestAsk), last = num(m.lastTradePrice);
        out.push({
          source: "polymarket",
          ticker: m.conditionId || m.id,
          league: tag.toUpperCase(),
          title: ev.title || m.question,
          question: m.question,
          yesLabel: outcomes[0],
          noLabel: outcomes[1],
          bid, ask, last,
          indicative: prices[0] ?? null,
          volume: num(m.volume24hr) ?? num(m.volumeNum) ?? 0,
          liquidity: num(m.liquidityNum) ?? 0,
          startTime: m.gameStartTime || ev.startTime || null,
          closeTime: m.endDate || ev.endDate || null,
          live: Boolean(ev.live),
          resolved: false,
          url: ev.slug ? `https://polymarket.com/event/${ev.slug}` : null,
        });
      }
    }
  }
  return out;
}
