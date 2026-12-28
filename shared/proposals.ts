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
  /** Optional structured field-patch data for editor-draft review & apply. */
  field?: string;
  before?: string;
  after?: string;
  /** Entry locale bound at proposal creation time for translatable draft fields. */
  locale?: string;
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
  /** Legacy IDs must not be imported again when a decision leaves the recent history. */
  legacyIds?: string[];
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
    (value.entryId === undefined || typeof value.entryId === "string") &&
    (value.field === undefined || typeof value.field === "string") &&
    (value.before === undefined || typeof value.before === "string") &&
    (value.after === undefined || typeof value.after === "string") &&
    (value.locale === undefined || typeof value.locale === "string")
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
  if (record.legacyIds !== undefined &&
      (!Array.isArray(record.legacyIds) || !record.legacyIds.every(id => typeof id === "string"))) {
    return null;
  }
  return { version: 1, pending: record.pending, decisions: record.decisions, legacyIds: record.legacyIds };
}

/**
 * Old editors replace pending_proposals with a bare array. Never write our
 * ledger there. Import once per legacy ID, including submissions made during
 * a rollback. Only a successful ledger write commits the import.
 */
export function reconcileProposals(current: unknown, legacy: unknown): ProposalLedger | null {
  const previous = readProposalLedger(legacy);
  if (!previous) return null;
  const ledger = current == null ? previous : readProposalLedger(current);
  if (!ledger) return null;
  const seen = new Set(ledger.legacyIds);
  const pending = [...ledger.pending];
  const existing = new Set([
    ...pending.filter(isPendingProposal).map(p => p.proposalId),
    ...ledger.decisions.map(d => d.proposal.proposalId),
  ]);
  for (const item of previous.pending) {
    if (!isPendingProposal(item)) continue;
    if (!seen.has(item.proposalId) && !existing.has(item.proposalId)) pending.push(item);
    seen.add(item.proposalId);
  }
  for (const decision of previous.decisions) seen.add(decision.proposal.proposalId);
  return { ...ledger, pending, legacyIds: [...seen] };
}

/** Returns null when the queue is full. */
export function addProposal(
  ledger: ProposalLedger,
  proposal: PendingProposal,
): ProposalLedger | null {
  if (ledger.pending.length >= MAX_PENDING_PROPOSALS) return null;
  return { ...ledger, pending: [...ledger.pending, proposal] };
}

export type ProposalLookupResult =
  | { status: "pending"; proposal: PendingProposal }
  | { status: "decided"; decision: ProposalDecision }
  | { status: "not_found" };

export function lookupProposal(ledger: ProposalLedger, proposalId: string): ProposalLookupResult {
  const pending = ledger.pending.find(
    item => isPendingProposal(item) && item.proposalId === proposalId,
  );
  if (isPendingProposal(pending)) return { status: "pending", proposal: pending };
  const decision = ledger.decisions.find(item => item.proposal.proposalId === proposalId);
  return decision ? { status: "decided", decision } : { status: "not_found" };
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
      ...ledger,
      pending: ledger.pending.filter((_, position) => position !== index),
      decisions: [{ proposal, decision, decidedAt, reviewerId }, ...ledger.decisions].slice(
        0,
        MAX_PROPOSAL_DECISIONS,
      ),
    },
  };
}
