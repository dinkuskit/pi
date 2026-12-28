import pkg from "../package.json" with { type: "json" };

export function createHost({
  role = 50,
  initialConnection = null,
  initialProposals = [],
  initialKv = {},
  httpFetch,
  collections = [
    { slug: "pages", label: "Pages" },
    { slug: "posts", label: "Blog Posts" },
  ],
} = {}) {
  const stored = new Map();
  if (initialConnection) {
    stored.set("connection", { value: JSON.stringify(initialConnection), revision: "1" });
  }
  const kv = new Map();
  let revisions = 1;
  const putKv = (name, value) => {
    const revision = String(++revisions);
    kv.set(name, { value, revision });
    return revision;
  };
  if (initialProposals.length > 0) {
    putKv("pending_proposals", initialProposals);
  }
  for (const [name, value] of Object.entries(initialKv)) {
    putKv(name, value);
  }
  const ctx = {
    plugin: { id: "dinkus-pi", version: pkg.version },
    site: { url: "https://site.example.test", name: "Example Site", locale: "en" },
    schema: {
      listCollections: async () => collections,
    },
    settings: {
      get: async name => stored.get(name)?.value ?? null,
      delete: async name => stored.delete(name),
      compareAndDelete: async (name, revision) => {
        if (stored.get(name)?.revision !== revision) return { applied: false };
        return { applied: stored.delete(name) };
      },
      getVersioned: async name => stored.get(name) ?? null,
      compareAndSet: async (name, revision, value) => {
        if ((stored.get(name)?.revision ?? null) !== revision) return { applied: false };
        const nextRevision = String(++revisions);
        stored.set(name, { value, revision: nextRevision });
        return { applied: true, revision: nextRevision };
      },
    },
    kv: {
      get: async name => kv.get(name)?.value ?? null,
      getVersioned: async name => kv.get(name) ?? null,
      set: async (name, value) => {
        putKv(name, value);
      },
      delete: async name => kv.delete(name),
      compareAndSet: async (name, revision, value) => {
        if ((kv.get(name)?.revision ?? null) !== revision) return { applied: false };
        const nextRevision = putKv(name, value);
        return { applied: true, revision: nextRevision };
      },
      compareAndDelete: async (name, revision) => {
        if (kv.get(name)?.revision !== revision) return { applied: false };
        kv.delete(name);
        return { applied: true };
      },
    },
    http: {
      fetch: httpFetch ?? (async () => Response.json({ ok: true })),
    },
    log: { error() {}, info() {}, warn() {}, debug() {} },
  };
  const route = (input, entry = undefined) => ({
    input,
    ui: { surface: entry ? "editor-panel" : "admin-page", locale: "en", direction: "ltr", ...(entry ? { entry } : {}) },
    user: { id: "u1", email: "owner@example.test", name: "Owner", role, createdAt: "" },
    request: { url: "https://site.example.test/_emdash/api/plugins/dinkus-pi/admin", method: "POST", headers: {} },
  });
  return { ctx, route, stored, kv };
}
