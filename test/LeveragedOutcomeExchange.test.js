const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

const U = (n) => ethers.parseUnits(String(n), 6);
const P = (x) => BigInt(Math.round(x * 1e6)); // probability -> 1e6
const YES = 0, NO = 1;
const MID = ethers.id("polymarket:nba-lal-bos-2026-11-20");

describe("LeveragedOutcomeExchange", () => {
  let owner, keeper, lp, alice, bob, usdc, oracle, ex;

  async function push(yes) {
    await oracle.connect(keeper).pushPrices([MID], [P(yes)]);
  }

  beforeEach(async () => {
    [owner, keeper, lp, alice, bob] = await ethers.getSigners();
    usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
    oracle = await (await ethers.getContractFactory("OutcomePriceOracle")).deploy(owner.address);
    ex = await (await ethers.getContractFactory("LeveragedOutcomeExchange")).deploy(
      owner.address, await usdc.getAddress(), await oracle.getAddress());
    await oracle.setKeeper(keeper.address, true);
    await oracle.setMaxJump(0); // tests move prices freely

    const cutoff = (await time.latest()) + 3 * 3600;
    await ex.listMarket(MID, "NBA: LAL @ BOS — LAL win", 2000, cutoff, U(1_000_000));

    for (const s of [lp, alice, bob]) {
      await usdc.faucet(s.address, U(100_000));
      await usdc.connect(s).approve(await ex.getAddress(), ethers.MaxUint256);
    }
    await ex.connect(lp).addLiquidity(U(100_000));
    await push(0.5);
  });

  it("opens a 10x YES position with correct size, reserve and liquidation price", async () => {
    await ex.connect(alice).openPosition(MID, YES, U(100), 1000, P(0.51));
    const pos = await ex.positions(1);
    const fee = U(100) * 10n * 20n / 10000n; // 0.2% of $1000 notional = $2
    expect(pos.collateral).to.equal(U(100) - fee);
    const notional = (U(100) - fee) * 10n;
    expect(pos.size).to.equal(notional * 1_000_000n / P(0.5));
    // liq = E(1-1/L)/(1-mm) = 0.5*0.9/0.95 ≈ 0.47368
    const liq = await ex.liquidationPrice(1);
    expect(Number(liq) / 1e6).to.be.closeTo(0.5 * 0.9 / 0.95, 1e-5);
    expect(await ex.reservedLiquidity()).to.equal(pos.size / 2n);
  });

  it("closes in profit when the price moves in favour", async () => {
    await ex.connect(alice).openPosition(MID, YES, U(100), 1000, P(1));
    await push(0.55); // +10% on underlying, ~+100% on 10x
    const before = await usdc.balanceOf(alice.address);
    await ex.connect(alice).closePosition(1, 0);
    const gain = (await usdc.balanceOf(alice.address)) - before;
    expect(gain).to.be.greaterThan(U(190));
    expect(await ex.reservedLiquidity()).to.equal(0);
  });

  it("NO side profits when YES drops", async () => {
    await ex.connect(alice).openPosition(MID, NO, U(100), 500, P(1)); // NO @ 0.5, 5x
    await push(0.4); // NO -> 0.6
    const [price, pnl] = await ex.positionValue(1);
    expect(price).to.equal(P(0.6));
    expect(pnl).to.equal(U(99)); // $99 net collateral * 5x / 0.5 = 990 shares * +0.10
  });

  it("liquidates once price crosses the liquidation price and pays the liquidator", async () => {
    await ex.connect(alice).openPosition(MID, YES, U(100), 1000, P(1));
    const liq = await ex.liquidationPrice(1);
    await push(Number(liq + 1000n) / 1e6);
    expect(await ex.isLiquidatable(1)).to.equal(false);
    await expect(ex.connect(bob).liquidate(1)).to.be.revertedWithCustomError(ex, "NotLiquidatable");

    await push(Number(liq - 100n) / 1e6);
    expect(await ex.isLiquidatable(1)).to.equal(true);
    const pool0 = await ex.poolAssets();
    const bob0 = await usdc.balanceOf(bob.address);
    await ex.connect(bob).liquidate(1);
    const reward = (await usdc.balanceOf(bob.address)) - bob0;
    const coll = (await ex.positions(1)).collateral;
    expect(reward).to.equal(coll * 500n / 10000n);
    expect((await ex.poolAssets()) - pool0).to.equal(coll - reward);
    expect((await ex.positions(1)).open).to.equal(false);
  });

  it("caps loss at collateral when the game ends in a gap (no bad debt)", async () => {
    await ex.connect(alice).openPosition(MID, YES, U(100), 2000, P(1));
    const pool0 = await ex.poolAssets();
    await oracle.resolve(MID, false); // LAL loses: YES -> 0 instantly, never liquidated
    await ex.settle(1);
    const coll = (await ex.positions(1)).collateral;
    expect(await ex.poolAssets()).to.equal(pool0 + coll);
  });

  it("pays full max payout from the reserve when the side wins", async () => {
    await ex.connect(alice).openPosition(MID, YES, U(100), 1000, P(1));
    const pos = await ex.positions(1);
    await oracle.resolve(MID, true);
    const a0 = await usdc.balanceOf(alice.address);
    await ex.settle(1);
    expect((await usdc.balanceOf(alice.address)) - a0).to.equal(pos.collateral + pos.reserved);
  });

  it("rejects new positions after the trading cutoff, on stale prices, and outside price bands", async () => {
    await time.increase(31);
    await expect(ex.connect(alice).openPosition(MID, YES, U(100), 200, P(1)))
      .to.be.revertedWithCustomError(ex, "StalePrice");
    await push(0.99);
    await expect(ex.connect(alice).openPosition(MID, YES, U(100), 200, P(1)))
      .to.be.revertedWithCustomError(ex, "PriceOutOfRange");
    await time.increase(3 * 3600);
    await push(0.5);
    await expect(ex.connect(alice).openPosition(MID, YES, U(100), 200, P(1)))
      .to.be.revertedWithCustomError(ex, "MarketNotTradable");
  });

  it("enforces max leverage and pool utilisation", async () => {
    await expect(ex.connect(alice).openPosition(MID, YES, U(100), 2100, P(1)))
      .to.be.revertedWithCustomError(ex, "BadLeverage");
    // $5k @20x = $100k notional at 0.5 → reserve ≈ $100k > 80% of pool
    await expect(ex.connect(alice).openPosition(MID, YES, U(5000), 2000, P(1)))
      .to.be.revertedWithCustomError(ex, "PoolCapacity");
  });

  it("LP cannot withdraw liquidity backing open positions", async () => {
    await ex.connect(alice).openPosition(MID, YES, U(2000), 2000, P(1));
    const shares = await ex.lpShares(lp.address);
    await expect(ex.connect(lp).removeLiquidity(shares)).to.be.revertedWithCustomError(ex, "Utilization");
  });

  it("oracle circuit breaker blocks absurd jumps", async () => {
    await oracle.setMaxJump(P(0.35));
    await expect(push(0.95)).to.be.revertedWithCustomError(oracle, "JumpTooLarge");
    await expect(oracle.connect(alice).pushPrices([MID], [P(0.5)])).to.be.revertedWithCustomError(oracle, "NotKeeper");
  });

  it("adding collateral lowers the liquidation price", async () => {
    await ex.connect(alice).openPosition(MID, YES, U(100), 1000, P(1));
    const l0 = await ex.liquidationPrice(1);
    await ex.connect(alice).addCollateral(1, U(100));
    expect(await ex.liquidationPrice(1)).to.be.lessThan(l0);
  });

  it("scanPositions and getTraderPositions batch reads for keepers and the UI", async () => {
    await ex.connect(alice).openPosition(MID, YES, U(100), 1000, P(1));
    await ex.connect(alice).openPosition(MID, YES, U(100), 200, P(1));
    await ex.connect(bob).openPosition(MID, NO, U(100), 500, P(1));
    let [liq, settle] = await ex.scanPositions(1, 100);
    expect(liq.length).to.equal(0);
    await push(0.47); // below 10x liq (~0.4737), above 2x liq
    [liq, settle] = await ex.scanPositions(1, 100);
    expect(liq.map(Number)).to.deep.equal([1]);
    const views = await ex.getTraderPositions(alice.address, 0, 10);
    expect(views.map((v) => Number(v.id))).to.deep.equal([2, 1]); // newest first
    expect(views[1].liqPrice).to.equal(await ex.liquidationPrice(1));
    expect((await ex.getTraderPositions(alice.address, 1, 10)).length).to.equal(1);
    await oracle.resolve(MID, true);
    [liq, settle] = await ex.scanPositions(1, 100);
    expect(settle.map(Number)).to.deep.equal([1, 2, 3]);
  });
});
