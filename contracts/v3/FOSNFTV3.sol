// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/token/ERC721/extensions/ERC721URIStorage.sol";
import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "../IVerify.sol";
import "./IFOSPrize.sol";
import "./PriceGuard.sol";

interface IProcessorV3 {
    function submitTicket(address user, string calldata tokenURI, uint256 lotteryType, bool confirmed) external payable;
    function getNextPosition(uint256 lotteryType) external view returns (uint256);
    function getCurrentPrizeShare(uint256 lotteryType) external view returns (uint256);
    function finalizeDraw(uint256 t, uint256 r, uint256[2] calldata signature) external;
}

/**
 * @title FOSNFTV3 — Fos Digital Collectible (FOSNFTV2 + the growth campaign)
 * @notice Same minting flow as FOSNFTV2. Changes:
 *          - Every mint (paid or free) is reported to the campaign contract (FOSPrize, fixed at
 *            deployment). A failure there never blocks a mint, and a caller cannot make it fail by
 *            sending too little gas (the mint reverts instead).
 *          - While the campaign runs, the admin fee of a paid mint is kept for the campaign
 *            (`prizeOwed`, only FOSPrize can take it), and a free seat is paid from that money first.
 *          - Admin fees move only within PriceGuard limits and may be set by a pricer wallet.
 *          - Free positions, collections and the admin wallet are locked while the campaign runs.
 *          - The Verify certificate can no longer block a mint; token URIs are at most 256 bytes.
 *          - Ownership moves in two steps.
 */
