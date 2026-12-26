--------------------------- MODULE ProposalReview ---------------------------
(*
 * Finite TLA+ safety model of the planned PR #3 proposal review contract
 * (`shared/proposals.ts` + `src/admin.ts`: `updateProposals` / `reviewProposal`).
 *
 * Two devices (`d1`, `d2`) try opposite decisions ("approved" vs "rejected")
 * on the same pending proposal ("p1") via versioned compare-and-set (CAS) on
 * one shared KV ledger (`pending_proposals`). Concurrent queue updates can
 * bump the ledger revision or evict older decisions from the bounded decision
 * history (`MaxDecisions`).
 *
 * Safety properties are checked against independent ghost/history witnesses
 * (`allDecisionsLog` and `successLog`) that observe committed writes
 * and reported outcomes without guiding protocol transitions.
 *)

EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS
  MaxAttempts,     \* Max CAS attempts inside mutateKey (code uses 5; small bound here)
  MaxUserRetries,  \* Max user-level retries per device after conflict/uncertain
  MaxDecisions     \* Bounded recent decisions kept in KV (code uses 20; 1 exercises eviction)

ASSUME
  /\ MaxAttempts \in Nat \ {0}
  /\ MaxUserRetries \in Nat
  /\ MaxDecisions \in Nat \ {0}

Target == "p1"
Other  == "p2"
Extra  == "p3"

Proposals == {Target, Other, Extra}
Devices   == {"d1", "d2"}
Actors    == Devices \cup {"other"}
Verdicts  == {"approved", "rejected"}
Reviewers == {"r1", "r2", "r_other"}

Verdict  == [d \in Devices |-> IF d = "d1" THEN "approved" ELSE "rejected"]
Reviewer == [d \in Devices |-> IF d = "d1" THEN "r1" ELSE "r2"]

DecisionRecords ==
  [proposal : Proposals, verdict : Verdicts, reviewer : Reviewers, actor : Actors]

NoDecision ==
  [proposal |-> "none", verdict |-> "none", reviewer |-> "none", actor |-> "none"]

SuccessRecords ==
  [device : Devices, reviewer : Reviewers, verdict : Verdicts]

Outcomes ==
  { "none",
    "success",
    "already_decided_same",
    "already_decided_other",
    "not_found",
    "conflict",
    "uncertain" }

VARIABLES
  \* Versioned KV store (`pending_proposals` key)
  kvPending,         \* Subset of Proposals currently pending
  kvDecisions,       \* Newest-first sequence of decisions, capped at MaxDecisions
  kvRev,             \* Monotonic CAS revision counter
  extraAdded,        \* Bounds concurrent enqueue of Extra to at most once

  \* Per-device review state (`mutateKey` + `reviewProposal`)
  pc,                \* [Devices -> {"read", "cas", "done"}]
  attempt,           \* [Devices -> 1..MaxAttempts]
  userRetries,       \* [Devices -> 0..MaxUserRetries]
  seenRev,           \* [Devices -> Nat] revision observed on getVersioned
  draftPending,      \* [Devices -> SUBSET Proposals] snapshot-derived next pending
  draftDecisions,    \* [Devices -> Seq(DecisionRecords)] snapshot-derived next decisions
  outcome,           \* [Devices -> Outcomes] last returned reviewProposal result
  observedDecision,  \* [Devices -> DecisionRecords \cup {NoDecision}]

  \* Independent history/witness variables (never read by protocol guards)
  allDecisionsLog,   \* Unbounded newest-first sequence of all durable decision commits
  successLog         \* Sequence of every "success" response ever returned to a device

vars ==
  << kvPending, kvDecisions, kvRev, extraAdded,
     pc, attempt, userRetries, seenRev, draftPending, draftDecisions,
     outcome, observedDecision,
     allDecisionsLog, successLog >>

kvVars      == << kvPending, kvDecisions, kvRev, extraAdded >>
deviceVars  == << pc, attempt, userRetries, seenRev, draftPending, draftDecisions,
                  outcome, observedDecision >>
witnessVars == << allDecisionsLog, successLog >>

Min(a, b) == IF a < b THEN a ELSE b

BoundedPrepend(entry, seq) ==
  LET full == <<entry>> \o seq
  IN SubSeq(full, 1, Min(Len(full), MaxDecisions))

