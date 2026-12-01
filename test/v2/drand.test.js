const { expect } = require("chai");
const { ethers } = require("hardhat");

// drand evmnet (https://api.drand.sh/v2/beacons/evmnet/info)
const PK_HEX = "07e1d1d335df83fa98462005690372c643340060d205306a9aa8106b6bd0b3820557ec32c2ad488e4d4f6008f89a346f18492092ccc0d594610de2732c8b808f0095685ae3a85ba243747b1b2f426049010f6b73a0cf1d389351d5aaaa1047f6297d3a4f9749b33eb2d904c9d9ebf17224150ddd7abd7567a9bec6c74480ee0b";
const BEACONS = [
  { round: 1000, sig: "06fd5996329504d3a56b482d9222bf7205857d0a9559ddd216ca31a286f6a8cc0a120f021aac2f13553fb164f62bc3a5ca32c76dea88a777b39bcf3cac5fdbd6" },
  { round: 21597058, sig: "102f718fd69aeff965b57aed23e753e2deea2ed5d3e07e0997ffcbe0a6e3e84811139bceac7659584b3fe7dea2829d0cd49042ce02dbcd7e85c6624f143cee36" },
];
const words = (hex) => hex.match(/.{64}/g).map((w) => BigInt("0x" + w));

describe("DrandBN254 (evmnet)", function () {
  let h;
  const pk = words(PK_HEX);
  before(async () => {
    h = await (await ethers.getContractFactory("DrandHarness")).deploy();
  });

  it("accepts real drand evmnet signatures", async () => {
    for (const b of BEACONS) {
      expect(await h.verify(pk, words(b.sig), b.round), `round ${b.round}`).to.equal(true);
    }
  });

  it("rejects a signature for the wrong round", async () => {
    expect(await h.verify(pk, words(BEACONS[0].sig), BEACONS[0].round + 1)).to.equal(false);
  });

  it("rejects a tampered signature", async () => {
    const s = words(BEACONS[1].sig);
    s[0] = s[0] ^ 1n;
    expect(await h.verify(pk, s, BEACONS[1].round)).to.equal(false);
  });

  it("rejects a different public key", async () => {
    const otherPk = [pk[1], pk[0], pk[3], pk[2]];
    expect(await h.verify(otherPk, words(BEACONS[1].sig), BEACONS[1].round)).to.equal(false);
  });

  it("reports gas", async () => {
    const gas = await h.verifyGas.estimateGas(pk, words(BEACONS[1].sig), BEACONS[1].round);
    console.log("      verify gas:", gas.toString());
  });
});
