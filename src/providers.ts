import type { Block } from "@emdash-cms/blocks/server";
import type { PluginContext } from "emdash/plugin";
import { isStoreKey, type ProviderView, type Scope } from "../worker/src/provider.js";
import type { PiDurableConnection } from "./admin.js";

export type Selection = Omit<NonNullable<ProviderView["active"]>, "models"> & { scope: Scope };

export async function callPi(
  ctx: PluginContext, connection: PiDurableConnection, actor: string, body: Record<string, unknown>,
  scope: Scope = "personal", manageStore = false,
) {
  const { workerToken, workerUrl } = connection;
  const binding = connection.credentialBinding ?? connection.workerBinding;
  if (!ctx.http || !actor || !binding || !workerToken || workerToken === "default") throw new Error("Setup required");
  const url = new URL(workerUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid Worker URL");
  }
  const response = await ctx.http.fetch(workerUrl.replace(/\/+$/, "") + "/pi", {
    method: "POST", redirect: "manual",
    headers: { authorization: `Bearer ${workerToken}`, "content-type": "application/json" },
    body: JSON.stringify({ ...body, binding, actor, scope, ...(scope === "store" ? { manageStore } : {}) }),
  });
  if (!response.ok) throw new Error("Worker unavailable");
  const result = await response.json() as Record<string, unknown>;
  if (result?.ok !== true || result.binding !== binding || result.scope !== scope) throw new Error("Worker changed");
  return result;
}

// EmDash counts every option and its two strings toward the same 2,000
// nodes as the proposal queue, task and settings on this page.
const PAGE_SIZE = 100;

const hint = (text: string): Block => ({ type: "context", text });
const button = (label: string, action_id: string, value?: string): Block => ({
  type: "actions", elements: [{ type: "button", label, action_id, value }],
});

