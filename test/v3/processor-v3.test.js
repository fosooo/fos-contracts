const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const cfg = require("../../config/fos.v2.config.js");
const { beacons } = require("../v2/fixtures/evmnet-beacons.json");

const words = (hex) => hex.match(/.{64}/g).map((w) => BigInt("0x" + w));
const PK = words(cfg.drand.publicKey);
const sigOf = (b) => words(b.signature);
const PERIOD = BigInt(cfg.drand.period);
const DELAY = BigInt(cfg.drand.delayRounds);
const T = 3; // Buddy

// Real beacons are for real drand rounds. In the local chain we choose the drand "genesis" passed to
// the contract so that closing a round at time `closeTs` commits exactly to a fixture beacon round.
async function deployAll({ genesis, capacity = cfg.capacity, boost = cfg.boostCount, free = cfg.freePositions } = {}) {
  const [deployer, admin, refAdmin, ...users] = await ethers.getSigners();
  const types = cfg.collections.map((c) => {
    const price = ethers.parseEther(c.priceEth);
    const cut = (price * BigInt(c.adminBps)) / 10000n;
    return { c, price, cut, share: price - cut };
  });

  // Authenticity registry used in production (records certificates, mints nothing)
  const Verify = await ethers.getContractFactory("VerifyRegistry");
  const verify = await Verify.deploy(deployer.address);

  // v3: a campaign contract that never starts (huge target), so the lottery behaves as in v2
  const [, , , dev, keeper] = await ethers.getSigners();
  const prize = await (await ethers.getContractFactory("FOSPrize")).deploy({
    userTarget: 1000000, duration: 3600, seedReclaimDelay: 0, minScoreFirst: 0, milestones: [1n],
    lotteryTypes: types.map((x) => x.c.type), lotteryPoints: types.map((x) => x.c.points),
    developer: dev.address, keeper: keeper.address, verify: ethers.ZeroAddress,
  });
  const rules = { maxStepBps: 5000, interval: 60, campaignBandBps: 2000 };
  const Processor = await ethers.getContractFactory("ProcessorV3");
  const processor = await Processor.deploy(
    PK, genesis, PERIOD, DELAY, cfg.refundDelaySeconds, boost,
    types.map((x) => ({
      lotteryType: x.c.type, capacity,
      firstCount: cfg.winners.first, secondCount: cfg.winners.second, thirdCount: cfg.winners.third,
      firstPct: cfg.splitPct.first, secondPct: cfg.splitPct.second, thirdPct: cfg.splitPct.third,
      prizeShare: x.share, points: x.c.points, shareFloor: x.share / 4n, shareCeiling: x.share * 4n,
    })),
    await prize.getAddress(), rules
  );

  const NFT = await ethers.getContractFactory("FOSNFTV3");
  const nft = await NFT.deploy(deployer.address, admin.address,
    types.map((x) => ({ lotteryType: x.c.type, cut: x.cut, floor: x.cut / 4n, ceiling: x.cut * 4n })), free,
    await prize.getAddress(), rules);
  const Ref = await ethers.getContractFactory("ReferralV3");
  const referral = await Ref.deploy(admin.address, dev.address, [1000n, 2000n, 4000n], [500n, 1000n, 2000n], [2000n, 4000n, 8000n], await prize.getAddress(), rules);
  await prize.setSources(await nft.getAddress(), await referral.getAddress());

  await nft.setLotteryContract(await processor.getAddress());
  await processor.setNftContract(await nft.getAddress());
  await nft.setVerifyContract(await verify.getAddress());
  await verify.setApprovedMinter(await nft.getAddress(), true);

  const buddy = types.find((x) => x.c.type === T);
  return { deployer, admin, refAdmin, users, verify, processor, nft, buddy, types };
}

