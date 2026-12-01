/**
 * Verify the deployed contracts on Sourcify (API v2). Blockscout shows Sourcify-verified sources.
 *   npx hardhat compile && node scripts/verify-sourcify.js [prize|processor|fosNft|referral|verify]
 * Reads the addresses from deployments/robinhood.json (DEPLOYMENT=<file> to use another one).
 */
const fs = require("fs");
const path = require("path");
const dep = require(process.env.DEPLOYMENT ? path.resolve(process.env.DEPLOYMENT) : path.join(__dirname, "..", "deployments", "robinhood.json"));

// deployments/robinhood.json = the live v3 deployment; deployments/robinhood-v2.json = the earlier v2 one
const CONTRACTS = dep.version === "v3" ? [
  ["prize", "contracts/v3/FOSPrize.sol:FOSPrize"],
  ["processor", "contracts/v3/ProcessorV3.sol:ProcessorV3"],
  ["fosNft", "contracts/v3/FOSNFTV3.sol:FOSNFTV3"],
  ["referral", "contracts/v3/ReferralV3.sol:ReferralV3"],
  ["verify", "contracts/VerifyRegistry.sol:VerifyRegistry"],
] : [
  ["processor", "contracts/v2/ProcessorV2.sol:ProcessorV2"],
  ["fosNft", "contracts/v2/FOSNFTV2.sol:FOSNFTV2"],
  ["referral", "contracts/ReferralV2.sol:ReferralV2"],
  ["verify", "contracts/VerifyRegistry.sol:VerifyRegistry"],
];

function buildInfoFor(fqn) {
  const [file, name] = fqn.split(":");
  const dir = path.join(__dirname, "..", "artifacts", "build-info");
  for (const f of fs.readdirSync(dir)) {
    const bi = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
    if (bi.output?.contracts?.[file]?.[name]) return bi;
  }
  throw new Error("build-info not found for " + fqn);
}

async function main() {
  for (const [key, fqn] of CONTRACTS) {
    const address = dep[key];
    if (!address || (process.argv[2] && process.argv[2] !== key)) continue;
    const bi = buildInfoFor(fqn);
    const creationTx = (dep.transactions.find((t) => t.address && t.address.toLowerCase() === address.toLowerCase()) || {}).hash;
    const res = await fetch(`${API}/v2/verify/4663/${address}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": UA },
      body: JSON.stringify({
        stdJsonInput: bi.input,
        compilerVersion: bi.solcLongVersion,
        contractIdentifier: fqn,
        ...(creationTx ? { creationTransactionHash: creationTx } : {}),
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      console.log(`${key}: HTTP ${res.status} ${body.customCode || ""} ${body.message || JSON.stringify(body).slice(0, 200)}`);
      continue;
    }
    // poll the verification job
    let job = body;
    for (let i = 0; i < 30 && !job.isJobCompleted; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      job = await (await fetch(`${API}/v2/verify/${body.verificationId}`, { headers: { "User-Agent": UA } })).json();
    }
    const match = job.contract?.match || job.contract?.runtimeMatch;
    console.log(`${key} ${address}: ${job.isJobCompleted ? (job.error ? "ERROR " + (job.error.message || job.error.customCode) : "verified (" + match + ")") : "still running"}`);
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
