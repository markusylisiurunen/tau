import { mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { BashJobRegistry } from "../dist/core/tools/bash_jobs.js";
import { createCodeToolDefinition } from "../dist/core/tools/code.js";
import { CodeJobRegistry } from "../dist/core/tools/code_jobs.js";
import {
  createLocalToolExecutionBackend,
  scopeToolExecutionBackend,
} from "../dist/core/tools/execution_backend.js";
import { codeToolDefaults, toolBody as output } from "./helpers/code_mode.js";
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
  const run = (code, options = {}, signal = new AbortController().signal) =>
    tool.execute(
      {
        id: "call",
        name: "code",
        arguments: code === undefined ? options : { code, timeout: 10_000, ...options },
      },
      {
        agentId: "agent",
        turnId: "turn",
        signal,
        emitActivity: async () => {},
      },
    );
  try {
    await test(run, cwd, backend);
  } finally {
    await codeJobs.dispose();
    await bashJobs.dispose();
    await backend.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
}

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
      await files.edit(path, [{ oldText: "second", newText: "$$$&" }]);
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
    expect(await readFile(join(cwd, "reports/test.md"), "utf8")).toBe("third\n$$$&\n");
    expect(await readFile(join(cwd, "reports/sample.png"))).toEqual(image);
  });
});

it("streams UTF-8 across byte and producer boundaries and publishes only completed writes", async () => {
  await withTool(async (run, cwd) => {
    const result = await run(`
      import { printText } from "@tau/core";
      import { readTextChunks, writeTextChunks } from "@tau/files";
      async function* source() {
        yield "\\ufeff" + "x".repeat(1024 * 1024 - 4) + "\\ud83d";
        yield "\\ude42\\r\\n";
      }
      const { path, bytes } = await writeTextChunks("out/text", source());
      async function* interrupted() { yield* source(); throw new Error("stop"); }
      try { await writeTextChunks(path, interrupted()); } catch { printText("caught"); }
      let text = "";
      for await (const chunk of readTextChunks(path)) text += chunk;
      printText(JSON.stringify([bytes, text.length, text[0], text.slice(-4)]));
    `);
    expect(result.outcome).toBe("succeeded");
    const size = 1024 * 1024;
    expect(output(result)).toContain(
      `caught\n${JSON.stringify([size + 5, size + 1, "\ufeff", "🙂\r\n"])}`,
    );
    expect(await readFile(join(cwd, "out/text"), "utf8")).toBe(
      `\ufeff${"x".repeat(size - 4)}🙂\r\n`,
    );
  });
});

it("follows dangling links and protects concurrent edits and creations", async () => {
  await withTool(async (run, cwd) => {
    await symlink("target", join(cwd, "link"));
    const result = await run(`
      import { printText } from "@tau/core";
      import { writeText, writeTextChunks } from "@tau/files";
      await writeTextChunks("link", ["original"]);
      for (const path of ["link", "new"]) {
        async function* source() { await writeText(path, "intervening edit"); yield "replacement"; }
        try { await writeTextChunks(path, source()); } catch { printText(path); }
      }
    `);
    expect(result.outcome).toBe("succeeded");
    expect(output(result).trim()).toBe("link\nnew");
    expect(await readlink(join(cwd, "link"))).toBe("target");
    for (const path of ["target", "new"]) {
      expect(await readFile(join(cwd, path), "utf8")).toBe("intervening edit");
    }
    expect((await readdir(cwd)).sort()).toEqual(["link", "new", "target"]);
  });
});

it("discards the staged file in the original directory when a parent link changes", async () => {
  await withTool(async (run, cwd) => {
    const result = await run(`
      import { text } from "@tau/bash";
      import { writeTextChunks } from "@tau/files";
      await text("mkdir a b && ln -s a current", { timeout: 5000 });
      async function* source() {
        yield "data";
        await text("unlink current && ln -s b current", { timeout: 5000 });
      }
      await writeTextChunks("current/report", source());
    `);
    expect(result.outcome).toBe("failed");
    expect(await readlink(join(cwd, "current"))).toBe("b");
    expect(await readdir(join(cwd, "a"))).toEqual([]);
    expect(await readdir(join(cwd, "b"))).toEqual([]);
  });
});

it("cleans up a staged file even when the create response is lost", async () => {
  await withTool(async (run, cwd, backend) => {
    const stage = backend.stageFile;
    backend.stageFile = async (path, operation) => {
      const result = await stage(path, operation);
      if (operation.type === "create") throw new Error("lost response");
      return result;
    };
    const result = await run(`
      import { writeTextChunks } from "@tau/files";
      await writeTextChunks("out", ["data"]);
    `);
    expect(result.outcome).toBe("failed");
    expect(await readdir(cwd)).toEqual([]);
  });
});

it("waits for discard when cancelled between chunks", async () => {
  await withTool(async (run, cwd, backend) => {
    await writeFile(join(cwd, "file"), "original");
    const controller = new AbortController();
    const stage = backend.stageFile;
    backend.stageFile = async (path, operation) => {
      if (operation.type === "discard") await new Promise((resolve) => setTimeout(resolve, 50));
      return stage(path, operation);
    };
    const running = run(
      `
      import { sleep } from "@tau/core";
      import { writeText, writeTextChunks } from "@tau/files";
      async function* source() {
        yield "x".repeat(1024 * 1024);
        await writeText("ready", "");
        await sleep(60000);
      }
      await writeTextChunks("file", source());
    `,
      {},
      controller.signal,
    );
    await vi.waitFor(async () => expect(await readdir(cwd)).toContain("ready"), { timeout: 5000 });
    controller.abort();
    expect((await running).outcome).toBe("cancelled");
    expect(await readFile(join(cwd, "file"), "utf8")).toBe("original");
    expect((await readdir(cwd)).sort()).toEqual(["file", "ready"]);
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
