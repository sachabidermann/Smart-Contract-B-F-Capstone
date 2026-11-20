require("@nomicfoundation/hardhat-ethers");
require("@nomicfoundation/hardhat-chai-matchers");
const path = require("path");
const { subtask } = require("hardhat/config");
const { TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD } = require("hardhat/builtin-tasks/task-names");

const SOLC_VERSION = "0.8.24";
try { process.loadEnvFile(path.join(__dirname, ".env")); } catch {}
// Hardhat's HTTP client only reads http_proxy; reuse HTTPS_PROXY when running behind one.
if (!process.env.http_proxy && (process.env.HTTPS_PROXY || process.env.https_proxy)) {
  process.env.http_proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
}

// Use the solc-js compiler bundled in node_modules instead of downloading one.
// Works offline / behind restrictive proxies. Set HH_NATIVE_SOLC=1 to use Hardhat's downloader.
if (!process.env.HH_NATIVE_SOLC) {
  subtask(TASK_COMPILE_SOLIDITY_GET_SOLC_BUILD, async (args, hre, runSuper) => {
    if (args.solcVersion === SOLC_VERSION) {
      const compilerPath = path.join(__dirname, "node_modules", "solc", "soljson.js");
      return { compilerPath, isSolcJs: true, version: args.solcVersion, longVersion: SOLC_VERSION };
    }
    return runSuper();
  });
}

module.exports = {
  solidity: { version: SOLC_VERSION, settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true } },
  networks: {
    localhost: { url: "http://127.0.0.1:8545" },
    // MegaETH testnet — values from https://docs.megaeth.com/user-guide/connect
    // Gas is estimated by the MegaETH RPC (it includes storage gas); gasMultiplier adds headroom.
    megaeth: {
      url: process.env.MEGAETH_RPC_URL || "https://carrot.megaeth.com/rpc",
      chainId: Number(process.env.MEGAETH_CHAIN_ID || 6343),
      accounts: process.env.DEPLOYER_KEY ? [process.env.DEPLOYER_KEY] : [],
      gasMultiplier: 1.2,
      timeout: 60_000,
    },
  },
};