DeviceDecision(d) ==
  [proposal |-> Target, verdict |-> Verdict[d], reviewer |-> Reviewer[d], actor |-> d]

OtherDecision ==
  [proposal |-> Other, verdict |-> "approved", reviewer |-> "r_other", actor |-> "other"]

IndicesFor(seq, p) ==
  { i \in 1..Len(seq) : seq[i].proposal = p }

FirstFor(seq, p) ==
  LET idx == CHOOSE i \in IndicesFor(seq, p) :
               \A j \in IndicesFor(seq, p) : i <= j
  IN seq[idx]

CommitsFor(p) ==
  SelectSeq(allDecisionsLog, LAMBDA e : e.proposal = p)

Init ==
  /\ kvPending        = {Target, Other}
  /\ kvDecisions      = <<>>
  /\ kvRev            = 0
  /\ extraAdded       = FALSE
  /\ pc               = [d \in Devices |-> "read"]
  /\ attempt          = [d \in Devices |-> 1]
  /\ userRetries      = [d \in Devices |-> 0]
  /\ seenRev          = [d \in Devices |-> 0]
  /\ draftPending     = [d \in Devices |-> {}]
  /\ draftDecisions   = [d \in Devices |-> <<>>]
  /\ outcome          = [d \in Devices |-> "none"]
  /\ observedDecision = [d \in Devices |-> NoDecision]
  /\ allDecisionsLog  = <<>>
  /\ successLog       = <<>>

\* Device reads versioned KV while Target is still pending and stages a CAS write.
ReadPending(d) ==
  /\ pc[d] = "read"
  /\ Target \in kvPending
  /\ seenRev'        = [seenRev EXCEPT ![d] = kvRev]
  /\ draftPending'   = [draftPending EXCEPT ![d] = kvPending \ {Target}]
  /\ draftDecisions' = [draftDecisions EXCEPT ![d] = BoundedPrepend(DeviceDecision(d), kvDecisions)]
  /\ pc'             = [pc EXCEPT ![d] = "cas"]
  /\ UNCHANGED << kvVars, attempt, userRetries, outcome, observedDecision, witnessVars >>

\* Device reads versioned KV, sees Target removed and still present in bounded decisions.
ReadAlreadyDecided(d) ==
  /\ pc[d] = "read"
  /\ Target \notin kvPending
  /\ IndicesFor(kvDecisions, Target) # {}
  /\ LET prev == FirstFor(kvDecisions, Target)
         res  == IF prev.verdict = Verdict[d]
                   THEN "already_decided_same"
                   ELSE "already_decided_other"
     IN /\ pc'               = [pc EXCEPT ![d] = "done"]
        /\ outcome'          = [outcome EXCEPT ![d] = res]
        /\ observedDecision' = [observedDecision EXCEPT ![d] = prev]
  /\ UNCHANGED << kvVars, attempt, userRetries, seenRev, draftPending, draftDecisions, witnessVars >>

\* Device reads versioned KV, sees Target absent from both pending and bounded decisions.
ReadNotFound(d) ==
  /\ pc[d] = "read"
  /\ Target \notin kvPending
  /\ IndicesFor(kvDecisions, Target) = {}
  /\ pc'               = [pc EXCEPT ![d] = "done"]
  /\ outcome'          = [outcome EXCEPT ![d] = "not_found"]
  /\ observedDecision' = [observedDecision EXCEPT ![d] = NoDecision]
  /\ UNCHANGED << kvVars, attempt, userRetries, seenRev, draftPending, draftDecisions, witnessVars >>

\* The same durable write can either be acknowledged or lose its response.
CasCommit(d, ack) ==
  /\ pc[d] = "cas"
  /\ seenRev[d] = kvRev
  /\ kvPending'        = draftPending[d]
  /\ kvDecisions'      = draftDecisions[d]
  /\ kvRev'            = kvRev + 1
  /\ allDecisionsLog'  = <<DeviceDecision(d)>> \o allDecisionsLog
  /\ successLog'       = IF ack THEN Append(successLog,
                           [device |-> d, reviewer |-> Reviewer[d], verdict |-> Verdict[d]])
                          ELSE successLog
  /\ pc'               = [pc EXCEPT ![d] = "done"]
  /\ outcome'          = [outcome EXCEPT ![d] = IF ack THEN "success" ELSE "uncertain"]
  /\ observedDecision' = [observedDecision EXCEPT ![d] = NoDecision]
  /\ seenRev'          = [seenRev EXCEPT ![d] = 0]
  /\ draftPending'     = [draftPending EXCEPT ![d] = {}]
  /\ draftDecisions'   = [draftDecisions EXCEPT ![d] = <<>>]
  /\ UNCHANGED << extraAdded, attempt, userRetries >>

