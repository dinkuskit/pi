import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import type { Models } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  GenerationTask,
  Harness,
  ToolTask,
  createRegistry,
  defineDoc,
  defineExtension,
  defineSignal,
  defineTask,
  defineTool,
  hook,
  hookTask,
  section,
  type AfterToolsDecision,
  type ConversationId,
  type EntryId,
  type SettledSubmissionRecord,
  type SubmissionId,
  type TaskId,
  type Wake,
} from "@earendil-works/pi-durable";
import {
  openDurableObjectSqliteStorage,
  type DurableObjectSqliteStorage,
} from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { NativePi } from "./native";
import type { Scope } from "./provider";

const BINDING_RE = /^[a-zA-Z0-9_-]{16,64}$/;
const SITE_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const ACTOR_RE = /^[a-zA-Z0-9._:@-]{1,128}$/;
const REQUEST_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const TASK_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;
const COLLECTION_RE = /^[a-z][a-z0-9_]{0,62}$/;
const LOCALE_RE = /^[a-zA-Z0-9_-]{2,35}$/;
const FIELD_RE = /^[a-z][a-zA-Z0-9_]{0,62}$/;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const TOKEN_WHITESPACE_RE = /[\s\u0000-\u001f\u007f-\u009f]/;

const DEFAULT_TTL_MS = 300_000;
const MIN_TTL_MS = 1_000;
const MAX_TTL_MS = 300_000;
const MAX_DEADLINE_WINDOW_MS = 25_000;
const MAX_FIELD_VALUE_CHARS = 16_384;
const HEARTBEAT_MS = 60_000;

export type ReadTarget = {
  collection: string;
  id: string;
  locale: string;
  rev: string;
  field: string;
};

export type GrantRef = {
  scope: Scope;
  id: string;
  providerId: string;
  modelId: string;
};

type CheckpointMode = "none" | "after_read";
type AuthorizePhase = "start" | "before_tool" | "after_tool" | "resume" | "status" | "result";
type TaskLifecycleStatus = "running" | "awaiting_resume" | "done" | "denied" | "stale" | "expired" | "failed";

type TaskIndexEntry = {
  taskId: string;
  binding: string;
  site: string;
  actor: string;
  conversationId: ConversationId;
  submissionId: SubmissionId;
  requestId: string;
  expiresAt: number;
};

type ReadTaskIndex = {
  tasks: Record<string, TaskIndexEntry>;
  byRequest: Record<string, string>;
};

type ReadTaskState = {
  taskId: string;
  binding: string;
  site: string;
  actor: string;
  requestId: string;
  target: ReadTarget;
  grant: GrantRef;
  checkpoint: CheckpointMode;
  expiresAt: number;
  submissionId: SubmissionId;
  readsCompleted: number;
  status: TaskLifecycleStatus;
  finding?: string;
  errorCode?: string;
};

export interface DurableReadEnv {
  PI_WORKER_TOKEN?: string;
  PI_DURABLE_READ_TASK_ENABLED?: string;
  EMDASH_SITE?: { fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> };
  EMDASH_SITE_URL?: string;
  EMDASH_SITE_TOKEN?: string;
}

type ActiveInvocation = {
  conversationId: ConversationId;
  binding: string;
  site: string;
  actor: string;
  target: ReadTarget;
  selectionToken: string;
  models: Models;
  signal: AbortSignal;
};

type SiteErrorCode = "FORBIDDEN" | "STALE_TARGET" | "MISSING_FIELD";
type SiteErrorResult = { ok: false; status: 403 | 409 | 422; code: SiteErrorCode };
type SiteAuthResult = { ok: true } | SiteErrorResult;
type SiteReadResult = { ok: true; value: string } | SiteErrorResult;

const ReadTaskIndexDoc = defineDoc<ReadTaskIndex>({
  kind: "emdash.read_task_index",
  version: 1,
  scope: "session",
  initial: () => ({ tasks: {}, byRequest: {} }),
  checkpointWhen: () => false,
});

const ReadTaskDoc = defineDoc<ReadTaskState>({
  kind: "emdash.read_task",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({
    taskId: "",
    binding: "",
    site: "",
    actor: "",
    requestId: "",
    target: { collection: "", id: "", locale: "", rev: "", field: "" },
    grant: { scope: "personal", id: "", providerId: "", modelId: "" },
    checkpoint: "none",
    expiresAt: 0,
    submissionId: 0 as SubmissionId,
    readsCompleted: 0,
    status: "running",
  }),
  checkpointWhen: () => false,
});

const ResumeSignal = defineSignal({
  name: "emdash.read_task.resume",
  version: 1,
  schema: {
    type: "object",
    properties: { approved: { type: "boolean" } },
    required: ["approved"],
    additionalProperties: false,
  },
});

const POST_READ_GATE_TASK_NAME = "emdash.post_read_gate";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  const set = new Set(allowed);
  return Object.keys(obj).every(key => set.has(key));
}

function nonEmptyNoControl(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  if (!value || value.length > max || value.trim() !== value || CONTROL_CHAR_RE.test(value)) {
    return undefined;
  }
  return value;
}

function parseSelectionToken(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length < 1 || value.length > 4096) return undefined;
  if (TOKEN_WHITESPACE_RE.test(value)) return undefined;
  return value;
}

function parseTarget(raw: unknown): ReadTarget | undefined {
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
  if (typeof field !== "string" || !FIELD_RE.test(field)) return undefined;
  return { collection, id: cleanId, locale, rev: cleanRev, field };
}

