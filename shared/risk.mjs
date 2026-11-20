// Pure position math shared by the browser UI and the Node keeper. Mirrors
// LeveragedOutcomeExchange.sol exactly (prices are probabilities in [0, 1]).

export const DEFAULT_PARAMS = {
  maintenanceMargin: 0.05, // 5% of current notional
  openFee: 0.002,          // 0.20% of notional
  closeFee: 0.002,
  liquidationReward: 0.05, // 5% of collateral
};

/** Side price: YES = p, NO = 1 - p. */
export const sidePrice = (yes, side) => (side === "YES" ? yes : 1 - yes);

/** Quote a new position before opening it. */
export function quote({ yes, side, collateral, leverage, params = DEFAULT_PARAMS }) {
  const entry = sidePrice(yes, side);
  const fee = collateral * leverage * params.openFee;
  const net = collateral - fee;
  const notional = net * leverage;
  const size = entry > 0 ? notional / entry : 0;
  const maxPayout = net + size * (1 - entry);
  const liq = liquidationPrice({ entry, size, collateral: net, params });
  return {
    entry, fee, collateral: net, notional, size, maxPayout,
    maxReturn: maxPayout / collateral - 1,
    liqSidePrice: liq,
    // Liquidation threshold expressed as YES price (what the UI charts)
    liqYesPrice: side === "YES" ? liq : 1 - liq,
    distanceToLiq: entry > 0 ? (entry - liq) / entry : 0,
  };
}

/** entry * (1 - 1/L) / (1 - mm), generalised for any collateral. */
export function liquidationPrice({ entry, size, collateral, params = DEFAULT_PARAMS }) {
  const sE = size * entry;
  if (sE <= collateral) return 0;
  return (sE - collateral) / (size * (1 - params.maintenanceMargin));
}

export function markToMarket(pos, yes, params = DEFAULT_PARAMS) {
  const price = sidePrice(yes, pos.side);
  const pnl = pos.size * (price - pos.entry);
  const equity = pos.collateral + pnl;
  const maint = pos.size * price * params.maintenanceMargin;
  return { price, pnl, equity, roe: pnl / pos.collateral, liquidatable: equity <= maint };
}

/**
 * Suggested max leverage for a live market. Leverage on a binary outcome is most dangerous
 * near the extremes and near the final whistle (prices gap to 0/1), so scale it down over the last 30 minutes.
 */
export function suggestedMaxLeverage({ yes, secondsToClose, hardCap = 20 }) {
  const edge = Math.min(yes, 1 - yes); // 0.5 at a coin flip, ->0 near certainty
  const priceFactor = Math.min(1, edge / 0.25);
  const timeFactor = secondsToClose == null ? 1 : Math.max(0.1, Math.min(1, secondsToClose / 1800));
  return Math.max(1, Math.floor(hardCap * priceFactor * timeFactor));
}
