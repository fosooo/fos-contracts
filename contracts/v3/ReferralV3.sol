// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/access/Ownable2Step.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "../IVerify.sol";
import "./IFOSPrize.sol";
import "./PriceGuard.sol";

/**
 * @title ReferralV3 — ReferralV2 + the growth campaign
 * @notice Changes from ReferralV2:
 *          - Registrations and upgrades are reported to the campaign contract (FOSPrize, fixed at
 *            deployment); a failure there never blocks them, and too little gas reverts instead.
 *          - While the campaign runs, the admin wallet's part (70% of the admin share) is kept for the
 *            campaign (`prizeOwed`, only FOSPrize can take it). The developer 30% is unchanged.
 *          - Referrer shares are fixed in code (50 / 60 / 82%). Plan prices move only within
 *            PriceGuard limits and may be set by a pricer wallet. The admin wallet is locked during
 *            the campaign. The Verify certificate can no longer block a registration.
 *          - Ownership moves in two steps.
 *
 * Original description (ReferralV2):
 * @notice One-level referral link purchase with upgradeable tiers. Same rules as Referral; the only
 *         difference is the admin share of every payment, which is split in this contract:
 *           - 70% to the admin wallet, sent at once (deferred to pendingWithdrawals if the send fails);
 *           - 30% (DEV_BPS, fixed in code) kept here for the developer wallet.
 *         Only the developer wallet can withdraw the developer balance (any amount, any time) or hand
 *         the role to a new wallet (two steps: propose, then accept from the new wallet). The owner and
 *         the admin wallet have no function that moves, reduces or redirects the developer balance,
 *         and the admin withdrawal never counts it.
 *         Registrations of the previous Referral are copied once with importUsers before opening.
 *
 * Tiers (ids match nominal USD labels; prices are owner-configurable):
 *   - 2  → referrer 50% / admin 50%
 *   - 5  → referrer 60% / admin 40%
 *   - 10 → referrer 82% / admin 18%
 *
 * Rules:
 *   - No referrer → 100% admin
 *   - With referrer → split uses the *referrer's current tier* BPS at payment time
 *   - One-level only (direct referrer)
 *   - Upgrade only upward; pay price difference
 *   - Each wallet registers once, then may upgrade
 */
