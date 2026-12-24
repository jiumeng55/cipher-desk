// SPDX-License-Identifier: BSD-3-Clause-Clear
pragma solidity ^0.8.27;

import {FHE, ebool, euint32, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984Minimal} from "./interfaces/IERC7984Minimal.sol";
import {IERC20Minimal} from "./interfaces/IERC20Minimal.sol";

/**
 * @title CipherDesk — Confidential Block RFQ & Dark Liquidity Desk
 * @notice Built on Zama FHEVM for BNB Chain. Takers sell a fixed public lot of a base ERC-20
 *         asset; Makers submit end-to-end encrypted quotes paid in ERC-7984 confidential tokens.
 *         Quotes are escrowed atomically at submission, and the contract tracks the highest
 *         ACTUAL-escrowed encrypted amount homomorphically via FHE.gt + FHE.select.
 *
 * @dev Privacy architecture (three distinct tiers):
 *      1. Losing quotes: NEVER revealed. Only each maker can decrypt their own escrowed handle.
 *         Losing slots are never marked publicly decryptable and no amounts are ever emitted in events.
 *      2. Clearing price (winning amount): NEVER made publicly decryptable. ACL decrypt rights are
 *         granted exclusively to the two counterparties (Taker + winning Maker).
 *      3. Winner slot index: Revealed only after bidding closes via Zama KMS verifiable public
 *         decryption (FHE.makePubliclyDecryptable + FHE.checkSignatures) so anyone can permissionlessly
 *         trigger settlement and refunds without trusting the Taker or any maker to settle honestly.
 *
 * @dev Economic safety:
 *      - Bids are fully collateralized on-chain at submission (funds pulled into contract escrow
 *        via ERC-7984 confidentialTransferFrom). We compare and settle using the ACTUAL transferred
 *        handle returned by the token, never the requested plaintext. Underfunded quotes therefore
 *        bid only what they actually locked.
 *      - Pull-over-push refunds and checks-effects-interactions + nonReentrant on all token flows.
 */