\* Storage call fails before applying the write ("uncertain", KV unchanged).
CasFailBeforeApply(d) ==
  /\ pc[d] = "cas"
  /\ pc'               = [pc EXCEPT ![d] = "done"]
  /\ outcome'          = [outcome EXCEPT ![d] = "uncertain"]
  /\ observedDecision' = [observedDecision EXCEPT ![d] = NoDecision]
  /\ seenRev'          = [seenRev EXCEPT ![d] = 0]
  /\ draftPending'     = [draftPending EXCEPT ![d] = {}]
  /\ draftDecisions'   = [draftDecisions EXCEPT ![d] = <<>>]
  /\ UNCHANGED << kvVars, attempt, userRetries, witnessVars >>

\* Stale CAS rejected (`seenRev[d] # kvRev`): retry up to MaxAttempts, else return "conflict".
CasStaleConflict(d) ==
  /\ pc[d] = "cas"
  /\ seenRev[d] # kvRev
  /\ IF attempt[d] < MaxAttempts
       THEN /\ attempt'          = [attempt EXCEPT ![d] = attempt[d] + 1]
            /\ pc'               = [pc EXCEPT ![d] = "read"]
            /\ UNCHANGED << outcome, observedDecision >>
       ELSE /\ pc'               = [pc EXCEPT ![d] = "done"]
            /\ outcome'          = [outcome EXCEPT ![d] = "conflict"]
            /\ observedDecision' = [observedDecision EXCEPT ![d] = NoDecision]
            /\ UNCHANGED attempt
  /\ seenRev'        = [seenRev EXCEPT ![d] = 0]
  /\ draftPending'   = [draftPending EXCEPT ![d] = {}]
  /\ draftDecisions' = [draftDecisions EXCEPT ![d] = <<>>]
  /\ UNCHANGED << kvVars, userRetries, witnessVars >>

\* User retries reviewProposal after a "conflict" or "uncertain" error toast.
UserRetry(d) ==
  /\ pc[d] = "done"
  /\ outcome[d] \in {"conflict", "uncertain"}
  /\ userRetries[d] < MaxUserRetries
  /\ pc'               = [pc EXCEPT ![d] = "read"]
  /\ attempt'          = [attempt EXCEPT ![d] = 1]
  /\ userRetries'      = [userRetries EXCEPT ![d] = userRetries[d] + 1]
  /\ outcome'          = [outcome EXCEPT ![d] = "none"]
  /\ observedDecision' = [observedDecision EXCEPT ![d] = NoDecision]
  /\ UNCHANGED << kvVars, seenRev, draftPending, draftDecisions, witnessVars >>

\* Concurrent reviewer decides another proposal, bumping kvRev and potentially evicting Target's decision.
OtherDecide ==
  /\ Other \in kvPending
  /\ kvPending'       = kvPending \ {Other}
  /\ kvDecisions'     = BoundedPrepend(OtherDecision, kvDecisions)
  /\ kvRev'           = kvRev + 1
  /\ allDecisionsLog' = <<OtherDecision>> \o allDecisionsLog
  /\ UNCHANGED << extraAdded, deviceVars, successLog >>

\* Concurrent producer enqueues another proposal, bumping kvRev without changing decisions.
OtherEnqueue ==
  /\ ~extraAdded
  /\ kvPending'  = kvPending \cup {Extra}
  /\ kvRev'      = kvRev + 1
  /\ extraAdded' = TRUE
  /\ UNCHANGED << kvDecisions, deviceVars, witnessVars >>

\* Clean terminal stuttering only once both devices have completed.
Terminated ==
  /\ \A d \in Devices : pc[d] = "done"
  /\ UNCHANGED vars

