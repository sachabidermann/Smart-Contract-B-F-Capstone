// Prints every market listed on the exchange with its current oracle price.
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

async function main() {
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", `${network.name}.json`)));
  const ex = await ethers.getContractAt("LeveragedOutcomeExchange", d.exchange);
  const oracle = await ethers.getContractAt("OutcomePriceOracle", d.oracle);
  const n = await ex.marketCount();
  console.log(`${n} markets, pool ${ethers.formatUnits(await ex.poolAssets(), 6)} mUSDC, available ${ethers.formatUnits(await ex.availableLiquidity(), 6)}`);
  for (let i = 0n; i < n; i++) {
    const id = await ex.marketIds(i);
    const m = await ex.markets(id);
    const [price, at] = await oracle.getPrice(id);
    console.log(`${id.slice(0, 10)}…  YES ${(Number(price) / 1e4).toFixed(1)}%  age ${at ? Math.floor(Date.now() / 1000) - Number(at) : "-"}s  max ${Number(m.maxLeverage) / 100}x  ${m.label}`);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
