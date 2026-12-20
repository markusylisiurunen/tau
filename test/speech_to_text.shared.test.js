import { describe, expect, it, vi } from "vitest";
import { createSpeechToTextTranscription } from "../dist/core/utils/speech_to_text.js";
import { composeSpeechVocabulary } from "../dist/core/utils/speech_to_text_keywords.js";

describe("composeSpeechVocabulary", () => {
  it("gives session terms priority under the term limit", () => {
    const sessionTerms = Array.from({ length: 1000 }, (_, index) => `session-${index}`);
    expect(composeSpeechVocabulary(sessionTerms, ["Personal"])).toEqual(sessionTerms);
  });
});

describe("speech-to-text transcription", () => {
  it("aborts an active Scribe file request", async () => {
    let requestSignal;
    const fetchMock = vi.fn(
      async (_url, options) =>
        await new Promise((_resolve, reject) => {
          requestSignal = options.signal;
          options.signal.addEventListener("abort", () => reject(options.signal.reason), {
            once: true,
          });
        }),
    );
    const transcription = createSpeechToTextTranscription({
      mode: "file",
      apiKey: "provider-key",
      deps: { fetchImpl: fetchMock },
    });

    const result = transcription.finish({ audio: Buffer.from("audio") });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    transcription.abort();

    expect(requestSignal.aborted).toBe(true);
    await expect(result).rejects.toThrow("speech transcription was aborted");
  });
});
