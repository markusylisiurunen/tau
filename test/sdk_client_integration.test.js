import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTauSdkClient, mainAgent } from "@markusylisiurunen/tau/sdk";
import { describe, expect, it, vi } from "vitest";
import { LocalExecutionEnvironment } from "../dist/execution/local_execution_environment.js";
import { createTauSdkClientWithHostConfig } from "../dist/sdk/local_client.js";

const localCreateInput = {
  executionEnvironment: { kind: "local", cwd: process.cwd() },
  attributes: { source: "test" },
};

async function withTempHome(test) {
  const home = await mkdtemp(join(tmpdir(), "tau-sdk-home-"));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    await test(home);
  } finally {
    if (previousHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = previousHome;
    }
    await rm(home, { recursive: true, force: true });
  }
}

describe("sdk client integration", () => {
  it("unloads after a rapid release, reattach, and final release", async () => {
    await withTempHome(async (home) => {
      const client = await createTauSdkClient({ cwd: home, refreshModelCatalog: false });
      const dispose = vi.spyOn(LocalExecutionEnvironment.prototype, "dispose");
      try {
        const session = await client.sessions.create({
          ...localCreateInput,
          executionEnvironment: { kind: "local", cwd: home },
        });
        await session.unobserve();
        const reopened = await client.sessions.observe(session.id);
        await reopened.unobserve();
        await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(1));
      } finally {
        await client.close();
        dispose.mockRestore();
      }
    });
  });

  it("retains and collects sessions through the SDK without observing for cleanup", async () => {
    await withTempHome(async (home) => {
      const client = await createTauSdkClient({ cwd: home, refreshModelCatalog: false });
      try {
        const session = await client.sessions.create({
          ...localCreateInput,
          executionEnvironment: { kind: "local", cwd: home },
        });
        const before = session.state;
        const { retainedUntil } = await client.sessions.setRetention(session.id, 259_200_000);
        expect(retainedUntil).toBeGreaterThan(Date.now());
        await session.unobserve();
        const status = await client.sessions.loadStatus(session.id);
        expect(status).toEqual({
          state: "loaded",
          holds: { clients: 0, retainedUntil, automations: 0, scheduledReminders: 0 },
          work: {
            mainAgent: false,
            subagents: 0,
            backgroundJobs: 0,
            pendingJobOutput: false,
            operations: 0,
          },
        });
        expect(await client.sessions.collect(session.id)).toEqual({ disposed: false, status });
        const observed = await client.sessions.observe(session.id);
        expect(observed.state).toEqual(before);
        await client.sessions.setRetention(session.id, null);
        expect(await client.sessions.collect(session.id)).toMatchObject({
          disposed: false,
          status: { holds: { clients: 1, retainedUntil: null } },
        });
        await observed.unobserve();
        expect(await client.sessions.collect(session.id)).toEqual({ disposed: true });
        expect(await client.sessions.loadStatus(session.id)).toEqual({ state: "unloaded" });
        await expect(client.sessions.setRetention(session.id, 1000)).rejects.toMatchObject({
          code: "not_found",
        });
        expect(await client.sessions.collect(session.id)).toEqual({ disposed: true });
      } finally {
        await client.close();
      }
    });
  });
  it("reloads project integrations and reopens the saved session with its captured instructions", async () => {
    await withTempHome(async (home) => {
      const writeConfig = async (cwd, name) => {
        await mkdir(join(cwd, ".tau"), { recursive: true });
        await writeFile(
          join(cwd, ".tau", "config.json"),
          JSON.stringify({
            mcpServers: { [name]: { type: "stdio", command: "must-not-run" } },
            speech: { vocabulary: [name] },
          }),
        );
      };
      await mkdir(join(home, ".config", "tau"), { recursive: true });
      await writeFile(
        join(home, ".config", "tau", "config.json"),
        JSON.stringify({
          defaultPersona: "gpt-6-luna-coder",
          speech: { vocabulary: ["Personal"] },
          mcpServers: { global: { type: "stdio", command: "must-not-run" } },
        }),
      );
      const startup = join(home, "startup");
      const projectA = join(home, "a");
      const projectB = join(home, "b");
      await writeConfig(startup, "Startup");
      await writeConfig(projectA, "ProjectA");
      await writeConfig(projectB, "ProjectB");
      const client = await createTauSdkClient({ cwd: startup, refreshModelCatalog: false });
      let sessionId;
      let savedPrompt;
      try {
        const a = await client.sessions.create({
          executionEnvironment: { kind: "local", cwd: projectA },
          attributes: { source: "test" },
        });
        const b = await client.sessions.create({
          executionEnvironment: { kind: "local", cwd: projectB },
          attributes: { source: "test" },
        });
        sessionId = a.id;
        expect(a.state.catalog).toMatchObject({
          mcp: { status: "available", servers: ["ProjectA", "global"] },
          speechVocabulary: ["ProjectA", "Personal"],
        });
        expect(b.state.catalog).toMatchObject({
          mcp: { status: "available", servers: ["ProjectB", "global"] },
          speechVocabulary: ["ProjectB", "Personal"],
        });
        await writeConfig(projectA, "Changed");
        const reloaded = await a.reload();
        expect(a.state.catalog).toMatchObject({
          mcp: { status: "available", servers: ["Changed", "global"] },
          speechVocabulary: ["Changed", "Personal"],
        });
        expect(reloaded.warnings).toEqual([]);
        expect(b.state.catalog.speechVocabulary).toEqual(["ProjectB", "Personal"]);
        savedPrompt = mainAgent(a.state).prompt;
      } finally {
        await client.close();
      }
      await writeFile(join(projectA, "AGENTS.md"), "Updated project instructions.");
      const recoveredClient = await createTauSdkClient({
        cwd: startup,
        refreshModelCatalog: false,
      });
      try {
        const recovered = await recoveredClient.sessions.observe(sessionId);
        expect(mainAgent(recovered.state).prompt).toEqual(savedPrompt);
        expect(recovered.state.catalog).toMatchObject({
          mcp: { status: "available", servers: ["Changed", "global"] },
          speechVocabulary: ["Changed", "Personal"],
        });
        await recovered.reload();
        expect(mainAgent(recovered.state).prompt.environment).toContain(
          "Updated project instructions.",
        );
      } finally {
        await recoveredClient.close();
      }
    });
  }, 20000);

  it("keeps the selected prompt file until reload while reading body edits live", async () => {
    await withTempHome(async (home) => {
      const cwd = await mkdtemp(join(tmpdir(), "tau-sdk-project-"));
      const writePrompt = async (dir, text) => {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "review.md"), `---\nlabel: Review\n---\n${text}`);
      };
      const global = join(home, ".config", "tau", "prompts");
      const client = await createTauSdkClient({ cwd, refreshModelCatalog: false });
      try {
        await writePrompt(global, "original");
        const session = await client.sessions.create({
          ...localCreateInput,
          executionEnvironment: { kind: "local", cwd },
        });
        await writePrompt(join(cwd, ".tau", "prompts"), "project");
        await writePrompt(global, "edited");
        await session.setPersona(null);
        expect((await session.resolvePrompt("review")).text).toBe("edited");
        await session.reload();
        expect((await session.resolvePrompt("review")).text).toBe("project");
      } finally {
        await client.close();
        await rm(cwd, { recursive: true, force: true });
      }
    });
  });
  it("applies startup presets atomically and recovers session-owned settings independently", async () => {
    await withTempHome(async (home) => {
      const directory = join(home, ".tau", "personas");
      await mkdir(directory, { recursive: true });
      for (const [id, effort] of [
        ["workspace-test", "medium"],
        ["preset-test", "high"],
      ]) {
        await writeFile(
          join(directory, `${id}.md`),
          `---
id: ${id}
provider: openai
model: gpt-6.2-sol
reasoning: ${effort}
allowedReasoningLevels: [low, medium, high]
---
Test persona ${id}.
`,
        );
      }
      await writeFile(
        join(home, ".tau", "config.json"),
        JSON.stringify({ defaultPersona: "workspace-test:low" }),
      );
      const runtimeOptions = {
        autoCompactDefaults: { thresholdTokens: 128000 },
        initialPersonaSelection: {
          personaId: "preset-test",
          reasoning: "medium",
          autoCompactThresholdTokens: 80000,
        },
      };
      let client = await createTauSdkClientWithHostConfig({ cwd: home }, {}, runtimeOptions);
      try {
        let session = await client.sessions.create({
          executionEnvironment: { kind: "local", cwd: home },
          attributes: { source: "test" },
        });
        const id = session.id;
        expect(mainAgent(session.state).settings).toMatchObject({
          personaId: "preset-test",
          reasoning: "medium",
          autoCompactThresholdTokens: 80000,
        });
        await session.setReasoning("low");
        await session.reload();
        expect(mainAgent(session.state).settings.reasoning).toBe("low");
        const before = session.state;
        await expect(
          session.setPersona("workspace-test", { reasoning: "xhigh" }),
        ).rejects.toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining("xhigh"),
        });
        await expect(session.setPersona("missing", { reasoning: "high" })).rejects.toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining("missing"),
        });
        expect(session.state).toEqual(before);
        await session.setPersona("preset-test");
        expect(mainAgent(session.state).settings).toMatchObject({
          reasoning: "high",
          autoCompactThresholdTokens: null,
        });
        await session.setPersona(null);
        expect(mainAgent(session.state).settings).toMatchObject({
          personaId: "workspace-test",
          reasoning: "low",
        });
        await session.setPersona("preset-test", {
          reasoning: "medium",
          autoCompactThresholdTokens: 90000,
        });
        await session.setReasoning("low");
        const savedPrompt = mainAgent(session.state).prompt;
        await client.close();
        await rm(join(directory, "preset-test.md"));
        client = await createTauSdkClientWithHostConfig(
          { cwd: home },
          {},
          {
            ...runtimeOptions,
            initialPersonaSelection: { personaId: "removed-preset-persona" },
          },
        );
        session = await client.sessions.observe(id);
        expect(mainAgent(session.state).prompt).toEqual(savedPrompt);
        await expect(session.reload()).rejects.toMatchObject({
          message: expect.stringContaining("preset-test"),
        });
        expect(mainAgent(session.state).settings).toMatchObject({
          personaId: "preset-test",
          reasoning: "low",
          autoCompactThresholdTokens: 90000,
        });
        await expect(
          client.sessions.create({
            executionEnvironment: { kind: "local", cwd: home },
            attributes: { source: "test" },
          }),
        ).rejects.toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining("removed-preset-persona"),
        });
      } finally {
        await client.close();
      }
    });
  }, 20000);

  it("can disable its automatic remote catalog refresh", async () => {
    await withTempHome(async (home) => {
      const previousOffline = process.env.TAU_OFFLINE;
      delete process.env.TAU_OFFLINE;
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      try {
        const client = await createTauSdkClient({ cwd: home, refreshModelCatalog: false });
        await client.close();
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
        if (previousOffline === undefined) delete process.env.TAU_OFFLINE;
        else process.env.TAU_OFFLINE = previousOffline;
      }
    });
  });

  it("cancels and awaits its owned remote catalog refresh on close", async () => {
    await withTempHome(async (home) => {
      const previousOffline = process.env.TAU_OFFLINE;
      delete process.env.TAU_OFFLINE;
      let markRequestStarted;
      let abortObserved = false;
      const requestStarted = new Promise((resolve) => {
        markRequestStarted = resolve;
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async (_url, request) =>
            await new Promise((_resolve, reject) => {
              markRequestStarted();
              const onAbort = () => {
                abortObserved = true;
                reject(request.signal.reason);
              };
              if (request.signal.aborted) onAbort();
              else request.signal.addEventListener("abort", onAbort, { once: true });
            }),
        ),
      );

      try {
        const client = await createTauSdkClient({ cwd: home });
        await requestStarted;
        await client.close();
        expect(abortObserved).toBe(true);
      } finally {
        vi.unstubAllGlobals();
        if (previousOffline === undefined) delete process.env.TAU_OFFLINE;
        else process.env.TAU_OFFLINE = previousOffline;
      }
    });
  });
});
