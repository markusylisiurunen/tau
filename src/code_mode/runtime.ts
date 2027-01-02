import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
  CODE_MODE_MAX_BRIDGE_PAYLOAD_BYTES,
  executeCodeModeWorker,
} from "../core/tools/code_mode_worker.js";
import {
  describeLog,
  executionInfo,
  type OutputSize,
  outputSizeSchema,
  outputTokens,
} from "../core/tools/tool_output.js";
import { formatBytes, type TruncationResult } from "../core/utils/truncate.js";
import { SESSION_PROTOCOL_MAX_CLIENT_TOOL_IMAGES } from "../protocol/session_protocol.js";
import type { TauSdkClientToolExecutionEnvironment } from "../sdk/types.js";
import { compileProgram } from "./compiler.js";
import { codeModeError } from "./errors.js";
import { prepareCodeModeImage } from "./images.js";
import { CodeModeOutput } from "./output.js";
import { decodeBridgeValue, encodeBridgeValue } from "./wire.js";

export const TAU_CODE_MODE_DEFAULT_TIMEOUT_MS = 60_000;
const CORE_PACKAGE = "@tau/core";
const sandboxRunnerUrl = new URL("../core/static/code_mode/sandbox_runner.mjs", import.meta.url);
const coreDocumentationUrl = new URL("../core/static/code_mode/docs/core.md", import.meta.url);
const toolPackageNamePattern = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const exportNamePattern = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const unsafeApiKeys = new Set(["__proto__", "constructor", "prototype"]);
let coreDocumentation: string | undefined;

export type TauCodeModeJsonValue =
  | null
  | boolean
  | number
  | string
  | TauCodeModeJsonValue[]
  | { [key: string]: TauCodeModeJsonValue };

export type TauCodeModeInvocation = {
  sessionId: string;
  agentId: string;
  callId: string;
};

export type TauCodeModeHandlerContext = {
  signal: AbortSignal;
  invocation: TauCodeModeInvocation | null;
  executionEnvironment: TauSdkClientToolExecutionEnvironment | null;
};

export type TauCodeModeHandler = (
  args: unknown[],
  context: TauCodeModeHandlerContext,
) => unknown | Promise<unknown>;

export type TauCodeModeApi = {
  [key: string]: TauCodeModeApi | TauCodeModeHandler;
};

/** A module that programs import by name. Its documentation is what `docs(name)` returns. */
export type TauCodeModePackage = {
  name: string;
  documentation: string;
  api: TauCodeModeApi;
  dispose?(): Promise<void>;
  cleanupDetails?(): string;
};

export type TauCodeModeExecutionStatus = "succeeded" | "failed" | "timed-out" | "cancelled";

/** How the program ended. Its output arrives through `onOutput` while it runs. */
export type CodeModeWorkerResult = {
  exitCode: number | null; // null after a timeout or cancellation
  truncated: boolean; // output beyond the capture limit was dropped
  timedOut: boolean;
  aborted: boolean;
};

export type TauCodeModePersistOutput = (
  output: {
    content: string;
    captureTruncated: boolean;
    contextTruncated: boolean;
    status: TauCodeModeExecutionStatus;
  },
  context: TauCodeModeHandlerContext,
) => Promise<{ path: string } | undefined>;

/** A code-mode tool whose programs import `api` from the module `name`, next to `@tau/core`. */
export type TauCodeModeDefinition = {
  name: string;
  documentation: string;
  api: TauCodeModeApi;
  timeoutMs?: number;
  persistOutput?: TauCodeModePersistOutput;
};

export type ExecuteTauCodeModeOptions = TauCodeModeDefinition & {
  code: string;
  outputSize?: OutputSize;
  signal?: AbortSignal;
  invocation?: TauCodeModeInvocation | null;
  executionEnvironment?: TauSdkClientToolExecutionEnvironment | null;
};

export type TauCodeModeResult = {
  content: Array<TextContent | ImageContent>;
};

export type BuildTauCodeModeToolDescriptionOptions = {
  name: string;
  description: string;
  timeoutMs?: number;
};

/** Where local `.js` imports load from. Without it, programs cannot import local files. */
export type CodeModeSources = {
  cwd: string;
  entryPath?: string;
  read(path: string, signal: AbortSignal): Promise<string>;
};

