// MegaETH network constants + a transaction sender tuned for MegaEVM.
// Source: https://docs.megaeth.com/user-guide/connect and the developer docs.
//
// What's different from a generic EVM chain, and how this module handles it:
//  * Dual gas model (compute + storage gas). Local EVMs underestimate, so gas is always estimated by
//    the MegaETH RPC (eth_estimateGas), plus a buffer. Minimum intrinsic gas is 60,000, not 21,000.
//  * Base fee is fixed at 0.001 gwei and tips are 0. Never fall back to ethers' 1 gwei default tip,
//    which would make every keeper push ~1000x more expensive.
//  * 10ms mini-blocks: realtime_sendRawTransaction returns the receipt in the same call, so a keeper
//    can push prices every second without polling receipts (ethers polls every 4s by default).
//  * Public RPC limits: 20 eth_call/s per IP, 429 / -32005 when exceeded → back off with jitter.
import { JsonRpcProvider, Wallet, Transaction } from "ethers";

export const MEGAETH_TESTNET = {
  name: "MegaETH Testnet",
  chainId: 6343,
  rpcUrl: "https://carrot.megaeth.com/rpc",
  wsUrl: "wss://carrot.megaeth.com/ws",
  explorerUrl: "https://testnet-mega.etherscan.io",
  faucetUrl: "https://testnet.megaeth.com",
};

export const MIN_GAS = 60_000n;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isRateLimited = (e) => e?.error?.code === -32005 || e?.code === -32005 || /429|rate limit/i.test(e?.message || "");

/** JsonRpcProvider with a static network (no chainId probe per call) and fast receipt polling. */
export function megaProvider(url, chainId) {
  const p = new JsonRpcProvider(url, chainId, { staticNetwork: true, batchMaxCount: 50 });
  p.pollingInterval = 250;
  return p;
}

/** Retry an RPC read on rate limiting with exponential backoff + jitter. */
export async function withBackoff(fn, { tries = 5, base = 300 } = {}) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if (!isRateLimited(e) || i >= tries - 1) throw e;
      await sleep(base * 2 ** i + Math.random() * base);
    }
  }
}

export class MegaTxSender {
  constructor({ privateKey, provider, chainId, log = () => {} }) {
    this.wallet = new Wallet(privateKey, provider);
    this.provider = provider;
    this.chainId = BigInt(chainId);
    this.log = log;
    this.nonce = null;
    this.realtime = true; // switches off automatically on chains without the method (e.g. local hardhat)
    this.queue = Promise.resolve();
    this.gasBufferPct = 25n;
  }

  get address() { return this.wallet.address; }

  async fees() {
    // MegaETH's base fee is fixed, so cache it for 30s instead of paying a round trip per tx.
    if (this._fees && Date.now() - this._feesAt < 30_000) return this._fees;
    this._fees = await this.#readFees();
    this._feesAt = Date.now();
    return this._fees;
  }

  async #readFees() {
    // Read from the latest block so this also works on other chains.
    const [block, tip] = await Promise.all([
      withBackoff(() => this.provider.getBlock("latest")),
      withBackoff(() => this.provider.send("eth_maxPriorityFeePerGas", [])).then(BigInt).catch(() => 0n),
    ]);
    const base = block?.baseFeePerGas ?? (await this.provider.send("eth_gasPrice", []).then(BigInt));
    return { maxFeePerGas: base * 2n + tip, maxPriorityFeePerGas: tip };
  }

  /** Send a contract call. Serialised so nonces stay in order. Resolves with the receipt. */
  send(contract, method, args = [], overrides = {}) {
    const run = () => this.#send(contract, method, args, overrides);
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  async #send(contract, method, args, overrides) {
    const txReq = await contract[method].populateTransaction(...args, overrides);
    if (this.nonce == null) this.nonce = await withBackoff(() => this.provider.getTransactionCount(this.address, "pending"));
    const from = this.address;
    // Gas estimate (MegaETH RPC, includes storage gas) and fees in parallel.
    const [est, fees] = await Promise.all([
      overrides.gasLimit ?? withBackoff(() => this.provider.estimateGas({ ...txReq, from })),
      this.fees(),
    ]);
    let gasLimit = (BigInt(est) * (100n + this.gasBufferPct)) / 100n;
    if (gasLimit < MIN_GAS) gasLimit = MIN_GAS;
    const tx = Transaction.from({
      type: 2, chainId: this.chainId, nonce: this.nonce, to: txReq.to, data: txReq.data,
      value: txReq.value ?? 0n, gasLimit, ...fees,
    });
    const raw = await this.wallet.signTransaction(tx);
    const hash = Transaction.from(raw).hash;
    this.nonce++;
    try {
      const receipt = await this.#submit(raw, hash);
      if (!receipt || Number(receipt.status) !== 1) throw Object.assign(new Error(`${method} reverted (${hash})`), { receipt });
      return receipt;
    } catch (e) {
      // Nonce may be out of sync after a failed submission: re-read it next time.
      if (!e.receipt) this.nonce = null;
      throw e;
    }
  }

  async #submit(raw, hash) {
    if (this.realtime) {
      try {
        return await this.provider.send("realtime_sendRawTransaction", [raw, 3000]);
      } catch (e) {
        const msg = `${e?.error?.message || ""} ${e?.message || ""}`;
        if (/method not found|does not exist|not supported|-32601/i.test(msg)) {
          this.realtime = false; // fall through to the standard path
        } else if (/expired/i.test(msg)) {
          // Inconclusive per the docs: the tx may still land. Wait for it normally.
          return this.provider.waitForTransaction(hash, 1, 15_000);
        } else {
          throw e;
        }
      }
    }
    await this.provider.send("eth_sendRawTransaction", [raw]);
    return this.provider.waitForTransaction(hash, 1, 30_000);
  }
}
