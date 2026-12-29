// Trusted server code, outside the Registry sandbox. Construct per request.
// The host supplies site-scoped versioned storage, the authenticated actor,
// project/entry permissions and the installed plugin's authenticated POST.
// No content writer, publisher, provider credential or board is needed here.
import guidance from "./turn-messages.json" with { type: "json" };
import sectionFields from "./section-fields.json" with { type: "json" };

const failures = new Set([
  ...Object.values(guidance.failures),
  guidance.outputLimit,
  guidance.chooseProvider,
  guidance.collectionMissing,
  guidance.schemaUnavailable,
  guidance.incomplete,
]);
function unconfirmed() {
  return Object.assign(new Error(guidance.unconfirmed), { status: "unconfirmed" });
}

const legacyKey = "store-home-opener";
const id = (value) => typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
// Dedicated host-owned route (distinct from the sandboxed `/_emdash/admin/pi`
// Block Kit page) where the merchant host authenticates the request and invokes
// `homeHeadlines(...).reopen(request.url)` or `headlineProposals(...).reopen(request.url)`.
const PROPOSAL_LINK_PATH = "/_emdash/pi/proposals";
const PROPOSAL_LINK_KEYS = new Set(["store", "entry", "proposal"]);
function check(ok, message = "Proposal unavailable") {
  if (!ok) throw new Error(message);
}

// Stable cross-device link identifying one proposal in the store admin.
// Carries only store, entry, and proposal IDs—never credentials, text, or decisions.
export function formatProposalLink(origin, design, proposalRef) {
  let base;
  try {
    base = new URL(origin);
  } catch {
    throw new Error("Invalid proposal link");
  }
  check(
    base.protocol === "https:" &&
      !base.username &&
      !base.password &&
      !base.search &&
      !base.hash &&
      base.origin === origin,
    "Invalid proposal link",
  );
  check(
    proposalRef?.v === 1 &&
      proposalRef.owner === "pi" &&
      proposalRef.kind === "proposal" &&
      id(proposalRef.storeId) &&
      id(proposalRef.id) &&
      Object.keys(proposalRef).length === 5,
    "Invalid proposal link",
  );
  const selected = selection(proposalRef.storeId, design);
  const url = new URL(PROPOSAL_LINK_PATH, base.origin);
  url.searchParams.set("store", proposalRef.storeId);
  url.searchParams.set("entry", selected.id);
  url.searchParams.set("proposal", proposalRef.id);
  return url.toString();
}

export function parseProposalLink(input) {
  check(typeof input === "string" && input.length > 0 && input.length <= 1024, "Invalid proposal link");
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error("Invalid proposal link");
  }
  check(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.hash &&
      url.pathname === PROPOSAL_LINK_PATH,
    "Invalid proposal link",
  );
  const seen = new Set();
  for (const [key, value] of url.searchParams.entries()) {
    check(PROPOSAL_LINK_KEYS.has(key) && !seen.has(key) && id(value), "Invalid proposal link");
    seen.add(key);
  }
  check(seen.size === PROPOSAL_LINK_KEYS.size, "Invalid proposal link");
  return {
    storeId: url.searchParams.get("store"),
    entryId: url.searchParams.get("entry"),
    proposalId: url.searchParams.get("proposal"),
  };
}

function fieldLimit(blockType, field) {
  if (typeof blockType !== "string" || typeof field !== "string" || !Object.hasOwn(sectionFields, blockType)) {
    return undefined;
  }
  const fields = sectionFields[blockType].fields;
  return Object.hasOwn(fields, field) ? fields[field] : undefined;
}

function resolveField(blockType, field) {
  if (typeof blockType !== "string" || !Object.hasOwn(sectionFields, blockType)) return undefined;
  const chosen = field === undefined ? sectionFields[blockType].defaultField : field;
  return fieldLimit(blockType, chosen) !== undefined ? chosen : undefined;
}