export function providerBlocks(connection: PiDurableConnection, isAdmin: boolean, view?: ProviderView): Block[] {
  if (!connection.workerBinding || connection.workerToken === "default") {
    return [hint("Reconnect your Worker with a matching PI_WORKER_TOKEN to enable Pi sign-in.")];
  }
  if (!view) return [
    hint("Choose your own sign-in or use a store API key if one is available. Your choice follows your EmDash account on this store."),
    button("Personal connection", "pi_list"),
    button("Store API access", "pi_store_list"),
  ];
  const { providers, active, pending, revision, scope } = view;
  const store = scope === "store";
  const prefix = store ? "pi_store_" : "pi_";
  const switchScope = store ? button("Personal connection", "pi_list") : button("Store API access", "pi_store_list");
  const version = connection.workerBinding + "." + revision;
  const refresh = button("Check sign-in", prefix + "list");
  if (pending) {
    if (pending.busy) return [hint("Sign-in in progress."), refresh];
    const redirect = pending.url && new URL(pending.url);
    const safe = redirect && redirect.protocol === "https:" && !redirect.username && !redirect.password;
    if (!store && safe && pending.promptId) {
      const account = providers.find(p => p.id === pending.providerId)?.account;
      if (!account) throw new Error("Unknown sign-in");
      const steps: Block[] = [{ type: "header", text: account }];
      if (pending.providerId === "anthropic") steps.push(hint(
        "Anthropic restricts Claude plan use in third-party apps. Continue only with authorization. API usage is billed separately from Claude Pro or Max."));
      if (view.invalidCode) steps.push(hint("Enter the one-time code from the provider’s page."));
      return [...steps, {
        type: "empty", size: "sm", title: "Sign in with your provider",
        description: "Open the sign-in page, then return here with the one-time code it shows.",
        actions: [{ type: "link", label: "Open sign-in page", target: { kind: "external", url: redirect.href } }],
      }, {
        type: "form", block_id: "pi-manual-" + pending.promptId,
        fields: [{ type: "secret_input", action_id: "code", label: "One-time code", has_value: false }],
        submit: { label: "Finish sign-in", action_id: "pi_answer." + version + "." + pending.promptId },
      }, button("Cancel sign-in", "pi_cancel", version)];
    }
    const step: Block = safe && pending.code ? {
      type: "empty", size: "sm", title: "Approve with your provider",
      description: "Use this code on the provider’s page. Return here and check sign-in after approving.",
      command_line: pending.code,
      actions: [{ type: "link", label: "Open sign-in page", target: { kind: "external", url: redirect.href } }],
    } : hint("Waiting for Pi to start sign-in.");
    return [step, refresh, button("Cancel sign-in", prefix + "cancel", version)];
  }
  if (view.confirmMeta) return [
    { type: "header", text: "Meta" },
    hint("Pi enables Meta Model API access when you sign in. API use can incur pay-as-you-go charges outside a Muse Code subscription."),
    button("Enable API access and sign in", "pi_allow_meta", version),
    button("Back to providers", "pi_list"),
  ];
  if (view.confirmCopilot) return [
    { type: "header", text: "GitHub Copilot" },
    hint("Pi may enable additional models on your GitHub Copilot account when you approve the device code. This can change account settings before you choose your model. Signing out here does not undo those changes."),
    button("Allow model changes and sign in", "pi_allow_copilot", version),
    button("Back to providers", "pi_list"),
  ];
  const blocks: Block[] = [{ type: "header", text: store ? "Store API access" : "Personal connection" }];
  if (view.failed === "local_callback") blocks.push(hint(
    "This Pi sign-in needs a local browser callback. For ChatGPT, choose the Codex device option. OpenRouter also accepts an API key."));
  else if (view.failed) blocks.push(hint("Pi could not finish sign-in. Check the provider and try again."));
  if (active) {
    blocks.push({ type: "header", text: active.label });
    if (active.catalogFailed) blocks.push(hint("Pi could not refresh this account’s model list. Reopen providers to try again."));
    else if (active.models.length) {
      const current = connection.provider?.scope === scope && connection.provider.id === active.id ? connection.model.slice(active.providerId.length + 1) : "";
      const count = Math.ceil(active.models.length / PAGE_SIZE);
      const page = view.modelPage ?? Math.max(0, Math.floor(active.models.indexOf(current) / PAGE_SIZE));
      const visible = active.models.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
      if (count > 1) blocks.push(hint("Model page " + (page + 1) + " of " + count + " · " + active.models.length + " models"));
      blocks.push({
        type: "form", block_id: "pi-model",
        fields: [{
          type: "select", action_id: "model", label: store ? "Choose a store-funded model" : "Choose your model",
          initial_value: visible.includes(current) ? current : "choose",
          options: [{ label: "Select a model", value: "choose" }, ...visible.map(value => ({ label: value, value }))],
        }],
        submit: { label: store ? "Use store billing" : "Use this model", action_id: prefix + "model." + version },
      });
      if (page > 0) blocks.push(button("Previous models", prefix + "page_" + (page - 1), version));
      if (page + 1 < count) blocks.push(button("Next models", prefix + "page_" + (page + 1), version));
    } else blocks.push(hint("Pi has no available chat models for this provider."));
    if (!store || isAdmin) blocks.push(
      hint(store ? "Removing this API key stops store-funded requests for everyone." : "Signing out removes your saved connection on this store."),
      button(store ? "Remove store API key" : "Sign out of Pi", prefix + "logout", version));
    return [...blocks, switchScope];
  }
  if (store && !isAdmin) return [...blocks, hint("An administrator has not enabled store billing."), switchScope];
  blocks.push(hint(store
    ? "Use a store-owned API key approved for shared use. All editors and administrators can choose it and bill requests to the store."
    : "Only you can use this connection in EmDash. The store’s Worker saves the credential. Connect only to a store you trust. Ordinary prompts and replies stay with your EmDash account on this store. Proposals submitted for review are shared in the approval queue."));
  const keys = providers.filter(p => p.key);
  if (view.keyForm) {
    const { providerId, actor } = view.keyForm;
    const selected = keys.find(p => p.id === providerId);
    if (!selected) throw new Error("Provider unavailable");
    blocks.push({ type: "header", text: selected.name });
    if (view.invalidField === "storeKey") blocks.push(hint(providerId === "xai"
      ? "Enter a store-owned xAI API key from the console. Grok sign-in is personal."
      : "Enter a store-owned OpenAI API key. ChatGPT sign-in is personal."));
    if (view.invalidField === "accountId") blocks.push(hint("Enter a Cloudflare account ID with 32 hexadecimal characters."));
    if (view.invalidField === "gatewayId") blocks.push(hint("Gateway ID must contain 1–64 letters, numbers, hyphens or underscores."));
    if (selected.keyLimit) {
      return [...blocks, hint(selected.keyLimit), button("Back to providers", prefix + "list")];
    }
    if (selected.id === "anthropic") blocks.push(hint("Anthropic API usage is billed separately from Claude Pro or Max."));
    if (selected.id === "meta") blocks.push(hint("Meta Model API keys use pay-as-you-go billing."));
    const cloudflare = selected.id === "cloudflare-ai-gateway" || selected.id === "cloudflare-workers-ai";
    blocks.push({
      type: "form", block_id: "pi-api-key",
      fields: [
        ...(cloudflare ? [{ type: "text_input" as const, action_id: "accountId", label: "Cloudflare account ID" }] : []),
        ...(selected.id === "cloudflare-ai-gateway" ? [{ type: "text_input" as const, action_id: "gatewayId", label: "Gateway ID" }] : []),
        { type: "secret_input", action_id: "secret", label: selected.keyLabel || "Provider API key", has_value: false },
      ],
      submit: {
        label: store ? "Share API key with editors" : "Save personal API key",
        action_id: prefix + "key." + version + "." + encodeURIComponent(JSON.stringify([actor, providerId])).replaceAll(".", "%2E"),
      },
    });
    return [...blocks, button("Back to providers", prefix + "list")];
  }
  if (!store) {
    for (const provider of providers) {
      if (!provider.account) continue;
      // Pi has two very similar ChatGPT labels. Keep the upstream name visible.
      const label = provider.id === "openai-codex" ? provider.account + " · Codex device" : provider.account;
      blocks.push(button(label, "pi_start_" + provider.id, version));
    }
  }
  if (keys.length) blocks.push({
    type: "form", block_id: "pi-api-provider",
    fields: [
      { type: "select", action_id: "providerId", label: store ? "Store API provider" : "Personal API provider",
        initial_value: "choose",
        options: [{ label: "Select a provider", value: "choose" }, ...keys.map(p => ({ label: p.name, value: p.id }))] },
    ],
    submit: { label: "Continue with API key", action_id: prefix + "provider." + version },
  });
  return [...blocks, switchScope];
}

