import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import stripAnsi from "strip-ansi";
import { MAX_COMMAND_CAPTURE_BYTES } from "../core/tools/execution_backend.js";
import { TextTail } from "../core/utils/text_tail.js";
import { truncateForTokens } from "../core/utils/truncate.js";

type ImageSlot = { value?: ImageContent };

export class CodeModeOutput {
  private readonly parts: Array<TextTail | ImageSlot> = [];
  private textBytes = 0;
  truncated = false;

  constructor(private readonly maxCaptureBytes = MAX_COMMAND_CAPTURE_BYTES) {}

  get byteLength(): number {
    return this.textBytes;
  }

  appendText(text: string): void {
    if (!text) return;
    const last = this.parts.at(-1);
    const tail = last instanceof TextTail ? last : new TextTail();
    if (tail !== last) this.parts.push(tail);
    this.textBytes += tail.append(text);
    for (const part of this.parts) {
      if (this.textBytes <= this.maxCaptureBytes) break;
      if (!(part instanceof TextTail)) continue;
      this.truncated = true;
      this.textBytes -= part.discard(this.textBytes - this.maxCaptureBytes);
    }
  }

  private snapshot() {
    const blocks = this.parts.map((part) =>
      part instanceof TextTail ? stripAnsi(part.text) : part.value,
    );
    const text = blocks.filter((part) => typeof part === "string").join("");
    return { blocks, text };
  }

  get text(): string {
    return this.snapshot().text;
  }

  reserveImage(): ImageSlot {
    const slot: ImageSlot = {};
    this.parts.push(slot);
    return slot;
  }

  project(maxTokens: number) {
    const { blocks, text } = this.snapshot();
    const projection = truncateForTokens(text, { maxTokens });
    const { cut } = projection;
    const content: Array<TextContent | ImageContent> = [];
    if (!blocks.some((part) => typeof part === "object")) {
      if (projection.content) content.push({ type: "text", text: projection.content });
      return { text, projection, content };
    }
    let offset = 0;
    for (const block of blocks) {
      if (typeof block !== "string") {
        if (block) content.push(block);
        continue;
      }
      const end = offset + block.length;
      let retained = block;
      if (cut && offset < cut.end && end > cut.start) {
        retained = offset <= cut.start ? block.slice(0, cut.start - offset) + cut.marker : "";
        if (end > cut.end) retained += block.slice(cut.end - offset);
      }
      // A sliced string can otherwise keep the entire decoded block alive.
      if (retained && retained !== block) retained = Buffer.from(retained).toString();
      if (retained) content.push({ type: "text", text: retained });
      offset = end;
    }
    return { text, projection, content };
  }
}
