/**
 * Deploy FOS v2 (VerifyRegistry, ProcessorV2, FOSNFTV2, ReferralV2) from config/fos.v2.config.js.
 * Wallet addresses come from cfg.wallets (fill them in before deploying).
 *
 *   npx hardhat run scripts/deploy.js --network hardhat     # local dry run (gas estimate)
 *   npx hardhat run scripts/deploy.js --network robinhood   # mainnet (chain 4663)
 *
 * (v2 contracts) Writes deployments/<network>-v2.json with every address, tx hash and the config used.
 */
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const cfg = require("../config/fos.v2.config.js");

const { ethers } = hre;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const words = (hex) => hex.match(/.{64}/g).map((w) => BigInt("0x" + w));
const txLog = [];
let gasTotal = 0n;
let firstBlock = null; // block of the first deployment: history (logs) starts here

async function waitTx(label, txPromise) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const tx = await txPromise();
      const rc = await tx.wait();
      gasTotal += rc.gasUsed;
      txLog.push({ label, hash: rc.hash, gasUsed: rc.gasUsed.toString() });
      console.log(`  ✓ ${label}  gas=${rc.gasUsed}`);
      if (hre.network.name !== "hardhat") await sleep(1200);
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
  const factory = await ethers.getContractFactory(name);
  const c = await factory.deploy(...args);
  const rc = await c.deploymentTransaction().wait();
  gasTotal += rc.gasUsed;
  if (firstBlock === null) firstBlock = rc.blockNumber;
  txLog.push({ label, hash: rc.hash, gasUsed: rc.gasUsed.toString(), address: await c.getAddress() });
  console.log(`  ✓ ${label} ${await c.getAddress()}  gas=${rc.gasUsed}`);
  if (hre.network.name !== "hardhat") await sleep(1500);
  return c;
}

async function main() {
  const net = await ethers.provider.getNetwork();
  const chainId = Number(net.chainId);
  const isMainnet = chainId === 4663;
  if (!isMainnet && !["hardhat", "localhost"].includes(hre.network.name)) throw new Error("Use --network robinhood, hardhat or localhost");

  const [deployer] = await ethers.getSigners();
  const balanceBefore = await ethers.provider.getBalance(deployer.address);
  console.log(`Network ${hre.network.name} (${chainId})  deployer ${deployer.address}  balance ${ethers.formatEther(balanceBefore)} ETH`);

  const { mintAdmin, referralAdmin, developer } = cfg.wallets;
  for (const [k, v] of Object.entries(cfg.wallets)) {
    if (!ethers.isAddress(v)) throw new Error(`Invalid wallet ${k}`);
  }

  const types = cfg.collections.map((c) => {
    const price = ethers.parseEther(c.priceEth);
    const cut = (price * BigInt(c.adminBps)) / 10000n;
    return { ...c, price, cut, share: price - cut };
  });

  console.log("\nDeploying…");
  const verify = await deploy("VerifyRegistry", "VerifyRegistry", [deployer.address]);
  const processor = await deploy("ProcessorV2", "ProcessorV2", [
    words(cfg.drand.publicKey),
    cfg.drand.genesisTime,
    cfg.drand.period,
    cfg.drand.delayRounds,
    cfg.refundDelaySeconds,
    cfg.boostCount,
    types.map((t) => ({
      lotteryType: t.type,
      capacity: cfg.capacity,
      firstCount: cfg.winners.first,
      secondCount: cfg.winners.second,
      thirdCount: cfg.winners.third,
      firstPct: cfg.splitPct.first,
      secondPct: cfg.splitPct.second,
      thirdPct: cfg.splitPct.third,
      prizeShare: t.share,
      points: t.points,
    })),
  ]);
  const nft = await deploy("FOSNFTV2", "FOSNFTV2", [
    deployer.address,
    mintAdmin,
    types.map((t) => t.type),
    types.map((t) => t.cut),
    cfg.freePositions,
  ]);
  const referral = await deploy("ReferralV2", "ReferralV2", [referralAdmin, developer]);

  console.log("\nLinking…");
  const [verifyAddr, processorAddr, nftAddr, referralAddr] = await Promise.all(
    [verify, processor, nft, referral].map((c) => c.getAddress())
  );
  await waitTx("FOSNFTV2.setLotteryContract", () => nft.setLotteryContract(processorAddr));
  await waitTx("ProcessorV2.setNftContract", () => processor.setNftContract(nftAddr));
  await waitTx("FOSNFTV2.setVerifyContract", () => nft.setVerifyContract(verifyAddr));
  await waitTx("Verify.setApprovedMinter(FOSNFTV2)", () => verify.setApprovedMinter(nftAddr, true));
  await waitTx("Referral.setVerifyContract", () => referral.setVerifyContract(verifyAddr));
  await waitTx("Verify.setApprovedMinter(Referral)", () => verify.setApprovedMinter(referralAddr, true));

  console.log("\nReferral plans…");
  for (const [tier, t] of Object.entries(cfg.referralTiers)) {
    const price = ethers.parseEther(t.priceEth);
    const curP = await referral.tierPrice(tier);
    const curB = await referral.tierReferrerBps(tier);
    if (curP !== price || Number(curB) !== t.referrerBps) {
      await waitTx(`Referral.setTierConfig(${tier})`, () => referral.setTierConfig(tier, price, t.referrerBps));
    }
  }
  // a fresh contract has nothing to copy: open registering
  await waitTx("ReferralV2.closeMigration", () => referral.closeMigration());

  console.log("\nChecks…");
  for (const t of types) {
    const p = await nft.getPrice(t.type);
    if (p !== t.price) throw new Error(`price mismatch for ${t.name}`);
    console.log(`  ${t.name}: price ${ethers.formatEther(p)} ETH (share ${ethers.formatEther(t.share)}, admin ${ethers.formatEther(t.cut)})`);
  }
  const reserve = await nft.reservedForFreeTickets();
  console.log(`  free-position reserve to fund: ${ethers.formatEther(reserve)} ETH (${reserve} wei)`);

  const balanceAfter = await ethers.provider.getBalance(deployer.address);
  const out = {
    network: hre.network.name,
    chainId,
    explorer: isMainnet ? "https://robinhoodchain.blockscout.com" : null,
    deployer: deployer.address,
    deployedAt: new Date().toISOString(),
    deployBlock: firstBlock,
    verify: verifyAddr,
    processor: processorAddr,
    processorMode: "drand_evmnet_bls_bn254",
    fosNft: nftAddr,
    nft: nftAddr,
    referral: referralAddr,
    mintAdminWallet: mintAdmin,
    referralAdminWallet: referralAdmin,
    developerWallet: developer,
    referralContract: "ReferralV2",
    verifyContract: "VerifyRegistry",
    freePositionReserveWei: reserve.toString(),
    gasUsedTotal: gasTotal.toString(),
    costEth: ethers.formatEther(balanceBefore - balanceAfter),
    config: cfg,
    transactions: txLog,
  };
  const file = path.join(__dirname, "..", "deployments", `${hre.network.name}-v2.json`);
  fs.writeFileSync(file, JSON.stringify(out, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  console.log(`\nTotal gas ${gasTotal}  cost ${out.costEth} ETH  →  ${path.basename(file)}`);
  return out;
}

module.exports = { main };
if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
