// Trusted server-side host adapter for @dinkuskit/pi's opt-in durable read task.
// Runs outside the EmDash plugin sandbox and outside companion Worker chat routes.
// Connects an explicit editor-selected saved title to EmDash's permissioned MCP
// `content_get` tool under the Worker's `/authorize` and `/read-field` contract.
//
// Invariants:
// - Read-only, single explicitly bound saved field (`title` only).
// - A project link or Workspace reference is never authority.
// - Live actor permissions (`content:edit_any`, `content:read_drafts`, scope `content:read`)
//   are rechecked before issuing a selection, before authorization, and on every read.
// - Distinct outcomes: restricted (403 FORBIDDEN), stale (409 STALE_TARGET),
//   missing field (422 MISSING_FIELD), and blank value (200 with value: "", blank: true).
// - Zero disclosure of non-selected fields, sibling entries, or tokens on success or denial.

const COLLECTION_RE = /^[a-z][a-z0-9_]{0,62}$/;
const LOCALE_RE = /^[a-zA-Z0-9_-]{2,35}$/;
const SITE_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const ACTOR_RE = /^[a-zA-Z0-9._:@-]{1,128}$/;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const TOKEN_WHITESPACE_RE = /[\s\u0000-\u001f\u007f-\u009f]/;

const PHASES = new Set(["start", "before_tool", "after_tool", "resume", "status", "result"]);
// Post-read authorization phases revalidate the live entry, field, locale, and _rev via content_get.
// `start` and `before_tool` defer content_get classification to `/read-field` so callers receive
// distinct 409 STALE_TARGET and 422 MISSING_FIELD responses on the initial read path.
const LIVE_TARGET_PHASES = new Set(["after_tool", "resume", "status", "result"]);
const DEFAULT_TTL_MS = 300_000;
const MIN_TTL_MS = 1_000;
const MAX_TTL_MS = 600_000;
const DEFAULT_MAX_FIELD_CHARS = 16_384;
const ALLOWED_FIELD = "title";
const FORBIDDEN_RESULT = Object.freeze({ ok: false, status: 403, code: "FORBIDDEN", reason: "restricted" });

function forbidden() {
  return { ...FORBIDDEN_RESULT };
}

function isPlainRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(obj, allowed) {
  const set = new Set(allowed);
  return Object.keys(obj).every((key) => set.has(key));
}

function nonEmptyNoControl(value, max) {
  if (typeof value !== "string") return undefined;
  if (!value || value.length > max || value.trim() !== value || CONTROL_CHAR_RE.test(value)) {
    return undefined;
  }
  return value;
}

function parseToken(value) {
  if (typeof value !== "string" || value.length < 1 || value.length > 4096) return undefined;
  if (TOKEN_WHITESPACE_RE.test(value)) return undefined;
  return value;
}

function parseTitleTarget(raw) {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ["collection", "id", "locale", "rev", "field"])) {
    return undefined;
  }
  const { collection, id, locale, rev, field } = raw;
  if (typeof collection !== "string" || !COLLECTION_RE.test(collection)) return undefined;
  const cleanId = nonEmptyNoControl(id, 128);
  if (!cleanId || cleanId.toLowerCase() === "current" || /\s/.test(cleanId)) return undefined;
  if (typeof locale !== "string" || !LOCALE_RE.test(locale)) return undefined;
  const cleanRev = nonEmptyNoControl(rev, 256);
  if (!cleanRev || /\s/.test(cleanRev)) return undefined;
  if (field !== ALLOWED_FIELD) return undefined;
  return { collection, id: cleanId, locale, rev: cleanRev, field: ALLOWED_FIELD };
}

function targetsEqual(a, b) {
  return (
    a.collection === b.collection &&
    a.id === b.id &&
    a.locale === b.locale &&
    a.rev === b.rev &&
    a.field === b.field
  );
}

function json(body, status = 200) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function defaultCanReadTitle(actor) {
  if (!isPlainRecord(actor) || actor.active === false) return false;
  if (typeof actor.role !== "number" || actor.role < 40) return false;
  if (!Array.isArray(actor.scopes) || !actor.scopes.includes("content:read")) return false;
  return true;
}

