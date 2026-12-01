// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "../IVerify.sol";
import "./IFOSPrize.sol";

interface IHasPrize {
    function prize() external view returns (address);
}

/**
 * @title FOSPrize — the one-time growth campaign
 *
 * Rules (all fixed at deployment; there is no setter, pause or withdrawal for the owner):
 *  - A user is a wallet with at least one point (lottery purchase, referral plan, referral).
 *    When USER_TARGET users are counted, the campaign starts in that transaction and runs for
 *    DURATION. The points and fees of the starting transaction itself do not count.
 *  - During the campaign every wallet's campaign score starts at 0:
 *      lottery purchase (free seats too): points per collection (constructor);
 *      referral plan: $2 = 1, $5 = 2, $10 = 3 for the buyer, and the same for the referrer
 *      (registration only); an upgrade gives the buyer the difference.
 *  - Excluded wallets (deployer, developer, keeper and the CURRENT admin wallets of the lottery and
 *    the referral contracts) can buy but get no points and are never counted as users.
 *  - Ties: whoever reached the score first ranks higher.
 *  - Money: the seed (sent before the start), plus the lottery admin fees and the referral admin
 *    share collected during the campaign (pulled from the two source contracts).
 *  - Milestones are cumulative totals of money received. When one is reached, everything not yet
 *    given out up to it goes to the current top 3 (50 / 30 / 20). The first payout needs all three to
 *    have at least MIN_SCORE_FIRST. A missing winner's share waits for the next payout.
 *  - After DURATION, `finalize` gives everything left to the top 3 (with fewer winners: 50:30 or all
 *    to one; with none: to the deployer).
 *  - A payout that cannot be delivered stays here for that winner forever: `claim` by the winner, or
 *    `resend` by anyone, always to the winner.
 *  - Seed reclaim: only the seed, only by the deployer, only if the campaign has not started
 *    SEED_RECLAIM_DELAY after deployment.
 */
