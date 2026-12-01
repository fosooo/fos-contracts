/**
 * Safety check for owner changes to the v2 contracts, run before any transaction is sent.
 *
 * Compares config/fos.v2.config.js (or CONFIG=/path/file.js) with what is live on chain and:
 *   - blocks values that would lose money or lock funds (ERRORS),
 *   - explains changes that are allowed but have side effects (WARNINGS, need CONFIRM=YES to apply),
 *   - lists every transaction that would be sent and simulates each one from the owner address.
 *
 *   npx hardhat compile && node scripts/check-config.js   # read-only, never sends anything
 *   CONFIG=/tmp/new.config.js node scripts/check-config.js
 *
 * apply-config-v2.js runs this first and stops on any error.
 */
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");
const ART = (p) => require(path.join(ROOT, "artifacts", "contracts", p)).abi;
const ABI = {
  processor: ART("v2/ProcessorV2.sol/ProcessorV2.json"),
  nft: ART("v2/FOSNFTV2.sol/FOSNFTV2.json"),
  referral: ART("ReferralV2.sol/ReferralV2.json"),
};

// Limits (see the 2026-11-11 audit): refundRound pays every ticket in one transaction, so very large rounds
// might not be refundable. Measured on a fork of Robinhood Chain (2026-11-15): a full 500-ticket round refunds
// in 6.28M gas and its closing mint uses 0.56M, far below the ~32M per-transaction limit.
const MAX_SAFE_CAPACITY = 500;
const MAX_ADMIN_BPS = 2000; // admin fee above 20% of the mint price is refused
const LEADERBOARD_CONFIG = "/var/www/fos.ooo/includes/lottery_config.php";
const FUNDED_ROUNDS = 3; // free seats of this many future rounds should stay funded

function loadConfig() {
  const file = process.env.CONFIG ? path.resolve(process.env.CONFIG) : path.join(ROOT, "config", "fos.v2.config.js");
  delete require.cache[require.resolve(file)];
  return { file, cfg: require(file) };
}

