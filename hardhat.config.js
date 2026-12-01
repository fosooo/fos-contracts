require("@nomicfoundation/hardhat-toolbox");
require("dotenv").config();

// Same compiler settings as the deployed contracts (needed for an exact Sourcify match).
const key = process.env.PRIVATE_KEY;

module.exports = {
  solidity: {
    version: "0.8.20",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      viaIR: true,
    },
  },
  networks: {
    hardhat: {
      chains: { 4663: { hardforkHistory: { cancun: 0, prague: 0 } } },
      // FORK_RH=1: run a script against a local fork of Robinhood Chain
      ...(process.env.FORK_RH ? { chainId: 4663, forking: { url: process.env.RH_RPC_URL || "https://rpc.mainnet.chain.robinhood.com" } } : {}),
    },
    robinhood: {
      url: process.env.RH_RPC_URL || "https://rpc.mainnet.chain.robinhood.com",
      chainId: 4663,
      accounts: key ? [key.startsWith("0x") ? key : `0x${key}`] : [],
    },
  },
  sourcify: { enabled: true },
};
