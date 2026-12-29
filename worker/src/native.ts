import { isClaudeSubscription, isStoreKey, type ProviderView, type Scope } from "./provider";
import { appendDocsNotice, formatDocsSystemContext, lookupPublicDocs, parseKnownVersions } from "./docs-lookup";
import { createModels } from "@earendil-works/pi-ai/models";
import { registerLazyOAuthFlows } from "@earendil-works/pi-ai/lazy-oauth";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import type { AssistantMessage, AuthType, Credential, CredentialStore } from "@earendil-works/pi-ai";

// Pi loads its OAuth implementations lazily. Register literal imports so
// Wrangler includes them, without putting Pi in the EmDash sandbox bundle.
registerLazyOAuthFlows();
function runtime(credentials: CredentialStore) {
  const models = createModels({
    credentials, authContext: { env: async () => undefined, fileExists: async () => false },
  });
  for (const provider of builtinProviders()) models.setProvider(provider);
  return models;
}

// Dynamic catalogs (e.g. Radius) can be narrower than the bundled snapshot.
// Recheck before dispatch, using only the grant for the selected provider.
async function available(models: ReturnType<typeof runtime>, providerId: string, turn?: AbortSignal) {
  const provider = models.getProvider(providerId);
  if (!provider) return;
  if (provider.refreshModels) {
    const limit = AbortSignal.timeout(3500);
    const signal = turn ? AbortSignal.any([turn, limit]) : limit;
    const result = await models.refresh({ providers: [providerId], signal });
    if (result.aborted || result.errors.size) return;
  }
  return models.getAvailable(providerId);
}

// Pi 1.11 marks subscription OAuth methods, but its ApiKeyAuth type does
// not distinguish a seat/plan key from a metered API key. This restriction
// applies only to sharing, never to the personal Pi catalog.
function personalKey(id: string) {
  return id.startsWith("qwen-token-plan") || id.startsWith("xiaomi-token-plan") ||
    id === "kimi-coding" || id === "opencode-go" || id === "zai" || id === "zai-coding-cn" ||
    id === "github-copilot";
}

const invalid = { ok: false } as const;
type Grant = { id: string; providerId: string; credential: Credential };
function shareable({ providerId, credential }: Grant): boolean {
  return credential.type === "api_key" && !personalKey(providerId) && isStoreKey(providerId, credential.key);
}
type RecordState = { revision: string; grant?: Grant };
type Attempt = {
  actor: string; controller: AbortController; id: string; deadline: number;
  display?: { code: string; url: string } | { promptId: string; providerId: string; url: string };
  answer?: (value: string) => void;
  done?: Promise<void>;
};
type Input = Record<string, unknown>;

// Both starting and answering a prompt can involve a slow provider.
// The editor can check again while Pi finishes the same attempt.
async function waitForStep(step: Promise<void>) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try { await Promise.race([step, new Promise(resolve => { timeout = setTimeout(resolve, 1800); })]); }
  finally { clearTimeout(timeout); }
}

export class NativePi {
  private readonly ctx: DurableObjectState;
  private readonly pending = new Map<string, Attempt>();
  private readonly failed = new Map<string, { actor: string; reason: ProviderView["failed"] }>();
  private readonly writes = new Map<string, Promise<unknown>>();

  constructor(ctx: DurableObjectState, private readonly azureConfigured = false) { this.ctx = ctx; }

  private keyLimit(provider: string) {
    if (provider === "amazon-bedrock") return "Pi’s Bedrock adapter cannot use this Worker’s request checks.";
    if (provider === "azure" && !this.azureConfigured) return "Configure AZURE_OPENAI_RESOURCE_NAME on this Worker first.";
  }

  private state(key: string): RecordState {
    return this.ctx.storage.kv.get<RecordState>(key) ?? { revision: "initial" };
  }