type ProviderEvent = { type: "block_action"; action_id: string; value?: unknown } |
  { type: "form_submit"; action_id: string; values: Record<string, unknown> };

export async function providerAction(
  ctx: PluginContext, connection: PiDurableConnection, actor: string, event: ProviderEvent, isAdmin: boolean,
): Promise<{ view: ProviderView; selection?: Selection | null; model?: string }> {
  const store = event.action_id.startsWith("pi_store_");
  const scope = store ? "store" : "personal";
  const action = store ? "pi_" + event.action_id.slice("pi_store_".length) : event.action_id;
  const page = event.type === "block_action" && /^pi_page_([0-9]+)$/.exec(action);
  if (store && action !== "pi_list" && !page && !action.startsWith("pi_model.")) {
    const manage = action === "pi_logout" || action === "pi_cancel" || action.startsWith("pi_provider.") || action.startsWith("pi_key.");
    if (!isAdmin || !manage) throw new Error("Invalid store action");
  }
  const form = event.type === "form_submit";
  const version = form ? action.slice(action.indexOf(".") + 1) : event.value;
  const [binding, revision, target] = typeof version === "string" ? version.split(".", 3) : [];
  if (action !== "pi_list" && (!revision || binding !== connection.workerBinding)) throw new Error("Changed");
  let body: Record<string, unknown>;
  let invalidStoreKey = false;
  const copilot = !form && action === "pi_start_github-copilot";
  const chooseKey = form && action.startsWith("pi_provider.");
  const meta = !form && action === "pi_start_meta";
  const answer = form && action.startsWith("pi_answer.") && target;
  const invalidCode = answer && (typeof event.values.code !== "string" ||
    !event.values.code.trim() || event.values.code.length > 8192);
  if (copilot || meta || chooseKey || page || invalidCode) {
    body = { action: "list" };
  } else if (!form && action === "pi_allow_meta") {
    body = { action: "start", providerId: "meta", revision, allowApiAccess: true };
  } else if (answer) {
    body = { action: "answer", revision, promptId: target, code: event.values.code };
  } else if (!form && action === "pi_allow_copilot") {
    body = { action: "start", providerId: "github-copilot", revision, allowModelChanges: true };
  } else if (!form && action.startsWith("pi_start_")) {
    body = { action: "start", providerId: action.slice("pi_start_".length), revision };
  } else if (form && action.startsWith("pi_key.") && typeof event.values.secret === "string") {
    if (!target) throw new Error("Select a provider");
    const [owner, providerId] = JSON.parse(decodeURIComponent(target));
    if (owner !== actor || !event.values.secret.trim() || typeof providerId !== "string") throw new Error("Select a provider");
    const { accountId, gatewayId } = event.values;
    invalidStoreKey = store && !isStoreKey(providerId, event.values.secret);
    body = invalidStoreKey ? { action: "list", providerId }
      : { action: "start", providerId, secret: event.values.secret, revision, accountId, gatewayId };
  } else if (!form && (action === "pi_logout" || action === "pi_cancel")) {
    body = { action: action.slice(3), revision };
  } else if ((!form && action === "pi_list") || (form && action.startsWith("pi_model."))) {
    body = { action: "list" };
  } else throw new Error("Invalid action");
  const view = await callPi(ctx, connection, actor, body, scope, isAdmin) as ProviderView;
  if ((store && view.active && view.active.authType !== "api_key") || !Array.isArray(view.providers) || !view.revision) throw new Error("Incomplete response");
  if (invalidCode) {
    if (view.revision !== revision || view.pending?.promptId !== target) throw new Error("Expired prompt");
    view.invalidCode = true;
  }
  if (page) {
    const index = Number(page[1]);
    if (!view.active || view.revision !== revision || index * PAGE_SIZE >= view.active.models.length) throw new Error("Catalog changed");
    view.modelPage = index;
  }
  if (invalidStoreKey) view.invalidField = "storeKey";
  if (chooseKey || view.invalidField) {
    const providerId = chooseKey ? event.values.providerId : body.providerId;
    if (view.active || view.pending || view.revision !== revision || typeof providerId !== "string" ||
        !view.providers.some(p => p.id === providerId && p.key)) throw new Error("Select a provider");
    view.keyForm = { actor, providerId };
  }
  if ((copilot || meta) && !view.active && !view.pending && view.revision === revision &&
      view.providers.some(p => p.id === (meta ? "meta" : "github-copilot") && p.account)) {
    if (meta) view.confirmMeta = true;
    else view.confirmCopilot = true;
  }
  if (action === "pi_logout" && view.active) throw new Error("Sign-out not confirmed");
  if (connection.provider?.scope === scope && (action === "pi_logout" || (action === "pi_list" && connection.provider.id !== view.active?.id))) {
    return { view, selection: null };
  }
  if (form && action.startsWith("pi_model.")) {
    const { active } = view;
    const value = event.values.model;
    if (!active || revision !== view.revision || typeof value !== "string" || !active.models.includes(value)) {
      throw new Error("Change model again");
    }
    const { id, providerId, label, authType } = active;
    return { view, selection: { id, providerId, label, authType, scope }, model: providerId + "/" + value };
  }
  // Auto-select a default model on personal connections when none is set yet
  // (or when the saved model belongs to a disconnected provider), so the first
  // prompt works immediately. Store-funded billing still requires explicit opt-in.
  const needsDefault =
    !store &&
    view.active &&
    !view.active.catalogFailed &&
    view.active.models.length > 0 &&
    (!connection.provider ||
      (connection.provider.scope === "personal" &&
        (connection.provider.id !== view.active.id ||
          !connection.model.startsWith(view.active.providerId + "/"))));
  if (
    needsDefault &&
    view.active &&
    (action === "pi_list" ||
      action.startsWith("pi_answer.") ||
      action.startsWith("pi_key.") ||
      action.startsWith("pi_start_") ||
      action === "pi_allow_meta" ||
      action === "pi_allow_copilot")
  ) {
    const { id, providerId, label, authType, models } = view.active;
    return { view, selection: { id, providerId, label, authType, scope }, model: providerId + "/" + models[0] };
  }
  return { view };
}
