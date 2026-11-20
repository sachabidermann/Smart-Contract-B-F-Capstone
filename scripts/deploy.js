// Deploys MockUSDC + OutcomePriceOracle + LeveragedOutcomeExchange and seeds the LP pool.
//   npm run deploy:megaeth            (reads DEPLOYER_KEY from .env)
// Optional env: KEEPER_ADDRESS (defaults to deployer), SEED_LIQUIDITY (USDC, default 250000)
const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

async function main() {
  const [deployer] = await ethers.getSigners();
  const keeper = process.env.KEEPER_ADDRESS || deployer.address;
  const seed = ethers.parseUnits(process.env.SEED_LIQUIDITY || "250000", 6);
  if (!deployer) throw new Error("No deployer account — set DEPLOYER_KEY in .env");
  const { chainId } = await ethers.provider.getNetwork();
  const isMega = Number(chainId) === 6343 || Number(chainId) === 4326;
  const explorer = Number(chainId) === 6343 ? "https://testnet-mega.etherscan.io" : Number(chainId) === 4326 ? "https://mega.etherscan.io" : null;
  const link = (kind, x) => (explorer ? `${explorer}/${kind}/${x}` : x);
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log(`Network ${network.name} (chain ${chainId}) — deployer ${deployer.address}`);
  console.log(`Balance: ${ethers.formatEther(balance)} ETH`);
  if (balance === 0n) {
    throw new Error(isMega ? `Deployer has no ETH. Get testnet ETH at https://testnet.megaeth.com for ${deployer.address}` : "Deployer has no ETH");
  }

  const usdc = await (await ethers.getContractFactory("MockUSDC")).deploy();
  await usdc.waitForDeployment();
  console.log("MockUSDC                ", link("address", await usdc.getAddress()));

  const oracle = await (await ethers.getContractFactory("OutcomePriceOracle")).deploy(deployer.address);
  await oracle.waitForDeployment();
  console.log("OutcomePriceOracle      ", link("address", await oracle.getAddress()));

  const ex = await (await ethers.getContractFactory("LeveragedOutcomeExchange")).deploy(
    deployer.address, await usdc.getAddress(), await oracle.getAddress());
  await ex.waitForDeployment();
  console.log("LeveragedOutcomeExchange", link("address", await ex.getAddress()));

  await (await oracle.setKeeper(keeper, true)).wait();
  console.log("Keeper allowed:", keeper);

  // Seed the counterparty pool with test USDC (faucet is capped at 100k per call).
  let left = seed;
  while (left > 0n) {
    const amt = left > 100_000_000_000n ? 100_000_000_000n : left;
    await (await usdc.faucet(deployer.address, amt)).wait();
    left -= amt;
  }
  await (await usdc.approve(await ex.getAddress(), seed)).wait();
  await (await ex.addLiquidity(seed)).wait();
  console.log(`Seeded pool with ${ethers.formatUnits(seed, 6)} mUSDC`);

  const out = {
    network: network.name,
    chainId: Number(chainId),
    rpcUrl: network.config.url,
    deployer: deployer.address,
    keeper,
    usdc: await usdc.getAddress(),
    oracle: await oracle.getAddress(),
    exchange: await ex.getAddress(),
    explorerUrl: explorer,
    faucetUrl: Number(chainId) === 6343 ? "https://testnet.megaeth.com" : null,
    wsUrl: Number(chainId) === 6343 ? "wss://carrot.megaeth.com/ws" : null,
    networkName: Number(chainId) === 6343 ? "MegaETH Testnet" : network.name,
    deployedAt: new Date().toISOString(),
  };
  const spent = balance - (await ethers.provider.getBalance(deployer.address));
  console.log(`Gas spent: ${ethers.formatEther(spent)} ETH`);
  const file = path.join(__dirname, "..", "deployments", `${network.name}.json`);
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log("Wrote", path.relative(process.cwd(), file));
}

main().catch((e) => { console.error(e); process.exit(1); });
