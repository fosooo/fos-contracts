// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title DrandBN254
 * @notice Verifies drand "evmnet" beacons (scheme bls-bn254-unchained-on-g1) on-chain.
 *
 *  - Signature: G1 point (64 bytes). Group public key: G2 point (128 bytes), fixed by the caller.
 *  - Message for round R: keccak256(uint64 R big-endian), hashed to G1 with RFC 9380
 *    hash_to_curve (expand_message_xmd with keccak256, Shallue–van de Woestijne map, Z = 1).
 *  - Check: e(sig, -G2) * e(H(m), pk) == 1 using the EIP-197 pairing precompile.
 *  - randomness = keccak256(signature), exactly as drand defines it.
 *
 * Uses only the standard precompiles 0x05 (modexp), 0x06 (ecAdd) and 0x08 (ecPairing).
 */
library DrandBN254 {
    uint256 internal constant P = 21888242871839275222246405745257275088696311157297823662689037894645226208583;

    // DST used by drand evmnet
    bytes internal constant DST = "BLS_SIG_BN254G1_XMD:KECCAK-256_SVDW_RO_NUL_";

    // G2 generator (EIP-197 encoding: x_im, x_re, y_im, y_re)
    uint256 internal constant G2_X_IM = 11559732032986387107991004021392285783925812861821192530917403151452391805634;
    uint256 internal constant G2_X_RE = 10857046999023057135944570762232829481370756359578518086990519993285655852781;
    uint256 internal constant G2_Y_IM = 4082367875863433681332203403145435568316851327593401208105741076214120093531;
    uint256 internal constant G2_Y_RE = 8495653923123431417604973247489272438418190587263600148770280649306958101930;

    /// @notice True if `sig` is the valid drand signature for `round` under group key `pk`.
    function verify(uint256[4] memory pk, uint256[2] memory sig, uint64 round) internal view returns (bool) {
        return verifyMessage(pk, sig, abi.encodePacked(keccak256(abi.encodePacked(round))));
    }

    /// @notice BLS verification of `sig` over an arbitrary message (hash-to-curve applied here).
    function verifyMessage(uint256[4] memory pk, uint256[2] memory sig, bytes memory message) internal view returns (bool) {
        if (sig[0] >= P || sig[1] >= P) return false;
        if (!_isOnCurveG1(sig[0], sig[1])) return false;
        uint256[2] memory h = hashToPoint(message);

        uint256[12] memory input = [
            sig[0], sig[1], G2_X_IM, G2_X_RE, P - G2_Y_IM, P - G2_Y_RE,   // e(sig, -G2)
            h[0], h[1], pk[0], pk[1], pk[2], pk[3]                       // e(H(m), pk)
        ];
        uint256[1] memory out;
        bool ok;
        assembly {
            ok := staticcall(gas(), 0x08, input, 384, out, 32)
        }
        return ok && out[0] == 1;
    }

    /// @notice randomness for a beacon, as defined by drand: keccak256 over the 64-byte signature.
    function randomness(uint256[2] memory sig) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(sig[0], sig[1]));
    }

    // ---------------------------------------------------------------- hash to curve (RFC 9380)

    function hashToPoint(bytes memory message) internal view returns (uint256[2] memory) {
        uint256[2] memory u = _hashToField(message);
        uint256[2] memory q0 = _mapToPointSvdw(u[0]);
        uint256[2] memory q1 = _mapToPointSvdw(u[1]);
        return _ecAdd(q0, q1);
    }

    function _hashToField(bytes memory message) private pure returns (uint256[2] memory u) {
        bytes memory uniform = _expandMsgXmd(message, 96);
        uint256 hi;
        uint256 lo;
        for (uint256 i = 0; i < 2; i++) {
            // 48-byte big-endian chunk: (hi: 16 bytes) * 2^256 + (lo: 32 bytes), reduced mod P
            assembly {
                let ptr := add(add(uniform, 32), mul(i, 48))
                hi := shr(128, mload(ptr))
                lo := mload(add(ptr, 16))
            }
            u[i] = addmod(mulmod(hi, _TWO_256_MOD_P, P), lo % P, P);
        }
    }

    // 2^256 mod P
    uint256 private constant _TWO_256_MOD_P = 6350874878119819312338956282401532409788428879151445726012394534686998597021;

    function _expandMsgXmd(bytes memory message, uint16 lenInBytes) private pure returns (bytes memory out) {
        // keccak256: b_in_bytes = 32, r_in_bytes (block size) = 136
        uint256 ell = (uint256(lenInBytes) + 31) / 32;
        require(ell <= 255, "xmd: len");
        bytes memory dstPrime = abi.encodePacked(DST, uint8(DST.length));
        bytes memory zPad = new bytes(136);
        bytes32 b0 = keccak256(abi.encodePacked(zPad, message, lenInBytes, uint8(0), dstPrime));
        bytes32 bi = keccak256(abi.encodePacked(b0, uint8(1), dstPrime));
        out = new bytes(lenInBytes);
        uint256 written;
        for (uint256 i = 1; i <= ell; i++) {
            if (i > 1) {
                bi = keccak256(abi.encodePacked(b0 ^ bi, uint8(i), dstPrime));
            }
            for (uint256 j = 0; j < 32 && written < lenInBytes; j++) {
                out[written++] = bi[j];
            }
        }
    }

    /// Shallue–van de Woestijne map for y^2 = x^3 + 3 with Z = 1 (RFC 9380 section 6.6.1).
    function _mapToPointSvdw(uint256 u) private view returns (uint256[2] memory) {
        // constants for Z = 1, A = 0, B = 3
        uint256 c1 = 4;                                                                 // g(Z)
        uint256 c2 = 10944121435919637611123202872628637544348155578648911831344518947322613104291; // -Z/2
        uint256 c3 = 8815841940592487685674414971303048083897117035520822607866;                   // sqrt(-g(Z)*(3Z^2+4A)), sgn0 = 0
        uint256 c4 = 7296080957279758407415468581752425029565437052432607887563012631548408736189;  // -4g(Z)/(3Z^2+4A)

        uint256 tv1 = mulmod(mulmod(u, u, P), c1, P);
        uint256 tv2 = addmod(1, tv1, P);
        tv1 = addmod(1, P - tv1, P);
        uint256 tv3 = _inv0(mulmod(tv1, tv2, P));
        uint256 tv4 = mulmod(mulmod(u, tv1, P), mulmod(tv3, c3, P), P);
        uint256 x1 = addmod(c2, P - tv4, P);
        uint256 gx1 = addmod(mulmod(mulmod(x1, x1, P), x1, P), 3, P);
        uint256 x2 = addmod(c2, tv4, P);
        uint256 gx2 = addmod(mulmod(mulmod(x2, x2, P), x2, P), 3, P);
        uint256 x3 = mulmod(mulmod(tv2, tv2, P), tv3, P);
        x3 = mulmod(mulmod(x3, x3, P), c4, P);
        x3 = addmod(x3, 1, P);                                                           // + Z

        uint256 x;
        uint256 gx;
        if (_isSquare(gx1)) {
            x = x1;
            gx = gx1;
        } else if (_isSquare(gx2)) {
            x = x2;
            gx = gx2;
        } else {
            x = x3;
            gx = addmod(mulmod(mulmod(x3, x3, P), x3, P), 3, P);
        }
        uint256 y = _sqrt(gx);
        if ((u & 1) != (y & 1)) {
            y = P - y;
        }
        return [x, y];
    }

    // ---------------------------------------------------------------- field / curve helpers

    function _isOnCurveG1(uint256 x, uint256 y) private pure returns (bool) {
        return mulmod(y, y, P) == addmod(mulmod(mulmod(x, x, P), x, P), 3, P);
    }

    function _ecAdd(uint256[2] memory a, uint256[2] memory b) private view returns (uint256[2] memory r) {
        uint256[4] memory input = [a[0], a[1], b[0], b[1]];
        bool ok;
        assembly {
            ok := staticcall(gas(), 0x06, input, 128, r, 64)
        }
        require(ok, "ecAdd failed");
    }

    function _modexp(uint256 base, uint256 e) private view returns (uint256 r) {
        bool ok;
        assembly {
            let m := mload(0x40)
            mstore(m, 32)
            mstore(add(m, 32), 32)
            mstore(add(m, 64), 32)
            mstore(add(m, 96), base)
            mstore(add(m, 128), e)
            mstore(add(m, 160), P)
            ok := staticcall(gas(), 0x05, m, 192, m, 32)
            r := mload(m)
        }
        require(ok, "modexp failed");
    }

    function _inv0(uint256 a) private view returns (uint256) {
        return a == 0 ? 0 : _modexp(a, P - 2);
    }

    function _isSquare(uint256 a) private view returns (bool) {
        return a == 0 || _modexp(a, (P - 1) / 2) == 1;
    }

    function _sqrt(uint256 a) private view returns (uint256) {
        // P % 4 == 3
        return _modexp(a, (P + 1) / 4);
    }
}
