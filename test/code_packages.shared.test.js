import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { BashJobRegistry } from "../dist/core/tools/bash_jobs.js";
import { createCodeToolDefinition } from "../dist/core/tools/code.js";
import { CodeJobRegistry } from "../dist/core/tools/code_jobs.js";
import {
  createLocalToolExecutionBackend,
  scopeToolExecutionBackend,
} from "../dist/core/tools/execution_backend.js";
import { codeToolDefaults } from "./helpers/code_mode.js";
import { createProtocolImage } from "./helpers/session_protocol_fixtures.js";

async function withTool(test) {
  const cwd = await mkdtemp(join(tmpdir(), "tau-code-packages-"));
  const bashJobs = new BashJobRegistry();
  const codeJobs = new CodeJobRegistry();
  const backend = scopeToolExecutionBackend(createLocalToolExecutionBackend(), cwd);
  const tool = createCodeToolDefinition({
    backend,
    cwd,
    ...codeToolDefaults(),
    config: {},
    bashJobs,
    codeJobs,
  });
  const run = (code, options = {}) =>
    tool.execute(
      {
        id: "call",
        name: "code",
        arguments: code === undefined ? options : { code, timeout: 10_000, ...options },
      },
      {
        agentId: "agent",
        assistantMessageId: "message",
        turnId: "turn",
        signal: new AbortController().signal,
        emitActivity: async () => {},
      },
    );
  try {
    await test(run, cwd);
  } finally {
    await codeJobs.dispose();
    await bashJobs.dispose();
    await backend.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
}

const output = (result) =>
  result.content
    .filter(({ type }) => type === "text")
    .map(({ text }) => text)
    .join("\n");

it("exposes every package without Code Mode globals and fails unavailable capabilities", async () => {
  await withTool(async (run) => {
    const result = await run(`
      import { docs, printText } from "@tau/core";
      import * as agents from "@tau/agents";
      import * as files from "@tau/files";
      import * as web from "@tau/web";
      const summary = [typeof tau, typeof globalThis.input, typeof globalThis.printText,
        typeof files.edit, typeof agents.spawn, typeof web.discover];
      for (const call of [() => web.search("books"), () => agents.spawn("task", { title: "t" })]) {
        try { await call(); } catch (error) { summary.push(error.code); }
      }
      for (const page of [undefined, "examples", "@tau/files", "@tau/missing"]) {
        try { summary.push((await (page === undefined ? docs() : docs(page))).trim().length > 0); }
        catch (error) { summary.push(error.code); }
      }
      printText(JSON.stringify(summary));
    `);
    expect(result.outcome).toBe("succeeded");
    expect(JSON.parse(output(result))).toEqual([
      "undefined",
      "undefined",
      "undefined",
      "function",
      "function",
      "function",
      "unavailable",
      "unavailable",
      true,
      true,
      true,
      "unknown_page",
    ]);
    for (const code of [
      'import "node:fs";',
      'await import("./helper.js");',
      'const name = "./helper.js"; await import(name);',
    ]) {
      expect((await run(code)).outcome).toBe("failed");
    }
  });
});

it("uses one local module instance for multiple importers and honors the output helpers", async () => {
  await withTool(async (run, cwd) => {
    await Promise.all([
      writeFile(join(cwd, "shared.js"), "export let count = 0; export function add() { count++; }"),
      writeFile(
        join(cwd, "a.js"),
        'import { add } from "./shared.js"; await Promise.resolve(); add();',
      ),
      writeFile(join(cwd, "b.js"), 'export { count } from "./shared.js";'),
    ]);
    const result = await run(
      `
      import "./a.js";
      import { count } from "./b.js";
      import { input, printText, truncate } from "@tau/core";
      printText(JSON.stringify([count, truncate(input, { maxChars: 4 }),
        truncate("one\\ntwo\\nthree", { maxLines: 1, keep: "tail" })]));
    `,
      { input: "ab🙂defg" },
    );
    expect(result.outcome).toBe("succeeded");
    expect(JSON.parse(output(result))).toEqual([1, "ab…fg", "…\nthree"]);
  });
});

it("does exact batch edits in one write and passes file bytes directly to image output", async () => {
  await withTool(async (run, cwd) => {
    const image = Buffer.from(createProtocolImage().data, "base64");
    await writeFile(join(cwd, "sample.png"), image);
    await writeFile(join(cwd, "large.txt"), Buffer.alloc(16 * 1024 * 1024 + 1));
    const result = await run(`
      import { printText, printImage } from "@tau/core";
      import * as files from "@tau/files";
      try { await files.readText("large.txt"); } catch (error) { printText(error.code); }
      const { path } = await files.writeText("reports/test.md", "first\\nsecond\\n");
      try {
        await files.edit(path, [{ oldText: "first", newText: "changed" }, { oldText: "missing", newText: "new" }]);
      } catch (error) { printText(error.code); }
      const tooMany = Array.from({ length: 129 }, () => ({ oldText: "first", newText: "first" }));
      try { await files.edit(path, tooMany); } catch (error) { printText(error.code); }
      printText(await files.readText(path));
      await files.edit(path, [{ oldText: "first", newText: "changed" }, { oldText: "changed", newText: "third" }]);
      await files.edit(path, [{ oldText: "second", newText: "fourth" }]);
      const bytes = await files.readBytes("sample.png");
      if (!(bytes instanceof Uint8Array)) throw new Error("Not bytes");
      await files.writeBytes("reports/sample.png", bytes.subarray());
      await printImage(bytes);
    `);
    expect(result.outcome).toBe("succeeded");
    expect(output(result)).toContain(
      "file_too_large\nedit_no_match\ninvalid_arguments\nfirst\nsecond",
    );
    expect(result.content.at(-1)?.type).toBe("image");
    expect(await readFile(join(cwd, "reports/test.md"), "utf8")).toBe("third\nfourth\n");
    expect(await readFile(join(cwd, "reports/sample.png"))).toEqual(image);
  });
});

it("preserves foreground results, stops overflowing commands, and waits for either Bash job form", async () => {
  await withTool(async (run, cwd) => {
    const result = await run(`
      import * as bash from "@tau/bash";
      import { printText } from "@tau/core";
      const text = await bash.text("printf out; printf warn >&2", { timeout: 5000 });
      const failed = await bash.run("printf out; printf err >&2; exit 7", { timeout: 5000 });
      let exit, overflow;
      try { await bash.text("exit 8", { timeout: 5000 }); } catch (error) { exit = [error.code, error.exitCode]; }
      try {
        await bash.run("head -c 25165825 /dev/zero; sleep 4; touch overflow-completed", { timeout: 5000 });
      } catch (error) { overflow = error.code; }
      const slow = await bash.start("sleep 10");
      const fast = await bash.start("exit 9");
      const winner = await bash.wait([slow.id, fast.id], { timeout: 5000 });
      const same = await bash.wait(fast.id, { timeout: 5000 });
      let timeout;
      try { await bash.wait(slow.id, { timeout: 1 }); } catch (error) { timeout = error.code; }
      const beforeStop = await bash.read(slow.id);
      await bash.stop(slow.id);
      printText(JSON.stringify({ text, failed, exit, overflow, winner: winner.exitCode, same: same.id === winner.id, timeout, running: beforeStop.status }));
    `);
    expect(result.outcome).toBe("succeeded");
    const data = JSON.parse(output(result));
    expect(data).toMatchObject({
      text: "out",
      failed: { stdout: "out", stderr: "err", exitCode: 7 },
      exit: ["command_failed", 8],
      overflow: "output_limit",
      winner: 9,
      same: true,
      timeout: "wait_timeout",
      running: "running",
    });
    expect(data.failed).not.toHaveProperty("truncated");
    await expect(readFile(join(cwd, "overflow-completed"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });
});