/**
 * Create a memory-backed selection store for single-process tests or local dev.
 * Multi-isolate production deployments must pass a shared durable store implementing
 * `get(token)`, `set(token, record)`, and `delete(token)`.
 */
export function createSelectionStore() {
  const records = new Map();
  return {
    async get(token) {
      return records.get(token) ?? null;
    },
    async set(token, record) {
      records.set(token, record);
    },
    async delete(token) {
      records.delete(token);
    },
  };
}

/**
 * Wrap EmDash's real `POST /_emdash/api/mcp` route handler so `content_get` runs
 * under the live actor's user record and token scopes. Never bypasses MCP.
 */
export function createEmDashMcpCaller({ mcpPost, emdash, origin = "https://emdash-site.internal" }) {
  if (typeof mcpPost !== "function" || !emdash || typeof emdash !== "object") {
    throw new TypeError("mcpPost and emdash runtime are required");
  }
  const base = new URL(origin);
  if (base.protocol !== "https:") throw new TypeError("MCP origin must use https");
  const endpoint = new URL("/_emdash/api/mcp", base.origin).toString();

  return async function callContentGet({ user, tokenScopes, collection, id, locale }) {
    const request = new Request(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "content_get",
          arguments: {
            collection,
            id,
            ...(locale ? { locale } : {}),
          },
        },
      }),
    });

    const response = await mcpPost({
      request,
      locals: { emdash, user, tokenScopes },
    });
    if (response.status !== 200) {
      return { ok: false, status: response.status === 404 ? 409 : 403, code: response.status === 404 ? "STALE_TARGET" : "FORBIDDEN" };
    }
    const raw = await response.text();
    const contentType = response.headers.get("content-type") ?? "";
    let envelope;
    if (contentType.includes("text/event-stream")) {
      const dataLine = raw.split("\n").find((line) => line.startsWith("data:"));
      if (!dataLine) return { ok: false, status: 403, code: "FORBIDDEN" };
      envelope = JSON.parse(dataLine.slice(5));
    } else {
      envelope = JSON.parse(raw);
    }
    const result = envelope?.result;
    if (!result || typeof result !== "object") {
      return { ok: false, status: 403, code: "FORBIDDEN" };
    }
    const textBlock = Array.isArray(result.content)
      ? result.content.find((block) => block && block.type === "text" && typeof block.text === "string")?.text
      : undefined;
    if (result.isError) {
      if (typeof textBlock === "string" && textBlock.startsWith("[NOT_FOUND]")) {
        return { ok: false, status: 409, code: "STALE_TARGET" };
      }
      return { ok: false, status: 403, code: "FORBIDDEN" };
    }
    if (typeof textBlock !== "string") {
      return { ok: false, status: 409, code: "STALE_TARGET" };
    }
    try {
      const parsed = JSON.parse(textBlock);
      if (!isPlainRecord(parsed) || !isPlainRecord(parsed.item)) {
        return { ok: false, status: 409, code: "STALE_TARGET" };
      }
      return { ok: true, data: parsed };
    } catch {
      return { ok: false, status: 409, code: "STALE_TARGET" };
    }
  };
}

function classifyTitleRead(mcpData, target, maxFieldChars) {
  const item = mcpData?.item;
  const rev = mcpData?._rev;
  if (!isPlainRecord(item) || typeof rev !== "string") {
    return { ok: false, status: 403, code: "FORBIDDEN", reason: "restricted" };
  }
  if (item.id !== target.id || item.locale !== target.locale || rev !== target.rev) {
    return { ok: false, status: 409, code: "STALE_TARGET", reason: "stale" };
  }
  const fields = item.data;
  if (!isPlainRecord(fields) || !Object.hasOwn(fields, target.field) || fields[target.field] === undefined || fields[target.field] === null) {
    return { ok: false, status: 422, code: "MISSING_FIELD", reason: "missing_field" };
  }
  const value = fields[target.field];
  if (typeof value !== "string" || value.length > maxFieldChars) {
    return { ok: false, status: 422, code: "MISSING_FIELD", reason: "missing_field" };
  }
  return { ok: true, value, blank: value.trim() === "" };
}

/**
 * Create a trusted site-side authority implementing the companion Worker's
 * `/authorize` and `/read-field` contract for one explicitly selected saved `title`.
 */
