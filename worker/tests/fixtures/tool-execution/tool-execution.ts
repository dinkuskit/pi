import { isDeepStrictEqual } from "node:util";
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
type Note = { id: string; revision: string; title: string };
type Proposal = Note & { previousTitle: string };

// Resolve the current site, principal, selection and grants on every inspection.
// Version and allowed effects come from site policy, never from MCP hints.
type Access = false | {
  version: string;
  effects: Partial<Record<Action, string>>;
  tools: unknown[];
};
type Site = {
  inspect(scope: Scope): Promise<Access>;
  call(scope: Scope, args: object): Promise<unknown>;
};

const titleLimit = 120;
const text = { type: "string", minLength: 1 };
const note = { id: text, revision: text, title: text };
const schema = (properties: object) => ({
  $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties,
  required: Object.keys(properties), additionalProperties: false,
});
const reviewed = {
  [READ]: { effect: "read", input: schema({ id: text }), output: schema(note) },
  [PROPOSE]: {
    effect: "proposal", input: schema({ ...note, title: { ...text, maxLength: titleLimit } }),
    output: schema({ ...note, previousTitle: text }),
  },
};

// The site repeats this check at dispatch; scheduling is not a bearer grant.
export function permits({ action }: Scope, access: Access) {
  if (!access || access.version !== "1.0.0" || !Array.isArray(access.tools)) return false;
  const matches = (name: Action) => {
    const { effect, input, output } = reviewed[name];
    const tools = access.tools.filter(t => record(t) && t.name === name);
    const tool = tools[0];
    return access.effects?.[name] === effect && tools.length === 1 && record(tool) &&
      record(tool.annotations) && tool.annotations.destructiveHint === false &&
      isDeepStrictEqual(tool.inputSchema, input) && isDeepStrictEqual(tool.outputSchema, output);
  };
  return matches(READ) && (action === READ || (action === PROPOSE && matches(PROPOSE)));
}

type Run = {
  selection?: Selection;
  proposalEnabled?: boolean;
  phase: "new" | "reading" | "read" | "parked" | "proposing" | "done";
  pending?: TaskId;
  note?: Note;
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

  async function allowed(action: Action) {
    try {
      const request = scope(action);
      return permits(request, await site.inspect(request));
    } catch {
      return false;
    }
  }

  const denied = {
    isError: true, output: [{ type: "text" as const, text: "Note tool unavailable." }], control: { terminate: true },
  };
  function tool(action: Action) {
    const read = action === READ;
    const { $schema, ...parameters } = reviewed[action].input;
    function valid(args: unknown): args is Record<string, unknown> {
      return exact(args, parameters.required) && args.id === id && (read ||
        (args.revision === revision && validTitle(args.title) && args.title.length <= titleLimit));
    }
    return defineTool({
      name: action, callers: ["model"], replay: "unsafe", executionMode: "sequential",
      description: read ? "Check the selected note." : "Suggest a title only. Never apply it.",
      parameters,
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
          const response = await site.call(scope(action), { ...args });
          if (!record(response) || response.error !== undefined ||
              (response.isError !== undefined && response.isError !== false)) return denied;
          const data = response.structuredContent;
          if (!exact(data, reviewed[action].output.required) || data.id !== id || data.revision !== revision ||
              !validTitle(data.title)) return denied;
          const value = { id, revision, title: data.title };
          const previousTitle = run?.note?.title;
          if (!read && (!previousTitle || data.previousTitle !== previousTitle || data.title !== args.title)) return denied;
          if (!await allowed(action)) return denied;
          await api.commit(async tx => {
            const state = await tx.doc(RunDoc, api.conversationId);
            state.phase = read ? "read" : "done";
            if (read) state.note = value;
            else if (previousTitle) state.proposal = { ...value, previousTitle };
          }, context);
          // Never copy MCP text, selected content, site errors or authority into model context.
          return { output: [{ type: "text", text: read ? "Selection checked." : "Proposed only. No change made." }] };
        } catch {
          return denied;
        }
      },
    });
  }

  const canRead = await allowed(READ);
  const canPropose = canRead && await allowed(PROPOSE);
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
    async selectedNote(harness: Harness, conversation: ConversationId) {
      const run = await harness.snapshot(RunDoc, conversation, BACKGROUND_CONTEXT);
      if (owns(run) && run?.note && await allowed(READ)) return run.note;
    },
    async result(harness: Harness, conversation: ConversationId) {
      const run = await harness.snapshot(RunDoc, conversation, BACKGROUND_CONTEXT);
      if (owns(run) && run?.phase === "done" && await allowed(PROPOSE)) return run.proposal;
    },
  };
}
