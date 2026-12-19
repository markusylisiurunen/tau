import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { collectSpeechToTextContext } from "../dist/core/utils/speech_to_text_context.js";

function userMessage(id, text) {
  return {
    id,
    message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
  };
}

function assistantMessage(id, text, content = [{ type: "text", text }]) {
  return {
    id,
    message: { ...fauxAssistantMessage(text), content },
  };
}

describe("speech-to-text context", () => {
  it("collects user messages and assistant final responses from the last two turns", () => {
    const context = collectSpeechToTextContext({
      windows: [
        {
          entries: [
            userMessage("user-1", "first user"),
            assistantMessage("assistant-1", "first assistant"),
            userMessage("user-2", "second user"),
            assistantMessage("assistant-tool", "checking", [
              { type: "text", text: "checking" },
              { type: "toolCall", id: "tool-1", name: "bash", arguments: {} },
            ]),
            assistantMessage("assistant-2", "second assistant"),
          ],
        },
        {
          entries: [
            userMessage("user-3", "<system>hidden</system>\nthird user"),
            {
              id: "aborted",
              message: { ...fauxAssistantMessage("partial"), stopReason: "aborted" },
            },
            assistantMessage("assistant-3", "third assistant"),
          ],
        },
      ],
      draft: {
        id: "draft",
        message: { role: "assistant", content: [{ type: "text", text: "draft" }], timestamp: 1 },
        completedBlocks: {},
        modelContextKey: "context",
      },
    });

    expect(context.messages).toEqual([
      { role: "user", text: "second user" },
      { role: "assistant", text: "second assistant" },
      { role: "user", text: "third user" },
      { role: "assistant", text: "third assistant" },
    ]);
  });

  it("middle-truncates each context message to 4096 tokens", () => {
    const longText = `${"a".repeat(13_000)} middle ${"z".repeat(13_000)}`;

    const context = collectSpeechToTextContext({
      windows: [
        { entries: [userMessage("user-1", longText), assistantMessage("assistant-1", longText)] },
      ],
    });

    expect(context.messages).toHaveLength(2);
    for (const message of context.messages) {
      expect(message.text).toContain("a".repeat(100));
      expect(message.text).toContain("tokens truncated");
      expect(message.text).toContain("z".repeat(100));
      expect(message.text).not.toContain(" middle ");
    }
  });
});