Next ==
  \/ \E d \in Devices :
       \/ ReadPending(d)
       \/ ReadAlreadyDecided(d)
       \/ ReadNotFound(d)
       \/ \E ack \in BOOLEAN : CasCommit(d, ack)
       \/ CasFailBeforeApply(d)
       \/ CasStaleConflict(d)
       \/ UserRetry(d)
  \/ OtherDecide
  \/ OtherEnqueue
  \/ Terminated

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------
\* Safety invariants

TypeOK ==
  /\ kvPending \subseteq Proposals
  /\ kvDecisions \in Seq(DecisionRecords)
  /\ Len(kvDecisions) <= MaxDecisions
  /\ kvRev \in Nat
  /\ extraAdded \in BOOLEAN
  /\ pc \in [Devices -> {"read", "cas", "done"}]
  /\ attempt \in [Devices -> 1..MaxAttempts]
  /\ userRetries \in [Devices -> 0..MaxUserRetries]
  /\ seenRev \in [Devices -> Nat]
  /\ draftPending \in [Devices -> SUBSET Proposals]
  /\ draftDecisions \in [Devices -> Seq(DecisionRecords)]
  /\ outcome \in [Devices -> Outcomes]
  /\ observedDecision \in [Devices -> DecisionRecords \cup {NoDecision}]
  /\ allDecisionsLog \in Seq(DecisionRecords)
  /\ successLog \in Seq(SuccessRecords)

\* At most one durable decision for Target is ever committed across all interleavings.
AtMostOneTargetDecision ==
  Len(CommitsFor(Target)) <= 1

\* Target (and Other) are removed from pending atomically with their unique durable decision,
\* and concurrently enqueued proposals (Extra) are never lost to a stale write.
AtomicDecisionAndRemoval ==
  /\ (Target \in kvPending) <=> (Len(CommitsFor(Target)) = 0)
  /\ (Other \in kvPending)  <=> (Len(CommitsFor(Other)) = 0)
  /\ (Extra \in kvPending)  <=> extraAdded

\* Every durable decision records a valid reviewer and matching actor/verdict.
DurableDecisionHasReviewer ==
  \A i \in 1..Len(allDecisionsLog) :
    LET e == allDecisionsLog[i]
    IN /\ e.reviewer \in Reviewers
       /\ e.verdict \in Verdicts
       /\ (e.proposal = Target =>
             e.actor \in Devices /\ e.reviewer = Reviewer[e.actor] /\ e.verdict = Verdict[e.actor])

\* Stored bounded decisions always match the exact newest prefix of the independent commit log
\* (no stale overwrite, reordering, or verdict flip).
BoundedDecisionsMatchesHistory ==
  kvDecisions = SubSeq(allDecisionsLog, 1, Min(Len(allDecisionsLog), MaxDecisions))

\* No device ever receives a false or duplicate "success"; any "success" matches the unique commit.
NoFalseSuccess ==
  /\ Len(successLog) <= 1
  /\ \A i \in 1..Len(successLog) :
       /\ Len(CommitsFor(Target)) = 1
       /\ successLog[i].device   = CommitsFor(Target)[1].actor
       /\ successLog[i].reviewer = CommitsFor(Target)[1].reviewer
       /\ successLog[i].verdict  = CommitsFor(Target)[1].verdict
  /\ \A d \in Devices :
       outcome[d] = "success" =>
         /\ Len(CommitsFor(Target)) = 1
         /\ CommitsFor(Target)[1].actor   = d
         /\ CommitsFor(Target)[1].verdict = Verdict[d]

\* Observed non-success review outcomes remain faithful to independent durable history.
ObservedOutcomeConsistent ==
  \A d \in Devices :
    /\ (outcome[d] = "already_decided_same" =>
          /\ Len(CommitsFor(Target)) = 1
          /\ observedDecision[d] = CommitsFor(Target)[1]
          /\ CommitsFor(Target)[1].verdict = Verdict[d])
    /\ (outcome[d] = "already_decided_other" =>
          /\ Len(CommitsFor(Target)) = 1
          /\ observedDecision[d] = CommitsFor(Target)[1]
          /\ CommitsFor(Target)[1].verdict # Verdict[d])
    /\ (outcome[d] = "not_found" =>
          /\ Len(CommitsFor(Target)) = 1
          /\ IndicesFor(kvDecisions, Target) = {})

=============================================================================
