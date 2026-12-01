// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice What the lottery (FOSNFTV3, ProcessorV3) and ReferralV3 know about the campaign contract.
interface IFOSPrize {
    function isActive() external view returns (bool);
    function onPurchase(address buyer, uint256 lotteryType) external;
    function onRegister(address user, address referrer, uint256 tier) external;
    function onUpgrade(address user, uint256 oldTier, uint256 newTier) external;
}

/// @notice A campaign money source: keeps the campaign share apart until FOSPrize pulls it.
interface IPrizeSource {
    function adminWallet() external view returns (address);
    function prizeOwed() external view returns (uint256);
    function releasePrize() external returns (uint256);
}
