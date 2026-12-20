import { describe, expect, it } from "vitest";
import { parseModelId } from "../dist/core/models/model_id.js";

describe("parseModelId", () => {
  it("preserves slashes and colons in the model id", () => {
    expect(parseModelId("openrouter/anthropic/claude-opus-5:beta")).toEqual({
      provider: "openrouter",
      modelId: "anthropic/claude-opus-5:beta",
    });
  });
});
