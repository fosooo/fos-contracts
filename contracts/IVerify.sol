// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice رابط mint برای اتصال FOSNFT و Referral به Verify
interface IVerify {
    function ORIGIN_LOTTERY() external view returns (uint8);
    function ORIGIN_REFERRAL() external view returns (uint8);

    function mintFromContract(
        address to,
        uint8 originTypeId,
        uint256 originId,
        string calldata uri
    ) external returns (uint256 tokenId);

    /// @notice Record an authenticity certificate for the caller's own token (no token is minted).
    function certifyFromContract(uint8 originTypeId, uint256 tokenId, address holder) external;
}
