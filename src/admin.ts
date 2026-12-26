import type { Block, BlockResponse, FormField } from "@emdash-cms/blocks/server";
import type { PluginContext, SandboxedRouteContext } from "emdash/plugin";
import {
  addProposal,
  decideProposal,
  isPendingProposal,
  MAX_PENDING_PROPOSALS,
  MAX_PROPOSAL_DECISIONS,
  reconcileProposals,
  type DecisionResult,
  type PendingProposal,
  type ProposalDecision,
  type ProposalLedger,
  type ProposalVerdict,
} from "../shared/proposals.js";

/** EmDash Editor role (40) and Administrator role (50). */
const EDITOR = 40;
const ADMIN = 50;

export const ONE_CLICK_DEPLOY_URL =
  "https://deploy.workers.cloudflare.com/?url=https://github.com/dinkuskit/pi/tree/main/worker";

export const SUPPORTED_PI_MODELS: Record<string, string> = {
  "openai-codex/gpt-6.1-sol:high": "OpenAI Codex — GPT-6.1 Sol (High)",
  "anthropic/claude-opus-4.6:high": "Anthropic — Claude Opus 4.6 (High)",
  "google/gemini-3.1-pro:high": "Google — Gemini 3.1 Pro (High)",
  "xai/grok-4.7:high": "xAI — Grok 4.7 (High)",
  "meta/muse-wonder-1.0:high": "Meta — Muse Wonder 1.0 (High)",
};

export interface PiDurableConnection {
  workerUrl: string;
  model: string;
  workerToken: string;
  /** Opaque setup identity, replaced when either Worker setting changes. */
  workerBinding?: string;
  authorityMode: "read_only" | "propose_with_approval";
  enabledCollections: string[];
  subscriptionAuth?: {
    providerId: string;
    authType: "oauth" | "api_key";
    label: string;
    connectedAt: string;
    access?: string;
    refresh?: string;
    expires?: number;
    apiKey?: string;
    generation?: number;
    writtenAt?: number;
    refreshClaim?: { id: string; until: number };
  };
}

export interface PendingOAuthSession {
  providerId: "openai-codex" | "anthropic" | "xai" | "meta";
  flow: "device_code" | "pkce_code";
  userCode?: string;
  verificationUri: string;
  deviceAuthId?: string;
  deviceCode?: string;
  verifier?: string;
  intervalSeconds: number;
  createdAt: string;
  generation?: number;
  workerBinding?: string;
}

export interface ActiveTurn {
  turnId: string;
  prompt: string;
  status: "running" | "steered" | "completed" | "failed" | "unconfirmed" | "truncated";
  lastUpdate: string;
  responseModel?: string;
  deadlineAt?: number;
  note?: string;
}

/** What the Approval Queue tab can show from the stored proposal record. */
export interface ProposalQueue {
  available: boolean;
  pending: PendingProposal[];
  decisions: ProposalDecision[];
  /** Stored entries this version cannot read. They are kept, not removed. */
  unreadable: number;
}

interface Action {
  type: "block_action";
  action_id: string;
  value?: unknown;
}
interface Submit {
  type: "form_submit";
  action_id: string;
  values: Record<string, unknown>;
}
type Interaction = { type: "page_load" } | { type: "panel_load" } | Action | Submit;

function parseInteraction(input: unknown): Interaction | null {
  if (typeof input !== "object" || input === null) return null;
  const value = input as Record<string, unknown>;
  if (value.type === "page_load") return { type: "page_load" };
  if (value.type === "panel_load") return { type: "panel_load" };
  if (value.type === "block_action" && typeof value.action_id === "string") {
    return { type: "block_action", action_id: value.action_id, value: value.value };
  }
  if (
    value.type === "form_submit" &&
    typeof value.action_id === "string" &&
    typeof value.values === "object" &&
    value.values !== null
  ) {
    return {
      type: "form_submit",
      action_id: value.action_id,
      values: value.values as Record<string, unknown>,
    };
  }
  return null;
}

function cleanText(value: unknown, max = 500): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\r\n?/g, "\n").trim();
  return trimmed.length > 0 &&
    trimmed.length <= max &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(trimmed)
    ? trimmed
    : undefined;
}

const header = (text: string): Block => ({ type: "header", text });
const context = (text: string): Block => ({ type: "context", text });
function replyPart(text: string): string {
  if (text.length <= 16_384) return text;
  // Split on a whole Unicode character at the Block Kit string limit.
  const encoder = new TextEncoder();
  const { read } = encoder.encodeInto(text, new Uint8Array(64 * 1024));
  const part = text.slice(0, read);
  // Leave room for the other blocks in the 256 KiB serialized response
  // even if control characters expand into six-byte JSON escapes.
  if (encoder.encode(JSON.stringify(part)).length > 144 * 1024) {
    return text.slice(0, encoder.encodeInto(text, new Uint8Array(20 * 1024)).read);
  }
  return part;
}

function bannerPreview(text: string): string {
  const part = replyPart(text);
  if (part === text) return text;
  const { read } = new TextEncoder().encodeInto(part, new Uint8Array(64 * 1024 - 32));
  return part.slice(0, read) + "\n… Preview shortened.";
}
const banner = (
  variant: "default" | "alert" | "error",
  title: string,
  description: string,
): Block => ({
  type: "banner",
  variant,
  title,
  description: bannerPreview(description),
});
const fields = (...pairs: [string, string][]): Block => ({
  type: "fields",
  fields: pairs.map(([label, value]) => ({ label, value })),
});

async function discoverSiteCollections(
  ctx: PluginContext,
): Promise<Array<{ slug: string; label: string }>> {
  try {
    const schemaApi = (ctx as unknown as {
      schema?: { listCollections?: () => Promise<Array<{ slug: string; label?: string; name?: string }>> };
    }).schema;
    if (schemaApi?.listCollections) {
      const list = await schemaApi.listCollections();
      if (Array.isArray(list) && list.length > 0) {
        return list.map(col => ({
          slug: col.slug,
          label: col.label ?? col.name ?? col.slug,
        }));
      }
    }
  } catch {
    // Fall back to default CMS collections when schema list is unavailable.
  }
  return [
    { slug: "pages", label: "Pages" },
    { slug: "posts", label: "Posts" },
  ];
}

function parseStoredConnection(raw: unknown): PiDurableConnection | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PiDurableConnection>;
    if (
      typeof parsed.workerUrl === "string" &&
      parsed.workerUrl.startsWith("https://") &&
      typeof parsed.model === "string" &&
      parsed.model in SUPPORTED_PI_MODELS
    ) {
      return {
        workerUrl: parsed.workerUrl,
        ...(typeof parsed.workerBinding === "string" ? { workerBinding: parsed.workerBinding } : {}),
        model: parsed.model,
        workerToken:
          typeof parsed.workerToken === "string" && parsed.workerToken.length > 0
            ? parsed.workerToken
            : "default",
        authorityMode:
          parsed.authorityMode === "propose_with_approval"
            ? "propose_with_approval"
            : "read_only",
        enabledCollections: Array.isArray(parsed.enabledCollections)
          ? parsed.enabledCollections.filter((item): item is string => typeof item === "string")
          : ["pages", "posts"],
        ...(parsed.subscriptionAuth && typeof parsed.subscriptionAuth === "object"
          ? { subscriptionAuth: parsed.subscriptionAuth }
          : {}),
      };
    }
  } catch {
    // Malformed settings require re-setup.
  }
  return null;
}

async function loadConnection(ctx: PluginContext): Promise<PiDurableConnection | null> {
  return parseStoredConnection(await ctx.settings.get("connection"));
}

type ConnectionUpdate =
  | { action: "write"; value: PiDurableConnection }
  | { action: "keep" }
  | { action: "abort" };

// A prompt has one shared Cloudflare allowance. Settings conflicts cost
// another read and write. Finish saving a rotated credential even if that
// leaves too few calls to start inference.
type PromptBudget = { spare: number };

async function persistConnection(
  ctx: PluginContext,
  update: (current: PiDurableConnection | null) => ConnectionUpdate,
  budget?: PromptBudget,
): Promise<{ status: "written" | "kept"; connection: PiDurableConnection } | { status: "aborted" }> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (attempt > 0 && budget) budget.spare -= 2;
    const existing = await ctx.settings.getVersioned<string>("connection");
    const current = parseStoredConnection(existing?.value);
    const decision = update(current);
    if (decision.action === "abort") return { status: "aborted" };
    if (decision.action === "keep") {
      return current ? { status: "kept", connection: current } : { status: "aborted" };
    }
    if (current && JSON.stringify(current) === JSON.stringify(decision.value)) {
      return { status: "kept", connection: current };
    }
    const written = await ctx.settings.compareAndSet(
      "connection",
      existing?.revision ?? null,
      JSON.stringify(decision.value),
    );
    if (written.applied) return { status: "written", connection: decision.value };
  }
  return { status: "aborted" };
}

function asPendingSession(value: unknown): PendingOAuthSession | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const providerId = record.providerId;
  const flow = record.flow;
  if (
    providerId !== "openai-codex" &&
    providerId !== "anthropic" &&
    providerId !== "xai" &&
    providerId !== "meta"
  ) {
    return null;
  }
  if ((flow !== "device_code" && flow !== "pkce_code") || typeof record.verificationUri !== "string") {
    return null;
  }
  if (!record.verificationUri.startsWith("https://")) return null;
  return {
    providerId,
    flow,
    verificationUri: record.verificationUri,
    intervalSeconds: typeof record.intervalSeconds === "number" ? record.intervalSeconds : 5,
    createdAt: typeof record.createdAt === "string" ? record.createdAt : new Date().toISOString(),
    ...(typeof record.userCode === "string" ? { userCode: record.userCode } : {}),
    ...(typeof record.deviceAuthId === "string" ? { deviceAuthId: record.deviceAuthId } : {}),
    ...(typeof record.deviceCode === "string" ? { deviceCode: record.deviceCode } : {}),
    ...(typeof record.verifier === "string" ? { verifier: record.verifier } : {}),
    ...(typeof record.workerBinding === "string" ? { workerBinding: record.workerBinding } : {}),
    ...(typeof record.generation === "number" ? { generation: record.generation } : {}),
  };
}

async function loadPendingVersioned(
  ctx: PluginContext,
  connection: PiDurableConnection,
): Promise<{ session: PendingOAuthSession; revision: string | null } | null> {
  if (!ctx.kv) return null;
  const row = await ctx.kv.getVersioned<unknown>("pending_oauth");
  if (!row) return null;
  const session = asPendingSession(row.value);
  // Unbound sessions belong only to an unchanged legacy setup. Both device
  // and PKCE flows check this before contacting their provider.
  if (!session || session.workerBinding !== connection.workerBinding) return null;
  if ((session.generation ?? 0) <= authGeneration(connection.subscriptionAuth)) return null;
  return { session, revision: row.revision };
}

const OPENAI_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const ANTHROPIC_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const XAI_CLIENT_ID = "b1a00492-073a-47ea-816f-4c329264a828";
const MUSE_CLIENT_ID = "1031625952748946";

function base64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

async function generatePKCE(): Promise<{ verifier: string; challenge: string }> {
  const verifierBytes = new Uint8Array(32);
  crypto.getRandomValues(verifierBytes);
  const verifier = base64urlEncode(verifierBytes);
  const data = new TextEncoder().encode(verifier);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const challenge = base64urlEncode(new Uint8Array(hashBuffer));
  return { verifier, challenge };
}

async function pluginFetch(
  ctx: PluginContext,
  url: string,
  init: RequestInit,
): Promise<Response> {
  // Worker and provider POSTs may contain private data in the body.
  // Only the originally selected endpoint should receive the request.
  const request: RequestInit = { ...init, redirect: "error" };
  if (ctx.http?.fetch) {
    return ctx.http.fetch(url, request);
  }
  return fetch(url, request);
}

const WORKER_SYNC_TIMEOUT_MS = 1_000;
type SyncResult = "synced" | "unavailable" | "changed";

