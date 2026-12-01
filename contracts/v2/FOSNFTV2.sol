// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "../IVerify.sol";

interface IProcessorV2 {
    function submitTicket(address user, string calldata tokenURI, uint256 lotteryType, bool confirmed) external payable;
    function getNextPosition(uint256 lotteryType) external view returns (uint256);
    function getCurrentPrizeShare(uint256 lotteryType) external view returns (uint256);
    function finalizeDraw(uint256 t, uint256 r, uint256[2] calldata signature) external;
}

/**
 * @title FOSNFTV2 — Fos Digital Collectible
 * @notice Same minting flow as FOSNFT. Initial prices/free positions come from the deploy config.
 *         `buyAndMintAndFinalize` also submits a pending drand beacon in the same transaction, so a
 *         normal mint keeps draws moving even if no keeper is running (failure never blocks the mint).
 */
contract FOSNFTV2 is ERC721URIStorage, Ownable, ReentrancyGuard {
    uint256 public nextTokenId;

    mapping(uint256 => uint256) public adminCut;
    uint256[] public lotteryTypes;

    uint256[] public freePositions;
    mapping(uint256 => bool) public isFreePosition;

    address public adminWallet;
    IProcessorV2 public lotteryContract;
    IVerify public verifyContract;

    event FreeTicketMinted(address indexed user, uint256 lotteryType, uint256 position, uint256 fundedPrizeAmount);
    event AuthenticityCertified(address indexed user, uint256 indexed fosTokenId);
    event FinalizeAttempt(uint256 indexed lotteryType, uint256 indexed roundId, bool success);

    constructor(
        address owner_,
        address adminWallet_,
        uint256[] memory types_,
        uint256[] memory adminCuts_,
        uint256[] memory freePositions_
    ) ERC721("FOS NFT", "FOS") Ownable(owner_) {
        require(types_.length == adminCuts_.length, "types/cuts length");
        require(adminWallet_ != address(0), "admin wallet");
        adminWallet = adminWallet_;
        lotteryTypes = types_;
        for (uint256 i = 0; i < types_.length; i++) {
            adminCut[types_[i]] = adminCuts_[i];
        }
        _setFreePositions_(freePositions_);
    }

    // ---------------------------------------------------------------- owner config

    function setLotteryContract(address a) external onlyOwner {
        require(address(lotteryContract) == address(0), "already set");
        lotteryContract = IProcessorV2(a);
    }

    function setVerifyContract(address v) external onlyOwner {
        verifyContract = IVerify(v);
    }

    function setAdminCut(uint256 lotteryType, uint256 newCutWei) external onlyOwner {
        adminCut[lotteryType] = newCutWei;
    }

    function setAdminWallet(address newWallet) external onlyOwner {
        require(newWallet != address(0), "admin wallet");
        adminWallet = newWallet;
    }

    function setLotteryTypes(uint256[] calldata types) external onlyOwner {
        lotteryTypes = types;
    }

    function setFreePositions(uint256[] calldata positions) external onlyOwner {
        _setFreePositions_(positions);
    }

    function _setFreePositions_(uint256[] memory positions) private {
        for (uint256 i = 0; i < freePositions.length; i++) {
            isFreePosition[freePositions[i]] = false;
        }
        delete freePositions;
        for (uint256 i = 0; i < positions.length; i++) {
            if (!isFreePosition[positions[i]]) {
                isFreePosition[positions[i]] = true;
                freePositions.push(positions[i]);
            }
        }
    }

    // ---------------------------------------------------------------- views

    function getPrice(uint256 lotteryType) public view returns (uint256) {
        return lotteryContract.getCurrentPrizeShare(lotteryType) + adminCut[lotteryType];
    }

    function getFreePositions() external view returns (uint256[] memory) {
        return freePositions;
    }

    function getLotteryTypes() external view returns (uint256[] memory) {
        return lotteryTypes;
    }

    // ---------------------------------------------------------------- mint

    function buyAndMint(uint256 lotteryType, string memory tokenURI) external payable nonReentrant {
        _buyAndMint(lotteryType, tokenURI);
    }

    /// @notice Mint, and first try to finalize a pending draw with its public drand beacon.
    function buyAndMintAndFinalize(
        uint256 lotteryType,
        string memory tokenURI,
        uint256 finalizeType,
        uint256 finalizeRound,
        uint256[2] calldata signature
    ) external payable nonReentrant {
        bool ok;
        try lotteryContract.finalizeDraw(finalizeType, finalizeRound, signature) {
            ok = true;
        } catch {
            ok = false; // already finalized by someone else, or beacon not valid: mint anyway
        }
        emit FinalizeAttempt(finalizeType, finalizeRound, ok);
        _buyAndMint(lotteryType, tokenURI);
    }

    function _buyAndMint(uint256 lotteryType, string memory tokenURI) internal {
        uint256 prizePortion = lotteryContract.getCurrentPrizeShare(lotteryType);
        require(prizePortion > 0, "Invalid lottery type");

        uint256 cut = adminCut[lotteryType];
        uint256 price = prizePortion + cut;
        uint256 position = lotteryContract.getNextPosition(lotteryType);

        bool free = isFreePosition[position];
        if (free) {
            require(msg.value == 0, "Free ticket: send no ETH");
            require(address(this).balance >= prizePortion, "Insufficient admin funds for free ticket");
        } else {
            require(msg.value == price, "Incorrect ETH amount");
        }

        uint256 tokenId = nextTokenId;
        nextTokenId++;

        _safeMint(msg.sender, tokenId);
        _setTokenURI(tokenId, tokenURI);

        lotteryContract.submitTicket{value: prizePortion}(msg.sender, tokenURI, lotteryType, true);

        // Authenticity is recorded in Verify for this token; no second NFT is minted.
        if (address(verifyContract) != address(0)) {
            verifyContract.certifyFromContract(verifyContract.ORIGIN_LOTTERY(), tokenId, msg.sender);
            emit AuthenticityCertified(msg.sender, tokenId);
        }

        if (free) {
            emit FreeTicketMinted(msg.sender, lotteryType, position, prizePortion);
        }
    }

    // ---------------------------------------------------------------- funds

    /// @notice Prize shares still needed for the free positions not yet minted in the current rounds.
    function reservedForFreeTickets() public view returns (uint256 total) {
        for (uint256 i = 0; i < lotteryTypes.length; i++) {
            uint256 t = lotteryTypes[i];
            uint256 share = lotteryContract.getCurrentPrizeShare(t);
            if (share == 0) continue;
            uint256 minted = lotteryContract.getNextPosition(t) - 1;
            for (uint256 j = 0; j < freePositions.length; j++) {
                if (freePositions[j] > minted) total += share;
            }
        }
    }

    function withdrawableAmount() public view returns (uint256) {
        uint256 bal = address(this).balance;
        uint256 reserve = reservedForFreeTickets();
        return bal > reserve ? bal - reserve : 0;
    }

    /// @notice Admin fees only; the free-position reserve always stays.
    function withdraw(uint256 amount) external onlyOwner {
        uint256 bal = address(this).balance;
        require(amount <= bal, "amount too high");
        require(bal - amount >= reservedForFreeTickets(), "keep free-ticket reserve");
        (bool ok, ) = payable(adminWallet).call{value: amount}("");
        require(ok, "transfer failed");
    }

    receive() external payable {}
}
