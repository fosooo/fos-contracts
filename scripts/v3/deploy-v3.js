/**
 * Deploy FOS v3 in one go: FOSPrize, ProcessorV3, FOSNFTV3, ReferralV3; link them; approve them in the
 * existing VerifyRegistry; set the keeper as pricer; open the referral; fund the seed and the free seats.
 *
 *   ETH_USD=<rate> npx hardhat run scripts/v3/deploy-v3.js --network hardhat
 *   ETH_USD=<rate> npx hardhat run scripts/v3/deploy-v3.js --network robinhood
 * (CONFIG defaults to config/fos.v3.final.config.js; NO_FUNDING=1 skips the seed and the free-seat money)
 *
 * Writes deploy-v3-<network>.json with every address, tx hash and the config used.
 */
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const cfg = require(path.resolve(process.env.CONFIG || "config/fos.v3.final.config.js"));

const { ethers } = hre;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const words = (hex) => hex.match(/.{64}/g).map((w) => BigInt("0x" + w));
const eth = (s) => ethers.parseEther(String(s));
const txLog = [];
let gasTotal = 0n;
let firstBlock = null;
const signerRef = { s: undefined };
const live = () => !["hardhat", "localhost"].includes(hre.network.name);

async function waitTx(label, send) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const rc = await (await send()).wait();
      gasTotal += rc.gasUsed;
      txLog.push({ label, hash: rc.hash, gasUsed: rc.gasUsed.toString() });
      console.log(`  ✓ ${label}  gas=${rc.gasUsed}`);
      if (live()) await sleep(1200);
      return rc;
    } catch (e) {
      const msg = e?.message || String(e);
      if (!/in-flight transaction limit|nonce|replacement/i.test(msg) || attempt === 5) throw e;
      console.warn(`  … ${label} retry ${attempt}: ${msg.slice(0, 120)}`);
      await sleep(4000 * attempt);
    }
  }
}

async function deploy(label, name, args) {
  const c = await (await ethers.getContractFactory(name, signerRef.s)).deploy(...args);
  const rc = await c.deploymentTransaction().wait();
  gasTotal += rc.gasUsed;
  if (firstBlock === null) firstBlock = rc.blockNumber;
  txLog.push({ label, hash: rc.hash, gasUsed: rc.gasUsed.toString(), address: await c.getAddress() });
  console.log(`  ✓ ${label} ${await c.getAddress()}  gas=${rc.gasUsed}`);
  if (live()) await sleep(1500);
  return c;
}

// FORK_AS=0x…: on a local fork of Robinhood, act as that wallet (impersonated, no key needed)
async function getDeployer() {
  const as = process.env.FORK_AS;
  if (!as) return (await ethers.getSigners())[0];
  if (live()) throw new Error("FORK_AS only on a local fork");
  await hre.network.provider.request({ method: "hardhat_impersonateAccount", params: [as] });
  await hre.network.provider.request({ method: "hardhat_setBalance", params: [as, "0x56BC75E2D63100000"] });
  await hre.network.provider.request({ method: "evm_mine", params: [] }); // later calls run on a local block
  return ethers.getSigner(as);
}