async function copyCurrentCredential(
  ctx: PluginContext,
  saved: PiDurableConnection,
  signal: AbortSignal,
): Promise<SyncResult> {
  // The write may have committed long before its response arrived. Load the
  // destination and payload together, immediately before starting the copy.
  const connection = await loadConnection(ctx);
  if (signal.aborted) return "unavailable";
  const auth = connection?.subscriptionAuth;
  if (!connection || !auth?.writtenAt || connection.workerBinding !== saved.workerBinding ||
      connection.workerUrl !== saved.workerUrl || connection.workerToken !== saved.workerToken ||
      auth.providerId !== saved.subscriptionAuth?.providerId ||
      auth.generation !== saved.subscriptionAuth.generation ||
      auth.writtenAt !== saved.subscriptionAuth.writtenAt) return "changed";
  if (!connection.workerToken || connection.workerToken === "default") return "unavailable";
  const { providerId, authType, writtenAt } = auth;
  const credential = authType === "oauth"
    ? { type: authType, access: auth.access, refresh: auth.refresh, expires: auth.expires }
    : { type: authType, key: auth.apiKey };
  const baseUrl = connection.workerUrl.replace(/\/+$/, "");
  const response = await pluginFetch(ctx, `${baseUrl}/auth/store`, {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${connection.workerToken}`,
    },
    body: JSON.stringify({ providerId, authType, credential, writtenAt }),
  });
  if (!response.ok) return "unavailable";
  const ack = await readJsonObject(response);
  return ack?.ok === true && ack.providerId === providerId && ack.authType === authType
    ? "synced" : "unavailable";
}

async function syncCredentialToWorker(
  ctx: PluginContext,
  saved: PiDurableConnection,
): Promise<SyncResult> {
  // Also bound the wait when the sandbox transport ignores AbortSignal.
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<SyncResult>(resolve => {
      timer = setTimeout(() => {
        controller.abort();
        resolve("unavailable");
      }, WORKER_SYNC_TIMEOUT_MS);
    });
    return await Promise.race([copyCurrentCredential(ctx, saved, controller.signal), timeout]);
  } catch {
    return "unavailable";
  } finally {
    clearTimeout(timer);
  }
}

const REFRESH_SKEW_MS = 30_000;
const REFRESH_CLAIM_MS = 30_000;

function randomId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return base64urlEncode(bytes);
}

async function readJsonObject(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const parsed = (await response.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function oauthErrorCode(body: Record<string, unknown> | null): string | undefined {
  if (!body) return undefined;
  const error = body.error;
  if (typeof error === "string" && error.length > 0) return error;
  if (error && typeof error === "object" && !Array.isArray(error)) {
    const code = (error as Record<string, unknown>).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return undefined;
}

function devicePollKind(
  providerId: PendingOAuthSession["providerId"],
  status: number,
  body: Record<string, unknown> | null,
): "pending" | "terminal" | "retry" {
  const code = oauthErrorCode(body);
  if (
    code === "authorization_pending" ||
    code === "deviceauth_authorization_pending" ||
    code === "slow_down"
  ) {
    return "pending";
  }
  if (code === "access_denied" || code === "authorization_denied" || code === "expired_token") {
    return "terminal";
  }
  if (!code && providerId === "openai-codex" && (status === 403 || status === 404)) return "pending";
  return "retry";
}

function parseAnthropicAuthorization(input: string): { code?: string; state?: string } {
  try {
    const url = new URL(input);
    const code = url.searchParams.get("code");
    if (code) return { code, state: url.searchParams.get("state") ?? undefined };
  } catch {
    // Authorization paste is usually code#state rather than a URL.
  }
  if (input.includes("#")) {
    const [code, state] = input.split("#", 2);
    return { code: code || undefined, state: state || undefined };
  }
  if (input.includes("code=")) {
    const params = new URLSearchParams(input);
    return { code: params.get("code") ?? undefined, state: params.get("state") ?? undefined };
  }
  return { code: input };
}

type KvMutation<T> = T | "keep" | "delete";

async function mutateKey<T>(
  ctx: PluginContext,
  key: string,
  update: (current: T | null) => KvMutation<T>,
  budget?: PromptBudget,
): Promise<"stored" | "kept" | "deleted" | "unavailable"> {
  const kv = ctx.kv;
  if (!kv) return "unavailable";
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (attempt > 0 && budget) {
      if (budget.spare < 2) return "unavailable";
      budget.spare -= 2;
    }
    const row = await kv.getVersioned<T>(key);
    const current = row ? row.value : null;
    const revision = row?.revision ?? null;
    const next = update(current);
    if (next === "keep") return "kept";
    if (next === "delete") {
      if (!revision) return "deleted";
      const removed = await kv.compareAndDelete(key, revision);
      if (removed.applied) return "deleted";
      continue;
    }
    const written = await kv.compareAndSet(key, revision, next);
    if (written.applied) return "stored";
  }
  return "unavailable";
}

async function allocateGeneration(
  ctx: PluginContext,
  connection: PiDurableConnection,
  pending: PendingOAuthSession | null,
): Promise<number | null> {
  // Older builds could store an epoch value while leaving the counter behind.
  const floor = Math.max(authGeneration(connection.subscriptionAuth), pending?.generation ?? 0);
  let issued = 0;
  const result = await mutateKey<number>(ctx, "oauth_generation", current => {
    if (current !== null && !Number.isSafeInteger(current)) return "keep";
    issued = Math.max(current ?? 0, floor) + 1;
    return Number.isSafeInteger(issued) ? issued : "keep";
  });
  return result === "stored" ? issued : null;
}

async function takePendingRevision(ctx: PluginContext, revision: string | null): Promise<boolean> {
  if (!ctx.kv || !revision) return false;
  const result = await ctx.kv.compareAndDelete("pending_oauth", revision);
  return result.applied;
}

async function savePendingOAuth(
  ctx: PluginContext,
  connection: PiDurableConnection,
  generation: number | null,
  session: Omit<PendingOAuthSession, "generation">,
): Promise<PendingOAuthSession | null> {
  if (!ctx.kv || generation === null) return null;
  // The request started before the provider call. A late response cannot
  // recreate a superseded session, even if the newer attempt was cancelled.
  const row = await ctx.kv.getVersioned<PendingOAuthSession>("pending_oauth");
  const current = await loadConnection(ctx);
  if (!current || current.workerBinding !== connection.workerBinding ||
      authGeneration(current.subscriptionAuth) >= generation ||
      await ctx.kv.get<number>("oauth_generation") !== generation) return null;
  const next: PendingOAuthSession = { ...session, generation, workerBinding: connection.workerBinding };
  const stored = await ctx.kv.compareAndSet("pending_oauth", row?.revision ?? null, next);
  return stored.applied ? next : null;
}

function authGeneration(auth: PiDurableConnection["subscriptionAuth"] | undefined): number {
  // Unversioned settings precede legacy sessions (0) and all new attempts (1+).
  return typeof auth?.generation === "number" && Number.isFinite(auth.generation) ? auth.generation : -1;
}

function withoutClaim(
  auth: NonNullable<PiDurableConnection["subscriptionAuth"]>,
): NonNullable<PiDurableConnection["subscriptionAuth"]> {
  const next = { ...auth };
  delete next.refreshClaim;
  return next;
}

// Commit the Worker ordering value with the credential. A delayed settings
// response or two saves in one millisecond cannot reverse that order.
function nextWrittenAt(current: PiDurableConnection["subscriptionAuth"]): number {
  return Math.max(Date.now(), (current?.writtenAt ?? 0) + 1);
}

async function writeSubscription(
  ctx: PluginContext,
  connection: PiDurableConnection,
  auth: NonNullable<PiDurableConnection["subscriptionAuth"]>,
  generation: number | null,
): Promise<{ status: "stored" | "stale"; connection: PiDurableConnection } | { status: "failed" }> {
  if (generation === null || !Number.isSafeInteger(generation)) return { status: "failed" };
  const saved = await persistConnection(ctx, current => {
    if (!current || current.workerBinding !== connection.workerBinding) return { action: "abort" };
    if (authGeneration(current.subscriptionAuth) >= generation) return { action: "keep" };
    const subscriptionAuth = { ...auth, generation, writtenAt: nextWrittenAt(current.subscriptionAuth) };
    return { action: "write", value: { ...current, subscriptionAuth } };
  });
  if (saved.status === "aborted") return { status: "failed" };
  return { status: saved.status === "kept" ? "stale" : "stored", connection: saved.connection };
}

function tokenCredential(
  data: Record<string, unknown> | null,
  fallbackRefresh = "",
): { access: string; refresh: string; expires: number } | null {
  if (!data || typeof data.access_token !== "string" || data.access_token.length === 0) return null;
  const refresh =
    typeof data.refresh_token === "string" && data.refresh_token.length > 0
      ? data.refresh_token
      : fallbackRefresh;
  const expiresIn =
    typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0
      ? data.expires_in
      : 3600;
  return { access: data.access_token, refresh, expires: Date.now() + expiresIn * 1000 };
}

async function finishOAuth(
  ctx: PluginContext,
  connection: PiDurableConnection,
  pending: PendingOAuthSession,
  pendingRevision: string | null,
  label: string,
  credential: { access: string; refresh: string; expires: number },
): Promise<{ status: "stored" | "stale" | "failed"; connection: PiDurableConnection }> {
  // Both Cancel and Finish consume the same pending revision. Only the
  // winner may proceed, even if storing the credential takes a long time.
  if (!await takePendingRevision(ctx, pendingRevision)) {
    return { status: "stale", connection };
  }
  // Never assign a new attempt number at completion. The conditional write
  // compares this one against the latest settings on every retry.
  const generation = pending.generation ?? 0;
  const saved = await writeSubscription(
    ctx,
    connection,
    {
      providerId: pending.providerId,
      authType: "oauth",
      label,
      connectedAt: new Date().toISOString().slice(0, 10),
      access: credential.access,
      refresh: credential.refresh,
      expires: credential.expires,
    },
    generation,
  );
  if (saved.status !== "stored") {
    return saved.status === "failed"
      ? { status: "failed", connection }
      : { status: "stale", connection: saved.connection };
  }
  const sync = await syncCredentialToWorker(ctx, saved.connection);
  return { status: sync === "changed" ? "stale" : "stored", connection: saved.connection };
}

function needsRefresh(auth: PiDurableConnection["subscriptionAuth"] | undefined): boolean {
  // Meta device sign-in stores OAuth access and refresh values. A refresh
  // value is never a Muse identity bearer. There is no live Muse turn yet.
  if (!auth || auth.providerId === "meta" || auth.authType !== "oauth" || !auth.refresh || !auth.expires) return false;
  return Date.now() >= auth.expires - REFRESH_SKEW_MS;
}

async function refreshFromProvider(
  ctx: PluginContext,
  providerId: string,
  refreshToken: string,
): Promise<{ access: string; refresh: string; expires: number } | null> {
  if (providerId === "openai-codex") {
    const response = await pluginFetch(ctx, "https://auth.openai.com/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: OPENAI_CLIENT_ID,
        refresh_token: refreshToken,
      }).toString(),
    });
    if (!response.ok) return null;
    return tokenCredential(await readJsonObject(response), refreshToken);
  }
  if (providerId === "anthropic") {
    const response = await pluginFetch(ctx, "https://platform.claude.com/v1/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        client_id: ANTHROPIC_CLIENT_ID,
        refresh_token: refreshToken,
      }),
    });
    if (!response.ok) return null;
    return tokenCredential(await readJsonObject(response), refreshToken);
  }
  if (providerId === "xai") {
    const response = await pluginFetch(ctx, "https://auth.x.ai/oauth2/token", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: XAI_CLIENT_ID,
        refresh_token: refreshToken,
      }).toString(),
    });
    if (!response.ok) return null;
    return tokenCredential(await readJsonObject(response), refreshToken);
  }
  return null;
}

async function clearRefreshClaim(
  ctx: PluginContext,
  connection: PiDurableConnection,
  claimId: string,
  budget: PromptBudget,
): Promise<PiDurableConnection> {
  const saved = await persistConnection(ctx, current => {
    const auth = current?.subscriptionAuth;
    if (!auth?.refreshClaim || auth.refreshClaim.id !== claimId) return { action: "keep" };
    return { action: "write", value: { ...(current ?? connection), subscriptionAuth: withoutClaim(auth) } };
  }, budget);
  return saved.status === "aborted" ? connection : saved.connection;
}

async function ensureFreshSubscription(
  ctx: PluginContext,
  connection: PiDurableConnection,
  budget: PromptBudget,
): Promise<{ connection: PiDurableConnection; error?: string }> {
  if (!needsRefresh(connection.subscriptionAuth)) return { connection };
  // Claim and save (two calls each), refresh, and check and sync the Worker.
  budget.spare -= 7;
  const claimId = randomId();
  const until = Date.now() + REFRESH_CLAIM_MS;
  const claim = await persistConnection(ctx, current => {
    if (!current) return { action: "abort" };
    const auth = current.subscriptionAuth;
    if (!needsRefresh(auth) || !auth?.refresh) return { action: "keep" };
    if (auth.refreshClaim && auth.refreshClaim.until > Date.now() && auth.refreshClaim.id !== claimId) {
      return { action: "keep" };
    }
    return {
      action: "write",
      value: { ...current, subscriptionAuth: { ...auth, refreshClaim: { id: claimId, until } } },
    };
  }, budget);
  if (claim.status === "aborted") {
    return { connection, error: "Could not refresh the subscription token. Try again." };
  }
  if (claim.status === "kept") {
    if (!needsRefresh(claim.connection.subscriptionAuth)) return { connection: claim.connection };
    return { connection: claim.connection, error: "Subscription token is refreshing. Try again in a moment." };
  }
  const auth = claim.connection.subscriptionAuth;
  if (!auth?.refresh) return { connection: claim.connection, error: "Subscription refresh token is missing." };
  const previousRefresh = auth.refresh;
  try {
    const refreshed = await refreshFromProvider(ctx, auth.providerId, previousRefresh);
    if (!refreshed) {
      const cleared = await clearRefreshClaim(ctx, claim.connection, claimId, budget);
      if (auth.expires && Date.now() >= auth.expires) {
        return { connection: cleared, error: "Subscription token expired and refresh failed. Sign in again." };
      }
      return { connection: cleared };
    }
    const saved = await persistConnection(ctx, current => {
      if (!current?.subscriptionAuth) return { action: "abort" };
      const currentAuth = current.subscriptionAuth;
      if (currentAuth.refreshClaim?.id !== claimId || currentAuth.refresh !== previousRefresh) {
        return { action: "keep" };
      }
      return {
        action: "write",
        value: {
          ...current,
          subscriptionAuth: withoutClaim({
            ...currentAuth,
            access: refreshed.access,
            refresh: refreshed.refresh,
            expires: refreshed.expires,
            writtenAt: nextWrittenAt(currentAuth),
          }),
        },
      };
    }, budget);
    if (saved.status === "aborted") {
      return {
        connection: claim.connection,
        error: "Refreshed the subscription but could not store the new token. Sign in again if the next prompt fails.",
      };
    }
    if (saved.status === "kept") {
      return { connection: saved.connection, error: "The subscription changed during refresh. Try again." };
    }
    if (await syncCredentialToWorker(ctx, saved.connection) === "changed") {
      return { connection: saved.connection, error: "The subscription changed during refresh. Try again." };
    }
    return { connection: saved.connection };
  } catch (err) {
    const cleared = await clearRefreshClaim(ctx, claim.connection, claimId, budget);
    return {
      connection: cleared,
      error: `Subscription refresh failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function extractOpenAIAccountId(accessToken: string): string | undefined {
  try {
    const parts = accessToken.split(".");
    if (parts.length < 2 || !parts[1]) return undefined;
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const decoded = JSON.parse(atob(padded)) as Record<string, unknown>;
    const authClaim = decoded["https://api.openai.com/auth"] as
      | { chatgpt_account_id?: string }
      | undefined;
    return typeof authClaim?.chatgpt_account_id === "string"
      ? authClaim.chatgpt_account_id
      : undefined;
  } catch {
    return undefined;
  }
}

function reportedModel(value: unknown, requested: string): string {
  return typeof value === "string" && /^[a-zA-Z0-9_./:@-]{1,80}$/.test(value) ? value : requested;
}

function parseCodexStream(rawSse: string, requested: string): TurnResult {
  let deltas = "";
  let completedText = "";
  let responseModel = requested;
  let finished = false;
  for (const line of rawSse.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (payload === "[DONE]") {
      finished = true;
      break;
    }
    if (!payload) continue;
    try {
      const evt = JSON.parse(payload) as Record<string, unknown>;
      if ((evt.type === "response.output_text.delta" || evt.type === "response.refusal.delta") &&
          typeof evt.delta === "string") {
        deltas += evt.delta;
      } else if (evt.type === "response.refusal.done" && typeof evt.refusal === "string") {
        if (!deltas) deltas = evt.refusal;
      } else if (evt.type === "response.completed" || evt.type === "response.done" ||
          evt.type === "response.incomplete") {
        const respObj = evt.response as {
          status?: string;
          model?: string;
          incomplete_details?: { reason?: string };
          output?: Array<Record<string, unknown>>;
        } | undefined;
        responseModel = reportedModel(respObj?.model, requested);
        const limited = respObj?.incomplete_details?.reason === "max_output_tokens";
        if (!limited && (evt.type === "response.incomplete" ||
            (respObj?.status && respObj.status !== "completed"))) return UNCONFIRMED;
        if (Array.isArray(respObj?.output)) {
          for (const item of respObj.output) {
            const content = item.content as Array<Record<string, unknown>> | undefined;
            if (Array.isArray(content)) {
              for (const part of content) {
                if ((!part.type || part.type === "output_text") && typeof part.text === "string") {
                  completedText += part.text;
                } else if (part.type === "refusal" && typeof part.refusal === "string") {
                  completedText += part.refusal;
                }
              }
            }
          }
        }
        if (limited) {
          const reply = (completedText || deltas).trim();
          return reply ? { status: "truncated", reply, responseModel } : {
            status: "failed", responseModel,
            reply: "Codex reached its output limit before producing text. Ask for a shorter response.",
          };
        }
        finished = true;
      } else if (evt.type === "error" || evt.error || evt.type === "response.failed") {
        const response = evt.response;
        return rejectionGuidance(null, response && typeof response === "object"
          ? response as Record<string, unknown> : evt);
      }
    } catch {
      return UNCONFIRMED;
    }
  }
  const reply = (completedText || deltas).trim();
  return finished && reply ? { status: "completed", reply, responseModel } : UNCONFIRMED;
}

function providerMatchesModel(connection: PiDurableConnection): boolean {
  return !connection.subscriptionAuth ||
    connection.model.split("/")[0] === connection.subscriptionAuth.providerId;
}

type TurnResult = Pick<ActiveTurn, "status" | "responseModel"> & { reply: string };
const UNCONFIRMED: TurnResult = {
  status: "unconfirmed",
  reply: "The provider may have received this prompt. Check before retrying to avoid sending it twice.",
};

async function providerFailure(response: Response): Promise<TurnResult & { modelUnavailable?: boolean }> {
  const { status } = response;
  if (status < 400 || status >= 500 || status === 408) return UNCONFIRMED;
  return rejectionGuidance(status, await readJsonObject(response));
}

function rejectionGuidance(
  status: number | null, body: Record<string, unknown> | null,
): TurnResult & { modelUnavailable?: boolean } {
  // Classify locally. Provider messages can quote the submitted text or key.
  // Only our own recovery instructions and the HTTP status leave this helper.
  const error = body?.error;
  const detail = error && typeof error === "object" ? error as Record<string, unknown> : body;
  const reason = [detail?.code, detail?.type, detail?.message, body?.detail, error]
    .filter(field => typeof field === "string").join(" ").toLowerCase().replace(/[_-]/g, " ");
  const failed = (message: string): TurnResult => ({
    status: "failed", reply: status === null ? message : `${message} (HTTP ${status})`,
  });
  if (status === 401 || /authentication|invalid api key/.test(reason)) {
    return failed("Authentication failed. Sign in again or check the provider key.");
  }
  if (status === 402 || /credit balance|billing|insufficient (credits|quota)/.test(reason)) {
    return failed("Check the provider credit balance and billing settings before retrying.");
  }
  if (status === 403 || /permission/.test(reason)) {
    return failed("Permission denied. Check access to this model in the provider account.");
  }
  if (status === 429 || /rate limit/.test(reason)) return failed("Provider rate limit reached. Wait before retrying.");
  if (status === 413 || /context length|too many tokens|prompt is too long/.test(reason)) {
    return failed("The request is too long. Shorten the prompt before retrying.");
  }
  if (status === 404 || /model (not found|is not supported|is unavailable)|unsupported model/.test(reason)) {
    return { ...failed("The model is unavailable. Select a supported model and check access."), modelUnavailable: true };
  }
  if (status === null && !/invalid request/.test(reason)) return UNCONFIRMED;
  return failed("Invalid request. Check the selected model and prompt before retrying.");
}

async function executeModelTurn(
  ctx: PluginContext,
  connection: PiDurableConnection,
  prompt: string,
  collections: Array<{ slug: string; label: string }>,
  canDispatch: () => Promise<boolean>,
): Promise<TurnResult> {
  const subAuth = connection.subscriptionAuth;
  if (!subAuth) {
    return { status: "running", reply: "Saved locally. Connect a provider to send a prompt." };
  }
  const token = subAuth.access || subAuth.apiKey;
  if (!token) {
    return {
      status: "failed",
      reply:
        "The provider sign-in needs to be renewed. The prompt was not sent.",
    };
  }

  const collectionSummary =
    collections.length > 0
      ? collections.map(c => `${c.label} (slug: ${c.slug})`).join(", ")
      : connection.enabledCollections.join(", ");
  const systemInstructions = `You are Pi Assistant inside an EmDash CMS store admin workspace. Active site collections: ${collectionSummary}. Enabled side-panel collections: ${connection.enabledCollections.join(", ")}. Authority mode: ${connection.authorityMode}. Respond concisely and helpfully.`;

  try {
    if (subAuth.providerId === "openai-codex") {
      const activeToken = token;
      const accountId = extractOpenAIAccountId(activeToken);
      const preferredModel = connection.model.replace(/^[^/]+\//, "").replace(/:.*$/, "");
      const candidates = Array.from(
        new Set([preferredModel, "gpt-5.3-codex", "gpt-5.2-codex", "codex-mini-latest"]),
      );

      for (const candidateModel of candidates) {
        const headers: Record<string, string> = {
          authorization: `Bearer ${activeToken}`,
          "openai-beta": "responses=experimental",
          originator: "pi",
          accept: "text/event-stream",
          "content-type": "application/json",
        };
        if (accountId) {
          headers["chatgpt-account-id"] = accountId;
        }
        const resp = await pluginFetch(ctx, "https://chatgpt.com/backend-api/codex/responses", {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: candidateModel,
            store: false,
            stream: true,
            instructions: systemInstructions,
            input: [
              {
                role: "user",
                content: [{ type: "input_text", text: prompt }],
              },
            ],
            text: { verbosity: "low" },
          }),
        });
        if (!resp.ok) {
          const failure = await providerFailure(resp);
          if (failure.modelUnavailable && candidateModel !== candidates.at(-1) && await canDispatch()) continue;
          return failure;
        }
        // An accepted prompt with a missing or partial stream must not
        // trigger another model request.
        return parseCodexStream(await resp.text(), candidateModel);
      }
      return { status: "failed", reply: "OpenAI Codex rejected the request." };
    }

    if (subAuth.providerId === "anthropic") {
      const model = "claude-sonnet-4-20250514";
      const resp = await pluginFetch(ctx, "https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          ...(subAuth.authType === "oauth"
            ? { authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" }
            : { "x-api-key": token }),
        },
        body: JSON.stringify({
          model,
          max_tokens: 512,
          messages: [{ role: "user", content: prompt }],
        }),
      });
      if (!resp.ok) return providerFailure(resp);
      const data = (await resp.json()) as { model?: string; content?: Array<{ text?: string }>; stop_reason?: string };
      const responseModel = reportedModel(data.model, model);
      const text = data.content?.map(c => c.text ?? "").join("").trim();
      if (text && data.stop_reason === "max_tokens") return { status: "truncated", reply: text, responseModel };
      return text ? { status: "completed", reply: text, responseModel } : UNCONFIRMED;
    }

    if (subAuth.providerId === "xai") {
      const model = "grok-3-mini";
      const resp = await pluginFetch(ctx, "https://api.x.ai/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: prompt }],
        }),
      });
      if (!resp.ok) return providerFailure(resp);
      const data = (await resp.json()) as {
        model?: string;
        choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
      };
      const responseModel = reportedModel(data.model, model);
      const choice = data.choices?.[0];
      const text = choice?.message?.content?.trim();
      if (text && choice?.finish_reason === "length") return { status: "truncated", reply: text, responseModel };
      return text ? { status: "completed", reply: text, responseModel } : UNCONFIRMED;
    }
  } catch {
    return UNCONFIRMED;
  }

  return {
    status: "failed",
    reply: `Pi Durable has no live turn path for ${subAuth.providerId}. The prompt was not sent.`,
  };
}