contract CipherDesk is ZamaBscConfig {
    uint32 public constant MAX_QUOTES_PER_DEAL = 64;
    uint64 public constant MIN_DURATION = 60; // 1 minute minimum window
    uint64 public constant MAX_DURATION = 7 days;

    enum Status {
        None, // 0
        Open, // 1
        AwaitingReveal, // 2
        Resolved, // 3
        Settled, // 4
        Cancelled // 5

    }

    struct Deal {
        address taker;
        address baseToken; // plain ERC-20 lot escrowed by Taker
        address quoteToken; // ERC-7984 confidential token for bids
        uint64 baseAmount; // public lot size in baseToken units
        uint64 closeTime; // unix timestamp when bidding closes
        uint32 quoteCount; // number of active quotes (public metadata)
        Status status;
        address winner; // set at resolveDeal; zero until resolved
        uint32 winnerSlot; // public after resolveDeal
        euint64 bestAmount; // encrypted best amount handle (private to Taker & Winner)
        euint32 bestSlot; // encrypted winner slot index handle
    }

    struct Quote {
        address maker;
        euint64 amount; // actual escrowed encrypted amount handle
        bool refunded; // true once refunded or settled
    }

    uint256 public nextDealId = 1;
    mapping(uint256 => Deal) public deals;
    mapping(uint256 => mapping(uint32 => Quote)) public quotes;
    mapping(uint256 => mapping(address => uint32)) public makerSlot;

    bool private _reentrancyLock;

    event DealCreated(
        uint256 indexed dealId,
        address indexed taker,
        address indexed baseToken,
        address quoteToken,
        uint64 baseAmount,
        uint64 closeTime
    );
    event QuoteSubmitted(uint256 indexed dealId, uint32 indexed slot, address indexed maker);
    event DealClosedForReveal(uint256 indexed dealId, euint32 indexed bestSlotHandle);
    event DealResolved(uint256 indexed dealId, address indexed winner, uint32 slot);
    event DealSettled(uint256 indexed dealId, address indexed taker, address indexed winner);
    event QuoteRefunded(uint256 indexed dealId, uint32 indexed slot, address indexed maker);
    event DealCancelled(uint256 indexed dealId);

    error NotOpen();
    error NotAwaitingReveal();
    error NotResolvedOrSettled();
    error NotResolved();
    error AuctionStillOpen();
    error DealNotStartedClose();
    error SelfBiddingForbidden();
    error AlreadyQuoted();
    error MaxQuotesReached();
    error InvalidCloseTime();
    error InvalidParams();
    error InvalidCalldata();
    error SlotOutOfBounds();
    error NoQuoteForSender();
    error NotWinnerOrAlreadyClaimed();
    error ERC20TransferFailed();
    error ReentrantCall();

    modifier nonReentrant() {
        if (_reentrancyLock) revert ReentrantCall();
        _reentrancyLock = true;
        _;
        _reentrancyLock = false;
    }

    /**
     * @notice Create a confidential RFQ for a fixed lot of `baseToken` priced in `quoteToken` (ERC-7984).
     * @dev Caller must `approve` this contract for at least `baseAmount` of `baseToken` beforehand.
     */
    function createDeal(
        address baseToken,
        address quoteToken,
        uint64 baseAmount,
        uint64 closeTime
    ) external nonReentrant returns (uint256 dealId) {
        if (baseToken == address(0) || quoteToken == address(0) || baseToken == quoteToken) {
            revert InvalidParams();
        }
        if (baseAmount == 0) revert InvalidParams();
        if (closeTime < block.timestamp + MIN_DURATION || closeTime > block.timestamp + MAX_DURATION) {
            revert InvalidCloseTime();
        }

        _safeTransferFromERC20(baseToken, msg.sender, address(this), baseAmount);

        dealId = nextDealId++;
        Deal storage d = deals[dealId];
        d.taker = msg.sender;
        d.baseToken = baseToken;
        d.quoteToken = quoteToken;
        d.baseAmount = baseAmount;
        d.closeTime = closeTime;
        d.status = Status.Open;

        // Initialize encrypted running best to encrypted zero and slot 0 (no winner yet).
        euint64 zeroBest = FHE.asEuint64(0);
        FHE.allowThis(zeroBest);
        d.bestAmount = zeroBest;

        euint32 zeroSlot = FHE.asEuint32(0);
        FHE.allowThis(zeroSlot);
        d.bestSlot = zeroSlot;

        emit DealCreated(dealId, msg.sender, baseToken, quoteToken, baseAmount, closeTime);
    }

    /**
     * @notice Submit an encrypted quote in `quoteToken` for a deal. One quote per maker.
     * @dev Caller must have called `setOperator(address(this), until)` on the ERC-7984 `quoteToken`
     *      beforehand. Funds are escrowed immediately; `confidentialTransferFrom` returns the actual
     *      transferred handle which is used for homomorphic best-quote comparison.
     */
    function submitQuote(
        uint256 dealId,
        externalEuint64 offerInput,
        bytes calldata inputProof
    ) external nonReentrant {
        Deal storage d = deals[dealId];
        if (d.status != Status.Open) revert NotOpen();
        if (block.timestamp >= d.closeTime) revert AuctionStillOpen();
        if (msg.sender == d.taker) revert SelfBiddingForbidden();
        if (makerSlot[dealId][msg.sender] != 0) revert AlreadyQuoted();
        if (d.quoteCount >= MAX_QUOTES_PER_DEAL) revert MaxQuotesReached();

        // 1. Import encrypted input for THIS contract (grants CipherDesk ACL on handle).
        euint64 offer = FHE.fromExternal(offerInput, inputProof);

        // 2. Grant token contract transient ACL to move `offer` into CipherDesk escrow,
        //    and compare/settle using ACTUAL escrowed amount returned by the token.
        FHE.allowTransient(offer, d.quoteToken);
        euint64 escrowed = IERC7984Minimal(d.quoteToken).confidentialTransferFrom(
            msg.sender,
            address(this),
            offer
        );

        // 3. Persist and grant ACL on the new handles this contract owns.
        FHE.allowThis(escrowed);
        FHE.allow(escrowed, msg.sender); // only Maker (and contract) can read own escrowed bid

        uint32 slot = d.quoteCount + 1;
        quotes[dealId][slot] = Quote({maker: msg.sender, amount: escrowed, refunded: false});
        makerSlot[dealId][msg.sender] = slot;
        d.quoteCount = slot;

        // 4. Homomorphic argmax over ciphertexts: no plaintext branch, no plaintext revert.
        ebool isBetter = FHE.gt(escrowed, d.bestAmount);
        euint64 nextBest = FHE.select(isBetter, escrowed, d.bestAmount);
        euint32 nextSlot = FHE.select(isBetter, FHE.asEuint32(slot), d.bestSlot);

        d.bestAmount = nextBest;
        FHE.allowThis(d.bestAmount);

        d.bestSlot = nextSlot;
        FHE.allowThis(d.bestSlot);

        // No amounts in events: only slot and maker address are public metadata.
        emit QuoteSubmitted(dealId, slot, msg.sender);
    }

    /**
     * @notice Close bidding once `closeTime` is reached (anyone), or early by Taker once >=1 quote exists.
     *         Empty deals are cancelled immediately and Taker's escrowed base lot is refunded.
     */
    function closeDeal(uint256 dealId) external nonReentrant {
        Deal storage d = deals[dealId];
        if (d.status != Status.Open) revert NotOpen();

        bool timeReached = block.timestamp >= d.closeTime;
        bool takerEarlyClose = (msg.sender == d.taker && d.quoteCount > 0);
        if (!timeReached && !takerEarlyClose) revert DealNotStartedClose();

        if (d.quoteCount == 0) {
            d.status = Status.Cancelled;
            _safeTransferERC20(d.baseToken, d.taker, d.baseAmount);
            emit DealCancelled(dealId);
            return;
        }

        d.status = Status.AwaitingReveal;
        // ONLY the winner slot index becomes publicly decryptable; bestAmount stays encrypted!
        FHE.makePubliclyDecryptable(d.bestSlot);
        emit DealClosedForReveal(dealId, d.bestSlot);
    }

    /**
     * @notice Submit the KMS-verified public decryption result for the winner slot handle.
     *         @param abiEncodedCleartexts ABI-encoded `uint32` winner slot from public decryption.
     *         @param decryptionProof      Zama KMS decryption proof.
     * @dev Anyone can call with valid KMS proof. Forged cleartexts or replayed proofs revert.
     */
    function resolveDeal(
        uint256 dealId,
        bytes calldata abiEncodedCleartexts,
        bytes calldata decryptionProof
    ) external {
        Deal storage d = deals[dealId];
        if (d.status != Status.AwaitingReveal) revert NotAwaitingReveal();
        if (abiEncodedCleartexts.length != 32) revert InvalidCalldata();

        bytes32[] memory handles = new bytes32[](1);
        handles[0] = euint32.unwrap(d.bestSlot);
        FHE.checkSignatures(handles, abiEncodedCleartexts, decryptionProof);

        uint32 slot = abi.decode(abiEncodedCleartexts, (uint32));
        if (slot < 1 || slot > d.quoteCount) revert SlotOutOfBounds();

        // Effects before any further state transitions.
        d.status = Status.Resolved;
        address w = quotes[dealId][slot].maker;
        d.winner = w;
        d.winnerSlot = slot;

        // ACL grant on clearing price: ONLY Taker and Winner may decrypt it.
        FHE.allow(d.bestAmount, w);
        FHE.allow(d.bestAmount, d.taker);

        // Also grant Taker read access to the winner's exact escrowed handle for UI verification.
        FHE.allow(quotes[dealId][slot].amount, d.taker);

        emit DealResolved(dealId, w, slot);
    }

    /**
     * @notice Atomically settle a resolved deal: pay winner the escrowed base ERC-20 lot and pay
     *         Taker the winner's escrowed encrypted quote tokens. Permissionless (anyone can trigger).
     */
    function settle(uint256 dealId) external nonReentrant {
        Deal storage d = deals[dealId];
        if (d.status != Status.Resolved) revert NotResolved();

        uint32 slot = d.winnerSlot;
        address w = d.winner;
        d.status = Status.Settled;
        Quote storage q = quotes[dealId][slot];
        q.refunded = true; // prevents double-spend via claimRefund

        // 1. Pay Maker (winner) the Taker's escrowed base lot.
        _safeTransferERC20(d.baseToken, w, d.baseAmount);

        // 2. Pay Taker the winner's ACTUAL escrowed encrypted quote amount (no plaintext).
        FHE.allowTransient(q.amount, d.quoteToken);
        euint64 paid = IERC7984Minimal(d.quoteToken).confidentialTransfer(d.taker, q.amount);
        FHE.allow(paid, d.taker);
        FHE.allow(paid, w);

        emit DealSettled(dealId, d.taker, w);
    }

    /**
     * @notice Losing makers pull back their own escrowed confidential funds after deal resolution.
     *         Available once status is Resolved or Settled (funds locked during reveal window).
     */
    function claimRefund(uint256 dealId) external nonReentrant {
        Deal storage d = deals[dealId];
        if (d.status != Status.Resolved && d.status != Status.Settled) revert NotResolvedOrSettled();

        uint32 slot = makerSlot[dealId][msg.sender];
        if (slot == 0) revert NoQuoteForSender();
        Quote storage q = quotes[dealId][slot];
        if (q.refunded || msg.sender == d.winner) revert NotWinnerOrAlreadyClaimed();

        q.refunded = true;
        FHE.allowTransient(q.amount, d.quoteToken);
        euint64 refunded = IERC7984Minimal(d.quoteToken).confidentialTransfer(msg.sender, q.amount);
        FHE.allow(refunded, msg.sender);

        emit QuoteRefunded(dealId, slot, msg.sender);
    }

    /// @notice Taker can cancel an unfilled Open deal at any time to reclaim their base lot.
    function cancelUnfilled(uint256 dealId) external nonReentrant {
        Deal storage d = deals[dealId];
        if (d.status != Status.Open) revert NotOpen();
        if (msg.sender != d.taker) revert InvalidParams();
        if (d.quoteCount != 0) revert InvalidParams();

        d.status = Status.Cancelled;
        _safeTransferERC20(d.baseToken, d.taker, d.baseAmount);
        emit DealCancelled(dealId);
    }

    // ---------------- View helpers (handles only — cleartext requires ACL) ----------------

    function getDeal(
        uint256 dealId
    )
        external
        view
        returns (
            address taker,
            address baseToken,
            address quoteToken,
            uint64 baseAmount,
            uint64 closeTime,
            uint32 quoteCount,
            Status status,
            address winner,
            uint32 winnerSlot,
            euint64 bestAmount,
            euint32 bestSlot
        )
    {
        Deal storage d = deals[dealId];
        return (
            d.taker,
            d.baseToken,
            d.quoteToken,
            d.baseAmount,
            d.closeTime,
            d.quoteCount,
            d.status,
            d.winner,
            d.winnerSlot,
            d.bestAmount,
            d.bestSlot
        );
    }

    function getQuote(
        uint256 dealId,
        uint32 slot
    ) external view returns (address maker, euint64 amount, bool refunded) {
        Quote storage q = quotes[dealId][slot];
        return (q.maker, q.amount, q.refunded);
    }

    function getDealQuoteCount(uint256 dealId) external view returns (uint32) {
        return deals[dealId].quoteCount;
    }

    function getBestAmountHandle(uint256 dealId) external view returns (euint64) {
        return deals[dealId].bestAmount;
    }

    function getBestSlotHandle(uint256 dealId) external view returns (euint32) {
        return deals[dealId].bestSlot;
    }

    // ---------------- Internal helpers ----------------

    function _safeTransferERC20(address token, address to, uint256 value) internal {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(IERC20Minimal.transfer.selector, to, value));
        if (!ok || (data.length > 0 && !abi.decode(data, (bool)))) revert ERC20TransferFailed();
    }

    function _safeTransferFromERC20(address token, address from, address to, uint256 value) internal {
        (bool ok, bytes memory data) = token.call(
            abi.encodeWithSelector(IERC20Minimal.transferFrom.selector, from, to, value)
        );
        if (!ok || (data.length > 0 && !abi.decode(data, (bool)))) revert ERC20TransferFailed();
    }
}
