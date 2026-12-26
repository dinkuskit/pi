/**
 * Proposal review record. Pending proposals and recent decisions share one
 * versioned value, so a decision and its removal from the queue are one write.
 * A decision records a review. It cannot execute a proposal.
 */

/** New proposals are refused at this size. Existing entries are never dropped. */
export const MAX_PENDING_PROPOSALS = 100;
/** Older decisions fall off once this many newer ones exist. */
export const MAX_PROPOSAL_DECISIONS = 20;

export interface PendingProposal {
  proposalId: string;
  model: string;
  collection?: string;
  entryId?: string;
  summary: string;
  targetTool: string;
  createdAt: string;
}

export type ProposalVerdict = "approved" | "rejected";

export interface ProposalDecision {
  proposal: PendingProposal;
  decision: ProposalVerdict;
  decidedAt: string;
  reviewerId: string;
}

export interface ProposalLedger {
  version: 1;
  /** Kept as stored, so entries this version cannot read survive a rewrite. */
  pending: unknown[];
  /** Newest first. */
  decisions: ProposalDecision[];
}

export type DecisionResult =
  | { status: "recorded"; ledger: ProposalLedger }
  | { status: "already_decided"; previous: ProposalDecision }
  | { status: "not_found" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPendingProposal(value: unknown): value is PendingProposal {
  return (
    isRecord(value) &&
    typeof value.proposalId === "string" &&
    typeof value.model === "string" &&
    typeof value.summary === "string" &&
    typeof value.targetTool === "string" &&
    typeof value.createdAt === "string" &&
    (value.collection === undefined || typeof value.collection === "string") &&
    (value.entryId === undefined || typeof value.entryId === "string")
  );
}

function isProposalDecision(value: unknown): value is ProposalDecision {
  return (
    isRecord(value) &&
    isPendingProposal(value.proposal) &&
    (value.decision === "approved" || value.decision === "rejected") &&
    typeof value.reviewerId === "string" &&
    value.reviewerId.length > 0 &&
    typeof value.decidedAt === "string"
  );
}

/**
 * Reads the stored value, including the original bare array of pending
 * proposals. Returns null for an unknown shape so callers do not overwrite it.
 */
export function readProposalLedger(raw: unknown): ProposalLedger | null {
  if (raw === null || raw === undefined) return { version: 1, pending: [], decisions: [] };
  const record = Array.isArray(raw) ? { version: 1, pending: raw, decisions: [] } : raw;
  if (
    !isRecord(record) ||
    record.version !== 1 ||
    !Array.isArray(record.pending) ||
    !Array.isArray(record.decisions) ||
    !record.decisions.every(isProposalDecision)
  ) {
    return null;
  }

  // A legacy timestamp ID may identify two different submissions. A button
  // carries only that ID, so even a retry cannot safely pick one of them.
  const ids = new Set<string>();
  for (const item of [...record.pending, ...record.decisions.map(entry => entry.proposal)]) {
    if (!isRecord(item) || typeof item.proposalId !== "string") continue;
    if (ids.has(item.proposalId)) return null;
    ids.add(item.proposalId);
  }
  return { version: 1, pending: record.pending, decisions: record.decisions };
}

/** Returns null when the queue is full. */
export function addProposal(
  ledger: ProposalLedger,
  proposal: PendingProposal,
): ProposalLedger | null {
  if (ledger.pending.length >= MAX_PENDING_PROPOSALS) return null;
  return { ...ledger, pending: [...ledger.pending, proposal] };
}

export function decideProposal(
  ledger: ProposalLedger,
  proposalId: string,
  decision: ProposalVerdict,
  decidedAt: string,
  reviewerId: string,
): DecisionResult {
  const index = ledger.pending.findIndex(
    item => isPendingProposal(item) && item.proposalId === proposalId,
  );
  const proposal = ledger.pending[index];
  if (!isPendingProposal(proposal)) {
    const previous = ledger.decisions.find(item => item.proposal.proposalId === proposalId);
    return previous ? { status: "already_decided", previous } : { status: "not_found" };
  }
  return {
    status: "recorded",
    ledger: {
      version: 1,
      pending: ledger.pending.filter((_, position) => position !== index),
      decisions: [{ proposal, decision, decidedAt, reviewerId }, ...ledger.decisions].slice(
        0,
        MAX_PROPOSAL_DECISIONS,
      ),
    },
  };
}