const PROPOSALS_KEY = "proposal_ledger";
const LEGACY_PROPOSALS_KEY = "pending_proposals";
/** Block Kit caps a response at 2,000 nodes, so long queues are shown in part. */
const VISIBLE_PROPOSALS = 20;
/** Position of the Approval Queue panel in `workspacePage`. */
const APPROVAL_TAB = 2;

function proposalQueue(ledger: ProposalLedger | null): ProposalQueue {
  if (!ledger) return { available: false, pending: [], decisions: [], unreadable: 0 };
  const pending = ledger.pending.filter(isPendingProposal);
  return {
    available: true,
    pending,
    decisions: ledger.decisions,
    unreadable: ledger.pending.length - pending.length,
  };
}

async function loadProposals(ctx: PluginContext): Promise<ProposalQueue> {
  if (!ctx.kv) return proposalQueue(null);
  try {
    const [current, legacy] = await Promise.all([ctx.kv.get(PROPOSALS_KEY), ctx.kv.get(LEGACY_PROPOSALS_KEY)]);
    return proposalQueue(reconcileProposals(current, legacy));
  } catch {
    return proposalQueue(null);
  }
}

type ProposalWrite = "saved" | "kept" | "no_storage" | "unreadable" | "conflict" | "uncertain";

/** Applies one versioned write. Only "saved" means the change was stored. */
async function updateProposals(
  ctx: PluginContext,
  update: (ledger: ProposalLedger) => ProposalLedger | null,
): Promise<ProposalWrite> {
  if (!ctx.kv) return "no_storage";
  let unreadable = false;
  try {
    const legacy = await ctx.kv.get(LEGACY_PROPOSALS_KEY);
    const result = await mutateKey<unknown>(ctx, PROPOSALS_KEY, current => {
      const ledger = reconcileProposals(current, legacy);
      unreadable = ledger === null;
      return (ledger && update(ledger)) ?? "keep";
    });
    if (result === "stored") return "saved";
    if (result === "kept") return unreadable ? "unreadable" : "kept";
    return "conflict";
  } catch {
    // The host may have applied the write before the call failed.
    return "uncertain";
  }
}