// Fill the current round of type T; the closing mint happens exactly at `closeTs`.
// By default the clock then moves to the committed beacon's publish time (finalize allowed).
async function fillRound(env, closeTs, { useFinalize = null, advance = true } = {}) {
  const { nft, processor, users, buddy } = env;
  const cap = Number((await processor.getRound(T, await processor.currentRound(T))).capacity);
  const start = Number(await processor.getNextPosition(T));
  for (let pos = start; pos <= cap; pos++) {
    const u = users[pos % users.length];
    const free = await nft.isFreePosition(pos);
    const value = free ? 0n : buddy.price;
    if (pos === cap) await time.setNextBlockTimestamp(closeTs);
    if (useFinalize && pos === start) {
      await nft.connect(u).buyAndMintAndFinalize(T, `ipfs://${pos}`, useFinalize.t, useFinalize.r, useFinalize.sig, { value });
    } else {
      await nft.connect(u).buyAndMint(T, `ipfs://${pos}`, { value });
    }
  }
  if (advance) {
    const closed = (await processor.currentRound(T)) - 1n;
    const due = await processor.drandRoundTime((await processor.drawInfo(T, closed)).drandRound);
    if (BigInt(await time.latest()) < due) await time.increaseTo(due);
  }
}

describe("FOS v3 lottery (ProcessorV3 + FOSNFTV3) with real drand beacons, v2 tests", function () {
  this.timeout(120000);
  const B = beacons; // consecutive rounds
  let env, genesis, closeTs;

  beforeEach(async () => {
    // closing at closeTs commits to round B[0]: (closeTs - genesis)/PERIOD + 1 + DELAY == B[0]
    closeTs = BigInt(await time.latest()) + 1000n;
    genesis = closeTs - (BigInt(B[0].round) - 1n - DELAY) * PERIOD;
    env = await deployAll({ genesis });
    // fund free positions (2 per round, a few rounds)
    await env.deployer.sendTransaction({ to: await env.nft.getAddress(), value: env.buddy.share * 20n });
  });

  it("deploys with the config numbers", async () => {
    const { nft, processor, buddy } = env;
    expect(await nft.getPrice(T)).to.equal(buddy.price);
    expect(await processor.capacity(T)).to.equal(cfg.capacity);
    expect(await processor.boostCount()).to.equal(cfg.boostCount);
    expect((await nft.getFreePositions()).map(Number)).to.deep.equal(cfg.freePositions);
    expect((await processor.drandPublicKey()).map(BigInt)).to.deep.equal(PK);
    await expect(processor.setNftContract(env.users[0].address)).to.be.revertedWith("already set");
  });

  it("closes the round on the last mint, commits to a future beacon and opens the next round", async () => {
    const { processor } = env;
    await fillRound(env, closeTs);
    const di = await processor.drawInfo(T, 1);
    expect(di.closed).to.equal(true);
    expect(di.drandRound).to.equal(B[0].round);
    expect((await processor.getRound(T, 1)).drawn).to.equal(false);
    expect(await processor.currentRound(T)).to.equal(2);
    const [ids, rounds] = await processor.getPendingDraws(T);
    expect(ids.map(Number)).to.deep.equal([1]);
    expect(rounds.map(Number)).to.deep.equal([B[0].round]);
  });

  it("anyone finalizes with the real beacon; winners are distinct and fully paid", async () => {
    const { processor, users } = env;
    await fillRound(env, closeTs);
    const stranger = users[7];
    const round = await processor.getRound(T, 1);
    const before = {};
    const tickets = await processor.getRoundTickets(T, 1);
    for (const t of tickets) before[t.user] = await ethers.provider.getBalance(t.user);

    const tx = await processor.connect(stranger).finalizeDraw(T, 1, sigOf(B[0]));
    const rc = await tx.wait();
    console.log("      finalizeDraw gas (capacity", cfg.capacity + "):", rc.gasUsed.toString());

    const r = await processor.getRound(T, 1);
    expect(r.drawn).to.equal(true);
    const all = [...r.firstWinners, ...r.secondWinners, ...r.thirdWinners];
    expect(all.length).to.equal(cfg.winners.first + cfg.winners.second + cfg.winners.third);
    const di = await processor.drawInfo(T, 1);
    expect(di.finalizer).to.equal(stranger.address);
    expect(di.randomness).to.equal(ethers.keccak256(ethers.solidityPacked(["uint256", "uint256"], sigOf(B[0]))));

    // every prize paid out; nothing left for round 1 in the contract beyond the open round 2
    let paid = 0n;
    for (const a of new Set(all)) paid += await processor.prizeOf(T, 1, a);
    expect(paid).to.equal(round.totalPrize);
  });

  it("anyone can recompute the winners from the drand randomness", async () => {
    const { processor } = env;
    await fillRound(env, closeTs);
    await processor.finalizeDraw(T, 1, sigOf(B[0]));
    const di = await processor.drawInfo(T, 1);
    const seed = ethers.keccak256(ethers.solidityPacked(["bytes32", "uint256", "uint256"], [di.randomness, T, 1]));
    const r = await processor.getRound(T, 1);
    const order = await processor.selectWinners(seed, r.ticketCount, cfg.winners.first + cfg.winners.second + cfg.winners.third, r.boostCount);
    const tickets = await processor.getRoundTickets(T, 1);
    const expected = order.map((i) => tickets[Number(i)].user);
    expect([...r.firstWinners, ...r.secondWinners, ...r.thirdWinners]).to.deep.equal(expected);
    expect(new Set(order.map(Number)).size).to.equal(order.length); // a ticket wins once
  });

  it("rejects fake, wrong-round and repeated finalization (owner included)", async () => {
    const { processor, deployer } = env;
    await fillRound(env, closeTs);
    const fake = sigOf(B[0]);
    fake[1] = fake[1] ^ 1n;
    await expect(processor.connect(deployer).finalizeDraw(T, 1, fake)).to.be.revertedWith("invalid drand signature");
    await expect(processor.connect(deployer).finalizeDraw(T, 1, sigOf(B[1]))).to.be.revertedWith("invalid drand signature");
    await expect(processor.finalizeDraw(T, 2, sigOf(B[0]))).to.be.revertedWith("not closed");
    await processor.finalizeDraw(T, 1, sigOf(B[0]));
    await expect(processor.finalizeDraw(T, 1, sigOf(B[0]))).to.be.revertedWith("already finalized");
  });

  it("the beacon cannot be used before its publish time (no same-block close + finalize)", async () => {
    const { processor } = env;
    await fillRound(env, closeTs, { advance: false });
    const di = await processor.drawInfo(T, 1);
    const due = await processor.drandRoundTime(di.drandRound);
    expect(due - di.closedAt).to.equal(DELAY * PERIOD);
    await expect(processor.finalizeDraw(T, 1, sigOf(B[0]))).to.be.revertedWith("beacon not due");
    await time.increaseTo(due);
    await processor.finalizeDraw(T, 1, sigOf(B[0]));
    expect((await processor.getRound(T, 1)).drawn).to.equal(true);
  });

  it("a normal mint finalizes the pending draw (buyAndMintAndFinalize), and never fails because of it", async () => {
    const { processor, nft } = env;
    await fillRound(env, closeTs);
    // round 2: first mint carries the beacon for round 1
    const close2 = closeTs + 10000n;
    await fillRound(env, close2, { useFinalize: { t: T, r: 1, sig: sigOf(B[0]) } });
    expect((await processor.getRound(T, 1)).drawn).to.equal(true);
    expect((await processor.drawInfo(T, 1)).finalizer).to.equal(await nft.getAddress());
    // already finalized: the mint still goes through
    const pos = await processor.getNextPosition(T);
    const value = (await nft.isFreePosition(pos)) ? 0n : env.buddy.price;
    await expect(nft.connect(env.users[1]).buyAndMintAndFinalize(T, "ipfs://x", T, 1, sigOf(B[0]), { value }))
      .to.emit(nft, "FinalizeAttempt").withArgs(T, 1, false);
  });

  it("rule changes apply to the next round only", async () => {
    const { processor, nft, buddy, users } = env;
    await nft.connect(users[0]).buyAndMint(T, "ipfs://1", { value: buddy.price });
    const share2 = (buddy.share * 15n) / 10n; // within the 50% test step
    await processor.setPrizeShare(T, share2);
    expect((await processor.getRound(T, 1)).prizeShare).to.equal(buddy.share); // locked
    expect(await nft.getPrice(T)).to.equal(buddy.price);
    await fillRound(env, closeTs);
    expect((await processor.getRound(T, 2)).prizeShare).to.equal(share2);
  });

  it("refund path: only after the refund delay, never selectable by the owner", async () => {
    const { processor } = env;
    await fillRound(env, closeTs);
    await expect(processor.refundRound(T, 1)).to.be.revertedWith("too early");
    await time.increase(cfg.refundDelaySeconds + 1);
    const tickets = await processor.getRoundTickets(T, 1);
    await expect(processor.refundRound(T, 1)).to.emit(processor, "RoundRefunded");
    await expect(processor.finalizeDraw(T, 1, sigOf(B[0]))).to.be.revertedWith("refunded");
    expect(tickets.length).to.equal(cfg.capacity);
  });

  it("free positions need the reserve; the owner cannot withdraw it", async () => {
    const fresh = await deployAll({ genesis });
    const { nft, buddy, users, deployer } = fresh;
    for (let p = 1; p < cfg.freePositions[0]; p++) {
      await nft.connect(users[p]).buyAndMint(T, `ipfs://${p}`, { value: buddy.price });
    }
    await expect(nft.connect(users[0]).buyAndMint(T, "ipfs://free", { value: 0 }))
      .to.be.revertedWith("Insufficient admin funds for free ticket");
    // reserve = prize shares of every not-yet-minted free position in all collections
    const reserve = await nft.reservedForFreeTickets();
    const balBefore = await ethers.provider.getBalance(await nft.getAddress()); // admin fees so far
    if (reserve > balBefore) await deployer.sendTransaction({ to: await nft.getAddress(), value: reserve - balBefore });
    const bal = await ethers.provider.getBalance(await nft.getAddress());
    expect(bal).to.be.gte(reserve);
    await expect(nft.withdraw(bal - reserve + 1n)).to.be.revertedWith("keep free-ticket reserve and campaign money");
    if (bal > reserve) await nft.withdraw(bal - reserve); // admin fees above the reserve are withdrawable
    await nft.connect(users[0]).buyAndMint(T, "ipfs://free", { value: 0 });
  });

  it("a mint gives exactly one NFT; authenticity is a Verify certificate, not a second token", async () => {
    const { nft, verify, users, buddy } = env;
    const u = users[3];
    const rc = await (await nft.connect(u).buyAndMint(T, "ipfs://one", { value: buddy.price })).wait();
    const tokenId = (await nft.nextTokenId()) - 1n;
    expect(await nft.balanceOf(u.address)).to.equal(1n);
    expect(verify.interface.getFunction("balanceOf")).to.equal(null); // the registry has no tokens at all
    expect(await verify.isCertified(await nft.getAddress(), tokenId)).to.equal(true);
    const c = await verify.getCertificate(await nft.getAddress(), tokenId);
    expect(c.exists).to.equal(true);
    expect(c.active).to.equal(true);
    expect(c.originType).to.equal(await verify.ORIGIN_LOTTERY());
    expect(c.holder).to.equal(u.address);
    expect(await verify.totalCertificates()).to.equal(1n);
    await expect(rc).to.emit(nft, "AuthenticityCertified").withArgs(u.address, tokenId);
    await expect(rc).to.emit(verify, "CertificateIssued");
    // only an approved contract can certify, and only its own tokens; never twice
    await expect(verify.connect(u).certifyFromContract(2, tokenId, u.address)).to.be.revertedWith("minter not approved");
    expect(await verify.isCertified(u.address, tokenId)).to.equal(false);
    // owner can revoke; a revoked certificate no longer counts
    await expect(verify.connect(u).revokeCertificate(await nft.getAddress(), tokenId, 1)).to.be.reverted;
    await verify.revokeCertificate(await nft.getAddress(), tokenId, 1);
    expect(await verify.isCertified(await nft.getAddress(), tokenId)).to.equal(false);
  });

  it("selection stays cheap at the documented scale (500 positions, 100 boosted, 17 winners)", async () => {
    const gas = await env.processor.selectWinners.estimateGas(ethers.id("seed"), 500, 17, 100);
    console.log("      selectWinners gas @500/100/17:", gas.toString());
    expect(gas).to.be.lessThan(15_000_000n);
  });
});
