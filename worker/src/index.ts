/**
 * Companion Cloudflare Worker + SQLite Durable Object (`EmDashPiDurableAgent`)
 * for `@dinkuskit/pi`.
 *
 * Deployed alongside an EmDash CMS site via the 1-Click "Deploy to Cloudflare"
 * button on the Pi Assistant admin page.
 */
import { createHash, timingSafeEqual } from "node:crypto";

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

function sha256(value: string) {
  return createHash("sha256").update(value).digest();
}

function isAuthorized(request: Request, env: Env): boolean {
  const token = env.PI_WORKER_TOKEN;
  if (typeof token !== "string" || !token || token !== token.trim() || token === "default") return false;
  const presented = request.headers.get("authorization") ?? "";
  // Fixed-width digests keep the comparison independent of either length.
  return timingSafeEqual(sha256(presented), sha256(`Bearer ${token}`));
}

function notFound(error = "NOT_FOUND"): Response {
  return Response.json({ ok: false, error }, { status: 404, headers: { "cache-control": "no-store" } });
}

export class EmDashPiDurableAgent {
  private native?: import("./native").NativePi;
  private durableRead?: import("./durable-read").DurableReadManager;
  private conversations?: import("./conversations").ConversationsManager;
  private readTaskAlarmAt?: number;
  private readonly ctx: DurableObjectState;
  private readonly env: Env;

  private readonly azureConfigured: boolean;

  constructor(ctx: DurableObjectState, env: Env) {
    this.azureConfigured = !!env?.AZURE_OPENAI_RESOURCE_NAME?.trim();
    this.ctx = ctx;
    this.env = env ?? ({} as Env);
    // Older objects may still hold `turns` and `subscription_auth` tables.
    // Leave those rows untouched.
  }

  private async getNative(): Promise<import("./native").NativePi> {
    const { NativePi } = await import("./native");
    this.native ??= new NativePi(this.ctx, this.azureConfigured);
    return this.native;
  }

  private async getDurableRead(): Promise<import("./durable-read").DurableReadManager> {
    const { DurableReadManager } = await import("./durable-read");
    this.durableRead ??= new DurableReadManager(
      this.ctx,
      this.env,
      () => this.getNative(),
      at => this.syncAlarm({ readTaskAt: at ?? null }),
    );
    return this.durableRead;
  }

  private async getConversations(): Promise<import("./conversations").ConversationsManager> {
    const { ConversationsManager } = await import("./conversations");
    this.conversations ??= new ConversationsManager(
      this.ctx,
      this.env,
      () => this.getNative(),
      { scheduleAlarm: () => this.syncAlarm() },
    );
    return this.conversations;
  }

  private nextConversationReceiptExpiry(): number | undefined {
    const sql = (this.ctx.storage as unknown as {
      sql?: { exec(query: string, ...bindings: Array<string | number>): { toArray(): Array<Record<string, unknown>> } };
    })?.sql;
    if (!sql) return undefined;
    let nextAt: number | undefined;
    for (const table of ["pi_conv_receipts", "pi_conv_stream_events"]) {
      const exists = sql.exec(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        table,
      ).toArray();
      if (exists.length === 0) continue;
      const rows = sql.exec(`SELECT MIN(expires_at) AS next_at FROM ${table}`).toArray();
      const candidate = rows[0]?.next_at;
      if (typeof candidate === "number" && Number.isFinite(candidate)) {
        nextAt = nextAt === undefined ? candidate : Math.min(nextAt, candidate);
      }
    }
    return nextAt;
  }

