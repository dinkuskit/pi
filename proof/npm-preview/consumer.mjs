import assert from "node:assert/strict";
import descriptor from "@dinkuskit/pi";
import sandbox from "@dinkuskit/pi/sandbox";
import { homeHeadlines, headlineProposals } from "@dinkuskit/pi/host";

const expectedVersion = process.env.EXPECTED_VERSION || "0.1.1";
assert.equal(descriptor.version, expectedVersion);
assert.equal(descriptor.id, "dinkus-pi");
assert.equal(descriptor.entrypoint, "@dinkuskit/pi/sandbox");
assert.equal(typeof headlineProposals, "function");
for (const path of ["admin", "editor/assistant", "suggest/headline"]) {
  const route = sandbox.routes[path];
  assert.equal(route.public, false);
  assert.equal(route.permission, "content:edit_any");
  assert.deepEqual(route.methods, ["POST"]);
  assert.equal(typeof route.handler, "function");
}
const host = homeHeadlines({
  storeId: "shop", actorId: "editor", projectId: "spring",
  projects: { open: async (_, design) => design },
  reader: { open: async () => ({ base: "current" }) },
});
await assert.rejects(host.propose({ id: "home" }, "old"), /Reopen the current Design/);
console.log("Pi package passed");