export type CodeModeProgramOptions = {
  packages: TauCodeModePackage[];
  /** Further `docs(page)` pages that are not packages, such as recipes. */
  pages?: Record<string, string>;
  code: string;
  sources?: CodeModeSources;
  /** Omit when the tool has no input field. Pass null when the user leaves that field empty. */
  input?: TauCodeModeJsonValue;
  /** `null` runs without a deadline. */
  timeoutMs: number | null;
  signal?: AbortSignal;
  invocation?: TauCodeModeInvocation | null;
  executionEnvironment?: TauSdkClientToolExecutionEnvironment | null;
};

export type RunTauCodeModeOptions = CodeModeProgramOptions & {
  outputSize?: OutputSize;
  persistOutput?: TauCodeModePersistOutput;
};

type RegisteredMethod = {
  id: number;
  label: string;
  path: string[];
  handler: TauCodeModeHandler;
};

export type TauCodeModeRuntimeResult = {
  result: TauCodeModeResult;
  status: TauCodeModeExecutionStatus;
  execution: CodeModeWorkerResult;
  durationMs: number;
  projection: TruncationResult;
};

/** Lists the importable packages and tells the model how to read their references. */
export function describeTauCodeModePackages(
  packages: ReadonlyArray<{ name: string; description: string }>,
): string {
  const example = packages[0]?.name ?? CORE_PACKAGE;
  return [
    [
      "Available packages:",
      `- ${CORE_PACKAGE}: Read program input, print text and images, truncate long text, and load package references.`,
      ...packages.map(({ name, description }) => `- ${name}: ${description}`),
    ].join("\n"),
    `Read the general guide before your first program that does other work, unless it is already in the conversation. It holds the rules every program follows, such as what printText accepts, and the package references do not repeat them. Also read a package's reference before you first use that package, unless it is already in the conversation. Load references in a program that only reads them, so you know the rules before you write code that depends on them. One such program can load several pages, for example the guide and the reference of each package you plan to use: \`import { docs, printText } from "${CORE_PACKAGE}"; printText(await docs()); printText(await docs(${JSON.stringify(example)}));\`. Load only the pages you need.`,
    [
      "One of those rules: printText accepts only strings, so passing an object or array throws.",
      "```js",
      `printText(\`\${name}: \${count}\`); // works`,
      "printText({ name, count }); // throws",
      "```",
    ].join("\n"),
  ].join("\n\n");
}

export function buildTauCodeModeToolDescription({
  name,
  description,
  timeoutMs,
}: BuildTauCodeModeToolDescriptionOptions): string {
  validateToolPackageName(name);
  const trimmed = description.trim();
  if (!trimmed) throw new Error("code-mode tool description must not be empty");
  return [
    trimmed,
    "Run a JavaScript program that imports this tool's API. Programs use static imports and top-level await, and only printed output comes back.",
    describeTauCodeModePackages([{ name, description: "the API of this tool." }]),
    describeCodeModeDeadline(timeoutMs),
  ].join("\n\n");
}

export function describeCodeModeDeadline(timeoutMs = TAU_CODE_MODE_DEFAULT_TIMEOUT_MS): string {
  return `Each program must finish within ${timeoutMs} ms, including time spent waiting for API calls.`;
}

export function validateTauCodeModeDefinition(definition: TauCodeModeDefinition): void {
  validateToolPackageName(definition.name);
  validateTimeout(definition.timeoutMs);
  validatePackage(definitionPackage(definition));
}

export async function executeTauCodeMode(
  options: ExecuteTauCodeModeOptions,
): Promise<TauCodeModeResult> {
  const runtime = await runCodeModeDefinition(options);
  if (runtime.status === "succeeded") return runtime.result;
  throw new Error(codeModeErrorText(runtime.result));
}