function parseGrant(raw: unknown): GrantRef | undefined {
  if (!isPlainRecord(raw) || !hasOnlyKeys(raw, ["scope", "id", "providerId", "modelId"])) {
    return undefined;
  }
  const { scope, id, providerId, modelId } = raw;
  if (scope !== "personal" && scope !== "store") return undefined;
  const cleanId = nonEmptyNoControl(id, 256);
  const cleanProvider = nonEmptyNoControl(providerId, 128);
  const cleanModel = nonEmptyNoControl(modelId, 256);
  if (!cleanId || !cleanProvider || !cleanModel) return undefined;
  return { scope, id: cleanId, providerId: cleanProvider, modelId: cleanModel };
}

function targetsEqual(a: ReadTarget, b: ReadTarget): boolean {
  return (
    a.collection === b.collection &&
    a.id === b.id &&
    a.locale === b.locale &&
    a.rev === b.rev &&
    a.field === b.field
  );
}

function grantsEqual(a: GrantRef, b: GrantRef): boolean {
  return (
    a.scope === b.scope &&
    a.id === b.id &&
    a.providerId === b.providerId &&
    a.modelId === b.modelId
  );
}

function parsePrompt(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\r\n?/g, "\n").trim();
  if (!trimmed || trimmed.length > 500 || CONTROL_CHAR_RE.test(trimmed)) return undefined;
  return trimmed;
}

function requestKey(binding: string, site: string, actor: string, requestId: string): string {
  return `${binding}\0${site}\0${actor}\0${requestId}`;
}

