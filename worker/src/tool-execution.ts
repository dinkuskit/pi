import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  defineDoc, defineExtension, defineSignal, defineTool,
  type ConversationId, type ConversationInit, type Harness, type TaskId,
} from "@earendil-works/pi-durable";

// Internal Studio Notes experiment. No dynamic registration from MCP descriptions or hints.
const READ = "studio-notes__read_note";
const PROPOSE = "studio-notes__propose_title";
type Action = typeof READ | typeof PROPOSE;
type Selection = { site: string; actor: string; id: string; revision: string };
type Scope = Readonly<Selection & { action: Action }>;
type Proposal = { id: string; revision: string; title: string; reversible: true };

// The site owns identity, grants, effect classification and current selection. It must
// also enforce them at dispatch: a successful list/authorize is not a bearer grant.
type Site = {
  authorize(scope: Scope): Promise<"read" | "proposal" | false>;
  rpc(scope: Scope, method: "tools/list", params: Record<string, never>): Promise<unknown>;
  rpc(scope: Scope, method: "tools/call", params: { name: Action; arguments: object }): Promise<unknown>;
};

type Run = {
  selection?: Selection;
  proposalEnabled?: boolean;
  phase: "new" | "reading" | "read" | "parked" | "proposing" | "done";
  pending?: TaskId;
  proposal?: Proposal;
};
const RunDoc = defineDoc<Run>({
  kind: "studio-notes.run", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ phase: "new" }), checkpointWhen: () => false,
});
// A scheduling checkpoint, NOT permission to change a note.
const Continue = defineSignal({ name: "studio-notes.continue", version: 1, schema: { type: "boolean" } });

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return record(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}
function validTitle(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 200 &&
    value.trim() === value && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

export async function createNoteTools(site: Site, { site: siteId, actor, id, revision }: Selection) {
  const selection = { site: siteId, actor, id, revision };
  if (!Object.values(selection).every(v => typeof v === "string" && /^[\w.:-]{1,128}$/.test(v))) {
    throw new Error("Invalid selection");
  }
  const owns = (run?: Run) => run?.selection?.site === siteId && run.selection.actor === actor &&
    run.selection.id === id && run.selection.revision === revision;
  const scope = (action: Action) => Object.freeze({ ...selection, action });

  async function eligible(action: Action) {
    try {
      const request = scope(action);
      const effect = action === READ ? "read" : "proposal";
      const list = await site.rpc(request, "tools/list", {});
      if (!record(list) || list.error !== undefined || list.isError || !Array.isArray(list.tools)) return false;
      const matches = list.tools.filter(t => t?.name === action);
      return matches.length === 1 && matches[0].annotations?.destructiveHint === false &&
        await site.authorize(request) === effect;
    } catch {
      return false;
    }
  }

  async function allowed(action: Action) {
    return await eligible(READ) && (action === READ || await eligible(PROPOSE));
  }

  const denied = {
    isError: true, output: [{ type: "text" as const, text: "Note tool unavailable." }], control: { terminate: true },
  };
  const fields = ["id", "revision", "title"];
  function tool(action: Action) {
    const read = action === READ;
    const keys = read ? ["id"] : fields;
    function valid(args: unknown): args is Record<string, unknown> {
      return exact(args, keys) && args.id === id && (read || (args.revision === revision && validTitle(args.title)));
    }
    return defineTool({
      name: action, callers: ["model"], replay: "unsafe", executionMode: "sequential",
      description: read ? "Check the selected note." : "Propose a reversible title change only. Never apply it.",
      parameters: {
        type: "object", additionalProperties: false, required: keys,
        properties: Object.fromEntries(keys.map(k => [k, { type: "string" }])),
      },
      prepareArguments(args) {
        // Check before the harness can coerce values to schema types.
        if (!valid(args)) throw new Error("Invalid note arguments");
        return args;
      },
      async execute(args, api, context) {
        if (!valid(args)) return denied;
        const run = await api.snapshot(RunDoc, api.conversationId, context);
        if (!owns(run) || (!read && !run?.proposalEnabled) || !await allowed(action)) return denied;
        const park = !read && !api.wake;
        // Consume each step before crossing the site boundary. A lost reply is not retried.
        const admitted = await api.commit(async tx => {
          const state = await tx.doc(RunDoc, api.conversationId);
          if (read && state.phase === "new") state.phase = "reading";
          else if (park && state.phase === "read") {
            state.phase = "parked";
            state.pending = api.taskId;
          } else if (!read && api.wake?.reason === "signal" && state.phase === "parked" && state.pending === api.taskId) {
            state.phase = "proposing";
          } else return false;
          return true;
        }, context);
        if (!admitted) return denied;
        if (park) return { kind: "sleep", signals: [Continue.key("resume")] };

        try {
          const response = await site.rpc(scope(action), "tools/call", { name: action, arguments: { ...args } });
          if (!record(response) || response.error !== undefined ||
              (response.isError !== undefined && response.isError !== false)) return denied;
          const data = response.structuredContent;
          if (!exact(data, read ? fields : [...fields, "reversible"]) || data.id !== id || data.revision !== revision ||
              !validTitle(data.title) || (!read && (data.reversible !== true || data.title !== args.title))) return denied;
          const value = data.title;
          if (!await allowed(action)) return denied;
          await api.commit(async tx => {
            const state = await tx.doc(RunDoc, api.conversationId);
            state.phase = read ? "read" : "done";
            if (!read) state.proposal = { id, revision, title: value, reversible: true };
          }, context);
          // Never copy MCP text, selected content, site errors or authority into model context.
          return { output: [{ type: "text", text: read ? "Selection checked." : "Proposed only. No change made." }] };
        } catch {
          return denied;
        }
      },
    });
  }

  const canRead = await eligible(READ);
  const canPropose = canRead && await eligible(PROPOSE);
  const tools = canRead ? [tool(READ)] : [];
  if (canPropose) tools.push(tool(PROPOSE));
  const init: ConversationInit = async (tx, conversationId) => {
    // A reopened registry cannot widen a conversation that started read-only.
    const run = await tx.doc(RunDoc, conversationId);
    if (canRead) run.selection = selection;
    run.proposalEnabled = canPropose;
  };
  return {
    extension: defineExtension({ name: "studio-notes", tools }), init,
    async resume(harness: Harness, conversation: ConversationId) {
      const run = await harness.snapshot(RunDoc, conversation, BACKGROUND_CONTEXT);
      if (!owns(run) || run?.phase !== "parked" || !run.pending || !await allowed(PROPOSE)) return false;
      return await harness.signal(run.pending, Continue, "resume", true, BACKGROUND_CONTEXT) === "delivered";
    },
    async result(harness: Harness, conversation: ConversationId) {
      const run = await harness.snapshot(RunDoc, conversation, BACKGROUND_CONTEXT);
      if (owns(run) && run?.phase === "done" && await allowed(PROPOSE)) return run.proposal;
    },
  };
}