contract FOSNFTV3 is ERC721URIStorage, Ownable2Step, ReentrancyGuard, PriceGuard {
    uint256 public constant HOOK_GAS = 250000;
    uint256 public constant MAX_URI_BYTES = 256;

    uint256 public nextTokenId;

    mapping(uint256 => uint256) public adminCut;
    uint256[] public lotteryTypes;

    uint256[] public freePositions;
    mapping(uint256 => bool) public isFreePosition;

    address public adminWallet;
    address public pricer;
    IProcessorV3 public lotteryContract;
    IVerify public verifyContract;

    /// @notice Campaign money kept here until FOSPrize pulls it; never part of the admin withdrawal.
    uint256 public prizeOwed;

    event FreeTicketMinted(address indexed user, uint256 lotteryType, uint256 position, uint256 fundedPrizeAmount);
    event AuthenticityCertified(address indexed user, uint256 indexed fosTokenId);
    event FinalizeAttempt(uint256 indexed lotteryType, uint256 indexed roundId, bool success);
    event PrizeAccrued(address indexed buyer, uint256 lotteryType, uint256 amount);
    event FreeSeatFromPrize(uint256 lotteryType, uint256 fromPrize, uint256 fromAdmin);
    event PrizeReleased(uint256 amount);
    event PrizeHookFailed(address indexed buyer, uint256 lotteryType);
    event PricerSet(address pricer);
    event AdminWalletUpdated(address newWallet);

    struct CutConfig {
        uint256 lotteryType;
        uint256 cut;
        uint256 floor;
        uint256 ceiling;
    }

    modifier onlyPricer() {
        require(msg.sender == owner() || msg.sender == pricer, "not pricer");
        _;
    }

    modifier notDuringCampaign() {
        require(!prize.isActive(), "locked during campaign");
        _;
    }

    constructor(
        address owner_,
        address adminWallet_,
        CutConfig[] memory cuts,
        uint256[] memory freePositions_,
        address prize_,
        GuardRules memory rules
    ) ERC721("FOS NFT", "FOS") Ownable(owner_) PriceGuard(prize_, rules) {
        require(adminWallet_ != address(0), "admin wallet");
        adminWallet = adminWallet_;
        for (uint256 i = 0; i < cuts.length; i++) {
            lotteryTypes.push(cuts[i].lotteryType);
            adminCut[cuts[i].lotteryType] = cuts[i].cut;
            _initGuard(_key("cut", cuts[i].lotteryType), cuts[i].cut, cuts[i].floor, cuts[i].ceiling);
        }
        _setFreePositions_(freePositions_);
    }

    // ---------------------------------------------------------------- owner config

    function setLotteryContract(address a) external onlyOwner {
        require(address(lotteryContract) == address(0), "already set");
        lotteryContract = IProcessorV3(a);
    }

    function setVerifyContract(address v) external onlyOwner {
        verifyContract = IVerify(v);
    }

    function setPricer(address p) external onlyOwner {
        pricer = p;
        emit PricerSet(p);
    }

    function setAdminCut(uint256 lotteryType, uint256 newCutWei) external onlyPricer {
        _checkPrice(_key("cut", lotteryType), adminCut[lotteryType], newCutWei);
        adminCut[lotteryType] = newCutWei;
    }

    /// @dev Locked during the campaign: the admin wallet gets no campaign points.
    function setAdminWallet(address newWallet) external onlyOwner notDuringCampaign {
        require(newWallet != address(0), "admin wallet");
        adminWallet = newWallet;
        emit AdminWalletUpdated(newWallet);
    }

    function setLotteryTypes(uint256[] calldata types) external onlyOwner notDuringCampaign {
        for (uint256 i = 0; i < types.length; i++) {
            require(guards[_key("cut", types[i])].exists, "unknown type");
        }
        lotteryTypes = types;
    }

    function setFreePositions(uint256[] calldata positions) external onlyOwner notDuringCampaign {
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
        require(bytes(tokenURI).length <= MAX_URI_BYTES, "token URI too long");
        uint256 prizePortion = lotteryContract.getCurrentPrizeShare(lotteryType);
        require(prizePortion > 0, "Invalid lottery type");

        uint256 cut = adminCut[lotteryType];
        uint256 price = prizePortion + cut;
        uint256 position = lotteryContract.getNextPosition(lotteryType);
        bool campaign = prize.isActive();

        bool free = isFreePosition[position];
        if (free) {
            require(msg.value == 0, "Free ticket: send no ETH");
            // campaign money pays the free seat first; the rest comes from the admin fees
            uint256 fromPrize = campaign ? (prizeOwed < prizePortion ? prizeOwed : prizePortion) : 0;
            uint256 fromAdmin = prizePortion - fromPrize;
            require(address(this).balance - prizeOwed >= fromAdmin, "Insufficient admin funds for free ticket");
            if (campaign) {
                prizeOwed -= fromPrize;
                emit FreeSeatFromPrize(lotteryType, fromPrize, fromAdmin);
            }
        } else {
            require(msg.value == price, "Incorrect ETH amount");
            if (campaign && cut > 0) {
                prizeOwed += cut;
                emit PrizeAccrued(msg.sender, lotteryType, cut);
            }
        }

        uint256 tokenId = nextTokenId;
        nextTokenId++;

        _safeMint(msg.sender, tokenId);
        _setTokenURI(tokenId, tokenURI);

        lotteryContract.submitTicket{value: prizePortion}(msg.sender, tokenURI, lotteryType, true);

        // Authenticity is recorded in Verify for this token; no second NFT is minted.
        if (address(verifyContract) != address(0)) {
            try verifyContract.certifyFromContract(2, tokenId, msg.sender) {
                emit AuthenticityCertified(msg.sender, tokenId);
            } catch {}
        }

        if (free) {
            emit FreeTicketMinted(msg.sender, lotteryType, position, prizePortion);
        }

        // Campaign points. Enough gas must be left so the report cannot be made to fail on purpose.
        require(gasleft() > (HOOK_GAS * 64) / 63 + 10000, "not enough gas");
        try prize.onPurchase{gas: HOOK_GAS}(msg.sender, lotteryType) {} catch {
            emit PrizeHookFailed(msg.sender, lotteryType);
        }
    }

    // ---------------------------------------------------------------- funds

    /// @notice Only FOSPrize: send it the campaign money kept here.
    function releasePrize() external nonReentrant returns (uint256 amt) {
        require(msg.sender == address(prize), "only prize");
        amt = prizeOwed;
        if (amt == 0) return 0;
        prizeOwed = 0;
        emit PrizeReleased(amt);
        (bool ok, ) = payable(address(prize)).call{value: amt}("");
        require(ok, "transfer failed");
    }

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
        uint256 keep = reservedForFreeTickets() + prizeOwed;
        return bal > keep ? bal - keep : 0;
    }

    /// @notice Admin fees only; the free-position reserve and the campaign money always stay.
    function withdraw(uint256 amount) external onlyOwner nonReentrant {
        require(amount <= withdrawableAmount(), "keep free-ticket reserve and campaign money");
        (bool ok, ) = payable(adminWallet).call{value: amount}("");
        require(ok, "transfer failed");
    }

    receive() external payable {}
}
