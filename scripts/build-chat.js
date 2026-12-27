import { readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { build } from "esbuild";

const dist = resolve("dist");
// All chunks live beside launch.js. Resolve module-relative assets (workers, prompts,
// lazy provider modules) from the original module, including in an npm installation.
const moduleUrls = {
  name: "module-urls",
  setup(builder) {
    builder.onLoad({ filter: /\.js$/ }, async ({ path }) => {
      const source = await readFile(path, "utf8");
      if (!source.includes("import.meta.url")) return { contents: source };
      const dependency = path.match(
        /\/node_modules\/(@earendil-works\/pi-(?:ai|mcp|tui))\/dist\/(.+)$/,
      );
      const base = dependency
        ? `import.meta.resolve(${JSON.stringify(dependency[1])})`
        : "import.meta.url";
      const file = dependency ? dependency[2] : relative(dist, path);
      if (file.startsWith("..")) throw new Error(`unknown module-relative asset in ${path}`);
      const url = `new URL(${JSON.stringify(file)},${base}).href`;
      return { contents: source.replaceAll("import.meta.url", url) };
    });
  },
};

await build({
  entryPoints: [resolve(dist, "launch.js")],
  outdir: dist,
  allowOverwrite: true,
  bundle: true,
  splitting: true,
  platform: "node",
  format: "esm",
  target: "node26",
  minify: true,
  external: [
    "sharp",
    "file-type",
    "@fly/sprites",
    "esbuild",
    "ws",
    "ses",
    "@anthropic-ai/claude-agent-sdk",
  ],
  banner: {
    js: 'import { createRequire as bundleRequire } from "node:module"; const require = bundleRequire(import.meta.url);',
  },
  plugins: [moduleUrls],
});
