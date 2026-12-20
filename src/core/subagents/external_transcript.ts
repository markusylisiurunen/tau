import {
  answerTranscriptRequest,
  type TranscriptBlock,
  type TranscriptEntry,
  type TranscriptRequest,
} from "../session/transcript_query.js";
import { AgentRequestError } from "./errors.js";
import type { ExternalBaseEvent } from "./external_subagent_protocol.js";

// Leave room for the rest of the runner's 8 MiB event.
const CONTENT_LIMIT = 6 * 1024 * 1024;
export const EXTERNAL_CONTENT_TOO_LARGE = "Content exceeds the 6 MiB retention limit.";

export function fitsExternalContent(value: unknown): boolean {
  return Buffer.byteLength(JSON.stringify(value)) <= CONTENT_LIMIT;
}

export function boundedHistoryText(text: string): string {
  return fitsExternalContent(text) ? text : `[${EXTERNAL_CONTENT_TOO_LARGE}]`;
}

export function boundedHistoryValue<T>(value: T): T | { unavailable: string } {
  return fitsExternalContent(value) ? value : { unavailable: EXTERNAL_CONTENT_TOO_LARGE };
}

export function boundedExternalContent(blocks: TranscriptBlock[]): TranscriptBlock[] {
  return fitsExternalContent(blocks)
    ? blocks
    : [{ type: "unavailable", reason: EXTERNAL_CONTENT_TOO_LARGE }];
}

type TranscriptEvent = Extract<ExternalBaseEvent, { type: "transcriptAnswer" | "transcriptError" }>;

/** Only the requested page, entry, or content crosses the runner boundary. */
export function externalTranscriptAnswer(
  entries: readonly TranscriptEntry[],
  request: TranscriptRequest,
): TranscriptEvent {
  try {
    // External runtimes expose a conversation without native window boundaries.
    const answer = answerTranscriptRequest(
      entries.map((entry, i) => ({ ...entry, epoch: 1, index: i + 1, total: entries.length })),
      request,
    );
    if (answer === undefined) return { type: "transcriptAnswer" };
    if (
      !fitsExternalContent(
        typeof answer === "object" && "content" in answer ? answer.content : answer,
      )
    )
      throw new AgentRequestError("unavailable", EXTERNAL_CONTENT_TOO_LARGE);
    return { type: "transcriptAnswer", answer };
  } catch (error) {
    if (!(error instanceof AgentRequestError)) throw error;
    return { type: "transcriptError", code: error.code, message: error.message.slice(0, 8192) };
  }
}
