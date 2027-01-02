import { Buffer } from "node:buffer";
import { parentPort, workerData } from "node:worker_threads";
import { decodeBridgeValue, encodeBridgeValue } from "../../../code_mode/wire.js";
import { TextTail } from "../../utils/text_tail.js";
import { codeModeMath, createCodeModeDate } from "./capabilities.mjs";

if (!parentPort) {
  throw new Error("code-mode sandbox requires a parent port");
}
if (
  typeof workerData !== "object" ||
  workerData === null ||
  typeof workerData.program !== "string" ||
  (workerData.inputJson !== null && typeof workerData.inputJson !== "string") ||
  !Array.isArray(workerData.moduleMeta) ||
  !Array.isArray(workerData.apis) ||
  workerData.apis.some(
    (api) =>
      typeof api !== "object" ||
      api === null ||
      typeof api.name !== "string" ||
      !Array.isArray(api.methods),
  ) ||
  !Number.isSafeInteger(workerData.maxConcurrentBridgeRequests) ||
  workerData.maxConcurrentBridgeRequests <= 0 ||
  !Number.isSafeInteger(workerData.maxBridgePayloadBytes) ||
  workerData.maxBridgePayloadBytes <= 0 ||
  !Number.isSafeInteger(workerData.maxCaptureBytes) ||
  workerData.maxCaptureBytes <= 0
) {
  throw new Error("code-mode sandbox received invalid worker data");
}

// SES reports intrinsic cleanup on stderr, which Tau captures as program output.
lockdown({ reporting: "none" });

const codeModeDate = createCodeModeDate();
const pending = new Map();
let nextRequestId = 1;
let outputText = new TextTail();
let outputBytes = 0;
let nextOutputId = 1;
const pendingOutputs = new Set();

parentPort.on("message", (message) => {
  if (message?.type === "output.ack" && typeof message.id === "number") {
    pendingOutputs.delete(message.id);
    flushOutput();
    return;
  }
  if (message?.type !== "response" || typeof message.id !== "number") return;
  const request = pending.get(message.id);
  if (!request) return;
  pending.delete(message.id);
  if (message.ok) {
    try {
      if (
        typeof message.valueJson !== "string" ||
        Buffer.byteLength(message.valueJson, "utf8") > workerData.maxBridgePayloadBytes
      ) {
        throw new Error("invalid code-mode bridge response");
      }
      request.resolve(decodeBridgeValue(message.valueJson));
    } catch {
      request.reject(new Error("code-mode bridge returned invalid JSON"));
    }
    return;
  }

  const error = new Error(message.error?.message || "Code-mode API request failed");
  if (message.error?.name) error.name = message.error.name;
  if (typeof message.error?.code === "string") error.code = message.error.code;
  if (message.error?.exitCode === null || typeof message.error?.exitCode === "number") error.exitCode = message.error.exitCode;
  request.reject(error);
});

function requestApi(methodId, argsJson) {
  if (!Number.isSafeInteger(methodId) || methodId < 0 || typeof argsJson !== "string") {
    return Promise.reject(new Error("invalid code-mode bridge request"));
  }
  if (Buffer.byteLength(argsJson, "utf8") > workerData.maxBridgePayloadBytes) {
    return Promise.reject(
      new Error(
        `code-mode API arguments exceeded ${workerData.maxBridgePayloadBytes} bridge payload bytes; use file paths instead of inline media`,
      ),
    );
  }
  if (pending.size >= workerData.maxConcurrentBridgeRequests) {
    return Promise.reject(
      new Error(
        `code-mode sandbox exceeded ${workerData.maxConcurrentBridgeRequests} concurrent bridge requests`,
      ),
    );
  }
  flushOutput(true);
  const id = nextRequestId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    parentPort.postMessage({ type: "request", id, methodId, argsJson });
  });
}

function flushOutput(force = false) {
  if (
    !outputBytes ||
    (!force && pendingOutputs.size >= workerData.maxConcurrentBridgeRequests)
  ) return;
  const id = nextOutputId++;
  pendingOutputs.add(id);
  parentPort.postMessage({
    type: "output",
    id,
    text: outputText.text,
    bytes: outputBytes,
  });
  outputText = new TextTail();
  outputBytes = 0;
}

function writeOutput(text) {
  outputBytes += outputText.append(text + "\n");
  outputText.trim(workerData.maxCaptureBytes);
  flushOutput();
}

const compartment = new Compartment({
  globals: {
    Date: codeModeDate,
    Math: codeModeMath,
    _apis: harden(workerData.apis),
    _requestApi: harden(requestApi),
    _writeOutput: harden(writeOutput),
    _encodeValue: harden(encodeBridgeValue),
    _copyText: harden((text) => Buffer.from(text, "utf16le").toString("utf16le")),
    _inputJson: workerData.inputJson ?? "null",
  },
  __options__: true,
});

