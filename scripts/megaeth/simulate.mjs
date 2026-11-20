// End-to-end dry run of the whole protocol on the LIVE MegaETH testnet EVM, without spending gas.
// Uses eth_callMany (ordered calls against shared simulated state) with a balance override, so it
// needs no funded wallet. Proves the bytecode deploys and behaves correctly under MegaEVM rules
// (dual gas model, volatile-data detention, 98/100 forwarding), and prints real gas estimates.
//
//   npm run simulate:megaeth
import { readFileSync } from "node:fs";
import { Interface, Wallet, getCreateAddress, toBeHex, id as keccakId, AbiCoder, formatEther } from "ethers";
import { MEGAETH_TESTNET } from "../../oracle/megaeth.mjs";

const RPC = process.env.MEGAETH_RPC_URL || MEGAETH_TESTNET.rpcUrl;
const art = (n) => JSON.parse(readFileSync(new URL(`../../artifacts/contracts/${n}.sol/${n}.json`, import.meta.url)));
const rpc = async (method, params) => {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
};

const USDC = art("MockUSDC"), ORACLE = art("OutcomePriceOracle"), EX = art("LeveragedOutcomeExchange");
const iU = new Interface(USDC.abi), iO = new Interface(ORACLE.abi), iE = new Interface(EX.abi);
const coder = AbiCoder.defaultAbiCoder();

const D = Wallet.createRandom().address; // deployer / owner / keeper
const T = Wallet.createRandom().address; // trader
const L = Wallet.createRandom().address; // liquidator
const usdc = getCreateAddress({ from: D, nonce: 0 });
const oracle = getCreateAddress({ from: D, nonce: 1 });
const ex = getCreateAddress({ from: D, nonce: 2 });
const MID = keccakId("polymarket:simulated-live-game");
const U = (n) => BigInt(n) * 1_000_000n;
const GAS = toBeHex(2_000_000_000n);

const chainId = Number(await rpc("eth_chainId", []));
const head = await rpc("eth_getBlockByNumber", ["latest", false]);
const now = Number(head.timestamp);
console.log(`MegaETH chain ${chainId}, block ${Number(head.number)}, base fee ${Number(head.baseFeePerGas) / 1e9} gwei`);

const steps = [];
const step = (label, from, to, data, decode) => steps.push({ label, tx: { from, ...(to ? { to } : {}), data, gas: GAS }, decode });
const ctor = (a, types, args) => a.bytecode + (types.length ? coder.encode(types, args).slice(2) : "");

step("deploy MockUSDC", D, null, USDC.bytecode);
step("deploy OutcomePriceOracle", D, null, ctor(ORACLE, ["address"], [D]));
step("deploy LeveragedOutcomeExchange", D, null, ctor(EX, ["address", "address", "address"], [D, usdc, oracle]));
step("oracle.setKeeper", D, oracle, iO.encodeFunctionData("setKeeper", [D, true]));
step("usdc.faucet (LP)", D, usdc, iU.encodeFunctionData("faucet", [D, U(100_000)]));
step("usdc.approve (LP)", D, usdc, iU.encodeFunctionData("approve", [ex, U(100_000)]));
step("exchange.addLiquidity 100k", D, ex, iE.encodeFunctionData("addLiquidity", [U(100_000)]));
step("oracle.pushPrices 50%", D, oracle, iO.encodeFunctionData("pushPrices", [[MID], [500_000]]));
step("exchange.listMarket 20x", D, ex, iE.encodeFunctionData("listMarket", [MID, "SIM: Home @ Away — Home", 2000, now + 3 * 3600, U(1_000_000)]));
step("usdc.faucet (trader)", T, usdc, iU.encodeFunctionData("faucet", [T, U(1_000)]));
step("usdc.approve (trader)", T, usdc, iU.encodeFunctionData("approve", [ex, U(1_000)]));
step("openPosition YES $100 @10x", T, ex, iE.encodeFunctionData("openPosition", [MID, 0, U(100), 1000, 1_000_000]),
  (v) => `position #${iE.decodeFunctionResult("openPosition", v)[0]}`);
