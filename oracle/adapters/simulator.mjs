// Synthetic live games for demos and offline testing. Each game's win probability follows a
// random walk whose volatility rises as the clock runs down, with occasional scoring jumps,
// then resolves to 0 or 1 at full time and is replaced by a new game.
const TEAMS = {
  NBA: ["Harbor Hawks", "Desert Suns", "Metro Knights", "River Kings", "Bay Comets", "Peak Wolves"],
  NFL: ["Iron Rams", "Coast Sharks", "Prairie Bison", "Steel Eagles", "Lake Pilots", "Canyon Mustangs"],
  NHL: ["Frost Owls", "North Blades", "Glacier Bears", "Harbor Pucks"],
  SOCCER: ["Athletic Rovers", "City Wanderers", "United Foxes", "Real Mariners"],
};
const GAME_SECONDS = Number(process.env.SIM_GAME_SECONDS || 900); // 15 min "games" for demos

let seq = 0;
const rand = (a, b) => a + Math.random() * (b - a);
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];

function newGame(now, offset = 0) {
  const league = pick(Object.keys(TEAMS));
  const home = pick(TEAMS[league]);
  let away = pick(TEAMS[league]);
  while (away === home) away = pick(TEAMS[league]);
  const start = now - offset * 1000;
  return {
    ticker: `SIM-${league}-${++seq}-${Math.floor(start / 1000)}`,
    league, home, away, start,
    end: start + GAME_SECONDS * 1000,
    p: rand(0.3, 0.7), // home win prob (YES)
    resolved: false,
    resolvedAt: null,
  };
}

export function createSimulator(count = Number(process.env.SIM_GAMES || 8)) {
  const now = Date.now();
  // Stagger games so some are early, some are in crunch time.
  let games = Array.from({ length: count }, (_, i) => newGame(now, (i / count) * GAME_SECONDS * 0.9));

  function step() {
    const t = Date.now();
    for (const g of games) {
      if (g.resolved) continue;
      const remaining = Math.max(0, (g.end - t) / 1000);
      if (remaining === 0) {
        g.resolved = true;
        g.resolvedAt = t;
        g.p = Math.random() < g.p ? 1 : 0;
        continue;
      }
      const frac = remaining / GAME_SECONDS;
      // Diffusion toward 0/1 as time runs out: vol ~ 1/sqrt(remaining fraction)
      const vol = 0.006 / Math.sqrt(Math.max(frac, 0.02));
      let logit = Math.log(g.p / (1 - g.p)) + vol * 4 * (Math.random() - 0.5) * 2;
      if (Math.random() < 0.015) logit += (Math.random() < 0.5 ? -1 : 1) * rand(0.2, 0.6); // scoring play
      g.p = Math.min(0.995, Math.max(0.005, 1 / (1 + Math.exp(-logit))));
    }
    // Replace games 60s after they resolve so the UI shows the result.
    games = games.map((g) => (g.resolved && t - g.resolvedAt > 60_000 ? newGame(t) : g));
  }

  async function fetchSim() {
    step();
    return games.map((g) => {
      const spread = 0.01;
      return {
        source: "sim",
        ticker: g.ticker,
        league: g.league,
        title: `${g.away} @ ${g.home}`,
        question: `Will ${g.home} beat ${g.away}?`,
        yesLabel: g.home,
        noLabel: g.away,
        bid: g.resolved ? g.p : Math.max(0, g.p - spread / 2),
        ask: g.resolved ? g.p : Math.min(1, g.p + spread / 2),
        last: g.p,
        indicative: g.p,
        volume: 0, liquidity: 0,
        startTime: new Date(g.start).toISOString(),
        closeTime: new Date(g.end).toISOString(),
        live: !g.resolved,
        resolved: g.resolved,
        result: g.resolved ? (g.p === 1 ? "yes" : "no") : null,
        url: null,
      };
    });
  }
  return fetchSim;
}
