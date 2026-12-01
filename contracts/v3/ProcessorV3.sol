// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "../v2/DrandBN254.sol";
import "./PriceGuard.sol";

/**
 * @title ProcessorV3 — ProcessorV2 with campaign-aware price limits
 *
 * Changes from ProcessorV2: the pool share of each collection moves only within PriceGuard limits
 * (floor/ceiling, step, interval, campaign band) and may be set by a separate pricer wallet; capacity is
 * capped at MAX_CAPACITY; every round has at least one winner; ownership moves in two steps.
 *
 * Fairness guarantees (nobody, including the owner and the developers, can influence a draw):
 *  - The minting transaction that fills a round only CLOSES it and commits to a future drand
 *    round (`drandRound`), whose value does not exist yet. The next round starts immediately.
 *  - `finalizeDraw` is permissionless: anyone submits the public drand signature for that round.
 *    The contract verifies it on-chain (BLS on BN254) against the drand group key fixed at
 *    deployment (immutable). There is exactly one valid signature per drand round, so the
 *    submitter has no choice over the outcome; who submits or when makes no difference.
 *  - Winners are derived deterministically from drand's randomness; anyone can recompute them.
 *  - No function sets winners or randomness. The owner cannot withdraw from this contract; funds
 *    only leave as allocations, refunds or deferred-payment claims.
 *  - Round rules (capacity, prize share, winner counts, splits, boosted positions) are snapshot
 *    when a round starts; owner changes only apply to later rounds (or to a round with no tickets).
 *  - If drand stopped for good, anyone can refund a round after REFUND_DELAY — the owner never
 *    gets a manual path to pick winners.
 *  - Not upgradeable (no proxy).
 *
 * Storage layout of `Round`, events and read functions match the previous Processor so the app
 * and its indexers keep working; drand data lives in `drawInfo`.
 */
