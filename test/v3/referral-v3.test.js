const { expect } = require("chai");
const { ethers } = require("hardhat");

// Admin share = payment - referrer share; developer = 30% of it (rounded down); admin wallet = the rest.
const split = (amount, refBps) => {
  const toRef = (amount * BigInt(refBps)) / 10000n;
  const adminShare = amount - toRef;
  const toDev = (adminShare * 3000n) / 10000n;
  return { toRef, toAdmin: adminShare - toDev, toDev };
};

describe("ReferralV3 outside the campaign: v2 tests (70% admin / 30% developer of the admin share)", function () {
  const P = [ethers.parseEther("0.0000002"), ethers.parseEther("0.0000005"), ethers.parseEther("0.000001")];
  async function deploy({ open = true, prices = P } = {}) {
    const [owner, admin, dev, alice, bob, carol, stranger] = await ethers.getSigners();
    // a campaign contract that never starts (huge target), so the referral behaves as in v2
    const prize = await (await ethers.getContractFactory("FOSPrize")).deploy({
      userTarget: 1000000, duration: 3600, seedReclaimDelay: 0, minScoreFirst: 0, milestones: [1n],
      lotteryTypes: [], lotteryPoints: [], developer: dev.address, keeper: stranger.address, verify: ethers.ZeroAddress,
    });
    const R = await ethers.getContractFactory("ReferralV3");
    const ref = await R.deploy(admin.address, dev.address, prices, prices.map((p) => p / 10n), prices.map((p) => p * 10n),
      await prize.getAddress(), { maxStepBps: 5000, interval: 60, campaignBandBps: 2000 });
    await ref.waitForDeployment();
    await prize.setSources(await ref.getAddress(), await ref.getAddress());
    if (open) await ref.closeMigration();
    return { ref, owner, admin, dev, alice, bob, carol, stranger };
  }
  const bal = (a) => ethers.provider.getBalance(a);

  it("keeps the previous rules: prices, referrer shares, tiers", async function () {
    const { ref } = await deploy();
    expect(await ref.tierPrice(2)).to.equal(ethers.parseEther("0.0000002"));
    expect(await ref.tierPrice(5)).to.equal(ethers.parseEther("0.0000005"));
    expect(await ref.tierPrice(10)).to.equal(ethers.parseEther("0.000001"));
    expect(await ref.tierReferrerBps(2)).to.equal(5000n);
    expect(await ref.tierReferrerBps(5)).to.equal(6000n);
    expect(await ref.tierReferrerBps(10)).to.equal(8200n);
    expect(await ref.DEV_BPS()).to.equal(3000n);
  });

  it("no referrer: 70% to the admin wallet at once, 30% kept for the developer", async function () {
    const { ref, admin, alice } = await deploy();
    const price = await ref.tierPrice(10);
    const before = await bal(admin.address);
    await expect(ref.connect(alice).register(ethers.ZeroAddress, 10, { value: price }))
      .to.emit(ref, "DevShareAccrued").withArgs(alice.address, (price * 3000n) / 10000n);
    const s = split(price, 0);
    expect((await bal(admin.address)) - before).to.equal(s.toAdmin);
    expect(await ref.devBalance()).to.equal(s.toDev);
    expect(s.toAdmin + s.toDev).to.equal(price);
    expect(await bal(await ref.getAddress())).to.equal(s.toDev);
  });

  for (const [tier, bps] of [[2, 5000], [5, 6000], [10, 8200]]) {
    it(`referrer on the $${tier} plan gets ${bps / 100}%; the rest is split 70/30`, async function () {
      const { ref, admin, alice, bob } = await deploy();
      await ref.connect(alice).register(ethers.ZeroAddress, tier, { value: await ref.tierPrice(tier) });
      const devAfterAlice = await ref.devBalance();
      const price = await ref.tierPrice(10);
      const [a0, r0] = [await bal(admin.address), await bal(alice.address)];
      await ref.connect(bob).register(alice.address, 10, { value: price });
      const s = split(price, bps);
      expect((await bal(alice.address)) - r0).to.equal(s.toRef);
      expect((await bal(admin.address)) - a0).to.equal(s.toAdmin);
      expect((await ref.devBalance()) - devAfterAlice).to.equal(s.toDev);
      expect(s.toRef + s.toAdmin + s.toDev).to.equal(price);
      expect(await ref.referralCount(alice.address)).to.equal(1n);
      expect(await ref.totalEarned(alice.address)).to.equal(s.toRef);
    });
  }

  it("upgrade pays the difference, same original referrer, same split", async function () {
    const { ref, admin, alice, bob } = await deploy();
    await ref.connect(alice).register(ethers.ZeroAddress, 2, { value: await ref.tierPrice(2) });
    await ref.connect(bob).register(alice.address, 2, { value: await ref.tierPrice(2) });
    await ref.connect(alice).upgrade(10, { value: await ref.getUpgradeCost(alice.address, 10) }); // alice now 82%
    const cost = await ref.getUpgradeCost(bob.address, 5);
    expect(cost).to.equal((await ref.tierPrice(5)) - (await ref.tierPrice(2)));
    const [a0, r0, d0] = [await bal(admin.address), await bal(alice.address), await ref.devBalance()];
    await ref.connect(bob).upgrade(5, { value: cost });
    const s = split(cost, 8200);
    expect((await bal(alice.address)) - r0).to.equal(s.toRef);
    expect((await bal(admin.address)) - a0).to.equal(s.toAdmin);
    expect((await ref.devBalance()) - d0).to.equal(s.toDev);
    await expect(ref.connect(bob).upgrade(2, { value: 0 })).to.be.revertedWith("not upgrade");
  });

  it("rounding: referrer + admin + developer always equals the payment", async function () {
    const prices = [70n, 130n, 1001n, 99999n, 123456789n, 3333333333333n];
    for (const p of prices) {
      const { ref, alice } = await deploy({ prices: [p, p * 3n + 1n, p * 7n + 3n] });
      const [x] = await ethers.getSigners().then((s) => s.slice(7 + prices.indexOf(p), 8 + prices.indexOf(p)));
      await ref.connect(alice).register(ethers.ZeroAddress, 5, { value: await ref.tierPrice(5) });
      const d0 = await ref.devBalance();
      const price = await ref.tierPrice(10);
      const r0 = await bal(alice.address);
      await ref.connect(x).register(alice.address, 10, { value: price });
      const s = split(price, 6000);
      expect((await bal(alice.address)) - r0).to.equal(s.toRef);
      expect(s.toRef + s.toAdmin + s.toDev).to.equal(price);
      expect((await ref.devBalance()) - d0).to.equal(s.toDev);
      expect(await bal(await ref.getAddress())).to.equal(await ref.devBalance());
    }
  });

  it("only the developer wallet withdraws the developer balance, any amount", async function () {
    const { ref, owner, admin, dev, alice, stranger } = await deploy();
    await ref.connect(alice).register(ethers.ZeroAddress, 10, { value: await ref.tierPrice(10) });
    const devBal = await ref.devBalance();
    for (const who of [owner, admin, alice, stranger]) {
      await expect(ref.connect(who).withdrawDev(1)).to.be.revertedWith("only dev wallet");
    }
    await expect(ref.connect(dev).withdrawDev(0)).to.be.revertedWith("bad amount");
    await expect(ref.connect(dev).withdrawDev(devBal + 1n)).to.be.revertedWith("bad amount");
    const d0 = await bal(dev.address);
    const tx = await ref.connect(dev).withdrawDev(100n);
    const rc = await tx.wait();
    expect((await bal(dev.address)) - d0 + rc.gasUsed * rc.gasPrice).to.equal(100n);
    expect(await ref.devBalance()).to.equal(devBal - 100n);
    await expect(ref.connect(dev).withdrawDev(devBal - 100n)).to.emit(ref, "DevWithdrawn").withArgs(dev.address, devBal - 100n);
    expect(await ref.devBalance()).to.equal(0n);
    expect(await bal(await ref.getAddress())).to.equal(0n);
  });

  it("admin withdraw never takes the developer balance (deferred admin payment)", async function () {
    const { ref, owner, alice, bob, dev } = await deploy();
    const W = await ethers.getContractFactory("RejectEtherWallet");
    const w = await W.deploy();
    await ref.connect(owner).setAdminWallet(await w.getAddress()); // admin wallet refuses ETH: its 70% is deferred
    await ref.connect(alice).register(ethers.ZeroAddress, 10, { value: await ref.tierPrice(10) });
    await ref.connect(bob).register(alice.address, 5, { value: await ref.tierPrice(5) });
    const devBal = await ref.devBalance();
    const owed = await ref.pendingWithdrawals(await w.getAddress());
    expect(owed).to.be.gt(0n);
    expect(await ref.adminWithdrawable()).to.equal(owed);
    // stray ETH sent straight to the contract belongs to the admin, as before
    await owner.sendTransaction({ to: await ref.getAddress(), value: 777n });
    expect(await ref.adminWithdrawable()).to.equal(owed + 777n);
    await w.setAccept(true);
    const w0 = await bal(await w.getAddress());
    await w.exec(await ref.getAddress(), ref.interface.encodeFunctionData("withdraw"));
    expect((await bal(await w.getAddress())) - w0).to.equal(owed + 777n);
    expect(await ref.devBalance()).to.equal(devBal);
    expect(await bal(await ref.getAddress())).to.equal(devBal);
    await expect(w.exec(await ref.getAddress(), ref.interface.encodeFunctionData("withdraw"))).to.be.reverted; // nothing left for the admin
    await ref.connect(dev).withdrawDev(devBal); // the developer can still take all of it
    expect(await bal(await ref.getAddress())).to.equal(0n);
  });

  it("owner actions (admin wallet, prices, shares) never change the developer balance", async function () {
    const { ref, owner, alice, carol } = await deploy();
    await ref.connect(alice).register(ethers.ZeroAddress, 10, { value: await ref.tierPrice(10) });
    const devBal = await ref.devBalance();
    await ref.connect(owner).setAdminWallet(carol.address);
    await ref.connect(owner).setAllTierPrices(P[0] * 12n / 10n, P[1] * 12n / 10n, P[2] * 12n / 10n);
    expect(ref.setTierReferrerBps).to.equal(undefined); // referrer shares are fixed in code
    expect(await ref.devBalance()).to.equal(devBal);
    expect(await ref.devWallet()).to.not.equal(carol.address);
  });

  it("developer wallet changes in two steps, only by the developer", async function () {
    const { ref, owner, admin, dev, alice, bob, stranger } = await deploy();
    await ref.connect(alice).register(ethers.ZeroAddress, 10, { value: await ref.tierPrice(10) });
    const devBal = await ref.devBalance();
    for (const who of [owner, admin, stranger]) {
      await expect(ref.connect(who).proposeDevWallet(who.address)).to.be.revertedWith("only dev wallet");
    }
    await expect(ref.connect(stranger).acceptDevWallet()).to.be.revertedWith("not proposed");
    await expect(ref.connect(dev).proposeDevWallet(ethers.ZeroAddress)).to.be.revertedWith("zero dev");
    await ref.connect(dev).proposeDevWallet(bob.address);
    expect(await ref.devWallet()).to.equal(dev.address); // not changed until accepted
    await expect(ref.connect(stranger).acceptDevWallet()).to.be.revertedWith("not proposed");
    await expect(ref.connect(bob).acceptDevWallet()).to.emit(ref, "DevWalletChanged").withArgs(dev.address, bob.address);
    expect(await ref.devWallet()).to.equal(bob.address);
    expect(await ref.pendingDevWallet()).to.equal(ethers.ZeroAddress);
    await expect(ref.connect(dev).withdrawDev(1)).to.be.revertedWith("only dev wallet");
    await ref.connect(bob).withdrawDev(devBal);
    expect(await ref.devBalance()).to.equal(0n);
  });

  it("re-entering withdrawDev from the developer wallet fails", async function () {
    const { ref, dev, alice } = await deploy();
    await ref.connect(alice).register(ethers.ZeroAddress, 10, { value: await ref.tierPrice(10) });
    const D = await ethers.getContractFactory("DevReentrantWallet");
    const d = await D.deploy(await ref.getAddress());
    await ref.connect(dev).proposeDevWallet(await d.getAddress());
    await d.accept();
    const devBal = await ref.devBalance();
    await expect(d.pull(devBal)).to.be.revertedWith("transfer failed");
    expect(await ref.devBalance()).to.equal(devBal);
  });

  it("deferred referrer payments are claimed by the referrer and never touch the developer balance", async function () {
    const { ref, owner, alice } = await deploy({ open: false });
    const W = await ethers.getContractFactory("RejectEtherWallet");
    const w = await W.deploy(); // a referrer wallet that refuses ETH: its share is deferred
    await ref.connect(owner).importUsers([await w.getAddress()], [5], [ethers.ZeroAddress], [0], [0]);
    await ref.connect(owner).closeMigration();
    const price = await ref.tierPrice(10);
    await ref.connect(alice).register(await w.getAddress(), 10, { value: price });
    const s = split(price, 6000);
    expect(await ref.pendingWithdrawals(await w.getAddress())).to.equal(s.toRef);
    expect(await ref.devBalance()).to.equal(s.toDev);
    await w.setAccept(true);
    await w.exec(await ref.getAddress(), ref.interface.encodeFunctionData("claim"));
    expect(await ref.pendingWithdrawals(await w.getAddress())).to.equal(0n);
    expect(await ref.devBalance()).to.equal(s.toDev);
    expect(await bal(await ref.getAddress())).to.equal(s.toDev);
  });

  it("migration: owner copies users once; registering opens only after closing", async function () {
    const { ref, owner, alice, bob, carol, stranger } = await deploy({ open: false });
    await expect(ref.connect(stranger).register(ethers.ZeroAddress, 2, { value: await ref.tierPrice(2) })).to.be.revertedWith("not open yet");
    await expect(ref.connect(stranger).importUsers([alice.address], [2], [ethers.ZeroAddress], [0], [0])).to.be.reverted;
    await ref.connect(owner).importUsers([alice.address, bob.address], [10, 2], [ethers.ZeroAddress, alice.address], [1, 0], [123n, 0n]);
    expect(await ref.isRegistered(alice.address)).to.equal(true);
    expect(await ref.userTier(alice.address)).to.equal(10n);
    expect(await ref.referredBy(bob.address)).to.equal(alice.address);
    expect(await ref.referralCount(alice.address)).to.equal(1n);
    expect(await ref.totalEarned(alice.address)).to.equal(123n);
    await expect(ref.connect(owner).importUsers([alice.address], [2], [ethers.ZeroAddress], [0], [0])).to.be.revertedWith("bad user");
    await expect(ref.connect(owner).importUsers([carol.address], [3], [ethers.ZeroAddress], [0], [0])).to.be.revertedWith("bad tier");
    await expect(ref.connect(stranger).closeMigration()).to.be.reverted;
    await ref.connect(owner).closeMigration();
    await expect(ref.connect(owner).importUsers([carol.address], [2], [ethers.ZeroAddress], [0], [0])).to.be.revertedWith("migration closed");
    // an imported user upgrades with the imported referrer and split
    const cost = await ref.getUpgradeCost(bob.address, 5);
    const r0 = await bal(alice.address);
    await ref.connect(bob).upgrade(5, { value: cost });
    expect((await bal(alice.address)) - r0).to.equal(split(cost, 8200).toRef);
    expect(await ref.totalEarned(alice.address)).to.equal(123n + split(cost, 8200).toRef);
  });

  it("invariant over many payments: balance = deferred + developer + admin withdrawable", async function () {
    const { ref, owner, dev } = await deploy();
    const signers = (await ethers.getSigners()).slice(7, 19);
    await ref.connect(signers[0]).register(ethers.ZeroAddress, 10, { value: await ref.tierPrice(10) });
    let paid = await ref.tierPrice(10);
    for (let i = 1; i < signers.length; i++) {
      const tier = [2, 5, 10][i % 3];
      const price = await ref.tierPrice(tier);
      await ref.connect(signers[i]).register(signers[(i * 5) % i].address, tier, { value: price });
      paid += price;
      if (tier < 10) { const c = await ref.getUpgradeCost(signers[i].address, 10); await ref.connect(signers[i]).upgrade(10, { value: c }); paid += c; }
    }
    const contractBal = await bal(await ref.getAddress());
    expect(contractBal).to.equal((await ref.totalPending()) + (await ref.devBalance()) + (await ref.adminWithdrawable()));
    await ref.connect(dev).withdrawDev(await ref.devBalance());
    expect(await bal(await ref.getAddress())).to.equal((await ref.totalPending()) + (await ref.adminWithdrawable()));
    expect(owner.address).to.be.properAddress;
    expect(paid).to.be.gt(0n);
  });
});
