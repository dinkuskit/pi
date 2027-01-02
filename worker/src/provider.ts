export type Scope = "personal" | "store";

// Non-credential subset sent from Pi to the signed-in editor.
export type ProviderView = {
  ok: true;
  binding: string;
  scope: Scope;
  revision: string;
  providers: Array<{
    id: string; name: string;
    account?: string; subscription?: boolean;
    key: boolean; keyLabel?: string; keyLimit?: string;
  }>;
  active?: {
    id: string;
    providerId: string;
    label: string;
    authType: "oauth" | "api_key";
    models: string[];
    catalogFailed?: boolean;
  };
  pending?: { busy: boolean; url?: string; code?: string; promptId?: string; providerId?: string };
  failed?: "sign_in" | "local_callback";
  invalidField?: "accountId" | "gatewayId" | "storeKey";
  modelPage?: number;
  confirmCopilot?: boolean;
  confirmMeta?: boolean;
  invalidCode?: boolean;
  keyForm?: { providerId: string; actor: string };
};

// Match the credential discriminator used by Pi 1.11's Anthropic client.
// Pi's API key login stores arbitrary text before the client inspects it.
export function isClaudeSubscription(value: unknown): boolean {
  return typeof value === "string" && value.includes("sk-ant-oat");
}

// A subscription and a console key can use the same inference client.
// Apply key format checks only to the shared billing option. The store
// administrator must still verify ownership and sharing rights.
export function isStoreKey(provider: string, value: unknown): boolean {
  if (typeof value !== "string" || isClaudeSubscription(value)) return false;
  if (provider === "openai") return /^sk-\S+$/u.test(value);
  if (provider === "xai") return /^xai-\S+$/u.test(value);
  return true;
}

/** Why the page's question was, or was not, answered with the site's read-only tools. */
export type LookupStatus = "used" | "not_connected" | "none_allowed" | "busy" | "unavailable";

/** A provider response the merchant can act on. Anything else stays unexplained. */
export function rejectionReason(status: number): string | undefined {
  return status === 401 ? "auth" : status === 402 ? "billing" :
    status === 403 ? "access" : status === 429 ? "limit" : undefined;
}