contract ProcessorV3 is PriceGuard {
    // ---------------------------------------------------------------- immutable drand config
    uint256 private immutable PK0;
    uint256 private immutable PK1;
    uint256 private immutable PK2;
    uint256 private immutable PK3;
    uint256 public immutable DRAND_GENESIS;      // unix seconds of drand round 1
    uint256 public immutable DRAND_PERIOD;       // seconds between drand rounds
    uint256 public immutable DRAND_DELAY_ROUNDS; // committed round = current drand round + this
    uint256 public immutable REFUND_DELAY;       // seconds after close before a round can be refunded

    uint256 public constant BOOST_MULTIPLIER = 2;
    uint256 public constant MAX_CAPACITY = 1000;

    address public owner;
    address public pendingOwner;
    address public pricer; // the keeper wallet: may change pool shares within the limits
    address public nftContract; // set once: the only contract allowed to register tickets

    uint256 public boostCount;

    struct Ticket {
        address user;
        uint256 amount;
        string tokenURI;
    }

    struct Round {
        bool drawn;
        uint256 startedAt;
        uint256 drawnAt;
        uint256 ticketCount;
        // rules snapshot (locked when the round starts)
        uint256 capacity;
        uint256 boostCount;
        uint256 prizeShare;
        uint256 firstCount;
        uint256 secondCount;
        uint256 thirdCount;
        uint256 firstPct;
        uint256 secondPct;
        uint256 thirdPct;
        // results
        uint256 totalPrize;
        address[] firstWinners;
        address[] secondWinners;
        address[] thirdWinners;
        uint256 firstPrizeEach;
        uint256 secondPrizeEach;
        uint256 thirdPrizeEach;
    }

    struct DrawInfo {
        bool closed;          // capacity reached, waiting for drand
        bool refunded;        // refunded after REFUND_DELAY (drand unavailable)
        uint64 drandRound;    // committed future drand round
        uint256 closedAt;
        bytes32 randomness;   // drand randomness = keccak256(signature)
        address finalizer;    // who submitted the beacon (no influence on the result)
    }

    // ---------------------------------------------------------------- per-type template (next rounds)
    mapping(uint256 => bool) public isValidType;
    mapping(uint256 => uint256) public capacity;
    mapping(uint256 => uint256) public firstCount;
    mapping(uint256 => uint256) public secondCount;
    mapping(uint256 => uint256) public thirdCount;
    mapping(uint256 => uint256) public firstPct;
    mapping(uint256 => uint256) public secondPct;
    mapping(uint256 => uint256) public thirdPct;
    mapping(uint256 => uint256) public prizeShare;
    mapping(uint256 => uint256) public pointsPerPurchase;
    uint256[] public typeList;

    mapping(address => mapping(uint256 => uint256)) public purchaseCount;

    // ---------------------------------------------------------------- rounds
    mapping(uint256 => uint256) public currentRound;
    mapping(uint256 => mapping(uint256 => Round)) internal rounds;
    mapping(uint256 => mapping(uint256 => Ticket[])) internal roundTickets;
    mapping(uint256 => mapping(uint256 => DrawInfo)) public drawInfo;
    mapping(uint256 => uint256) public oldestOpenDraw; // lowest round of a type that may still be pending
    mapping(uint256 => mapping(uint256 => mapping(address => uint256))) public prizeOf;

    mapping(address => uint256) public pendingWithdrawals;

    // ---------------------------------------------------------------- events
    event RoundStarted(uint256 indexed lotteryType, uint256 indexed roundId, uint256 startedAt);
    event TicketReceived(
        uint256 indexed lotteryType,
        uint256 indexed roundId,
        address indexed user,
        uint256 position,
        uint256 amount,
        string tokenURI
    );
    event RoundClosed(uint256 indexed lotteryType, uint256 indexed roundId, uint64 drandRound, uint256 totalPrize);
    event DrawFinalized(
        uint256 indexed lotteryType,
        uint256 indexed roundId,
        uint64 drandRound,
        bytes32 randomness,
        address indexed finalizer
    );
    event RoundDrawn(
        uint256 indexed lotteryType,
        uint256 indexed roundId,
        address[] firstWinners,
        uint256 firstPrizeEach,
        address[] secondWinners,
        uint256 secondPrizeEach,
        address[] thirdWinners,
        uint256 thirdPrizeEach,
        uint256 totalPrize
    );
    event RoundRefunded(uint256 indexed lotteryType, uint256 indexed roundId, uint256 total);
    event PaymentDeferred(address indexed to, uint256 amount);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event PricerSet(address pricer);

    struct TypeConfig {
        uint256 lotteryType;
        uint256 capacity;
        uint256 firstCount;
        uint256 secondCount;
        uint256 thirdCount;
        uint256 firstPct;
        uint256 secondPct;
        uint256 thirdPct;
        uint256 prizeShare;
        uint256 points;
        uint256 shareFloor;
        uint256 shareCeiling;
    }

    modifier onlyOwner() {
        require(msg.sender == owner, "Not owner");
        _;
    }

    modifier onlyPricer() {
        require(msg.sender == owner || msg.sender == pricer, "Not pricer");
        _;
    }

    modifier onlyNft() {
        require(msg.sender == nftContract, "Only NFT contract");
        _;
    }

    constructor(
        uint256[4] memory drandPublicKey,
        uint256 drandGenesis,
        uint256 drandPeriod,
        uint256 drandDelayRounds,
        uint256 refundDelay,
        uint256 boostCount_,
        TypeConfig[] memory types,
        address prize_,
        GuardRules memory rules
    ) PriceGuard(prize_, rules) {
        require(drandPeriod > 0 && drandGenesis > 0, "drand config");
        require(drandDelayRounds >= 1, "delay");
        require(refundDelay >= 1 hours, "refund delay");
        PK0 = drandPublicKey[0];
        PK1 = drandPublicKey[1];
        PK2 = drandPublicKey[2];
        PK3 = drandPublicKey[3];
        DRAND_GENESIS = drandGenesis;
        DRAND_PERIOD = drandPeriod;
        DRAND_DELAY_ROUNDS = drandDelayRounds;
        REFUND_DELAY = refundDelay;

        owner = msg.sender;
        emit OwnershipTransferred(address(0), msg.sender);
        boostCount = boostCount_;
        for (uint256 i = 0; i < types.length; i++) {
            _initType(types[i]);
        }
    }

    // ---------------------------------------------------------------- config (future rounds only)

    function _checkSplit(uint256 fp, uint256 sp, uint256 tp) private pure {
        require(fp + sp + tp == 100, "splits must total 100");
    }

    function _initType(TypeConfig memory c) internal {
        require(!isValidType[c.lotteryType], "type exists");
        require(c.capacity > 0 && c.capacity <= MAX_CAPACITY, "capacity");
        require(c.firstCount + c.secondCount + c.thirdCount >= 1, "no winners");
        require(c.firstCount + c.secondCount + c.thirdCount <= c.capacity, "too many winners");
        require(c.prizeShare > 0, "zero share");
        _checkSplit(c.firstPct, c.secondPct, c.thirdPct);
        uint256 t = c.lotteryType;
        isValidType[t] = true;
        capacity[t] = c.capacity;
        firstCount[t] = c.firstCount;
        secondCount[t] = c.secondCount;
        thirdCount[t] = c.thirdCount;
        firstPct[t] = c.firstPct;
        secondPct[t] = c.secondPct;
        thirdPct[t] = c.thirdPct;
        prizeShare[t] = c.prizeShare;
        _initGuard(_key("share", t), c.prizeShare, c.shareFloor, c.shareCeiling);
        pointsPerPurchase[t] = c.points;
        typeList.push(t);
        oldestOpenDraw[t] = 1;
        _startRound(t, 1);
    }

    function _snapshotConfig(uint256 t, uint256 r) internal {
        Round storage rd = rounds[t][r];
        rd.capacity = capacity[t];
        rd.boostCount = boostCount;
        rd.prizeShare = prizeShare[t];
        rd.firstCount = firstCount[t];
        rd.secondCount = secondCount[t];
        rd.thirdCount = thirdCount[t];
        rd.firstPct = firstPct[t];
        rd.secondPct = secondPct[t];
        rd.thirdPct = thirdPct[t];
    }

    function _startRound(uint256 t, uint256 r) internal {
        _snapshotConfig(t, r);
        rounds[t][r].startedAt = block.timestamp;
        currentRound[t] = r;
        emit RoundStarted(t, r, block.timestamp);
    }

    // a round without tickets may still take the new template (nobody has bought under old rules)
    function _resyncIfEmpty(uint256 t) internal {
        uint256 r = currentRound[t];
        if (roundTickets[t][r].length == 0) {
            _snapshotConfig(t, r);
        }
    }

    function setNftContract(address a) external onlyOwner {
        require(nftContract == address(0), "already set");
        require(a != address(0), "zero address");
        nftContract = a;
    }

    function addType(TypeConfig calldata c) external onlyOwner {
        _initType(c);
    }

    function setCapacity(uint256 t, uint256 v) external onlyOwner {
        require(isValidType[t], "bad type");
        require(v >= firstCount[t] + secondCount[t] + thirdCount[t] && v > 0 && v <= MAX_CAPACITY, "capacity");
        capacity[t] = v;
        _resyncIfEmpty(t);
    }

    function setWinnerCounts(uint256 t, uint256 fc, uint256 sc, uint256 tc) external onlyOwner {
        require(isValidType[t], "bad type");
        require(fc + sc + tc >= 1, "no winners");
        require(fc + sc + tc <= capacity[t], "too many winners");
        firstCount[t] = fc;
        secondCount[t] = sc;
        thirdCount[t] = tc;
        _resyncIfEmpty(t);
    }

    function setPercents(uint256 t, uint256 fp, uint256 sp, uint256 tp) external onlyOwner {
        require(isValidType[t], "bad type");
        _checkSplit(fp, sp, tp);
        firstPct[t] = fp;
        secondPct[t] = sp;
        thirdPct[t] = tp;
        _resyncIfEmpty(t);
    }

    function setPrizeShare(uint256 t, uint256 v) external onlyPricer {
        require(isValidType[t], "bad type");
        require(v > 0, "zero share");
        _checkPrice(_key("share", t), prizeShare[t], v);
        prizeShare[t] = v;
        _resyncIfEmpty(t);
    }

    function setPoints(uint256 t, uint256 v) external onlyOwner {
        require(isValidType[t], "bad type");
        pointsPerPurchase[t] = v;
    }

    function setBoostCount(uint256 v) external onlyOwner {
        boostCount = v;
        for (uint256 i = 0; i < typeList.length; i++) {
            _resyncIfEmpty(typeList[i]);
        }
    }

    function setPricer(address p) external onlyOwner {
        pricer = p;
        emit PricerSet(p);
    }

    /// @notice Step 1 of moving ownership; the new owner must call acceptOwnership.
    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0), "zero address");
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        require(msg.sender == pendingOwner, "not pending owner");
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    // ---------------------------------------------------------------- tickets (from the NFT contract)

    function submitTicket(address user, string calldata tokenURI, uint256 lotteryType, bool confirmed)
        external
        payable
        onlyNft
    {
        require(confirmed, "Not confirmed");
        _register(user, msg.value, tokenURI, lotteryType);
    }

    function _register(address user, uint256 amount, string calldata tokenURI, uint256 t) internal {
        require(isValidType[t], "bad type");
        uint256 r = currentRound[t];
        Round storage rd = rounds[t][r];
        require(amount == rd.prizeShare, "wrong prize share");

        Ticket[] storage arr = roundTickets[t][r];
        require(arr.length < rd.capacity, "round full");
        arr.push(Ticket(user, amount, tokenURI));
        rd.totalPrize += amount;
        purchaseCount[user][t] += 1;
        emit TicketReceived(t, r, user, arr.length, amount, tokenURI);

        if (arr.length == rd.capacity) {
            _close(t, r);
        }
    }

    /// @dev Commit to a drand round that does not exist yet, then open the next round at once.
    function _close(uint256 t, uint256 r) internal {
        Round storage rd = rounds[t][r];
        DrawInfo storage di = drawInfo[t][r];
        di.closed = true;
        di.closedAt = block.timestamp;
        di.drandRound = uint64(drandRoundAt(block.timestamp) + DRAND_DELAY_ROUNDS);
        rd.ticketCount = roundTickets[t][r].length;
        emit RoundClosed(t, r, di.drandRound, rd.totalPrize);
        _startRound(t, r + 1);
    }

    // ---------------------------------------------------------------- drand

    /// @notice drand round that is current at unix time `ts` (round 1 starts at genesis).
    function drandRoundAt(uint256 ts) public view returns (uint256) {
        if (ts < DRAND_GENESIS) return 1;
        return (ts - DRAND_GENESIS) / DRAND_PERIOD + 1;
    }

    /// @notice Unix time at which drand publishes `round`.
    function drandRoundTime(uint256 round) public view returns (uint256) {
        return DRAND_GENESIS + (round - 1) * DRAND_PERIOD;
    }

    function drandPublicKey() external view returns (uint256[4] memory) {
        return [PK0, PK1, PK2, PK3];
    }

    /**
     * @notice Finalize a closed round with the drand beacon of its committed round.
     *         Permissionless; the only accepted input is the unique valid drand signature.
     */
    function finalizeDraw(uint256 t, uint256 r, uint256[2] calldata signature) external {
        DrawInfo storage di = drawInfo[t][r];
        Round storage rd = rounds[t][r];
        require(di.closed, "not closed");
        require(!rd.drawn, "already finalized");
        require(!di.refunded, "refunded");
        // The beacon cannot be used before its scheduled time, so a draw can never be finalized in
        // the same transaction (or block) that closed the round, even if the chain clock lags drand.
        require(block.timestamp >= drandRoundTime(di.drandRound), "beacon not due");
        require(DrandBN254.verify([PK0, PK1, PK2, PK3], [signature[0], signature[1]], di.drandRound), "invalid drand signature");

        bytes32 rand = DrandBN254.randomness([signature[0], signature[1]]);
        di.randomness = rand;
        di.finalizer = msg.sender;
        emit DrawFinalized(t, r, di.drandRound, rand, msg.sender);
        _draw(t, r, keccak256(abi.encodePacked(rand, t, r)));
        _advanceOldest(t);
    }

    /// @notice If a round was never finalized (drand unavailable), anyone can refund it after REFUND_DELAY.
    function refundRound(uint256 t, uint256 r) external {
        DrawInfo storage di = drawInfo[t][r];
        Round storage rd = rounds[t][r];
        require(di.closed && !rd.drawn && !di.refunded, "not refundable");
        require(block.timestamp >= di.closedAt + REFUND_DELAY, "too early");
        di.refunded = true;
        Ticket[] storage arr = roundTickets[t][r];
        uint256 total;
        for (uint256 i = 0; i < arr.length; i++) {
            total += arr[i].amount;
        }
        emit RoundRefunded(t, r, total);
        _advanceOldest(t);
        for (uint256 i = 0; i < arr.length; i++) {
            _pay(arr[i].user, arr[i].amount);
        }
    }

    function _advanceOldest(uint256 t) internal {
        uint256 i = oldestOpenDraw[t];
        uint256 cur = currentRound[t];
        while (i < cur && (rounds[t][i].drawn || drawInfo[t][i].refunded)) {
            i++;
        }
        oldestOpenDraw[t] = i;
    }

    // ---------------------------------------------------------------- selection & payout

    function _draw(uint256 t, uint256 r, bytes32 seed) internal {
        Ticket[] storage arr = roundTickets[t][r];
        Round storage round = rounds[t][r];
        uint256 count = arr.length;
        uint256 fc = round.firstCount;
        uint256 sc = round.secondCount;
        uint256 tc = round.thirdCount;
        uint256 totalPrize = round.totalPrize;

        uint256[] memory order = selectWinners(seed, count, fc + sc + tc, round.boostCount);

        uint256 firstEach = fc > 0 ? (totalPrize * round.firstPct) / 100 / fc : 0;
        uint256 secondEach = sc > 0 ? (totalPrize * round.secondPct) / 100 / sc : 0;
        uint256 thirdEach = tc > 0 ? (totalPrize * round.thirdPct) / 100 / tc : 0;

        uint256 off = 0;
        for (uint256 i = 0; i < fc; i++) {
            address a = arr[order[off++]].user;
            round.firstWinners.push(a);
            prizeOf[t][r][a] += firstEach;
        }
        for (uint256 i = 0; i < sc; i++) {
            address a = arr[order[off++]].user;
            round.secondWinners.push(a);
            prizeOf[t][r][a] += secondEach;
        }
        for (uint256 i = 0; i < tc; i++) {
            address a = arr[order[off++]].user;
            round.thirdWinners.push(a);
            prizeOf[t][r][a] += thirdEach;
        }

        // integer-rounding residue goes to the first-placed recipient so nothing stays locked
        uint256 dust = totalPrize - (firstEach * fc + secondEach * sc + thirdEach * tc);
        address bonus = fc > 0 ? round.firstWinners[0] : (sc > 0 ? round.secondWinners[0] : (tc > 0 ? round.thirdWinners[0] : address(0)));
        if (dust > 0 && bonus != address(0)) {
            prizeOf[t][r][bonus] += dust;
        }

        round.drawn = true;
        round.drawnAt = block.timestamp;
        round.firstPrizeEach = firstEach;
        round.secondPrizeEach = secondEach;
        round.thirdPrizeEach = thirdEach;

        emit RoundDrawn(t, r, round.firstWinners, firstEach, round.secondWinners, secondEach, round.thirdWinners, thirdEach, totalPrize);

        for (uint256 i = 0; i < round.firstWinners.length; i++) _pay(round.firstWinners[i], firstEach);
        for (uint256 i = 0; i < round.secondWinners.length; i++) _pay(round.secondWinners[i], secondEach);
        for (uint256 i = 0; i < round.thirdWinners.length; i++) _pay(round.thirdWinners[i], thirdEach);
        if (dust > 0 && bonus != address(0)) _pay(bonus, dust);
    }

    /**
     * @notice Deterministic weighted selection from `seed` (public so anyone can recompute results).
     *         The first `boostN` tickets have two entries; once a ticket wins, all its entries are
     *         removed so a ticket wins at most once.
     * @return order ticket indexes of the winners (first, then second, then third group)
     */
    function selectWinners(bytes32 seed, uint256 count, uint256 totalWinners, uint256 boostN_)
        public
        pure
        returns (uint256[] memory order)
    {
        require(totalWinners <= count, "too many winners");
        uint256 boostN = boostN_ < count ? boostN_ : count;
        uint256 poolLen = count + boostN * (BOOST_MULTIPLIER - 1);
        uint256[] memory pool = new uint256[](poolLen);
        uint256 p = 0;
        for (uint256 i = 0; i < count; i++) {
            uint256 weight = i < boostN ? BOOST_MULTIPLIER : 1;
            for (uint256 w = 0; w < weight; w++) {
                pool[p++] = i;
            }
        }

        order = new uint256[](totalWinners);
        uint256 len = poolLen;
        for (uint256 wi = 0; wi < totalWinners; wi++) {
            uint256 pick = uint256(keccak256(abi.encodePacked(seed, wi))) % len;
            uint256 win = pool[pick];
            order[wi] = win;
            pool[pick] = pool[len - 1];
            len--;
            uint256 k = 0;
            while (k < len) {
                if (pool[k] == win) {
                    pool[k] = pool[len - 1];
                    len--;
                } else {
                    k++;
                }
            }
        }
    }

    function _pay(address to, uint256 amount) internal {
        if (amount == 0) return;
        (bool ok, ) = payable(to).call{value: amount, gas: 30000}("");
        if (!ok) {
            pendingWithdrawals[to] += amount;
            emit PaymentDeferred(to, amount);
        }
    }

    /// @notice Collect a payment that could not be delivered directly (e.g. to a contract wallet).
    function claim() external {
        uint256 amt = pendingWithdrawals[msg.sender];
        require(amt > 0, "nothing to claim");
        pendingWithdrawals[msg.sender] = 0;
        (bool ok, ) = payable(msg.sender).call{value: amt}("");
        require(ok, "transfer failed");
    }

    // ---------------------------------------------------------------- views

    function getCurrentRound(uint256 t) external view returns (uint256) {
        return currentRound[t];
    }

    function getNextPosition(uint256 t) external view returns (uint256) {
        return roundTickets[t][currentRound[t]].length + 1;
    }

    function getCurrentPrizeShare(uint256 t) external view returns (uint256) {
        return rounds[t][currentRound[t]].prizeShare;
    }

    function getRoundTicketCount(uint256 t, uint256 r) external view returns (uint256) {
        return roundTickets[t][r].length;
    }

    function getRound(uint256 t, uint256 r) external view returns (Round memory) {
        return rounds[t][r];
    }

    function getRoundTickets(uint256 t, uint256 r) external view returns (Ticket[] memory) {
        return roundTickets[t][r];
    }

    function getRoundWinners(uint256 t, uint256 r)
        external
        view
        returns (address[] memory first, address[] memory second, address[] memory third)
    {
        Round storage rd = rounds[t][r];
        return (rd.firstWinners, rd.secondWinners, rd.thirdWinners);
    }

    /// @notice Closed rounds of a type still waiting for their drand beacon (for keepers and the app).
    function getPendingDraws(uint256 t) external view returns (uint256[] memory roundIds, uint64[] memory drandRounds) {
        uint256 from = oldestOpenDraw[t];
        uint256 cur = currentRound[t];
        uint256 n;
        for (uint256 i = from; i < cur; i++) {
            if (drawInfo[t][i].closed && !rounds[t][i].drawn && !drawInfo[t][i].refunded) n++;
        }
        roundIds = new uint256[](n);
        drandRounds = new uint64[](n);
        uint256 k;
        for (uint256 i = from; i < cur; i++) {
            if (drawInfo[t][i].closed && !rounds[t][i].drawn && !drawInfo[t][i].refunded) {
                roundIds[k] = i;
                drandRounds[k] = drawInfo[t][i].drandRound;
                k++;
            }
        }
    }

    function getTypes() external view returns (uint256[] memory) {
        return typeList;
    }

    function getBalance() external view returns (uint256) {
        return address(this).balance;
    }

    function getNftPoints(address user) external view returns (uint256 total) {
        for (uint256 i = 0; i < typeList.length; i++) {
            uint256 t = typeList[i];
            total += purchaseCount[user][t] * pointsPerPurchase[t];
        }
    }
}
