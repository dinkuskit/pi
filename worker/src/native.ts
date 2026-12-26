import { isClaudeSubscription, type ProviderView } from "../../shared/provider";
import { createModels } from "@earendil-works/pi-ai/models";
import { registerLazyOAuthFlows } from "@earendil-works/pi-ai/lazy-oauth";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { kimiCodingProvider } from "@earendil-works/pi-ai/providers/kimi-coding";
import { metaProvider } from "@earendil-works/pi-ai/providers/meta";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import type { AuthType, Credential, CredentialStore } from "@earendil-works/pi-ai";

// Pi loads its OAuth implementations lazily. Register literal imports so
// Wrangler includes them, without putting Pi in the EmDash sandbox bundle.
registerLazyOAuthFlows();
function runtime(credentials: CredentialStore) {
  const models = createModels({
    credentials, authContext: { env: async () => undefined, fileExists: async () => false },
  });
  for (const provider of [anthropicProvider(), githubCopilotProvider(), googleProvider(),
    kimiCodingProvider(), metaProvider(), openaiProvider(), openaiCodexProvider(), xaiProvider()]) {
    models.setProvider(provider);
  }
  return models;
}


// These flows have a native device mode. The other ChatGPT method needs
// a localhost listener. Never treat every OAuth app as a subscription.
const devices = new Set(["openai-codex", "github-copilot", "kimi-coding", "meta", "xai"]);
const invalid = { ok: false } as const;
type Grant = { id: string; providerId: string; credential: Credential };
type RecordState = { revision: string; grant?: Grant };
type Attempt = {
  actor: string; controller: AbortController; id: string; deadline: number;
  display?: { code: string; url: string };
};
type Input = Record<string, unknown>;

export class NativePi {
  private readonly ctx: DurableObjectState;
  private readonly pending = new Map<string, Attempt>();
  private readonly failed = new Map<string, { actor: string; reason: ProviderView["failed"] }>();
  private readonly writes = new Map<string, Promise<unknown>>();

  constructor(ctx: DurableObjectState) { this.ctx = ctx; }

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

  private async start(key: string, actor: string, provider: string, secret?: string) {
    const { grant } = this.state(key);
    const attempt: Attempt = {
      id: crypto.randomUUID(), actor, controller: new AbortController(), deadline: Date.now() + 300_000,
    };
    const models = runtime(this.store(key, grant?.id, attempt));
    const method: AuthType = secret === undefined ? "oauth" : "api_key";
    const auth = models.getProvider(provider)?.auth;
    if (method === "oauth" ? !devices.has(provider) || !auth?.oauth?.isSubscription
      : !auth?.apiKey?.login || !secret?.trim() || secret.length > 4096) throw new Error("Unsupported");

    this.ctx.storage.kv.put(key, { revision: attempt.id, grant });
    this.pending.set(key, attempt);
    this.failed.delete(key);
    const timer = setTimeout(() => attempt.controller.abort(), 300_000);
    let ready!: () => void;
    const first = new Promise<void>(resolve => { ready = resolve; });
    const login = models.login(provider, method, {
      signal: attempt.controller.signal,
      prompt: async prompt => {
        if (prompt.type === "secret" && secret !== undefined) return secret;
        if (provider === "openai-codex" && prompt.type === "select" &&
            prompt.options.some(option => option.id === "device_code")) return "device_code";
        if (provider === "github-copilot" && prompt.type === "text") return ""; // github.com
        throw new Error("Interactive prompt requires a different client");
      },
      notify: event => {
        if (event.type !== "device_code") return;
        const url = new URL(event.verificationUri);
        if (url.protocol !== "https:" || url.username || url.password || !event.userCode) {
          throw new Error("Invalid verification screen");
        }
        attempt.display = { url: url.href, code: event.userCode };
        ready();
      },
    }).catch(error => {
      if (this.pending.get(key) === attempt) {
        this.pending.delete(key);
        // Pi 1.11 reports this prerequisite in a message containing an
        // account-specific URL. Only the category may leave the Worker.
        const setup = provider === "meta" && error instanceof Error &&
          error.message.startsWith("Meta did not issue an API key. Complete setup at ");
        this.failed.set(key, { actor, reason: setup ? "meta_setup" : "sign_in" });
      }
    }).finally(() => { clearTimeout(timer); ready(); });
    this.ctx.waitUntil(login);
    // A slow device endpoint should not hold the admin request for minutes.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([first, new Promise(resolve => { timeout = setTimeout(resolve, 1800); })]);
    clearTimeout(timeout);
  }

