// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice A campaign contract whose reports always fail (tests that purchases still go through).
contract BrokenPrize {
    bool public active;

    function setActive(bool a) external {
        active = a;
    }

    function isActive() external view returns (bool) {
        return active;
    }

    function onPurchase(address, uint256) external pure {
        revert("broken");
    }

    function onRegister(address, address, uint256) external pure {
        revert("broken");
    }

    function onUpgrade(address, uint256, uint256) external pure {
        revert("broken");
    }
}

interface IPrizeAttack {
    function pull() external;
    function claim() external;
}

interface INftAttack {
    function buyAndMint(uint256 lotteryType, string calldata tokenURI) external payable;
}

/// @notice A winner that tries to re-enter the campaign contract when it receives a payout.
contract ReenteringWinner {
    IPrizeAttack public prize;
    uint256 public tries;

    constructor(address p) {
        prize = IPrizeAttack(p);
    }

    function buy(address nft, uint256 t) external payable {
        INftAttack(nft).buyAndMint{value: msg.value}(t, "ipfs://r");
    }

    function claimNow() external {
        prize.claim();
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }

    receive() external payable {
        tries++;
        if (tries < 3) {
            prize.pull();
            prize.claim();
        }
    }
}
