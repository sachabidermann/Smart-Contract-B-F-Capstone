// Kalshi adapter — public Trade API v2 market data (no auth needed for reads).
// Docs: https://docs.kalshi.com  — for tick-level data, use the authenticated WebSocket
// (wss://api.elections.kalshi.com/trade-api/ws/v2, channel "ticker") instead of polling.
const BASE = process.env.KALSHI_API_URL || "https://api.elections.kalshi.com/trade-api/v2";
// Game-winner series. Add more from https://kalshi.com/sports (e.g. KXEPLGAME, KXUCLGAME).
const SERIES = (process.env.KALSHI_SERIES || "KXNBAGAME,KXNFLGAME,KXNHLGAME,KXMLBGAME,KXNCAAFGAME,KXNCAAMBGAME").split(",");

const LEAGUE = (s) => s.replace(/^KX/, "").replace(/GAME$/, "");
// Kalshi has moved from integer cents (yes_bid: 56) to dollar strings (yes_bid_dollars: "0.5600"); handle both.
const px = (m, k) => {
  if (m[`${k}_dollars`] != null) return Number(m[`${k}_dollars`]);
  if (m[k] != null) return Number(m[k]) / 100;
  return null;
};

export async function fetchKalshi({ signal } = {}) {
  const out = [];
  for (const series of SERIES) {
    let cursor = "";
    do {
      const url = `${BASE}/markets?series_ticker=${series}&status=open&limit=200${cursor ? `&cursor=${cursor}` : ""}`;
      const res = await fetch(url, { signal, headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`kalshi ${series}: HTTP ${res.status}`);
      const body = await res.json();
      for (const m of body.markets || []) {
        const bid = px(m, "yes_bid"), ask = px(m, "yes_ask"), last = px(m, "last_price");
        out.push({
          source: "kalshi",
          ticker: m.ticker,
          league: LEAGUE(series),
          title: m.title,
          question: m.title,
          // Each Kalshi game market is "Will <team> win?" — YES = that team.
          yesLabel: m.yes_sub_title || "Yes",
          noLabel: m.no_sub_title || "No",
          bid: bid || null, ask: ask || null, last: last || null,
          indicative: null,
          volume: Number(m.volume_24h ?? m.volume ?? 0),
          liquidity: Number(m.liquidity_dollars ?? (m.liquidity ?? 0) / 100),
          startTime: null,
          closeTime: m.expected_expiration_time || m.close_time || null,
          live: m.status === "active" || m.status === "open",
          resolved: m.status === "settled" || m.status === "finalized",
          result: m.result || null,
          url: `https://kalshi.com/markets/${m.event_ticker || m.ticker}`,
        });
      }
      cursor = body.cursor || "";
    } while (cursor);
  }
  return out;
}
