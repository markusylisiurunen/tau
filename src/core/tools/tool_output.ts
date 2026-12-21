import { Type } from "typebox";
import { z } from "zod";
import { tokensToBytes } from "../utils/token.js";
import type { TruncationResult } from "../utils/truncate.js";

export const MAX_WAIT_IDS = 16;
export const outputSizes = ["standard", "extended"] as const;
export type OutputSize = (typeof outputSizes)[number];
export const outputSizeSchema = z.enum(outputSizes).optional();
const limits = { standard: 8_192, extended: 32_768 };

export function outputTokens(size: OutputSize = "standard"): number {
  return limits[size];
}

function describeLimit(size: OutputSize): string {
  const tokens = limits[size];
  return `${tokensToBytes(tokens).toLocaleString("en-US")} ASCII characters (about ${tokens.toLocaleString("en-US")} tokens)`;
}

export const outputSizeDescription = [
  `How much text to return: "standard" (default) allows up to ${describeLimit("standard")}, and "extended" up to ${describeLimit("extended")}.`,
  'Use "standard" when unsure. Choose "extended" only when you reasonably expect more text than "standard" allows and need it inline.',
  "Longer results show both ends. Once execution finishes, built-in Bash and code tools try to save the retained text to a file. If given a log path, read the omitted text there instead of rerunning.",
].join(" ");

export function outputSizeParameter(scope: string) {
  return Type.Optional(
    Type.String({ enum: [...outputSizes], description: `${scope} ${outputSizeDescription}` }),
  );
}

export function toolInfo(note: string): string {
  return `<tool-info>${note.replaceAll("</tool-info>", "<\\/tool-info>")}</tool-info>`;
}

export function describeLog(path: string, text: string, projection: TruncationResult): string {
  const lines = projection.totalLines - (text.endsWith("\n") ? 1 : 0);
  let characters = 0;
  for (const _ of text) characters++;
  const count = (n: number, unit: string) =>
    `${n.toLocaleString("en-US")} ${unit}${n === 1 ? "" : "s"}`;
  return `${path} (${count(lines, "line")}, ${count(characters, "character")}, ${count(projection.totalBytes, "byte")})`;
}

export function executionInfo(args: {
  exitCode: number | null;
  durationMs: number;
  terminationNotice?: string;
  projection: TruncationResult;
  captureTruncated: boolean;
  log?: string;
  hasImages?: boolean;
}): string {
  const notes = [
    args.terminationNotice ??
      (args.exitCode === null
        ? `Ended without an exit code after ${args.durationMs} ms.`
        : `Exited with code ${args.exitCode} after ${args.durationMs} ms.`),
  ];
  if (!args.projection.totalBytes && !args.hasImages) notes.push("No output.");
  if (args.projection.truncated) notes.push("Output truncated.");
  if (args.captureTruncated) notes.push("Earlier output was discarded.");
  if (args.log)
    notes.push(`${args.captureTruncated ? "Retained tail" : "Full text"} saved to ${args.log}.`);
  else if (args.projection.truncated) notes.push("Omitted text unavailable.");
  return toolInfo(notes.join(" "));
}
