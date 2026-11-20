// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IOutcomePriceOracle {
    function getPrice(bytes32 id) external view returns (uint64 price, uint64 updatedAt);
    function getResolution(bytes32 id) external view returns (bool resolved, bool yesWon);
}

/// @title LeveragedOutcomeExchange
/// @notice Leveraged long exposure to either side (YES / NO) of a live sports outcome market.
///
///   Prices are probabilities: YES price p in [0, 1e6], NO price = 1e6 - p. Both sides are modelled as
///   a LONG on that side's token, so every position has the same math:
///
///     notional   = collateral * leverage
///     size       = notional / entryPrice                 (synthetic outcome shares)
///     pnl(p)     = size * (p - entryPrice)
///     equity(p)  = collateral + pnl(p)
///     liquidate when equity(p) <= maintenanceMargin * size * p
///     => liqPrice = entry * (1 - 1/L) / (1 - mm)
///
///   The liquidity pool (LPs) is the counterparty. On open, the pool reserves the position's maximum
///   possible payout, size * (1e6 - entry), so the pool can always pay winners — even if the game ends
///   in one jump. If a gap blows through the liquidation price, the trader's loss is still capped at
///   their collateral (the pool just "wins" less), so there is no socialised bad debt.
contract LeveragedOutcomeExchange is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant PRICE = 1e6; // price precision (100%)
    uint256 public constant BPS = 10_000;
    uint256 public constant LEV = 100; // leverage precision: 250 = 2.5x

    enum Side {
        YES,
        NO
    }

    struct Market {
        bool listed;
        bool paused;
        uint32 maxLeverage; // in LEV units, e.g. 1000 = 10x
        uint64 tradingCutoff; // unix ts after which no new positions can be opened (e.g. 4th quarter)
        uint64 minPrice; // don't allow opening when side price is below this (lottery-ticket guard)
        uint64 maxPrice; // ...or above this (no upside left)
        uint256 openInterest; // sum of notionals
        uint256 maxOpenInterest;
        string label; // e.g. "NBA: LAL @ BOS — LAL win" (source ticker kept off-chain)
    }

    struct Position {
        address trader;
        bytes32 marketId;
        Side side;
        bool open;
        uint64 entryPrice; // side price at entry
        uint64 openedAt;
        uint128 collateral; // net of fees
        uint128 size; // outcome shares, 1e6 = 1 share paying $1 at resolution
        uint128 reserved; // max payout reserved from pool
    }

    IERC20 public immutable usdc;
    IOutcomePriceOracle public oracle;

    // ---- risk params ----
    uint256 public maintenanceMarginBps = 500; // 5% of current notional
    uint256 public openFeeBps = 20; // 0.20% of notional
    uint256 public closeFeeBps = 20;
    uint256 public liquidationRewardBps = 500; // 5% of collateral to liquidator
    uint256 public maxPriceAge = 30; // seconds; MegaETH blocks are fast so keepers can push often
    uint256 public maxUtilizationBps = 8_000; // pool can reserve at most 80% of its assets
    uint256 public minCollateral = 1e6; // 1 USDC

    // ---- pool accounting ----
    uint256 public poolAssets; // LP-owned USDC (excludes trader collateral)
    uint256 public reservedLiquidity; // sum of open positions' max payouts
    uint256 public totalLpShares;
    mapping(address => uint256) public lpShares;

    mapping(bytes32 => Market) public markets;
    bytes32[] public marketIds;
    mapping(uint256 => Position) public positions;
    uint256 public nextPositionId = 1;
    mapping(address => uint256[]) internal _traderPositions;

    // ---- events ----
    event MarketListed(bytes32 indexed id, string label, uint32 maxLeverage, uint64 tradingCutoff);
    event MarketUpdated(bytes32 indexed id);
    event PositionOpened(
        uint256 indexed id,
        address indexed trader,
        bytes32 indexed marketId,
        Side side,
        uint256 collateral,
        uint256 leverage,
        uint256 entryPrice,
        uint256 size,
        uint256 liqPrice
    );
    event PositionClosed(uint256 indexed id, uint256 exitPrice, int256 pnl, uint256 payout);
    event PositionLiquidated(uint256 indexed id, address indexed liquidator, uint256 price, uint256 reward);
    event PositionSettled(uint256 indexed id, bool won, uint256 payout);
    event CollateralAdded(uint256 indexed id, uint256 amount, uint256 newLiqPrice);
    event LiquidityAdded(address indexed lp, uint256 assets, uint256 shares);
    event LiquidityRemoved(address indexed lp, uint256 assets, uint256 shares);
    event ParamsUpdated();

    // ---- errors ----
    error MarketNotTradable();
    error StalePrice();
    error PriceOutOfRange();
    error BadLeverage();
    error CollateralTooSmall();
    error PoolCapacity();
    error OpenInterestCap();
    error NotOwnerOfPosition();
    error PositionNotOpen();
    error NotLiquidatable();
    error MarketResolved();
    error MarketNotResolved();
    error InsufficientShares();
    error Utilization();

    constructor(address owner_, IERC20 usdc_, IOutcomePriceOracle oracle_) Ownable(owner_) {
        usdc = usdc_;
        oracle = oracle_;
    }

    // =====================================================================
    //                              ADMIN
    // =====================================================================

    function listMarket(
        bytes32 id,
        string calldata label,
        uint32 maxLeverage,
        uint64 tradingCutoff,
        uint256 maxOpenInterest
    ) external onlyOwner {
        require(!markets[id].listed, "listed");
        require(maxLeverage >= LEV && maxLeverage <= 50 * LEV, "lev");
        markets[id] = Market({
            listed: true,
            paused: false,
            maxLeverage: maxLeverage,
            tradingCutoff: tradingCutoff,
            minPrice: 30_000, // 3%
            maxPrice: 970_000, // 97%
            openInterest: 0,
            maxOpenInterest: maxOpenInterest,
            label: label
        });
        marketIds.push(id);
        emit MarketListed(id, label, maxLeverage, tradingCutoff);
    }

    function updateMarket(
        bytes32 id,
        bool paused,
        uint32 maxLeverage,
        uint64 tradingCutoff,
        uint64 minPrice,
        uint64 maxPrice,
        uint256 maxOpenInterest
    ) external onlyOwner {
        Market storage m = markets[id];
        require(m.listed, "!listed");
        require(maxLeverage >= LEV && maxLeverage <= 50 * LEV, "lev");
        require(minPrice < maxPrice && maxPrice < PRICE, "range");
        m.paused = paused;
        m.maxLeverage = maxLeverage;
        m.tradingCutoff = tradingCutoff;
        m.minPrice = minPrice;
        m.maxPrice = maxPrice;
        m.maxOpenInterest = maxOpenInterest;
        emit MarketUpdated(id);
    }

    function setRiskParams(
        uint256 maintenanceMarginBps_,
        uint256 openFeeBps_,
        uint256 closeFeeBps_,
        uint256 liquidationRewardBps_,
        uint256 maxPriceAge_,
        uint256 maxUtilizationBps_,
        uint256 minCollateral_
    ) external onlyOwner {
        require(maintenanceMarginBps_ > 0 && maintenanceMarginBps_ < 5_000, "mm");
        require(openFeeBps_ <= 200 && closeFeeBps_ <= 200, "fee");
        require(liquidationRewardBps_ <= 2_000, "liq");
        require(maxUtilizationBps_ <= BPS, "util");
        maintenanceMarginBps = maintenanceMarginBps_;
        openFeeBps = openFeeBps_;
        closeFeeBps = closeFeeBps_;
        liquidationRewardBps = liquidationRewardBps_;
        maxPriceAge = maxPriceAge_;
        maxUtilizationBps = maxUtilizationBps_;
        minCollateral = minCollateral_;
        emit ParamsUpdated();
    }

    function setOracle(IOutcomePriceOracle oracle_) external onlyOwner {
        oracle = oracle_;
        emit ParamsUpdated();
    }

    // =====================================================================
    //                          LIQUIDITY POOL
    // =====================================================================

    /// @notice Deposit USDC to be the counterparty to traders. Earns fees + trader losses.
    /// @dev Share price uses realised pool assets only (unrealised trader PnL is ignored) — fine for a
    ///      testnet; production should mark open positions to market or use epoch-based withdrawals.
    function addLiquidity(uint256 assets) external nonReentrant returns (uint256 shares) {
        require(assets > 0, "zero");
        shares = totalLpShares == 0 || poolAssets == 0 ? assets : (assets * totalLpShares) / poolAssets;
        usdc.safeTransferFrom(msg.sender, address(this), assets);
        poolAssets += assets;
        totalLpShares += shares;
        lpShares[msg.sender] += shares;
        emit LiquidityAdded(msg.sender, assets, shares);
    }

    function removeLiquidity(uint256 shares) external nonReentrant returns (uint256 assets) {
        if (shares == 0 || shares > lpShares[msg.sender]) revert InsufficientShares();
        assets = (shares * poolAssets) / totalLpShares;
        // Reserved liquidity must remain covered after the withdrawal.
        if (reservedLiquidity * BPS > (poolAssets - assets) * maxUtilizationBps) revert Utilization();
        lpShares[msg.sender] -= shares;
        totalLpShares -= shares;
        poolAssets -= assets;
        usdc.safeTransfer(msg.sender, assets);
        emit LiquidityRemoved(msg.sender, assets, shares);
    }

    // =====================================================================
    //                             TRADING
    // =====================================================================

    /// @param collateral USDC amount (6 decimals), fee is taken out of it
    /// @param leverage   in LEV units (100 = 1x, 1000 = 10x)
    /// @param maxEntry   slippage guard: revert if side price > maxEntry
    function openPosition(bytes32 marketId, Side side, uint256 collateral, uint256 leverage, uint256 maxEntry)
        external
        nonReentrant
        returns (uint256 id)
    {
        Market storage m = markets[marketId];
        if (!m.listed || m.paused || block.timestamp >= m.tradingCutoff) revert MarketNotTradable();
        if (leverage < LEV || leverage > m.maxLeverage) revert BadLeverage();

        uint256 price = _sidePrice(marketId, side);
        if (price < m.minPrice || price > m.maxPrice || price > maxEntry) revert PriceOutOfRange();

        usdc.safeTransferFrom(msg.sender, address(this), collateral);

        uint256 fee = (collateral * leverage / LEV) * openFeeBps / BPS;
        uint256 netCollateral = collateral - fee;
        if (netCollateral < minCollateral) revert CollateralTooSmall();
        poolAssets += fee;

        uint256 notional = netCollateral * leverage / LEV;
        uint256 size = notional * PRICE / price;
        // Max payout from pool if this side resolves to 1.0.
        uint256 reserve = size * (PRICE - price) / PRICE;

        if ((reservedLiquidity + reserve) * BPS > poolAssets * maxUtilizationBps) revert PoolCapacity();
        if (m.openInterest + notional > m.maxOpenInterest) revert OpenInterestCap();
        reservedLiquidity += reserve;
        m.openInterest += notional;

        id = nextPositionId++;
        positions[id] = Position({
            trader: msg.sender,
            marketId: marketId,
            side: side,
            open: true,
            entryPrice: uint64(price),
            openedAt: uint64(block.timestamp),
            collateral: uint128(netCollateral),
            size: uint128(size),
            reserved: uint128(reserve)
        });
        _traderPositions[msg.sender].push(id);

        emit PositionOpened(id, msg.sender, marketId, side, netCollateral, leverage, price, size, liquidationPrice(id));
    }

    /// @notice Top up margin to push the liquidation price further away.
    function addCollateral(uint256 id, uint256 amount) external nonReentrant {
        Position storage p = positions[id];
        if (!p.open) revert PositionNotOpen();
        if (p.trader != msg.sender) revert NotOwnerOfPosition();
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        p.collateral += uint128(amount);
        emit CollateralAdded(id, amount, liquidationPrice(id));
    }

    function closePosition(uint256 id, uint256 minExit) external nonReentrant {
        Position storage p = positions[id];
        if (!p.open) revert PositionNotOpen();
        if (p.trader != msg.sender) revert NotOwnerOfPosition();
        (bool resolved,) = oracle.getResolution(p.marketId);
        if (resolved) revert MarketResolved(); // use settle()

        uint256 price = _sidePrice(p.marketId, p.side);
        if (price < minExit) revert PriceOutOfRange();

        int256 pnl = _pnl(p, price);
        uint256 fee = uint256(p.size) * price / PRICE * closeFeeBps / BPS;
        int256 gross = int256(uint256(p.collateral)) + pnl - int256(fee);
        uint256 payout = gross > 0 ? uint256(gross) : 0;

        _finalize(id, payout);
        emit PositionClosed(id, price, pnl, payout);
    }

    /// @notice Anyone can liquidate an under-margined position and earn a reward.
    function liquidate(uint256 id) external nonReentrant {
        Position storage p = positions[id];
        if (!p.open) revert PositionNotOpen();
        uint256 price = _sidePrice(p.marketId, p.side);
        if (!_isLiquidatable(p, price)) revert NotLiquidatable();

        uint256 reward = uint256(p.collateral) * liquidationRewardBps / BPS;
        // Trader gets nothing; liquidator gets reward; remaining collateral goes to the pool.
        _finalize(id, 0);
        // _finalize credited the full collateral to the pool; pay the liquidator out of it.
        poolAssets -= reward;
        usdc.safeTransfer(msg.sender, reward);
        emit PositionLiquidated(id, msg.sender, price, reward);
    }

    /// @notice Settle a position after the oracle resolves the market (side price is 0 or 1e6).
    function settle(uint256 id) external nonReentrant {
        Position storage p = positions[id];
        if (!p.open) revert PositionNotOpen();
        (bool resolved, bool yesWon) = oracle.getResolution(p.marketId);
        if (!resolved) revert MarketNotResolved();
        bool won = (p.side == Side.YES) == yesWon;
        uint256 price = won ? PRICE : 0;
        int256 gross = int256(uint256(p.collateral)) + _pnl(p, price);
        uint256 payout = gross > 0 ? uint256(gross) : 0;
        _finalize(id, payout);
        emit PositionSettled(id, won, payout);
    }

    // =====================================================================
    //                              VIEWS
    // =====================================================================

    /// @notice Side price at which the position becomes liquidatable.
    function liquidationPrice(uint256 id) public view returns (uint256) {
        Position storage p = positions[id];
        // equity(q) = C + S(q - E)/P ; maint(q) = mm * S q / P
        // C + S q/P - S E/P = mm S q / P  =>  q = (S E / P - C) * P / (S (1 - mm))
        uint256 sE = uint256(p.size) * p.entryPrice / PRICE;
        if (sE <= p.collateral) return 0; // 1x or over-collateralised: can't be liquidated
        return (sE - p.collateral) * PRICE * BPS / (uint256(p.size) * (BPS - maintenanceMarginBps));
    }

    function isLiquidatable(uint256 id) external view returns (bool) {
        Position storage p = positions[id];
        if (!p.open) return false;
        (uint64 yes, uint64 updatedAt) = oracle.getPrice(p.marketId);
        if (block.timestamp - updatedAt > maxPriceAge) return false;
        uint256 price = p.side == Side.YES ? yes : PRICE - yes;
        return _isLiquidatable(p, price);
    }

    function positionValue(uint256 id) external view returns (uint256 price, int256 pnl, int256 equity, uint256 liqPrice) {
        Position storage p = positions[id];
        (uint64 yes,) = oracle.getPrice(p.marketId);
        price = p.side == Side.YES ? yes : PRICE - yes;
        pnl = _pnl(p, price);
        equity = int256(uint256(p.collateral)) + pnl;
        liqPrice = liquidationPrice(id);
    }

    struct PositionView {
        uint256 id;
        Position position;
        uint256 liqPrice;
    }

    /// @notice Keeper helper: one eth_call finds every position in [fromId, toId] that can be
    ///         liquidated or settled. Keeps keepers well under public RPC read limits.
    function scanPositions(uint256 fromId, uint256 toId)
        external
        view
        returns (uint256[] memory liquidatable, uint256[] memory settleable)
    {
        uint256 last = nextPositionId - 1;
        if (toId > last) toId = last;
        if (fromId == 0) fromId = 1;
        uint256 n = toId >= fromId ? toId - fromId + 1 : 0;
        liquidatable = new uint256[](n);
        settleable = new uint256[](n);
        uint256 nl;
        uint256 ns;
        for (uint256 id = fromId; id <= toId; ++id) {
            Position storage p = positions[id];
            if (!p.open) continue;
            (bool resolved,) = oracle.getResolution(p.marketId);
            if (resolved) {
                settleable[ns++] = id;
                continue;
            }
            (uint64 yes, uint64 updatedAt) = oracle.getPrice(p.marketId);
            if (updatedAt == 0 || block.timestamp - updatedAt > maxPriceAge) continue;
            if (_isLiquidatable(p, p.side == Side.YES ? yes : PRICE - yes)) liquidatable[nl++] = id;
        }
        assembly {
            mstore(liquidatable, nl)
            mstore(settleable, ns)
        }
    }

    /// @notice UI helper: a trader's newest positions (skipping `offset`), with liquidation prices,
    ///         in one eth_call.
    function getTraderPositions(address trader, uint256 offset, uint256 limit)
        external
        view
        returns (PositionView[] memory out)
    {
        uint256[] storage ids = _traderPositions[trader];
        uint256 total = ids.length;
        if (offset >= total) return new PositionView[](0);
        uint256 n = total - offset < limit ? total - offset : limit;
        out = new PositionView[](n);
        for (uint256 i; i < n; ++i) {
            uint256 id = ids[total - 1 - offset - i];
            out[i] = PositionView({id: id, position: positions[id], liqPrice: liquidationPrice(id)});
        }
    }

    function traderPositions(address trader) external view returns (uint256[] memory) {
        return _traderPositions[trader];
    }

    function marketCount() external view returns (uint256) {
        return marketIds.length;
    }

    function availableLiquidity() external view returns (uint256) {
        uint256 cap = poolAssets * maxUtilizationBps / BPS;
        return cap > reservedLiquidity ? cap - reservedLiquidity : 0;
    }

    // =====================================================================
    //                             INTERNAL
    // =====================================================================

    function _sidePrice(bytes32 marketId, Side side) internal view returns (uint256) {
        (bool resolved,) = oracle.getResolution(marketId);
        if (resolved) revert MarketResolved();
        (uint64 yes, uint64 updatedAt) = oracle.getPrice(marketId);
        if (updatedAt == 0 || block.timestamp - updatedAt > maxPriceAge) revert StalePrice();
        return side == Side.YES ? yes : PRICE - yes;
    }

    function _pnl(Position storage p, uint256 price) internal view returns (int256) {
        return (int256(price) - int256(uint256(p.entryPrice))) * int256(uint256(p.size)) / int256(PRICE);
    }

    function _isLiquidatable(Position storage p, uint256 price) internal view returns (bool) {
        int256 equity = int256(uint256(p.collateral)) + _pnl(p, price);
        int256 maint = int256(uint256(p.size) * price / PRICE * maintenanceMarginBps / BPS);
        return equity <= maint;
    }

    /// @dev Releases reserve + OI and moves value between trader collateral and the pool.
    function _finalize(uint256 id, uint256 payout) internal {
        Position storage p = positions[id];
        p.open = false;
        reservedLiquidity -= p.reserved;
        Market storage m = markets[p.marketId];
        uint256 notional = uint256(p.size) * p.entryPrice / PRICE;
        m.openInterest = m.openInterest > notional ? m.openInterest - notional : 0;

        uint256 c = p.collateral;
        if (payout > c) {
            poolAssets -= (payout - c); // trader profit paid by pool (always <= reserved)
        } else {
            poolAssets += (c - payout); // trader loss to pool
        }
        if (payout > 0) usdc.safeTransfer(p.trader, payout);
    }
}
