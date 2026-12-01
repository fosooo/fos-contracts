/**
 * FOS v2 — every adjustable number in one place.
 *
 * Deploy:        npx hardhat run scripts/v2/deploy-v2.js --network robinhood
 * Change later:  edit this file, then
 *                npx hardhat run scripts/v2/apply-config-v2.js --network robinhood
 *                (prices, capacity, winners, splits, free positions, boost, referral tiers;
 *                 changes apply to the NEXT round of each collection, or to a round with no mints yet)
 *
 * drand settings are fixed at deployment (immutable) by design.
 */
module.exports = {
  // ---- Collections (price = total mint price in ETH; adminBps = admin fee, 10000 = 100%)
  collections: [
    // priceEth = the starting price; autoPrice (below) then keeps each new round at the dollar label
    // TEST PERIOD (2026-11-15): the old low test prices; final: $3 / $13 / $25 (see autoPrice.usd)
    { type: 3,  name: "Buddy",   priceEth: "0.0000002", adminBps: 500, points: 2 },
    { type: 13, name: "Samurai", priceEth: "0.0000005", adminBps: 300, points: 4 },
    { type: 25, name: "Noble",   priceEth: "0.000001",  adminBps: 200, points: 6 },
  ],

  // ---- Round rules (same for every collection)
  capacity: 20,                     // TEST PERIOD; final 500 (refund of a full 500 round measured at ~6.3M gas)
  winners: { first: 1, second: 6, third: 10 },
  splitPct: { first: 50, second: 30, third: 20 },
  boostCount: 5,                    // TEST PERIOD; final 100 (first N positions get double selection weight)
  freePositions: [5, 10],           // TEST PERIOD; final [10, 100, 200, 300, 400] (gas-only positions)

  // ---- Wallets
  wallets: {
    mintAdmin: "",     // fill in before deploying
    referralAdmin: "", // fill in before deploying
    developer: "",     // fill in before deploying
  },

  // ---- Referral plans (price in ETH, referrerBps = referrer share, 10000 = 100%)
  referralTiers: {
    2:  { priceEth: "0.0000002", referrerBps: 5000 },   // TEST PERIOD; final $2
    5:  { priceEth: "0.0000005", referrerBps: 6000 },   // TEST PERIOD; final $5
    10: { priceEth: "0.000001",  referrerBps: 8200 },   // TEST PERIOD; final $10
  },

  // ---- Automatic ETH pricing (scripts/v2/auto-price.js, run by the keeper; AUTO_PRICE=off|dry|live overrides mode)
  // dry: log what would be sent; live: send. The admin fee always follows the price of the round being sold.
  autoPrice: {
    mode: "live",
    // TEST PERIOD: tiny dollar targets = the old test prices at ETH 1826.19 USD; final { 3: 3, 13: 13, 25: 25 } and { 2: 2, 5: 5, 10: 10 }
    usd: { 3: 0.000365237, 13: 0.000913094, 25: 0.00182619 },
    referralUsd: { 2: 0.000365237, 5: 0.000913094, 10: 0.00182619 },
    checkSeconds: 30,
    repricePct: 0.5,        // reprice a collection when its ETH price is off by more than this (final: 2)
    templateMinSeconds: 600, // at most one next-round price update per collection in this time
    referralMovePct: 5,     // reprice referral plans when off by more than this
    maxSourceSpreadPct: 2,  // Coinbase and CoinGecko must agree within this
    maxStepPct: 30,         // a bigger single move is held and reported, never sent
  },

  // ---- drand evmnet (immutable after deployment) — https://api.drand.sh/v2/beacons/evmnet/info
  drand: {
    publicKey:
      "07e1d1d335df83fa98462005690372c643340060d205306a9aa8106b6bd0b3820557ec32c2ad488e4d4f6008f89a346f18492092ccc0d594610de2732c8b808f0095685ae3a85ba243747b1b2f426049010f6b73a0cf1d389351d5aaaa1047f6297d3a4f9749b33eb2d904c9d9ebf17224150ddd7abd7567a9bec6c74480ee0b",
    genesisTime: 1727521075,
    period: 3,
    delayRounds: 20,                // committed beacon ≈ 60 s after the round closes (no same-block draws)
    api: "https://api.drand.sh/v2/beacons/evmnet",
  },
  refundDelaySeconds: 7 * 24 * 3600, // refund a round only if it was never finalized for 7 days
};