function proposalWriteError(result: Exclude<ProposalWrite, "saved" | "kept">): string {
  switch (result) {
    case "no_storage":
      return "Plugin storage is unavailable, so nothing was saved.";
    case "unreadable":
      return "The stored approval queue could not be read, so it was left unchanged.";
    case "conflict":
      return "The approval queue kept changing, so nothing was saved. Try again.";
    case "uncertain":
      return "Storage failed, so the save could not be confirmed. Check the approval queue before trying again.";
  }
}

async function reviewProposal(
  ctx: PluginContext,
  value: unknown,
  verdict: ProposalVerdict,
  reviewerId: string | undefined,
): Promise<{ queue: ProposalQueue; toast: NonNullable<BlockResponse["toast"]> }> {
  if (!reviewerId) {
    return {
      queue: await loadProposals(ctx),
      toast: { type: "error", message: "Sign in to review this proposal. No decision was recorded." },
    };
  }
  const proposalId = cleanText(value, 120);
  if (!proposalId || proposalId !== value) {
    return {
      queue: await loadProposals(ctx),
      toast: { type: "error", message: "No proposal was selected, so no decision was recorded." },
    };
  }
  let outcome: DecisionResult = { status: "not_found" };
  const result = await updateProposals(ctx, ledger => {
    outcome = decideProposal(ledger, proposalId, verdict, new Date().toISOString(), reviewerId);
    return outcome.status === "recorded" ? outcome.ledger : null;
  });
  // Assigned inside the callback, which control-flow analysis cannot see.
  const decided = outcome as DecisionResult;
  if (result === "saved" && decided.status === "recorded") {
    return {
      queue: proposalQueue(decided.ledger),
      toast: {
        type: "success",
        message: `${verdict === "approved" ? "Approval" : "Rejection"} recorded. No content was changed.`,
      },
    };
  }
  const queue = await loadProposals(ctx);
  if (result !== "saved" && result !== "kept") {
    return { queue, toast: { type: "error", message: proposalWriteError(result) } };
  }
  if (decided.status === "already_decided") {
    const { decision, decidedAt } = decided.previous;
    return {
      queue,
      toast:
        decision === verdict
          ? { type: "info", message: `This proposal was already ${decision} at ${decidedAt}.` }
          : {
              type: "error",
              message: `This proposal was already ${decision} at ${decidedAt}. Your decision was not recorded.`,
            },
    };
  }
  return {
    queue,
    toast: {
      type: "error",
      message: "This proposal is no longer in the queue, so no decision was recorded.",
    },
  };
}

async function loadActiveTurn(ctx: PluginContext): Promise<ActiveTurn | null> {
  if (!ctx.kv) return null;
  const raw = await ctx.kv.get("active_turn");
  if (!raw || typeof raw !== "object") return null;
  return raw as ActiveTurn;
}

export function setupPage(
  isAdmin: boolean,
  collections: Array<{ slug: string; label: string }>,
  failure?: string,
): BlockResponse {
  const blocks: Block[] = [header("Pi Assistant")];

  if (failure) {
    blocks.push(banner("error", "Could not save Pi connection", failure));
  }

  blocks.push({
    type: "stats",
    items: [
      {
        label: "Connection Status",
        value: "Awaiting Worker",
        description: "Deploy companion Worker in 1 click",
        trend: "neutral",
      },
      {
        label: "Durable Runtime",
        value: "Pi Durable + SQLite",
        description: "@earendil-works/pi-durable on Cloudflare DO",
      },
      {
        label: "Safety Posture",
        value: "Approval Gated",
        description: "WAITING_FOR_HUMAN cards before edits",
        trend: "up",
      },
    ],
  });

  if (!isAdmin) {
    blocks.push(
      context(
        "Ask an Administrator of this site to deploy and connect the Pi Worker on this page.",
      ),
    );
    return { blocks };
  }

  const leftColumn: Block[] = [
    {
      type: "empty",
      size: "base",
      title: "Step 1 — Deploy Companion Worker",
      description:
        "Creates a private Git repo and deploys the serverless Pi Durable SQLite Durable Object to your Cloudflare account.",
      actions: [
        {
          type: "link",
          label: "1-Click Deploy Pi Worker to Cloudflare",
          target: { kind: "external", url: ONE_CLICK_DEPLOY_URL },
          appearance: "primary",
        },
      ],
    },
    {
      type: "table",
      page_action_id: "setup_steps_noop",
      columns: [
        { key: "step", label: "Step", format: "badge" },
        { key: "screen", label: "Cloudflare Screen" },
        { key: "action", label: "What to Do", format: "code" },
      ],
      rows: [
        {
          step: "1. Deploy",
          screen: "Set up application",
          action: "Keep Access OFF, Root '/'",
        },
        {
          step: "2. Enable URL",
          screen: "Worker → Domains tab",
          action: "Toggle Production *.workers.dev ON",
        },
        {
          step: "3. Connect",
          screen: "EmDash (right column)",
          action: "Paste https://...workers.dev URL",
        },
      ],
    },
  ];

  const rightColumn: Block[] = [
    header("Step 2 — Connect Worker & Subscription"),
    {
      type: "form",
      block_id: "pi-connect-form",
      fields: [
        {
          type: "text_input",
          action_id: "workerUrl",
          label: "Pi Worker HTTPS URL",
          placeholder: "https://dinkus-pi-worker.your-subdomain.workers.dev",
        },
        {
          type: "select",
          action_id: "model",
          label: "Pi Subscription Model",
          initial_value: "openai-codex/gpt-6.1-sol:high",
          options: Object.entries(SUPPORTED_PI_MODELS).map(([value, label]) => ({
            value,
            label,
          })),
        },
        {
          type: "select",
          action_id: "authorityMode",
          label: "Starting Authority Mode",
          initial_value: "read_only",
          options: [
            { label: "Read-only (inspect & answer only)", value: "read_only" },
            {
              label: "Propose with WAITING_FOR_HUMAN approval cards",
              value: "propose_with_approval",
            },
          ],
        },
        {
          type: "checkbox",
          action_id: "enabledCollections",
          label: "Enable Editor Side-Panel on Collections",
          initial_value: collections.map(col => col.slug),
          options: collections.map(col => ({
            label: `${col.label} (${col.slug})`,
            value: col.slug,
          })),
        },
        {
          type: "secret_input",
          action_id: "workerToken",
          label: "Worker token for provider sync (optional)",
          placeholder: "Leave blank to keep credentials in the store",
        },
      ],
      submit: { label: "Save Pi connection", action_id: "save_connection" },
    },
  ];

  blocks.push({
    type: "columns",
    columns: [leftColumn, rightColumn],
  });

  return { blocks };
}

type RecoveryCopy = { turnId: string; text: string };

// An answer can arrive after another browser has taken the active slot.
// Fit two blocks inline if possible. Only larger replies need a separate copy.
async function detachedReply(
  ctx: PluginContext, key: string | undefined, copy: RecoveryCopy, offset = 0,
): Promise<Block[]> {
  const blocks: Block[] = [];
  let position = offset;
  let bytes = 0;
  while (position < copy.text.length && blocks.length < 2) {
    const part = replyPart(copy.text.slice(position));
    bytes += new TextEncoder().encode(JSON.stringify(part)).length;
    if (bytes > 144 * 1024 && blocks.length) break;
    blocks.push({ type: "banner", variant: "default", title: "Model Response", description: part });
    position += part.length;
  }
  const more = position < copy.text.length;
  if (!more && !offset) return blocks;
  if (!offset) {
    const stored = key && ctx.kv && await ctx.kv.set(key, copy).then(() => true, () => false);
    if (!stored) {
      blocks.push(context("Storage unavailable. Only part of the reply fits here. Copy the visible text before leaving."));
      return blocks;
    }
  }
  if (more) blocks.push(context("Copy each part before continuing. Only your latest overflow copy is retained."));
  blocks.push({
    type: "actions",
    elements: [
      ...(more ? [{ type: "button" as const, label: "Read more", action_id: `copy_part_${position}`, value: copy.turnId }] : []),
      { type: "button", label: "Discard copy", action_id: "discard_copy", value: copy.turnId },
    ],
  });
  return blocks;
}

