# Reviewing one proposal from two devices

Two signed-in reviewers open the same proposal. One approves and the other
rejects. Either device can lose its connection just after a successful save.
The first decision must survive, and a device must never report success for
a write that did not take effect.

[ProposalReview.tla](ProposalReview.tla) models the design in [#3](https://github.com/dinkuskit/pi/pull/3)
in the `proposal_ledger` key. The earlier plugin at `071306e` removed pending
entries without saving a review. The [admin tests](../../tests/admin.test.mjs)
cover imports from its separate `pending_proposals` list and rollback submissions.
It checks the protocol independently of the TypeScript implementation.

Each device reads a revision and prepares a new pending list and recent
history. A matching revision lets it save both together. A stale revision
forces a fresh read or an error. Losing a response leaves the caller uncertain.
A separate history of committed writes and successful responses lets TLC check
reviewer attribution, atomic removal, bounded history, and what a retry reports.

The [configuration](ProposalReview.cfg) bounds each device to two write
attempts and one user retry. Another proposal can be queued and a third can
be reviewed concurrently. Keeping one recent decision forces eviction so
that a retry can find neither a pending proposal nor its decision. The design
in #3 allows five write attempts and retains twenty decisions.

The model covers safety and deadlocks. It assumes valid input and storage
that supports atomic conditional writes. It excludes access checks, migration,
queue capacity, UI rendering, draft execution and eventual progress.

## Run locally

Use Java and the checksum-pinned TLC jar from [CI](../../.github/workflows/ci.yml).
From the repository root, place the verified jar at `.tmp/tla2tools.jar` and run

```sh
java -XX:+UseParallelGC -cp .tmp/tla2tools.jar tlc2.TLC \
  -workers 1 -metadir .tmp/tlc \
  -config docs/tla/ProposalReview.cfg docs/tla/ProposalReview.tla
```
