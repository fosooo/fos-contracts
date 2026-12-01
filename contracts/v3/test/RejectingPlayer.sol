// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IRefPlay {
    function register(address referrer, uint256 tier) external payable;
}

interface INftPlay {
    function buyAndMint(uint256 lotteryType, string calldata tokenURI) external payable;
}

interface IPrizeClaim {
    function claim() external;
}

/// @notice Test player that refuses plain ETH transfers (so prize payouts to it fail) until `accept`
///         is switched on; then it can claim its undelivered payouts.
contract RejectingPlayer {
    address public immutable owner;
    bool public accept;

    constructor() {
        owner = msg.sender;
    }

    modifier onlyOwner() {
        require(msg.sender == owner, "owner");
        _;
    }

    function setAccept(bool a) external onlyOwner {
        accept = a;
    }

    function register(address referral, address referrer, uint256 tier) external payable onlyOwner {
        IRefPlay(referral).register{value: msg.value}(referrer, tier);
    }

    function buy(address nft, uint256 lotteryType, string calldata uri) external payable onlyOwner {
        INftPlay(nft).buyAndMint{value: msg.value}(lotteryType, uri);
    }

    function claimPrize(address prize) external onlyOwner {
        IPrizeClaim(prize).claim();
    }

    function withdraw() external onlyOwner {
        (bool ok, ) = payable(owner).call{value: address(this).balance}("");
        require(ok, "withdraw");
    }

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return this.onERC721Received.selector;
    }

    receive() external payable {
        require(accept, "no plain ETH");
    }
}
