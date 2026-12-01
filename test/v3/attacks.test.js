const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { u, deployV3, TEST } = require("./helpers");

const BUDDY = 3, SAMURAI = 13, NOBLE = 25;
const ZERO = ethers.ZeroAddress;

async function buy(env, who, type) {
  const pos = await env.processor.getNextPosition(type);
  const free = await env.nft.isFreePosition(pos);
  return env.nft.connect(who).buyAndMint(type, "ipfs://x", { value: free ? 0n : await env.nft.getPrice(type) });
}

describe("FOSPrize attacks and a large random campaign", function () {
  this.timeout(600000);

  it("a broken campaign contract never blocks mints, registrations or upgrades", async () => {
    const [owner, admin, dev, a, b] = await ethers.getSigners();
    const bad = await (await ethers.getContractFactory("BrokenPrize")).deploy();
    const rules = TEST.guard;
    const ref = await (await ethers.getContractFactory("ReferralV3")).deploy(admin.address, dev.address, TEST.plans,
      TEST.plans.map((p) => p / 2n), TEST.plans.map((p) => p * 2n), bad.target, rules);
    await ref.closeMigration();
    await expect(ref.connect(a).register(ZERO, 2, { value: u(10) })).to.emit(ref, "PrizeHookFailed");
    await expect(ref.connect(a).upgrade(5, { value: u(10) })).to.emit(ref, "PrizeHookFailed");
    await bad.setActive(true); // even "active": the admin share is kept, never lost
    await ref.connect(b).register(a.address, 10, { value: u(40) });
    expect(await ref.prizeOwed()).to.be.gt(0n);
  });

  it("a winner re-entering on payout gets paid once; its payout waits as owed", async () => {
    const env = await deployV3({ prize: { userTarget: 1, minScoreFirst: 0 } });
    const { prize, nft, players } = env;
    await buy(env, players[9], BUDDY); // start
    const R = await (await ethers.getContractFactory("ReenteringWinner")).deploy(prize.target);
    await R.buy(nft.target, NOBLE, { value: await nft.getPrice(NOBLE) }); // R first with 6
    await buy(env, players[0], BUDDY);
    await buy(env, players[1], BUDDY); // position 3 free
    await prize.pull();
    const owedR = await prize.owed(R.target);
    expect(owedR).to.equal(u(10)); // 50% of the 20u seed milestone: the re-entering receive failed
    expect(await prize.assigned()).to.equal(u(20));
    await expect(R.claimNow()).to.be.revertedWith("transfer failed"); // re-enters claim -> nonReentrant
    expect(await prize.owed(R.target)).to.equal(owedR);
  });

  it("nobody but the deployer reclaims; nobody can take campaign money from the sources", async () => {
    const env = await deployV3({ prize: { userTarget: 1 } });
    const { prize, nft, referral, players, deployer, mintAdmin, refAdmin } = env;
    await buy(env, players[0], BUDDY);
    await buy(env, players[1], NOBLE);
    for (const who of [deployer, mintAdmin, refAdmin, players[2]]) {
      await expect(nft.connect(who).releasePrize()).to.be.revertedWith("only prize");
      await expect(referral.connect(who).releasePrize()).to.be.revertedWith("only prize");
    }
    await expect(prize.reclaimSeed()).to.be.revertedWith("campaign started");
    // the owner has no function to move FOSPrize money: only fund / pull / finalize / claim / resend / reclaimSeed exist
    const names = prize.interface.fragments.filter((f) => f.type === "function" && f.stateMutability !== "view" && f.stateMutability !== "pure").map((f) => f.name).sort();
    expect(names).to.deep.equal(["claim", "finalize", "fund", "onPurchase", "onRegister", "onUpgrade", "pull", "reclaimSeed", "resend", "setSources"]);
  });

  it("random campaign with 14 wallets: leaderboard matches an independent model, every wei accounted", async () => {
    const env = await deployV3({ prize: { userTarget: 4, minScoreFirst: 4, milestones: [u(20), u(40), u(60), u(90), u(140), u(200)] }, nftReserve: u(5000) });
    const { prize, nft, referral, players } = env;
    const W = players.slice(0, 14);
    let seedR = 12345;
    const rnd = (n) => { seedR = (seedR * 1103515245 + 12345) % 2147483648; return seedR % n; };
    const tier = new Map();
    const types = [BUDDY, SAMURAI, NOBLE];
    for (let step = 0; step < 220; step++) {
      const w = W[rnd(W.length)];
      const action = rnd(10);
      if (action < 6) await buy(env, w, types[rnd(3)]);
      else if (!tier.has(w.address)) {
        const regs = [...tier.keys()];
        const ref = regs.length && rnd(2) ? regs[rnd(regs.length)] : ZERO;
        const t = [2, 5, 10][rnd(3)];
        await referral.connect(w).register(ref, t, { value: await referral.tierPrice(t) });
        tier.set(w.address, t);
      } else if (tier.get(w.address) < 10) {
        const t = tier.get(w.address) === 2 ? 5 : 10;
        await referral.connect(w).upgrade(t, { value: await referral.getUpgradeCost(w.address, t) });
        tier.set(w.address, t);
      }
      if (rnd(8) === 0) await prize.pull();
      if (step === 150) await time.increase(2 * 3600); // the end: later actions give no points
    }
    await prize.finalize();

    // independent leaderboard from the events
    const logs = await prize.queryFilter(prize.filters.CampaignPoints());
    const score = new Map(), when = new Map();
    logs.forEach((l, i) => { score.set(l.args.user, (score.get(l.args.user) || 0n) + l.args.added); when.set(l.args.user, i); });
    for (const [a, s] of score) expect(await prize.score(a)).to.equal(s);
    const model = [...score.keys()].sort((a, b) => (score.get(b) > score.get(a) ? 1 : score.get(b) < score.get(a) ? -1 : when.get(a) - when.get(b))).slice(0, 3);
    const [top] = await prize.getTop3();
    expect([...top]).to.deep.equal(model);

    // money
    const paid = await prize.queryFilter(prize.filters.PrizePaid());
    const total = paid.reduce((s, l) => s + l.args.amount, 0n);
    expect(total).to.equal(await prize.assigned());
    expect(await prize.assigned()).to.equal(await prize.totalReceived());
    expect(await ethers.provider.getBalance(prize.target)).to.equal(await prize.totalOwed());
    expect(await nft.prizeOwed()).to.equal(0n);
    expect(await referral.prizeOwed()).to.equal(0n);
    console.log(`      campaign: ${logs.length} point events, ${paid.length} payouts, received ${ethers.formatEther(await prize.totalReceived())} ETH`);
  });
});
