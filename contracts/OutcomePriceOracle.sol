// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title OutcomePriceOracle
/// @notice Stores the live YES probability (1e6 = 100%) of each market, pushed by off-chain keepers
///         that aggregate Kalshi / Polymarket order books. Also records final resolution.
/// @dev Trust model: keepers are permissioned. Each update is bounded by a max per-update jump
///      (circuit breaker) unless the market is being resolved. Swap for a decentralized oracle
///      (UMA OO, Chainlink Functions, Pyth) before going to production.
contract OutcomePriceOracle is Ownable {
    uint256 public constant PRICE_PRECISION = 1e6;

    struct PriceData {
        uint64 price; // YES price, 0..1e6
        uint64 updatedAt;
        bool resolved;
        bool yesWon;
    }

    mapping(bytes32 => PriceData) internal _prices;
    mapping(address => bool) public isKeeper;

    /// @notice Max change per single update, in price units (1e6 = 100pp). 0 disables the breaker.
    uint64 public maxJump = 350_000; // 35pp — live games do move fast (goals, touchdowns)

    event KeeperSet(address indexed keeper, bool allowed);
    event PriceUpdated(bytes32 indexed marketId, uint64 price, uint64 timestamp);
    event MarketResolved(bytes32 indexed marketId, bool yesWon);
    event MaxJumpSet(uint64 maxJump);

    error NotKeeper();
    error BadPrice();
    error AlreadyResolved();
    error JumpTooLarge(bytes32 marketId, uint64 oldPrice, uint64 newPrice);
    error LengthMismatch();

    constructor(address owner_) Ownable(owner_) {}

    modifier onlyKeeper() {
        if (!isKeeper[msg.sender]) revert NotKeeper();
        _;
    }

    function setKeeper(address keeper, bool allowed) external onlyOwner {
        isKeeper[keeper] = allowed;
        emit KeeperSet(keeper, allowed);
    }

    function setMaxJump(uint64 maxJump_) external onlyOwner {
        maxJump = maxJump_;
        emit MaxJumpSet(maxJump_);
    }

    function pushPrices(bytes32[] calldata ids, uint64[] calldata yesPrices) external onlyKeeper {
        if (ids.length != yesPrices.length) revert LengthMismatch();
        for (uint256 i; i < ids.length; ++i) {
            _push(ids[i], yesPrices[i]);
        }
    }

    function _push(bytes32 id, uint64 p) internal {
        if (p > PRICE_PRECISION) revert BadPrice();
        PriceData storage d = _prices[id];
        if (d.resolved) revert AlreadyResolved();
        if (maxJump != 0 && d.updatedAt != 0) {
            uint64 diff = p > d.price ? p - d.price : d.price - p;
            if (diff > maxJump) revert JumpTooLarge(id, d.price, p);
        }
        d.price = p;
        d.updatedAt = uint64(block.timestamp);
        emit PriceUpdated(id, p, uint64(block.timestamp));
    }

    /// @notice Final settlement. Owner-only so a single compromised keeper cannot settle markets.
    function resolve(bytes32 id, bool yesWon) external onlyOwner {
        PriceData storage d = _prices[id];
        if (d.resolved) revert AlreadyResolved();
        d.resolved = true;
        d.yesWon = yesWon;
        d.price = yesWon ? uint64(PRICE_PRECISION) : 0;
        d.updatedAt = uint64(block.timestamp);
        emit MarketResolved(id, yesWon);
    }

    function getPrice(bytes32 id) external view returns (uint64 price, uint64 updatedAt) {
        PriceData storage d = _prices[id];
        return (d.price, d.updatedAt);
    }

    function getResolution(bytes32 id) external view returns (bool resolved, bool yesWon) {
        PriceData storage d = _prices[id];
        return (d.resolved, d.yesWon);
    }
}
