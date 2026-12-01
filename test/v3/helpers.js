// Shared deploy for the v3 tests: FOSPrize + ProcessorV3 + FOSNFTV3 + ReferralV3 + VerifyRegistry,
// with the agreed TEST numbers (unit u = 0.000001 ETH).
const { ethers } = require("hardhat");
const cfg = require("../../config/fos.v2.config.js");

const u = (n) => (BigInt(Math.round(n * 1000)) * 10n ** 12n) / 1000n; // n * 0.000001 ETH, decimals allowed
const words = (hex) => hex.match(/.{64}/g).map((w) => BigInt("0x" + w));
const PK = words(cfg.drand.publicKey);

const TEST = {
  collections: [
    { type: 3, name: "Buddy", share: u(4), cut: u(1), points: 2 },
    { type: 13, name: "Samurai", share: u(8), cut: u(2), points: 4 },
    { type: 25, name: "Noble", share: u(16), cut: u(4), points: 6 },
  ],
  capacity: 5,
  winners: { first: 1, second: 1, third: 1 },
  splitPct: { first: 50, second: 30, third: 20 },
  boostCount: 1,
  freePositions: [3],
  plans: [u(10), u(20), u(40)],
  guard: { maxStepBps: 1000, interval: 600, campaignBandBps: 2000 },
  drandDelay: 100,
  refundDelay: 3600,
  prize: {
    userTarget: 3,
    duration: 2 * 3600,
    seedReclaimDelay: 15 * 60,
    minScoreFirst: 6,
    milestones: [u(20), u(40), u(70)],
    seed: u(20),
  },
  nftReserve: u(100),
};

async function deployV3(opts = {}) {
  const t = { ...TEST, ...opts, prize: { ...TEST.prize, ...(opts.prize || {}) } };
  const [deployer, mintAdmin, refAdmin, dev, keeper, ...players] = await ethers.getSigners();
  const genesis = opts.genesis || BigInt(Math.floor(Date.now() / 1000)) - 1000000n;

  const verify = await (await ethers.getContractFactory("VerifyRegistry")).deploy(deployer.address);

  const prize = await (await ethers.getContractFactory("FOSPrize")).deploy({
    userTarget: t.prize.userTarget,
    duration: t.prize.duration,
    seedReclaimDelay: t.prize.seedReclaimDelay,
    minScoreFirst: t.prize.minScoreFirst,
    milestones: t.prize.milestones,
    lotteryTypes: t.collections.map((c) => c.type),
    lotteryPoints: t.collections.map((c) => c.points),
    developer: dev.address,
    keeper: keeper.address,
    verify: await verify.getAddress(),
  });
  const prizeAddr = await prize.getAddress();

  const processor = await (await ethers.getContractFactory("ProcessorV3")).deploy(
    PK, genesis, cfg.drand.period, opts.drandDelay || t.drandDelay, t.refundDelay, t.boostCount,
    t.collections.map((c) => ({
      lotteryType: c.type, capacity: t.capacity,
      firstCount: t.winners.first, secondCount: t.winners.second, thirdCount: t.winners.third,
      firstPct: t.splitPct.first, secondPct: t.splitPct.second, thirdPct: t.splitPct.third,
      prizeShare: c.share, points: c.points, shareFloor: c.share / 2n, shareCeiling: c.share * 2n,
    })),
    prizeAddr, t.guard
  );

  const nft = await (await ethers.getContractFactory("FOSNFTV3")).deploy(
    deployer.address, mintAdmin.address,
    t.collections.map((c) => ({ lotteryType: c.type, cut: c.cut, floor: c.cut / 2n, ceiling: c.cut * 2n })),
    t.freePositions, prizeAddr, t.guard
  );

  const referral = await (await ethers.getContractFactory("ReferralV3")).deploy(
    refAdmin.address, dev.address, t.plans, t.plans.map((p) => p / 2n), t.plans.map((p) => p * 2n), prizeAddr, t.guard
  );

  await nft.setLotteryContract(await processor.getAddress());
  await processor.setNftContract(await nft.getAddress());
  await prize.setSources(await nft.getAddress(), await referral.getAddress());
  await nft.setVerifyContract(await verify.getAddress());
  await referral.setVerifyContract(await verify.getAddress());
  for (const c of [nft, referral, prize]) await verify.setApprovedMinter(await c.getAddress(), true);
  await referral.closeMigration();
  await processor.setPricer(keeper.address);
  await nft.setPricer(keeper.address);
  await referral.setPricer(keeper.address);
  if (!opts.noSeed) await prize.fund({ value: t.prize.seed });
  await deployer.sendTransaction({ to: await nft.getAddress(), value: t.nftReserve });

  const price = (type) => {
    const c = t.collections.find((x) => x.type === type);
    return c.share + c.cut;
  };
  return { t, deployer, mintAdmin, refAdmin, dev, keeper, players, verify, prize, processor, nft, referral, price, genesis };
}

module.exports = { u, PK, TEST, deployV3 };
