# The contract

One contract, one token, many agreements. An agreement is funded in full when it's created, so there is no half-paid state to reason about. Each milestone then moves on its own.

```mermaid
stateDiagram-v2
  [*] --> Funded: create
  Funded --> Started: payee starts
  Funded --> Refunded: client, after startBy
  Started --> Delivered: payee delivers
  Started --> Disputed: either side
  Delivered --> Disputed: either side, inside the review window
  Delivered --> Released: payee claims, after the window
  Funded --> Released: client pays
  Started --> Released: client pays
  Delivered --> Released: client pays
  Disputed --> Resolved: arbiter, or an even split after 45 days
```

Any milestone in the first four states also ends as Cancelled when both sides cancel the agreement.

| Function | Who | From | To | Time limit |
|---|---|---|---|---|
| `startMilestone` | payee | Funded | Started | up to and including `startBy` |
| `refundMilestone` | client | Funded | Refunded | after `startBy` |
| `deliverMilestone` | payee | Started | Delivered | none |
| `releaseMilestone` | client | Funded, Started, Delivered | Released | none |
| `openDispute` | client or payee | Started, Delivered | Disputed | up to the end of the review window |
| `claimMilestone` | payee | Delivered | Released | after the review window |
| `resolveDispute` | arbiter | Disputed | Resolved | none |
| `settleStaleDispute` | client or payee | Disputed | Resolved | 45 days after the dispute opened |
| `cancelAgreement` | either, with the other's signature | all open ones | Cancelled | the signature's deadline |

Start and refund never overlap, and neither do dispute and claim. Each pair shares one timestamp, one side allowed up to it and the other only after. Otherwise a silent client could watch for the payee's claim and slip a dispute in front of it.

## Money rules

The invariant tests hold these after every random step:

- The token balance equals open milestones plus credits plus collected fees, plus anything someone sent by mistake.
- A milestone pays out exactly once.
- What was settled plus what is open equals what was funded.
- Pausing stops new agreements. Every exit still works.

The fee is at most 2%, fixed when the agreement is created, and comes out of the payee's share only. It rounds down, so the odd unit goes to the payee. The client gets the remainder of any split, so nothing is lost to division. The client also signs the highest fee they accept, in case it changes while their transaction waits.

## What can go wrong

**The token takes a cut of transfers.** Funding compares the balance before and after and reverts if they don't add up. USDC has no fee today, but it's upgradeable.

**The issuer freezes an address.** Payouts are credits that each account withdraws for itself, so a frozen payee can't hold up the client. The frozen party's credit waits. They can't send it to a fresh address, which I left out on purpose. If the issuer freezes the escrow itself, everything stops and no code here can help.

**The arbiter is dishonest or gone.** They can only split a disputed milestone between the two sides. They can't pay themselves or touch anything else, but a bad ruling is final, so pick someone both sides trust. If they never answer, either side can force an even split after 45 days. That favours whoever was in the wrong. The alternative was money stuck forever.

**The block time is off.** Validators can shift it by seconds. The shortest window is a day.

**Someone sends USDC straight to the contract.** It stays there. A rescue function would be one more way for the owner to move tokens, and I'd rather not have to argue about it.

**The owner key is stolen.** The thief gets the collected fees, can raise the fee to 2% for new agreements and can pause new ones. Existing agreements are out of reach.

## Gas

Medians from the test suite: about 267,000 to create and fund with two milestones, 88,000 to release, 70,000 for a first withdrawal.
