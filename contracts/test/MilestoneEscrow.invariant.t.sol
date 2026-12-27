// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {MilestoneEscrow} from "../contracts/MilestoneEscrow.sol";
import {MockUSDC} from "../contracts/mocks/MockUSDC.sol";
import {EscrowFixture} from "./EscrowFixture.sol";
import {CommonBase} from "forge-std/Base.sol";
import {StdUtils} from "forge-std/StdUtils.sol";
import {StdCheats} from "forge-std/StdCheats.sol";

/// Random walks over up to eight agreements between two people and an arbiter. The owner changes
/// the fee, pauses, and the token issuer freezes and unfreezes the parties along the way.
contract Handler is CommonBase, StdCheats, StdUtils {
    MilestoneEscrow public immutable escrow;
    MockUSDC public immutable usdc;
    address public immutable owner;
    address public immutable arbiter;
    address[2] public people;
    uint256[2] private keys;

    uint256 public funded;
    uint256 public settled;
    uint256 public withdrawn;
    uint256 public donated;
    mapping(uint256 agreementId => mapping(uint256 index => uint256)) public payouts;
    mapping(bytes32 action => uint256) public calls;

    constructor(MilestoneEscrow escrow_, MockUSDC usdc_, address owner_, address arbiter_) {
        escrow = escrow_;
        usdc = usdc_;
        owner = owner_;
        arbiter = arbiter_;
        (people[0], keys[0]) = makeAddrAndKey("ayesha");
        (people[1], keys[1]) = makeAddrAndKey("bilal");
    }

    function create(uint256 who, uint256 count, uint96 amount, uint32 window) external {
        if (escrow.agreementCount() == 8) return;
        who = bound(who, 0, 1);
        MilestoneEscrow.NewAgreement memory terms;
        terms.payee = people[1 - who];
        terms.arbiter = arbiter;
        terms.termsHash = keccak256(abi.encode(escrow.agreementCount()));
        terms.reviewWindow = uint32(bound(window, 1 days, 30 days));
        terms.maxFeeBps = 200;
        terms.milestones = new MilestoneEscrow.MilestoneTerms[](bound(count, 1, 4));
        uint256 total = 0;
        for (uint256 i = 0; i < terms.milestones.length; ++i) {
            uint96 value = uint96(bound(uint256(keccak256(abi.encode(amount, i))), 1, 50_000e6));
            terms.milestones[i] = MilestoneEscrow.MilestoneTerms(value, uint40(block.timestamp + 10 days));
            total += value;
        }
        if (escrow.paused() || usdc.isBlacklisted(people[who])) return;
        usdc.mint(people[who], total);
        vm.startPrank(people[who]);
        usdc.approve(address(escrow), total);
        escrow.createAgreement(terms);
        vm.stopPrank();
        funded += total;
        calls["create"]++;
    }

    /// Payee side, one step forward: start, deliver, or claim.
    function work(uint256 seed) external {
        (
            uint256 id,
            uint256 i,
            MilestoneEscrow.Agreement memory a,
            MilestoneEscrow.Milestone memory m
        ) = _pick(seed);
        if (id == 0) return;
        vm.startPrank(a.payee);
        if (m.state == MilestoneEscrow.State.Funded && block.timestamp <= m.startBy) {
            escrow.startMilestone(id, i);
        } else if (m.state == MilestoneEscrow.State.Started) {
            escrow.deliverMilestone(id, i);
        } else if (m.state == MilestoneEscrow.State.Delivered && block.timestamp > m.actBy) {
            escrow.claimMilestone(id, i);
            _paid(id, i, m.amount);
            calls["claim"]++;
        }
        vm.stopPrank();
    }

    function release(uint256 seed) external {
        (
            uint256 id,
            uint256 i,
            MilestoneEscrow.Agreement memory a,
            MilestoneEscrow.Milestone memory m
        ) = _pick(seed);
        if (id == 0 || m.state == MilestoneEscrow.State.Disputed || !_open(m.state)) return;
        vm.prank(a.client);
        escrow.releaseMilestone(id, i);
        _paid(id, i, m.amount);
        calls["release"]++;
    }

    function refund(uint256 seed) external {
        (
            uint256 id,
            uint256 i,
            MilestoneEscrow.Agreement memory a,
            MilestoneEscrow.Milestone memory m
        ) = _pick(seed);
        if (id == 0 || m.state != MilestoneEscrow.State.Funded || block.timestamp <= m.startBy) return;
        vm.prank(a.client);
        escrow.refundMilestone(id, i);
        _paid(id, i, m.amount);
        calls["refund"]++;
    }

    function dispute(uint256 seed, bool byClient) external {
        (
            uint256 id,
            uint256 i,
            MilestoneEscrow.Agreement memory a,
            MilestoneEscrow.Milestone memory m
        ) = _pick(seed);
        bool delivered = m.state == MilestoneEscrow.State.Delivered && block.timestamp <= m.actBy;
        if (id == 0 || (m.state != MilestoneEscrow.State.Started && !delivered)) return;
        vm.prank(byClient ? a.client : a.payee);
        escrow.openDispute(id, i);
        calls["dispute"]++;
    }

    function resolve(uint256 seed, uint256 share) external {
        (
            uint256 id,
            uint256 i,
            MilestoneEscrow.Agreement memory a,
            MilestoneEscrow.Milestone memory m
        ) = _pick(seed);
        if (id == 0 || m.state != MilestoneEscrow.State.Disputed) return;
        if (block.timestamp > m.actBy) {
            vm.prank(a.client);
            escrow.settleStaleDispute(id, i);
        } else {
            vm.prank(arbiter);
            escrow.resolveDispute(id, i, bound(share, 0, m.amount));
        }
        _paid(id, i, m.amount);
        calls["resolve"]++;
    }

    function cancel(uint256 seed, uint256 share, bool byClient) external {
        (uint256 id, , MilestoneEscrow.Agreement memory a, ) = _pick(seed);
        if (id == 0 || a.openAmount == 0 || seed % 4 != 0) return;
        share = bound(share, 0, a.openAmount);
        (address caller, address signer) = byClient ? (a.client, a.payee) : (a.payee, a.client);
        bytes32 digest = escrow.hashMutualCancel(id, share, a.openAmount - share, a.nonce, block.timestamp);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signer == people[0] ? keys[0] : keys[1], digest);
        MilestoneEscrow.Milestone[] memory list = escrow.getMilestones(id);
        vm.prank(caller);
        escrow.cancelAgreement(id, share, block.timestamp, abi.encodePacked(r, s, v));
        for (uint256 i = 0; i < list.length; ++i) if (_open(list[i].state)) _paid(id, i, list[i].amount);
        calls["cancel"]++;
    }

    function withdraw(uint256 who) external {
        address account = people[bound(who, 0, 1)];
        uint256 credit = escrow.credits(account);
        if (credit == 0 || usdc.isBlacklisted(account)) return;
        vm.prank(account);
        escrow.withdraw();
        withdrawn += credit;
    }

    function withdrawFees() external {
        uint256 fees = escrow.accruedFees();
        if (fees == 0) return;
        vm.prank(owner);
        escrow.withdrawFees(owner);
        withdrawn += fees;
    }

    function ownerActs(uint16 feeBps, bool paused) external {
        vm.startPrank(owner);
        escrow.setProtocolFee(uint16(bound(feeBps, 0, 200)));
        if (paused && !escrow.paused()) escrow.pause();
        if (!paused && escrow.paused()) escrow.unpause();
        vm.stopPrank();
    }

    function issuerFreezes(uint256 who, bool frozen) external {
        usdc.setBlacklisted(people[bound(who, 0, 1)], frozen);
    }

    function donate(uint96 amount) external {
        usdc.mint(address(escrow), amount);
        donated += amount;
    }

    function wait_(uint256 time) external {
        vm.warp(block.timestamp + bound(time, 1 hours, 20 days));
    }

    function _pick(
        uint256 seed
    )
        private
        view
        returns (
            uint256 id,
            uint256 index,
            MilestoneEscrow.Agreement memory a,
            MilestoneEscrow.Milestone memory m
        )
    {
        uint256 count = escrow.agreementCount();
        if (count == 0) return (0, 0, a, m);
        id = (seed % count) + 1;
        a = escrow.getAgreement(id);
        index = (seed / count) % a.milestoneCount;
        m = escrow.getMilestones(id)[index];
    }

    function _paid(uint256 id, uint256 index, uint256 amount) private {
        payouts[id][index]++;
        settled += amount;
    }

    function _open(MilestoneEscrow.State s) private pure returns (bool) {
        return s != MilestoneEscrow.State.None && s < MilestoneEscrow.State.Released;
    }
}

