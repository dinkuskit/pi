// Public, non-credential subset sent from Pi to an EmDash administrator.
export type ProviderView = {
  ok: true;
  binding: string;
  revision: string;
  providers: { id: string; name: string; subscription?: string; key: boolean }[];
  active?: {
    id: string;
    providerId: string;
    label: string;
    authType: "oauth" | "api_key";
    models: string[];
  };
  pending?: { busy: boolean; url?: string; code?: string };
  failed?: "meta_setup" | "sign_in";
  confirmCopilot?: boolean;
};
