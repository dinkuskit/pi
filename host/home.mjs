import {
  fieldValue,
  formatProposalLink,
  handleProposalRequest,
  headlineProposals,
  parseProposalLink,
  sectionTarget,
} from "./headlines.mjs";

// Site-side adapter. A project link never grants access to a proposal.
// The caller binds a project, actor, store and read-only Design port from
// the authenticated request. Never accept these ports from a browser.
export function homeHeadlines({ projectId, projects, reader, ...options }) {
  const pi = headlineProposals({
    ...options,
    open: (ref) => reader.open(ref),
    authorize: async (action, design, ref) => {
      if ((await options.authorize(action, design, ref)) !== true) return false;
      if (action !== "read") await projects.open(projectId, design);
      return true;
    },
  });

  async function linked(ref) {
    const proposal = await projects.open(projectId, ref);
    const item = await pi.get(proposal);
    await projects.open(projectId, item.target.design);
    return proposal;
  }

  return {
    async propose(design, base) {
      const selected = await projects.open(projectId, design);
      const view = await reader.open(selected);
      if (view.historical || view.base !== base) throw new Error("Reopen the current Design");
      return pi.request({
        design: selected,
        base,
        before: fieldValue(view),
        ...sectionTarget(view),
      });
    },

    async link(ref) {
      const item = await pi.get(ref);
      await projects.open(projectId, item.target.design);
      await projects.add(projectId, ref);
    },

    async review(ref, verdict) {
      return pi.review(await linked(ref), verdict);
    },

    async option(ref, label) {
      const { proposalRef, headline, value, target } = await pi.alternative(await linked(ref));
      const text = fieldValue({ headline, value });
      const choice = { id: proposalRef.id, label, by: "Pi", headline: text, target };
      if (target.field !== "headline") choice.value = text;
      return choice;
    },

    async proposalUrl(origin, ref) {
      const item = await pi.get(await linked(ref));
      return formatProposalLink(origin, item.target.design, item.proposalRef);
    },

    async reopen(url) {
      const item = await pi.reopen(url);
      await projects.open(projectId, item.proposalRef);
      await projects.open(projectId, item.target.design);
      return item;
    },

    handleReopen(request) {
      return handleProposalRequest(request, options.storeId, async (url) => {
        const item = await pi.reopen(url);
        await projects.open(projectId, item.proposalRef);
        await projects.open(projectId, item.target.design);
        return item;
      });
    },
  };
}

export { formatProposalLink, handleProposalRequest, headlineProposals, parseProposalLink };
