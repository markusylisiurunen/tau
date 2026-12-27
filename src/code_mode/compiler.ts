import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, resolve } from "node:path";
import { type BuildContext, context, type Plugin, stop } from "esbuild";
import type { CodeModeSources } from "./runtime.js";

export const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 64;
const WRAPPER = "<program>";
const SOURCE_NAMESPACE = "tau-source";

type ModuleMeta = { filename: string; dirname: string };
type CompiledProgram = { program: string; moduleMeta: ModuleMeta[] };

let serviceGeneration = 0;

// Keep esbuild's child on the long-lived parent event loop, even when a sandbox is terminated.
export async function compileProgram(
  code: string,
  sources: CodeModeSources | undefined,
  packageExports: ReadonlyMap<string, string[]>,
  caller: AbortSignal,
): Promise<CompiledProgram> {
  caller.throwIfAborted();
  const controller = new AbortController();
  const signal = AbortSignal.any([caller, controller.signal]);
  const generation = serviceGeneration;
  const moduleMeta: ModuleMeta[] = [];
  const aborted = Promise.withResolvers<never>();
  let build: BuildContext<{ write: false }> | undefined;
  const cancel = () => {
    aborted.reject(signal.reason);
    void build?.cancel();
  };
  signal.addEventListener("abort", cancel, { once: true });

  async function bundle(): Promise<CompiledProgram> {
    try {
      build = await context({
        entryPoints: [WRAPPER],
        bundle: true,
        // Omit source-path comments, which SES can mistake for import expressions.
        minifyWhitespace: true,
        write: false,
        format: "esm",
        platform: "neutral",
        define: { require: "undefined" },
        logLevel: "silent",
        plugins: [
          modules(code, sources, packageExports, signal, aborted.promise, controller, moduleMeta),
        ],
      });
      signal.throwIfAborted();
      const { outputFiles } = await build.rebuild();
      const output = outputFiles[0];
      if (!output) throw new Error("esbuild returned no program");
      return { program: output.text, moduleMeta };
    } catch (error) {
      // esbuild caches a dead service. Only the first failed build may reset it.
      if (
        generation === serviceGeneration &&
        error !== signal.reason &&
        error instanceof Error &&
        /^The service (was stopped|is no longer running)(:|$)/.test(error.message)
      ) {
        serviceGeneration++;
        await stop();
      }
      throw error;
    } finally {
      await build?.dispose();
    }
  }

  try {
    return await Promise.race([bundle(), aborted.promise]);
  } finally {
    controller.abort();
  }
}

// The bundler only reads sources through these hooks. Its output still runs in SES.
function modules(
  code: string,
  sources: CodeModeSources | undefined,
  packageExports: ReadonlyMap<string, string[]>,
  signal: AbortSignal,
  aborted: Promise<never>,
  controller: AbortController,
  moduleMeta: ModuleMeta[],
): Plugin {
  // esbuild can keep resolving imports after cancellation. Discard them without
  // accumulating diagnostics for a bundle that will never run.
  const discard = { external: true };
  const invalidImport = (message: string) => {
    controller.abort(new Error(message));
    return discard;
  };
  const entry = sources?.entryPath ?? "<inline>";
  // Bind import.meta before bundling erases module boundaries. A program's own
  // identifiers must neither shadow the binding nor collide with the import.
  const meta = `__meta_${randomUUID().replaceAll("-", "")}`;
  let files = 0;
  let bytes = 0;
  let sourceReads = Promise.resolve();
  const loadSource = (path: string) => {
    const next = sourceReads.then(() => {
      signal.throwIfAborted();
      if (!sources) throw new Error("This tool cannot import local files");
      // esbuild waits for pending loaders before it can cancel a build.
      return Promise.race([sources.read(path, signal), aborted]);
    });
    sourceReads = next.then(
      () => {},
      () => {},
    );
    return next;
  };
  return {
    name: "tau-modules",
    setup(builder) {
      builder.initialOptions.define = { ...builder.initialOptions.define, "import.meta": meta };
      builder.onResolve({ filter: /.*/ }, ({ path, importer, kind, with: attributes }) => {
        if (signal.aborted) return discard;
        if (kind === "entry-point") return { path: WRAPPER, namespace: "tau-entry" };
        if (kind !== "import-statement" || Object.keys(attributes).length > 0) {
          return invalidImport("Code Mode supports static JavaScript imports without attributes");
        }
        if (importer === WRAPPER) return { path: entry, namespace: SOURCE_NAMESPACE };
        if (path === meta) return { path: importer, namespace: "tau-meta" };
        if (packageExports.has(path)) return { path, namespace: "tau-package" };
        if (
          (isAbsolute(path) || path.startsWith("./") || path.startsWith("../")) &&
          path.endsWith(".js") &&
          !path.includes("\0")
        ) {
          return {
            path: resolve(
              importer === "<inline>" ? (sources?.cwd ?? "/") : dirname(importer),
              path,
            ),
            namespace: SOURCE_NAMESPACE,
          };
        }
        return invalidImport(`Unavailable Code Mode module: ${path}`);
      });
      builder.onLoad({ filter: /.*/, namespace: "tau-entry" }, () => ({
        contents: `import ${JSON.stringify(entry)};`,
      }));
      // Export names may be reserved words such as `delete`, so bind each export to a
      // generated local name. Export names never collide with local bindings.
      builder.onLoad({ filter: /.*/, namespace: "tau-package" }, ({ path }) => {
        const names = packageExports.get(path);
        if (!names) throw new Error(`Unavailable Code Mode module: ${path}`);
        return {
          contents:
            `const p = __tauPackages[${JSON.stringify(path)}];\n` +
            names.map((name, index) => `const m${index} = p[${JSON.stringify(name)}];`).join("\n") +
            `\nexport { ${names.map((name, index) => `m${index} as ${name}`).join(", ")} };`,
        };
      });
      builder.onLoad({ filter: /.*/, namespace: "tau-meta" }, ({ path }) => {
        if (path === "<inline>") return { contents: "export default {};" };
        // Paths are data. Inlining them in source can trip SES's import checks.
        const index = moduleMeta.length;
        moduleMeta.push({ filename: path, dirname: dirname(path) });
        return { contents: `export default __tauModuleMeta[${index}];` };
      });
      builder.onLoad({ filter: /.*/, namespace: SOURCE_NAMESPACE }, async ({ path }) => {
        if (++files > MAX_FILES) throw new Error(`Program exceeds ${MAX_FILES} source files`);
        const contents = path === entry ? code : await loadSource(path);
        bytes += Buffer.byteLength(contents);
        if (bytes > MAX_SOURCE_BYTES) throw new Error("Program source exceeds 8 MiB");
        // Import metadata before cyclic dependencies can call back into this file.
        // The empty export forces ESM linking even when the file exports nothing.
        const prelude = `import ${meta} from "${meta}"; export {};`;
        return { contents: `${prelude}\n${contents.replace(/^#!/, "//")}`, loader: "js" };
      });
      builder.onEnd(({ errors, warnings }) => {
        // esbuild prefixes the file with its namespace. Undo the single prelude
        // line only for user sources, before esbuild formats the diagnostics.
        for (const message of [...errors, ...warnings]) {
          for (const { location } of [message, ...message.notes]) {
            if (location?.file.startsWith(`${SOURCE_NAMESPACE}:`) && location.line > 1)
              location.line--;
          }
        }
      });
    },
  };
}