contract EscrowInvariantTest is EscrowFixture {
    Handler private handler;

    function setUp() public override {
        super.setUp();
        handler = new Handler(escrow, usdc, owner, arbiter);
        targetContract(address(handler));
    }

    function invariant_balance_equals_what_is_owed() public view {
        assertEq(
            usdc.balanceOf(address(escrow)) - handler.donated(),
            _open() + _credits() + escrow.accruedFees()
        );
    }

    function invariant_no_milestone_pays_twice() public view {
        for (uint256 id = 1; id <= escrow.agreementCount(); ++id) {
            MilestoneEscrow.Milestone[] memory list = escrow.getMilestones(id);
            for (uint256 i = 0; i < list.length; ++i) {
                assertEq(handler.payouts(id, i), list[i].state >= MilestoneEscrow.State.Released ? 1 : 0);
            }
        }
    }

    function invariant_paid_never_exceeds_funded() public view {
        assertLe(handler.withdrawn(), handler.funded());
        assertEq(handler.settled() + _open(), handler.funded());
    }

    function invariant_open_amount_matches_the_milestones() public view {
        for (uint256 id = 1; id <= escrow.agreementCount(); ++id) {
            uint256 sum = 0;
            MilestoneEscrow.Milestone[] memory list = escrow.getMilestones(id);
            for (uint256 i = 0; i < list.length; ++i) {
                if (list[i].state < MilestoneEscrow.State.Released) sum += list[i].amount;
            }
            assertEq(escrow.getAgreement(id).openAmount, sum);
        }
    }

    /// Whatever state a run ends in, paused or not, everyone can still get all of it out.
    function afterInvariant() public {
        if (!escrow.paused()) {
            vm.prank(owner);
            escrow.pause();
        }
        for (uint256 id = 1; id <= escrow.agreementCount(); ++id) _finish(id);
        for (uint256 i = 0; i < 2; ++i) {
            address account = handler.people(i);
            usdc.setBlacklisted(account, false);
            if (escrow.credits(account) == 0) continue;
            vm.prank(account);
            escrow.withdraw();
        }
        if (escrow.accruedFees() > 0) {
            vm.prank(owner);
            escrow.withdrawFees(owner);
        }
        assertEq(usdc.balanceOf(address(escrow)), handler.donated());
    }

    function _finish(uint256 id) private {
        MilestoneEscrow.Agreement memory a = escrow.getAgreement(id);
        for (uint256 i = 0; i < a.milestoneCount; ++i) {
            MilestoneEscrow.Milestone memory m = escrow.getMilestones(id)[i];
            if (m.state == MilestoneEscrow.State.Funded) {
                vm.warp(max(block.timestamp, uint256(m.startBy) + 1));
                vm.prank(a.client);
                escrow.refundMilestone(id, i);
            } else if (m.state == MilestoneEscrow.State.Started) {
                vm.prank(a.payee);
                escrow.deliverMilestone(id, i);
                m = escrow.getMilestones(id)[i];
            }
            if (m.state == MilestoneEscrow.State.Delivered) {
                vm.warp(max(block.timestamp, uint256(m.actBy) + 1));
                vm.prank(a.payee);
                escrow.claimMilestone(id, i);
            } else if (m.state == MilestoneEscrow.State.Disputed) {
                vm.warp(max(block.timestamp, uint256(m.actBy) + 1));
                vm.prank(a.payee);
                escrow.settleStaleDispute(id, i);
            }
        }
    }

    function _open() private view returns (uint256 sum) {
        for (uint256 id = 1; id <= escrow.agreementCount(); ++id) sum += escrow.getAgreement(id).openAmount;
    }

    function _credits() private view returns (uint256) {
        return escrow.credits(handler.people(0)) + escrow.credits(handler.people(1));
    }

    function max(uint256 a, uint256 b) private pure returns (uint256) {
        return a > b ? a : b;
    }
}