const packages = compartment.evaluate(String.raw`
(() => {
  const input = JSON.parse(_inputJson);
  const apis = _apis;
  const requestApi = _requestApi;
  const writeOutput = _writeOutput;
  const encodeValue = _encodeValue;
  const copyText = _copyText;
  for (const name of ["_inputJson", "_apis", "_requestApi", "_writeOutput", "_encodeValue", "_copyText", "console"]) {
    delete globalThis[name];
  }

  const printText = (text) => {
    if (typeof text !== "string") throw new TypeError("printText expects a string. Select relevant fields and format concise plain text to save tokens. Only use JSON.stringify on selected data when JSON structure is needed; do not dump whole responses.");
    writeOutput(text);
  };
  const truncate = (text, options) => {
    if (typeof text !== "string") throw new TypeError("truncate expects a string");
    const { maxChars, maxLines, keep = "both" } = options;
    if ((maxChars === undefined) === (maxLines === undefined)) {
      throw new TypeError("Specify exactly one of maxChars and maxLines");
    }
    const limit = maxChars ?? maxLines;
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new TypeError("limit must be a positive integer");
    if (!["head", "tail", "both"].includes(keep)) throw new TypeError("invalid keep option");
    const values = maxLines === undefined ? Array.from(text) : text.split(/\r\n|\n|\r/);
    if (values.length <= limit) return text;
    const head = keep === "head" ? limit : keep === "tail" ? 0 : Math.ceil(limit / 2);
    const tail = limit - head;
    return [...values.slice(0, head), "…", ...(tail > 0 ? values.slice(-tail) : [])]
      .join(maxLines === undefined ? "" : "\n");
  };

  const freeze = (value) => {
    for (const child of Object.values(value)) {
      if (typeof child === "object" && child !== null) freeze(child);
    }
    return Object.freeze(value);
  };
  const packages = Object.create(null);
  for (const definition of apis) {
    const api = Object.create(null);
    for (const method of definition.methods) {
      let target = api;
      for (const segment of method.path.slice(0, -1)) {
        target[segment] ??= Object.create(null);
        target = target[segment];
      }
      target[method.path.at(-1)] = (...args) => requestApi(method.id, encodeValue(args, true));
    }
    packages[definition.name] = api;
  }
  const files = packages["@tau/files"];
  if (files) {
    function invalid(message) {
      throw Object.assign(new TypeError(message), { code: "invalid_arguments" });
    }
    const read = files.readTextChunks;
    const write = files.writeTextChunks;
    if (read) files.readTextChunks = async function* (path) {
      if (arguments.length !== 1) invalid("Expected one argument for readTextChunks");
      if (typeof path !== "string") invalid("Expected a file path");
      let cursor = null;
      do {
        const { text, next } = await read(path, cursor);
        if (text) yield text;
        cursor = next;
      } while (cursor);
    };
    if (write) files.writeTextChunks = async function (path, chunks) {
      if (arguments.length !== 2) invalid("Expected two arguments for writeTextChunks");
      if (typeof path !== "string") invalid("Expected a file path");
      if (typeof (chunks?.[Symbol.asyncIterator] ?? chunks?.[Symbol.iterator]) !== "function") {
        invalid("Expected an iterable of text chunks");
      }
      const token = await write({ type: "open", path });
      try {
        const size = 1024 * 1024;
        let pending = "";
        for await (const text of chunks) {
          if (typeof text !== "string") invalid("Expected a text chunk");
          for (let start = 0; start < text.length;) {
            const end = Math.min(start + size - pending.length, text.length);
            const piece = text.slice(start, end);
            start = end;
            if (pending.length + piece.length < size) {
              // Sparse matches can otherwise retain entire input chunks until the next flush.
              pending += copyText(piece);
              break;
            }
            const full = pending + piece;
            // A producer can split a surrogate pair across two yields.
            const last = full.charCodeAt(size - 1);
            const cut = last >= 0xd800 && last <= 0xdbff ? size - 1 : size;
            await write({ type: "append", token, text: full.slice(0, cut) });
            pending = full.slice(cut);
          }
        }
        if (pending) await write({ type: "append", token, text: pending });
        return await write({ type: "commit", token });
      } catch (error) {
        try { await write({ type: "discard", token }); } catch {}
        throw error;
      }
    };
  }
  const core = packages["@tau/core"];
  const printImage = core.printImage;
  core.printImage = async (image) => { await printImage(image); };
  Object.assign(core, { input, printText, truncate });
  for (const api of Object.values(packages)) {
    for (const value of Object.values(api)) {
      if (value !== input && typeof value === "object" && value !== null) freeze(value);
    }
    Object.freeze(api);
  }
  return Object.freeze(packages);
})();
`);

let phase = "evaluate";
try {
  const execute = compartment.evaluate("(async (__tauPackages, __tauModuleMeta) => {\n\"use strict\";\n" + workerData.program + "\n})");
  phase = "run";
  await execute(packages, harden(workerData.moduleMeta));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  if (phase === "run") {
    writeOutput(error instanceof Error ? error.stack || message : message);
  } else if (error instanceof SyntaxError && message.endsWith("(SES_IMPORT_REJECTED)")) {
    const dataHint = workerData.inputJson === null
      ? "For data such as paths, read the value through an available package instead of writing it in the source."
      : 'For data such as paths, pass the value in the tool call\'s `input` field and read it with `import { input } from "@tau/core"`.';
    writeOutput(
      "The program did not start. The sandbox rejected text that looks like an import, even if it is in a string or comment. " +
      "Use supported static imports to load modules, and remove or reword matching comments. " +
      dataHint + "\n\n" + message,
    );
  } else {
    writeOutput(`The program did not start. Failed while checking the compiled program:\n${message}`);
  }
  process.exitCode = 1;
} finally {
  flushOutput(true);
  parentPort.close();
}