  private async view(key: string, binding: string, actor: string): Promise<ProviderView> {
    const { revision, grant } = this.state(key);
    const models = runtime(this.store(key, grant?.id));
    const providers = models.getProviders().map(p => ({
      id: p.id, name: p.name, key: !!p.auth.apiKey?.login,
      ...(devices.has(p.id) && p.auth.oauth?.isSubscription ? { subscription: p.auth.oauth.name } : {}),
    }));
    const active = grant && {
      id: grant.id, label: models.getProvider(grant.providerId)!.name, providerId: grant.providerId,
      authType: grant.credential.type,
      models: (await models.getAvailable(grant.providerId)).map(m => m.id),
    };
    const pending = this.pending.get(key);
    const failure = this.failed.get(key);
    const latest = this.state(key);
    if (revision !== latest.revision || grant?.id !== latest.grant?.id) throw new Error("Changed");
    return {
      ok: true, binding, revision, providers, active, failed: failure?.actor === actor ? failure.reason : undefined,
      pending: pending && (pending.actor === actor ? { busy: false, ...pending.display } : { busy: true }),
    };
  }

  async handle(input: Input) {
    const { action, binding, actor, providerId } = input;
    if (typeof binding !== "string" || !/^[a-zA-Z0-9_-]{16,64}$/.test(binding) ||
        typeof actor !== "string" || !actor) return invalid;
    const key = "pi:v1:" + binding;
    const state = this.state(key);
    const { grant } = state;
    const pending = this.pending.get(key);
    if (action === "turn") {
      const receipt = { ok: true, binding, id: input.id, model: input.model };
      if (typeof input.id !== "string" || typeof input.model !== "string") return invalid;
      if (!grant || grant.id !== input.id || grant.providerId !== providerId) {
        return { ...receipt, status: "failed", reason: "auth" };
      }
      if (typeof input.prompt !== "string" || !input.prompt.trim() || input.prompt.length > 500 ||
          typeof input.system !== "string") return invalid;
      const models = runtime(this.store(key, grant.id));
      const model = (await models.getAvailable(grant.providerId)).find(m => m.id === input.model);
      if (!model || this.state(key).grant?.id !== grant.id) {
        return { ...receipt, status: "failed", reason: "access" };
      }
      let sent = false;
      let rejection: string | undefined;
      const result = await models.completeSimple(model, {
        systemPrompt: input.system, messages: [{ role: "user", content: input.prompt, timestamp: Date.now() }],
      }, {
        maxRetries: 0, signal: AbortSignal.timeout(25_000),
        fetch: async (url, init) => {
          if (this.state(key).grant?.id !== grant.id) throw new Error("Provider changed");
          sent = true;
          const response = await fetch(url, { ...init, redirect: "manual" });
          rejection = response.status === 401 ? "auth" : response.status === 402 ? "billing" :
            response.status === 403 ? "access" : response.status === 429 ? "limit" : undefined;
          return response;
        },
      });
      const reply = result.content.flatMap(b => b.type === "text" ? [b.text] : []).join("").trim();
      if (result.stopReason !== "stop" && result.stopReason !== "length") {
        // Pi wraps authentication setup failures in a terminal message.
        // Never include the error, an account identifier or a URL in a receipt.
        if (!sent && result.errorMessage?.startsWith(`OAuth refresh failed for ${grant.providerId}`)) {
          return { ...receipt, status: "failed", reason: "renew" };
        }
        if (rejection) return { ...receipt, status: "failed", reason: rejection };
        if (reply && (result.stopReason === "aborted" || result.stopReason === "error")) {
          return { ...receipt, status: "interrupted", reply, responseModel: result.responseModel };
        }
        return invalid;
      }
      return { ...receipt, responseModel: result.responseModel,
        status: result.stopReason === "length" ? "truncated" : "completed", reply };
    }
    if (action === "list") return this.view(key, binding, actor);
    if (input.revision !== state.revision) return invalid;
    if (action === "cancel") {
      if (!pending || pending.actor !== actor || pending.id !== input.revision) return invalid;
      this.pending.delete(key);
      pending.controller.abort();
      this.ctx.storage.kv.put(key, { revision: crypto.randomUUID(), grant });
    } else if (pending) return invalid;
    else if (action === "start" && !grant && typeof providerId === "string") {
      if (input.secret !== undefined && (typeof input.secret !== "string" || isClaudeSubscription(input.secret))) return invalid;
      if (providerId === "github-copilot" && input.secret === undefined && input.allowModelChanges !== true) {
        return invalid;
      }
      await this.start(key, actor, providerId, input.secret);
    } else if (action === "logout" && grant) {
      await runtime(this.store(key, grant.id)).logout(grant.providerId);
      this.failed.delete(key);
    } else return invalid;
    return this.view(key, binding, actor);
  }
}