export function fieldValue(source) {
  check(source && typeof source === "object");
  const hasValue = Object.hasOwn(source, "value") && source.value !== undefined;
  const hasHeadline = Object.hasOwn(source, "headline") && source.headline !== undefined;
  check(hasValue || hasHeadline);
  if (hasValue && hasHeadline) check(source.value === source.headline);
  const text = hasValue ? source.value : source.headline;
  check(typeof text === "string");
  return text;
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

export function sectionTarget(view) {
  const { blockKey, blockType, blockVersion, field } = view;
  if (blockKey === undefined && blockType === undefined && blockVersion === undefined) {
    if (field === "title") {
      check(view.resource?.owner === "emdash" && view.resource?.kind === "entry");
      return { blockKey: "title", field: "title" };
    }
    check(field === undefined || field === "headline");
    return { blockKey: legacyKey, field: "headline" };
  }
  if (field === "title" && blockType === undefined && blockVersion === undefined) {
    check(id(blockKey) && view.resource?.owner === "emdash" && view.resource?.kind === "entry");
    return { blockKey, field: "title" };
  }
  check(id(blockKey) && Object.hasOwn(sectionFields, blockType) && blockVersion === 1);
  const selectedField = resolveField(blockType, field);
  check(selectedField !== undefined);
  return { blockKey, blockType, blockVersion, field: selectedField };
}

function selection(store, input) {
  const { v, storeId, owner, kind, id: entry, revision } = input ?? {};
  const validKind = (owner === "canvas" && kind === "design") || (owner === "emdash" && kind === "entry");
  check(
    v === 1 &&
      storeId === store &&
      validKind &&
      id(entry) &&
      id(revision) &&
      Object.keys(input).length === 6,
  );
  return { v, storeId, owner, kind, id: entry, revision };
}

export async function handleProposalRequest(request, storeId, reopen) {
  if (!(request instanceof Request) || request.method !== "GET") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "GET", "Cache-Control": "no-store" },
    });
  }
  let parsed;
  try {
    parsed = parseProposalLink(request.url);
  } catch {
    return new Response("Invalid proposal link", {
      status: 400,
      headers: { "Cache-Control": "no-store" },
    });
  }
  if (parsed.storeId !== storeId) {
    return new Response("Proposal unavailable", {
      status: 404,
      headers: { "Cache-Control": "no-store" },
    });
  }
  try {
    const item = await reopen(request.url);
    return Response.json(item, {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    const denied = error instanceof Error && error.message === "Access denied";
    return new Response(denied ? "Access denied" : "Proposal unavailable", {
      status: denied ? 403 : 404,
      headers: { "Cache-Control": "no-store" },
    });
  }
}

export function headlineProposals({ storeId, actorId, storage, authorize, open, suggest }) {
  check(id(storeId) && typeof actorId === "string" && actorId.length > 0);
  const ref = (proposalId) => ({ v: 1, owner: "pi", kind: "proposal", storeId, id: proposalId });
  const storageKey = (proposalId) => JSON.stringify([storeId, "headline", proposalId]);

  async function current(action, target, proposalRef, historical = false) {
    const design = selection(storeId, target.design);
    check(id(target.blockKey) && typeof target.field === "string");
    const entryTitle = target.field === "title" && design.owner === "emdash" && design.kind === "entry";
    const legacy =
      target.blockKey === legacyKey && target.blockType === undefined && target.blockVersion === undefined;
    if (entryTitle) {
      check(target.blockType === undefined && target.blockVersion === undefined);
    } else if (legacy) {
      check(target.field === "headline");
    } else {
      check(target.blockVersion === 1 && fieldLimit(target.blockType, target.field) !== undefined);
    }
    check((await authorize(action, design, proposalRef)) === true, "Access denied");
    const view = await open(design);
    const block = sectionTarget(view);
    check(
      block.blockKey === target.blockKey &&
        block.field === target.field &&
        (entryTitle
          ? block.blockType === undefined && block.blockVersion === undefined
          : legacy
            ? block.blockType === undefined || block.blockType === "home_opener"
            : block.blockType !== undefined &&
              block.blockType === target.blockType &&
              block.blockVersion === target.blockVersion),
    );
    const found = selection(storeId, view.resource);
    check(found.id === design.id && found.revision === design.revision && fieldValue(view) === target.before);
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
      const { base, before, field, blockKey, blockType, blockVersion, collection } = input;
      const entryTitle = field === "title" && design.owner === "emdash" && design.kind === "entry" &&
        blockType === undefined && blockVersion === undefined && id(blockKey);
      const legacy = blockKey === legacyKey && blockType === undefined && blockVersion === undefined;
      const limit = entryTitle
        ? 160
        : legacy
          ? field === "headline" ? 160 : undefined
          : blockVersion === 1 ? fieldLimit(blockType, field) : undefined;
      check(
        limit !== undefined &&
          typeof base === "string" &&
          base.length > 0 &&
          typeof before === "string" &&
          before.trim() &&
          before.length <= limit &&
          (collection === undefined || (typeof collection === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(collection))),
      );
      const target = { design, base, before, field, blockKey };
      if (!legacy && !entryTitle) Object.assign(target, { blockType, blockVersion });
      if (collection !== undefined) target.collection = collection;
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
        check(
          typeof suggest === "function",
          target.field === "headline" ? "Connect Pi to request a headline" : "Connect Pi to request a suggestion",
        );
        let result;
        try {
          const suggestInput = entryTitle
            ? {
                requestId: proposalRef.id,
                before,
                field: "title",
                ...(collection !== undefined ? { collection } : {}),
              }
            : target.field === "headline"
              ? { requestId: proposalRef.id, before }
              : { requestId: proposalRef.id, before, blockType: target.blockType, field: target.field };
          result = await suggest(suggestInput);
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
        if (target.field === "headline") {
          check(result.field === undefined || result.field === "headline");
        } else {
          check(result.field === target.field);
        }
        const suggestion = fieldValue(result);
        check(
          suggestion.trim() === suggestion &&
            suggestion &&
            suggestion.length <= limit &&
            !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(suggestion) &&
            suggestion !== before,
        );
        const value = {
          status: "ready",
          proposalRef,
          target,
          headline: suggestion,
          ...(target.field !== "headline" && { field: target.field, value: suggestion }),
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

    async reopen(link) {
      const { storeId: linkStore, entryId, proposalId } = parseProposalLink(link);
      check(linkStore === storeId);
      const item = (await read(ref(proposalId), "read")).value;
      check(item.target.design.id === entryId);
      return structuredClone(item);
    },

    handleReopen(request) {
      return handleProposalRequest(request, storeId, async (link) => {
        const { storeId: linkStore, entryId, proposalId } = parseProposalLink(link);
        check(linkStore === storeId);
        const item = (await read(ref(proposalId), "read")).value;
        check(item.target.design.id === entryId);
        return structuredClone(item);
      });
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
