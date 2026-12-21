import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadModelResolver } from "../dist/core/models/catalog.js";
import { createLocalToolExecutionBackend } from "../dist/core/tools/execution_backend.js";
import { LocalExecutionEnvironment } from "../dist/execution/local_execution_environment.js";

async function withTempHome(test) {
  const home = await mkdtemp(join(tmpdir(), "tau-runtime-config-"));
  try {
    await test(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

describe("runtime config snapshot", () => {
  it("fails explicitly when the execution environment snapshot is truncated", async () => {
    const backend = {
      async runNodeHelper() {
        return {
          stdout: JSON.stringify({
            machine: "machine",
            config: { files: [], unreadableDirs: [] },
            context: { platform: "linux", agentsFiles: [], childAgentsFiles: [] },
          }),
          stderr: "",
          exitCode: 0,
          truncated: true,
          timedOut: false,
          aborted: false,
          closeSignal: null,
        };
      },
    };

    await expect(
      new LocalExecutionEnvironment({ backend, cwd: "/repo", home: "/home/user" }).inspectSession({
        includeAgentContext: true,
        modelResolver: loadModelResolver(),
      }),
    ).rejects.toThrow();
  });

  it("loads project config and content through a tool backend", async () => {
    await withTempHome(async (home) => {
      const repo = join(home, "repo");
      await mkdir(join(repo, ".tau", "personas"), { recursive: true });
      await writeFile(
        join(repo, ".tau", "config.json"),
        JSON.stringify({ defaultPersona: "project-persona:high" }),
        "utf8",
      );
      await writeFile(
        join(repo, ".tau", "personas", "project-persona.md"),
        [
          "---",
          "id: project-persona",
          "label: Project Persona",
          "provider: openai",
          "model: gpt-5.5",
          "---",
          "project system prompt",
        ].join("\n"),
        "utf8",
      );

      const { runtime } = await new LocalExecutionEnvironment({
        backend: createLocalToolExecutionBackend(),
        cwd: repo,
        home,
      }).inspectSession({ includeAgentContext: true, modelResolver: loadModelResolver() });

      expect(runtime.config.defaultPersona).toBe("project-persona:high");
      expect(runtime.personas.find((persona) => persona.id === "project-persona")).toEqual(
        expect.objectContaining({
          label: "Project Persona",
          systemPrompt: "project system prompt",
        }),
      );
    });
  });

  it("warns about unreadable content without treating absent directories as errors", async () => {
    await withTempHome(async (home) => {
      const cwd = join(home, "repo");
      const prompts = join(cwd, ".tau", "prompts");
      const prompt = join(prompts, "review.md");
      const skills = join(cwd, ".tau", "skills");
      await mkdir(prompts, { recursive: true });
      await writeFile(
        join(cwd, ".tau", "config.json"),
        JSON.stringify({ defaultPersona: "gpt-6-luna-coder" }),
      );
      await symlink("missing", prompt);
      await symlink(skills, skills);

      const { runtime } = await new LocalExecutionEnvironment({
        backend: createLocalToolExecutionBackend(),
        cwd,
        home,
      }).inspectSession({ includeAgentContext: true, modelResolver: loadModelResolver() });

      expect(runtime.warnings).toHaveLength(2);
      expect(runtime.warnings).toContainEqual(expect.stringContaining(prompt));
      expect(runtime.warnings).toContainEqual(expect.stringContaining(skills));
    });
  });

  it("keeps host and client settings on the target out of the result", async () => {
    await withTempHome(async (root) => {
      const home = join(root, "personal");
      const repo = join(root, "repo");
      await mkdir(join(home, ".config", "tau"), { recursive: true });
      await mkdir(repo, { recursive: true });
      await writeFile(
        join(home, ".config", "tau", "config.json"),
        JSON.stringify({
          apiKeys: { openai: "target-secret" },
          history: { endpoint: "https://history.example.com", apiKey: "target-secret" },
          flySprites: { token: "target-secret" },
          markdownExport: { url: "https://export.example.com", token: "target-secret" },
          speech: { vocabulary: ["Target"], voiceId: "target-voice" },
        }),
        "utf8",
      );

      const { runtime } = await new LocalExecutionEnvironment({
        backend: createLocalToolExecutionBackend(),
        cwd: repo,
        home,
      }).inspectSession({ includeAgentContext: true, modelResolver: loadModelResolver() });

      expect(Object.keys(runtime).sort()).toEqual([
        "bootstrap",
        "config",
        "personas",
        "prompts",
        "skills",
        "warnings",
      ]);
      expect(Object.keys(runtime.bootstrap)).toEqual(["modelResolver"]);
      expect(runtime.config.speechVocabulary).toEqual(["Target"]);
      expect(JSON.stringify(runtime)).not.toContain("target-secret");
      expect(JSON.stringify(runtime)).not.toContain("target-voice");
    });
  });
});
