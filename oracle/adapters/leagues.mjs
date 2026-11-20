// Typical game lengths (wall-clock), used to estimate start/end when a venue only gives one of them.
export const GAME_HOURS = { NBA: 2.5, NFL: 3.5, NHL: 2.75, MLB: 3, CFB: 3.75, NCAAF: 3.75, CBB: 2.25, NCAAMB: 2.25, EPL: 2, SOCCER: 2 };
export const gameMs = (league) => (GAME_HOURS[league] || 3) * 3600_000;