step("liquidationPrice(#1)", T, ex, iE.encodeFunctionData("liquidationPrice", [1]),
  (v) => `${(Number(iE.decodeFunctionResult("liquidationPrice", v)[0]) / 1e4).toFixed(2)}% (expected ${(50 * 0.9 / 0.95).toFixed(2)}%)`);
step("openPosition NO $100 @2x", T, ex, iE.encodeFunctionData("openPosition", [MID, 1, U(100), 200, 1_000_000]),
  (v) => `position #${iE.decodeFunctionResult("openPosition", v)[0]}`);
step("oracle.pushPrices 47% (score!)", D, oracle, iO.encodeFunctionData("pushPrices", [[MID], [470_000]]));
step("scanPositions(1,500)", L, ex, iE.encodeFunctionData("scanPositions", [1, 500]),
  (v) => { const [l, s] = iE.decodeFunctionResult("scanPositions", v); return `liquidatable [${l}] settleable [${s}]`; });
step("liquidate(#1) by third party", L, ex, iE.encodeFunctionData("liquidate", [1]));
step("liquidator reward", L, usdc, iU.encodeFunctionData("balanceOf", [L]),
  (v) => `$${Number(iU.decodeFunctionResult("balanceOf", v)[0]) / 1e6}`);
step("oracle.resolve (Away wins)", D, oracle, iO.encodeFunctionData("resolve", [MID, false]));
step("settle(#2)", L, ex, iE.encodeFunctionData("settle", [2]));
step("getTraderPositions", T, ex, iE.encodeFunctionData("getTraderPositions", [T, 0, 10]),
  (v) => iE.decodeFunctionResult("getTraderPositions", v)[0].map((p) => `#${p.id} open=${p.position.open}`).join(", "));
step("trader USDC balance", T, usdc, iU.encodeFunctionData("balanceOf", [T]),
  (v) => `$${(Number(iU.decodeFunctionResult("balanceOf", v)[0]) / 1e6).toFixed(2)}`);
step("pool assets", D, ex, iE.encodeFunctionData("poolAssets"),
  (v) => `$${(Number(iE.decodeFunctionResult("poolAssets", v)[0]) / 1e6).toFixed(2)}`);
step("reserved liquidity (should be 0)", D, ex, iE.encodeFunctionData("reservedLiquidity"),
  (v) => `$${Number(iE.decodeFunctionResult("reservedLiquidity", v)[0]) / 1e6}`);

const overrides = Object.fromEntries([D, T, L].map((a) => [a, { balance: toBeHex(10n ** 20n) }]));
const [results] = await rpc("eth_callMany", [[{ transactions: steps.map((s) => s.tx) }], { blockNumber: "latest" }, overrides, 25_000]);

let ok = true;
results.forEach((r, i) => {
  const s = steps[i];
  if (r.error) { ok = false; console.log(`  ✗ ${s.label}: ${r.error}`); return; }
  let note = "";
  if (s.decode) { try { note = " → " + s.decode(r.value); } catch (e) { note = ` (decode failed: ${e.message})`; ok = false; } }
  console.log(`  ✓ ${s.label}${note}`);
});

// Real gas for the deployments (eth_estimateGas includes MegaETH storage gas).
const gasPrice = BigInt(head.baseFeePerGas);
let total = 0n;
for (const [label, data, nonce] of [["MockUSDC", steps[0].tx.data], ["OutcomePriceOracle", steps[1].tx.data], ["LeveragedOutcomeExchange", steps[2].tx.data]]) {
  const g = BigInt(await rpc("eth_estimateGas", [{ from: D, data }]));
  total += g;
  console.log(`  gas ${label.padEnd(25)} ${g.toLocaleString()}  ≈ ${formatEther(g * gasPrice)} ETH`);
}
console.log(`  total deploy ≈ ${formatEther(total * gasPrice)} ETH at ${Number(gasPrice) / 1e9} gwei (faucet gives 1 ETH)`);
console.log(ok ? "\nAll steps passed on MegaEVM." : "\nSome steps FAILED.");
process.exit(ok ? 0 : 1);
