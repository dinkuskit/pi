// Trusted server code, outside the Registry sandbox. Construct per request.
// The host supplies site-scoped versioned storage, the authenticated actor,
// project/entry permissions and the installed plugin's authenticated POST.
// No content writer, publisher, provider credential or board is needed here.
import guidance from "./turn-messages.json" with { type: "json" };

const failures = new Set([...Object.values(guidance.failures), guidance.outputLimit, guidance.chooseProvider, guidance.incomplete]);
function unconfirmed() {
  return Object.assign(new Error(guidance.unconfirmed), { status: "unconfirmed" });
}

const legacyKey = "store-home-opener";
const id = (value) => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
function check(ok, message = "Proposal unavailable") {
  if (!ok) throw new Error(message);
}

// Older readers and saved proposals knew only the original HomeOpener.
// Never infer a new block from a heading, position or partial metadata.
export function heroTarget(view) {
  const { blockKey, blockType, blockVersion } = view;
  if (blockKey === undefined && blockType === undefined && blockVersion === undefined) {
    return { blockKey: legacyKey };
  }
  check(id(blockKey) && (blockType === "home_opener" || blockType === "store_hero") && blockVersion === 1);
  return { blockKey, blockType, blockVersion };
}

function selection(store, input) {
  const { v, storeId, owner, kind, id: entry, revision } = input ?? {};
  check(
    v === 1 &&
      storeId === store &&
      owner === "canvas" &&
      kind === "design" &&
      id(entry) &&
      id(revision) &&
      Object.keys(input).length === 6,
  );
  return { v, storeId, owner, kind, id: entry, revision };
}

export function headlineProposals({ storeId, actorId, storage, authorize, open, suggest }) {
  check(id(storeId) && typeof actorId === "string" && actorId.length > 0);
  const ref = (proposalId) => ({ v: 1, owner: "pi", kind: "proposal", storeId, id: proposalId });
  const storageKey = (proposalId) => JSON.stringify([storeId, "headline", proposalId]);

  async function current(action, target, proposalRef, historical = false) {
    const design = selection(storeId, target.design);
    check(target.field === "headline" && id(target.blockKey));
    check((await authorize(action, design, proposalRef)) === true, "Access denied");
    const view = await open(design);
    const block = heroTarget(view);
    const legacy = target.blockKey === legacyKey && target.blockType === undefined && target.blockVersion === undefined;
    check(block.blockKey === target.blockKey && (legacy
      ? block.blockType === undefined || block.blockType === "home_opener"
      : block.blockType !== undefined && block.blockType === target.blockType && block.blockVersion === target.blockVersion));
    const found = selection(storeId, view.resource);
    check(found.id === design.id && found.revision === design.revision && view.headline === target.before);
    check(historical || (!view.historical && view.base === target.base), "Design changed");
  }

  async function read(input, action) {
    const proposalRef = ref(input?.id);
    check(
      id(proposalRef.id) &&
        Object.keys(input).length === 5 &&
        Object.entries(proposalRef).every(([k, v]) => input[k] === v),
    );
    const row = await storage.getVersioned(storageKey(proposalRef.id));
    const item = row?.value;
    check(
      item?.status === "ready" &&
        item.proposalRef.id === proposalRef.id &&
        item.proposalRef.storeId === storeId,
    );
    await current(action, item.target, proposalRef, action === "read");
    return row;
  }

  return {
    async request(input) {
      const design = selection(storeId, input.design);
      const { base, before, field, blockKey, blockType, blockVersion } = input;
      check(
        typeof base === "string" &&
          base.length > 0 &&
          typeof before === "string" &&
          before.trim() &&
          before.length <= 160,
      );
      const target = { design, base, before, field, blockKey };
      if (blockType !== undefined || blockVersion !== undefined) {
        check(blockType !== undefined && blockVersion !== undefined);
        Object.assign(target, { blockType, blockVersion });
      }
      const proposalRef = ref(crypto.randomUUID());
      const rowKey = storageKey(proposalRef.id);
      await current("request", target, proposalRef);
      const reservation = { status: "pending", proposalRef, target, initiator: actorId };
      const reserved = await storage.compareAndSet(rowKey, null, reservation);
      check(reserved.applied);
      try {
        // The response belongs to this invocation. Never consult a shared chat
        // turn, board position, or the bounded list of recent decisions.
        await current("request", target, proposalRef);
        check(typeof suggest === "function", "Connect Pi to request a headline");
        let result;
        try {
          result = await suggest({ requestId: proposalRef.id, before });
        } catch {
          // The route may have run even if its reply never reached the host.
          throw unconfirmed();
        }
        await current("request", target, proposalRef);
        if (result?.requestId !== proposalRef.id || result.actor !== actorId) throw unconfirmed();
        if (result.status === "failed" && failures.has(result.error)) {
          throw Object.assign(new Error(result.error), { status: "failed" });
        }
        if (result.status !== undefined || result.error !== undefined) throw unconfirmed();
        check(
          typeof result.model === "string" &&
            result.model.length > 0 &&
            result.model.length <= 256,
        );
        const headline = result.headline;
        check(
          typeof headline === "string" &&
            headline.trim() === headline &&
            headline &&
            headline.length <= 160 &&
            !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(headline) &&
            headline !== before,
        );
        const value = {
          status: "ready",
          proposalRef,
          target,
          headline,
          review: null,
          attribution: {
            source: "Pi",
            initiator: actorId,
            model: result.model,
            ...(result.responseModel && { responseModel: result.responseModel }),
          },
        };
        check((await storage.compareAndSet(rowKey, reserved.revision, value)).applied);
        return proposalRef;
      } catch (error) {
        // A lost acknowledgement must never erase a successful result.
        await storage.compareAndDelete(rowKey, reserved.revision).catch(() => {});
        throw error;
      }
    },

    async get(input) {
      return structuredClone((await read(input, "read")).value);
    },

    async review(input, decision) {
      check(decision === "approved" || decision === "rejected");
      const { value, revision } = await read(input, "review");
      check(!value.review, "Already reviewed");
      const review = { decision, reviewerId: actorId, decidedAt: new Date().toISOString() };
      const saved = await storage.compareAndSet(storageKey(value.proposalRef.id), revision, {
        ...value,
        review,
      });
      check(saved.applied, "Review changed");
      return review;
    },

    async alternative(input) {
      const { value } = await read(input, "preview");
      check(value.review?.decision === "approved", "Approval required");
      return structuredClone(value);
    },
  };
}
