// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {MilestoneEscrow} from "../contracts/MilestoneEscrow.sol";
import {MockUSDC} from "../contracts/mocks/MockUSDC.sol";
import {MockWallet} from "../contracts/mocks/MockWallet.sol";
import {EscrowFixture} from "./EscrowFixture.sol";

contract CreateTest is EscrowFixture {
    function test_create_funds_and_records_the_agreement() public {
        MilestoneEscrow.NewAgreement memory terms = _terms();
        vm.expectEmit(address(escrow));
        emit MilestoneEscrow.AgreementCreated(
            1,
            client,
            payee,
            arbiter,
            terms.termsHash,
            REVIEW,
            100,
            terms.milestones
        );
        uint256 id = _create();

        MilestoneEscrow.Agreement memory a = escrow.getAgreement(id);
        assertEq(a.client, client);
        assertEq(a.payee, payee);
        assertEq(a.arbiter, arbiter);
        assertEq(a.openAmount, 1_500 * USDC);
        assertEq(a.feeBps, 100);
        assertEq(a.milestoneCount, 2);
        assertEq(escrow.agreementByTerms(client, terms.termsHash), id);
        assertEq(usdc.balanceOf(address(escrow)), 1_500 * USDC);
    }

    function test_create_with_permit_needs_no_allowance() public {
        vm.prank(client);
        usdc.approve(address(escrow), 0);
        MilestoneEscrow.Permit memory permit = _permit(1_500 * USDC);
        vm.prank(client);
        escrow.createAgreementWithPermit(_terms(), permit);
        assertEq(usdc.balanceOf(address(escrow)), 1_500 * USDC);
        assertEq(usdc.allowance(client, address(escrow)), 0);
    }

    function test_create_survives_a_front_run_permit() public {
        vm.prank(client);
        usdc.approve(address(escrow), 0);
        MilestoneEscrow.Permit memory p = _permit(1_500 * USDC);
        vm.prank(stranger);
        usdc.permit(client, address(escrow), 1_500 * USDC, p.deadline, p.v, p.r, p.s);
        vm.prank(client);
        escrow.createAgreementWithPermit(_terms(), p);
        assertEq(usdc.balanceOf(address(escrow)), 1_500 * USDC);
    }

    function test_create_rejects_a_bad_permit() public {
        vm.prank(client);
        usdc.approve(address(escrow), 0);
        MilestoneEscrow.Permit memory permit = _permit(1_499 * USDC);
        vm.prank(client);
        vm.expectPartialRevert(bytes4(keccak256("ERC20InsufficientAllowance(address,uint256,uint256)")));
        escrow.createAgreementWithPermit(_terms(), permit);
    }

    function test_create_rejects_invalid_parties() public {
        address[3] memory badPayees = [address(0), client, address(escrow)];
        for (uint256 i = 0; i < 3; ++i) {
            MilestoneEscrow.NewAgreement memory terms = _terms();
            terms.payee = badPayees[i];
            _expectCreateRevert(
                terms,
                abi.encodeWithSelector(MilestoneEscrow.InvalidParty.selector, badPayees[i])
            );
        }
        address[3] memory badArbiters = [address(0), client, payee];
        for (uint256 i = 0; i < 3; ++i) {
            MilestoneEscrow.NewAgreement memory terms = _terms();
            terms.arbiter = badArbiters[i];
            _expectCreateRevert(
                terms,
                abi.encodeWithSelector(MilestoneEscrow.InvalidParty.selector, badArbiters[i])
            );
        }
    }

    function test_create_rejects_terms_out_of_range() public {
        MilestoneEscrow.NewAgreement memory terms = _terms();
        terms.termsHash = bytes32(0);
        _expectCreateRevert(terms, abi.encodeWithSelector(MilestoneEscrow.InvalidTermsHash.selector));

        uint32[2] memory windows = [uint32(1 days - 1), uint32(30 days + 1)];
        for (uint256 i = 0; i < 2; ++i) {
            terms = _terms();
            terms.reviewWindow = windows[i];
            _expectCreateRevert(
                terms,
                abi.encodeWithSelector(MilestoneEscrow.InvalidReviewWindow.selector, windows[i])
            );
        }

        uint256[2] memory counts = [uint256(0), 21];
        for (uint256 i = 0; i < 2; ++i) {
            terms = _terms();
            terms.milestones = new MilestoneEscrow.MilestoneTerms[](counts[i]);
            _expectCreateRevert(
                terms,
                abi.encodeWithSelector(MilestoneEscrow.InvalidMilestoneCount.selector, counts[i])
            );
        }

        bytes memory badMilestone = abi.encodeWithSelector(MilestoneEscrow.InvalidMilestone.selector, 1);
        terms = _terms();
        terms.milestones[1].amount = 0;
        _expectCreateRevert(terms, badMilestone);
        terms = _terms();
        terms.milestones[1].startBy = uint40(block.timestamp);
        _expectCreateRevert(terms, badMilestone);
        terms.milestones[1].startBy = uint40(block.timestamp + 730 days + 1);
        _expectCreateRevert(terms, badMilestone);
    }

    function test_same_terms_fund_only_once() public {
        uint256 id = _create();
        _expectCreateRevert(
            _terms(),
            abi.encodeWithSelector(MilestoneEscrow.TermsAlreadyFunded.selector, id)
        );
    }

    function test_fee_is_fixed_at_creation_and_capped_by_the_client() public {
        uint256 id = _create();
        vm.prank(owner);
        escrow.setProtocolFee(150);

        MilestoneEscrow.NewAgreement memory terms = _terms();
        terms.termsHash = keccak256("other");
        _expectCreateRevert(terms, abi.encodeWithSelector(MilestoneEscrow.FeeTooHigh.selector, 150, 100));

        vm.prank(client);
        escrow.releaseMilestone(id, 0);
        assertEq(escrow.accruedFees(), 10 * USDC);
    }

    function test_rejects_tokens_it_cannot_account_for() public {
        ERC20 eighteen = new PlainToken();
        vm.expectRevert(MilestoneEscrow.UnsupportedToken.selector);
        new MilestoneEscrow(eighteen, owner, 0);

        TaxedToken taxed = new TaxedToken();
        MilestoneEscrow other = new MilestoneEscrow(taxed, owner, 100);
        taxed.mint(client, 10_000 * USDC);
        vm.startPrank(client);
        taxed.approve(address(other), type(uint256).max);
        vm.expectRevert(MilestoneEscrow.UnsupportedToken.selector);
        other.createAgreement(_terms());
    }

    function _expectCreateRevert(MilestoneEscrow.NewAgreement memory terms, bytes memory reason) private {
        vm.prank(client);
        vm.expectRevert(reason);
        escrow.createAgreement(terms);
    }

    function _permit(uint256 value) private view returns (MilestoneEscrow.Permit memory permit) {
        permit.deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(
            abi.encode(
                keccak256(
                    "Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"
                ),
                client,
                address(escrow),
                value,
                usdc.nonces(client),
                permit.deadline
            )
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", usdc.DOMAIN_SEPARATOR(), structHash));
        (permit.v, permit.r, permit.s) = vm.sign(clientKey, digest);
    }
}

contract MilestoneTest is EscrowFixture {
    uint256 private id;

    function setUp() public override {
        super.setUp();
        id = _create();
    }

    function test_deliver_and_release_pays_the_payee_minus_the_fee() public {
        vm.expectEmit(address(escrow));
        emit MilestoneEscrow.MilestoneStarted(id, 0);
        _start(id, 0);

        vm.expectEmit(address(escrow));
        emit MilestoneEscrow.MilestoneDelivered(id, 0, block.timestamp + REVIEW);
        vm.prank(payee);
        escrow.deliverMilestone(id, 0);

        vm.expectEmit(address(escrow));
        emit MilestoneEscrow.MilestoneReleased(id, 0, client, 990 * USDC, 10 * USDC);
        vm.prank(client);
        escrow.releaseMilestone(id, 0);

        vm.expectEmit(address(escrow));
        emit MilestoneEscrow.Withdrawn(payee, 990 * USDC);
        vm.prank(payee);
        escrow.withdraw();
        assertEq(usdc.balanceOf(payee), 990 * USDC);
        assertEq(escrow.getAgreement(id).openAmount, 500 * USDC);
    }

    function test_client_may_release_before_delivery() public {
        vm.prank(client);
        escrow.releaseMilestone(id, 0);
        _start(id, 1);
        vm.prank(client);
        escrow.releaseMilestone(id, 1);
        assertEq(escrow.credits(payee), 1_485 * USDC);
    }

    function test_start_closes_exactly_when_the_refund_opens() public {
        vm.warp(startBy);
        vm.prank(client);
        vm.expectRevert(abi.encodeWithSelector(MilestoneEscrow.StartDeadlineOpen.selector, startBy));
        escrow.refundMilestone(id, 0);
        _start(id, 0);

        vm.warp(startBy + 1);
        vm.prank(payee);
        vm.expectRevert(abi.encodeWithSelector(MilestoneEscrow.StartDeadlinePassed.selector, startBy));
        escrow.startMilestone(id, 1);

        vm.expectEmit(address(escrow));
        emit MilestoneEscrow.MilestoneRefunded(id, 1, 500 * USDC);
        vm.prank(client);
        escrow.refundMilestone(id, 1);
        assertEq(escrow.credits(client), 500 * USDC);
        assertEq(escrow.accruedFees(), 0);
    }

    function test_dispute_closes_exactly_when_the_claim_opens() public {
        _deliver(id, 0);
        uint256 reviewEndsAt = block.timestamp + REVIEW;

        vm.warp(reviewEndsAt);
        vm.prank(payee);
        vm.expectRevert(abi.encodeWithSelector(MilestoneEscrow.ReviewWindowOpen.selector, reviewEndsAt));
        escrow.claimMilestone(id, 0);

        vm.warp(reviewEndsAt + 1);
        vm.prank(client);
        vm.expectRevert(abi.encodeWithSelector(MilestoneEscrow.ReviewWindowClosed.selector, reviewEndsAt));
        escrow.openDispute(id, 0);

        vm.expectEmit(address(escrow));
        emit MilestoneEscrow.MilestoneReleased(id, 0, payee, 990 * USDC, 10 * USDC);
        vm.prank(payee);
        escrow.claimMilestone(id, 0);
    }

    function test_dispute_freezes_one_milestone_and_the_arbiter_splits_it() public {
        _deliver(id, 0);
        vm.expectEmit(address(escrow));
        emit MilestoneEscrow.DisputeOpened(id, 0, client, block.timestamp + 45 days);
        vm.prank(client);
        escrow.openDispute(id, 0);

        vm.prank(client);
        vm.expectRevert(_wrongState(MilestoneEscrow.State.Disputed));
        escrow.releaseMilestone(id, 0);

        vm.prank(client);
        escrow.releaseMilestone(id, 1);

        vm.prank(arbiter);
        vm.expectRevert(
            abi.encodeWithSelector(MilestoneEscrow.AmountTooHigh.selector, 1_000 * USDC + 1, 1_000 * USDC)
        );
        escrow.resolveDispute(id, 0, 1_000 * USDC + 1);

        vm.expectEmit(address(escrow));
        emit MilestoneEscrow.DisputeResolved(id, 0, arbiter, 693 * USDC, 300 * USDC, 7 * USDC);
        vm.prank(arbiter);
        escrow.resolveDispute(id, 0, 700 * USDC);
        assertEq(escrow.credits(client), 300 * USDC);
        assertEq(escrow.credits(payee), (693 + 495) * USDC);
    }

    function test_payee_can_dispute_and_a_silent_arbiter_means_an_even_split() public {
        _start(id, 0);
        vm.prank(payee);
        escrow.openDispute(id, 0);
        uint256 deadline = block.timestamp + 45 days;

        vm.warp(deadline);
        vm.prank(payee);
        vm.expectRevert(abi.encodeWithSelector(MilestoneEscrow.ArbiterStillHasTime.selector, deadline));
        escrow.settleStaleDispute(id, 0);

        vm.warp(deadline + 1);
        vm.prank(payee);
        escrow.settleStaleDispute(id, 0);
        assertEq(escrow.credits(client), 500 * USDC);
        assertEq(escrow.credits(payee), 495 * USDC);
    }

    function test_each_action_belongs_to_one_role() public {
        _deliver(id, 0);
        bytes[7] memory calls = [
            abi.encodeCall(escrow.startMilestone, (id, 1)),
            abi.encodeCall(escrow.deliverMilestone, (id, 0)),
            abi.encodeCall(escrow.claimMilestone, (id, 0)),
            abi.encodeCall(escrow.releaseMilestone, (id, 0)),
            abi.encodeCall(escrow.refundMilestone, (id, 1)),
            abi.encodeCall(escrow.resolveDispute, (id, 0, 1)),
            abi.encodeCall(escrow.settleStaleDispute, (id, 0))
        ];
        address[7] memory wrongCaller = [client, client, client, payee, payee, client, arbiter];
        for (uint256 i = 0; i < calls.length; ++i) {
            _expectRevert(wrongCaller[i], calls[i], _notAuthorized(wrongCaller[i]));
            _expectRevert(stranger, calls[i], _notAuthorized(stranger));
        }
        _expectRevert(stranger, abi.encodeCall(escrow.openDispute, (id, 0)), _notAuthorized(stranger));
        _expectRevert(
            stranger,
            abi.encodeCall(escrow.cancelAgreement, (id, 0, 0, "")),
            _notAuthorized(stranger)
        );
        _expectRevert(stranger, abi.encodeCall(escrow.revokeCancelSignature, (id)), _notAuthorized(stranger));
    }

    /// Every action tried in every state it isn't allowed in.
    function test_wrong_state_is_rejected_everywhere() public {
        MilestoneEscrow.State[7] memory states = [
            MilestoneEscrow.State.Funded,
            MilestoneEscrow.State.Started,
            MilestoneEscrow.State.Delivered,
            MilestoneEscrow.State.Disputed,
            MilestoneEscrow.State.Released,
            MilestoneEscrow.State.Refunded,
            MilestoneEscrow.State.Resolved
        ];
        // One row per state: start, deliver, release, claim, refund, dispute, resolve, settle.
        string[7] memory allowed = [
            "x-x-x---",
            "-xx--x--",
            "--xx-x--",
            "------xx",
            "--------",
            "--------",
            "--------"
        ];

        for (uint256 s = 0; s < states.length; ++s) {
            uint256 snapshot = vm.snapshotState();
            _moveTo(states[s]);
            bytes[8] memory calls = [
                abi.encodeCall(escrow.startMilestone, (id, 0)),
                abi.encodeCall(escrow.deliverMilestone, (id, 0)),
                abi.encodeCall(escrow.releaseMilestone, (id, 0)),
                abi.encodeCall(escrow.claimMilestone, (id, 0)),
                abi.encodeCall(escrow.refundMilestone, (id, 0)),
                abi.encodeCall(escrow.openDispute, (id, 0)),
                abi.encodeCall(escrow.resolveDispute, (id, 0, 0)),
                abi.encodeCall(escrow.settleStaleDispute, (id, 0))
            ];
            address[8] memory caller = [payee, payee, client, payee, client, client, arbiter, client];
            for (uint256 c = 0; c < calls.length; ++c) {
                if (bytes(allowed[s])[c] == "-") _expectRevert(caller[c], calls[c], _wrongState(states[s]));
            }
            vm.revertToState(snapshot);
        }
    }

    function test_unknown_milestones_are_rejected() public {
        bytes memory reason = abi.encodeWithSelector(MilestoneEscrow.UnknownMilestone.selector, id, 2);
        _expectRevert(payee, abi.encodeCall(escrow.startMilestone, (id, 2)), reason);
        reason = abi.encodeWithSelector(MilestoneEscrow.UnknownMilestone.selector, 99, 0);
        _expectRevert(client, abi.encodeCall(escrow.releaseMilestone, (99, 0)), reason);
    }

    function testFuzz_split_never_creates_or_loses_a_unit(
        uint96 amount,
        uint256 share,
        uint16 feeBps
    ) public {
        amount = uint96(bound(amount, 1, 1_000_000_000 * USDC));
        share = bound(share, 0, amount);
        vm.prank(owner);
        escrow.setProtocolFee(uint16(bound(feeBps, 0, 200)));
        usdc.mint(client, amount);

        MilestoneEscrow.NewAgreement memory terms = _terms();
        terms.termsHash = keccak256("fuzz");
        terms.maxFeeBps = 200;
        terms.milestones = new MilestoneEscrow.MilestoneTerms[](1);
        terms.milestones[0] = MilestoneEscrow.MilestoneTerms(amount, startBy);
        vm.prank(client);
        uint256 fuzzId = escrow.createAgreement(terms);
        _dispute(fuzzId, 0);
        vm.prank(arbiter);
        escrow.resolveDispute(fuzzId, 0, share);

        assertEq(escrow.credits(payee) + escrow.credits(client) + escrow.accruedFees(), amount);
        assertEq(escrow.credits(client), amount - share);
        assertLe(escrow.accruedFees(), (share * 200) / 10_000);
    }

    function _moveTo(MilestoneEscrow.State state) private {
        if (state == MilestoneEscrow.State.Started) _start(id, 0);
        if (state == MilestoneEscrow.State.Delivered) _deliver(id, 0);
        if (state == MilestoneEscrow.State.Disputed) _dispute(id, 0);
        if (state == MilestoneEscrow.State.Released) {
            vm.prank(client);
            escrow.releaseMilestone(id, 0);
        }
        if (state == MilestoneEscrow.State.Refunded) {
            vm.warp(startBy + 1);
            vm.prank(client);
            escrow.refundMilestone(id, 0);
        }
        if (state == MilestoneEscrow.State.Resolved) {
            _dispute(id, 0);
            vm.prank(arbiter);
            escrow.resolveDispute(id, 0, 0);
        }
        assertEq(uint8(_state(id, 0)), uint8(state));
    }

    function _expectRevert(address caller, bytes memory data, bytes memory reason) private {
        vm.prank(caller);
        (bool ok, bytes memory result) = address(escrow).call(data);
        assertFalse(ok);
        assertEq(result, reason);
    }

    function _wrongState(MilestoneEscrow.State state) private pure returns (bytes memory) {
        return abi.encodeWithSelector(MilestoneEscrow.WrongState.selector, state);
    }

    function _notAuthorized(address caller) private pure returns (bytes memory) {
        return abi.encodeWithSelector(MilestoneEscrow.NotAuthorized.selector, caller);
    }
}

contract CancelTest is EscrowFixture {
    uint256 private id;
    uint256 private deadline;

    function setUp() public override {
        super.setUp();
        id = _create();
        deadline = block.timestamp + 1 days;
    }

    function test_cancel_splits_what_is_still_open() public {
        vm.prank(client);
        escrow.releaseMilestone(id, 0);
        bytes memory signature = _signCancel(payeeKey, id, 200 * USDC, deadline);

        vm.expectEmit(address(escrow));
        emit MilestoneEscrow.AgreementCancelled(id, client, 198 * USDC, 300 * USDC, 2 * USDC);
        vm.prank(client);
        escrow.cancelAgreement(id, 200 * USDC, deadline, signature);

        assertEq(uint8(_state(id, 0)), uint8(MilestoneEscrow.State.Released));
        assertEq(uint8(_state(id, 1)), uint8(MilestoneEscrow.State.Cancelled));
        assertEq(escrow.credits(client), 300 * USDC);

        vm.prank(client);
        vm.expectRevert(abi.encodeWithSelector(MilestoneEscrow.NothingOpen.selector, id));
        escrow.cancelAgreement(id, 0, deadline, signature);
    }

    function test_cancel_also_settles_a_dispute() public {
        _dispute(id, 0);
        bytes memory signature = _signCancel(clientKey, id, 600 * USDC, deadline);
        vm.prank(payee);
        escrow.cancelAgreement(id, 600 * USDC, deadline, signature);
        assertEq(escrow.credits(client), 900 * USDC);
        assertEq(escrow.credits(payee), 594 * USDC);
    }

    /// A payee who signs "refund everything" before starting must not lose work delivered later.
    function test_progress_voids_an_older_signature() public {
        bytes memory signature = _signCancel(payeeKey, id, 0, deadline);
        _deliver(id, 0);
        _expectInvalid(client, 0, signature);
    }

    function test_revoking_voids_a_signature() public {
        bytes memory signature = _signCancel(payeeKey, id, 0, deadline);
        vm.expectEmit(address(escrow));
        emit MilestoneEscrow.CancelSignaturesRevoked(id, payee);
        vm.prank(payee);
        escrow.revokeCancelSignature(id);
        _expectInvalid(client, 0, signature);
    }

    function test_cancel_checks_the_signature() public {
        bytes memory signature = _signCancel(payeeKey, id, 100 * USDC, deadline);
        _expectInvalid(client, 99 * USDC, signature);
        _expectInvalid(payee, 100 * USDC, signature);
        _expectInvalid(client, 100 * USDC, "");

        vm.prank(client);
        vm.expectRevert(
            abi.encodeWithSelector(MilestoneEscrow.AmountTooHigh.selector, 1_500 * USDC + 1, 1_500 * USDC)
        );
        escrow.cancelAgreement(id, 1_500 * USDC + 1, deadline, signature);

        vm.warp(deadline + 1);
        vm.prank(client);
        vm.expectRevert(abi.encodeWithSelector(MilestoneEscrow.SignatureExpired.selector, deadline));
        escrow.cancelAgreement(id, 100 * USDC, deadline, signature);
    }

    function test_a_contract_wallet_can_sign_a_cancellation() public {
        MockWallet wallet = new MockWallet(payee);
        MilestoneEscrow.NewAgreement memory terms = _terms();
        terms.payee = address(wallet);
        terms.termsHash = keccak256("wallet");
        vm.prank(client);
        uint256 walletId = escrow.createAgreement(terms);

        bytes memory forged = _signCancel(clientKey, walletId, 0, deadline);
        vm.prank(client);
        vm.expectRevert(MilestoneEscrow.InvalidSignature.selector);
        escrow.cancelAgreement(walletId, 0, deadline, forged);

        bytes memory signature = _signCancel(payeeKey, walletId, 0, deadline);
        vm.prank(client);
        escrow.cancelAgreement(walletId, 0, deadline, signature);
        assertEq(escrow.credits(client), 1_500 * USDC);
    }

    function _expectInvalid(address caller, uint256 payeeAmount, bytes memory signature) private {
        vm.prank(caller);
        vm.expectRevert(MilestoneEscrow.InvalidSignature.selector);
        escrow.cancelAgreement(id, payeeAmount, deadline, signature);
    }
}

contract PayoutAndAdminTest is EscrowFixture {
    function test_a_blacklisted_payee_does_not_block_the_client() public {
        uint256 id = _create();
        _dispute(id, 0);
        usdc.setBlacklisted(payee, true);
        vm.prank(arbiter);
        escrow.resolveDispute(id, 0, 400 * USDC);

        vm.prank(client);
        escrow.withdraw();

        vm.prank(payee);
        vm.expectRevert("Blacklistable: account is blacklisted");
        escrow.withdraw();
        assertEq(escrow.credits(payee), 396 * USDC);

        usdc.setBlacklisted(payee, false);
        vm.prank(payee);
        escrow.withdraw();
        assertEq(usdc.balanceOf(payee), 396 * USDC);
    }

    function test_nothing_to_withdraw() public {
        vm.prank(stranger);
        vm.expectRevert(MilestoneEscrow.NothingToWithdraw.selector);
        escrow.withdraw();
        vm.prank(owner);
        vm.expectRevert(MilestoneEscrow.NothingToWithdraw.selector);
        escrow.withdrawFees(owner);
    }

    function test_a_token_with_callbacks_cannot_reenter() public {
        CallbackToken token = new CallbackToken();
        escrow = new MilestoneEscrow(token, owner, 0);
        token.mint(client, 10_000 * USDC);
        MilestoneEscrow.NewAgreement memory terms = _terms();
        terms.payee = address(token);
        vm.startPrank(client);
        token.approve(address(escrow), type(uint256).max);
        uint256 id = escrow.createAgreement(terms);
        escrow.releaseMilestone(id, 0);
        vm.stopPrank();

        vm.expectRevert(ReentrancyGuard.ReentrancyGuardReentrantCall.selector);
        token.attack(escrow);
    }

    function test_owner_sets_and_collects_fees() public {
        vm.expectEmit(address(escrow));
        emit MilestoneEscrow.ProtocolFeeChanged(100, 200);
        vm.prank(owner);
        escrow.setProtocolFee(200);

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(MilestoneEscrow.FeeTooHigh.selector, 201, 200));
        escrow.setProtocolFee(201);

        MilestoneEscrow.NewAgreement memory terms = _terms();
        terms.maxFeeBps = 200;
        vm.startPrank(client);
        uint256 id = escrow.createAgreement(terms);
        escrow.releaseMilestone(id, 0);
        vm.stopPrank();

        vm.expectEmit(address(escrow));
        emit MilestoneEscrow.FeesWithdrawn(stranger, 20 * USDC);
        vm.prank(owner);
        escrow.withdrawFees(stranger);
        assertEq(usdc.balanceOf(stranger), 20 * USDC);
        assertEq(usdc.balanceOf(address(escrow)), (980 + 500) * USDC);
    }

    function test_admin_functions_are_owner_only() public {
        bytes[5] memory calls = [
            abi.encodeCall(escrow.setProtocolFee, (0)),
            abi.encodeCall(escrow.withdrawFees, (stranger)),
            abi.encodeCall(escrow.pause, ()),
            abi.encodeCall(escrow.unpause, ()),
            abi.encodeCall(escrow.renounceOwnership, ())
        ];
        for (uint256 i = 0; i < calls.length; ++i) {
            vm.prank(stranger);
            (bool ok, bytes memory result) = address(escrow).call(calls[i]);
            assertFalse(ok);
            assertEq(result, abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        }
        vm.prank(owner);
        vm.expectRevert(MilestoneEscrow.OwnerRequired.selector);
        escrow.renounceOwnership();
    }

    function test_pause_stops_new_agreements_and_nothing_else() public {
        uint256 id = _create();
        _dispute(id, 0);
        vm.prank(owner);
        escrow.pause();

        MilestoneEscrow.NewAgreement memory terms = _terms();
        terms.termsHash = keccak256("paused");
        vm.prank(client);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        escrow.createAgreement(terms);

        vm.prank(arbiter);
        escrow.resolveDispute(id, 0, 500 * USDC);
        vm.warp(startBy + 1);
        vm.startPrank(client);
        escrow.refundMilestone(id, 1);
        escrow.withdraw();
        vm.stopPrank();
        vm.prank(payee);
        escrow.withdraw();

        vm.prank(owner);
        escrow.unpause();
        vm.warp(startBy - 1);
        vm.prank(client);
        escrow.createAgreement(terms);
    }
}

contract PlainToken is ERC20("Eighteen", "E18") {}

contract TaxedToken is MockUSDC {
    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (from != address(0) && to != address(0)) super._update(to, address(0xfee), value / 100);
    }
}

/// Calls back into the escrow while it is being paid, like an ERC-777 would.
contract CallbackToken is MockUSDC {
    MilestoneEscrow private target;

    function attack(MilestoneEscrow escrow) external {
        target = escrow;
        escrow.withdraw();
    }

    function _update(address from, address to, uint256 value) internal override {
        if (address(target) != address(0)) target.withdraw();
        super._update(from, to, value);
    }
}