export function workspacePage(
  connection: PiDurableConnection,
  collections: Array<{ slug: string; label: string }>,
  proposals: ProposalQueue,
  activeTurn: ActiveTurn | null,
  isAdmin: boolean,
  replyBlocks?: Block[],
  toast?: BlockResponse["toast"],
  pendingOAuth?: PendingOAuthSession | null,
  defaultTab?: number,
  replyOffset = 0,
): BlockResponse {
  const modelLabel = SUPPORTED_PI_MODELS[connection.model] ?? connection.model;
  let workerHost = connection.workerUrl;
  try {
    workerHost = new URL(connection.workerUrl).host;
  } catch {
    // Keep full string if URL parsing fails.
  }

  const pendingCount = proposals.pending.length + proposals.unreadable;
  const subAuth = connection.subscriptionAuth;
  const blocks: Block[] = [
    header("Pi Assistant"),
    {
      type: "stats",
      items: [
        {
          label: "Subscription Auth",
          value: subAuth ? `Saved (${subAuth.label})` : "Not Signed In",
          description: subAuth
            ? `Saved via ${subAuth.authType === "oauth" ? "provider sign-in" : "API key"}`
            : "Open 'Subscription & OAuth' tab to sign in",
          trend: subAuth ? "up" : "down",
        },
        {
          label: "Pi Subscription Model",
          value: modelLabel.split("—")[1]?.trim() ?? modelLabel,
          description: `${modelLabel.split("—")[0]?.trim() ?? connection.model} · ${workerHost}`,
          trend: "up",
        },
        {
          label: "Approval Queue",
          value: proposals.available ? pendingCount : "Unavailable",
          description: !proposals.available
            ? "Could not read the queue"
            : pendingCount === 0
              ? "No pending reviews"
              : "Awaiting your review",
          trend: pendingCount > 0 ? "up" : "neutral",
        },
      ],
    },
  ];

  if (!subAuth) {
    blocks.push(
      banner(
        "alert",
        "Connect a provider",
        "An administrator can connect a provider under Subscription & OAuth.",
      ),
    );
  } else if (!subAuth.access && !subAuth.apiKey) {
    blocks.push(
      banner(
        "alert",
        "Sign in again",
        "Ask an administrator to reconnect this provider under Subscription & OAuth.",
      ),
    );
  }

  const assistantLeft: Block[] = [
    {
      type: "form",
      block_id: "pi-prompt-form",
      fields: [
        {
          type: "text_input",
          action_id: "prompt",
          label: "Message Pi Assistant (press Enter or click Send)",
          placeholder: "Can you see my product collection? Draft a headline...",
        },
      ],
      submit: { label: "Send to Pi", action_id: "ask_agent" },
    },
  ];

  const assistantRight: Block[] = [];
  if (activeTurn?.note) assistantRight.push(context(`Steering note: ${activeTurn.note}`));
  const hasReply = activeTurn?.status === "completed" || activeTurn?.status === "truncated";
  if (activeTurn && hasReply) {
    assistantRight.push(context(`Prompt: ${activeTurn.prompt}`));
  }
  if (activeTurn?.status === "truncated") {
    assistantRight.push(banner("alert", "Response truncated", "The model reached its output limit. This draft is incomplete."));
  }
  if (replyBlocks) {
    assistantRight.push(...replyBlocks);
  } else if (activeTurn && hasReply) {
    const model = reportedModel(activeTurn.responseModel, "");
    const part = replyPart(activeTurn.lastUpdate.slice(replyOffset));
    const next = replyOffset + part.length;
    assistantRight.push(banner("default", model ? `Model Response (${model})` : "Model Response", part));
    if (next < activeTurn.lastUpdate.length) {
      assistantRight.push(context("Preview shortened. Read more to continue the saved reply."));
    }
    if (replyOffset || next < activeTurn.lastUpdate.length) {
      const more = next < activeTurn.lastUpdate.length;
      assistantRight.push({
        type: "actions",
        elements: [{
          type: "button", label: more ? "Read more" : "Back to start",
          action_id: `reply_part_${more ? next : 0}`, value: activeTurn.turnId,
        }],
      });
    }
  }
  if (activeTurn && !hasReply) {
    const uncertain = activeTurn.status === "unconfirmed" ||
      (activeTurn.deadlineAt !== undefined && activeTurn.deadlineAt <= Date.now());
    const update = uncertain ? UNCONFIRMED.reply : activeTurn.lastUpdate;
    assistantRight.push(
      banner(
        "alert",
        uncertain ? "Outcome unconfirmed" : "Current task",
        `Task: "${activeTurn.prompt}" — ${update}`,
      ),
      {
        type: "form",
        block_id: "pi-steer-form",
        fields: [
          {
            type: "text_input",
            action_id: "steerMessage",
            label: "Local steering note",
            placeholder: "Adjust tone, narrow scope, or change target fields...",
          },
        ],
        submit: { label: "Save note", action_id: `steer_agent_${activeTurn.turnId}` },
      },
    );
  }
  if (activeTurn) {
    assistantRight.push({
      type: "actions",
      elements: [{
        type: "button",
        label: "Clear task",
        action_id: "check_status",
        value: activeTurn.turnId,
        style: "primary",
      }],
    });
  } else if (!replyBlocks) {
    assistantRight.push({
      type: "empty",
      size: "sm",
      title: "Ready for Instructions",
      description:
        "Send a prompt on the left or open any enabled collection entry to use the Pi Assistant side-panel.",
    });
  }

  const approvalBlocks: Block[] = [];
  if (!proposals.available) {
    approvalBlocks.push(
      banner(
        "error",
        "Approval queue unavailable",
        "The stored queue could not be read, so pending proposals may be missing here. Reload to try again.",
      ),
    );
  } else if (pendingCount === 0) {
    approvalBlocks.push({
      type: "empty",
      size: "base",
      title: "No Pending Approval Cards",
      description:
        "When Pi Assistant proposes content edits or site actions, WAITING_FOR_HUMAN cards appear here for review.",
    });
  } else {
    approvalBlocks.push(
      context("Approving or rejecting records your review. It does not change or publish content."),
    );
    if (proposals.unreadable > 0) {
      approvalBlocks.push(
        banner(
          "alert",
          "Some proposals cannot be shown",
          `${proposals.unreadable} stored proposal(s) could not be read. They were kept in the queue.`,
        ),
      );
    }
    if (proposals.pending.length > VISIBLE_PROPOSALS) {
      approvalBlocks.push(
        context(
          `Showing the oldest ${VISIBLE_PROPOSALS} of ${proposals.pending.length} proposals. Review these to see the rest.`,
        ),
      );
    }
    approvalBlocks.push(
      ...proposals.pending.slice(0, VISIBLE_PROPOSALS).flatMap((proposal): Block[] => [
          fields(
            ["Proposal", proposal.summary],
            ["Tool / Action", proposal.targetTool],
            ["Model", SUPPORTED_PI_MODELS[proposal.model] ?? proposal.model],
            ...(proposal.collection
              ? [
                  [
                    "Target Entry",
                    `${proposal.collection}/${proposal.entryId ?? ""}`,
                  ] as [string, string],
                ]
              : []),
          ),
          {
            type: "actions" as const,
            elements: [
              {
                type: "button" as const,
                label: "Approve",
                action_id: "approve_proposal",
                value: proposal.proposalId,
                style: "primary" as const,
              },
              {
                type: "button" as const,
                label: "Reject",
                action_id: "reject_proposal",
                value: proposal.proposalId,
                style: "danger" as const,
              },
            ],
          },
          { type: "divider" as const },
        ]),
    );
  }
  if (proposals.decisions.length > 0) {
    approvalBlocks.push(
      header("Recent Decisions"),
      context(`The last ${MAX_PROPOSAL_DECISIONS} review decisions are kept, newest first.`),
      {
        type: "table",
        page_action_id: "proposal_decisions_noop",
        columns: [
          { key: "decision", label: "Decision", format: "badge" },
          { key: "summary", label: "Proposal" },
          { key: "decidedAt", label: "Reviewed", format: "relative_time" },
        ],
        rows: proposals.decisions.map(({ proposal, decision, decidedAt }) => ({
          decision: decision === "approved" ? "Approved" : "Rejected",
          summary: proposal.summary,
          decidedAt,
        })),
      },
    );
  }

  const oauthLeftBlocks: Block[] = [];
  if (subAuth) {
    oauthLeftBlocks.push(
      banner(
        "default",
        `Subscription saved — ${subAuth.label}`,
        `Saved via ${subAuth.authType === "oauth" ? "provider sign-in" : "API key"} (${subAuth.connectedAt}). Model availability depends on your provider.`,
      ),
    );
  }
  if (pendingOAuth) {
    if (pendingOAuth.flow === "device_code" && pendingOAuth.userCode) {
      oauthLeftBlocks.push({
        type: "empty",
        size: "sm",
        title: `1. Copy Code & Authorize (${pendingOAuth.providerId})`,
        description:
          "Copy the code and open the sign-in page. Approve the request there, then return here and select Complete OAuth Sign-In.",
        command_line: pendingOAuth.userCode,
        actions: [
          {
            type: "link",
            label: "Open Sign-In Page",
            target: { kind: "external", url: pendingOAuth.verificationUri },
            appearance: "primary",
          },
          {
            type: "button",
            label: "Complete OAuth Sign-In",
            action_id: "poll_oauth_device",
            value: String(pendingOAuth.generation ?? 0),
            style: "primary",
          },
          {
            type: "button",
            label: "Cancel",
            action_id: "cancel_oauth",
            value: String(pendingOAuth.generation ?? 0),
            style: "secondary",
          },
        ],
      });
    } else if (pendingOAuth.flow === "pkce_code") {
      oauthLeftBlocks.push(
        {
          type: "empty",
          size: "sm",
          title: "1. Authorize Anthropic (Claude Pro / Max)",
          description:
            "Click below to sign in with your Claude Pro/Max subscription, then paste the 'code#state' string Anthropic displays into the box below.",
          actions: [
            {
              type: "link",
              label: "Open Claude OAuth Sign-In",
              target: { kind: "external", url: pendingOAuth.verificationUri },
              appearance: "primary",
            },
            {
              type: "button",
              label: "Cancel",
              action_id: "cancel_oauth",
              value: String(pendingOAuth.generation ?? 0),
              style: "secondary",
            },
          ],
        },
        {
          type: "form",
          block_id: "pi-anthropic-code-form",
          fields: [
            {
              type: "text_input",
              action_id: "authorizationCode",
              label: "Paste Anthropic Authorization Code (code#state)",
              placeholder: "code#state",
            },
          ],
          submit: { label: "Complete Claude OAuth", action_id: "complete_anthropic_oauth" },
        },
      );
    }
  } else {
    oauthLeftBlocks.push(
      header("Connect a provider"),
      context(
        "This experimental plugin handles provider sign-in separately from Pi’s /login. Usage and billing depend on your provider. Meta sign-in does not enable Muse chat yet.",
      ),
      {
        type: "actions",
        elements: [
          {
            type: "button",
            label: "Sign in with OpenAI (ChatGPT Plus/Pro)",
            action_id: "start_oauth_openai",
            style: "primary",
          },
          {
            type: "button",
            label: "Sign in with Claude Pro/Max",
            action_id: "start_oauth_anthropic",
            style: "secondary",
          },
          {
            type: "button",
            label: "Sign in with xAI (SuperGrok)",
            action_id: "start_oauth_xai",
            style: "secondary",
          },
          {
            type: "button",
            label: "Sign in with Meta Muse",
            action_id: "start_oauth_muse",
            style: "secondary",
          },
        ],
      },
    );
  }

  const oauthRightBlocks: Block[] = [
    header("Option 2 — Paste API Key or Token Directly"),
    context(
      "The store saves this credential. If Worker sync is configured, the store also sends a copy to your Worker. API usage may be billed separately.",
    ),
    {
      type: "form",
      block_id: "pi-direct-auth-form",
      fields: [
        {
          type: "select",
          action_id: "providerId",
          label: "Provider",
          initial_value: connection.model.split("/")[0] ?? "openai-codex",
          options: [
            { label: "OpenAI / Codex", value: "openai-codex" },
            { label: "Anthropic Claude", value: "anthropic" },
            { label: "Google Gemini", value: "google" },
            { label: "xAI Grok", value: "xai" },
            { label: "Meta Muse", value: "meta" },
          ],
        },
        {
          type: "secret_input",
          action_id: "apiKey",
          label: "Provider API Key or OAuth Access Token",
          placeholder: "sk-... or OAuth token",
          has_value: Boolean(subAuth),
        },
      ],
      submit: { label: "Save Subscription Key", action_id: "save_subscription_key" },
    },
  ];

  const subscriptionBlocks: Block[] = isAdmin
    ? [{ type: "columns", columns: [oauthLeftBlocks, oauthRightBlocks] }]
    : [context("Only an Administrator can authenticate the Pi subscription.")];

  const settingsBlocks: Block[] = isAdmin
    ? [
        {
          type: "columns",
          columns: [
            [
              {
                type: "form",
                block_id: "pi-collections-form",
                fields: [
                  {
                    type: "checkbox",
                    action_id: "enabledCollections",
                    label: "Enabled Editor Side-Panel Collections",
                    initial_value: connection.enabledCollections,
                    options: collections.map(col => ({
                      label: `${col.label} (${col.slug})`,
                      value: col.slug,
                    })),
                  },
                ],
                submit: { label: "Update enabled collections", action_id: "save_collections" },
              },
            ],
            [
              fields(
                ["Worker Endpoint", connection.workerUrl],
                [
                  "Subscription Status",
                  subAuth ? `Signed in (${subAuth.label})` : "Not signed in yet",
                ],
                [
                  "Authority Mode",
                  connection.authorityMode === "read_only"
                    ? "Read-only"
                    : "Propose with WAITING_FOR_HUMAN cards",
                ],
              ),
              {
                type: "actions",
                elements: [
                  {
                    type: "button",
                    label: "Disconnect Worker",
                    action_id: "disconnect",
                    style: "secondary",
                  },
                ],
              },
            ],
          ],
        },
      ]
    : [context("Only an Administrator can modify enabled collections or disconnect the Worker.")];

  blocks.push({
    type: "tab",
    ...(typeof defaultTab === "number" ? { default_tab: defaultTab } : {}),
    panels: [
      {
        label: "Assistant & Live Steer",
        blocks: [{ type: "columns", columns: [assistantLeft, assistantRight] }],
      },
      {
        label: subAuth ? `Subscription & OAuth (✓)` : "Subscription & OAuth (Sign In)",
        blocks: subscriptionBlocks,
      },
      {
        label: proposals.available ? `Approval Queue (${pendingCount})` : "Approval Queue (unavailable)",
        blocks: approvalBlocks,
      },
      {
        label: "Collections & Connection",
        blocks: settingsBlocks,
      },
    ],
  });

  return { blocks, ...(toast ? { toast } : {}) };
}

