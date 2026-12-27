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

// Pi's OpenAI Responses client treats non-API keys as personal ChatGPT
// sign-ins. Enforce its distinction anywhere a shared key could be used.
export function isStoreKey(provider: string, value: unknown): boolean {
  return !isClaudeSubscription(value) &&
    (provider !== "openai" || (typeof value === "string" && /^sk-\S+$/u.test(value)));
}