export function codeModeErrorText(result: TauCodeModeResult): string {
  return result.content
    .filter((part): part is TextContent => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

export function runCodeModeDefinition(options: ExecuteTauCodeModeOptions) {
  validateTauCodeModeDefinition(options);
  return runTauCodeMode({
    packages: [definitionPackage(options)],
    code: options.code,
    outputSize: options.outputSize,
    timeoutMs: options.timeoutMs ?? TAU_CODE_MODE_DEFAULT_TIMEOUT_MS,
    signal: options.signal,
    invocation: options.invocation,
    executionEnvironment: options.executionEnvironment,
    persistOutput: options.persistOutput,
  });
}

export async function executeCodeModeProgram(
  options: CodeModeProgramOptions,
  orderedOutput: CodeModeOutput,
) {
  if (typeof options.code !== "string" || !options.code.trim()) {
    throw new Error("code-mode source must be a non-empty string");
  }
  validateTimeout(options.timeoutMs);
  const pages = new Map<string, string>([[CORE_PACKAGE, readCoreDocumentation()]]);
  for (const pkg of options.packages) {
    validatePackage(pkg);
    if (pages.has(pkg.name)) throw new Error(`code-mode package '${pkg.name}' is defined twice`);
    pages.set(pkg.name, pkg.documentation);
  }
  for (const [name, page] of Object.entries(options.pages ?? {})) {
    if (pages.has(name)) throw new Error(`code-mode page '${name}' is defined twice`);
    pages.set(name, page);
  }

  let imageCount = 0;
  const core: TauCodeModeApi = {
    sleep: async ([ms], { signal }) => {
      if (typeof ms !== "number" || !Number.isSafeInteger(ms) || ms < 0 || ms > 2147483647)
        throw new Error("sleep expects milliseconds between 0 and 2147483647");
      await delay(ms, undefined, { signal });
      return null;
    },
    docs: ([page = CORE_PACKAGE]) => {
      const documentation = typeof page === "string" ? pages.get(page) : undefined;
      if (documentation !== undefined) return documentation;
      throw codeModeError(
        "unknown_page",
        `Unknown docs page ${JSON.stringify(page)}. Available pages: ${[...pages.keys()].join(", ")}`,
      );
    },
    printImage: async (args, context) => {
      if (args.length !== 1) throw new Error("printImage() expects exactly one image.");
      if (imageCount >= SESSION_PROTOCOL_MAX_CLIENT_TOOL_IMAGES) {
        throw new Error(
          `printImage() allows at most ${SESSION_PROTOCOL_MAX_CLIENT_TOOL_IMAGES} images per program.`,
        );
      }
      imageCount += 1;
      const slot = orderedOutput.reserveImage();
      try {
        context.signal.throwIfAborted();
        slot.value = await prepareCodeModeImage(args[0]);
        context.signal.throwIfAborted();
        return null;
      } catch (error) {
        imageCount -= 1;
        throw error;
      }
    },
  };
  const packages = [{ name: CORE_PACKAGE, api: core }, ...options.packages];
  const methods: RegisteredMethod[] = [];
  const packageExports = new Map<string, string[]>();
  const apis = packages.map(({ name, api }) => {
    const registered = registerMethods(api, name, methods.length);
    methods.push(...registered);
    const names = Object.keys(api);
    if (name === CORE_PACKAGE) names.push("input", "printText", "truncate");
    packageExports.set(name, names);
    return { name, methods: registered.map(({ id, path }) => ({ id, path })) };
  });
  const timeoutMs = options.timeoutMs;
  const invocation = options.invocation ?? null;
  const executionEnvironment = options.executionEnvironment ?? null;
  const signal = options.signal ?? new AbortController().signal;
  const startedAt = Date.now();
  const deadline = new AbortController();
  const runSignal = AbortSignal.any([signal, deadline.signal]);
  const timeout = timeoutMs === null ? undefined : setTimeout(() => deadline.abort(), timeoutMs);
  timeout?.unref();
  let exitCode: number | null;
  let compiling = true;
  try {
    const inputJson = options.input === undefined ? null : JSON.stringify(options.input);
    const compiled = await compileProgram(options.code, options.sources, packageExports, runSignal);
    runSignal.throwIfAborted();
    compiling = false;
    const worker = await executeCodeModeWorker({
      sandboxRunnerUrl,
      workerData: { ...compiled, inputJson, apis },
      signal: runSignal,
      onOutput: (text, truncated) => {
        orderedOutput.appendText(text);
        orderedOutput.truncated ||= truncated;
      },
      handleRequest: async (request, requestSignal) => {
        const method = methods[request.methodId];
        if (!method) throw new Error("unsupported code-mode API method");
        const args = parseBridgeArguments(request.argsJson, method);
        const value = await method.handler(args, {
          signal: requestSignal,
          invocation,
          executionEnvironment,
        });
        return serializeBridgeResult(value, method);
      },
    });
    exitCode = worker.exitCode;
    orderedOutput.truncated ||= worker.truncated;
  } catch (error) {
    if (runSignal.aborted) {
      exitCode = null;
    } else {
      const message = error instanceof Error ? error.message : String(error);
      const detail = compiling
        ? `The program did not start. Failed while compiling the source:\n${message}`
        : (error instanceof Error && error.stack) || message;
      orderedOutput.appendText(`${detail}\n`);
      exitCode = 1;
    }
  } finally {
    clearTimeout(timeout);
  }
  for (const pkg of options.packages) {
    if (!pkg.dispose) continue;
    const controller = new AbortController();
    try {
      await Promise.race([
        pkg.dispose(),
        delay(35_000, undefined, { signal: controller.signal }).then(() => {
          throw new Error(
            `Timed out cleaning up ${pkg.name}\n${pkg.cleanupDetails?.() ?? ""}`.trimEnd(),
          );
        }),
      ]);
    } catch (error) {
      orderedOutput.appendText(`${error instanceof Error ? error.message : String(error)}\n`);
      if (exitCode === 0) exitCode = 1;
    } finally {
      controller.abort();
    }
  }
  const timedOut =
    exitCode === null && deadline.signal.aborted && runSignal.reason === deadline.signal.reason;
  const execution: CodeModeWorkerResult = {
    exitCode,
    truncated: orderedOutput.truncated,
    timedOut,
    aborted: exitCode === null && !timedOut,
  };
  const durationMs = Math.max(0, Date.now() - startedAt);
  return { status: getExecutionStatus(execution), execution, durationMs };
}

export async function runTauCodeMode(
  options: RunTauCodeModeOptions,
): Promise<TauCodeModeRuntimeResult> {
  const outputSize = outputSizeSchema.parse(options.outputSize);
  const orderedOutput = new CodeModeOutput();
  const signal = options.signal ?? new AbortController().signal;
  const { status, execution, durationMs } = await executeCodeModeProgram(
    { ...options, signal },
    orderedOutput,
  );
  const { text: output, projection, content } = orderedOutput.project(outputTokens(outputSize));

  let persistedPath: string | undefined;
  if (options.persistOutput) {
    try {
      const persisted = await options.persistOutput(
        {
          content: output,
          captureTruncated: execution.truncated,
          contextTruncated: projection.truncated,
          status,
        },
        {
          signal,
          invocation: options.invocation ?? null,
          executionEnvironment: options.executionEnvironment ?? null,
        },
      );
      if (persisted?.path.trim()) persistedPath = persisted.path;
    } catch {}
  }

  const terminationNotice = execution.timedOut
    ? `Program timed out after ${options.timeoutMs}ms.`
    : execution.aborted
      ? "Program was cancelled."
      : undefined;
  const info = executionInfo({
    exitCode: execution.exitCode,
    durationMs,
    projection,
    captureTruncated: execution.truncated,
    terminationNotice,
    log: persistedPath ? describeLog(persistedPath, output, projection) : undefined,
    hasImages: content.some((part) => part.type === "image"),
  });
  const first = content[0];
  if (first?.type === "text") first.text = `${info}\n${first.text}`;
  else content.unshift({ type: "text", text: info });
  const result = { content };
  return {
    result,
    status,
    execution,
    durationMs,
    projection,
  };
}

function definitionPackage(definition: TauCodeModeDefinition): TauCodeModePackage {
  return { name: definition.name, documentation: definition.documentation, api: definition.api };
}

function readCoreDocumentation(): string {
  coreDocumentation ??= readFileSync(coreDocumentationUrl, "utf8");
  return coreDocumentation;
}

function validateToolPackageName(name: string): void {
  if (!toolPackageNamePattern.test(name)) {
    throw new Error(
      `code-mode name '${name}' must start with a letter and contain only letters, digits, '_', or '-'`,
    );
  }
}

function validatePackage(pkg: TauCodeModePackage): void {
  if (!pkg.name || pkg.name === CORE_PACKAGE || pkg.name.startsWith(".")) {
    throw new Error(`code-mode package name '${pkg.name}' is reserved`);
  }
  if (!pkg.documentation.trim()) {
    throw new Error(`code-mode package '${pkg.name}' needs documentation`);
  }
  registerMethods(pkg.api, pkg.name, 0);
}

function validateTimeout(timeoutMs: number | null | undefined): void {
  if (
    timeoutMs !== undefined &&
    timeoutMs !== null &&
    (!Number.isInteger(timeoutMs) || timeoutMs <= 0)
  ) {
    throw new Error("code-mode timeoutMs must be a positive integer");
  }
}

export function parseCodeModeArguments(value: unknown): {
  code: string;
  outputSize?: OutputSize;
} {
  if (!isPlainObject(value)) throw new Error("code-mode arguments must be an object");
  const args = value as Record<string, unknown>;
  if (
    typeof args.code !== "string" ||
    !args.code.trim() ||
    Object.keys(args).some((key) => key !== "code" && key !== "outputSize")
  ) {
    throw new Error("code-mode arguments require a non-empty code string and optional outputSize");
  }
  return { code: args.code, outputSize: outputSizeSchema.parse(args.outputSize) };
}

// Top-level keys become a package's named exports, and nested objects become frozen namespaces.
function registerMethods(api: TauCodeModeApi, name: string, firstId: number): RegisteredMethod[] {
  const methods: RegisteredMethod[] = [];
  const visit = (value: TauCodeModeApi, path: string[]): void => {
    if (!isPlainObject(value)) {
      throw new Error(`code-mode API '${formatPath(name, path)}' must be a plain object`);
    }
    const entries = Object.entries(value);
    if (entries.length === 0) {
      throw new Error(`code-mode API '${formatPath(name, path)}' must not be empty`);
    }
    for (const [key, child] of entries) {
      const childPath = [...path, key];
      const valid = path.length === 0 ? exportNamePattern.test(key) : key.length > 0;
      if (!valid || unsafeApiKeys.has(key)) {
        throw new Error(`code-mode API key '${formatPath(name, childPath)}' is not allowed`);
      }
      if (typeof child === "function") {
        methods.push({
          id: firstId + methods.length,
          label: formatPath(name, childPath),
          path: childPath,
          handler: child,
        });
      } else {
        visit(child, childPath);
      }
    }
  };
  visit(api, []);
  return methods;
}

function isPlainObject(value: unknown): value is TauCodeModeApi {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function formatPath(name: string, path: string[]): string {
  return path.length > 0 ? `${name}.${path.join(".")}` : name;
}

function parseBridgeArguments(argsJson: string, method: RegisteredMethod): unknown[] {
  if (Buffer.byteLength(argsJson, "utf8") > CODE_MODE_MAX_BRIDGE_PAYLOAD_BYTES) {
    throw new Error(
      `${method.label} arguments exceeded the ${formatBytes(CODE_MODE_MAX_BRIDGE_PAYLOAD_BYTES)} bridge payload limit; use file paths instead of inline media`,
    );
  }
  let args: unknown;
  try {
    args = decodeBridgeValue(argsJson);
  } catch {
    throw new Error(`invalid ${method.label} arguments`);
  }
  if (!Array.isArray(args)) throw new Error(`invalid ${method.label} arguments`);
  return args;
}

function serializeBridgeResult(value: unknown, method: RegisteredMethod): string {
  let json: string;
  try {
    json = encodeBridgeValue(value, false);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${method.label} returned a non-JSON value: ${detail}`);
  }
  if (Buffer.byteLength(json, "utf8") > CODE_MODE_MAX_BRIDGE_PAYLOAD_BYTES) {
    throw new Error(
      `${method.label} result exceeded the ${formatBytes(CODE_MODE_MAX_BRIDGE_PAYLOAD_BYTES)} bridge payload limit`,
    );
  }
  return json;
}

function getExecutionStatus(execution: CodeModeWorkerResult): TauCodeModeExecutionStatus {
  if (execution.aborted) return "cancelled";
  if (execution.timedOut) return "timed-out";
  return execution.exitCode === 0 ? "succeeded" : "failed";
}
