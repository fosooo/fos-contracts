// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "../DrandBN254.sol";

/// Test-only wrapper around DrandBN254.
contract DrandHarness {
    function verify(uint256[4] calldata pk, uint256[2] calldata sig, uint64 round) external view returns (bool) {
        return DrandBN254.verify(pk, sig, round);
    }

    function verifyMessage(uint256[4] calldata pk, uint256[2] calldata sig, bytes calldata message) external view returns (bool) {
        return DrandBN254.verifyMessage(pk, sig, message);
    }

    function verifyGas(uint256[4] calldata pk, uint256[2] calldata sig, uint64 round) external returns (bool ok) {
        ok = DrandBN254.verify(pk, sig, round);
    }
}