async function main() {
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  if (live() && chainId !== 4663) throw new Error("Use --network robinhood, hardhat or localhost");
  const deployer = await getDeployer();
  signerRef.s = deployer;
  const before = await ethers.provider.getBalance(deployer.address);
  console.log(`${cfg.label}  network ${hre.network.name} (${chainId})  deployer ${deployer.address}  balance ${ethers.formatEther(before)} ETH`);
  for (const [k, v] of Object.entries(cfg.wallets)) if (!ethers.isAddress(v)) throw new Error(`Invalid wallet ${k}`);

  const lo = (v) => (v * BigInt(cfg.priceFloorPct)) / 100n;
  const hi = (v) => (v * BigInt(cfg.priceCeilingPct)) / 100n;
  const types = cfg.collections.map((c) => ({ ...c, share: eth(c.shareEth), cut: eth(c.cutEth) }));
  const plans = cfg.plansEth.map(eth);

  // Verify: the existing registry on Robinhood; a fresh one in a local run
  let verify;
  if (chainId === 4663 && (await ethers.provider.getCode(cfg.verifyRegistry)) !== "0x") {
    verify = await ethers.getContractAt("VerifyRegistry", cfg.verifyRegistry, deployer);
    if ((await verify.owner()) !== deployer.address) throw new Error("deployer does not own VerifyRegistry");
  } else {
    verify = await deploy("VerifyRegistry (local)", "VerifyRegistry", [deployer.address]);
  }
  const verifyAddr = await verify.getAddress();

  console.log("\nDeploying…");
  const prize = await deploy("FOSPrize", "FOSPrize", [{
    userTarget: cfg.prize.userTarget,
    duration: cfg.prize.durationSeconds,
    seedReclaimDelay: cfg.prize.seedReclaimSeconds,
    minScoreFirst: cfg.prize.minScoreFirst,
    milestones: cfg.prize.milestonesEth.map(eth),
    lotteryTypes: types.map((t) => t.type),
    lotteryPoints: types.map((t) => t.points),
    developer: cfg.wallets.developer,
    keeper: cfg.wallets.keeper,
    verify: verifyAddr,
  }]);
  const prizeAddr = await prize.getAddress();
  const processor = await deploy("ProcessorV3", "ProcessorV3", [
    words(cfg.drand.publicKey), cfg.drand.genesisTime, cfg.drand.period, cfg.drand.delayRounds,
    cfg.refundDelaySeconds, cfg.boostCount,
    types.map((t) => ({
      lotteryType: t.type, capacity: cfg.capacity,
      firstCount: cfg.winners.first, secondCount: cfg.winners.second, thirdCount: cfg.winners.third,
      firstPct: cfg.splitPct.first, secondPct: cfg.splitPct.second, thirdPct: cfg.splitPct.third,
      prizeShare: t.share, points: t.points, shareFloor: lo(t.share), shareCeiling: hi(t.share),
    })),
    prizeAddr, cfg.guard,
  ]);
  const nft = await deploy("FOSNFTV3", "FOSNFTV3", [
    deployer.address, cfg.wallets.mintAdmin,
    types.map((t) => ({ lotteryType: t.type, cut: t.cut, floor: lo(t.cut), ceiling: hi(t.cut) })),
    cfg.freePositions, prizeAddr, cfg.guard,
  ]);
  const referral = await deploy("ReferralV3", "ReferralV3", [
    cfg.wallets.referralAdmin, cfg.wallets.developer, plans, plans.map(lo), plans.map(hi), prizeAddr, cfg.guard,
  ]);
  const [processorAddr, nftAddr, referralAddr] = await Promise.all([processor, nft, referral].map((c) => c.getAddress()));

  console.log("\nLinking…");
  await waitTx("FOSNFTV3.setLotteryContract", () => nft.setLotteryContract(processorAddr));
  await waitTx("ProcessorV3.setNftContract", () => processor.setNftContract(nftAddr));
  await waitTx("FOSPrize.setSources", () => prize.setSources(nftAddr, referralAddr));
  await waitTx("FOSNFTV3.setVerifyContract", () => nft.setVerifyContract(verifyAddr));
  await waitTx("ReferralV3.setVerifyContract", () => referral.setVerifyContract(verifyAddr));
  for (const [n, a] of [["FOSNFTV3", nftAddr], ["ReferralV3", referralAddr], ["FOSPrize", prizeAddr]]) {
    await waitTx(`Verify.setApprovedMinter(${n})`, () => verify.setApprovedMinter(a, true));
  }
  for (const [n, c] of [["ProcessorV3", processor], ["FOSNFTV3", nft], ["ReferralV3", referral]]) {
    await waitTx(`${n}.setPricer(keeper)`, () => c.setPricer(cfg.wallets.keeper));
  }
  await waitTx("ReferralV3.closeMigration", () => referral.closeMigration());

  // NO_FUNDING=1: deploy only; send the seed (FOSPrize.fund) and the free-seat money (plain transfer to
  // FOSNFTV3) later. The seed must arrive before the campaign starts; the free-seat money before seat 10.
  if (process.env.NO_FUNDING === "1") {
    console.log(`\nFunding skipped: later send ${cfg.prize.seedEth} ETH with FOSPrize.fund() and ${cfg.nftReserveEth} ETH to FOSNFTV3`);
  } else {
    console.log("\nFunding…");
    await waitTx(`FOSPrize.fund (seed ${cfg.prize.seedEth} ETH)`, () => prize.fund({ value: eth(cfg.prize.seedEth) }));
    await waitTx(`FOSNFTV3 free-seat money ${cfg.nftReserveEth} ETH`, () => deployer.sendTransaction({ to: nftAddr, value: eth(cfg.nftReserveEth) }));
  }

  console.log("\nChecks…");
  for (const t of types) {
    const p = await nft.getPrice(t.type);
    if (p !== t.share + t.cut) throw new Error(`price mismatch ${t.name}`);
    console.log(`  ${t.name}: ${ethers.formatEther(p)} ETH`);
  }
  for (const [i, tier] of [2, 5, 10].entries()) if ((await referral.tierPrice(tier)) !== plans[i]) throw new Error(`plan ${tier}`);
  if ((await prize.nft()) !== nftAddr || (await prize.referral()) !== referralAddr) throw new Error("prize sources");
  if (process.env.NO_FUNDING !== "1" && (await prize.totalReceived()) !== eth(cfg.prize.seedEth)) throw new Error("seed");

  const after = await ethers.provider.getBalance(deployer.address);
  const out = {
    version: "v3", label: cfg.label, network: hre.network.name, chainId,
    explorer: chainId === 4663 ? "https://robinhoodchain.blockscout.com" : null,
    deployer: deployer.address, deployedAt: new Date().toISOString(), deployBlock: firstBlock,
    verify: verifyAddr, prize: prizeAddr, processor: processorAddr, processorMode: "drand_evmnet_bls_bn254",
    fosNft: nftAddr, nft: nftAddr, referral: referralAddr,
    mintAdminWallet: cfg.wallets.mintAdmin, referralAdminWallet: cfg.wallets.referralAdmin,
    developerWallet: cfg.wallets.developer, keeperWallet: cfg.wallets.keeper,
    referralContract: "ReferralV3", verifyContract: "VerifyRegistry",
    gasUsedTotal: gasTotal.toString(), costEth: ethers.formatEther(before - after),
    // same shape as the v2 deploy file, so every site reader keeps working when this file becomes the live one
    config: {
      collections: types.map((t) => ({
        type: t.type, name: t.name, priceEth: ethers.formatEther(t.share + t.cut),
        adminBps: Number((t.cut * 10000n) / (t.share + t.cut)), points: t.points,
      })),
      capacity: cfg.capacity, winners: cfg.winners, splitPct: cfg.splitPct, boostCount: cfg.boostCount,
      freePositions: cfg.freePositions, wallets: cfg.wallets,
      referralTiers: Object.fromEntries([2, 5, 10].map((tier, i) => [tier, { priceEth: ethers.formatEther(plans[i]), referrerBps: [5000, 6000, 8200][i] }])),
      drand: cfg.drand, refundDelaySeconds: cfg.refundDelaySeconds,
    },
    v3config: cfg, transactions: txLog,
  };
  const file = path.join(process.cwd(), `deploy-v3-${hre.network.name}.json`);
  fs.writeFileSync(file, JSON.stringify(out, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  console.log(`\nTotal gas ${gasTotal}  cost ${out.costEth} ETH  →  ${path.basename(file)}`);
  return out;
}

module.exports = { main };
if (require.main === module) main().catch((e) => { console.error(e); process.exitCode = 1; });