contract FOSPrize is ReentrancyGuard {
    uint8 public constant ORIGIN_PRIZE = 6;
    uint256 public constant PAY_GAS = 30000;

    struct Config {
        uint256 userTarget;
        uint256 duration;
        uint256 seedReclaimDelay;
        uint256 minScoreFirst;
        uint256[] milestones;     // wei, cumulative, strictly increasing
        uint256[] lotteryTypes;
        uint256[] lotteryPoints;
        address developer;
        address keeper;
        address verify;           // VerifyRegistry (0 = no certificates)
    }

    address public immutable deployer;
    uint256 public immutable deployedAt;
    uint256 public immutable USER_TARGET;
    uint256 public immutable DURATION;
    uint256 public immutable SEED_RECLAIM_DELAY;
    uint256 public immutable MIN_SCORE_FIRST;
    address public immutable developer;
    address public immutable keeper;
    IVerify public immutable verify;

    uint256[] internal milestoneList;
    mapping(uint256 => uint256) public lotteryPoints;

    IPrizeSource public nft;
    IPrizeSource public referral;

    // users and campaign time
    uint256 public userCount;
    mapping(address => bool) public isUser;
    uint256 public startTime;
    uint256 public endTime;
    bool public finalized;

    // campaign leaderboard
    mapping(address => uint256) public score;
    mapping(address => uint256) public reachedSeq;
    uint256 internal seq;
    address[3] internal top;

    // money
    uint256 public seed;
    uint256 public totalReceived;   // seed + pulled fees + any other funding
    uint256 public assigned;        // given to winners (sent or kept in `owed`)
    uint256 public totalOwed;
    mapping(address => uint256) public owed;
    uint256 public nextMilestone;   // index of the next milestone not yet paid
    uint256 public payoutCount;     // payouts made (milestones and the final one)

    event SourcesSet(address nft, address referral);
    event Funded(address indexed from, uint256 amount, bool isSeed);
    event SeedReclaimed(uint256 amount);
    event UserCounted(address indexed user, uint256 count);
    event CampaignStarted(uint256 startTime, uint256 endTime);
    event CampaignPoints(address indexed user, uint256 added, uint256 total);
    event Pulled(address indexed source, uint256 amount);
    event PrizePaid(
        uint256 indexed payout,
        uint256 milestone,      // milestone number (1-based); 0 = final payout
        uint256 rank,           // 1, 2, 3 (0 = no winner, sent to the deployer)
        address indexed winner,
        uint256 amount,
        bool delivered
    );
    event Finalized(uint256 rest);
    event Claimed(address indexed winner, uint256 amount, address caller);

    modifier onlyNft() {
        require(msg.sender == address(nft), "only lottery");
        _;
    }

    modifier onlyReferral() {
        require(msg.sender == address(referral), "only referral");
        _;
    }

    constructor(Config memory c) {
        require(c.userTarget > 0, "target");
        require(c.duration > 0, "duration");
        require(c.milestones.length > 0, "milestones");
        for (uint256 i = 0; i < c.milestones.length; i++) {
            require(c.milestones[i] > (i == 0 ? 0 : c.milestones[i - 1]), "milestone order");
        }
        require(c.lotteryTypes.length == c.lotteryPoints.length, "points length");
        deployer = msg.sender;
        deployedAt = block.timestamp;
        USER_TARGET = c.userTarget;
        DURATION = c.duration;
        SEED_RECLAIM_DELAY = c.seedReclaimDelay;
        MIN_SCORE_FIRST = c.minScoreFirst;
        developer = c.developer;
        keeper = c.keeper;
        verify = IVerify(c.verify);
        milestoneList = c.milestones;
        for (uint256 i = 0; i < c.lotteryTypes.length; i++) {
            lotteryPoints[c.lotteryTypes[i]] = c.lotteryPoints[i];
        }
    }

    /// @notice One time, by the deployer, in the deploy script: the only two contracts that report
    ///         points and send campaign money. Both must have this contract fixed in them.
    function setSources(address nft_, address referral_) external {
        require(msg.sender == deployer, "only deployer");
        require(address(nft) == address(0), "already set");
        require(nft_ != address(0) && referral_ != address(0), "zero");
        require(IHasPrize(nft_).prize() == address(this), "lottery prize");
        require(IHasPrize(referral_).prize() == address(this), "referral prize");
        nft = IPrizeSource(nft_);
        referral = IPrizeSource(referral_);
        emit SourcesSet(nft_, referral_);
    }

    // ---------------------------------------------------------------- state

    function isActive() public view returns (bool) {
        return startTime != 0 && block.timestamp < endTime;
    }

    function isExcluded(address w) public view returns (bool) {
        if (w == address(0) || w == deployer || w == developer || w == keeper) return true;
        if (address(nft) != address(0) && w == nft.adminWallet()) return true;
        if (address(referral) != address(0) && w == referral.adminWallet()) return true;
        return false;
    }

    function planPoints(uint256 tier) public pure returns (uint256) {
        if (tier == 2) return 1;
        if (tier == 5) return 2;
        if (tier == 10) return 3;
        return 0;
    }

    // ---------------------------------------------------------------- reports from the sources

    function onPurchase(address buyer, uint256 lotteryType) external onlyNft {
        bool live = isActive();
        _countUser(buyer);
        if (live) _addScore(buyer, lotteryPoints[lotteryType]);
    }

    function onRegister(address user, address referrer, uint256 tier) external onlyReferral {
        bool live = isActive();
        _countUser(user);
        if (referrer != address(0)) _countUser(referrer);
        if (live) {
            uint256 p = planPoints(tier);
            _addScore(user, p);
            if (referrer != address(0)) _addScore(referrer, p);
        }
    }

    function onUpgrade(address user, uint256 oldTier, uint256 newTier) external onlyReferral {
        bool live = isActive();
        _countUser(user);
        uint256 a = planPoints(newTier);
        uint256 b = planPoints(oldTier);
        if (live && a > b) _addScore(user, a - b);
    }

    function _countUser(address w) internal {
        if (isUser[w] || isExcluded(w)) return;
        isUser[w] = true;
        userCount += 1;
        emit UserCounted(w, userCount);
        if (startTime == 0 && userCount >= USER_TARGET) {
            startTime = block.timestamp;
            endTime = block.timestamp + DURATION;
            emit CampaignStarted(startTime, endTime);
        }
    }

    function _addScore(address w, uint256 n) internal {
        if (n == 0 || isExcluded(w)) return;
        score[w] += n;
        reachedSeq[w] = ++seq;
        emit CampaignPoints(w, n, score[w]);
        _updateTop(w);
    }

    /// @dev Only `w` changed (its score went up), so it can only move up; on a tie the others stay
    ///      ahead because they reached that score earlier.
    function _updateTop(address w) internal {
        for (uint256 i = 0; i < 3; i++) {
            if (top[i] == w) {
                for (uint256 j = i; j < 2; j++) top[j] = top[j + 1];
                top[2] = address(0);
                break;
            }
        }
        for (uint256 i = 0; i < 3; i++) {
            address x = top[i];
            if (x == address(0) || score[w] > score[x]) {
                for (uint256 j = 2; j > i; j--) top[j] = top[j - 1];
                top[i] = w;
                return;
            }
        }
    }

    // ---------------------------------------------------------------- money in

    /// @notice Add money. Before the campaign starts it counts as the seed.
    function fund() external payable {
        require(!finalized, "finished");
        require(msg.value > 0, "zero");
        bool isSeed = startTime == 0;
        if (isSeed) seed += msg.value;
        totalReceived += msg.value;
        emit Funded(msg.sender, msg.value, isSeed);
    }

    /// @notice Only the source contracts send ETH here directly (inside releasePrize).
    receive() external payable {
        require(msg.sender == address(nft) || msg.sender == address(referral), "use fund()");
    }

    function reclaimSeed() external nonReentrant {
        require(msg.sender == deployer, "only deployer");
        require(startTime == 0, "campaign started");
        require(block.timestamp >= deployedAt + SEED_RECLAIM_DELAY, "too early");
        uint256 amt = seed;
        require(amt > 0, "no seed");
        seed = 0;
        totalReceived -= amt;
        emit SeedReclaimed(amt);
        (bool ok, ) = payable(deployer).call{value: amt}("");
        require(ok, "transfer failed");
    }

    function _pullFrom(IPrizeSource s) internal {
        if (address(s) == address(0)) return;
        if (s.prizeOwed() == 0) return;
        uint256 before = address(this).balance;
        try s.releasePrize() {} catch {
            return;
        }
        uint256 got = address(this).balance - before;
        if (got > 0) {
            totalReceived += got;
            emit Pulled(address(s), got);
        }
    }

    // ---------------------------------------------------------------- payouts

    /// @notice Anyone (the keeper every minute): collect the campaign money and pay reached milestones.
    function pull() external nonReentrant {
        require(!finalized, "finished");
        _pullFrom(nft);
        _pullFrom(referral);
        _payMilestones();
    }

    /// @notice Anyone, after the campaign ended: collect, then give everything left to the top 3.
    function finalize() external nonReentrant {
        require(startTime != 0 && block.timestamp >= endTime, "not ended");
        require(!finalized, "finished");
        _pullFrom(nft);
        _pullFrom(referral);
        _payMilestones();
        finalized = true;
        uint256 rest = totalReceived - assigned;
        emit Finalized(rest);
        if (rest > 0) _payout(0, rest, true);
    }

    function _payMilestones() internal {
        if (startTime == 0) return;
        uint256 idx = nextMilestone;
        uint256 target;
        while (idx < milestoneList.length && milestoneList[idx] <= totalReceived) {
            target = milestoneList[idx];
            idx++;
        }
        if (idx == nextMilestone) return;
        if (payoutCount == 0 && !minScoreMet()) return;
        nextMilestone = idx;
        if (target > assigned) _payout(idx, target - assigned, false);
    }

    /// @notice True when the current top 3 are all eligible and have at least MIN_SCORE_FIRST.
    function minScoreMet() public view returns (bool) {
        (address[3] memory w, uint256 n) = _winners();
        if (n < 3) return false;
        for (uint256 i = 0; i < 3; i++) {
            if (score[w[i]] < MIN_SCORE_FIRST) return false;
        }
        return true;
    }

    function _winners() internal view returns (address[3] memory w, uint256 n) {
        for (uint256 i = 0; i < 3; i++) {
            address a = top[i];
            if (a != address(0) && !isExcluded(a)) w[n++] = a;
        }
    }

    function _payout(uint256 milestone, uint256 amount, bool isFinal) internal {
        (address[3] memory w, uint256 n) = _winners();
        uint256 p = ++payoutCount;
        uint256[3] memory s;
        if (n == 3 || !isFinal) {
            s[1] = (amount * 30) / 100;
            s[2] = (amount * 20) / 100;
            s[0] = amount - s[1] - s[2]; // rounding residue to first place
        } else if (n == 2) {
            s[0] = (amount * 5) / 8; // 50 : 30
            s[1] = amount - s[0];
        } else if (n == 1) {
            s[0] = amount;
        } else {
            assigned += amount;
            _send(deployer, amount, p, milestone, 0);
            return;
        }
        for (uint256 i = 0; i < n; i++) {
            assigned += s[i];
            _send(w[i], s[i], p, milestone, i + 1);
        }
    }

    function _send(address to, uint256 amount, uint256 p, uint256 milestone, uint256 rank) internal {
        if (amount == 0) return;
        (bool ok, ) = payable(to).call{value: amount, gas: PAY_GAS}("");
        if (!ok) {
            owed[to] += amount;
            totalOwed += amount;
        }
        emit PrizePaid(p, milestone, rank, to, amount, ok);
        if (address(verify) != address(0)) {
            try verify.certifyFromContract(ORIGIN_PRIZE, p * 10 + rank, to) {} catch {}
        }
    }

    /// @notice A winner takes a payout that could not be delivered.
    function claim() external nonReentrant {
        _deliverOwed(msg.sender);
    }

    /// @notice Anyone asks to send a winner's undelivered payout again — always to that winner.
    function resend(address winner) external nonReentrant {
        _deliverOwed(winner);
    }

    function _deliverOwed(address w) internal {
        uint256 amt = owed[w];
        require(amt > 0, "nothing owed");
        owed[w] = 0;
        totalOwed -= amt;
        emit Claimed(w, amt, msg.sender);
        (bool ok, ) = payable(w).call{value: amt}("");
        require(ok, "transfer failed");
    }

    // ---------------------------------------------------------------- views

    function getTop3() external view returns (address[3] memory wallets, uint256[3] memory scores) {
        wallets = top;
        for (uint256 i = 0; i < 3; i++) scores[i] = score[top[i]];
    }

    function getMilestones() external view returns (uint256[] memory) {
        return milestoneList;
    }

    /// @notice Money not yet in this contract (still kept in the two source contracts).
    function pendingInSources() public view returns (uint256 total) {
        if (address(nft) != address(0)) total += nft.prizeOwed();
        if (address(referral) != address(0)) total += referral.prizeOwed();
    }

    /// @notice Everything the site needs in one call.
    function status()
        external
        view
        returns (
            bool active,
            bool ended,
            uint256 users,
            uint256 target,
            uint256 start,
            uint256 end_,
            uint256 received,
            uint256 pending,
            uint256 given,
            uint256 owedTotal,
            uint256 nextIndex,
            uint256 nextAmount,
            uint256 payouts
        )
    {
        active = isActive();
        ended = startTime != 0 && block.timestamp >= endTime;
        nextAmount = nextMilestone < milestoneList.length ? milestoneList[nextMilestone] : 0;
        return (
            active,
            ended,
            userCount,
            USER_TARGET,
            startTime,
            endTime,
            totalReceived,
            pendingInSources(),
            assigned,
            totalOwed,
            nextMilestone,
            nextAmount,
            payoutCount
        );
    }
}
