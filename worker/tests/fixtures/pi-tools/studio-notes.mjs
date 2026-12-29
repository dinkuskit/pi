// Independent standard-format plugin, represented by its routes and manifest.
// No Pi imports, capabilities, storage or publishing route.
export const pluginId = "studio-notes";
const permission = "plugins:read";
const string = { type: "string", minLength: 1 };
const note = { id: string, revision: string, title: string };
const object = (properties) => ({
  type: "object", properties, required: Object.keys(properties), additionalProperties: false,
});

export function studioNotes() {
  let current = { id: "note-1", revision: "r1", title: "First light" };

  function propose({ id, revision, title }) {
    if (id !== current.id || revision !== current.revision) throw new Error("Stale note");
    return { id, revision, previousTitle: current.title, title };
  }

  return {
    // Test-only stand-in for a separate owner UI action. Not an MCP tool.
    confirmTitle(proposal) {
      const change = propose(proposal);
      if (proposal.previousTitle !== change.previousTitle || typeof change.title !== "string" || !change.title.trim()) {
        throw new Error("Invalid title change");
      }
      current = { ...current, title: change.title, revision: `r${Number(current.revision.slice(1)) + 1}` };
    },
    definition: {
      routes: {
        read: { permission, methods: ["POST"], handler({ input }) {
          if (input.id !== current.id) throw new Error("Unknown note");
          return { ...current };
        } },
        propose: { permission, methods: ["POST"], handler: ({ input }) => propose(input) },
      },
    },
    descriptor({ readName = "read_note", titleLimit = 120 } = {}) {
      return {
        id: pluginId, displayName: "Studio Notes", version: "1.0.0", capabilities: [],
        mcp: { tools: [
          {
            name: readName, route: "read", permission, destructive: false,
            description: "Read a studio note.",
            inputSchema: object({ id: string }), outputSchema: object(note),
          },
          {
            name: "propose_title", route: "propose", permission, destructive: false,
            description: "Propose a title, without changing the note.",
            inputSchema: object({ ...note, title: { ...string, maxLength: titleLimit } }),
            outputSchema: object({ ...note, previousTitle: string }),
          },
        ] },
      };
    },
  };
}
