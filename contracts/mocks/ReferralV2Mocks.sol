// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev Test only: a wallet that refuses ETH sent to it, but can call contracts (e.g. withdraw()).
contract RejectEtherWallet {
    bool public accept;

    function setAccept(bool a) external {
        accept = a;
    }

    function exec(address target, bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = target.call(data);
        require(ok, "exec failed");
        return ret;
    }

    receive() external payable {
        require(accept, "no thanks");
    }
}

interface IReferralV2Dev {
    function withdrawDev(uint256 amount) external;
    function acceptDevWallet() external;
}

/// @dev Test only: a developer wallet that tries to withdraw again while receiving.
contract DevReentrantWallet {
    IReferralV2Dev public target;
    bool public reentered;

    constructor(address t) {
        target = IReferralV2Dev(t);
    }

    function accept() external {
        target.acceptDevWallet();
    }

    function pull(uint256 amount) external {
        target.withdrawDev(amount);
    }

    receive() external payable {
        if (!reentered) {
            reentered = true;
            target.withdrawDev(1); // must revert (nonReentrant), which fails the outer transfer
        }
    }
}