export function createSelectedTitleAuthority({
  siteId,
  resolveActor,
  selections,
  callContentGet,
  canReadTitle = defaultCanReadTitle,
  checkSelection,
  now = () => Date.now(),
  ttlMs = DEFAULT_TTL_MS,
  maxFieldChars = DEFAULT_MAX_FIELD_CHARS,
  siteToken,
}) {
  if (typeof siteId !== "string" || !SITE_RE.test(siteId)) {
    throw new TypeError("Valid siteId is required");
  }
  if (typeof resolveActor !== "function" || typeof callContentGet !== "function") {
    throw new TypeError("resolveActor and callContentGet are required");
  }
  if (typeof canReadTitle !== "function") {
    throw new TypeError("canReadTitle must be a function");
  }
  if (checkSelection !== undefined && typeof checkSelection !== "function") {
    throw new TypeError("checkSelection must be a function");
  }
  if (!selections || typeof selections.get !== "function" || typeof selections.set !== "function" || typeof selections.delete !== "function") {
    throw new TypeError("selections store with get/set/delete is required");
  }
  if (!Number.isSafeInteger(ttlMs) || ttlMs < MIN_TTL_MS || ttlMs > MAX_TTL_MS) {
    throw new TypeError("ttlMs out of bounds");
  }
  if (!Number.isSafeInteger(maxFieldChars) || maxFieldChars < 1 || maxFieldChars > DEFAULT_MAX_FIELD_CHARS) {
    throw new TypeError("maxFieldChars out of bounds");
  }
  const expectedBearer = typeof siteToken === "string" && siteToken.trim() ? `Bearer ${siteToken.trim()}` : undefined;

  async function checkActorAccess(actorId, target, phase, selectionToken) {
    let actor;
    try {
      actor = await resolveActor(actorId);
    } catch {
      return forbidden();
    }
    if (
      !isPlainRecord(actor) ||
      actor.id !== actorId ||
      !Array.isArray(actor.scopes) ||
      !actor.scopes.every((scope) => typeof scope === "string")
    ) {
      return forbidden();
    }
    let canRead;
    try {
      canRead = await canReadTitle(actor);
    } catch {
      return forbidden();
    }
    if (canRead !== true) {
      return forbidden();
    }
    if (typeof checkSelection === "function") {
      let allowed;
      try {
        allowed = await checkSelection({
          site: siteId,
          actor: actorId,
          target: { ...target },
          phase,
          selectionToken,
        });
      } catch {
        return forbidden();
      }
      if (allowed !== true) {
        return forbidden();
      }
    }
    return {
      ok: true,
      actor: { ...actor, scopes: [...actor.scopes] },
    };
  }

  async function safeContentGet(actor, target) {
    let read;
    try {
      read = await callContentGet({
        user: { id: actor.id, role: actor.role },
        tokenScopes: [...actor.scopes],
        collection: target.collection,
        id: target.id,
        locale: target.locale,
      });
    } catch {
      return forbidden();
    }
    if (!isPlainRecord(read)) {
      return forbidden();
    }
    if (read.ok !== true) {
      if (read.status === 409 || read.code === "STALE_TARGET") {
        return { ok: false, status: 409, code: "STALE_TARGET", reason: "stale" };
      }
      return forbidden();
    }
    return { ok: true, data: read.data };
  }

  async function authorizeLive(actorId, selectionToken, target, phase) {
    if (typeof actorId !== "string" || !ACTOR_RE.test(actorId)) {
      return forbidden();
    }
    const token = parseToken(selectionToken);
    if (!token || !target) {
      return forbidden();
    }
    let record;
    try {
      record = await selections.get(token);
    } catch {
      return forbidden();
    }
    if (!isPlainRecord(record)) {
      return forbidden();
    }
    if (
      record.revoked === true ||
      typeof record.expiresAt !== "number" ||
      !Number.isFinite(record.expiresAt) ||
      now() >= record.expiresAt ||
      record.siteId !== siteId ||
      record.actorId !== actorId ||
      !isPlainRecord(record.target) ||
      !targetsEqual(record.target, target)
    ) {
      return forbidden();
    }
    const access = await checkActorAccess(actorId, target, phase, token);
    if (!access.ok) {
      return access;
    }
    return { ok: true, actor: access.actor, token, record };
  }

  /**
   * Issue a short-lived opaque selection token bound to one explicitly selected
   * saved entry title (`collection`, `id`, `locale`, `rev`, `field: "title"`).
   * Validates live permissions and reads the entry via MCP `content_get` first.
   * Never accepts a project link or implicit `"current"` entry as authority.
   */
  async function issueSelection({ actorId, target: rawTarget, ttlMs: overrideTtlMs }) {
    const target = parseTitleTarget(rawTarget);
    if (!target) {
      return { ok: false, status: 400, code: "INVALID_TARGET", reason: "invalid_target" };
    }
    if (typeof actorId !== "string" || !ACTOR_RE.test(actorId)) {
      return forbidden();
    }
    const effectiveTtl = overrideTtlMs === undefined ? ttlMs : overrideTtlMs;
    if (!Number.isSafeInteger(effectiveTtl) || effectiveTtl < MIN_TTL_MS || effectiveTtl > MAX_TTL_MS) {
      return { ok: false, status: 400, code: "INVALID_REQUEST", reason: "invalid_request" };
    }
    const access = await checkActorAccess(actorId, target, "start", null);
    if (!access.ok) {
      return access;
    }
    const read = await safeContentGet(access.actor, target);
    if (!read.ok) {
      return read;
    }
    const classified = classifyTitleRead(read.data, target, maxFieldChars);
    if (!classified.ok) return classified;

    const selectionToken = `sel_${crypto.randomUUID().replaceAll("-", "")}`;
    const expiresAt = now() + effectiveTtl;
    await selections.set(selectionToken, {
      siteId,
      actorId,
      target: { ...target },
      expiresAt,
      revoked: false,
    });
    return {
      ok: true,
      selectionToken,
      target: { ...target },
      expiresAt,
      blank: classified.blank,
    };
  }

  async function revokeSelection(selectionToken) {
    const token = parseToken(selectionToken);
    if (!token) return false;
    await selections.delete(token);
    return true;
  }

  async function handleRequest(request) {
    if (!request || typeof request.url !== "string" || typeof request.json !== "function" || request.method !== "POST") {
      return json({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405);
    }
    if (expectedBearer && request.headers?.get?.("authorization") !== expectedBearer) {
      return json({ ok: false, error: "FORBIDDEN", reason: "restricted" }, 403);
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "INVALID_REQUEST" }, 400);
    }
    if (!isPlainRecord(body)) return json({ ok: false, error: "INVALID_REQUEST" }, 400);

    const pathname = new URL(request.url).pathname;
    if (pathname === "/authorize") {
      if (!hasOnlyKeys(body, ["site", "actor", "phase", "selectionToken", "target"])) {
        return json({ ok: false, error: "FORBIDDEN", reason: "restricted" }, 403);
      }
      const { site, actor, phase, selectionToken, target: rawTarget } = body;
      if (site !== siteId || !PHASES.has(phase)) {
        return json({ ok: false, error: "FORBIDDEN", reason: "restricted" }, 403);
      }
      const target = parseTitleTarget(rawTarget);
      const auth = await authorizeLive(actor, selectionToken, target, phase);
      if (!auth.ok) {
        return json({ ok: false, error: auth.code, reason: auth.reason }, auth.status);
      }
      if (LIVE_TARGET_PHASES.has(phase)) {
        const read = await safeContentGet(auth.actor, target);
        // Recheck live authority after the MCP read before disclosing target state.
        const afterAuth = await authorizeLive(actor, selectionToken, target, phase);
        if (!afterAuth.ok) {
          return json({ ok: false, error: afterAuth.code, reason: afterAuth.reason }, afterAuth.status);
        }
        if (!read.ok) {
          return json({ ok: false, error: read.code, reason: read.reason }, read.status);
        }
        const classified = classifyTitleRead(read.data, target, maxFieldChars);
        if (!classified.ok) {
          return json({ ok: false, error: classified.code, reason: classified.reason }, classified.status);
        }
      }
      return json({ ok: true });
    }

    if (pathname === "/read-field") {
      if (!hasOnlyKeys(body, ["site", "actor", "selectionToken", "target"])) {
        return json({ ok: false, error: "FORBIDDEN", reason: "restricted" }, 403);
      }
      const { site, actor, selectionToken, target: rawTarget } = body;
      if (site !== siteId) {
        return json({ ok: false, error: "FORBIDDEN", reason: "restricted" }, 403);
      }
      const target = parseTitleTarget(rawTarget);
      const auth = await authorizeLive(actor, selectionToken, target, "before_tool");
      if (!auth.ok) {
        return json({ ok: false, error: auth.code, reason: auth.reason }, auth.status);
      }
      const read = await safeContentGet(auth.actor, target);
      // Recheck live authority after the MCP read before disclosing the field value or target state.
      const afterAuth = await authorizeLive(actor, selectionToken, target, "after_tool");
      if (!afterAuth.ok) {
        return json({ ok: false, error: afterAuth.code, reason: afterAuth.reason }, afterAuth.status);
      }
      if (!read.ok) {
        return json({ ok: false, error: read.code, reason: read.reason }, read.status);
      }
      const classified = classifyTitleRead(read.data, target, maxFieldChars);
      if (!classified.ok) {
        return json({ ok: false, error: classified.code, reason: classified.reason }, classified.status);
      }
      return json({
        ok: true,
        collection: target.collection,
        id: target.id,
        locale: target.locale,
        rev: target.rev,
        field: target.field,
        value: classified.value,
        blank: classified.blank,
      });
    }

    return json({ ok: false, error: "NOT_FOUND" }, 404);
  }

  return {
    issueSelection,
    revokeSelection,
    handleRequest,
  };
}

