// Temporary until https://github.com/earendil-works/pi/issues/12912 is fixed.
// Stage the same SDK for all three imports. Never edit the installation or
// replace the global atob. Remove this build step and aliases together.
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const source = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai/models")));
const pkg = JSON.parse(readFileSync(join(source, "../package.json"), "utf8"));
if (pkg.name !== "@earendil-works/pi-ai" || pkg.version !== "1.11.0") {
  throw new Error("Recheck the Codex Base64url fix against the new Pi release");
}
const target = ".wrangler/pi-ai";
cpSync(source, target, { recursive: true });
for (const [path, field] of [
  ["auth/oauth/openai-codex.js", "payload"],
  ["api/openai-codex-responses.js", "parts[1]"],
]) {
  const file = join(target, path);
  const code = readFileSync(file, "utf8");
  const before = `atob(${field})`;
  if (code.split(before).length !== 2) throw new Error(`Unexpected Pi decoder in ${path}`);
  const bytes = `atob(${field}.replaceAll("-", "+").replaceAll("_", "/"))`;
  const after = `new TextDecoder("utf-8", {fatal:true}).decode(Uint8Array.from(${bytes}, c => c.charCodeAt(0)))`;
  writeFileSync(file, code.replace(before, after));
}
