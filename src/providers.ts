import type { Block } from "@emdash-cms/blocks/server";
import type { PluginContext } from "emdash/plugin";
import type { ProviderView } from "../worker/src/provider.js";
import type { PiDurableConnection } from "./admin.js";

export type Selection = Omit<NonNullable<ProviderView["active"]>, "models">;

export async function callPi(
  ctx: PluginContext, connection: PiDurableConnection, actor: string, body: Record<string, unknown>,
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
    body: JSON.stringify({ ...body, binding, actor }),
  });
  if (!response.ok) throw new Error("Worker unavailable");
  const result = await response.json() as Record<string, unknown>;
  if (result?.ok !== true || result.binding !== binding) throw new Error("Worker changed");
  return result;
}

const hint = (text: string): Block => ({ type: "context", text });
const button = (label: string, action_id: string, value?: string): Block => ({
  type: "actions", elements: [{ type: "button", label, action_id, value }],
});

export function providerBlocks(connection: PiDurableConnection, view?: ProviderView): Block[] {
  if (!connection.workerBinding || connection.workerToken === "default") {
    return [hint("Reconnect your Worker with a matching PI_WORKER_TOKEN to enable Pi sign-in.")];
  }
  if (!view) return [
    hint("Open the list from your Pi Worker to connect an account, finish a sign-in or change models."),
    button(connection.provider ? "Manage provider" : "Connect a provider", "pi_list"),
  ];
  const { providers, active, pending, revision } = view;
  const version = connection.workerBinding + "." + revision;
  const refresh = button("Check sign-in", "pi_list");
  if (pending) {
    if (pending.busy) return [hint("Another administrator is signing in."), refresh];
    const redirect = pending.url && new URL(pending.url);
    const step: Block = redirect && redirect.protocol === "https:" && pending.code ? {
      type: "empty", size: "sm", title: "Approve with your provider",
      description: "Use this code on the provider’s page. Return here and check sign-in after approving.",
      command_line: pending.code,
      actions: [{ type: "link", label: "Open sign-in page", target: { kind: "external", url: redirect.href } }],
    } : hint("Waiting for Pi to start sign-in.");
    return [step, refresh, button("Cancel sign-in", "pi_cancel", version)];
  }
  if (view.confirmCopilot) return [
    { type: "header", text: "GitHub Copilot" },
    hint("Pi may enable additional models on your GitHub Copilot account when you approve the device code. This can change account settings before you choose a model for the store. Signing out here does not undo those changes."),
    button("Allow model changes and sign in", "pi_allow_copilot", version),
    button("Back to providers", "pi_list"),
  ];
  const blocks: Block[] = [];
  if (view.failed === "meta_setup") blocks.push({
    type: "empty", size: "sm", title: "Finish Meta Model API setup",
    description: "Open Meta’s developer site with the same account, complete the requested account setup, then sign in with Meta again here.",
    actions: [{ type: "link", label: "Open Meta developer site", target: { kind: "external", url: "https://dev.meta.ai/" } }],
  });
  else if (view.failed) blocks.push(hint("Pi could not finish sign-in. Start again to request a new code."));
  if (active) {
    blocks.push({ type: "header", text: active.label });
    if (active.models.length) {
      const current = connection.provider?.id === active.id ? connection.model.slice(active.providerId.length + 1) : "";
      blocks.push({
        type: "form", block_id: "pi-model",
        fields: [{
          type: "select", action_id: "model", label: "Choose a model for this store",
          initial_value: active.models.includes(current) ? current : "choose",
          options: [{ label: "Select a model", value: "choose" }, ...active.models.map(value => ({ label: value, value }))],
        }],
        submit: { label: "Use this model", action_id: "pi_model." + version },
      });
    } else blocks.push(hint("Pi has no available chat models for this provider."));
    blocks.push(hint("Sign out before connecting another account. This removes the Worker’s saved login for this store."),
      button("Sign out of Pi", "pi_logout", version));
    return blocks;
  }
  blocks.push({ type: "header", text: "Connect a provider" },
    hint("This store’s editors can send prompts through the selected account. Your provider’s usage limits and pricing apply."));
  for (const provider of providers) {
    if (provider.subscription) blocks.push(button(provider.subscription, "pi_start_" + provider.id, version));
  }
  const keys = providers.filter(p => p.key);
  if (keys.some(p => p.id === "anthropic" && !p.subscription)) {
    blocks.push(hint("For Claude, select Anthropic below. API usage is billed separately from Claude Pro or Max."));
  }
  if (keys.length) blocks.push({
    type: "form", block_id: "pi-api-key",
    fields: [
      { type: "select", action_id: "providerId", label: "Or use an API key",
        initial_value: "choose",
        options: [{ label: "Select a provider", value: "choose" }, ...keys.map(p => ({ label: p.name, value: p.id }))] },
      { type: "secret_input", action_id: "secret", label: "Provider API key", has_value: false },
    ],
    submit: { label: "Save API key with Pi", action_id: "pi_key." + version },
  });
  return blocks;
}

