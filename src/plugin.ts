import type { SandboxedPlugin } from "emdash/plugin";
import { piDurableAdmin, piDurableEditorPanel, suggestHeadline } from "./admin.js";

/**
 * DinkusKit Pi Registry plugin for any EmDash CMS site (blogs, magazines,
 * portfolios, docs, or stores): connects a site to a standalone companion
 * Cloudflare Worker + Durable Object with BYO AI subscriptions, approval-gated
 * suggestions, and configurable content editor panels.
 */
const plugin: SandboxedPlugin = {
  routes: {
    "suggest/headline": {
      public: false,
      permission: "content:edit_any",
      methods: ["POST"],
      handler: suggestHeadline,
    },
    admin: {
      public: false,
      permission: "content:edit_any",
      methods: ["POST"],
      handler: piDurableAdmin,
    },
    "editor/assistant": {
      public: false,
      permission: "content:edit_any",
      methods: ["POST"],
      handler: piDurableEditorPanel,
    },
  },
};

export default plugin;
