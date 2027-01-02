import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { z } from "zod";
import { codeModeError } from "../../code_mode/errors.js";
import {
  isToolExecutionBackendError,
  type ToolExecutionBackend,
} from "../tools/execution_backend.js";
import { replaceExactText } from "../tools/file_edits.js";
import { type CodeModePackage, definePackage, method } from "./package.js";

const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_EDITS = 128;
const pathValue = z
  .string()
  .trim()
  .min(1)
  .regex(/^[^\r\n\0]+$/);
const replacement = z.strictObject({ oldText: z.string().min(1), newText: z.string() });

const cursor = z.strictObject({ offset: z.int().nonnegative(), fileId: z.string() });
const writeOperation = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("open"), path: pathValue }),
  z.strictObject({ type: z.literal("append"), token: z.string(), text: z.string() }),
  z.strictObject({ type: z.literal("commit"), token: z.string() }),
  z.strictObject({ type: z.literal("discard"), token: z.string() }),
]);

type StagedWrite = {
  path: string;
  requestedPath: string;
  version: string | null;
  bytes: number;
  publishing: boolean;
};

function describeWrite(token: string, write: StagedWrite) {
  const temp = join(dirname(write.path), `.tau-${token}.tmp`);
  return `${write.path} (temporary file: ${temp})${write.publishing ? ": write may still complete" : ""}`;
}

export function createFilesPackage(backend: ToolExecutionBackend): CodeModePackage {
  const writes = new Map<string, StagedWrite>();
  const pending = new Set<Promise<unknown>>();
  const discard = async (token: string, write: StagedWrite) => {
    await backend.stageFile(write.path, { type: "discard", token });
    writes.delete(token);
  };
  const writeChunk = async (operation: z.output<typeof writeOperation>, signal: AbortSignal) => {
    if (operation.type === "open") {
      const target = await backend.stageFile(operation.path, { type: "prepare" });
      if (!target) throw new Error("Missing staging destination");
      signal.throwIfAborted();
      const token = randomUUID();
      const write = { ...target, bytes: 0, publishing: false };
      writes.set(token, write);
      try {
        await backend.stageFile(write.path, { type: "create", token });
        signal.throwIfAborted();
        return token;
      } catch (error) {
        // Creation may have succeeded even if its response was lost. Retry cleanup on exit.
        await discard(token, write).catch(() => {});
        throw error;
      }
    }
    const { token, type } = operation;
    const write = writes.get(token);
    if (type === "discard") {
      if (write) await discard(token, write);
      return null;
    }
    if (!write) throw new Error("Unknown staged write");
    if (type === "append") {
      if (!operation.text.isWellFormed())
        throw codeModeError("invalid_arguments", "Expected well-formed Unicode text");
      const bytes = Buffer.from(operation.text);
      await backend.stageFile(write.path, { type, token, data: bytes.toString("base64") });
      write.bytes += bytes.length;
      return null;
    }
    // Once dispatched, publication can no longer be cancelled, even if the response is lost.
    signal.throwIfAborted();
    write.publishing = true;
    try {
      await backend.stageFile(write.path, {
        type,
        token,
        requestedPath: write.requestedPath,
        version: write.version,
        bytes: write.bytes,
      });
    } catch (error) {
      if (isToolExecutionBackendError(error, "no-response"))
        throw new Error(`${error.message}. ${describeWrite(token, write)}`, { cause: error });
      write.publishing = false;
      throw error;
    }
    writes.delete(token);
    return { path: write.path, bytes: write.bytes };
  };
  const readBytes = async (path: string) => {
    try {
      return (await backend.readFileBinary(path, { maxBytes: MAX_FILE_BYTES })).content;
    } catch (error) {
      if (!isToolExecutionBackendError(error, "too-large")) throw error;
      throw codeModeError("file_too_large", `File exceeds 16 MiB: ${path}`);
    }
  };
  const readText = async (path: string) => {
    const content = await readBytes(path);
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
    } catch {
      throw codeModeError("invalid_utf8", `File is not valid UTF-8: ${path}`);
    }
  };
  const checkSize = (size: number) => {
    if (size > MAX_FILE_BYTES) throw codeModeError("file_too_large", "File exceeds 16 MiB");
  };
  const files = definePackage("files", "Read, write, and edit files as text or bytes.", {
    readTextChunks: method(z.tuple([pathValue, cursor.nullable()]), async ([path, current]) => {
      const offset = current?.offset ?? 0;
      const { data, fileId, done } = await backend.readFileChunk(path, {
        offset,
        size: 1024 * 1024,
        fileId: current?.fileId,
      });
      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      try {
        // Reread any incomplete trailing character at the start of the next chunk.
        const text = decoder.decode(Buffer.from(data, "base64"), { stream: !done });
        return { text, next: done ? null : { offset: offset + Buffer.byteLength(text), fileId } };
      } catch {
        throw codeModeError("invalid_utf8", `File is not valid UTF-8: ${path}`);
      }
    }),
    writeTextChunks: method(z.tuple([writeOperation]), async ([operation], { signal }) => {
      const request = writeChunk(operation, signal);
      pending.add(request);
      try {
        return await request;
      } finally {
        pending.delete(request);
      }
    }),
    readText: method(z.tuple([pathValue]), ([path]) => readText(path)),
    readBytes: method(z.tuple([pathValue]), ([path]) => readBytes(path)),
    writeText: method(z.tuple([pathValue, z.string()]), async ([path, text]) => {
      checkSize(Buffer.byteLength(text));
      const result = await backend.writeFile(path, text);
      return { path: result.path, bytes: result.bytes };
    }),
    writeBytes: method(z.tuple([pathValue, z.instanceof(Uint8Array)]), async ([path, content]) => {
      checkSize(content.byteLength);
      const result = await backend.writeFileBinary(path, Buffer.from(content));
      return { path: result.path, bytes: result.bytes };
    }),
    edit: method(
      // The cap bounds the synchronous search work one call does on the host.
      z.tuple([pathValue, z.array(replacement).min(1).max(MAX_EDITS)]),
      async ([path, edits], { signal }) => {
        let content = await readText(path);
        for (const { oldText, newText } of edits) {
          content = replaceExactText(content, oldText, newText);
          checkSize(Buffer.byteLength(content));
        }
        signal.throwIfAborted();
        const result = await backend.writeFile(path, content);
        return { path: result.path, edits: edits.length };
      },
    ),
  });
  const cleanupDetails = () =>
    [...writes].map(([token, write]) => describeWrite(token, write)).join("\n");
  return {
    ...files,
    cleanupDetails,
    async dispose() {
      await Promise.allSettled(pending);
      const results = await Promise.allSettled(
        [...writes].map(([token, write]) => discard(token, write)),
      );
      if (results.some((result) => result.status === "rejected")) {
        throw new Error(`Failed to discard staged files: ${cleanupDetails()}`);
      }
    },
  };
}
