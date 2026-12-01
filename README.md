# FOS smart contracts

Smart contracts of [FOS](https://fos.ooo) on **Robinhood Chain** (chain ID 4663): digital collectibles sold in fixed-size collection cycles, with recipients selected on-chain from a public **drand** randomness beacon, one-level direct-referral plans, a one-time growth campaign, and an authenticity registry.

The files in `contracts/` are byte-for-byte the sources of the deployed contracts. Compiling this repository reproduces the deployed bytecode exactly (same metadata hash), and every contract is verified on Sourcify with an **exact match**.

## Deployed contracts (Robinhood Chain, 4663)

| Contract | Address | Role | Source |
|---|---|---|---|
| `FOSPrize` | [`0x2e833e8Ed8ad6773F89530E1e9fd6CfA3c886887`](https://robinhoodchain.blockscout.com/address/0x2e833e8Ed8ad6773F89530E1e9fd6CfA3c886887) | Growth campaign: user count, campaign scores, top 3, milestone and final payouts | [Sourcify](https://repo.sourcify.dev/4663/0x2e833e8Ed8ad6773F89530E1e9fd6CfA3c886887) |
| `ProcessorV3` | [`0x56a8Cb2C78Fc82941314728Aeb83C84D2f7096aA`](https://robinhoodchain.blockscout.com/address/0x56a8Cb2C78Fc82941314728Aeb83C84D2f7096aA) | Collection cycles, drand verification, recipient selection, allocations, refunds | [Sourcify](https://repo.sourcify.dev/4663/0x56a8Cb2C78Fc82941314728Aeb83C84D2f7096aA) |
| `FOSNFTV3` | [`0xA5f8d39fF1a94C28F63cbeDdb4dfE7c9601DDcCA`](https://robinhoodchain.blockscout.com/address/0xA5f8d39fF1a94C28F63cbeDdb4dfE7c9601DDcCA) | ERC-721 collectibles, mint payments, admin fees, free positions | [Sourcify](https://repo.sourcify.dev/4663/0xA5f8d39fF1a94C28F63cbeDdb4dfE7c9601DDcCA) |
| `ReferralV3` | [`0xC67a34db1118345a82534A9CFF9e0E7939b001b8`](https://robinhoodchain.blockscout.com/address/0xC67a34db1118345a82534A9CFF9e0E7939b001b8) | Direct-referral plans ($2 / $5 / $10 labels), registration and upgrades | [Sourcify](https://repo.sourcify.dev/4663/0xC67a34db1118345a82534A9CFF9e0E7939b001b8) |
| `VerifyRegistry` | [`0x67FEB0dAdeF1152908d0Dfba2B5f35B61B5CF85D`](https://robinhoodchain.blockscout.com/address/0x67FEB0dAdeF1152908d0Dfba2B5f35B61B5CF85D) | Authenticity certificates for collectibles, referral registrations and campaign payouts (no tokens) | [Sourcify](https://repo.sourcify.dev/4663/0x67FEB0dAdeF1152908d0Dfba2B5f35B61B5CF85D) |

The v3 contracts were deployed on 29 November 2026 from block 125913617. Full deployment record (transactions, constructor configuration): [`deployments/robinhood.json`](deployments/robinhood.json). The earlier v2 contracts (15 November 2026) are kept in `contracts/v2`, `contracts/ReferralV2.sol` and [`deployments/robinhood-v2.json`](deployments/robinhood-v2.json) for reference; they are no longer used by the site.

Live, independently recomputed report of every cycle, selection, allocation and payment: **[fos.ooo/transparency](https://fos.ooo/transparency/)**.

## How a cycle works

1. **Mint.** `FOSNFTV3.buyAndMint` sells the next position of a collection's current cycle. The price is `getPrice(t) = ProcessorV3.getCurrentPrizeShare(t) + adminCut(t)`: the pool contribution goes to `ProcessorV3`, the admin fee stays in `FOSNFTV3`. Positions 10, 100, 200, 300 and 400 cost zero purchase ETH; their pool contribution is funded from the `FOSNFTV3` balance.
2. **Close and commit.** The mint that fills position 500 closes the cycle in the same transaction and commits it to a **future** drand round (the current round + 100, about 5 minutes later). At that moment the random value does not exist yet. The next cycle opens immediately.
3. **Finalize.** Anyone may call `ProcessorV3.finalizeDraw(t, r, signature)` with the official drand signature of the committed round. The contract verifies the BLS signature on BN254 on-chain (`DrandBN254`), checks that the beacon time has passed and that the cycle is not finalized, then selects the recipients and pays the allocations in the same transaction.
4. **Selection.** `randomness = keccak256(signature)`, `seed = keccak256(randomness, type, round)`, pick `i` = `keccak256(seed, i) mod remaining pool size`. Positions 1–100 are entered twice; a selected position leaves the pool, so a collectible is selected at most once per cycle. The first pick receives 50% of the pool, the next six 5% each, the next ten 2% each. `selectWinners` is public, so anyone can recompute a selection.
5. **Refund safety exit.** If a closed cycle is never finalized for 7 days, anyone may call `refundRound`, which returns each position's pool contribution to its owner. A cycle is either finalized or refunded, never both.

A cycle's rules (capacity, recipient counts, split, boosted positions, pool contribution) are copied into the cycle when it opens and can still be refreshed while it has no mints; from its first mint they are locked for that cycle. Capacity is capped at 1,000 and every cycle has at least one recipient.

## Growth campaign (`FOSPrize`)

All campaign rules are fixed at deployment; the contract has no setter, pause or owner withdrawal.

- **Start.** A user is a wallet with at least one point. When **5,000 users** are counted, the campaign starts in that transaction and runs for **30 days**. The points and fees of the starting transaction do not count.
- **Scores.** Every wallet's campaign score starts at 0. Mints (free positions included): Buddy 2, Samurai 4, Noble 6. Referral plans: $2 = 1, $5 = 2, $10 = 3 for the buyer, and the same for the direct referrer on registration; an upgrade gives the buyer the difference. Project wallets (deployer, keeper and the current admin wallets) can buy but get no points and are not counted as users. Ties: whoever reached the score first ranks higher.
- **Money.** A $1,000 seed (sent before the start), plus the admin fees of paid mints and the admin share of referral payments collected during the campaign, pulled from `FOSNFTV3` and `ReferralV3`.
- **Milestones.** Cumulative totals of money received: $1k, $2k, $5k, $10k, $20k, $50k, $100k, $200k, $500k, $1M, $2M (converted to ETH at deployment and fixed). When one is reached, everything not yet paid out goes to the current top 3, split 50 / 30 / 20. The first payout needs all three to have at least 10 points; a missing winner's share waits for the next payout.
- **End.** After 30 days, `finalize` gives everything left to the top 3 (two winners: 50 : 30; one winner: all; none: to the deployer).
- **Undelivered payouts** stay in the contract for that winner forever: `claim` by the winner, or `resend` by anyone, always to the winner.
- **Seed reclaim.** Only the seed, only by the deployer, and only if the campaign has not started 180 days after deployment.
- While the campaign runs, admin wallets, free positions and collections are locked.

## Prices

Prices follow ETH/USD (targets: collections $3 / $13 / $25, referral plans $2 / $5 / $10) within limits enforced by `PriceGuard`: at most 10% per change, at most one change per day per price, always between 25% and 400% of the deployment-day amount, and during the campaign at most 20% away from the value at the campaign start. Prices are set by a separate pricer wallet.

## Roles and what they can do

- **Nobody** (owner included) can choose the random value, choose or change recipients, finalize before the beacon time, finalize twice, or withdraw allocation pools or campaign money. There is no proxy: the code cannot be upgraded.
- **Owner** (deployer) can set the parameters of future cycles (and of an empty current cycle), and, outside the campaign, collection free positions and admin wallets. Ownership moves in two steps (`Ownable2Step`).
- **Pricer** can change prices and admin fees only inside the `PriceGuard` limits.
- **Referral contract:** a payment pays the direct referrer the percentage of the referrer's own active plan (50% / 60% / 82%) in the same transaction; the handling of the remaining administrative allocation is defined in `ReferralV3.sol`. Payments that cannot be delivered are recorded and can be claimed by their owner.
- A failing `VerifyRegistry` or campaign contract never blocks a mint or a registration; token URIs are at most 256 bytes.

## Build and test

Requirements: Node.js 18+ and npm.

```bash
npm ci
npx hardhat compile
npx hardhat test
```

The test suite (74 tests) uses real drand evmnet beacons (`test/v2/fixtures/evmnet-beacons.json`) to finalize cycles, and covers the referral split and its rounding, re-entrancy guards, refunds, free positions, the authenticity registry, the full campaign lifecycle, price limits and attack scenarios (rejecting receivers, gas griefing, reporting failures).

Compiler settings (must stay identical for an exact Sourcify match): Solidity `0.8.20`, optimizer enabled with 200 runs, `viaIR: true`, OpenZeppelin Contracts `5.0.2`.

## Scripts

| Command | What it does |
|---|---|
| `ETH_USD=<rate> npx hardhat run scripts/v3/deploy-v3.js --network hardhat` | Local dry run of the full v3 deployment with `config/fos.v3.final.config.js` |
| `ETH_USD=<rate> npx hardhat run scripts/v3/deploy-v3.js --network robinhood` | Deploys and links the four v3 contracts; writes `deploy-v3-robinhood.json` |
| `node scripts/verify-sourcify.js` | Submits the compiled sources of the deployed contracts to Sourcify |
| `scripts/deploy.js`, `scripts/check-config.js` | The earlier v2 deployment and its read-only config check (`deployments/robinhood-v2.json`) |

Deploying needs a funded key in `.env` (copy `.env.example`). Never commit `.env`.

## Known limitations

- A cycle that never fills cannot be refunded; only closed cycles can.
- `reservedForFreeTickets` reserves the free positions of the cycles currently selling, not of later cycles. The `FOSNFTV3` balance must be kept funded.
- In a 7-day refund, the pool contribution of a free position goes to the holder of that position.
- The campaign user count is wallets, not people.

## Security

See [SECURITY.md](SECURITY.md). Vulnerability reports: [fos.ooo bug bounty](https://fos.ooo/#bug-bounty).

## License

[MIT](LICENSE)
