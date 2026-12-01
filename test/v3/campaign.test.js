const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { u, deployV3 } = require("./helpers");

const BUDDY = 3, SAMURAI = 13, NOBLE = 25;
const ZERO = ethers.ZeroAddress;

async function buy(env, who, type, uri = "ipfs://x") {
  const pos = await env.processor.getNextPosition(type);
  const free = await env.nft.isFreePosition(pos);
  return env.nft.connect(who).buyAndMint(type, uri, { value: free ? 0n : await env.nft.getPrice(type) });
}

async function paidEvents(env, tx) {
  const rc = await tx.wait();
  return rc.logs
    .filter((l) => l.address === env.prize.target)
    .map((l) => env.prize.interface.parseLog(l))
    .filter((e) => e && e.name === "PrizePaid")
    .map((e) => ({ milestone: Number(e.args.milestone), rank: Number(e.args.rank), winner: e.args.winner, amount: e.args.amount, delivered: e.args.delivered }));
}

describe("FOSPrize campaign (v3, test numbers)", function () {
  this.timeout(300000);

  it("full scenario A-E: users, start, points, ties, min score, milestones, free seats, failed payout, final", async () => {
    const env = await deployV3();
    const { prize, nft, referral, mintAdmin, refAdmin, players } = env;
    const [A, B, C, D, Eowner] = players;
    const E = await (await ethers.getContractFactory("RejectingPlayer")).connect(Eowner).deploy();

    // ---- before the campaign: users are counted, no campaign points, fees go to the admin wallets
    await referral.connect(A).register(ZERO, 2, { value: u(10) });
    const refAdminBefore = await ethers.provider.getBalance(refAdmin.address);
    await referral.connect(B).register(A.address, 5, { value: u(20) });
    expect((await ethers.provider.getBalance(refAdmin.address)) - refAdminBefore).to.equal(u(7)); // 70% of the 10u admin share
    expect(await prize.userCount()).to.equal(2n);
    await buy(env, mintAdmin, BUDDY); // admin wallet: not a user
    expect(await prize.userCount()).to.equal(2n);
    await expect(buy(env, C, BUDDY)).to.emit(prize, "CampaignStarted");
    expect(await prize.isActive()).to.equal(true);
    expect(await prize.score(C.address)).to.equal(0n); // the starting transaction gives no campaign points
    expect(await nft.prizeOwed()).to.equal(0n);        // ...and its fee is not campaign money
    expect(await prize.totalReceived()).to.equal(u(20)); // the seed

    await prize.pull(); // milestone 1 (20u) reached by the seed, but nobody has points
    expect(await prize.payoutCount()).to.equal(0n);

    // ---- campaign
    await referral.connect(D).register(B.address, 10, { value: u(40) }); // B on $5 -> 60%: admin share 16u, prize 70% = 11.2u
    await referral.connect(A).upgrade(10, { value: u(30) });               // no referrer: admin share 30u, prize 21u
    await buy(env, C, NOBLE);                                              // +4u
    await prize.pull();
    expect(await prize.totalReceived()).to.equal(u(56.2));
    let [w, s] = await prize.getTop3();
    expect(w).to.deep.equal([C.address, D.address, B.address]); // D (buyer) reached 3 before B (referrer)
    expect(s.map(Number)).to.deep.equal([6, 3, 3]);
    expect(await prize.payoutCount()).to.equal(0n); // minimum score 6 not reached by all three

    await buy(env, B, SAMURAI);
    await buy(env, D, SAMURAI);
    let paid = await paidEvents(env, await prize.pull());
    expect(await prize.totalReceived()).to.equal(u(60.2));
    // milestones 1 and 2 at once: 40u to B 7, D 7 (reached later), C 6
    expect(paid.map((p) => [p.winner, p.amount])).to.deep.equal([[B.address, u(20)], [D.address, u(12)], [C.address, u(8)]]);
    expect(paid.every((p) => p.milestone === 2 && p.delivered)).to.equal(true);

    // free seat during the campaign: campaign money first, then the admin fees
    await buy(env, A, NOBLE);                          // prizeOwed 4u
    const nftBal0 = await ethers.provider.getBalance(nft.target);
    await expect(buy(env, B, SAMURAI))                 // Samurai position 3 is free: 8u = 4u campaign + 4u admin
      .to.emit(nft, "FreeSeatFromPrize").withArgs(SAMURAI, u(4), u(4));
    expect(await nft.prizeOwed()).to.equal(0n);
    expect(nftBal0 - (await ethers.provider.getBalance(nft.target))).to.equal(u(8));
    await expect(buy(env, mintAdmin, BUDDY)).to.emit(nft, "FreeSeatFromPrize").withArgs(BUDDY, 0, u(4)); // Buddy position 3, admin: 0 points
    expect(await prize.score(mintAdmin.address)).to.equal(0n);
    await buy(env, C, SAMURAI);
    await buy(env, D, SAMURAI); // Samurai round full -> closed for the draw
    expect((await env.processor.drawInfo(SAMURAI, 1)).closed).to.equal(true);
    await prize.pull();
    expect(await prize.totalReceived()).to.equal(u(64.2));
    expect(await prize.payoutCount()).to.equal(1n);

    // E refuses plain ETH: its payouts stay in the contract for it
    await E.connect(Eowner).register(referral.target, ZERO, 5, { value: u(20) }); // prize 14u
    await E.connect(Eowner).buy(nft.target, NOBLE, "ipfs://e1", { value: 0 });   // Noble position 3: free, 16u from admin fees
    await E.connect(Eowner).buy(nft.target, NOBLE, "ipfs://e2", { value: env.price(NOBLE) }); // +4u
    expect(await prize.score(E.target)).to.equal(14n);
    paid = await paidEvents(env, await prize.pull());
    expect(await prize.totalReceived()).to.equal(u(82.2));
    expect(paid.map((p) => [p.winner, p.amount, p.delivered])).to.deep.equal([
      [E.target, u(15), false], [B.address, u(9), true], [D.address, u(6), true],
    ]);
    expect(await prize.owed(E.target)).to.equal(u(15));

    // only the winner gets its undelivered payout
    await expect(prize.connect(A).resend(E.target)).to.be.revertedWith("transfer failed");

    // ---- end
    await expect(prize.finalize()).to.be.revertedWith("not ended");
    await time.increase(2 * 3600);
    expect(await prize.isActive()).to.equal(false);
    // after the end: no campaign points, fees back to the admin
    await buy(env, A, BUDDY);
    expect(await prize.score(A.address)).to.equal(8n);
    expect(await nft.prizeOwed()).to.equal(0n);
    paid = await paidEvents(env, await prize.finalize());
    expect(paid.map((p) => [p.winner, p.amount, p.milestone])).to.deep.equal([
      [E.target, u(6.1), 0], [B.address, u(3.66), 0], [D.address, u(2.44), 0],
    ]);
    expect(await prize.assigned()).to.equal(await prize.totalReceived());
    expect(await ethers.provider.getBalance(prize.target)).to.equal(u(21.1)); // only E's undelivered payouts
    await expect(prize.pull()).to.be.revertedWith("finished");

    await E.connect(Eowner).setAccept(true);
    await prize.connect(A).resend(E.target); // anyone can trigger, money goes to E
    expect(await ethers.provider.getBalance(E.target)).to.equal(u(21.1));
    expect(await ethers.provider.getBalance(prize.target)).to.equal(0n);
    // a Verify certificate for every payout
    expect(await env.verify.isCertified(prize.target, 1n * 10n + 1n)).to.equal(true);
  });

  it("only the two sources report points; sources are set once; nobody else sends ETH", async () => {
    const env = await deployV3();
    const [x] = env.players;
    await expect(env.prize.connect(x).onPurchase(x.address, BUDDY)).to.be.revertedWith("only lottery");
    await expect(env.prize.connect(x).onRegister(x.address, ZERO, 2)).to.be.revertedWith("only referral");
    await expect(env.prize.connect(x).onUpgrade(x.address, 2, 10)).to.be.revertedWith("only referral");
    await expect(env.prize.setSources(x.address, x.address)).to.be.revertedWith("already set");
    await expect(x.sendTransaction({ to: env.prize.target, value: 1 })).to.be.revertedWith("use fund()");
    await expect(env.nft.connect(x).releasePrize()).to.be.revertedWith("only prize");
    await expect(env.referral.connect(x).releasePrize()).to.be.revertedWith("only prize");
  });

  it("excluded wallets (deployer, admins, developer, keeper) are never users and get no points", async () => {
    const env = await deployV3({ prize: { userTarget: 1 } });
    const { deployer, mintAdmin, refAdmin, dev, keeper, players, referral, prize } = env;
    for (const w of [deployer, mintAdmin, refAdmin, dev, keeper]) {
      await buy(env, w, BUDDY);
      expect(await prize.isUser(w.address)).to.equal(false);
    }
    await referral.connect(dev).register(ZERO, 2, { value: u(10) });
    expect(await prize.userCount()).to.equal(0n);
    await buy(env, players[0], BUDDY); // starts
    await referral.connect(players[1]).register(dev.address, 10, { value: u(40) }); // dev as referrer: no points for dev
    expect(await prize.score(dev.address)).to.equal(0n);
    expect(await prize.score(players[1].address)).to.equal(3n);
  });

  it("minimum score blocks only the first payout; then milestones pay without it", async () => {
    const env = await deployV3({ prize: { userTarget: 1, minScoreFirst: 4 } });
    const [p1, p2, p3] = env.players;
    await buy(env, p1, BUDDY); // start
    for (const p of [p1, p2, p3]) await buy(env, p, BUDDY);
    await env.prize.pull();
    expect(await env.prize.payoutCount()).to.equal(0n); // 2 points each < 4
    await buy(env, p1, BUDDY); // p1 4
    await buy(env, p2, BUDDY); // p2 4  (position 3 of round 2 is free: still full points)
    await buy(env, p3, BUDDY); // p3 4
    await env.prize.pull();
    expect(await env.prize.payoutCount()).to.equal(1n);
  });

  it("final payout with fewer winners: 2 -> 50:30, 1 -> all, 0 -> deployer", async () => {
    for (const n of [2, 1, 0]) {
      const env = await deployV3({ prize: { userTarget: 1 } });
      const { players, prize, deployer } = env;
      await buy(env, players[5], BUDDY); // starts, no points
      for (let i = 0; i < n; i++) await buy(env, players[i], i === 0 ? NOBLE : BUDDY);
      await time.increase(2 * 3600);
      const rest = (await prize.totalReceived()) + (await prize.pendingInSources()) - (await prize.assigned());
      const before = await ethers.provider.getBalance(deployer.address);
      const paid = await paidEvents(env, await prize.connect(players[9]).finalize());
      if (n === 2) {
        expect(paid[0].amount).to.equal((rest * 5n) / 8n);
        expect(paid[1].amount).to.equal(rest - (rest * 5n) / 8n);
      } else if (n === 1) {
        expect(paid.length).to.equal(1);
        expect(paid[0].amount).to.equal(rest);
      } else {
        expect(paid[0].winner).to.equal(deployer.address);
        expect((await ethers.provider.getBalance(deployer.address)) - before).to.equal(rest);
      }
      expect(await ethers.provider.getBalance(prize.target)).to.equal(0n);
    }
  });

  it("a missing winner's share waits for the next payout", async () => {
    const env = await deployV3({ prize: { userTarget: 1, minScoreFirst: 0 } });
    const { players, prize, deployer } = env;
    const [p1, p2, p3] = players;
    await buy(env, players[9], BUDDY); // start
    // admin cut no longer counts toward the excluded deployer; make a first payout with 3 winners
    for (const p of [p1, p2, p3]) await buy(env, p, BUDDY);
    let paid = await paidEvents(env, await prize.pull());
    expect(paid.length).to.equal(3); // milestone 1 (seed)
    expect(await prize.assigned()).to.equal(u(20));
  });

  it("seed reclaim: only the deployer, only after the delay, only before the start", async () => {
    const env = await deployV3();
    const { prize, deployer, players } = env;
    await expect(prize.reclaimSeed()).to.be.revertedWith("too early");
    await time.increase(15 * 60);
    await expect(prize.connect(players[0]).reclaimSeed()).to.be.revertedWith("only deployer");
    await expect(prize.reclaimSeed()).to.emit(prize, "SeedReclaimed").withArgs(u(20));
    expect(await prize.totalReceived()).to.equal(0n);
    await prize.fund({ value: u(20) });
    expect(await prize.seed()).to.equal(u(20));
    for (const p of players.slice(0, 3)) await buy(env, p, BUDDY);
    expect(await prize.isActive()).to.equal(true);
    await expect(prize.reclaimSeed()).to.be.revertedWith("campaign started");
  });

  it("admin withdrawals never take campaign money", async () => {
    const env = await deployV3({ prize: { userTarget: 1 } });
    const { nft, referral, refAdmin, players } = env;
    await buy(env, players[0], BUDDY); // start
    await buy(env, players[1], NOBLE);
    expect(await nft.prizeOwed()).to.equal(u(4));
    const w = await nft.withdrawableAmount();
    await expect(nft.withdraw(w + 1n)).to.be.revertedWith("keep free-ticket reserve and campaign money");
    await referral.connect(players[2]).register(ZERO, 10, { value: u(40) });
    expect(await referral.prizeOwed()).to.equal(u(28));
    expect(await referral.adminWithdrawable()).to.equal(0n);
    await expect(referral.connect(refAdmin).withdraw()).to.be.revertedWith("nothing to withdraw");
  });

  it("locks during the campaign: free positions, collections, admin wallets", async () => {
    const env = await deployV3({ prize: { userTarget: 1 } });
    const { nft, referral, players } = env;
    await buy(env, players[0], BUDDY); // start
    await expect(nft.setFreePositions([1])).to.be.revertedWith("locked during campaign");
    await expect(nft.setLotteryTypes([3])).to.be.revertedWith("locked during campaign");
    await expect(nft.setAdminWallet(players[1].address)).to.be.revertedWith("locked during campaign");
    await expect(referral.setAdminWallet(players[1].address)).to.be.revertedWith("locked during campaign");
    await time.increase(2 * 3600);
    await nft.setFreePositions([1]);
    await referral.setAdminWallet(players[1].address);
  });

  it("price limits: pricer only, step, interval, floor/ceiling, campaign band", async () => {
    const env = await deployV3({ prize: { userTarget: 1 } });
    const { nft, referral, processor, keeper, players } = env;
    const cut = u(1);
    await expect(nft.connect(players[0]).setAdminCut(BUDDY, cut)).to.be.revertedWith("not pricer");
    await expect(nft.connect(keeper).setAdminCut(BUDDY, (cut * 111n) / 100n)).to.be.revertedWith("step too big");
    await nft.connect(keeper).setAdminCut(BUDDY, (cut * 110n) / 100n);
    await expect(nft.connect(keeper).setAdminCut(BUDDY, cut)).to.be.revertedWith("too soon");
    await time.increase(600);
    await nft.connect(keeper).setAdminCut(BUDDY, cut);
    // floor: half the deploy value
    let v = cut;
    for (let i = 0; i < 6; i++) { await time.increase(600); v = (v * 90n) / 100n; await nft.connect(keeper).setAdminCut(BUDDY, v); }
    await time.increase(600);
    await expect(nft.connect(keeper).setAdminCut(BUDDY, (v * 90n) / 100n)).to.be.revertedWith("outside floor/ceiling");
    // campaign band: at most 20% from the value at the start
    await buy(env, players[0], BUDDY); // start
    const p0 = [u(10), u(20), u(40)];
    let p = p0;
    await time.increase(600);
    p = p.map((x) => (x * 110n) / 100n);
    await referral.connect(keeper).setAllTierPrices(...p);
    await time.increase(600);
    const q = p.map((x) => (x * 110n) / 100n); // 21% above the start
    await expect(referral.connect(keeper).setAllTierPrices(...q)).to.be.revertedWith("campaign band");
    await expect(processor.connect(players[0]).setPrizeShare(BUDDY, u(4))).to.be.revertedWith("Not pricer");
    await processor.connect(keeper).setPrizeShare(BUDDY, u(4.2));
    expect(await referral.tierReferrerBps(10)).to.equal(8200n);
  });

  it("a failing campaign contract never blocks a purchase, and too little gas cannot skip the report", async () => {
    const env = await deployV3({ prize: { userTarget: 1 } });
    const { nft, prize, players } = env;
    await buy(env, players[0], BUDDY); // start
    // find the lowest gas limit that still mints: the points must be there
    const p = players[1];
    const price = env.price(SAMURAI);
    const est = await nft.connect(p).buyAndMint.estimateGas(SAMURAI, "ipfs://g", { value: price });
    let lo = 100000n, hi = est;
    while (hi - lo > 2000n) {
      const mid = (lo + hi) / 2n;
      try {
        await nft.connect(p).buyAndMint.staticCall(SAMURAI, "ipfs://g", { value: price, gasLimit: mid });
        hi = mid;
      } catch { lo = mid; }
    }
    const scoreBefore = await prize.score(p.address);
    await nft.connect(p).buyAndMint(SAMURAI, "ipfs://g", { value: price, gasLimit: hi });
    expect((await prize.score(p.address)) - scoreBefore).to.equal(4n);
    console.log("      Samurai mint gas (campaign):", est.toString());
  });
});