function extractAssistantText(content: readonly { type: string; text?: unknown }[]): string {
  return content
    .flatMap(block => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
    .join("")
    .trim();
}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function createSiteAuthority(env: DurableReadEnv) {
  const workerToken = env.PI_WORKER_TOKEN?.trim();
  const siteToken = env.EMDASH_SITE_TOKEN?.trim();
  if (siteToken && workerToken && siteToken === workerToken) return undefined;

  let baseUrl: string | undefined;
  let fetcher: ((input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) | undefined;
  if (env.EMDASH_SITE && typeof env.EMDASH_SITE.fetch === "function") {
    baseUrl = "https://emdash-site.internal";
    fetcher = (input, init) => env.EMDASH_SITE!.fetch(input, init);
  } else if (env.EMDASH_SITE_URL?.trim() && siteToken) {
    try {
      const parsed = new URL(env.EMDASH_SITE_URL.trim());
      if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
        return undefined;
      }
      baseUrl = parsed.origin + parsed.pathname.replace(/\/+$/, "");
      fetcher = (input, init) => fetch(input, init);
    } catch {
      return undefined;
    }
  }
  if (!baseUrl || !fetcher) return undefined;

  async function post(path: "/authorize" | "/read-field", payload: Record<string, unknown>, signal?: AbortSignal) {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (siteToken) headers.authorization = `Bearer ${siteToken}`;
    return fetcher!(`${baseUrl}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      redirect: "manual",
      signal,
    });
  }

  return {
    async authorize(
      input: {
        site: string;
        actor: string;
        phase: AuthorizePhase;
        selectionToken: string;
        target: ReadTarget;
      },
      signal?: AbortSignal,
    ): Promise<SiteAuthResult> {
      try {
        const res = await post("/authorize", input, signal);
        if (res.status === 409) return { ok: false, status: 409, code: "STALE_TARGET" };
        if (res.status === 422) return { ok: false, status: 422, code: "MISSING_FIELD" };
        if (res.status !== 200) return { ok: false, status: 403, code: "FORBIDDEN" };
        const body = (await res.json()) as unknown;
        if (isPlainRecord(body) && body.ok === true) return { ok: true };
        return { ok: false, status: 403, code: "FORBIDDEN" };
      } catch {
        return { ok: false, status: 403, code: "FORBIDDEN" };
      }
    },

    async readField(
      input: {
        site: string;
        actor: string;
        selectionToken: string;
        target: ReadTarget;
      },
      signal?: AbortSignal,
    ): Promise<SiteReadResult> {
      try {
        const res = await post("/read-field", input, signal);
        if (res.status === 409) return { ok: false, status: 409, code: "STALE_TARGET" };
        if (res.status === 422) return { ok: false, status: 422, code: "MISSING_FIELD" };
        if (res.status !== 200) return { ok: false, status: 403, code: "FORBIDDEN" };
        const body = (await res.json()) as unknown;
        if (!isPlainRecord(body) || body.ok !== true) {
          return { ok: false, status: 403, code: "FORBIDDEN" };
        }
        if (
          body.collection !== input.target.collection ||
          body.id !== input.target.id ||
          body.locale !== input.target.locale ||
          body.rev !== input.target.rev ||
          body.field !== input.target.field ||
          typeof body.value !== "string" ||
          body.value.length > MAX_FIELD_VALUE_CHARS
        ) {
          return { ok: false, status: 409, code: "STALE_TARGET" };
        }
        return { ok: true, value: body.value };
      } catch {
        return { ok: false, status: 403, code: "FORBIDDEN" };
      }
    },
  };
}

export function isDurableReadTaskEnabled(env: DurableReadEnv): boolean {
  return env.PI_DURABLE_READ_TASK_ENABLED === "true";
}

export class DurableReadManager {
  private readonly ctx: DurableObjectState;
  private readonly env: DurableReadEnv;
  private readonly getNative: () => Promise<NativePi>;
  private readonly site: ReturnType<typeof createSiteAuthority>;
  private readonly emptyModels: Models;
  private readonly scheduleAlarm?: (at: number | undefined) => Promise<void>;
  private harness?: Harness;
  private opening?: Promise<Harness>;
  private active?: ActiveInvocation;
  private queue: Promise<unknown> = Promise.resolve();
  private queueDepth = 0;

  constructor(
    ctx: DurableObjectState,
    env: DurableReadEnv,
    getNative: () => Promise<NativePi>,
    scheduleAlarm?: (at: number | undefined) => Promise<void>,
  ) {
    this.ctx = ctx;
    this.env = env;
    this.getNative = getNative;
    this.scheduleAlarm = scheduleAlarm;
    this.site = createSiteAuthority(env);
    this.emptyModels = createModels();
  }

  private enqueue<T>(operation: (waited: boolean) => Promise<T>): Promise<T> {
    const waited = this.queueDepth > 0;
    this.queueDepth += 1;
    const run = async () => {
      try {
        return await operation(waited);
      } finally {
        this.queueDepth -= 1;
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private async armWake(wake: Wake): Promise<void> {
    const heartbeat = wake.active ? Date.now() + HEARTBEAT_MS : undefined;
    const at =
      heartbeat === undefined || wake.at === undefined
        ? (heartbeat ?? wake.at)
        : Math.min(heartbeat, wake.at);
    if (this.scheduleAlarm) {
      await this.scheduleAlarm(at);
      return;
    }
    const storage = this.ctx.storage as unknown as {
      setAlarm?: (scheduledTime: number) => Promise<void>;
      deleteAlarm?: () => Promise<void>;
    };
    if (typeof storage.setAlarm !== "function" || typeof storage.deleteAlarm !== "function") return;
    if (at === undefined) await storage.deleteAlarm();
    else await storage.setAlarm(at);
  }

  private activeFor(doc: ReadTaskState | undefined, conversationId: ConversationId): ActiveInvocation | undefined {
    const current = this.active;
    if (!current || !doc || !doc.taskId) return undefined;
    if (
      current.conversationId !== conversationId ||
      current.binding !== doc.binding ||
      current.site !== doc.site ||
      current.actor !== doc.actor ||
      !targetsEqual(current.target, doc.target)
    ) {
      return undefined;
    }
    return current;
  }

  private async openHarness(): Promise<Harness> {
    if (this.harness) return this.harness;
    if (this.opening) return this.opening;
    this.opening = (async () => {
      const site = this.site;
      const contentGetTool = defineTool({
        name: "content_get",
        description:
          "Read the single explicitly editor-selected saved field via EmDash content_get. Accepts no arguments; the target is fixed by the site authority.",
        parameters: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        callers: ["model"],
        replay: "safe",
        execute: async (_args, api, context) => {
          const doc = await api.snapshot(ReadTaskDoc, api.conversationId, context);
          const current = this.activeFor(doc, api.conversationId);
          if (!site || !doc || !current || api.now() >= doc.expiresAt) {
            const code = doc && api.now() >= doc.expiresAt ? "EXPIRED" : "FORBIDDEN";
            await api.commit(async tx => {
              const state = await tx.doc(ReadTaskDoc, api.conversationId);
              state.errorCode = code;
              state.status = code === "EXPIRED" ? "expired" : "denied";
            }, context);
            return {
              isError: true,
              output: [{ type: "text", text: "Access denied." }],
              control: { terminate: true },
            };
          }
          const result = await site.readField(
            {
              site: doc.site,
              actor: doc.actor,
              selectionToken: current.selectionToken,
              target: doc.target,
            },
            current.signal,
          );
          if (!result.ok) {
            await api.commit(async tx => {
              const state = await tx.doc(ReadTaskDoc, api.conversationId);
              state.errorCode = result.code;
              state.status = result.code === "STALE_TARGET" ? "stale" : result.code === "MISSING_FIELD" ? "failed" : "denied";
            }, context);
            return {
              isError: true,
              output: [{ type: "text", text: "Selected field unavailable." }],
              control: { terminate: true },
            };
          }
          await api.commit(async tx => {
            const state = await tx.doc(ReadTaskDoc, api.conversationId);
            state.readsCompleted += 1;
          }, context);
          return {
            output: [{ type: "text", text: result.value }],
          };
        },
      });

      const PostReadGateTask = defineTask<
        { pauseAfterRead: boolean; expiresAt: number },
        { phase: "gate" } | { phase: "verify" },
        AfterToolsDecision | null
      >({
        name: POST_READ_GATE_TASK_NAME,
        version: 1,
        initial: () => ({ phase: "gate" }),
        phases: {
          gate: async (task, runtime, context) => {
            const doc = await runtime.snapshot(ReadTaskDoc, runtime.conversationId, context);
            if (!doc || doc.errorCode) {
              await runtime.commit(
                () => ({
                  status: "terminal",
                  outcome: { status: "completed", result: { terminate: true } },
                }),
                context,
              );
              return;
            }
            if (task.input.pauseAfterRead) {
              await runtime.commit(
                () => ({
                  status: "sleeping",
                  signals: [ResumeSignal.key("resume")],
                  until: task.input.expiresAt,
                  checkpoint: { phase: "verify" },
                }),
                context,
              );
              return;
            }
            await runtime.commit(
              () => ({
                status: "running",
                checkpoint: { phase: "verify" },
              }),
              context,
            );
          },
          verify: async (task, runtime, context) => {
            const doc = await runtime.snapshot(ReadTaskDoc, runtime.conversationId, context);
            const expired = task.state.wake?.reason === "expired" || runtime.now() >= task.input.expiresAt;
            if (expired) {
              await runtime.commit(async tx => {
                const state = await tx.doc(ReadTaskDoc, runtime.conversationId);
                state.errorCode = "EXPIRED";
                state.status = "expired";
                return {
                  status: "terminal",
                  outcome: { status: "completed", result: { terminate: true } },
                };
              }, context);
              return;
            }
            const current = this.activeFor(doc, runtime.conversationId);
            const auth: SiteAuthResult =
              site && doc && current
                ? await site.authorize(
                    {
                      site: doc.site,
                      actor: doc.actor,
                      phase: "after_tool",
                      selectionToken: current.selectionToken,
                      target: doc.target,
                    },
                    current.signal,
                  )
                : { ok: false, status: 403, code: "FORBIDDEN" };
            if (!auth.ok) {
              await runtime.commit(async tx => {
                const state = await tx.doc(ReadTaskDoc, runtime.conversationId);
                state.errorCode = auth.code;
                state.status = auth.code === "STALE_TARGET" ? "stale" : auth.code === "MISSING_FIELD" ? "failed" : "denied";
                return {
                  status: "terminal",
                  outcome: { status: "completed", result: { terminate: true } },
                };
              }, context);
              return;
            }
            await runtime.commit(
              () => ({
                status: "terminal",
                outcome: { status: "completed", result: null },
              }),
              context,
            );
          },
        },
        abort: (_task, runtime, context) =>
          runtime.commit(
            () => ({
              status: "terminal",
              outcome: { status: "aborted" },
            }),
            context,
          ),
      });

      const extension = defineExtension({
        name: "emdash-read-task",
        sections: [
          section(
            "emdash-read-scope",
            () =>
              "You are performing a single read-only check on one explicitly editor-selected saved EmDash field. " +
              "Call content_get once with no arguments to read that bound field, then provide a concise read-only finding. " +
              "You cannot choose another target, modify content, or publish.",
          ),
        ],
        tools: [contentGetTool],
        tasks: [PostReadGateTask],
        hooks: [
          hook(ToolTask, {
            beforeTool: async (call, api, context) => {
              if (call.name !== "content_get") return { block: "Tool not permitted." };
              if (call.arguments && Object.keys(call.arguments).length > 0) {
                return { block: "Target parameters are not permitted." };
              }
              const doc = await api.snapshot(ReadTaskDoc, api.conversationId, context);
              if (!doc || doc.readsCompleted >= 1) {
                return { block: "Selected field was already read." };
              }
              const current = this.activeFor(doc, api.conversationId);
              if (!site || !current || api.now() >= doc.expiresAt) {
                return { block: "Authorization required." };
              }
              const allowed = await site.authorize(
                {
                  site: doc.site,
                  actor: doc.actor,
                  phase: "before_tool",
                  selectionToken: current.selectionToken,
                  target: doc.target,
                },
                current.signal,
              );
              if (!allowed.ok) {
                if (allowed.code !== "FORBIDDEN") {
                  await api.commit(async tx => {
                    const state = await tx.doc(ReadTaskDoc, api.conversationId);
                    state.errorCode = allowed.code;
                    state.status = allowed.code === "STALE_TARGET" ? "stale" : "failed";
                  }, context);
                }
                return { block: "Authorization denied." };
              }
              return undefined;
            },
          }),
          hook(GenerationTask, {
            afterTools: async (_assistant, _results, api, context) => {
              const doc = await api.snapshot(ReadTaskDoc, api.conversationId, context);
              if (!doc || !doc.taskId) return undefined;
              return {
                tasks: [
                  hookTask(PostReadGateTask, {
                    pauseAfterRead: doc.checkpoint === "after_read" && doc.readsCompleted === 1,
                    expiresAt: doc.expiresAt,
                  }),
                ],
              };
            },
          }),
        ],
      });

      const registry = createRegistry();
      registry.install(extension);

      const storage = await openDurableObjectSqliteStorage(
        this.ctx.storage as unknown as DurableObjectSqliteStorage,
        { prefix: "pi_durable_" },
      );
      const harness = await Harness.open(
        storage,
        {
          models: () => this.active?.models ?? this.emptyModels,
          registry,
          settings: {
            extensions: [extension],
            retry: { enabled: false, maxRetries: 0 },
            compaction: { enabled: false },
            toolExecution: "sequential",
            afterFailedRun: "withdraw",
            stream: { transport: "sse", maxRetries: 0 },
          },
          onWake: wake => {
            void this.armWake(wake).catch(() => {});
          },
          onReport: () => {},
        },
        BACKGROUND_CONTEXT,
      );
      this.harness = harness;
      return harness;
    })();
    try {
      return await this.opening;
    } finally {
      this.opening = undefined;
    }
  }

  /**
   * Handle scheduled Durable Object alarms for sleeping expiry tasks only.
   * Never authorizes reads or model calls: `this.active` is unset and
   * `this.emptyModels` has zero providers or credentials.
   */
  async alarm(): Promise<void> {
    if (!isDurableReadTaskEnabled(this.env) || !this.site) return;
    await this.enqueue(async () => {
      const harness = await this.openHarness();
      await this.armWake({ ...harness.wake(), active: true });
      harness.resume();
    });
  }

  async handle(body: Record<string, unknown>): Promise<Response> {
    if (!isDurableReadTaskEnabled(this.env)) {
      return jsonResponse({ ok: false, error: "DISABLED" }, 404);
    }
    if (!this.site) {
      return jsonResponse({ ok: false, error: "SITE_AUTHORITY_UNCONFIGURED" }, 503);
    }

    const action = body.action;
    const binding = body.binding;
    const siteId = body.site;
    const actor = body.actor;
    const selectionToken = parseSelectionToken(body.selectionToken);
    if (
      (action !== "start" && action !== "resume" && action !== "status" && action !== "result") ||
      typeof binding !== "string" ||
      !BINDING_RE.test(binding) ||
      typeof siteId !== "string" ||
      !SITE_RE.test(siteId) ||
      typeof actor !== "string" ||
      !ACTOR_RE.test(actor) ||
      !selectionToken
    ) {
      return jsonResponse({ ok: false, error: "INVALID_REQUEST" }, 400);
    }

    if (action === "start") {
      return this.handleStart(body, { binding, site: siteId, actor, selectionToken });
    }

    const taskId = body.taskId;
    if (typeof taskId !== "string" || !TASK_ID_RE.test(taskId)) {
      return jsonResponse({ ok: false, error: "INVALID_REQUEST" }, 400);
    }

    if (action === "status") {
      return this.handleStatus({ binding, site: siteId, actor, selectionToken, taskId });
    }
    if (action === "result") {
      return this.handleResult({ binding, site: siteId, actor, selectionToken, taskId });
    }
    return this.handleResume(body, { binding, site: siteId, actor, selectionToken, taskId });
  }

  private async lookupOwnedTask(
    harness: Harness,
    identity: { binding: string; site: string; actor: string; taskId: string },
  ): Promise<{ entry: TaskIndexEntry; doc: ReadTaskState } | undefined> {
    const index = await harness.snapshot(ReadTaskIndexDoc, BACKGROUND_CONTEXT);
    const entry = index?.tasks[identity.taskId];
    if (
      !entry ||
      entry.binding !== identity.binding ||
      entry.site !== identity.site ||
      entry.actor !== identity.actor
    ) {
      return undefined;
    }
    const doc = await harness.snapshot(ReadTaskDoc, entry.conversationId, BACKGROUND_CONTEXT);
    if (
      !doc ||
      doc.taskId !== identity.taskId ||
      doc.binding !== identity.binding ||
      doc.site !== identity.site ||
      doc.actor !== identity.actor
    ) {
      return undefined;
    }
    return { entry, doc };
  }

  private deadlineSignal(rawDeadlineAt: unknown): AbortSignal | undefined {
    const now = Date.now();
    if (rawDeadlineAt !== undefined) {
      if (typeof rawDeadlineAt !== "number" || !Number.isSafeInteger(rawDeadlineAt)) return undefined;
      const clamped = Math.min(rawDeadlineAt, now + MAX_DEADLINE_WINDOW_MS);
      if (clamped <= now) return AbortSignal.abort(new Error("Deadline expired"));
      return AbortSignal.timeout(clamped - now);
    }
    return AbortSignal.timeout(MAX_DEADLINE_WINDOW_MS);
  }

  // Check the persisted task, not a caller-supplied grant or a pre-queue authorization.
  private async checkTaskAccess(
    doc: ReadTaskState,
    selectionToken: string,
    phase: "status" | "resume" | "result",
    signal = AbortSignal.timeout(MAX_DEADLINE_WINDOW_MS),
  ): Promise<Models | Response> {
    const authorize = (phase: AuthorizePhase) => this.site!.authorize(
      { site: doc.site, actor: doc.actor, phase, selectionToken, target: doc.target },
      signal,
    );
    const auth = await authorize(phase);
    if (!auth.ok) {
      return jsonResponse({ ok: false, error: auth.code }, auth.status);
    }
    if (phase === "resume" && doc.status === "done") {
      const resultAuth = await authorize("result");
      if (!resultAuth.ok) {
        return jsonResponse({ ok: false, error: resultAuth.code }, resultAuth.status);
      }
    }
    const native = await this.getNative();
    const resolved = await native.resolveGrant({ binding: doc.binding, actor: doc.actor, ...doc.grant, signal });
    if (!resolved.ok) {
      return resolved.reason === "timeout"
        ? jsonResponse({ ok: false, error: "TIMEOUT" }, 408)
        : jsonResponse({ ok: false, error: "GRANT_REVOKED" }, 403);
    }
    if (phase !== "status" && (doc.status === "expired" || Date.now() >= doc.expiresAt)) {
      return jsonResponse({ ok: false, error: "EXPIRED" }, 403);
    }
    // Older tasks may have accepted assistant text without a successful field read.
    if (doc.status === "done" && (doc.readsCompleted !== 1 || !doc.finding || doc.errorCode)) {
      return jsonResponse({ ok: false, error: "TASK_FAILED" }, 502);
    }
    return resolved.models;
  }

  private async handleStatus(input: {
    binding: string;
    site: string;
    actor: string;
    selectionToken: string;
    taskId: string;
  }): Promise<Response> {
    const harness = await this.openHarness();
    const owned = await this.lookupOwnedTask(harness, input);
    if (!owned) return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
    const access = await this.checkTaskAccess(owned.doc, input.selectionToken, "status");
    if (access instanceof Response) return access;
    const status =
      owned.doc.status === "awaiting_resume" && Date.now() >= owned.doc.expiresAt
        ? "expired"
        : owned.doc.status;
    return jsonResponse({
      ok: true,
      taskId: owned.doc.taskId,
      submissionId: owned.doc.submissionId,
      status,
      readsCompleted: owned.doc.readsCompleted,
      expiresAt: owned.doc.expiresAt,
    });
  }

  private async handleResult(input: {
    binding: string;
    site: string;
    actor: string;
    selectionToken: string;
    taskId: string;
  }): Promise<Response> {
    const harness = await this.openHarness();
    const owned = await this.lookupOwnedTask(harness, input);
    if (!owned) return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
    const access = await this.checkTaskAccess(owned.doc, input.selectionToken, "result");
    if (access instanceof Response) return access;
    if (owned.doc.status !== "done" || typeof owned.doc.finding !== "string") {
      return jsonResponse(
        {
          ok: false,
          error: "NOT_READY",
          taskId: owned.doc.taskId,
          submissionId: owned.doc.submissionId,
          status: owned.doc.status,
        },
        409,
      );
    }
    return jsonResponse({
      ok: true,
      taskId: owned.doc.taskId,
      submissionId: owned.doc.submissionId,
      status: "done",
      target: owned.doc.target,
      readsCompleted: owned.doc.readsCompleted,
      finding: owned.doc.finding,
    });
  }

  private async handleStart(
    body: Record<string, unknown>,
    identity: { binding: string; site: string; actor: string; selectionToken: string },
  ): Promise<Response> {
    const requestId = body.requestId;
    const target = parseTarget(body.target);
    const grant = parseGrant(body.grant);
    const prompt = parsePrompt(body.prompt);
    const checkpoint: CheckpointMode | undefined =
      body.checkpoint === undefined
        ? "none"
        : body.checkpoint === "none" || body.checkpoint === "after_read"
          ? body.checkpoint
          : undefined;
    const ttlMs = body.ttlMs === undefined ? DEFAULT_TTL_MS : body.ttlMs;
    if (
      typeof requestId !== "string" ||
      !REQUEST_ID_RE.test(requestId) ||
      !target ||
      !grant ||
      !prompt ||
      !checkpoint ||
      typeof ttlMs !== "number" ||
      !Number.isSafeInteger(ttlMs) ||
      ttlMs < MIN_TTL_MS ||
      ttlMs > MAX_TTL_MS
    ) {
      return jsonResponse({ ok: false, error: "INVALID_REQUEST" }, 400);
    }
    const signal = this.deadlineSignal(body.deadlineAt);
    if (!signal) return jsonResponse({ ok: false, error: "INVALID_REQUEST" }, 400);
    if (signal.aborted) return jsonResponse({ ok: false, error: "TIMEOUT" }, 408);

    const authorized = await this.site!.authorize(
      {
        site: identity.site,
        actor: identity.actor,
        phase: "start",
        selectionToken: identity.selectionToken,
        target,
      },
      signal,
    );
    if (!authorized.ok) return jsonResponse({ ok: false, error: authorized.code }, authorized.status);

    return this.enqueue(async waited => {
      if (signal.aborted) return jsonResponse({ ok: false, error: "TIMEOUT" }, 408);
      const harness = await this.openHarness();
      const index = await harness.snapshot(ReadTaskIndexDoc, BACKGROUND_CONTEXT);
      const reqKey = requestKey(identity.binding, identity.site, identity.actor, requestId);
      const existingTaskId = index?.byRequest[reqKey];
      if (existingTaskId) {
        const owned = await this.lookupOwnedTask(harness, { ...identity, taskId: existingTaskId });
        if (!owned) return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
        if (!targetsEqual(owned.doc.target, target)) {
          return jsonResponse({ ok: false, error: "TARGET_MISMATCH" }, 409);
        }
        if (!grantsEqual(owned.doc.grant, grant)) {
          return jsonResponse({ ok: false, error: "GRANT_MISMATCH" }, 403);
        }
        const phase = owned.doc.status === "done" ? "result" : "status";
        const access = await this.checkTaskAccess(owned.doc, identity.selectionToken, phase, signal);
        if (access instanceof Response) return access;
        const status =
          owned.doc.status === "awaiting_resume" && Date.now() >= owned.doc.expiresAt
            ? "expired"
            : owned.doc.status;
        return jsonResponse({
          ok: true,
          reused: true,
          taskId: owned.doc.taskId,
          submissionId: owned.doc.submissionId,
          status,
          readsCompleted: owned.doc.readsCompleted,
          expiresAt: owned.doc.expiresAt,
          ...(status === "done" && owned.doc.finding !== undefined ? { finding: owned.doc.finding } : {}),
        });
      }

      if (waited) {
        const stillAuthorized = await this.site!.authorize(
          {
            site: identity.site,
            actor: identity.actor,
            phase: "start",
            selectionToken: identity.selectionToken,
            target,
          },
          signal,
        );
        if (!stillAuthorized.ok) return jsonResponse({ ok: false, error: stillAuthorized.code }, stillAuthorized.status);
      }

      const native = await this.getNative();
      const resolvedGrant = await native.resolveGrant({
        binding: identity.binding,
        actor: identity.actor,
        scope: grant.scope,
        id: grant.id,
        providerId: grant.providerId,
        modelId: grant.modelId,
        signal,
      });
      if (!resolvedGrant.ok) {
        return jsonResponse(
          { ok: false, error: resolvedGrant.reason === "timeout" ? "TIMEOUT" : "GRANT_INVALID" },
          resolvedGrant.reason === "timeout" ? 408 : 403,
        );
      }

      const taskId = `rt_${crypto.randomUUID().replaceAll("-", "")}`;
      const expiresAt = Date.now() + ttlMs;
      const conversation = await harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: {
            model: { provider: grant.providerId, modelId: grant.modelId },
            maxTurns: 2,
          },
          init: async (tx, conversationId) => {
            const state = await tx.doc(ReadTaskDoc, conversationId);
            state.taskId = taskId;
            state.binding = identity.binding;
            state.site = identity.site;
            state.actor = identity.actor;
            state.requestId = requestId;
            state.target = target;
            state.grant = grant;
            state.checkpoint = checkpoint;
            state.expiresAt = expiresAt;
            state.readsCompleted = 0;
            state.status = "running";
          },
        },
        BACKGROUND_CONTEXT,
      );

      const waitCtx = withAbortSignal(signal, BACKGROUND_CONTEXT);
      const watch = checkpoint === "after_read" ? await harness.watchTaskGraph(waitCtx) : undefined;
      let resolveParked: (() => void) | undefined;
      const parked = new Promise<"parked">(resolve => {
        resolveParked = () => resolve("parked");
      });
      const checkGraph = (tasks: Readonly<Record<string, { conversationId: ConversationId; kind: string; state: { status: string } }>>) => {
        for (const node of Object.values(tasks)) {
          if (
            node.conversationId === conversation.id &&
            node.kind === POST_READ_GATE_TASK_NAME &&
            node.state.status === "sleeping"
          ) {
            resolveParked?.();
            return;
          }
        }
      };
      if (watch) {
        checkGraph(watch.value.tasks);
        watch.start(async call => {
          if (call.kind === "value") checkGraph(call.value.tasks);
        });
      }

      this.active = {
        conversationId: conversation.id,
        binding: identity.binding,
        site: identity.site,
        actor: identity.actor,
        target,
        selectionToken: identity.selectionToken,
        models: resolvedGrant.models,
        signal,
      };

      try {
        await this.armWake({ ...harness.wake(), active: true });
        // Admit the submission and persist its index + task binding in one atomic commit.
        const submissionId = await harness.commit(async tx => {
          const id = await conversation.admit(tx, {
            type: "input",
            content: prompt,
            requestId,
            whenBusy: "reject",
          });
          const state = await tx.doc(ReadTaskDoc, conversation.id);
          state.submissionId = id;
          const idx = await tx.doc(ReadTaskIndexDoc);
          idx.tasks[taskId] = {
            taskId,
            binding: identity.binding,
            site: identity.site,
            actor: identity.actor,
            conversationId: conversation.id,
            submissionId: id,
            requestId,
            expiresAt,
          };
          idx.byRequest[reqKey] = taskId;
          return id;
        }, BACKGROUND_CONTEXT);
        const submission = await harness.submission(submissionId, BACKGROUND_CONTEXT);
        if (!submission) return jsonResponse({ ok: false, error: "TASK_FAILED" }, 502);
        harness.resume();

        if (checkpoint === "after_read") {
          const outcome = await Promise.race([
            parked,
            submission.wait(waitCtx).then(settled => ({ kind: "settled" as const, settled })),
          ]);
          if (outcome === "parked") {
            await conversation.commit(async tx => {
              const state = await tx.doc(ReadTaskDoc, conversation.id);
              if (state.status === "running") state.status = "awaiting_resume";
            }, BACKGROUND_CONTEXT);
            const doc = await harness.snapshot(ReadTaskDoc, conversation.id, BACKGROUND_CONTEXT);
            if (!doc) return jsonResponse({ ok: false, error: "TASK_FAILED" }, 502);
            const access = await this.checkTaskAccess(doc, identity.selectionToken, "status", signal);
            if (access instanceof Response) return access;
            const status =
              doc.status === "awaiting_resume" && Date.now() >= doc.expiresAt ? "expired" : doc.status;
            return jsonResponse({
              ok: true,
              taskId,
              submissionId: submission.id,
              status,
              readsCompleted: doc.readsCompleted,
              expiresAt,
            });
          }
          return this.finishSettled(harness, conversation.id, submission.id, outcome.settled, identity, signal);
        }

        const settled = await submission.wait(waitCtx);
        return this.finishSettled(harness, conversation.id, submission.id, settled, identity, signal);
      } catch (error) {
        if (signal.aborted) return jsonResponse({ ok: false, error: "TIMEOUT" }, 408);
        throw error;
      } finally {
        this.active = undefined;
        await watch?.stop().catch(() => {});
      }
    });
  }

  private async handleResume(
    body: Record<string, unknown>,
    identity: { binding: string; site: string; actor: string; selectionToken: string; taskId: string },
  ): Promise<Response> {
    const grant = parseGrant(body.grant);
    if (!grant) return jsonResponse({ ok: false, error: "INVALID_REQUEST" }, 400);
    const signal = this.deadlineSignal(body.deadlineAt);
    if (!signal) return jsonResponse({ ok: false, error: "INVALID_REQUEST" }, 400);
    if (signal.aborted) return jsonResponse({ ok: false, error: "TIMEOUT" }, 408);

    return this.enqueue(async () => {
      if (signal.aborted) return jsonResponse({ ok: false, error: "TIMEOUT" }, 408);
      const harness = await this.openHarness();
      const owned = await this.lookupOwnedTask(harness, identity);
      if (!owned) return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
      const { doc } = owned;

      if (!grantsEqual(doc.grant, grant)) {
        return jsonResponse({ ok: false, error: "GRANT_MISMATCH" }, 403);
      }
      const access = await this.checkTaskAccess(doc, identity.selectionToken, "resume", signal);
      if (access instanceof Response) return access;

      if (doc.status === "done" && typeof doc.finding === "string") {
        return jsonResponse({
          ok: true,
          taskId: doc.taskId,
          submissionId: doc.submissionId,
          priorStatus: "done",
          status: "done",
          readsCompleted: doc.readsCompleted,
          finding: doc.finding,
        });
      }

      if (doc.status === "denied") return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
      if (doc.status === "stale") return jsonResponse({ ok: false, error: "STALE_TARGET" }, 409);
      if (doc.errorCode === "MISSING_FIELD") return jsonResponse({ ok: false, error: "MISSING_FIELD" }, 422);
      if (doc.status === "failed") return jsonResponse({ ok: false, error: "TASK_FAILED" }, 502);

      const submission = await harness.submission(doc.submissionId, BACKGROUND_CONTEXT);
      if (!submission) return jsonResponse({ ok: false, error: "TASK_UNAVAILABLE" }, 404);
      const priorStatus = (await submission.status(BACKGROUND_CONTEXT)).status;

      const waitCtx = withAbortSignal(signal, BACKGROUND_CONTEXT);
      this.active = {
        conversationId: owned.entry.conversationId,
        binding: identity.binding,
        site: identity.site,
        actor: identity.actor,
        target: doc.target,
        selectionToken: identity.selectionToken,
        models: access,
        signal,
      };

      try {
        await this.armWake({ ...harness.wake(), active: true });
        const inspection = await harness.inspect(BACKGROUND_CONTEXT);
        const gateTask = inspection.tasks.find(
          item =>
            item.record.conversationId === owned.entry.conversationId &&
            item.record.kind === POST_READ_GATE_TASK_NAME &&
            item.state.kind === "sleeping",
        );
        if (gateTask) {
          const delivered = await harness.signal(
            gateTask.record.id as TaskId,
            ResumeSignal,
            "resume",
            { approved: true },
            BACKGROUND_CONTEXT,
          );
          if (delivered === "closed" || delivered === "not_found") {
            return jsonResponse({ ok: false, error: "EXPIRED" }, 403);
          }
        }
        harness.resume();
        const settled = await submission.wait(waitCtx);
        return this.finishSettled(
          harness,
          owned.entry.conversationId,
          submission.id,
          settled,
          identity,
          signal,
          priorStatus,
        );
      } catch (error) {
        if (signal.aborted) return jsonResponse({ ok: false, error: "TIMEOUT" }, 408);
        throw error;
      } finally {
        this.active = undefined;
      }
    });
  }

  private async finishSettled(
    harness: Harness,
    conversationId: ConversationId,
    submissionId: SubmissionId,
    settled: SettledSubmissionRecord,
    identity: { binding: string; site: string; actor: string; selectionToken: string },
    signal: AbortSignal,
    priorStatus?: string,
  ): Promise<Response> {
    const doc = await harness.snapshot(ReadTaskDoc, conversationId, BACKGROUND_CONTEXT);
    if (!doc) return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);

    if (doc.errorCode === "STALE_TARGET") {
      return jsonResponse({ ok: false, error: "STALE_TARGET" }, 409);
    }
    if (doc.errorCode === "MISSING_FIELD") {
      return jsonResponse({ ok: false, error: "MISSING_FIELD" }, 422);
    }
    if (doc.errorCode === "EXPIRED") {
      return jsonResponse({ ok: false, error: "EXPIRED" }, 403);
    }
    if (doc.errorCode === "FORBIDDEN") {
      return jsonResponse({ ok: false, error: "FORBIDDEN" }, 403);
    }

    if (settled.status !== "done" || settled.type !== "input" || doc.readsCompleted !== 1) {
      await harness.commit(async tx => {
        const state = await tx.doc(ReadTaskDoc, conversationId);
        state.status = "failed";
        state.errorCode = settled.status === "unanswered" ? settled.reason : "TASK_FAILED";
      }, BACKGROUND_CONTEXT);
      return jsonResponse({ ok: false, error: "TASK_FAILED", status: "failed" }, 502);
    }

    const conversation = await harness.conversation(conversationId, BACKGROUND_CONTEXT);
    if (!conversation) return jsonResponse({ ok: false, error: "TASK_FAILED" }, 502);
    const answerId: EntryId = settled.answer;
    const answerEntry = await conversation.commit(
      tx => tx.entry(AssistantEntry, answerId),
      BACKGROUND_CONTEXT,
    );
    const firstMessage = answerEntry?.model?.[0];
    const finding =
      firstMessage?.role === "assistant" ? extractAssistantText(firstMessage.content) : "";
    if (!finding) {
      await conversation.commit(async tx => {
        const state = await tx.doc(ReadTaskDoc, conversationId);
        state.status = "failed";
        state.errorCode = "EMPTY_FINDING";
      }, BACKGROUND_CONTEXT);
      return jsonResponse({ ok: false, error: "TASK_FAILED" }, 502);
    }

    // Recheck current rights BEFORE persisting or disclosing the final finding.
    const access = await this.checkTaskAccess(doc, identity.selectionToken, "result", signal);
    if (access instanceof Response) {
      const expired = Date.now() >= doc.expiresAt;
      const status =
        access.status === 409
          ? "stale"
          : access.status === 422
            ? "failed"
            : expired
              ? "expired"
              : "denied";
      const errorCode =
        access.status === 409
          ? "STALE_TARGET"
          : access.status === 422
            ? "MISSING_FIELD"
            : expired
              ? "EXPIRED"
              : "FORBIDDEN";
      await conversation.commit(async tx => {
        const state = await tx.doc(ReadTaskDoc, conversationId);
        state.status = status;
        state.errorCode = errorCode;
      }, BACKGROUND_CONTEXT);
      return access;
    }

    await conversation.commit(async tx => {
      const state = await tx.doc(ReadTaskDoc, conversationId);
      state.status = "done";
      state.finding = finding;
    }, BACKGROUND_CONTEXT);

    return jsonResponse({
      ok: true,
      taskId: doc.taskId,
      submissionId,
      ...(priorStatus ? { priorStatus } : {}),
      status: "done",
      readsCompleted: doc.readsCompleted,
      finding,
    });
  }
}
