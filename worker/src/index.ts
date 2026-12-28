/**
 * Companion Cloudflare Worker + SQLite Durable Object (`EmDashPiDurableAgent`)
 * for `@dinkuskit/pi`.
 *
 * Deployed alongside an EmDash CMS site via the 1-Click "Deploy to Cloudflare"
 * button on the Pi Assistant admin page.
 */
export interface Env {
  PI_AGENT: DurableObjectNamespace;
  PI_WORKER_TOKEN?: string;
  AZURE_OPENAI_RESOURCE_NAME?: string;
  PI_DURABLE_READ_TASK_ENABLED?: string;
  EMDASH_SITE?: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
  EMDASH_SITE_URL?: string;
  EMDASH_SITE_TOKEN?: string;
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed = (await request.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export class EmDashPiDurableAgent {
  private native?: import("./native").NativePi;
  private durableRead?: import("./durable-read").DurableReadManager;
  private readonly ctx: DurableObjectState;
  private readonly env: Env;

  private readonly azureConfigured: boolean;

  constructor(ctx: DurableObjectState, env: Env) {
    this.azureConfigured = !!env?.AZURE_OPENAI_RESOURCE_NAME?.trim();
    this.ctx = ctx;
    this.env = env ?? ({} as Env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS turns (
        turn_id TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        steer_note TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS subscription_auth (
        provider_id TEXT PRIMARY KEY,
        auth_type TEXT NOT NULL,
        credential_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        written_at INTEGER NOT NULL DEFAULT 0
      );
    `);
    const columns = this.ctx.storage.sql.exec(`PRAGMA table_info(subscription_auth)`).toArray();
    const hasWrittenAt = columns.some(column => {
      if (!column || typeof column !== "object") return false;
      return (column as { name?: unknown }).name === "written_at";
    });
    if (!hasWrittenAt) {
      this.ctx.storage.sql.exec(
        `ALTER TABLE subscription_auth ADD COLUMN written_at INTEGER NOT NULL DEFAULT 0`,
      );
    }
  }

  private async getNative(): Promise<import("./native").NativePi> {
    const { NativePi } = await import("./native");
    this.native ??= new NativePi(this.ctx, this.azureConfigured);
    return this.native;
  }

  private async getDurableRead(): Promise<import("./durable-read").DurableReadManager> {
    const { DurableReadManager } = await import("./durable-read");
    this.durableRead ??= new DurableReadManager(this.ctx, this.env, () => this.getNative());
    return this.durableRead;
  }

  async alarm(): Promise<void> {
    if (this.env.PI_DURABLE_READ_TASK_ENABLED !== "true") return;
    const manager = await this.getDurableRead();
    await manager.alarm();
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/pi") {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = await readJsonBody(request);
      if (!body) return new Response(null, { status: 400 });
      try {
        const native = await this.getNative();
        const result = await native.handle(body);
        return Response.json(result, { headers: { "cache-control": "no-store" } });
      } catch {
        // SDK errors can contain private provider payloads.
        return Response.json({ ok: false }, { status: 503 });
      }
    }
    if (url.pathname === "/durable/read-task") {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = await readJsonBody(request);
      if (!body) return new Response(null, { status: 400 });
      try {
        const manager = await this.getDurableRead();
        return await manager.handle(body);
      } catch {
        // Never leak internal SDK or provider error payloads.
        return Response.json({ ok: false }, { status: 503, headers: { "cache-control": "no-store" } });
      }
    }
    if (request.method === "GET" && url.pathname === "/auth/status") {
      const rows = this.ctx.storage.sql
        .exec(`SELECT provider_id, auth_type, updated_at FROM subscription_auth ORDER BY updated_at DESC`)
        .toArray();
      return Response.json({
        ok: true,
        authenticated: rows.length > 0,
        providers: rows,
      });
    }
    if (request.method === "POST" && url.pathname === "/auth/store") {
      const body = await readJsonBody(request);
      if (!body) return Response.json({ ok: false, error: "INVALID_BODY" }, { status: 400 });
      const providerId = body.providerId === undefined ? "openai-codex" : body.providerId;
      if (typeof providerId !== "string" || !providerId.trim() || providerId.trim() !== providerId) {
        return Response.json({ ok: false, error: "INVALID_PROVIDER" }, { status: 400 });
      }
      const authType =
        typeof body.authType === "string" && body.authType.length > 0 ? body.authType : "oauth";
      // Legacy clients omit the version. They may update legacy rows only.
      const writtenAt = body.writtenAt === undefined ? 0 : body.writtenAt;
      // Allow ordinary clock skew, but never let a far-future copy lock a row.
      if (typeof writtenAt !== "number" || !Number.isSafeInteger(writtenAt) ||
          writtenAt < 0 || writtenAt > Date.now() + 60_000) {
        return Response.json({ ok: false, error: "INVALID_VERSION" }, { status: 400 });
      }
      const existing = this.ctx.storage.sql
        .exec(`SELECT written_at FROM subscription_auth WHERE provider_id = ?`, providerId)
        .toArray();
      const storedRow = existing[0];
      const storedWrittenAt =
        storedRow && typeof storedRow === "object"
          ? (storedRow as { written_at?: unknown }).written_at
          : undefined;
      if (typeof storedWrittenAt === "number" && storedWrittenAt > 0 && writtenAt <= storedWrittenAt) {
        return Response.json({ ok: false, error: "STALE_CREDENTIAL" }, { status: 409 });
      }
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO subscription_auth (provider_id, auth_type, credential_json, updated_at, written_at) VALUES (?, ?, ?, ?, ?)`,
        providerId,
        authType,
        JSON.stringify(body.credential ?? {}),
        new Date().toISOString(),
        writtenAt,
      );
      return Response.json({ ok: true, providerId, authType });
    }
    if (request.method === "POST" && url.pathname === "/turn") {
      const body = await readJsonBody(request);
      if (!body) return Response.json({ ok: false, error: "INVALID_BODY" }, { status: 400 });
      const turnId =
        typeof body.turnId === "string" && body.turnId.length > 0 ? body.turnId : `turn_${Date.now()}`;
      const model =
        typeof body.model === "string" && body.model.length > 0
          ? body.model
          : "openai-codex/gpt-6.1-sol:high";
      const prompt = typeof body.prompt === "string" ? body.prompt : "";
      const whenBusy = typeof body.whenBusy === "string" ? body.whenBusy : "steer";
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO turns (turn_id, model, prompt, status, created_at) VALUES (?, ?, ?, 'running', ?)`,
        turnId,
        model,
        prompt,
        new Date().toISOString(),
      );
      return Response.json({
        ok: true,
        turnId,
        model,
        whenBusy,
        status: "running",
      });
    }
    return Response.json({ ok: true, service: "dinkus-pi-worker" });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const auth = request.headers.get("authorization");
    const pathname = new URL(request.url).pathname;
    const storing = request.method === "POST" && pathname === "/auth/store";
    const native = pathname === "/pi";
    const durableRead = pathname === "/durable/read-task";
    if (((native || durableRead) && (!env.PI_WORKER_TOKEN?.trim() || env.PI_WORKER_TOKEN === "default")) ||
        (storing && !env.PI_WORKER_TOKEN) ||
        (env.PI_WORKER_TOKEN && auth !== `Bearer ${env.PI_WORKER_TOKEN}`)) {
      return Response.json({ ok: false, error: "UNAUTHORIZED" }, { status: 401 });
    }
    if (durableRead && env.PI_DURABLE_READ_TASK_ENABLED !== "true") {
      return Response.json({ ok: false, error: "DISABLED" }, { status: 404, headers: { "cache-control": "no-store" } });
    }
    const id = env.PI_AGENT.idFromName("default");
    const stub = env.PI_AGENT.get(id);
    return stub.fetch(request);
  },
};