  private pruneExpiredConversationReceipts(): void {
    if (this.conversations) {
      this.conversations.pruneExpiredReceipts();
      return;
    }
    const sql = (this.ctx.storage as unknown as {
      sql?: { exec(query: string, ...bindings: Array<string | number>): { toArray(): unknown[] } };
    })?.sql;
    if (!sql) return;
    const now = Date.now();
    // Cold wake: no conversation turn is in flight in this isolate, so any
    // pending consumed-request marker from an interrupted run is uncertain.
    const consumedExists = sql.exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_conv_consumed_requests'",
    ).toArray();
    if (consumedExists.length > 0) {
      sql.exec("UPDATE pi_conv_consumed_requests SET state = 'uncertain' WHERE state = 'pending'");
    }
    const receiptsExists = sql.exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_conv_receipts'",
    ).toArray();
    const eventsExists = sql.exec(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'pi_conv_stream_events'",
    ).toArray();
    if (eventsExists.length > 0 && receiptsExists.length > 0) {
      sql.exec(
        `DELETE FROM pi_conv_stream_events
         WHERE receipt_key IN (SELECT receipt_key FROM pi_conv_receipts WHERE expires_at <= ?)`,
        now,
      );
    }
    if (receiptsExists.length > 0) {
      sql.exec("DELETE FROM pi_conv_receipts WHERE expires_at <= ?", now);
    }
    if (eventsExists.length > 0) {
      sql.exec("DELETE FROM pi_conv_stream_events WHERE expires_at <= ?", now);
    }
  }

  async syncAlarm(update?: { readTaskAt?: number | null; fromAlarm?: boolean }): Promise<void> {
    const storage = this.ctx.storage as unknown as {
      getAlarm?: () => Promise<number | null>;
      setAlarm?: (scheduledTime: number) => Promise<void>;
      deleteAlarm?: () => Promise<void>;
    };
    if (typeof storage.setAlarm !== "function" || typeof storage.deleteAlarm !== "function") return;
    const fromReadTask = update !== undefined && "readTaskAt" in update;
    const fromAlarm = update?.fromAlarm === true;
    if (fromReadTask) {
      this.readTaskAlarmAt = update.readTaskAt ?? undefined;
    }

    const convAt = this.nextConversationReceiptExpiry();
    let target: number | undefined;
    if (this.readTaskAlarmAt !== undefined && convAt !== undefined) {
      target = Math.min(this.readTaskAlarmAt, convAt);
    } else {
      target = this.readTaskAlarmAt ?? convAt;
    }

    // Preserve any earlier persisted alarm (e.g., from DurableReadManager before
    // a cold wake) so conversation receipt expiry never clobbers an earlier alarm.
    if (!fromReadTask && !fromAlarm && typeof storage.getAlarm === "function") {
      const existing = await storage.getAlarm();
      if (typeof existing === "number" && Number.isFinite(existing) && existing > Date.now()) {
        target = target === undefined ? existing : Math.min(existing, target);
      }
    }

    if (target === undefined) await storage.deleteAlarm();
    else await storage.setAlarm(target);
  }

  async alarm(): Promise<void> {
    this.pruneExpiredConversationReceipts();
    if (this.env.PI_DURABLE_READ_TASK_ENABLED === "true") {
      const manager = await this.getDurableRead();
      await manager.alarm();
    }
    await this.syncAlarm({ fromAlarm: true });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/pi") {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = await readJsonBody(request);
      if (!body) return new Response(null, { status: 400 });
      try {
        // The page may ask for the site's read-only tools. Without any, the
        // same question is answered as before and the reply says why.
        const lookup = body.action === "turn" && body.siteLookups !== undefined
          ? await (await this.getConversations()).lookUp(body) : undefined;
        const result = lookup && "answered" in lookup ? lookup.answered : {
          ...await (await this.getNative()).handle(body),
          ...(lookup ? { lookups: { status: lookup.skipped } } : {}),
        };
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
    if (url.pathname === "/conversations") {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = await readJsonBody(request);
      if (!body) return new Response(null, { status: 400 });
      try {
        const manager = await this.getConversations();
        return await manager.handle(body);
      } catch {
        // Never leak internal SDK, provider, or site error payloads.
        return Response.json({ ok: false }, { status: 503, headers: { "cache-control": "no-store" } });
      }
    }
    if (url.pathname === "/conversations/stream") {
      if (request.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
      try {
        const manager = await this.getConversations();
        return await manager.handleStream(request);
      } catch {
        // Never leak internal SDK, provider, or site error payloads.
        return Response.json({ ok: false }, { status: 503, headers: { "cache-control": "no-store" } });
      }
    }
    return notFound();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Authenticate every request before routing or Durable Object lookup.
    if (!isAuthorized(request, env)) {
      return Response.json({ ok: false, error: "UNAUTHORIZED" }, {
        status: 401,
        headers: { "cache-control": "no-store", "www-authenticate": "Bearer" },
      });
    }
    const { pathname } = new URL(request.url);
    if (pathname === "/health") {
      if (request.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
      return Response.json({ ok: true, service: "dinkus-pi-worker" }, { headers: { "cache-control": "no-store" } });
    }
    if (
      pathname !== "/pi" &&
      pathname !== "/durable/read-task" &&
      pathname !== "/conversations" &&
      pathname !== "/conversations/stream"
    ) {
      return notFound();
    }
    if (pathname === "/durable/read-task" && env.PI_DURABLE_READ_TASK_ENABLED !== "true") {
      return notFound("DISABLED");
    }
    const id = env.PI_AGENT.idFromName("default");
    const stub = env.PI_AGENT.get(id);
    return stub.fetch(request);
  },
};
