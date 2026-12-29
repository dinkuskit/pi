import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import { encode } from "@atcute/cbor";
import * as cid from "@atcute/cid";
import { NSID } from "@emdash-cms/registry-lexicons";
import {
  computeMultihash,
  inspectPackageReleaseRecords,
  validatePluginBundle,
} from "@emdash-cms/registry-verification";
import { installRegistryAuthoritativeFixture } from "emdash/internal/testing/registry";
import { setDefaultDnsResolver, setDefaultHostTransport } from "emdash/internal/egress/testing";
import { Role } from "@emdash-cms/auth";
import { createDialect } from "emdash/db/sqlite";

import { createSandboxRunner } from "@emdash-cms/sandbox-workerd/sandbox";
import { randomBytes } from "node:crypto";

export async function withStore(turn, run, { beforeInstall, offlineEditor = false } = {}) {
  process.env.EMDASH_ENCRYPTION_KEY = "emdash_enc_v1_" + randomBytes(32).toString("base64url");

  const loopbackFetch = globalThis.fetch;
  const {
    publisher: did,
    slug,
    name,
    license,
  } = JSON.parse(await readFile("../../emdash-plugin.jsonc", "utf8"));
  const { version } = JSON.parse(await readFile("../../package.json", "utf8"));
  const bytes = await readFile(`../../.tmp/registry-bundle/build/${slug}-${version}.tar.gz`);
  const validated = await validatePluginBundle(bytes, { expectedSlug: slug, expectedVersion: version });
  assert.ok(validated.success);
  const { manifest } = validated.value;
  assert.ok(!manifest.allowedHosts.length && !manifest.routes.some((r) => r.public));
  assert.ok(
    manifest.capabilities.every((c) =>
      ["content:read", "schema:read", "network:request:unrestricted", "network:request",
        "admin.editor-draft:read", "admin.editor-draft:patch"].includes(c),
    ),
  );
  const checksum = (await computeMultihash(bytes)).value;
  const url = "https://archive.example.test/plugin.tar.gz";
  const rkey = slug + ":" + version;
  const profile = {
    $type: NSID.packageProfile,
    slug,
    name,
    license,
    type: "emdash-plugin",
    id: "at://" + did + "/" + NSID.packageProfile + "/" + slug,
    authors: [{ name: "Fixture" }],
    security: [{ url: "https://example.test/security" }],
  };
  const release = {
    $type: NSID.packageRelease,
    package: slug,
    version,
    artifacts: { package: { url, checksum } },
    extensions: { [NSID.packageReleaseExtension]: { declaredAccess: manifest.declaredAccess } },
  };
  const idFor = (obj) => cid.toString(cid.createSync(cid.CODEC_DCBOR, encode(obj)));
  const profileCid = idFor(profile);
  const releaseCid = idFor(release);
  const records = { publisherDid: did, packageSlug: slug, version, profile, profileCid, release, releaseCid };
  const report = await inspectPackageReleaseRecords({ ...records, package: slug, rkey });
  assert.ok(report.success, JSON.stringify(report.reasons));

  installRegistryAuthoritativeFixture(records);
  const indexedAt = "2025-01-01T00:00:00.000Z";
  const packageView = {
    did,
    slug,
    cid: profileCid,
    profile,
    indexedAt,
    uri: profile.id,
    latestVersion: version,
  };
  const releaseView = {
    did,
    package: slug,
    version,
    cid: releaseCid,
    release,
    indexedAt,
    uri: "at://" + did + "/" + NSID.packageRelease + "/" + rkey,
  };

  setDefaultDnsResolver(async (host) => {
    assert.ok(["archive.example.test", "pi.example.test", "registry.test"].includes(host));
    return ["93.184.216.34"];
  });
  const providerId = offlineEditor ? "fixture" : "openai-codex";
  const modelId = offlineEditor ? "offline" : "gpt-6.3-astra";
  const transport = {
    async fetch(input) {
      const u = input.url;

      let response;
      if (u.href === url) response = new Response(bytes);
      else if (u.href === "https://pi.example.test/pi") {
        assert.equal(input.method, "POST");
        const payload = await new Response(input.body).json();
        assert.equal(payload.action, "turn");
        assert.equal(payload.actor, "merchant");
        assert.equal(payload.scope, "personal");
        assert.equal(payload.binding, "demo-binding");
        assert.equal(payload.id, "fixture");
        assert.equal(payload.model, modelId);
        assert.equal(payload.providerId, providerId);
        const answer = await turn(payload);
        response = Response.json({
          ok: true,
          binding: payload.binding,
          id: payload.id,
          scope: payload.scope,
          model: payload.model,
          status: "completed",
          ...answer,
        });
      } else if (u.origin === "https://registry.test" && u.pathname.endsWith(".getPackage"))
        response = Response.json(packageView);
      else if (u.origin === "https://registry.test" && u.pathname.endsWith(".listReleases"))
        response = Response.json({ releases: [releaseView] });
      else if (u.origin === "https://registry.test" && u.pathname.endsWith(".getLatestRelease"))
        response = Response.json(releaseView);
      else throw Error("Unknown fixture request " + u.pathname);
      return { response, connectedAddress: input.allowedAddresses[0] ?? null };
    },
  };
  setDefaultHostTransport(transport);
  globalThis.fetch = async (input, init) => {
    const url = new URL(input.url ?? input);
    if (
      url.protocol === "http:" &&
      url.hostname === "127.0.0.1" &&
      (url.pathname === "/__ready" ||
        url.pathname.startsWith("/hook/") ||
        url.pathname === "/route/suggest/headline" ||
        url.pathname === "/route/editor/assistant")
    ) {
      const res = await loopbackFetch(input, { ...init, redirect: "error" });
      console.log("workerd", url.pathname, res.status);
      return res;
    }
    return (await transport.fetch({ url, allowedAddresses: [] })).response;
  };
  const bucket = new Map();
  const storage = {
    async upload({ key, body }) {
      bucket.set(key, await new Response(body).arrayBuffer());
    },
    async download(key) {
      if (!bucket.has(key)) throw Error("No object");
      return { body: new Response(bucket.get(key)).body };
    },
    async delete(key) {
      bucket.delete(key);
    },
  };
  const hooks = registerHooks({
    resolve(id, ctx, next) {
      if (id === "astro:middleware")
        return { shortCircuit: true, url: "data:text/javascript,export const defineMiddleware=x=>x" };
      if (id === "virtual:emdash/auth")
        return {
          shortCircuit: true,
          url: "data:text/javascript,export const authenticate=()=>{throw new Error()}",
        };
      if (/^virtual:emdash\/(build|config|wait-until|seed|object-cache)$/.test(id))
        return {
          shortCircuit: true,
          url: "data:text/javascript,export default {};export const devServer=false",
        };
      return next(id, ctx);
    },
    load(url, ctx, next) {
      const m = next(url, ctx);
      if (url.includes("/emdash/dist/") && m.source && String(m.source).includes("import.meta.env"))
        return { ...m, source: 'import.meta.env={DEV:false,BASE_URL:"/"};' + m.source };
      return m;
    },
  });
  const { EmDashRuntime } = await import("emdash/internal/plugin-test-runtime");

  // A fresh runtime can reopen the same in-memory SQLite connection and bucket.
  const dialect = createDialect({ url: ":memory:" });
  const start = () => EmDashRuntime.create({
    config: {
      database: { entrypoint: "sqlite", config: { url: ":memory:" } },
      storage: { entrypoint: "memory", config: {} },
      registry: "https://registry.test",
      astroVersion: "7.5.3",
    },
    plugins: [],
    siteInfo: { url: "https://merchant.test" },
    sandboxedPluginEntries: [],
    createDialect: () => dialect,
    sandboxEnabled: true,
    createStorage: () => storage,
    createSandboxRunner,
  });
  let runtime = await start();
  const { db } = runtime;
  const restart = async () => {
    await runtime.shutdown();
    runtime = await start();
    return runtime;
  };

  const routes = "./node_modules/emdash/dist/astro/routes/api/admin/plugins/registry/";
  const { POST: verify } = await import(routes + "verify.mjs");
  const { POST: install } = await import(routes + "install.mjs");
  const { PUT: settings } = await import(routes + "../_id_/settings.mjs");
  let pluginId;
  async function call(route, body, role = Role.ADMIN) {
    const path = route === verify ? "verify" : route === install ? "install" : "settings";
    const request = new Request("https://merchant.test/_emdash/api/admin/plugins/registry/" + path, {
      method: route === settings ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const begin = performance.now();
    const res = await route({
      request,
      locals: { emdash: runtime, user: { role, id: "fixture-user" } },
      params: { id: pluginId },
    });
    const result = await res.json();
    console.log(
      path,
      res.status,
      Math.round(performance.now() - begin) + "ms",
      result.error?.code ?? "ok",
    );
    return { status: res.status, ...result };
  }
  try {
    await beforeInstall?.(runtime);
    const target = { did, slug, version };

    const verified = await call(verify, target);
    assert.equal(verified.status, 200);

    assert.equal(bucket.size, 0);
    pluginId = verified.data.pluginId;
    const panel = () => runtime.getPluginEditorExtension(pluginId, "panel", "pi-assistant", "pages");
    const state = () =>
      db
        .selectFrom("_plugin_state")
        .select(["source", "status", "version"])
        .where("plugin_id", "=", pluginId)
        .executeTakeFirst();
    const consent = {
      ...target,
      acknowledgedDeclaredAccess: verified.data.capabilities,
      acknowledgedMcpTools: verified.data.mcpTools,
      acknowledgedProfileCid: verified.data.verification.profileCid,
      acknowledgedReleaseCid: verified.data.verification.releaseCid,
    };
    assert.equal(await state(), undefined);
    assert.ok(!panel());
    const result = await call(install, consent);
    assert.equal(result.status, 201);

    assert.ok(panel());
    assert.equal((await state()).source, "registry");
    const meta = runtime.getPluginRouteMeta(pluginId, "suggest/headline");
    assert.equal(meta.public, false);
    assert.equal(meta.permission, "content:edit_any");
    const model = `${providerId}/${modelId}`;
    const connection = {
      workerUrl: "https://pi.example.test",
      workerToken: "fixture-only",
      workerBinding: "demo-binding",
      model,
      authorityMode: offlineEditor ? "propose_with_approval" : "read_only",
      enabledCollections: ["pages"],
      choices: [
        {
          actor: "merchant",
          model,
          provider: {
            scope: "personal",
            id: "fixture",
            providerId,
            authType: "oauth",
            label: "Test",
          },
        },
      ],
    };
    const configure = async (value) => {
      const r = await call(settings, { values: { connection: value } });
      assert.equal(r.status, 200);
    };
    await configure(JSON.stringify(connection));
    const suggest = async (input) => {
      const req = new Request("https://merchant.test/_emdash/api/plugins/" + pluginId + "/suggest/headline", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
      });
      const reply = await runtime.handlePluginApiRoute(pluginId, "POST", "suggest/headline", req, {
        id: "merchant",
        role: Role.EDITOR,
        email: "merchant@example.test",
        name: "Test",
        createdAt: new Date(),
      });
      assert.equal(reply.success, true, reply.error?.message);
      return reply.data;
    };
    await run({ runtime, restart, db, suggest, disconnect: () => configure(null), pluginId, checksum });
  } finally {
    await runtime.shutdown();
    await runtime.db.destroy();
    hooks.deregister();
    globalThis.fetch = loopbackFetch;
  }
}
