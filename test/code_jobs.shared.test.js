import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { AgentJobRegistry } from "../dist/core/tools/agent_jobs.js";
import { createJobToolDefinitions } from "../dist/core/tools/background_jobs.js";
import { BashJobRegistry } from "../dist/core/tools/bash_jobs.js";
import { createCodeToolDefinition } from "../dist/core/tools/code.js";
import { CodeJobRegistry } from "../dist/core/tools/code_jobs.js";
import { createLocalToolExecutionBackend } from "../dist/core/tools/execution_backend.js";
import { codeToolDefaults, toolBody as text } from "./helpers/code_mode.js";

const signal = () => new AbortController().signal;
const context = (value = signal()) => ({
  signal: value,
  emitActivity: async () => {},
  agentId: "agent",
  turnId: "turn",
});
const startJob = (jobs, { backend, source, api = { unused: () => null }, code, onCompletion }) =>
  jobs.start({
    source,
    backend,
    onCompletion,
    createRun: () => ({
      program: { code, cwd: "/workspace" },
      packages: [{ name: "test", documentation: "# test", api }],
    }),
  });
const call = (tool, args, value = signal()) =>
  tool.execute({ id: "call", name: tool.schema.name, arguments: args }, context(value));

it("loads saved JavaScript once through the backend and exposes JSON input without Node authority", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tau-code-test-"));
  const backend = createLocalToolExecutionBackend();
  const read = vi.spyOn(backend, "readFileBinary");
  const jobs = new CodeJobRegistry();
  const tool = createCodeToolDefinition({
    backend,
    cwd: directory,
    config: {},
    ...codeToolDefaults(),
    bashJobs: new BashJobRegistry(),
    codeJobs: jobs,
  });
  try {
    await writeFile(
      join(directory, "import.js"),
      'import { input, printText } from "@tau/core"; printText(JSON.stringify({ input, node: typeof process, imports: typeof require, network: typeof fetch }));',
    );
    const input = { nested: [false, null, "日本語", 42], __protoText: "value" };
    const result = await call(tool, { file: "import.js", input, timeout: 10_000 });
    expect(result.outcome).toBe("succeeded");
    expect(JSON.parse(text(result))).toEqual({
      input,
      node: "undefined",
      imports: "undefined",
      network: "undefined",
    });
    expect(read).toHaveBeenCalledExactlyOnceWith(join(directory, "import.js"), {
      maxBytes: 1024 * 1024,
    });
    expect(
      text(
        await call(tool, {
          timeout: 10_000,
          code: 'import { input, printText } from "@tau/core"; printText(JSON.stringify(input))',
        }),
      ),
    ).toBe("null");
    for (const args of [
      { timeout: 10_000 },
      { code: "1", file: "import.js", timeout: 10_000 },
      { file: "script.ts", timeout: 10_000 },
      { code: "1", timeout: 5, notifyOnCompletion: true },
      { code: "1", background: true, timeout: 5 },
      { code: "1", background: true, outputSize: "extended" },
      { code: "1", timeout: 10_000, input: "x".repeat(16 * 1024) },
    ]) {
      expect((await call(tool, args)).outcome).toBe("blocked");
    }
    expect(read).toHaveBeenCalledTimes(1);
    expect((await call(tool, { file: "missing.js", timeout: 10_000 })).outcome).toBe("failed");
    await writeFile(join(directory, "large.js"), " ".repeat(1024 * 1024 + 1));
    expect((await call(tool, { file: "large.js", timeout: 10_000 })).outcome).toBe("failed");
  } finally {
    await jobs.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

it("gates job notifications before launch and keeps failures opt-in", async () => {
  const defaults = codeToolDefaults();
  const jobs = new CodeJobRegistry();
  const tool = () =>
    createCodeToolDefinition({
      ...defaults,
      backend: createLocalToolExecutionBackend(),
      cwd: process.cwd(),
      config: {},
      bashJobs: new BashJobRegistry(),
      codeJobs: jobs,
    });
  const code = `import { notify } from "@tau/notifications"; import { printText } from "@tau/core";
    try { await notify({title:"event"}); } catch (e) { printText(e.code); }`;
  try {
    expect((await call(tool(), { background: true, notifyOnCompletion: true, code })).outcome).toBe(
      "blocked",
    );
    expect(jobs.hasRunning).toBe(false);
    await call(tool(), { background: true, code });
    await jobs.waitForIdle();
    expect((await jobs.inspect()).text).toContain("unavailable");
    defaults.capabilities.completionNotifications = { available: true };
    const enabled = tool();
    for (const notifyOnCompletion of [false, true]) {
      const result = await call(enabled, {
        background: true,
        notifyOnCompletion,
        code: 'throw Error("failed")',
      });
      await jobs.waitForIdle();
      expect(defaults.notifications.list()).toHaveLength(Number(notifyOnCompletion));
      if (notifyOnCompletion)
        expect(defaults.notifications.list()[0].title).toContain(
          text(result).match(/[a-f0-9-]{36}/)[0],
        );
    }
    await call(enabled, { timeout: 10000, code });
    expect(defaults.notifications.list().at(-1).title).toBe("event");
  } finally {
    await jobs.dispose();
  }
});

it.each([false, true])(
  "runs local imports in the same sandbox for saved foreground and inline background programs (background: %s)",
  async (background) => {
    const backend = createLocalToolExecutionBackend();
    const files = {
      "/remote/scripts/workflow.js": `
        import { input, printText } from "@tau/core";
        import { format } from "/remote/lib/helpers.js";
        printText(format(input));
        printText(JSON.stringify([import.meta.filename, import.meta.dirname]));
      `,
      "/remote/lib/helpers.js": `
        import { suffix } from "./shared.js";
        import { printText } from "@tau/core";
        await Promise.resolve();
        printText(JSON.stringify([import.meta.filename, import.meta.dirname]));
        export const format = value => value + suffix;
      `,
      "/remote/lib/shared.js":
        'import * as bash from "@tau/bash"; export const suffix = ":" + typeof process + ":" + typeof require + ":" + typeof fetch + ":" + typeof bash.run;',
    };
    vi.spyOn(backend, "readFileBinary").mockImplementation(async (path) => ({
      content: Buffer.from(files[path]),
    }));
    const jobs = new CodeJobRegistry();
    const tool = createCodeToolDefinition({
      backend,
      cwd: "/remote",
      config: {},
      ...codeToolDefaults(),
      bashJobs: new BashJobRegistry(),
      codeJobs: jobs,
    });
    try {
      const source = background
        ? { code: files["/remote/scripts/workflow.js"] }
        : { file: "/remote/scripts/workflow.js" };
      const mode = background ? { background: true } : { timeout: 10_000 };
      const success = await call(tool, { ...source, ...mode, input: "result" });
      expect(success.outcome).toBe("succeeded");
      if (background) await jobs.waitForIdle();
      const printed = background ? (await jobs.inspect()).text : text(success);
      expect(printed).toContain("result:undefined:undefined:undefined:function");
      expect(printed).toContain('["/remote/lib/helpers.js","/remote/lib"]');
      expect(printed).toContain(
        background ? "[null,null]" : '["/remote/scripts/workflow.js","/remote/scripts"]',
      );
      files["/remote/lib/helpers.js"] =
        'export const format = null; throw new Error("module failure");';
      const result = await call(tool, { file: "scripts/workflow.js", ...mode });
      if (background) await jobs.waitForIdle();
      else expect(result.outcome).toBe("failed");
      const output = background ? (await jobs.inspect()).text : text(result);
      expect(output).toContain("module failure");
    } finally {
      await jobs.dispose();
    }
  },
);

it("keeps live output and package call ownership after launch, and cancels waits independently", async () => {
  const jobs = new CodeJobRegistry();
  const backend = createLocalToolExecutionBackend();
  let entered;
  const ready = new Promise((resolve) => {
    entered = resolve;
  });
  let requestSignal;
  const onCompletion = vi.fn();
  const id = startJob(jobs, {
    onCompletion,
    backend,
    source: "workflow.js",
    api: {
      pause: async (_args, context) => {
        requestSignal = context.signal;
        entered();
        await new Promise((_, reject) =>
          context.signal.addEventListener("abort", () => reject(context.signal.reason), {
            once: true,
          }),
        );
        return null;
      },
    },
    code: 'import { printText } from "@tau/core"; import { pause } from "test"; printText("progress"); await pause(); printText("unexpected");',
  });
  try {
    await ready;
    expect(requestSignal.aborted).toBe(false);
    const snapshot = await jobs.inspect([id]);
    expect(snapshot.text).toContain("progress");
    expect(snapshot.text).not.toContain("text_log:");
    expect(await jobs.waitJobs([id], 1, signal())).toBe(true);
    const waiter = new AbortController();
    const wait = jobs.waitJobs([id], 300000, waiter.signal);
    waiter.abort();
    await expect(wait).rejects.toBeDefined();
    expect(requestSignal.aborted).toBe(false);
    expect(jobs.hasRunning).toBe(true);
    await jobs.stopJob(id);
    expect(requestSignal.aborted).toBe(true);
    expect(onCompletion).not.toHaveBeenCalled();
    expect(await jobs.waitJobs([id], 1, signal())).toBe(false);
    const stopped = await jobs.inspect([id]);
    expect(stopped.text).toContain("status: stopped");
    expect(stopped.text).toContain("progress");
    expect(stopped.text).not.toContain("text_log:");
    expect(stopped.text).not.toContain("unexpected");
    const metadata = await jobs.inspect([id], false);
    expect(metadata.text).not.toContain("progress");
    expect(metadata.text).not.toContain("--- output ---");
    expect(jobs.hasRunning).toBe(false);
    await expect(new CodeJobRegistry().inspect([id])).rejects.toThrow();
  } finally {
    await jobs.dispose();
  }
});

it("applies the full preview budget to each job and retains images and failure output", async () => {
  const jobs = new CodeJobRegistry();
  const backend = createLocalToolExecutionBackend();
  const image = {
    type: "image",
    mimeType: "image/png",
    data: (
      await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } })
        .png()
        .toBuffer()
    ).toString("base64"),
  };
  const ids = [0, 1].map(() =>
    startJob(jobs, {
      backend,
      source: "inline code",
      api: { getImage: () => image },
      code: 'import { printText, printImage } from "@tau/core"; import { getImage } from "test"; printText("start " + "x".repeat(100000)); await printImage(await getImage()); printText("end"); throw new Error("diagnostic");',
    }),
  );
  try {
    await jobs.waitForIdle();
    const tools = createJobToolDefinitions(jobs, "code");
    const wait = tools.find((tool) => tool.schema.name === "wait_for_code_jobs");
    const result = await call(wait, { ids, timeout: 5000, outputSize: "standard" });
    expect(result.outcome).toBe("succeeded");
    expect(text(result).match(/x/g).length).toBeGreaterThan(96000);
    expect(result.content.filter((part) => part.type === "image")).toHaveLength(2);
    expect(text(result)).toContain("diagnostic");
    expect(text(result)).toContain("start ");
    expect(
      result.content.find((part) => part.type === "text" && part.text.includes("start ")),
    ).toBeDefined();
    expect(text(result)).toContain("output: truncated");
    for (const match of text(result).matchAll(/^text_log: (.+) \(/gm)) {
      const log = await readFile(match[1], "utf8");
      expect(log).toContain("start ");
      expect(log).toContain("diagnostic");
      expect(log.length).toBeGreaterThan(100000);
    }
    const full = await jobs.inspect([ids[0]], true, "extended");
    expect(full.content.map((part) => part.type)).toEqual(["text", "image", "text"]);
    expect(full.content[0].text).toContain("start ");
    expect(full.content[2].text).toContain("end");
    const hidden = await call(wait, { ids, timeout: 5000, includeOutput: false });
    expect(text(hidden)).toContain("status: failed");
    expect(text(hidden)).not.toContain("diagnostic");
    expect(hidden.content.every((part) => part.type === "text")).toBe(true);
    expect((await call(wait, { ids: ["unknown"], timeout: 5000 })).outcome).toBe("failed");
    expect((await call(wait, { ids, timeout: 5000, outputSize: "bad" })).outcome).toBe("blocked");
  } finally {
    await jobs.dispose();
  }
});