type ProviderEvent = { type: "block_action"; action_id: string; value?: unknown } |
  { type: "form_submit"; action_id: string; values: Record<string, unknown> };

export async function providerAction(
  ctx: PluginContext, connection: PiDurableConnection, actor: string, event: ProviderEvent,
): Promise<{ view: ProviderView; selection?: Selection | null; model?: string }> {
  const action = event.action_id;
  const form = event.type === "form_submit";
  const version = form ? action.slice(action.indexOf(".") + 1) : event.value;
  const [binding, revision] = typeof version === "string" ? version.split(".") : [];
  if (action !== "pi_list" && (!revision || binding !== connection.workerBinding)) throw new Error("Changed");
  let body: Record<string, unknown>;
  const copilot = !form && action === "pi_start_github-copilot";
  if (copilot) {
    body = { action: "list" };
  } else if (!form && action === "pi_allow_copilot") {
    body = { action: "start", providerId: "github-copilot", revision, allowModelChanges: true };
  } else if (!form && action.startsWith("pi_start_")) {
    body = { action: "start", providerId: action.slice("pi_start_".length), revision };
  } else if (form && action.startsWith("pi_key.") && typeof event.values.secret === "string") {
    if (!event.values.secret.trim() || typeof event.values.providerId !== "string" ||
        event.values.providerId === "choose") throw new Error("Select a provider");
    body = { action: "start", providerId: event.values.providerId, secret: event.values.secret, revision };
  } else if (!form && (action === "pi_logout" || action === "pi_cancel")) {
    body = { action: action.slice(3), revision };
  } else if ((!form && action === "pi_list") || (form && action.startsWith("pi_model."))) {
    body = { action: "list" };
  } else throw new Error("Invalid action");
  const view = await callPi(ctx, connection, actor, body) as ProviderView;
  if (!Array.isArray(view.providers) || !view.revision) throw new Error("Incomplete response");
  if (copilot && !view.active && !view.pending && view.revision === revision &&
      view.providers.some(p => p.id === "github-copilot" && p.subscription)) view.confirmCopilot = true;
  if (action === "pi_logout" && view.active) throw new Error("Sign-out not confirmed");
  if (action === "pi_logout" || (action === "pi_list" && connection.provider && connection.provider.id !== view.active?.id)) {
    return { view, selection: null };
  }
  if (form && action.startsWith("pi_model.")) {
    const { active } = view;
    const value = event.values.model;
    if (!active || revision !== view.revision || typeof value !== "string" || !active.models.includes(value)) {
      throw new Error("Change model again");
    }
    const { id, providerId, label, authType } = active;
    return { view, selection: { id, providerId, label, authType }, model: providerId + "/" + value };
  }
  return { view };
}