export async function piDurableAdmin(
  route: SandboxedRouteContext,
  ctx: PluginContext,
): Promise<BlockResponse> {
  const role = route.user?.role ?? 0;
  if (role < EDITOR) {
    return {
      blocks: [
        header("DinkusKit Pi"),
        banner(
          "error",
          "Permission denied",
          "Only Editors and Administrators can use Pi Assistant.",
        ),
      ],
    };
  }

  const isAdmin = role >= ADMIN;
  const collections = await discoverSiteCollections(ctx);
  const event = parseInteraction(route.input);
  if (!event) {
    return {
      blocks: [
        header("DinkusKit Pi"),
        banner("error", "Invalid request", "The admin request payload could not be parsed."),
      ],
    };
  }

  if (event.type === "form_submit" && event.action_id === "save_connection") {
    if (!isAdmin) {
      return setupPage(
        false,
        collections,
        "Only an Administrator can configure the Pi Worker.",
      );
    }
    const workerUrl = cleanText(event.values.workerUrl, 300);
    const model = cleanText(event.values.model, 120);
    const workerToken = cleanText(event.values.workerToken, 300) ?? "default";
    const authorityMode =
      event.values.authorityMode === "propose_with_approval"
        ? "propose_with_approval"
        : "read_only";

    if (!workerUrl || !workerUrl.startsWith("https://")) {
      return setupPage(true, collections, "Enter an HTTPS Pi Worker URL.");
    }
    if (!model || !(model in SUPPORTED_PI_MODELS)) {
      return setupPage(true, collections, "Pick a supported Pi subscription model.");
    }

    const enabledCollections = Array.isArray(event.values.enabledCollections)
      ? event.values.enabledCollections.filter((item): item is string => typeof item === "string")
      : collections.filter(col => event.values[`col_${col.slug}`] !== false).map(col => col.slug);

    const nextConnection: PiDurableConnection = {
      workerUrl,
      model,
      workerToken,
      authorityMode,
      enabledCollections,
    };
    const saved = await persistConnection(ctx, current => {
      const sameWorker = current?.workerUrl === workerUrl && current.workerToken === workerToken;
      return {
        action: "write",
        value: {
          ...nextConnection,
          workerBinding: sameWorker ? current.workerBinding : randomId(),
          ...(sameWorker && current.subscriptionAuth ? { subscriptionAuth: current.subscriptionAuth } : {}),
        },
      };
    });
    if (saved.status === "aborted") {
      return setupPage(true, collections, "The connection changed while saving. Reload and try again.");
    }
    const proposals = await loadProposals(ctx);
    const activeTurn = await loadActiveTurn(ctx);
    return workspacePage(
      saved.connection,
      collections,
      proposals,
      activeTurn,
      isAdmin,
      undefined,
      {
        type: "success",
        message: `Connected Pi (${SUPPORTED_PI_MODELS[model]}).`,
      },
    );
  }

  const connection = await loadConnection(ctx);
  if (!connection) {
    return setupPage(isAdmin, collections);
  }

  if (event.type === "block_action" && event.action_id === "disconnect" && isAdmin) {
    await ctx.settings.delete("connection");
    return setupPage(true, collections);
  }

  if (
    event.type === "block_action" &&
    (event.action_id === "approve_proposal" || event.action_id === "reject_proposal")
  ) {
    const reviewed = await reviewProposal(
      ctx,
      event.value,
      event.action_id === "approve_proposal" ? "approved" : "rejected",
      route.user?.id,
    );
    // A failed turn read must not hide the outcome of the decision.
    const turn = await loadActiveTurn(ctx).catch(() => null);
    return workspacePage(
      connection,
      collections,
      reviewed.queue,
      turn,
      isAdmin,
      undefined,
      reviewed.toast,
      undefined,
      APPROVAL_TAB,
    );
  }

  const proposals = await loadProposals(ctx);
  const asking = event.type === "form_submit" && event.action_id === "ask_agent";
  // A prompt reads the versioned task below. Avoid a duplicate read to
  // reserve one call for a displaced reply, even after model fallbacks.
  const activeTurn = asking ? null : await loadActiveTurn(ctx);
  // A prompt doesn't use the pending sign-in. Save that bridge call for the legacy queue.
  const pendingState = asking ? null : await loadPendingVersioned(ctx, connection);
  const pendingOAuth = pendingState?.session ?? null;

  if (isAdmin && event.type === "block_action" &&
      (event.action_id === "cancel_oauth" || event.action_id === "poll_oauth_device") &&
      (!pendingOAuth || event.value !== String(pendingOAuth.generation ?? 0))) {
    return workspacePage(connection, collections, proposals, activeTurn, isAdmin, undefined,
      { type: "error", message: "The sign-in changed. Check the current attempt before continuing." },
      pendingOAuth, 1);
  }

  if (event.type === "block_action" && event.action_id === "cancel_oauth" && isAdmin) {
    const cancelled = await takePendingRevision(ctx, pendingState?.revision ?? null);
    const remainingOAuth = (await loadPendingVersioned(ctx, connection))?.session ?? null;
    return workspacePage(
      connection,
      collections,
      proposals,
      activeTurn,
      isAdmin,
      undefined,
      {
        type: cancelled ? "info" : "error",
        message: cancelled ? "Cancelled pending OAuth sign-in."
          : "The sign-in changed or is already finishing. Reload to check the result.",
      },
      remainingOAuth,
      1,
    );
  }

  let attempt: number | null = null;
  if (isAdmin && event.type === "block_action" && [
    "start_oauth_openai", "start_oauth_xai", "start_oauth_muse", "start_oauth_anthropic",
  ].includes(event.action_id)) {
    attempt = await allocateGeneration(ctx, connection, pendingOAuth);
    if (attempt === null) {
      return workspacePage(connection, collections, proposals, activeTurn, isAdmin, undefined,
        { type: "error", message: "Could not start a sign-in. Try again." }, pendingOAuth, 1);
    }
  }

  if (event.type === "block_action" && event.action_id === "start_oauth_openai" && isAdmin) {
    try {
      const resp = await pluginFetch(ctx, "https://auth.openai.com/api/accounts/deviceauth/usercode", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: OPENAI_CLIENT_ID }),
      });
      const json = (await resp.json()) as {
        device_auth_id?: string;
        user_code?: string;
        interval?: number | string;
      };
      if (!resp.ok || !json.device_auth_id || !json.user_code) {
        throw new Error(`OpenAI device code request returned HTTP ${resp.status}`);
      }
      const nextOAuth: PendingOAuthSession = {
        providerId: "openai-codex",
        flow: "device_code",
        userCode: json.user_code,
        verificationUri: "https://auth.openai.com/codex/device",
        deviceAuthId: json.device_auth_id,
        intervalSeconds: Number(json.interval) || 5,
        createdAt: new Date().toISOString(),
      };
      const storedOAuth = await savePendingOAuth(ctx, connection, attempt, nextOAuth);
      if (!storedOAuth) {
        return workspacePage(
          connection,
          collections,
          proposals,
          activeTurn,
          isAdmin,
          undefined,
          { type: "error", message: "Could not store the OAuth sign-in session. Try again." },
          pendingOAuth,
          1,
        );
      }
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "info",
          message: `OpenAI device code ready (${json.user_code}). Copy the code and authorize in your browser.`,
        },
        storedOAuth,
        1,
      );
    } catch (err) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "error",
          message: `Could not start OpenAI device code flow: ${err instanceof Error ? err.message : String(err)}`,
        },
        pendingOAuth,
        1,
      );
    }
  }

  if (event.type === "block_action" && event.action_id === "start_oauth_xai" && isAdmin) {
    try {
      const resp = await pluginFetch(ctx, "https://auth.x.ai/oauth2/device/code", {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          client_id: XAI_CLIENT_ID,
          scope: "openid profile email offline_access grok-cli:access api:access",
          referrer: "pi",
        }).toString(),
      });
      const json = (await resp.json()) as {
        device_code?: string;
        user_code?: string;
        verification_uri?: string;
        verification_uri_complete?: string;
        interval?: number;
      };
      if (!resp.ok || !json.device_code || !json.user_code) {
        throw new Error(`xAI device code request returned HTTP ${resp.status}`);
      }
      const nextOAuth: PendingOAuthSession = {
        providerId: "xai",
        flow: "device_code",
        userCode: json.user_code,
        verificationUri: json.verification_uri_complete ?? json.verification_uri ?? "https://auth.x.ai",
        deviceCode: json.device_code,
        intervalSeconds: json.interval ?? 5,
        createdAt: new Date().toISOString(),
      };
      const storedOAuth = await savePendingOAuth(ctx, connection, attempt, nextOAuth);
      if (!storedOAuth) {
        return workspacePage(
          connection,
          collections,
          proposals,
          activeTurn,
          isAdmin,
          undefined,
          { type: "error", message: "Could not store the OAuth sign-in session. Try again." },
          pendingOAuth,
          1,
        );
      }
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "info",
          message: `xAI SuperGrok code ready (${json.user_code}). Copy the code and authorize in your browser.`,
        },
        storedOAuth,
        1,
      );
    } catch (err) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "error",
          message: `Could not start xAI device flow: ${err instanceof Error ? err.message : String(err)}`,
        },
        pendingOAuth,
        1,
      );
    }
  }

  if (event.type === "block_action" && event.action_id === "start_oauth_muse" && isAdmin) {
    try {
      const resp = await pluginFetch(ctx, "https://auth.meta.com/oidc/device/authorization/", {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          client_id: MUSE_CLIENT_ID,
        }).toString(),
      });
      const json = (await resp.json()) as {
        device_code?: string;
        user_code?: string;
        verification_uri?: string;
        verification_uri_complete?: string;
        interval?: number;
      };
      if (!resp.ok || !json.device_code || !json.user_code) {
        throw new Error(`Meta Muse device code request returned HTTP ${resp.status}`);
      }
      const nextOAuth: PendingOAuthSession = {
        providerId: "meta",
        flow: "device_code",
        userCode: json.user_code,
        verificationUri:
          json.verification_uri_complete ?? json.verification_uri ?? "https://auth.meta.com",
        deviceCode: json.device_code,
        intervalSeconds: json.interval ?? 5,
        createdAt: new Date().toISOString(),
      };
      const storedOAuth = await savePendingOAuth(ctx, connection, attempt, nextOAuth);
      if (!storedOAuth) {
        return workspacePage(
          connection,
          collections,
          proposals,
          activeTurn,
          isAdmin,
          undefined,
          { type: "error", message: "Could not store the OAuth sign-in session. Try again." },
          pendingOAuth,
          1,
        );
      }
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "info",
          message: `Meta Muse code ready (${json.user_code}). Copy the code and authorize in your browser.`,
        },
        storedOAuth,
        1,
      );
    } catch (err) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "error",
          message: `Could not start Meta Muse device flow: ${err instanceof Error ? err.message : String(err)}`,
        },
        pendingOAuth,
        1,
      );
    }
  }

  if (event.type === "block_action" && event.action_id === "start_oauth_anthropic" && isAdmin) {
    const { verifier, challenge } = await generatePKCE();
    const authParams = new URLSearchParams({
      code: "true",
      client_id: ANTHROPIC_CLIENT_ID,
      response_type: "code",
      redirect_uri: "https://platform.claude.com/oauth/code/callback",
      scope:
        "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: verifier,
    });
    const nextOAuth: PendingOAuthSession = {
      providerId: "anthropic",
      flow: "pkce_code",
      verificationUri: `https://claude.ai/oauth/authorize?${authParams.toString()}`,
      verifier,
      intervalSeconds: 0,
      createdAt: new Date().toISOString(),
    };
    const storedOAuth = await savePendingOAuth(ctx, connection, attempt, nextOAuth);
    if (!storedOAuth) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        { type: "error", message: "Could not store the OAuth sign-in session. Try again." },
        pendingOAuth,
        1,
      );
    }
    return workspacePage(
      connection,
      collections,
      proposals,
      activeTurn,
      isAdmin,
      undefined,
      {
        type: "info",
        message: "Click 'Open Claude OAuth Sign-In', then paste the code#state shown by Anthropic.",
      },
      storedOAuth,
      1,
    );
  }

  if (event.type === "block_action" && event.action_id === "poll_oauth_device" && isAdmin) {
    if (!pendingState) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        { type: "error", message: "No active OAuth device session found." },
        null,
        1,
      );
    }
    const pending = pendingState.session;
    const pendingRevision = pendingState.revision;
    const oauthError = async (message: string, clear: boolean): Promise<BlockResponse> => {
      if (clear) await takePendingRevision(ctx, pendingRevision);
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        { type: "error", message },
        clear ? null : pending,
        1,
      );
    };
    const stillWaiting = (message: string): BlockResponse =>
      workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        { type: "info", message },
        pending,
        1,
      );
    try {
      let credential: { access: string; refresh: string; expires: number } | null = null;
      let label = "";
      if (pending.providerId === "openai-codex") {
        const pollResp = await pluginFetch(ctx, "https://auth.openai.com/api/accounts/deviceauth/token", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            device_auth_id: pending.deviceAuthId,
            user_code: pending.userCode,
          }),
        });
        const pollBody = await readJsonObject(pollResp);
        if (!pollResp.ok) {
          const kind = devicePollKind(pending.providerId, pollResp.status, pollBody);
          if (kind === "pending") {
            return stillWaiting(
              "Still waiting for browser approval on auth.openai.com/codex/device — approve in your browser, then click 'Complete OAuth Sign-In' again.",
            );
          }
          return oauthError(
            kind === "terminal"
              ? "OpenAI sign-in was denied or the device code expired. Start sign-in again."
              : `OpenAI device check failed (HTTP ${pollResp.status}).`,
            kind === "terminal",
          );
        }
        const code = pollBody?.authorization_code;
        const verifier = pollBody?.code_verifier;
        if (typeof code !== "string" || code.length === 0 || typeof verifier !== "string" || verifier.length === 0) {
          return oauthError("OpenAI device approval response was incomplete.", false);
        }
        const tokenResp = await pluginFetch(ctx, "https://auth.openai.com/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            client_id: OPENAI_CLIENT_ID,
            code,
            code_verifier: verifier,
            redirect_uri: "https://auth.openai.com/deviceauth/callback",
          }).toString(),
        });
        const tokenBody = await readJsonObject(tokenResp);
        if (!tokenResp.ok) return oauthError(`OpenAI token exchange failed (${tokenResp.status}).`, false);
        credential = tokenCredential(tokenBody);
        if (!credential) return oauthError("OpenAI token response did not include an access token.", false);
        label = "OpenAI (ChatGPT Plus/Pro)";
      } else if (pending.providerId === "xai" || pending.providerId === "meta") {
        const tokenUrl =
          pending.providerId === "xai"
            ? "https://auth.x.ai/oauth2/token"
            : "https://auth.meta.com/oidc/device/token/";
        const clientId = pending.providerId === "xai" ? XAI_CLIENT_ID : MUSE_CLIENT_ID;
        const tokenResp = await pluginFetch(ctx, tokenUrl, {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            client_id: clientId,
            device_code: pending.deviceCode ?? "",
          }).toString(),
        });
        const tokenBody = await readJsonObject(tokenResp);
        if (!tokenResp.ok) {
          const kind = devicePollKind(pending.providerId, tokenResp.status, tokenBody);
          const name = pending.providerId === "xai" ? "xAI" : "Meta Muse";
          if (kind === "pending") {
            return stillWaiting(
              pending.providerId === "xai"
                ? "Still waiting for xAI browser approval — complete sign-in in your browser, then click 'Complete OAuth Sign-In' again."
                : "Still waiting for Meta Muse browser approval — approve in your browser, then click 'Complete OAuth Sign-In' again.",
            );
          }
          return oauthError(
            kind === "terminal"
              ? `${name} sign-in was denied or the device code expired. Start sign-in again.`
              : `${name} sign-in could not be completed (HTTP ${tokenResp.status}).`,
            kind === "terminal",
          );
        }
        credential = tokenCredential(tokenBody);
        if (!credential) return oauthError("The token response did not include an access token.", false);
        label = pending.providerId === "xai" ? "xAI (SuperGrok / X Premium)" : "Meta (Muse Account)";
      } else {
        return oauthError("This sign-in session is not a device-code flow.", false);
      }
      if (!credential) return oauthError("The token response did not include an access token.", false);
      const finished = await finishOAuth(ctx, connection, pending, pendingRevision, label, credential);
      if (finished.status !== "stored") {
        return workspacePage(connection, collections, proposals, activeTurn, isAdmin, undefined,
          { type: "error", message: finished.status === "stale"
            ? "This sign-in is no longer active. Reload to check the current attempt."
            : "Could not store the OAuth token. Start a new sign-in." }, null, 1);
      }
      const success =
        pending.providerId === "openai-codex"
          ? "Signed in with OpenAI (ChatGPT Plus/Pro) and cached encrypted OAuth token!"
          : pending.providerId === "xai"
            ? "Signed in with xAI (SuperGrok) and cached encrypted OAuth token!"
            : "Meta sign-in saved. Muse chat is not available yet.";
      return workspacePage(
        finished.connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        { type: "success", message: success },
        null,
        0,
      );
    } catch (err) {
      return oauthError(`OAuth sign-in failed: ${err instanceof Error ? err.message : String(err)}`, false);
    }
  }

  if (event.type === "form_submit" && event.action_id === "complete_anthropic_oauth" && isAdmin) {
    const rawCode = cleanText(event.values.authorizationCode, 2000);
    if (
      !rawCode ||
      !pendingState ||
      pendingState.session.providerId !== "anthropic" ||
      !pendingState.session.verifier
    ) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        { type: "error", message: "Paste the code#state string shown by Anthropic." },
        pendingOAuth,
        1,
      );
    }
    const parsed = parseAnthropicAuthorization(rawCode);
    if (!parsed.code) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        { type: "error", message: "Paste the code#state string shown by Anthropic." },
        pendingOAuth,
        1,
      );
    }
    if (parsed.state && parsed.state !== pendingState.session.verifier) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "error",
          message: "OAuth state mismatch. Restart Claude sign-in and paste the code from this attempt.",
        },
        pendingOAuth,
        1,
      );
    }
    try {
      const tokenResp = await pluginFetch(ctx, "https://platform.claude.com/v1/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          client_id: ANTHROPIC_CLIENT_ID,
          code: parsed.code,
          state: parsed.state || pendingState.session.verifier,
          redirect_uri: "https://platform.claude.com/oauth/code/callback",
          code_verifier: pendingState.session.verifier,
        }),
      });
      const tokenBody = await readJsonObject(tokenResp);
      if (!tokenResp.ok) {
        return workspacePage(
          connection,
          collections,
          proposals,
          activeTurn,
          isAdmin,
          undefined,
          { type: "error", message: `Anthropic token exchange failed (HTTP ${tokenResp.status}).` },
          pendingOAuth,
          1,
        );
      }
      const credential = tokenCredential(tokenBody);
      if (!credential) {
        return workspacePage(
          connection,
          collections,
          proposals,
          activeTurn,
          isAdmin,
          undefined,
          { type: "error", message: "Anthropic token response did not include an access token." },
          pendingOAuth,
          1,
        );
      }
      const finished = await finishOAuth(
        ctx,
        connection,
        pendingState.session,
        pendingState.revision,
        "Anthropic (Claude Pro/Max)",
        credential,
      );
      if (finished.status !== "stored") {
        return workspacePage(
          connection,
          collections,
          proposals,
          activeTurn,
          isAdmin,
          undefined,
          {
            type: "error",
            message:
              finished.status === "stale"
                ? "This sign-in is no longer active. Reload to check the current attempt."
                : "Could not store the Anthropic OAuth token. Start a new sign-in.",
          },
          null,
          1,
        );
      }
      return workspacePage(
        finished.connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "success",
          message: "Signed in with Anthropic (Claude Pro/Max) and cached encrypted OAuth token!",
        },
        null,
        0,
      );
    } catch (err) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "error",
          message: `Anthropic token exchange failed: ${err instanceof Error ? err.message : String(err)}`,
        },
        pendingOAuth,
        1,
      );
    }
  }

  if (event.type === "form_submit" && event.action_id === "save_subscription_key" && isAdmin) {
    const providerId = cleanText(event.values.providerId, 60) ?? "openai-codex";
    const apiKey = cleanText(event.values.apiKey, 2000);
    if (!apiKey) {
      return workspacePage(
        connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        { type: "error", message: "Enter your provider API key or OAuth token." },
        pendingOAuth,
        1,
      );
    }
    const generation = await allocateGeneration(ctx, connection, pendingOAuth);
    const saved = await writeSubscription(
      ctx,
      connection,
      {
        providerId,
        authType: "api_key",
        label: providerId,
        connectedAt: new Date().toISOString().slice(0, 10),
        apiKey,
      },
      generation,
    );
    if (saved.status !== "stored") {
      return workspacePage(
        saved.status === "stale" ? saved.connection : connection,
        collections,
        proposals,
        activeTurn,
        isAdmin,
        undefined,
        {
          type: "error",
          message:
            saved.status === "stale"
              ? "A newer subscription replaced this key."
              : "Could not store the subscription key. Try again.",
        },
        pendingOAuth,
        1,
      );
    }
    const sync = await syncCredentialToWorker(ctx, saved.connection);
    return workspacePage(
      saved.connection,
      collections,
      proposals,
      activeTurn,
      isAdmin,
      undefined,
      {
        type: sync === "changed" ? "error" : "success",
        message: sync === "changed"
          ? "The connection changed while saving. Reload to check the current subscription."
          : sync === "synced"
            ? `Saved ${providerId} credential and synced to your Pi Durable Worker.`
            : `Saved ${providerId} credential locally. Worker sync was not confirmed.`,
      },
      null,
      1,
    );
  }

  if (event.type === "form_submit" && event.action_id === "save_collections" && isAdmin) {
    const enabledCollections = Array.isArray(event.values.enabledCollections)
      ? event.values.enabledCollections.filter((item): item is string => typeof item === "string")
      : collections.filter(col => event.values[`col_${col.slug}`] === true).map(col => col.slug);
    const saved = await persistConnection(ctx, current => {
      if (!current) return { action: "abort" };
      return { action: "write", value: { ...current, enabledCollections } };
    });
    if (saved.status === "aborted") {
      return workspacePage(connection, collections, proposals, activeTurn, isAdmin, undefined, {
        type: "error",
        message: "Could not update enabled collections because the connection changed. Reload and try again.",
      });
    }
    return workspacePage(saved.connection, collections, proposals, activeTurn, isAdmin, undefined, {
      type: "success",
      message: "Updated enabled editor collections.",
    });
  }

  const taskError = async (message: string) =>
    workspacePage(connection, collections, proposals, await loadActiveTurn(ctx).catch(() => null),
      isAdmin, undefined, { type: "error", message });

  const copyKey = route.user?.id ? `reply_copy:${route.user.id}` : undefined;
  if (event.type === "block_action" &&
      (event.action_id === "discard_copy" || event.action_id.startsWith("copy_part_"))) {
    if (!copyKey || !ctx.kv) return taskError("Reply storage is unavailable.");
    const row = await ctx.kv.getVersioned<RecoveryCopy>(copyKey).catch(() => null);
    if (!row || row.value.turnId !== event.value) return taskError("That reply copy is no longer available.");
    if (event.action_id === "discard_copy") {
      const removed = await ctx.kv.compareAndDelete(copyKey, row.revision).catch(() => null);
      if (!removed?.applied) return taskError("Could not confirm removal of this reply copy.");
      return workspacePage(connection, collections, proposals, activeTurn, isAdmin, undefined,
        { type: "success", message: "Reply copy discarded." });
    }
    const offset = Number(event.action_id.slice("copy_part_".length));
    if (!Number.isSafeInteger(offset) || offset <= 0 || offset >= row.value.text.length) {
      return taskError("Invalid reply position.");
    }
    return workspacePage(connection, collections, proposals, null, isAdmin,
      await detachedReply(ctx, copyKey, row.value, offset));
  }

  if (event.type === "block_action" && event.action_id.startsWith("reply_part_")) {
    const offset = Number(event.action_id.slice("reply_part_".length));
    if (!activeTurn || event.value !== activeTurn.turnId ||
        (activeTurn.status !== "completed" && activeTurn.status !== "truncated") ||
        !Number.isSafeInteger(offset) || offset < 0 || offset >= activeTurn.lastUpdate.length) {
      return taskError("This reply is no longer available. Reload to see the current task.");
    }
    return workspacePage(connection, collections, proposals, activeTurn, isAdmin,
      undefined, undefined, pendingOAuth, 0, offset);
  }

  if (event.type === "form_submit" && event.action_id.startsWith("steer_agent")) {
    const note = cleanText(event.values.steerMessage, 500);
    if (!activeTurn || event.action_id !== `steer_agent_${activeTurn.turnId}`) {
      return taskError("The selected task has changed. Reload before adding a note.");
    }
    if (!note) return taskError("Enter a steering note.");
    const result = await mutateKey<ActiveTurn>(ctx, "active_turn", current =>
      current?.turnId === activeTurn.turnId ? { ...current, note } : "keep",
    ).catch(() => "unavailable");
    if (result !== "stored") return taskError("Could not confirm the steering note. Check the current task.");
    return workspacePage(connection, collections, proposals, await loadActiveTurn(ctx), isAdmin, undefined, {
      type: "info", message: "Steering note saved locally.",
    });
  }

  if (event.type === "block_action" && event.action_id === "check_status") {
    if (!activeTurn || event.value !== activeTurn.turnId) {
      return taskError("The selected task has changed. Reload before clearing it.");
    }
    const result = await mutateKey<ActiveTurn>(ctx, "active_turn", current =>
      current?.turnId === activeTurn.turnId ? "delete" : "keep",
    ).catch(() => "unavailable");
    if (result !== "deleted") return taskError("Could not confirm the task was cleared. Reload to check.");
    return workspacePage(connection, collections, proposals, null, isAdmin, undefined, {
      type: "info", message: "Cleared the local task.",
    });
  }

  if (event.type === "form_submit" && event.action_id === "ask_agent") {
    const prompt = cleanText(event.values.prompt, 500);
    if (!prompt) return taskError("Enter a prompt for your Pi assistant.");
    if (!ctx.kv) return taskError("Task storage is unavailable. The prompt was not sent.");
    if (!providerMatchesModel(connection)) {
      return taskError("The signed-in provider does not match the selected model. The prompt was not sent.");
    }

    // Reserve this task before dispatch. A slower response may only complete
    // its own reservation, even if the next prompt has already been cleared.
    const seen = await ctx.kv.getVersioned<ActiveTurn>("active_turn");
    // Reserve 13 calls for the first attempt through reload plus one
    // for a separate reply copy if another task takes over.
    const budget = { spare: 30 - 14 };
    const fresh = await ensureFreshSubscription(ctx, connection, budget);
    if (fresh.error) {
      return workspacePage(fresh.connection, collections, proposals, seen?.value ?? null, isAdmin,
        undefined, { type: "info", message: fresh.error });
    }
    if (budget.spare < 0) {
      return workspacePage(fresh.connection, collections, proposals, seen?.value ?? null, isAdmin,
        undefined, { type: "error", message: "Too many settings changes. The prompt was not sent. Try again." });
    }
    // Refresh can wait for Worker sync. Both previous snapshots may now be
    // obsolete. Read the current destination, then pin it across reservation.
    const settings = await ctx.settings.getVersioned<string>("connection");
    const current = parseStoredConnection(settings?.value);
    if (!settings || !current || !providerMatchesModel(current) ||
        current.model !== connection.model || current.workerBinding !== connection.workerBinding ||
        current.subscriptionAuth?.providerId !== connection.subscriptionAuth?.providerId ||
        current.subscriptionAuth?.generation !== fresh.connection.subscriptionAuth?.generation ||
        current.subscriptionAuth?.writtenAt !== fresh.connection.subscriptionAuth?.writtenAt) {
      return taskError("The model or connection changed. Reload before sending the prompt.");
    }
    const turn: ActiveTurn = {
      turnId: `turn_${randomId()}`,
      prompt,
      status: "running",
      lastUpdate: "Waiting for a response.",
      // The sandbox may stop before the final write. Expiry is a display
      // warning only. It never resends work or prevents a late completion.
      ...(current.subscriptionAuth ? { deadlineAt: Date.now() + 30_000 } : {}),
    };
    const reserved = await ctx.kv.compareAndSet("active_turn", seen?.revision ?? null, turn)
      .catch(() => null);
    if (!reserved?.applied) return taskError("Could not reserve the task. The prompt was not sent.");
    const canDispatch = async () => {
      const [owner, latest] = await Promise.all([
        loadActiveTurn(ctx),
        ctx.settings.getVersioned<string>("connection"),
      ]).catch(() => [null, null] as const);
      return owner?.turnId === turn.turnId && latest?.revision === settings.revision &&
        (turn.deadlineAt === undefined || turn.deadlineAt > Date.now());
    };
    if (!await canDispatch()) {
      const reason = "The task or connection changed. The prompt was not sent.";
      await mutateKey<ActiveTurn>(ctx, "active_turn", task =>
        task?.turnId === turn.turnId ? { ...task, deadlineAt: undefined, lastUpdate: reason } : "keep",
        budget,
      ).catch(() => "unavailable");
      return taskError(reason);
    }
    const result = await executeModelTurn(ctx, current, prompt, collections, async () => {
      // Each fallback must recheck task and settings before the next HTTP call.
      if (budget.spare < 3) return false;
      budget.spare -= 3;
      return canDispatch();
    });
    const updated: ActiveTurn = {
      ...turn,
      status: result.status,
      deadlineAt: undefined,
      lastUpdate: result.reply,
      responseModel: result.responseModel,
    };
    const saved = await mutateKey<ActiveTurn>(ctx, "active_turn", current =>
      current?.turnId === turn.turnId ? { ...current, ...updated } : "keep",
      budget,
    ).catch(() => "unavailable");
    const answer = result.status === "completed" ? result.reply :
      result.status === "truncated" ? `Truncated response · ${result.reply}` : undefined;
    // Keep a completed answer in the submitting request even if a different
    // prompt now owns the workspace. Never pair it with the other task's controls.
    const visible = saved === "stored" ? await loadActiveTurn(ctx).catch(() => updated) : null;
    if (visible?.turnId !== turn.turnId) {
      const blocks = answer ? await detachedReply(ctx, copyKey, { turnId: turn.turnId, text: answer }) : undefined;
      return workspacePage(current, collections, proposals, null, isAdmin, blocks, saved === "unavailable" ? {
        type: "error", message: "Could not confirm that the reply was saved to the task. Check before retrying.",
      } : {
        type: "info", message: answer
          ? "The active task changed. Copy this reply before reloading."
          : `The active task changed. ${result.reply}`,
      });
    }
    return workspacePage(current, collections, proposals, visible, isAdmin, undefined,
      result.status === "completed"
        ? { type: "success", message: "Pi Assistant responded." }
        : { type: "info", message: result.status === "truncated" ? "The response was truncated." : result.reply });
  }

  return workspacePage(
    connection,
    collections,
    proposals,
    activeTurn,
    isAdmin,
    undefined,
    undefined,
    pendingOAuth,
    pendingOAuth ? 1 : undefined,
  );
}