  // The DO is the sole writer. Serialize Pi refreshes across awaits, and
  // check the grant again at commit so a logout or a new login always wins.
  private async serialize<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const last = this.writes.get(key) ?? Promise.resolve();
    const next = last.then(operation, operation);
    this.writes.set(key, next);
    try { return await next; }
    finally { if (this.writes.get(key) === next) this.writes.delete(key); }
  }

  private store(key: string, id?: string, login?: Attempt): CredentialStore {
    const current = () => {
      const grant = this.state(key).grant;
      if (grant?.id !== id) throw new Error("Provider changed");
      return grant;
    };
    return {
      read: async provider => {
        const grant = current();
        return grant?.providerId === provider ? grant.credential : undefined;
      },
      list: async () => {
        const grant = current();
        return grant ? [{ providerId: grant.providerId, type: grant.credential.type }] : [];
      },
      modify: (providerId, update, options) => this.serialize(key, async () => {
        options?.signal?.throwIfAborted();
        const grant = current();
        if (!login && grant?.providerId !== providerId) throw new Error("Wrong provider");
        const credential = await update(grant?.providerId === providerId ? grant.credential : undefined);
        options?.signal?.throwIfAborted();
        current();
        if (!credential) return grant?.credential;
        const state = this.state(key);
        if (login && (login !== this.pending.get(key) || login.id !== state.revision ||
            login.controller.signal.aborted || Date.now() >= login.deadline)) throw new Error("Expired");
        const next = { id: login?.id ?? grant!.id, providerId, credential };
        this.ctx.storage.kv.put(key, { revision: state.revision, grant: next });
        if (login) this.pending.delete(key);
        return credential;
      }),
      delete: async provider => {
        if (current()?.providerId !== provider) throw new Error("Provider changed");
        this.ctx.storage.kv.put(key, { revision: crypto.randomUUID() });
      },
    };
  }

  private async start(key: string, actor: string, provider: string, input: Input, secret?: string) {
    const { grant } = this.state(key);
    const attempt: Attempt = {
      id: crypto.randomUUID(), actor, controller: new AbortController(), deadline: Date.now() + 300_000,
    };
    const models = runtime(this.store(key, grant?.id, attempt));
    const method: AuthType = secret === undefined ? "oauth" : "api_key";
    const auth = models.getProvider(provider)?.auth;
    if (method === "oauth" ? !auth?.oauth?.login
      : this.keyLimit(provider) || !auth?.apiKey?.login || !secret?.trim() || secret.length > 4096) throw new Error("Unsupported");

    const details: string[] = [];
    if (provider === "cloudflare-workers-ai" || provider === "cloudflare-ai-gateway") {
      if (typeof input.accountId !== "string" || !/^[a-f0-9]{32}$/i.test(input.accountId)) return "accountId" as const;
      details.push(input.accountId);
      if (provider === "cloudflare-ai-gateway") {
        if (typeof input.gatewayId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(input.gatewayId)) return "gatewayId" as const;
        details.push(input.gatewayId);
      }
    }
    this.ctx.storage.kv.put(key, { revision: attempt.id, grant });
    this.pending.set(key, attempt);
    this.failed.delete(key);
    const timer = setTimeout(() => attempt.controller.abort(), 300_000);
    let ready!: () => void;
    const first = new Promise<void>(resolve => { ready = resolve; });
    let browserUrl: string | undefined;
    let prompted = false;
    const login = models.login(provider, method, {
      signal: attempt.controller.signal,
      prompt: async prompt => {
        if (prompt.type === "secret" && secret !== undefined) return secret;
        if (prompt.type === "select") {
          const method = secret === undefined ? ["device_code", "device-code", "copy_code"] : ["api-key", "bearer-token"];
          const choice = prompt.options.find(option => method.includes(option.id));
          if (choice) return choice.id;
        }
        if (prompt.type === "manual_code" && browserUrl && method === "oauth") {
          // The SDK owns this interaction, its state, exchange and refresh. Keep
          // only the live prompt on the attempt. Never persist a URL or answer.
          const signal = prompt.signal
            ? AbortSignal.any([attempt.controller.signal, prompt.signal]) : attempt.controller.signal;
          signal.throwIfAborted();
          attempt.display = { promptId: crypto.randomUUID(), providerId: provider, url: browserUrl };
          browserUrl = undefined;
          return new Promise<string>((resolve, reject) => {
            const cancel = () => reject(new Error("Sign-in cancelled"));
            signal.addEventListener("abort", cancel, { once: true });
            attempt.answer = value => {
              signal.removeEventListener("abort", cancel);
              resolve(value);
            };
            ready();
          }).finally(() => { attempt.answer = undefined; attempt.display = undefined; });
        }
        if (prompt.type === "text" && details.length) return details.shift()!;
        if (provider === "github-copilot" && prompt.type === "text") return ""; // github.com
        throw new Error("Interactive prompt requires a different client");
      },
      notify: event => {
        if (event.type !== "auth_url" && event.type !== "device_code") return;
        const url = new URL(event.type === "auth_url" ? event.url : event.verificationUri);
        if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid sign-in URL");
        if (event.type === "auth_url") {
          // A Worker's virtual port cannot receive a browser's localhost return.
          // Only offer a link paired with Pi's own remote manual prompt.
          for (const name of ["redirect_uri", "callback_url"]) {
            const uri = url.searchParams.get(name);
            if (uri && new URL(uri).protocol !== "https:") throw new Error("Local return required");
          }
          prompted = true;
          browserUrl = url.href;
          return;
        }
        if (!event.userCode) throw new Error("Missing device code");
        prompted = true;
        attempt.display = { url: url.href, code: event.userCode };
        ready();
      },
    }).then(() => {}, () => {
      if (this.pending.get(key) === attempt) {
        this.pending.delete(key);
        // Explain the failure of the two loopback-only flows in Pi 1.11.
        // Always try Pi first, so an upstream remote method takes effect.
        const local = !prompted && method === "oauth" && (provider === "openai" || provider === "openrouter");
        this.failed.set(key, { actor, reason: local ? "local_callback" : "sign_in" });
      }
    }).finally(() => { clearTimeout(timer); ready(); });
    attempt.done = login;
    this.ctx.waitUntil(login);
    await waitForStep(first);
  }

  private async view(key: string, binding: string, actor: string, scope: Scope): Promise<ProviderView> {
    const { revision, grant } = this.state(key);
    const models = runtime(this.store(key, grant?.id));
    const providers = models.getProviders().map(p => ({
      id: p.id, name: p.name, key: !!p.auth.apiKey?.login && (scope === "personal" || !personalKey(p.id)),
      keyLabel: p.auth.apiKey?.name, keyLimit: this.keyLimit(p.id) ??
        (!p.refreshModels && !p.getModels().length ? "Pi lists this provider without chat models." : undefined),
      ...(scope === "personal" && p.auth.oauth?.login ? {
        account: p.auth.oauth.name, subscription: p.auth.oauth.isSubscription === true,
      } : {}),
    }));
    const restricted = scope === "store" && grant && !shareable(grant);
    const catalog = grant && !restricted ? await available(models, grant.providerId) : undefined;
    const active = grant && {
      id: grant.id, label: models.getProvider(grant.providerId)?.name ?? grant.providerId, providerId: grant.providerId,
      authType: grant.credential.type,
      models: catalog?.map(m => m.id) ?? [], catalogFailed: !catalog,
    };
    const pending = this.pending.get(key);
    const failure = this.failed.get(key);
    const latest = this.state(key);
    if (revision !== latest.revision || grant?.id !== latest.grant?.id) throw new Error("Changed");
    return {
      ok: true, binding, scope, revision, providers, active, failed: failure?.actor === actor ? failure.reason : undefined,
      pending: pending && (pending.actor === actor ? { busy: false, ...pending.display } : { busy: true }),
    };
  }

  /**
   * Resolve a verified, currently active Pi provider grant and model catalog
   * for durable task execution, reusing the same store/personal rules as `/pi`.
   */
  async resolveGrant(input: {
    binding: string;
    actor: string;
    scope: Scope;
    id: string;
    providerId: string;
    modelId: string;
    signal?: AbortSignal;
  }): Promise<
    | { ok: true; models: ReturnType<typeof runtime> }
    | { ok: false; reason: "auth" | "access" | "timeout" }
  > {
    const { binding, actor, scope, id, providerId, modelId, signal } = input;
    if (scope === "store" && personalKey(providerId)) return { ok: false, reason: "access" };
    const key = scope === "store" ? "pi:v2:" + binding + ":store" : "pi:v2:" + binding + ":user:" + actor;
    const { grant } = this.state(key);
    if (!grant || grant.id !== id || grant.providerId !== providerId) {
      return { ok: false, reason: "auth" };
    }
    if ((scope === "store" && !shareable(grant)) || this.keyLimit(grant.providerId)) {
      return { ok: false, reason: "access" };
    }
    if (signal?.aborted) return { ok: false, reason: "timeout" };
    const models = runtime(this.store(key, grant.id));
    const model = (await available(models, grant.providerId, signal))?.find(m => m.id === modelId);
    if (signal?.aborted) return { ok: false, reason: "timeout" };
    if (!model || this.state(key).grant?.id !== grant.id) {
      return { ok: false, reason: "access" };
    }
    return { ok: true, models };
  }

  async handle(input: Input) {
    const { action, binding, actor, providerId } = input;
    if (typeof binding !== "string" || !/^[a-zA-Z0-9_-]{16,64}$/.test(binding) ||
        typeof actor !== "string" || !actor) return invalid;
    // The authenticated plugin sets actor and role from the EmDash route.
    // Never open the old site-wide subscription record as a personal login.
    const scope = input.scope;
    if (scope !== "store" && scope !== "personal") return invalid;
    if (scope === "store" && (action === "start" || action === "turn") &&
        (typeof providerId !== "string" || personalKey(providerId))) return invalid;
    if (scope === "store" && action !== "list" && action !== "turn") {
      if (input.manageStore !== true || (action === "start" && typeof input.secret !== "string")) return invalid;
    }
    const key = scope === "store" ? "pi:v2:" + binding + ":store" : "pi:v2:" + binding + ":user:" + actor;
    const state = this.state(key);
    const { grant } = state;
    const pending = this.pending.get(key);
    if (action === "turn") {
      const receipt = { ok: true, binding, scope, id: input.id, model: input.model };
      if (typeof input.id !== "string" || typeof input.model !== "string") return invalid;
      if (!grant || grant.id !== input.id || grant.providerId !== providerId) {
        return { ...receipt, status: "failed", reason: "auth" };
      }
      if (typeof input.prompt !== "string" || !input.prompt.trim() || input.prompt.length > 500 ||
          typeof input.system !== "string") return invalid;
      if (input.docsLookup !== undefined && typeof input.docsLookup !== "boolean") return invalid;
      if (input.docsVersions !== undefined &&
          (typeof input.docsVersions !== "object" || input.docsVersions === null || Array.isArray(input.docsVersions))) {
        return invalid;
      }
      if ((scope === "store" && !shareable(grant)) || this.keyLimit(grant.providerId)) {
        return { ...receipt, status: "failed", reason: "access" };
      }
      // Older callers omit the deadline. Never extend a turn past 25s,
      // even if the caller has a fast clock. Catalog and generation share it.
      const now = Date.now();
      if (input.deadlineAt !== undefined && !Number.isSafeInteger(input.deadlineAt)) return invalid;
      const deadline = typeof input.deadlineAt === "number" ? Math.min(input.deadlineAt, now + 25_000) : now + 25_000;
      const timeout = { ...receipt, status: "failed", reason: "timeout" };
      if (deadline <= now) return timeout;
      const signal = AbortSignal.timeout(deadline - now);
      const expired = () => signal.aborted || Date.now() >= deadline;
      const models = runtime(this.store(key, grant.id));
      const model = (await available(models, grant.providerId, signal))?.find(m => m.id === input.model);
      if (expired()) return timeout;
      if (!model || this.state(key).grant?.id !== grant.id) {
        return { ...receipt, status: "failed", reason: "access" };
      }
      let systemPrompt = input.system;
      let docsResult: Awaited<ReturnType<typeof lookupPublicDocs>> | undefined;
      if (input.docsLookup === true) {
        docsResult = await lookupPublicDocs(input.prompt, {
          knownVersions: parseKnownVersions(input.docsVersions),
          signal,
          deadlineAt: deadline,
        });
        if (expired()) return timeout;
        if (this.state(key).grant?.id !== grant.id) {
          return { ...receipt, status: "failed", reason: "access" };
        }
        const docsContext = formatDocsSystemContext(docsResult);
        if (docsContext) systemPrompt = `${systemPrompt}\n\n${docsContext}`;
      }
      let sent = false;
      let rejection: string | undefined;
      const stream = models.streamSimple(model, {
        systemPrompt, messages: [{ role: "user", content: input.prompt, timestamp: Date.now() }],
      }, {
        // Use Pi's HTTP stream so the final grant and deadline checks
        // also run for models that would otherwise open a WebSocket.
        maxRetries: 0, signal, transport: "sse",
        fetch: async (url, init) => {
          if (this.state(key).grant?.id !== grant.id) throw new Error("Provider changed");
          if (expired()) throw new Error("Turn expired");
          sent = true;
          const response = await fetch(url, { ...init, redirect: "manual" });
          rejection = response.status === 401 ? "auth" : response.status === 402 ? "billing" :
            response.status === 403 ? "access" : response.status === 429 ? "limit" : undefined;
          return response;
        },
      });
      // Pi can return an empty terminal error after delivering text (e.g.
      // Radius on early EOF). Keep a reference to Pi's live content and
      // extract only visible text, once. Never replay the model request.
      let partial: AssistantMessage["content"] = [];
      for await (const event of stream) {
        if (event.type === "text_delta" || event.type === "text_end") partial = event.partial.content;
      }
      const result = await stream.result();
      const text = (content: AssistantMessage["content"]) =>
        content.flatMap(b => b.type === "text" ? [b.text] : []).join("").trim();
      const reply = text(result.content);
      if (result.stopReason !== "stop" && result.stopReason !== "length") {
        // Pi wraps authentication setup failures in a terminal message.
        // Never include the error, an account identifier or a URL in a receipt.
        if (!sent && expired()) return timeout;
        if (!sent && result.errorMessage?.startsWith(`OAuth refresh failed for ${grant.providerId}`)) {
          return { ...receipt, status: "failed", reason: "renew" };
        }
        if (rejection) return { ...receipt, status: "failed", reason: rejection };
        if (result.stopReason === "aborted" || result.stopReason === "error") {
          const received = reply || text(partial);
          if (received) {
            return { ...receipt, status: "interrupted",
              reply: appendDocsNotice(received, docsResult), responseModel: result.responseModel };
          }
        }
        return invalid;
      }
      return { ...receipt, responseModel: result.responseModel,
        status: result.stopReason === "length" ? "truncated" : "completed",
        reply: reply ? appendDocsNotice(reply, docsResult) : reply };
    }
    if (action === "list") return this.view(key, binding, actor, scope);
    if (input.revision !== state.revision) return invalid;
    if (action === "answer") {
      if (scope !== "personal" || !pending?.answer || !pending.done || pending.actor !== actor ||
          pending.id !== input.revision || !pending.display || !("promptId" in pending.display) ||
          input.promptId !== pending.display.promptId || pending.controller.signal.aborted ||
          Date.now() >= pending.deadline || typeof input.code !== "string" ||
          !input.code.trim() || input.code.length > 8192) return invalid;
      // Consume before yielding so a double submit cannot answer twice.
      const answer = pending.answer;
      pending.answer = undefined;
      pending.display = undefined;
      answer(input.code.trim());
      await waitForStep(pending.done);
    } else if (action === "cancel") {
      if (!pending || pending.actor !== actor || pending.id !== input.revision) return invalid;
      this.pending.delete(key);
      pending.controller.abort();
      this.ctx.storage.kv.put(key, { revision: crypto.randomUUID(), grant });
    } else if (pending) return invalid;
    else if (action === "start" && !grant && typeof providerId === "string") {
      if (scope === "store" && !isStoreKey(providerId, input.secret)) return invalid;
      if (input.secret !== undefined && (typeof input.secret !== "string" || isClaudeSubscription(input.secret))) return invalid;
      if (providerId === "github-copilot" && input.secret === undefined && input.allowModelChanges !== true) {
        return invalid;
      }
      if (providerId === "meta" && input.secret === undefined && input.allowApiAccess !== true) return invalid;
      const invalidField = await this.start(key, actor, providerId, input, input.secret);
      if (invalidField) return { ...await this.view(key, binding, actor, scope), invalidField };
    } else if (action === "logout" && grant) {
      await runtime(this.store(key, grant.id)).logout(grant.providerId);
      this.failed.delete(key);
    } else return invalid;
    return this.view(key, binding, actor, scope);
  }
}