/**
 * Run one explicit read-only saved-title check from the trusted site host:
 * issues a live MCP-verified selection token, invokes the companion Worker's
 * opt-in `POST /durable/read-task`, and returns a read-only finding.
 * Never grants edit, draft-save, or publish authority.
 */
export async function requestSelectedTitleRead({
  authority,
  workerFetch,
  workerToken,
  workerUrl = "https://worker.invalid",
  binding,
  siteId,
  actorId,
  target,
  grant,
  requestId,
  prompt,
  checkpoint = "none",
  ttlMs,
}) {
  if (!authority || typeof authority.issueSelection !== "function" || typeof workerFetch !== "function") {
    throw new TypeError("authority and workerFetch are required");
  }
  if (typeof workerToken !== "string" || !workerToken.trim()) {
    return { ok: false, status: 503, error: "PROVIDER_DISCONNECTED", reason: "disconnected" };
  }
  const issued = await authority.issueSelection({ actorId, target });
  if (!issued.ok) {
    return { ok: false, status: issued.status, error: issued.code, reason: issued.reason };
  }
  const endpoint = new URL("/durable/read-task", workerUrl).toString();
  const res = await workerFetch(endpoint, {
    method: "POST",
    headers: {
      authorization: `Bearer ${workerToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      action: "start",
      binding,
      site: siteId,
      actor: actorId,
      selectionToken: issued.selectionToken,
      requestId,
      prompt,
      target,
      grant,
      checkpoint,
      ...(ttlMs !== undefined ? { ttlMs } : {}),
    }),
  });
  let body;
  try {
    body = await res.json();
  } catch {
    return { ok: false, status: 503, error: "WORKER_UNAVAILABLE", reason: "unavailable" };
  }
  if (res.status !== 200 || !body?.ok) {
    return {
      ok: false,
      status: res.status,
      error: typeof body?.error === "string" ? body.error : "FORBIDDEN",
      reason: res.status === 409 ? "stale" : res.status === 422 ? "missing_field" : "restricted",
    };
  }
  if (body.status === "awaiting_resume") {
    return {
      ok: true,
      readOnly: true,
      taskId: body.taskId,
      submissionId: body.submissionId,
      status: body.status,
      readsCompleted: body.readsCompleted,
      target: { ...issued.target },
      blank: issued.blank,
    };
  }
  if (body.status !== "done" || body.readsCompleted !== 1 || typeof body.finding !== "string") {
    return { ok: false, status: 502, error: "TASK_FAILED", reason: "failed" };
  }
  return {
    ok: true,
    readOnly: true,
    taskId: body.taskId,
    submissionId: body.submissionId,
    status: "done",
    readsCompleted: 1,
    target: { ...issued.target },
    blank: issued.blank,
    finding: body.finding,
  };
}
