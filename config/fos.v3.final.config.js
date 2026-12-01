/**
 * FOS v3 — FINAL launch numbers (agreed with the user 2026-11-29). Dollar amounts are converted to ETH
 * at deploy time with the ETH/USD rate given in the environment (ETH_USD), so run e.g.
 *   ETH_USD=1669.23 CONFIG=config/fos.v3.final.config.js npx hardhat run scripts/v3/deploy-v3.js --network robinhood
 * Everything in FOSPrize (target, length, milestones, minimum score) is fixed for good after deployment.
 */
const v2 = require("./fos.v2.config.js");

const ETH_USD = Number(process.env.ETH_USD);
if (!(ETH_USD > 100 && ETH_USD < 100000)) {
  throw new Error("Set ETH_USD (the ETH/USD rate to convert the dollar amounts at deploy time)");
}
const eth = (usd) => (usd / ETH_USD).toFixed(18).replace(/0+$/, "").replace(/\.$/, "");
const coll = (type, name, usd, adminBps, points) => ({
  type, name, points,
  shareEth: eth((usd * (10000 - adminBps)) / 10000),
  cutEth: eth((usd * adminBps) / 10000),
});

module.exports = {
  label: `FINAL (ETH ${ETH_USD} USD)`,
  ethUsd: ETH_USD,
  // ---- Collections: $3 / $13 / $25, admin fee 5% / 3% / 2%
  collections: [coll(3, "Buddy", 3, 500, 2), coll(13, "Samurai", 13, 300, 4), coll(25, "Noble", 25, 200, 6)],
  priceFloorPct: 25,    // prices may follow ETH/USD from 1/4 ...
  priceCeilingPct: 400, // ... to 4x the deploy-day ETH amount
  capacity: 500,
  winners: { first: 1, second: 6, third: 10 },
  splitPct: { first: 50, second: 30, third: 20 },
  boostCount: 100,                        // positions 1-100 have double weight
  freePositions: [10, 100, 200, 300, 400],
  // ---- Referral plans $2 / $5 / $10 (referrer 50 / 60 / 82% fixed in the contract)
  plansEth: [eth(2), eth(5), eth(10)],
  // ---- Price limits: at most 10% per change, once a day, within 20% of the campaign-start value during it
  guard: { maxStepBps: 1000, interval: 86400, campaignBandBps: 2000 },
  drand: { ...v2.drand, delayRounds: 100 }, // ~5 minutes between closing a round and its beacon
  refundDelaySeconds: 7 * 24 * 3600,
  // ---- Growth campaign (FOSPrize)
  prize: {
    userTarget: 5000,
    durationSeconds: 30 * 24 * 3600,
    seedReclaimSeconds: 180 * 24 * 3600,  // 6 months, only if the campaign never started
    minScoreFirst: 10,                     // each of the top 3 needs 10 points for the first payout
    milestonesUsd: [1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000, 500000, 1000000, 2000000],
    milestonesEth: [1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000, 500000, 1000000, 2000000].map(eth),
    seedUsd: 1000,
    seedEth: eth(1000),
  },
  // free-seat money for the first rounds: 5 free seats x pool share, each collection (~$200), plus margin
  nftReserveEth: eth(250),
  wallets: { ...v2.wallets, keeper: "0xecca0cDC85fbc288A2e1fA1350f38a057b1751DF" },
  verifyRegistry: "0x67FEB0dAdeF1152908d0Dfba2B5f35B61B5CF85D",
};
