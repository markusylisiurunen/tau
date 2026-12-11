import type { Api, Model } from "@earendil-works/pi-ai";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";

// Use Astra 6.2's specs for launch until Pi publishes Astra 6.3's catalog entry.
export const supplementalModels: Model<Api>[] = (["openai", "openai-codex"] as const).map(
  (provider) => ({
    ...getBuiltinModel(provider, "gpt-6.2-astra"),
    id: "gpt-6.3-astra",
    name: "GPT-6.3 Astra",
  }),
);
