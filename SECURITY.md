# Security

## Reporting a vulnerability

Please report vulnerabilities privately through the bug bounty form at
**https://fos.ooo/#bug-bounty** (include the contract, steps to reproduce and impact).
Do not open a public issue for a vulnerability, do not exploit it on mainnet, and do not move
funds or access other users' data.

Severity and any reward are assessed under the published bug bounty policy on fos.ooo.

## Scope

The contracts in `contracts/` as deployed on Robinhood Chain (addresses in `README.md`):
`FOSPrize`, `ProcessorV3`, `FOSNFTV3`, `ReferralV3`, `PriceGuard`, `DrandBN254`, `VerifyRegistry` (live), and the earlier `ProcessorV2`, `FOSNFTV2`, `ReferralV2`.
Test mocks under `contracts/mocks`, `contracts/v2/mocks` and `contracts/v3/test` are not deployed.

## Verification

Every deployed contract is verified on Sourcify with an exact match, and compiling this
repository reproduces the deployed bytecode (same metadata hash).