function loadDeploy(network = "robinhood") {
  const file = process.env.DEPLOY_JSON || path.join(ROOT, "deployments", `${network}-v2.json`);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** leaderboard points per collection used by the website database (must equal the chain). */
function serverPoints() {
  try {
    const src = fs.readFileSync(LEADERBOARD_CONFIG, "utf8");
    const out = {};
    for (const m of src.matchAll(/(\d+)\s*=>\s*\[[\s\S]*?'leaderboard_points'\s*=>\s*(\d+)/g)) out[Number(m[1])] = Number(m[2]);
    return out;
  } catch (_) {
    return null;
  }
}

const isInt = (v) => Number.isInteger(v);
const eth = (wei) => ethers.formatEther(wei);
const sameList = (a, b) => a.length === b.length && a.every((x, i) => BigInt(x) === BigInt(b[i]));

/**
 * Returns { errors, warnings, txs, notes }. txs: [{ label, contract, method, args }] in send order.
 * `provider` is any ethers provider for the chain the contracts live on.
 */
async function checkConfig({ cfg, dep, provider }) {
  const errors = [];
  const warnings = [];
  const notes = [];
  const txs = [];
  const processor = new ethers.Contract(dep.processor, ABI.processor, provider);
  const nft = new ethers.Contract(dep.fosNft, ABI.nft, provider);
  const referral = new ethers.Contract(dep.referral, ABI.referral, provider);
  const tx = (label, contract, method, args) => txs.push({ label, contract, method, args });

  // ---------------------------------------------------------------- round rules (shared)
  const cap = cfg.capacity;
  const w = cfg.winners || {};
  const s = cfg.splitPct || {};
  const free = (cfg.freePositions || []).map(Number);
  const totalWinners = (w.first || 0) + (w.second || 0) + (w.third || 0);

  if (!isInt(cap) || cap < 1) errors.push(`capacity must be a whole number ≥ 1 (got ${cap})`);
  else if (cap > MAX_SAFE_CAPACITY && process.env.ALLOW_LARGE_CAPACITY !== "1") {
    errors.push(`capacity ${cap} is above ${MAX_SAFE_CAPACITY}: if drand ever stops, refunding a round pays every ticket in one transaction ` +
      `(~38k gas per ticket, ${cap} ≈ ${(cap * 37.6 / 1000).toFixed(1)}M gas) and could exceed the chain's per-transaction gas limit, locking that round's pool. ` +
      `Set ALLOW_LARGE_CAPACITY=1 only after confirming the limit on Robinhood Chain.`);
  }
  for (const [k, v] of Object.entries({ first: w.first, second: w.second, third: w.third })) {
    if (!isInt(v) || v < 0) errors.push(`winners.${k} must be a whole number ≥ 0 (got ${v})`);
  }
  if (totalWinners < 1) errors.push("at least one recipient per round is required: with 0/0/0 every round's pool would stay locked in the contract forever");
  if (isInt(cap) && totalWinners > cap) errors.push(`${totalWinners} recipients cannot be picked from ${cap} seats`);
  const pcts = [s.first, s.second, s.third];
  if (pcts.some((p) => !isInt(p) || p < 0)) errors.push(`split percentages must be whole numbers ≥ 0 (got ${pcts.join("/")})`);
  else if (pcts.reduce((a, b) => a + b, 0) !== 100) errors.push(`split must add up to 100 (got ${pcts.join("+")} = ${pcts.reduce((a, b) => a + b, 0)})`);
  for (const [k, n, p] of [["first", w.first, s.first], ["second", w.second, s.second], ["third", w.third, s.third]]) {
    if (n === 0 && p > 0) errors.push(`${k} group has 0 recipients but ${p}% of the pool: that money would all go to the 1st recipient as rounding leftover`);
    if (n > 0 && p === 0) errors.push(`${k} group has ${n} recipients but 0%: they would be "selected" and receive nothing`);
  }
  if (!isInt(cfg.boostCount) || cfg.boostCount < 0) errors.push(`boostCount must be a whole number ≥ 0 (got ${cfg.boostCount})`);
  else if (isInt(cap) && cfg.boostCount > cap) warnings.push(`boostCount ${cfg.boostCount} is larger than the round (${cap}): every seat would get double weight, i.e. no boost`);
  if (new Set(free).size !== free.length) errors.push(`free positions contain duplicates: ${free.join(",")}`);
  for (const p of free) if (!isInt(p) || p < 1 || (isInt(cap) && p > cap)) errors.push(`free position ${p} is outside 1..${cap}`);
  if (isInt(cap) && free.length > cap / 10) warnings.push(`${free.length} free seats in a ${cap}-seat round (${(free.length / cap * 100).toFixed(0)}%): check the admin fees can fund them (see below)`);

  // ---------------------------------------------------------------- per collection
  const pointsOnServer = serverPoints();
  let nextRoundFreeCost = 0n;
  for (const c of cfg.collections) {
    const t = c.type;
    const label = `${c.name} (${t})`;
    if (!(await processor.isValidType(t))) { errors.push(`${label}: collection does not exist on chain`); continue; }
    let price;
    try { price = ethers.parseEther(String(c.priceEth)); } catch (_) { errors.push(`${label}: bad priceEth ${c.priceEth}`); continue; }
    if (price <= 0n) errors.push(`${label}: price must be > 0`);
    if (!isInt(c.adminBps) || c.adminBps < 0 || c.adminBps > MAX_ADMIN_BPS) errors.push(`${label}: admin fee ${c.adminBps / 100}% is outside 0–${MAX_ADMIN_BPS / 100}%`);
    const cut = (price * BigInt(c.adminBps || 0)) / 10000n;
    const share = price - cut;
    if (share <= 0n) errors.push(`${label}: prize share would be 0`);
    const [curShare, curCut, curPoints, curCap, curF, curS, curT, curFp, curSp, curTp, cur] = await Promise.all([
      processor.prizeShare(t), nft.adminCut(t), processor.pointsPerPurchase(t), processor.capacity(t),
      processor.firstCount(t), processor.secondCount(t), processor.thirdCount(t),
      processor.firstPct(t), processor.secondPct(t), processor.thirdPct(t), processor.currentRound(t)]);
    const curTickets = Number(await processor.getRoundTicketCount(t, cur));
    const when = curTickets === 0 ? "from the current round (it has no mints yet)" : `from round ${Number(cur) + 1} (round ${cur} already has ${curTickets} mints and keeps its rules)`;

    // rounding: per-recipient prizes must divide cleanly or the leftover goes to the 1st recipient
    if (isInt(cap) && totalWinners >= 1 && share > 0n) {
      const pool = share * BigInt(cap);
      const each = [[w.first, s.first], [w.second, s.second], [w.third, s.third]].map(([n, p]) => (n ? (pool * BigInt(p)) / 100n / BigInt(n) : 0n));
      const paid = each[0] * BigInt(w.first || 0) + each[1] * BigInt(w.second || 0) + each[2] * BigInt(w.third || 0);
      if (pool - paid > 0n) notes.push(`${label}: a full round leaves ${pool - paid} wei rounding leftover, paid to the 1st recipient (harmless)`);
    }

    if (share !== curShare || cut !== curCut) {
      const oldPct = Number((curCut * 10000n) / (curCut + curShare)) / 100;
      warnings.push(`${label}: price ${eth(curShare + curCut)} → ${eth(price)} ETH (admin fee ${oldPct}% → ${c.adminBps / 100}%). ` +
        `The admin fee changes at once for the round being sold; the prize share applies ${when}. Both are sent together so the percentage stays as configured.`);
      // The round being sold keeps its prize share but takes the new admin fee at once (the contract
      // has no per-round fee), so its buyers would pay a different price and fee percentage.
      if (cut !== curCut && curTickets > 0) {
        const roundShare = (await processor.getRound(t, cur)).prizeShare;
        const midPrice = roundShare + cut;
        const midPct = Number((cut * 10000n) / midPrice) / 100;
        const msg = `${label}: until round ${cur} fills (${curTickets} mints so far), its remaining buyers would pay ${eth(midPrice)} ETH ` +
          `= prize ${eth(roundShare)} + admin fee ${eth(cut)} (${midPct}% fee instead of ${c.adminBps / 100}%).`;
        if (Math.abs(midPct - c.adminBps / 100) > 1 && process.env.ALLOW_MIDROUND_FEE !== "1") {
          errors.push(msg + " Apply right after a round of this collection closes (its new round has 0 mints), or set ALLOW_MIDROUND_FEE=1 to accept it.");
        } else {
          warnings.push(msg);
        }
      }
      if (share !== curShare) tx(`${label} prize share ${eth(share)} ETH`, "processor", "setPrizeShare", [t, share]);
      if (cut !== curCut) tx(`${label} admin fee ${eth(cut)} ETH`, "nft", "setAdminCut", [t, cut]);
    }
    if (!isInt(c.points) || c.points < 0) errors.push(`${label}: points must be a whole number ≥ 0`);
    else {
      if (pointsOnServer && pointsOnServer[t] !== undefined && pointsOnServer[t] !== c.points) {
        errors.push(`${label}: points ${c.points} differ from the website (includes/lottery_config.php leaderboard_points = ${pointsOnServer[t]}); change both together`);
      }
      if (Number(curPoints) !== c.points) {
        warnings.push(`${label}: points ${curPoints} → ${c.points}. On chain this also re-rates every earlier purchase (getNftPoints = purchases × current points); the website leaderboard does not, so the two will differ for past mints.`);
        tx(`${label} points ${c.points}`, "processor", "setPoints", [t, c.points]);
      }
    }
    const winnersDiffer = Number(curF) !== w.first || Number(curS) !== w.second || Number(curT) !== w.third;
    const capDiffers = Number(curCap) !== cap;
    if (capDiffers) warnings.push(`${label}: round size ${curCap} → ${cap}, ${when}`);
    if (winnersDiffer) warnings.push(`${label}: recipients ${curF}/${curS}/${curT} → ${w.first}/${w.second}/${w.third}, ${when}`);
    // the contract checks winners ≤ capacity on each call: grow capacity first, shrink it last
    if (cap >= Number(curCap)) {
      if (capDiffers) tx(`${label} capacity ${cap}`, "processor", "setCapacity", [t, cap]);
      if (winnersDiffer) tx(`${label} recipients ${w.first}/${w.second}/${w.third}`, "processor", "setWinnerCounts", [t, w.first, w.second, w.third]);
    } else {
      if (winnersDiffer) tx(`${label} recipients ${w.first}/${w.second}/${w.third}`, "processor", "setWinnerCounts", [t, w.first, w.second, w.third]);
      if (capDiffers) tx(`${label} capacity ${cap}`, "processor", "setCapacity", [t, cap]);
    }
    if (Number(curFp) !== s.first || Number(curSp) !== s.second || Number(curTp) !== s.third) {
      warnings.push(`${label}: split ${curFp}/${curSp}/${curTp} → ${s.first}/${s.second}/${s.third}, ${when}`);
      tx(`${label} split ${s.first}/${s.second}/${s.third}`, "processor", "setPercents", [t, s.first, s.second, s.third]);
    }

    // free seats are funded from the admin fees kept in FOSNFTV2
    if (isInt(cap) && share > 0n) {
      const fees = cut * BigInt(cap - free.length);
      const cost = share * BigInt(free.length);
      nextRoundFreeCost += cost;
      if (cost > fees) warnings.push(`${label}: each full round earns ${eth(fees)} ETH in admin fees but its ${free.length} free seats cost ${eth(cost)} ETH: the FOSNFT balance shrinks by ${eth(cost - fees)} ETH per round`);
    }
  }

  const curBoost = Number(await processor.boostCount());
  if (curBoost !== cfg.boostCount) {
    warnings.push(`boosted seats ${curBoost} → ${cfg.boostCount} (applies to the next round of each collection)`);
    tx(`boosted seats ${cfg.boostCount}`, "processor", "setBoostCount", [cfg.boostCount]);
  }
  const curFree = (await nft.getFreePositions()).map(Number);
  if (!sameList(curFree, free)) {
    warnings.push(`free seats [${curFree}] → [${free}]. This takes effect immediately, also in rounds already being sold.`);
    tx(`free seats [${free}]`, "nft", "setFreePositions", [free]);
  }

  // balance that funds free seats
  const [bal, reserved] = await Promise.all([provider.getBalance(dep.fosNft), nft.reservedForFreeTickets()]);
  const keep = reserved + nextRoundFreeCost * BigInt(FUNDED_ROUNDS);
  notes.push(`FOSNFT balance ${eth(bal)} ETH; reserved for free seats of current rounds ${eth(reserved)} ETH; ` +
    `free seats of ${FUNDED_ROUNDS} more rounds need ${eth(nextRoundFreeCost * BigInt(FUNDED_ROUNDS))} ETH → keep at least ${eth(keep)} ETH`);
  if (bal < reserved) errors.push(`FOSNFT balance ${eth(bal)} ETH is below the free-seat reserve of the current rounds (${eth(reserved)} ETH): a free seat will stall. Send ETH to ${dep.fosNft} first.`);
  else if (bal < keep) warnings.push(`FOSNFT balance ${eth(bal)} ETH covers the current rounds but not ${FUNDED_ROUNDS} more rounds of free seats (${eth(keep)} ETH): top it up before rounds stall at a free seat`);

  // ---------------------------------------------------------------- wallets
  for (const [label, key, contract, current] of [
    ["mint admin wallet", "mintAdmin", "nft", await nft.adminWallet()],
    ["referral admin wallet", "referralAdmin", "referral", await referral.adminWallet()],
  ]) {
    const want = (cfg.wallets || {})[key];
    if (!want) continue;
    if (!ethers.isAddress(want) || BigInt(want) === 0n) { errors.push(`${label}: ${want} is not a valid address`); continue; }
    if (want.toLowerCase() !== current.toLowerCase()) {
      const code = await provider.getCode(want);
      warnings.push(`${label} ${current} → ${want}${code !== "0x" ? " (this address is a contract: make sure it can receive ETH)" : ""}. From now on its money goes to the new address.`);
      tx(`${label} ${want}`, contract, "setAdminWallet", [want]);
    }
  }

  // ---------------------------------------------------------------- referral plans
  const tiers = cfg.referralTiers || {};
  const want = {};
  for (const tier of [2, 5, 10]) {
    const r = tiers[tier];
    if (!r) { errors.push(`referral plan $${tier} missing in config`); continue; }
    try { want[tier] = { price: ethers.parseEther(String(r.priceEth)), bps: r.referrerBps }; } catch (_) { errors.push(`referral $${tier}: bad priceEth ${r.priceEth}`); continue; }
    if (want[tier].price <= 0n) errors.push(`referral $${tier}: price must be > 0`);
    if (!isInt(r.referrerBps) || r.referrerBps < 0 || r.referrerBps > 10000) errors.push(`referral $${tier}: referrer share ${r.referrerBps / 100}% is outside 0–100%`);
    else if (r.referrerBps > 9000) warnings.push(`referral $${tier}: referrer share ${r.referrerBps / 100}% leaves only ${(10000 - r.referrerBps) / 100}% for the admin`);
  }
  if (want[2] && want[5] && want[10]) {
    if (!(want[2].price < want[5].price && want[5].price < want[10].price)) errors.push("referral plan prices must increase: $2 < $5 < $10 (upgrades pay the difference)");
    const cur = {};
    for (const tier of [2, 5, 10]) cur[tier] = { price: await referral.tierPrice(tier), bps: Number(await referral.tierReferrerBps(tier)) };
    const priceChange = [2, 5, 10].some((t) => cur[t].price !== want[t].price);
    if (priceChange) {
      warnings.push(`referral prices ${[2, 5, 10].map((t) => eth(cur[t].price)).join("/")} → ${[2, 5, 10].map((t) => eth(want[t].price)).join("/")} ETH, effective immediately; ` +
        `upgrade costs follow the new prices. The app's plan labels come from config, not the chain: update the website config too.`);
      tx(`referral prices ${[2, 5, 10].map((t) => eth(want[t].price)).join("/")} ETH`, "referral", "setAllTierPrices", [want[2].price, want[5].price, want[10].price]);
    }
    for (const t of [2, 5, 10]) {
      if (cur[t].bps !== want[t].bps) {
        warnings.push(`referral $${t} referrer share ${cur[t].bps / 100}% → ${want[t].bps / 100}%, effective immediately for all referrers on that plan`);
        tx(`referral $${t} share ${want[t].bps / 100}%`, "referral", "setTierReferrerBps", [t, want[t].bps]);
      }
    }
  }

  // ---------------------------------------------------------------- owner + simulation
  const owners = { processor: await processor.owner(), nft: await nft.owner(), referral: await referral.owner() };
  const contracts = { processor, nft, referral };
  for (const t of txs) {
    try {
      await contracts[t.contract][t.method].staticCall(...t.args, { from: owners[t.contract] });
      t.simulated = "ok";
    } catch (e) {
      // later transactions may depend on earlier ones in this list (e.g. capacity before recipients)
      t.simulated = "fails on current state: " + (e.shortMessage || e.reason || e.message).slice(0, 120);
    }
  }
  return { errors, warnings, txs, notes, owners };
}

function printReport({ errors, warnings, txs, notes, owners }, { file } = {}) {
  if (file) console.log(`Config: ${file}`);
  console.log(`Owners: processor ${owners.processor}, nft ${owners.nft}, referral ${owners.referral}\n`);
  console.log(txs.length ? `Transactions that would be sent (${txs.length}):` : "Nothing to change: the chain already matches the config.");
  txs.forEach((t, i) => console.log(`  ${i + 1}. ${t.label}  [${t.contract}.${t.method}]  simulation: ${t.simulated}`));
  if (notes.length) { console.log("\nNotes:"); notes.forEach((n) => console.log("  · " + n)); }
  if (warnings.length) { console.log(`\nWARNINGS (${warnings.length}) — allowed, but read them; applying needs CONFIRM=YES:`); warnings.forEach((w) => console.log("  ⚠ " + w)); }
  if (errors.length) { console.log(`\nERRORS (${errors.length}) — nothing will be sent until these are fixed:`); errors.forEach((e) => console.log("  ✖ " + e)); }
  else console.log("\nNo errors.");
}

module.exports = { checkConfig, printReport, loadConfig, loadDeploy, ABI, MAX_SAFE_CAPACITY, FUNDED_ROUNDS };

if (require.main === module) {
  (async () => {
    const { file, cfg } = loadConfig();
    const dep = loadDeploy();
    const provider = new ethers.JsonRpcProvider(process.env.RH_RPC_URL || "https://rpc.mainnet.chain.robinhood.com", 4663);
    const result = await checkConfig({ cfg, dep, provider });
    printReport(result, { file });
    process.exitCode = result.errors.length ? 1 : 0;
  })().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
