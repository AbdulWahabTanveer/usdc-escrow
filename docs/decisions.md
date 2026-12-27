# Decisions

## Payouts wait in the contract

Releasing a milestone credits the payee, who withdraws in a second transaction. Paying straight away would be nicer to use. But USDC can blacklist an address, and then every dispute ruling that pays both sides would revert because one of them is frozen. I took the extra transaction.

With a token that can't freeze anyone I'd pay directly and keep the credit only as a fallback.

## A signed cancellation fits one exact situation

My first version had the other side sign the split and the open amount. That has a hole. A payee signs "refund everything" before starting, changes their mind and delivers. The open amount is the same, so the old signature still works and the client takes it all back.

Now every change to an agreement raises its nonce, and the signature covers the nonce. Anything that happens voids what was signed before. Two milestones moving at once will void offers more often than people like, and they'll have to sign again. The API deletes stored offers by the same rule.

## The API prepares, the wallet signs

I could have had the page talk to the contract directly. Preparing calls on the server means one place knows the contract, every call is simulated first, and a revert comes back as `ReviewWindowOpen` instead of a failed transaction the user paid for.

The cost is that people have to trust what the API hands them. So the page checks it: calls may only go to the escrow address it was built with, and a permit has to name that escrow and the amount on screen. It doesn't decode the calldata, so a hacked API could still swap one escrow action for another. Decoding it is what I'd add next.

## Confirmed blocks only

The watcher ignores blocks until they have enough confirmations, so a normal reorg never reaches the database and there's nothing to undo. Users wait a couple of minutes on mainnet for a status change. The page says so while they do.

Showing unconfirmed payments right away is friendlier, but then you need rollback, and you need to decide what to do about a webhook you've already sent. If I needed that I'd use the finalized tag for money and treat everything newer as a hint.

## Webhooks go through an outbox

The status change and the webhook are written in one database transaction, and a separate step sends it. If the process dies in between, the row is still there. Delivery is at least once and can arrive out of order, so merchants should skip a `webhook-id` they've seen and sort by `blockNumber` and `logIndex`.

Headers follow [Standard Webhooks](https://www.standardwebhooks.com), so merchants can use an existing library. Each endpoint's secret is derived from one server key and the endpoint's ID. Nothing secret sits in the database, but losing that key means replacing every endpoint. A message broker would do the queueing better at high volume. At this size it's one more thing to run.