it("bounds capture independently of inspection budgets and reports lost text", async () => {
  const jobs = new CodeJobRegistry();
  const backend = createLocalToolExecutionBackend();
  const id = startJob(jobs, {
    backend,
    source: "inline code",
    api: { unused: () => null },
    code: 'import { printText } from "@tau/core"; printText("oldest" + "x".repeat(25 * 1024 * 1024) + "latest");',
  });
  try {
    await jobs.waitForIdle();
    const output = await jobs.inspect([id], true, "extended");
    expect(output.text).toContain("capture: truncated");
    const log = await readFile(output.text.match(/^text_log: (.+) \(/m)[1], "utf8");
    expect(Buffer.byteLength(log)).toBe(24 * 1024 * 1024);
    expect(log).not.toContain("oldest");
    expect(log).toContain("latest");
  } finally {
    await jobs.dispose();
  }
});

it("bounds images in combined inspections without discarding retained job images", async () => {
  const jobs = new CodeJobRegistry();
  const backend = createLocalToolExecutionBackend();
  const image = {
    type: "image",
    mimeType: "image/png",
    data: (
      await sharp({ create: { width: 1, height: 1, channels: 3, background: "blue" } })
        .png()
        .toBuffer()
    ).toString("base64"),
  };
  const ids = [0, 1].map(() =>
    startJob(jobs, {
      backend,
      source: "inline code",
      api: { getImage: () => image },
      code: "import { printImage } from '@tau/core'; import { getImage } from 'test'; const image = await getImage(); for (let i = 0; i < 9; i++) await printImage(image);",
    }),
  );
  try {
    await jobs.waitForIdle();
    const combined = await jobs.inspect(ids);
    expect(combined.content.filter((part) => part.type === "image")).toHaveLength(16);
    expect(combined.truncated).toBe(true);
    for (const id of ids) {
      const individual = await jobs.inspect([id]);
      expect(individual.content.filter((part) => part.type === "image")).toHaveLength(9);
      expect(individual.truncated).toBe(false);
    }
  } finally {
    await jobs.dispose();
  }
});

it("bounds serialized UTF-8 input before reading a source file or starting a job", async () => {
  const backend = createLocalToolExecutionBackend();
  const read = vi.spyOn(backend, "readFileBinary");
  const jobs = new CodeJobRegistry();
  const start = vi.spyOn(jobs, "start");
  const tool = createCodeToolDefinition({
    backend,
    cwd: "/workspace",
    config: {},
    ...codeToolDefaults(),
    bashJobs: new BashJobRegistry(),
    codeJobs: jobs,
  });
  const input = "é".repeat(8191);
  expect(Buffer.byteLength(JSON.stringify(input))).toBe(16 * 1024);
  try {
    const result = await call(tool, {
      timeout: 10_000,
      code: "import { printText, input } from '@tau/core'; printText(input.length.toString())",
      input,
    });
    expect(result.outcome).toBe("succeeded");
    expect(text(result)).toBe("8191");
    for (const source of [
      { code: "import { printText, input } from '@tau/core'; printText(input)" },
      { file: "workflow.js" },
    ]) {
      for (const background of [false, true]) {
        const mode = background ? { background: true } : { timeout: 10_000 };
        expect((await call(tool, { ...source, ...mode, input: `${input}a` })).outcome).toBe(
          "blocked",
        );
      }
    }
    expect(read).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  } finally {
    await jobs.dispose();
  }
});

it("spills older code output under pressure and preserves both preview sizes", async () => {
  const jobs = new CodeJobRegistry();
  const saved = [];
  const backend = {
    runNodeScript: async () => ({ exitCode: 0, stdout: `/remote/log-${saved.length}` }),
    async writeFile(path, text) {
      saved.push(text.slice(0, 5));
      return { path };
    },
  };
  try {
    const ids = ["first", "other", "third"].map((name) =>
      startJob(jobs, {
        backend,
        source: name,
        code: `import { printText } from "@tau/core"; printText("${name}" + "x".repeat(22 * 1024 * 1024) + "end");`,
      }),
    );
    await jobs.waitForIdle();
    expect(saved).toEqual(["first"]);
    const standard = await jobs.inspect([ids[0]]);
    const extended = await jobs.inspect([ids[0]], true, "extended");
    for (const result of [standard, extended]) {
      expect(result.text).toContain("/remote/log-0");
      expect(result.text).toContain("first");
      expect(result.text).toContain("end");
    }
    expect(extended.text.length).toBeGreaterThan(standard.text.length);
    expect(saved).toHaveLength(1);
  } finally {
    await jobs.dispose();
  }
});

it("shares a finished job log across concurrent reads only when its output is shortened", async () => {
  const jobs = new CodeJobRegistry();
  const backend = {
    runNodeScript: vi.fn(async () => ({ exitCode: 0, stdout: "/remote/output.txt" })),
    writeFile: vi.fn(async (path) => ({ path })),
  };
  const id = startJob(jobs, {
    backend,
    source: "workflow.js",
    code: `import { printText } from "@tau/core"; printText("x".repeat(60000));`,
  });
  try {
    await jobs.waitForIdle();
    await jobs.inspect([id], false);
    await jobs.inspect([id], true, "extended");
    expect(backend.writeFile).not.toHaveBeenCalled();
    const results = await Promise.all([jobs.inspect([id]), jobs.inspect([id])]);
    for (const result of results) expect(result.text).toContain("/remote/output.txt");
    expect(backend.writeFile).toHaveBeenCalledTimes(1);
  } finally {
    await jobs.dispose();
  }
});

it("releases discarded agents only after their code and subsequently launched Bash jobs finish", async () => {
  const registry = new AgentJobRegistry();
  const jobs = registry.create();
  const ready = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const backend = {
    runBash: vi.fn(async (_command, options) => {
      options.onStarted();
      await finished.promise;
      return { exitCode: 0, aborted: false, closeSignal: null, truncated: false };
    }),
  };
  startJob(jobs.codeJobs, {
    backend,
    source: "inline code",
    api: {
      start: async () => {
        ready.resolve();
        await resume.promise;
        return jobs.bashJobs.start(backend, "work", "/workspace", signal());
      },
    },
    code: "import { start } from 'test'; await start();",
  });
  try {
    await ready.promise;
    jobs.release();
    expect(registry.hasRunning).toBe(true);
    resume.resolve();
    await jobs.codeJobs.waitForIdle();
    expect(registry.agents.size).toBe(1);
    expect(registry.hasRunning).toBe(true);
    finished.resolve();
    await registry.waitForIdle();
    await vi.waitFor(() => expect(registry.agents.size).toBe(0));
  } finally {
    resume.resolve();
    finished.resolve();
    await registry.dispose();
  }
});
