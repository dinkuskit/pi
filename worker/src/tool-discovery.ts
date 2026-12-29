// Internal only. The site binds one identity for the entire traversal, handles
// JSON-RPC/errors and bounds wire responses. There is no endpoint or call here.
export type ListTools = (params: { cursor?: string }) => Promise<unknown>;
export type Schema = Record<string, unknown>;
export type Tool = {
  name: string;
  description?: string;
  inputSchema: Schema;
  outputSchema?: Schema;
  annotations?: Record<string, unknown>;
};

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function schema(value: unknown): value is Schema {
  return object(value) && value.type === "object";
}

// Fresh metadata, not a grant. Keep exact wire names; never derive aliases,
// permissions or instructions from plugin-controlled descriptions or hints.
export async function discoverTools(list: ListTools): Promise<Tool[]> {
  const tools = new Map<string, Tool>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 8; page++) {
    const result = await list(cursor === undefined ? {} : { cursor });
    if (!object(result) || !Array.isArray(result.tools)) throw new Error("Invalid tools/list result");
    if (tools.size + result.tools.length > 512) throw new Error("Too many MCP tools");
    for (const item of result.tools) {
      if (!object(item) || typeof item.name !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(item.name)
        || !schema(item.inputSchema)
        || (item.description !== undefined && typeof item.description !== "string")
        || (item.outputSchema !== undefined && !schema(item.outputSchema))
        || (item.annotations !== undefined && !object(item.annotations))) {
        throw new Error("Invalid MCP tool metadata");
      }
      if (tools.has(item.name)) throw new Error("Duplicate MCP tool name");
      const tool: Tool = { name: item.name, inputSchema: item.inputSchema };
      if (item.description !== undefined) tool.description = item.description;
      if (item.outputSchema !== undefined) tool.outputSchema = item.outputSchema;
      if (item.annotations !== undefined) tool.annotations = item.annotations;
      tools.set(item.name, tool);
    }
    const next = result.nextCursor;
    if (next === undefined) return [...tools.values()];
    if (typeof next !== "string" || !next || next.length > 2048 || cursors.has(next)) {
      throw new Error("Invalid tools/list cursor");
    }
    cursors.add(next);
    cursor = next;
  }
  throw new Error("Too many tools/list pages");
}