contract ReferralV3 is Ownable2Step, ReentrancyGuard, PriceGuard {
    uint256 public constant HOOK_GAS = 250000;
    uint256 public constant BPS_DENOM = 10000;
    uint256 public constant POINTS_PER_REFERRAL = 1;

    uint256 public constant TIER_2 = 2;
    uint256 public constant TIER_5 = 5;
    uint256 public constant TIER_10 = 10;

    /// @notice Developer part of the admin share of every payment (30%), fixed in code
    uint256 public constant DEV_BPS = 3000;

    address public adminWallet;
    address public pricer;
    IVerify public verifyContract;

    /// @notice Campaign money kept here until FOSPrize pulls it; never part of the admin withdrawal.
    uint256 public prizeOwed;

    mapping(uint256 => uint256) public tierPrice; // wei
    mapping(uint256 => uint16) public tierReferrerBps; // out of 10000

    mapping(address => bool) public isRegistered;
    mapping(address => uint256) public userTier; // 2 / 5 / 10
    mapping(address => address) public referredBy; // user => direct referrer (0 = none)
    mapping(address => uint256) public referralCount;

    mapping(address => uint256) public pendingWithdrawals;
    mapping(address => uint256) public totalEarned;
    uint256 public totalPending;

    address public devWallet;
    address public pendingDevWallet;
    /// @notice Developer share kept in this contract; only devWallet can withdraw it
    uint256 public devBalance;
    /// @notice true after the one-time copy of the previous contract's registrations; registering opens then
    bool public migrationClosed;

    event Registered(
        address indexed user,
        address indexed referrer,
        uint256 tier,
        uint256 amount,
        uint256 referrerPaid,
        uint256 adminPaid,
        uint16 referrerBpsUsed
    );
    event Upgraded(
        address indexed user,
        address indexed referrer,
        uint256 oldTier,
        uint256 newTier,
        uint256 amount,
        uint256 referrerPaid,
        uint256 adminPaid,
        uint16 referrerBpsUsed
    );
    event PaymentDeferred(address indexed to, uint256 amount);
    event TierConfigUpdated(uint256 indexed tier, uint256 price, uint16 referrerBps);
    event AdminWalletUpdated(address newWallet);
    event AdminWithdrawn(address indexed to, uint256 amount);
    /// @notice Registration recorded in Verify (key: uint256(uint160(user))); no badge NFT is minted.
    event ReferralCertified(address indexed user);
    event DevShareAccrued(address indexed payer, uint256 amount);
    event DevWithdrawn(address indexed to, uint256 amount);
    event DevWalletProposed(address indexed current, address indexed proposed);
    event DevWalletChanged(address indexed previous, address indexed current);
    event UserImported(address indexed user, uint256 tier, address indexed referrer);
    event MigrationClosed(uint256 users);

    event PrizeAccrued(address indexed payer, uint256 amount);
    event PrizeReleased(uint256 amount);
    event PrizeHookFailed(address indexed user);
    event PricerSet(address pricer);

    uint256 public importedUsers;

    /// @param prices plan prices in wei for tiers 2, 5, 10; floors / ceilings the PriceGuard bounds
    constructor(
        address _adminWallet,
        address _devWallet,
        uint256[3] memory prices,
        uint256[3] memory floors,
        uint256[3] memory ceilings,
        address prize_,
        GuardRules memory rules
    ) Ownable(msg.sender) PriceGuard(prize_, rules) {
        require(_adminWallet != address(0), "zero admin");
        require(_devWallet != address(0), "zero dev");
        require(prices[0] < prices[1] && prices[1] < prices[2], "bad order");
        adminWallet = _adminWallet;
        devWallet = _devWallet;

        uint256[3] memory tiers = [TIER_2, TIER_5, TIER_10];
        for (uint256 i = 0; i < 3; i++) {
            tierPrice[tiers[i]] = prices[i];
            _initGuard(_key("plan", tiers[i]), prices[i], floors[i], ceilings[i]);
        }

        // fixed in code: there is no setter
        tierReferrerBps[TIER_2] = 5000; // 50%
        tierReferrerBps[TIER_5] = 6000; // 60%
        tierReferrerBps[TIER_10] = 8200; // 82%
    }

    modifier onlyPricer() {
        require(msg.sender == owner() || msg.sender == pricer, "not pricer");
        _;
    }

    function setPricer(address p) external onlyOwner {
        pricer = p;
        emit PricerSet(p);
    }

    modifier onlyAdminWallet() {
        require(msg.sender == adminWallet, "only admin wallet");
        _;
    }

    function isValidTier(uint256 tier) public pure returns (bool) {
        return tier == TIER_2 || tier == TIER_5 || tier == TIER_10;
    }

    // --- Admin config ---
    /// @notice Safely update all three tier prices at once (for production fee changes).
    function setAllTierPrices(uint256 price2, uint256 price5, uint256 price10) external onlyPricer {
        require(price2 > 0 && price5 > price2 && price10 > price5, "bad order");
        _checkPrice(_key("plan", TIER_2), tierPrice[TIER_2], price2);
        _checkPrice(_key("plan", TIER_5), tierPrice[TIER_5], price5);
        _checkPrice(_key("plan", TIER_10), tierPrice[TIER_10], price10);
        tierPrice[TIER_2] = price2;
        tierPrice[TIER_5] = price5;
        tierPrice[TIER_10] = price10;
        emit TierConfigUpdated(TIER_2, price2, tierReferrerBps[TIER_2]);
        emit TierConfigUpdated(TIER_5, price5, tierReferrerBps[TIER_5]);
        emit TierConfigUpdated(TIER_10, price10, tierReferrerBps[TIER_10]);
    }

    /// @dev Locked during the campaign: the admin wallet gets no campaign points.
    function setAdminWallet(address newWallet) external onlyOwner {
        require(!prize.isActive(), "locked during campaign");
        require(newWallet != address(0), "zero admin");
        address old = adminWallet;
        if (old != newWallet) {
            uint256 owed = pendingWithdrawals[old];
            if (owed > 0) {
                pendingWithdrawals[old] = 0;
                pendingWithdrawals[newWallet] += owed;
            }
        }
        adminWallet = newWallet;
        emit AdminWalletUpdated(newWallet);
    }

    function setVerifyContract(address _verify) external onlyOwner {
        verifyContract = IVerify(_verify);
    }

    function withdraw() external nonReentrant onlyAdminWallet {
        uint256 adminOwed = pendingWithdrawals[adminWallet];
        if (adminOwed > 0) {
            pendingWithdrawals[adminWallet] = 0;
            totalPending -= adminOwed;
        }
        uint256 amount = address(this).balance - totalPending - devBalance - prizeOwed;
        require(amount > 0, "nothing to withdraw");
        (bool ok, ) = payable(adminWallet).call{value: amount}("");
        require(ok, "transfer failed");
        emit AdminWithdrawn(adminWallet, amount);
    }

    function adminWithdrawable() external view returns (uint256) {
        uint256 reservedForOthers = totalPending - pendingWithdrawals[adminWallet] + devBalance + prizeOwed;
        uint256 bal = address(this).balance;
        return bal > reservedForOthers ? bal - reservedForOthers : 0;
    }

    // --- Developer share (only the developer wallet) ---
    modifier onlyDevWallet() {
        require(msg.sender == devWallet, "only dev wallet");
        _;
    }

    /// @notice Withdraw `amount` wei of the developer balance to the developer wallet.
    function withdrawDev(uint256 amount) external nonReentrant onlyDevWallet {
        require(amount > 0 && amount <= devBalance, "bad amount");
        devBalance -= amount;
        (bool ok, ) = payable(devWallet).call{value: amount}("");
        require(ok, "transfer failed");
        emit DevWithdrawn(devWallet, amount);
    }

    /// @notice Step 1 of handing the developer role to a new wallet (overwrites an earlier proposal).
    function proposeDevWallet(address next) external onlyDevWallet {
        require(next != address(0), "zero dev");
        pendingDevWallet = next;
        emit DevWalletProposed(devWallet, next);
    }

    /// @notice Step 2: the proposed wallet accepts; the developer balance stays with the role.
    function acceptDevWallet() external {
        require(msg.sender == pendingDevWallet && msg.sender != address(0), "not proposed");
        emit DevWalletChanged(devWallet, msg.sender);
        devWallet = msg.sender;
        pendingDevWallet = address(0);
    }

    // --- One-time copy of the previous Referral (before registering opens) ---
    /// @notice Copies registrations exactly as they are on the previous contract. Moves no funds.
    function importUsers(
        address[] calldata users,
        uint256[] calldata tiers,
        address[] calldata referrers,
        uint256[] calldata refCounts,
        uint256[] calldata earned
    ) external onlyOwner {
        require(!migrationClosed, "migration closed");
        uint256 n = users.length;
        require(tiers.length == n && referrers.length == n && refCounts.length == n && earned.length == n, "length");
        for (uint256 i = 0; i < n; i++) {
            address u = users[i];
            require(u != address(0) && !isRegistered[u], "bad user");
            require(isValidTier(tiers[i]), "bad tier");
            require(referrers[i] != u, "self referral");
            isRegistered[u] = true;
            userTier[u] = tiers[i];
            referredBy[u] = referrers[i];
            referralCount[u] = refCounts[i];
            totalEarned[u] = earned[i];
            importedUsers += 1;
            emit UserImported(u, tiers[i], referrers[i]);
        }
    }

    /// @notice Ends the copy for good and opens registering and upgrading.
    function closeMigration() external onlyOwner {
        require(!migrationClosed, "migration closed");
        migrationClosed = true;
        emit MigrationClosed(importedUsers);
    }

    function devWithdrawable() external view returns (uint256) {
        return devBalance;
    }

    // --- Views ---
    function getUpgradeCost(address user, uint256 newTier) public view returns (uint256) {
        require(isRegistered[user], "not registered");
        require(isValidTier(newTier), "bad tier");
        uint256 cur = userTier[user];
        require(newTier > cur, "not upgrade");
        return tierPrice[newTier] - tierPrice[cur];
    }

    function getReferralLink(address user) external view returns (address) {
        require(isRegistered[user], "not registered");
        return user;
    }

    function getReferralPoints(address user) external view returns (uint256) {
        return referralCount[user] * POINTS_PER_REFERRAL;
    }

    function getUserInfo(address user)
        external
        view
        returns (
            bool registered,
            uint256 tier,
            address referrer,
            uint256 refs,
            uint256 earned
        )
    {
        return (
            isRegistered[user],
            userTier[user],
            referredBy[user],
            referralCount[user],
            totalEarned[user]
        );
    }

    // --- Core ---
    /**
     * @param referrer address(0) = no referral link
     * @param tier 2 / 5 / 10
     */
    function register(address referrer, uint256 tier) external payable nonReentrant {
        require(migrationClosed, "not open yet");
        require(!isRegistered[msg.sender], "already registered");
        require(isValidTier(tier), "bad tier");
        require(msg.value == tierPrice[tier], "wrong amount");
        require(referrer != msg.sender, "self referral");

        isRegistered[msg.sender] = true;
        userTier[msg.sender] = tier;

        address effectiveReferrer = address(0);
        if (referrer != address(0)) {
            require(isRegistered[referrer], "invalid referrer");
            referredBy[msg.sender] = referrer;
            referralCount[referrer] += 1;
            effectiveReferrer = referrer;
        }

        (uint256 toReferrer, uint256 toAdmin, uint16 bpsUsed) = _splitAndPay(
            effectiveReferrer,
            msg.value
        );

        emit Registered(
            msg.sender,
            effectiveReferrer,
            tier,
            msg.value,
            toReferrer,
            toAdmin,
            bpsUsed
        );

        if (address(verifyContract) != address(0)) {
            try verifyContract.certifyFromContract(5, uint256(uint160(msg.sender)), msg.sender) {
                emit ReferralCertified(msg.sender);
            } catch {}
        }

        require(gasleft() > (HOOK_GAS * 64) / 63 + 10000, "not enough gas");
        try prize.onRegister{gas: HOOK_GAS}(msg.sender, effectiveReferrer, tier) {} catch {
            emit PrizeHookFailed(msg.sender);
        }
    }

    /**
     * @notice Upgrade to a higher tier; pay exact price difference.
     *         Split uses direct referrer's *current* tier BPS (one-level).
     */
    function upgrade(uint256 newTier) external payable nonReentrant {
        require(migrationClosed, "not open yet");
        require(isRegistered[msg.sender], "not registered");
        require(isValidTier(newTier), "bad tier");
        uint256 oldTier = userTier[msg.sender];
        require(newTier > oldTier, "not upgrade");

        uint256 cost = tierPrice[newTier] - tierPrice[oldTier];
        require(msg.value == cost, "wrong amount");

        userTier[msg.sender] = newTier;

        address effectiveReferrer = referredBy[msg.sender];
        (uint256 toReferrer, uint256 toAdmin, uint16 bpsUsed) = _splitAndPay(
            effectiveReferrer,
            msg.value
        );

        emit Upgraded(
            msg.sender,
            effectiveReferrer,
            oldTier,
            newTier,
            msg.value,
            toReferrer,
            toAdmin,
            bpsUsed
        );

        require(gasleft() > (HOOK_GAS * 64) / 63 + 10000, "not enough gas");
        try prize.onUpgrade{gas: HOOK_GAS}(msg.sender, oldTier, newTier) {} catch {
            emit PrizeHookFailed(msg.sender);
        }
    }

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

    function claim() external nonReentrant {
        require(msg.sender != adminWallet, "admin must use withdraw");
        uint256 amt = pendingWithdrawals[msg.sender];
        require(amt > 0, "nothing to claim");
        pendingWithdrawals[msg.sender] = 0;
        totalPending -= amt;
        (bool ok, ) = payable(msg.sender).call{value: amt}("");
        require(ok, "transfer failed");
    }

    // --- Internal ---
    /**
     * @dev Split payment using referrer's current tier BPS (or 100% admin if none). The admin share is
     *      then split: DEV_BPS of it stays here for the developer (rounded down), the rest goes to the
     *      admin wallet, so referrer + admin + developer always equals the payment. Returns the admin
     *      wallet's part as toAdmin (the Registered/Upgraded events keep their fields).
     */
    function _splitAndPay(address referrer, uint256 amount)
        internal
        returns (uint256 toReferrer, uint256 toAdmin, uint16 bpsUsed)
    {
        uint256 adminShare = amount;
        if (referrer != address(0) && isRegistered[referrer]) {
            uint256 refTier = userTier[referrer];
            bpsUsed = tierReferrerBps[refTier];
            toReferrer = (amount * bpsUsed) / BPS_DENOM;
            adminShare = amount - toReferrer;
            totalEarned[referrer] += toReferrer;
            _pay(referrer, toReferrer);
        }

        uint256 toDev = (adminShare * DEV_BPS) / BPS_DENOM;
        toAdmin = adminShare - toDev;
        if (toDev > 0) {
            devBalance += toDev;
            emit DevShareAccrued(msg.sender, toDev);
        }
        if (prize.isActive()) {
            // campaign: the admin wallet's part goes to the campaign (still reported as adminPaid)
            prizeOwed += toAdmin;
            emit PrizeAccrued(msg.sender, toAdmin);
        } else {
            _pay(adminWallet, toAdmin);
        }
    }

    function _pay(address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok, ) = payable(to).call{value: amount, gas: 30000}("");
        if (!ok) {
            pendingWithdrawals[to] += amount;
            totalPending += amount;
            emit PaymentDeferred(to, amount);
        }
    }

    function getBalance() external view returns (uint256) {
        return address(this).balance;
    }

    receive() external payable {}
}