/**
 * Saved-entry Editor Side-Panel handler (`editor/assistant`). Collaborates with
 * the user on any entry whose collection is enabled on the Pi Assistant page.
 */
export async function piDurableEditorPanel(
  route: SandboxedRouteContext,
  ctx: PluginContext,
): Promise<BlockResponse> {
  const role = route.user?.role ?? 0;
  if (role < EDITOR) {
    return {
      blocks: [
        banner("error", "Permission denied", "Only Editors and Administrators can use Pi Assistant."),
      ],
    };
  }

  const connection = await loadConnection(ctx);
  if (!connection) {
    return {
      blocks: [
        banner(
          "default",
          "Pi not connected",
          "Open the Pi Assistant page in the sidebar to deploy and connect your Worker first.",
        ),
      ],
    };
  }

  const ui = (route as unknown as {
    ui?: { entry?: { collection?: string; id?: string; locale?: string; version?: number } };
  }).ui;
  const collection = ui?.entry?.collection ?? "pages";
  const entryId = ui?.entry?.id ?? "current";

  if (!connection.enabledCollections.includes(collection)) {
    return {
      blocks: [
        context(
          `Pi Assistant collaboration is currently disabled for the "${collection}" collection. Enable it on the Pi Assistant sidebar page.`,
        ),
      ],
    };
  }

  const event = parseInteraction(route.input);
  if (event?.type === "form_submit" && event.action_id === "collaborate_entry") {
    const instruction = cleanText(event.values.instruction, 500);
    if (!instruction) {
      return {
        blocks: [
          banner(
            "alert",
            "Nothing was queued",
            "Enter an instruction of up to 500 characters to collaborate on this entry.",
          ),
        ],
      };
    }
    const proposal: PendingProposal = {
      proposalId: `prop_pi_${randomId()}`,
      model: connection.model,
      collection,
      entryId,
      summary: `${collection}/${entryId}: ${instruction}`,
      targetTool: "content:collaborate",
      createdAt: new Date().toISOString(),
    };
    const result = await updateProposals(ctx, ledger => addProposal(ledger, proposal));
    if (result !== "saved") {
      const reason =
        result === "kept"
          ? `The approval queue is full (${MAX_PENDING_PROPOSALS} proposals), so nothing was saved. Review some proposals first.`
          : proposalWriteError(result);
      return {
        blocks: [
          banner(
            "error",
            result === "uncertain" ? "Request not confirmed" : "Request not queued",
            `${reason} Your instruction: "${instruction}"`,
          ),
        ],
      };
    }
    return {
      blocks: [
        banner(
          "default",
          "Queued for review",
          `Queued collaboration request for ${collection}/${entryId}: "${instruction}". Review it on the Pi Assistant page. No content was changed.`,
        ),
      ],
    };
  }

  return {
    blocks: [
      fields(
        ["Model", SUPPORTED_PI_MODELS[connection.model] ?? connection.model],
        ["Entry", `${collection}/${entryId}`],
      ),
      {
        type: "form",
        block_id: "pi-entry-form",
        fields: [
          {
            type: "text_input",
            action_id: "instruction",
            label: `Collaborate with Pi on this ${collection} entry`,
            placeholder: "Tighten copy, generate SEO description, or check links...",
          },
        ],
        submit: { label: "Ask Pi Assistant", action_id: "collaborate_entry" },
      },
    ],
  };
}
