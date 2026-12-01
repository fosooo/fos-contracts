// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./IFOSPrize.sol";

/**
 * @title PriceGuard — limits on every price the owner (or the pricer wallet) can change
 * @notice Each guarded value (a collection's admin fee or pool share, a referral plan price):
 *          - stays between a floor and a ceiling fixed at deployment;
 *          - moves at most MAX_STEP_BPS of its current value per change;
 *          - changes at most once per PRICE_INTERVAL;
 *          - while the campaign is running, stays within CAMPAIGN_BAND_BPS of its value at the
 *            campaign start (so prices cannot be pushed to drain or inflate the campaign).
 *         The first value set at deployment is not checked against the step or interval.
 */
abstract contract PriceGuard {
    uint256 public constant BPS = 10000;

    IFOSPrize public immutable prize;
    uint256 public immutable MAX_STEP_BPS;
    uint256 public immutable PRICE_INTERVAL;
    uint256 public immutable CAMPAIGN_BAND_BPS;

    struct Guard {
        uint256 floor;
        uint256 ceiling;
        uint256 lastChange;
        uint256 anchor;   // value when the campaign started (set at the first change during it)
        bool anchored;
        bool exists;
    }

    mapping(bytes32 => Guard) public guards;

    event PriceGuardSet(bytes32 indexed key, uint256 floor, uint256 ceiling);
    event PriceChanged(bytes32 indexed key, uint256 oldValue, uint256 newValue);

    struct GuardRules {
        uint256 maxStepBps;
        uint256 interval;
        uint256 campaignBandBps;
    }

    constructor(address prize_, GuardRules memory r) {
        require(prize_ != address(0), "prize");
        require(r.maxStepBps > 0 && r.maxStepBps <= 5000, "step");
        require(r.campaignBandBps > 0 && r.campaignBandBps <= 5000, "band");
        require(r.interval >= 60, "interval");
        prize = IFOSPrize(prize_);
        MAX_STEP_BPS = r.maxStepBps;
        PRICE_INTERVAL = r.interval;
        CAMPAIGN_BAND_BPS = r.campaignBandBps;
    }

    function _initGuard(bytes32 key, uint256 value, uint256 floor, uint256 ceiling) internal {
        require(!guards[key].exists, "guard exists");
        require(floor > 0 && floor <= value && value <= ceiling, "bounds");
        guards[key] = Guard(floor, ceiling, 0, 0, false, true);
        emit PriceGuardSet(key, floor, ceiling);
    }

    function _checkPrice(bytes32 key, uint256 oldValue, uint256 newValue) internal {
        if (newValue == oldValue) return;
        Guard storage g = guards[key];
        require(g.exists, "no guard");
        require(newValue >= g.floor && newValue <= g.ceiling, "outside floor/ceiling");
        require(block.timestamp >= g.lastChange + PRICE_INTERVAL, "too soon");
        uint256 diff = newValue > oldValue ? newValue - oldValue : oldValue - newValue;
        require(diff * BPS <= oldValue * MAX_STEP_BPS, "step too big");
        if (prize.isActive()) {
            if (!g.anchored) {
                g.anchor = oldValue;
                g.anchored = true;
            }
            uint256 away = newValue > g.anchor ? newValue - g.anchor : g.anchor - newValue;
            require(away * BPS <= g.anchor * CAMPAIGN_BAND_BPS, "campaign band");
        }
        g.lastChange = block.timestamp;
        emit PriceChanged(key, oldValue, newValue);
    }

    function _key(string memory kind, uint256 id) internal pure returns (bytes32) {
        return keccak256(abi.encodePacked(kind, id));
    }
}
