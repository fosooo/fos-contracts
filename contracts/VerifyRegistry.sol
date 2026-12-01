// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/access/Ownable.sol";

/**
 * @title VerifyRegistry
 * @notice On-chain authenticity certificates for FOS collectibles. Nothing is minted: the holder
 *         keeps exactly one NFT (the original) and anyone can check its certificate here.
 *
 * Drop-in for the deployed FOSNFTV2 and Referral contracts: they call
 * `mintFromContract(to, originType, originId, uri)` through `setVerifyContract`, so pointing them
 * at this registry stops the second (FOSV) NFT without redeploying them.
 *
 * Certificate key: (calling contract, originId). For FOSNFTV2 originId is the minted tokenId;
 * Referral passes 0, so the key becomes uint256(uint160(user)).
 */
contract VerifyRegistry is Ownable {
    uint8 public constant ORIGIN_FREE_MINT = 1;
    uint8 public constant ORIGIN_LOTTERY = 2;
    uint8 public constant ORIGIN_STORY = 3;
    uint8 public constant ORIGIN_ADMIN = 4;
    uint8 public constant ORIGIN_REFERRAL = 5;

    struct Certificate {
        bool exists;
        bool active;
        uint8 originType;
        address holder;      // holder at issue time
        uint64 issuedAt;
    }

    mapping(address => bool) public approvedMinters;
    /// nftContract (the approved contract that issued it) => key => certificate
    mapping(address => mapping(uint256 => Certificate)) private _certificates;
    uint256 public totalCertificates;

    event ApprovedMinterSet(address indexed minter, bool allowed);
    event CertificateIssued(
        address indexed nftContract,
        uint256 indexed tokenId,
        uint8 indexed originType,
        address holder
    );
    event CertificateRevoked(address indexed nftContract, uint256 indexed tokenId, uint256 reasonCode);

    constructor(address initialOwner) Ownable(initialOwner) {}

    function setApprovedMinter(address minter, bool allowed) external onlyOwner {
        require(minter != address(0), "zero minter");
        approvedMinters[minter] = allowed;
        emit ApprovedMinterSet(minter, allowed);
    }

    // ----- Called by the FOS contracts (same signature as the old Verify NFT) -----

    /// @notice Records a certificate instead of minting. Never reverts for an approved caller, so a
    ///         mint or referral registration can't fail because of the registry. Returns the key.
    function mintFromContract(address to, uint8 originTypeId, uint256 originId, string calldata)
        external
        returns (uint256)
    {
        require(approvedMinters[msg.sender], "minter not approved");
        uint256 key = originId != 0 ? originId : uint256(uint160(to));
        _issue(msg.sender, key, originTypeId, to);
        return key;
    }

    /// @notice Same as above with the newer name.
    function certifyFromContract(uint8 originTypeId, uint256 tokenId, address holder) external {
        require(approvedMinters[msg.sender], "minter not approved");
        _issue(msg.sender, tokenId, originTypeId, holder);
    }

    // ----- Owner -----

    /// @notice Record certificates for tokens minted before this registry existed.
    function certifyBatch(
        address nftContract,
        uint8 originTypeId,
        uint256[] calldata tokenIds,
        address[] calldata holders
    ) external onlyOwner {
        require(nftContract != address(0), "zero contract");
        require(tokenIds.length == holders.length, "length mismatch");
        for (uint256 i = 0; i < tokenIds.length; i++) {
            _issue(nftContract, tokenIds[i], originTypeId, holders[i]);
        }
    }

    function revokeCertificate(address nftContract, uint256 tokenId, uint256 reasonCode) external onlyOwner {
        Certificate storage c = _certificates[nftContract][tokenId];
        require(c.exists, "no certificate");
        require(c.active, "already revoked");
        c.active = false;
        emit CertificateRevoked(nftContract, tokenId, reasonCode);
    }

    // ----- Views -----

    /// @notice True if `tokenId` of `nftContract` is an official FOS collectible (certified, not revoked).
    function isCertified(address nftContract, uint256 tokenId) external view returns (bool) {
        Certificate storage c = _certificates[nftContract][tokenId];
        return c.exists && c.active;
    }

    function getCertificate(address nftContract, uint256 tokenId)
        external
        view
        returns (bool exists, bool active, uint8 originType, address holder, uint256 issuedAt)
    {
        Certificate storage c = _certificates[nftContract][tokenId];
        return (c.exists, c.active, c.originType, c.holder, c.issuedAt);
    }

    // ----- Internal -----

    /// First certificate wins; a repeat (e.g. a second registration) is a no-op, never a revert.
    function _issue(address nftContract, uint256 key, uint8 originTypeId, address holder) internal {
        Certificate storage c = _certificates[nftContract][key];
        if (c.exists) return;
        _certificates[nftContract][key] = Certificate({
            exists: true,
            active: true,
            originType: originTypeId,
            holder: holder,
            issuedAt: uint64(block.timestamp)
        });
        totalCertificates++;
        emit CertificateIssued(nftContract, key, originTypeId, holder);
    }
}
