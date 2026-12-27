// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Permit.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @title Milestone escrow for one 6-decimal stablecoin
/// @notice A client funds up to 20 milestones for one payee. Money leaves a milestone exactly once:
/// released, claimed after silence, refunded, split by the arbiter, or split by both sides together.
/// @dev Payouts are credits that each account withdraws itself, so an address frozen by the token
/// issuer can't block the other side. State table and diagram: docs/contract.md.
contract MilestoneEscrow is Ownable2Step, Pausable, ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20Metadata;

    enum State {
        None,
        Funded,
        Started,
        Delivered,
        Disputed,
        Released,
        Refunded,
        Resolved,
        Cancelled
    }

    struct Agreement {
        address client;
        uint16 feeBps;
        uint32 reviewWindow;
        uint8 milestoneCount;
        /// @dev Goes up with every change to the agreement, so a signed cancellation only fits
        /// the exact situation it was signed in.
        uint32 nonce;
        address payee;
        uint96 openAmount;
        address arbiter;
        bytes32 termsHash;
    }

    struct Milestone {
        uint96 amount;
        uint40 startBy;
        /// @dev End of the review window once delivered, or when the arbiter times out once disputed.
        uint40 actBy;
        State state;
    }

    struct MilestoneTerms {
        uint96 amount;
        uint40 startBy;
    }

    struct NewAgreement {
        address payee;
        address arbiter;
        bytes32 termsHash;
        uint32 reviewWindow;
        uint16 maxFeeBps;
        MilestoneTerms[] milestones;
    }

    struct Permit {
        uint256 deadline;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    uint256 public constant MAX_MILESTONES = 20;
    uint16 public constant MAX_FEE_BPS = 200;
    uint32 public constant MIN_REVIEW_WINDOW = 1 days;
    uint32 public constant MAX_REVIEW_WINDOW = 30 days;
    uint40 public constant MAX_START_DELAY = 730 days;
    uint40 public constant ARBITER_TIMEOUT = 45 days;

    bytes32 private constant MUTUAL_CANCEL_TYPEHASH = keccak256(
        "MutualCancel(uint256 agreementId,uint256 payeeAmount,uint256 clientAmount,uint256 nonce,uint256 deadline)"
    );

    IERC20Metadata public immutable token;

    uint16 public protocolFeeBps;
    uint256 public accruedFees;
    uint256 public agreementCount;

    mapping(address account => uint256) public credits;
    mapping(address client => mapping(bytes32 termsHash => uint256 agreementId)) public agreementByTerms;
    mapping(uint256 agreementId => Agreement) private _agreements;
    mapping(uint256 agreementId => mapping(uint256 index => Milestone)) private _milestones;

    event AgreementCreated(
        uint256 indexed agreementId,
        address indexed client,
        address indexed payee,
        address arbiter,
        bytes32 termsHash,
        uint32 reviewWindow,
        uint16 feeBps,
        MilestoneTerms[] milestones
    );
    event MilestoneStarted(uint256 indexed agreementId, uint256 indexed index);
    event MilestoneDelivered(uint256 indexed agreementId, uint256 indexed index, uint256 reviewEndsAt);
    event MilestoneReleased(
        uint256 indexed agreementId,
        uint256 indexed index,
        address indexed by,
        uint256 payeeAmount,
        uint256 fee
    );
    event MilestoneRefunded(uint256 indexed agreementId, uint256 indexed index, uint256 clientAmount);
    event DisputeOpened(
        uint256 indexed agreementId,
        uint256 indexed index,
        address indexed by,
        uint256 arbiterDeadline
    );
    event DisputeResolved(
        uint256 indexed agreementId,
        uint256 indexed index,
        address indexed by,
        uint256 payeeAmount,
        uint256 clientAmount,
        uint256 fee
    );
    event AgreementCancelled(
        uint256 indexed agreementId,
        address indexed by,
        uint256 payeeAmount,
        uint256 clientAmount,
        uint256 fee
    );
    event CancelSignaturesRevoked(uint256 indexed agreementId, address indexed by);
    event Withdrawn(address indexed account, uint256 amount);
    event ProtocolFeeChanged(uint16 previousBps, uint16 newBps);
    event FeesWithdrawn(address indexed to, uint256 amount);

    error UnsupportedToken();
    error InvalidParty(address account);
    error InvalidTermsHash();
    error TermsAlreadyFunded(uint256 agreementId);
    error InvalidReviewWindow(uint256 window);
    error InvalidMilestoneCount(uint256 count);
    error InvalidMilestone(uint256 index);
    error FeeTooHigh(uint256 feeBps, uint256 maxFeeBps);
    error NotAuthorized(address caller);
    error UnknownMilestone(uint256 agreementId, uint256 index);
    error WrongState(State current);
    error StartDeadlinePassed(uint256 startBy);
    error StartDeadlineOpen(uint256 startBy);
    error ReviewWindowClosed(uint256 reviewEndsAt);
    error ReviewWindowOpen(uint256 reviewEndsAt);
    error ArbiterStillHasTime(uint256 arbiterDeadline);
    error AmountTooHigh(uint256 amount, uint256 available);
    error NothingOpen(uint256 agreementId);
    error SignatureExpired(uint256 deadline);
    error InvalidSignature();
    error NothingToWithdraw();
    error OwnerRequired();

    /// @param token_ The stablecoin. Must have 6 decimals and must not take a fee on transfer.
    /// @param owner_ Sets the fee for new agreements, collects fees and can pause new agreements.
    constructor(
        IERC20Metadata token_,
        address owner_,
        uint16 feeBps
    ) Ownable(owner_) EIP712("MilestoneEscrow", "1") {
        if (token_.decimals() != 6) revert UnsupportedToken();
        token = token_;
        _setProtocolFee(feeBps);
    }

    /// @notice Create and fund an agreement from an existing token allowance.
    function createAgreement(NewAgreement calldata terms) external returns (uint256 agreementId) {
        return _create(terms);
    }

    /// @notice Create and fund an agreement with an EIP-2612 permit for exactly the total.
    function createAgreementWithPermit(
        NewAgreement calldata terms,
        Permit calldata permit
    ) external returns (uint256 agreementId) {
        uint256 total = 0;
        for (uint256 i = 0; i < terms.milestones.length; ++i) total += terms.milestones[i].amount;
        // Anyone can lift the permit out of the mempool and submit it first. That sets the same
        // allowance, so a failed permit is ignored and the transfer below decides.
        try
            IERC20Permit(address(token)).permit(
                msg.sender,
                address(this),
                total,
                permit.deadline,
                permit.v,
                permit.r,
                permit.s
            )
        {} catch {}
        return _create(terms);
    }

    /// @notice Payee takes on a milestone. Until then the client gets it back after `startBy`.
    function startMilestone(uint256 agreementId, uint256 index) external {
        (Agreement storage a, Milestone storage m) = _load(agreementId, index);
        _only(a.payee);
        if (m.state != State.Funded) revert WrongState(m.state);
        if (block.timestamp > m.startBy) revert StartDeadlinePassed(m.startBy);
        m.state = State.Started;
        emit MilestoneStarted(agreementId, index);
    }

    /// @notice Payee hands over a milestone, which starts the client's review window.
    function deliverMilestone(uint256 agreementId, uint256 index) external {
        (Agreement storage a, Milestone storage m) = _load(agreementId, index);
        _only(a.payee);
        if (m.state != State.Started) revert WrongState(m.state);
        m.state = State.Delivered;
        m.actBy = uint40(block.timestamp) + a.reviewWindow;
        emit MilestoneDelivered(agreementId, index, m.actBy);
    }

    /// @notice Client pays a milestone, at any point before it is disputed or settled.
    function releaseMilestone(uint256 agreementId, uint256 index) external {
        (Agreement storage a, Milestone storage m) = _load(agreementId, index);
        _only(a.client);
        if (m.state != State.Funded && m.state != State.Started && m.state != State.Delivered) {
            revert WrongState(m.state);
        }
        _release(agreementId, index, a, m);
    }

    /// @notice Payee takes a delivered milestone after the client let the review window pass.
    function claimMilestone(uint256 agreementId, uint256 index) external {
        (Agreement storage a, Milestone storage m) = _load(agreementId, index);
        _only(a.payee);
        if (m.state != State.Delivered) revert WrongState(m.state);
        if (block.timestamp <= m.actBy) revert ReviewWindowOpen(m.actBy);
        _release(agreementId, index, a, m);
    }

    /// @notice Client takes back a milestone the payee never started.
    function refundMilestone(uint256 agreementId, uint256 index) external {
        (Agreement storage a, Milestone storage m) = _load(agreementId, index);
        _only(a.client);
        if (m.state != State.Funded) revert WrongState(m.state);
        if (block.timestamp <= m.startBy) revert StartDeadlineOpen(m.startBy);
        m.state = State.Refunded;
        a.openAmount -= m.amount;
        credits[a.client] += m.amount;
        emit MilestoneRefunded(agreementId, index, m.amount);
    }

    /// @notice Either side freezes one started or delivered milestone until the arbiter rules.
    function openDispute(uint256 agreementId, uint256 index) external {
        (Agreement storage a, Milestone storage m) = _load(agreementId, index);
        if (msg.sender != a.client && msg.sender != a.payee) revert NotAuthorized(msg.sender);
        if (m.state != State.Started && m.state != State.Delivered) revert WrongState(m.state);
        // Without this a silent client could front-run the payee's claim with a dispute.
        if (m.state == State.Delivered && block.timestamp > m.actBy) revert ReviewWindowClosed(m.actBy);
        m.state = State.Disputed;
        m.actBy = uint40(block.timestamp) + ARBITER_TIMEOUT;
        emit DisputeOpened(agreementId, index, msg.sender, m.actBy);
    }

    /// @notice Arbiter splits a disputed milestone. The client gets what the payee doesn't.
    function resolveDispute(uint256 agreementId, uint256 index, uint256 payeeAmount) external {
        (Agreement storage a, Milestone storage m) = _load(agreementId, index);
        _only(a.arbiter);
        _resolve(agreementId, index, a, m, payeeAmount);
    }

    /// @notice Either side splits a disputed milestone evenly once the arbiter has run out of time.
    function settleStaleDispute(uint256 agreementId, uint256 index) external {
        (Agreement storage a, Milestone storage m) = _load(agreementId, index);
        if (msg.sender != a.client && msg.sender != a.payee) revert NotAuthorized(msg.sender);
        if (m.state == State.Disputed && block.timestamp <= m.actBy) revert ArbiterStillHasTime(m.actBy);
        _resolve(agreementId, index, a, m, m.amount / 2);
    }

    /// @notice End the agreement with the other side's signature over how the open money is split.
    /// @param payeeAmount Share of the open amount for the payee, before the fee.
    function cancelAgreement(
        uint256 agreementId,
        uint256 payeeAmount,
        uint256 deadline,
        bytes calldata signature
    ) external {
        Agreement storage a = _agreements[agreementId];
        address signer;
        if (msg.sender == a.client) signer = a.payee;
        else if (msg.sender == a.payee) signer = a.client;
        else revert NotAuthorized(msg.sender);

        uint256 open = a.openAmount;
        if (open == 0) revert NothingOpen(agreementId);
        if (payeeAmount > open) revert AmountTooHigh(payeeAmount, open);
        if (block.timestamp > deadline) revert SignatureExpired(deadline);

        uint256 clientAmount = open - payeeAmount;
        bytes32 digest = hashMutualCancel(agreementId, payeeAmount, clientAmount, a.nonce++, deadline);
        if (!SignatureChecker.isValidSignatureNowCalldata(signer, digest, signature))
            revert InvalidSignature();

        for (uint256 i = 0; i < a.milestoneCount; ++i) {
            Milestone storage m = _milestones[agreementId][i];
            if (_isOpen(m.state)) m.state = State.Cancelled;
        }
        a.openAmount = 0;
        (uint256 net, uint256 fee) = _credit(a, payeeAmount, clientAmount);
        emit AgreementCancelled(agreementId, msg.sender, net, clientAmount, fee);
    }

    /// @notice Void every cancellation signed for this agreement so far, by either side.
    function revokeCancelSignature(uint256 agreementId) external {
        Agreement storage a = _agreements[agreementId];
        if (msg.sender != a.client && msg.sender != a.payee) revert NotAuthorized(msg.sender);
        a.nonce++;
        emit CancelSignaturesRevoked(agreementId, msg.sender);
    }

    /// @notice Withdraw everything credited to the caller, to the caller.
    function withdraw() external nonReentrant {
        uint256 amount = credits[msg.sender];
        if (amount == 0) revert NothingToWithdraw();
        credits[msg.sender] = 0;
        emit Withdrawn(msg.sender, amount);
        token.safeTransfer(msg.sender, amount);
    }

    /// @notice Set the fee for agreements created from now on. Existing agreements keep theirs.
    function setProtocolFee(uint16 feeBps) external onlyOwner {
        _setProtocolFee(feeBps);
    }

    /// @notice Send collected fees to `to`.
    function withdrawFees(address to) external onlyOwner nonReentrant {
        uint256 amount = accruedFees;
        if (amount == 0) revert NothingToWithdraw();
        accruedFees = 0;
        emit FeesWithdrawn(to, amount);
        token.safeTransfer(to, amount);
    }

    /// @notice Stop new agreements. Everything on existing ones keeps working.
    function pause() external onlyOwner {
        _pause();
    }

    /// @notice Allow new agreements again.
    function unpause() external onlyOwner {
        _unpause();
    }

    /// @dev Without an owner the collected fees would be stuck.
    function renounceOwnership() public view override onlyOwner {
        revert OwnerRequired();
    }

    /// @notice Terms and open balance of an agreement. All zeros if it doesn't exist.
    function getAgreement(uint256 agreementId) external view returns (Agreement memory) {
        return _agreements[agreementId];
    }

    /// @notice All milestones of an agreement, in order.
    function getMilestones(uint256 agreementId) external view returns (Milestone[] memory list) {
        list = new Milestone[](_agreements[agreementId].milestoneCount);
        for (uint256 i = 0; i < list.length; ++i) list[i] = _milestones[agreementId][i];
    }

    /// @notice The EIP-712 digest the other side signs to agree to a cancellation.
    function hashMutualCancel(
        uint256 agreementId,
        uint256 payeeAmount,
        uint256 clientAmount,
        uint256 nonce,
        uint256 deadline
    ) public view returns (bytes32) {
        return
            _hashTypedDataV4(
                keccak256(
                    abi.encode(
                        MUTUAL_CANCEL_TYPEHASH,
                        agreementId,
                        payeeAmount,
                        clientAmount,
                        nonce,
                        deadline
                    )
                )
            );
    }

    function _create(
        NewAgreement calldata terms
    ) private whenNotPaused nonReentrant returns (uint256 agreementId) {
        address client = msg.sender;
        uint16 feeBps = protocolFeeBps;
        uint256 count = terms.milestones.length;

        if (terms.payee == address(0) || terms.payee == client || terms.payee == address(this)) {
            revert InvalidParty(terms.payee);
        }
        if (terms.arbiter == address(0) || terms.arbiter == client || terms.arbiter == terms.payee) {
            revert InvalidParty(terms.arbiter);
        }
        if (terms.termsHash == bytes32(0)) revert InvalidTermsHash();
        uint256 existing = agreementByTerms[client][terms.termsHash];
        if (existing != 0) revert TermsAlreadyFunded(existing);
        if (terms.reviewWindow < MIN_REVIEW_WINDOW || terms.reviewWindow > MAX_REVIEW_WINDOW) {
            revert InvalidReviewWindow(terms.reviewWindow);
        }
        if (count == 0 || count > MAX_MILESTONES) revert InvalidMilestoneCount(count);
        if (feeBps > terms.maxFeeBps) revert FeeTooHigh(feeBps, terms.maxFeeBps);

        agreementId = ++agreementCount;
        agreementByTerms[client][terms.termsHash] = agreementId;

        uint96 total = 0;
        for (uint256 i = 0; i < count; ++i) {
            MilestoneTerms calldata t = terms.milestones[i];
            if (
                t.amount == 0 || t.startBy <= block.timestamp || t.startBy > block.timestamp + MAX_START_DELAY
            ) {
                revert InvalidMilestone(i);
            }
            total += t.amount;
            _milestones[agreementId][i] = Milestone(t.amount, t.startBy, 0, State.Funded);
        }
        _agreements[agreementId] = Agreement({
            client: client,
            feeBps: feeBps,
            reviewWindow: terms.reviewWindow,
            milestoneCount: uint8(count),
            nonce: 0,
            payee: terms.payee,
            openAmount: total,
            arbiter: terms.arbiter,
            termsHash: terms.termsHash
        });
        emit AgreementCreated(
            agreementId,
            client,
            terms.payee,
            terms.arbiter,
            terms.termsHash,
            terms.reviewWindow,
            feeBps,
            terms.milestones
        );

        uint256 balanceBefore = token.balanceOf(address(this));
        token.safeTransferFrom(client, address(this), total);
        if (token.balanceOf(address(this)) - balanceBefore != total) revert UnsupportedToken();
    }

    function _release(uint256 agreementId, uint256 index, Agreement storage a, Milestone storage m) private {
        m.state = State.Released;
        a.openAmount -= m.amount;
        (uint256 net, uint256 fee) = _credit(a, m.amount, 0);
        emit MilestoneReleased(agreementId, index, msg.sender, net, fee);
    }

    function _resolve(
        uint256 agreementId,
        uint256 index,
        Agreement storage a,
        Milestone storage m,
        uint256 payeeAmount
    ) private {
        if (m.state != State.Disputed) revert WrongState(m.state);
        if (payeeAmount > m.amount) revert AmountTooHigh(payeeAmount, m.amount);
        m.state = State.Resolved;
        a.openAmount -= m.amount;
        uint256 clientAmount = m.amount - payeeAmount;
        (uint256 net, uint256 fee) = _credit(a, payeeAmount, clientAmount);
        emit DisputeResolved(agreementId, index, msg.sender, net, clientAmount, fee);
    }

    /// @dev The fee comes out of the payee's share only and rounds down, in the payee's favour.
    function _credit(
        Agreement storage a,
        uint256 payeeAmount,
        uint256 clientAmount
    ) private returns (uint256 net, uint256 fee) {
        fee = (payeeAmount * a.feeBps) / 10_000;
        net = payeeAmount - fee;
        accruedFees += fee;
        credits[a.payee] += net;
        credits[a.client] += clientAmount;
    }

    function _setProtocolFee(uint16 feeBps) private {
        if (feeBps > MAX_FEE_BPS) revert FeeTooHigh(feeBps, MAX_FEE_BPS);
        emit ProtocolFeeChanged(protocolFeeBps, feeBps);
        protocolFeeBps = feeBps;
    }

    /// @dev Loads a milestone that is about to change, which voids signed cancellations.
    function _load(
        uint256 agreementId,
        uint256 index
    ) private returns (Agreement storage a, Milestone storage m) {
        a = _agreements[agreementId];
        m = _milestones[agreementId][index];
        if (m.state == State.None) revert UnknownMilestone(agreementId, index);
        a.nonce++;
    }

    function _only(address account) private view {
        if (msg.sender != account) revert NotAuthorized(msg.sender);
    }

    function _isOpen(State state) private pure returns (bool) {
        return
            state == State.Funded ||
            state == State.Started ||
            state == State.Delivered ||
            state == State.Disputed;
    }
}
