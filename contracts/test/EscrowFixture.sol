// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {MilestoneEscrow} from "../contracts/MilestoneEscrow.sol";
import {MockUSDC} from "../contracts/mocks/MockUSDC.sol";

abstract contract EscrowFixture is Test {
    uint256 internal constant USDC = 1e6;
    uint32 internal constant REVIEW = 7 days;

    MockUSDC internal usdc;
    MilestoneEscrow internal escrow;

    address internal owner = makeAddr("owner");
    address internal arbiter = makeAddr("arbiter");
    address internal stranger = makeAddr("stranger");
    address internal client;
    address internal payee;
    uint256 internal clientKey;
    uint256 internal payeeKey;
    uint40 internal startBy;

    function setUp() public virtual {
        vm.warp(1_780_000_000);
        (client, clientKey) = makeAddrAndKey("client");
        (payee, payeeKey) = makeAddrAndKey("payee");
        usdc = new MockUSDC();
        escrow = new MilestoneEscrow(usdc, owner, 100);
        startBy = uint40(block.timestamp + 14 days);
        usdc.mint(client, 1_000_000 * USDC);
        vm.prank(client);
        usdc.approve(address(escrow), type(uint256).max);
    }

    /// Two milestones, 1,000 and 500 USDC.
    function _terms() internal view returns (MilestoneEscrow.NewAgreement memory terms) {
        terms.payee = payee;
        terms.arbiter = arbiter;
        terms.termsHash = keccak256("terms");
        terms.reviewWindow = REVIEW;
        terms.maxFeeBps = 100;
        terms.milestones = new MilestoneEscrow.MilestoneTerms[](2);
        terms.milestones[0] = MilestoneEscrow.MilestoneTerms(uint96(1_000 * USDC), startBy);
        terms.milestones[1] = MilestoneEscrow.MilestoneTerms(uint96(500 * USDC), startBy);
    }

    function _create() internal returns (uint256 id) {
        vm.prank(client);
        return escrow.createAgreement(_terms());
    }

    function _start(uint256 id, uint256 index) internal {
        vm.prank(payee);
        escrow.startMilestone(id, index);
    }

    function _deliver(uint256 id, uint256 index) internal {
        _start(id, index);
        vm.prank(payee);
        escrow.deliverMilestone(id, index);
    }

    function _dispute(uint256 id, uint256 index) internal {
        _deliver(id, index);
        vm.prank(client);
        escrow.openDispute(id, index);
    }

    function _state(uint256 id, uint256 index) internal view returns (MilestoneEscrow.State) {
        return escrow.getMilestones(id)[index].state;
    }

    function _signCancel(
        uint256 key,
        uint256 id,
        uint256 payeeAmount,
        uint256 deadline
    ) internal view returns (bytes memory) {
        MilestoneEscrow.Agreement memory a = escrow.getAgreement(id);
        bytes32 digest = escrow.hashMutualCancel(
            id,
            payeeAmount,
            a.openAmount - payeeAmount,
            a.nonce,
            deadline
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }
}
