import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadModelResolver } from "../dist/core/models/catalog.js";
import { inspectSessionFiles } from "../dist/core/runtime/runtime_bootstrap.js";
import { createLocalToolExecutionBackend } from "../dist/core/tools/execution_backend.js";
import { spawnWithCapture } from "../dist/core/utils/spawn_capture.js";
import {
  LocalExecutionEnvironment,
  LocalExecutionEnvironmentResolver,
} from "../dist/execution/local_execution_environment.js";

describe("LocalExecutionEnvironment", () => {
  it("captures bash stdout and stderr separately plus interleaved output", async () => {
    const backend = createLocalToolExecutionBackend();

    const result = await backend.runBash(
      "node -e \"process.stdout.write('stdout-line\\\\n'); process.stderr.write('stderr-line\\\\n')\"",
    );

    expect(result.stdout).toBe("stdout-line\n");
    expect(result.stderr).toBe("stderr-line\n");
    expect(result.output).toContain("stdout-line\n");
    expect(result.output).toContain("stderr-line\n");
    expect(result.exitCode).toBe(0);
    expect(result.truncated).toBe(false);
  });

  it("runs Bash syntax through the execution environment login profile", async () => {
    const home = await mkdtemp(join(tmpdir(), "tau-local-bash-home-"));
    const repo = join(home, "repo");
    await mkdir(repo);
    await writeFile(
      join(home, ".bash_profile"),
      [
        "export TAU_LOGIN_PROFILE=loaded",
        "export NO_COLOR=0",
        "export FORCE_COLOR=1",
        "export TERM=xterm-256color",
        "export PAGER=less",
        "",
      ].join("\n"),
      "utf8",
    );
    const bashEnv = join(home, "bash-env");
    await writeFile(bashEnv, "export TAU_BASH_ENV=loaded\n", "utf8");
    const environment = new LocalExecutionEnvironment({
      cwd: repo,
      home,
      env: { BASH_ENV: bashEnv },
      backend: createLocalToolExecutionBackend(),
    });

    try {
      const result = await environment
        .getToolExecutionBackend()
        .runBash(
          'values=(one two); printf "%s|%s|%s|%s|%s|%s|%s|%s" "$TAU_LOGIN_PROFILE" "$TAU_BASH_ENV" "$HOME" "$PWD" "$NO_COLOR" "$FORCE_COLOR" "$TERM" "$PAGER"',
          { env: { HOME: "/tmp/overridden-home" } },
        );

      expect(result.stdout).toBe(`loaded|loaded|${home}|${await realpath(repo)}|1|0|dumb|cat`);
      expect(result.exitCode).toBe(0);

      const explicitColor = await environment
        .getToolExecutionBackend()
        .runBash("FORCE_COLOR=1 node -e 'process.stdout.write(process.env.FORCE_COLOR)'");
      expect(explicitColor.stdout).toBe("1");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("resolves Node helpers from the login profile PATH", async () => {
    const home = await mkdtemp(join(tmpdir(), "tau-local-node-home-"));
    const repo = join(home, "repo");
    const bin = join(home, "bin");
    await mkdir(repo);
    await mkdir(bin);
    await writeFile(join(home, ".bash_profile"), 'export PATH="$HOME/bin:$PATH"\n', "utf8");
    await writeFile(join(bin, "node"), '#!/usr/bin/env bash\nprintf "profile-node"\n', "utf8");
    await chmod(join(bin, "node"), 0o755);
    const environment = new LocalExecutionEnvironment({
      cwd: repo,
      home,
      backend: createLocalToolExecutionBackend(),
    });

    try {
      const result = await environment
        .getToolExecutionBackend()
        .runNodeScript('process.stdout.write("base-node")');

      expect(result.stdout).toBe("profile-node");
      const inspected = await environment.inspectSession({
        includeAgentContext: true,
        modelResolver: loadModelResolver(),
      });
      expect(inspected.promptBootstrap.promptContext.home).toBe(home);
      expect(result.exitCode).toBe(0);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("keeps termination state separate from captured output", async () => {
    const backend = createLocalToolExecutionBackend({
      spawn: async () => ({
        stdout: "partial output\n",
        stderr: "",
        output: "partial output\n",
        exitCode: null,
        captureLimitExceeded: false,
        timedOut: true,
        aborted: false,
        closeSignal: "SIGTERM",
      }),
    });

    await expect(backend.runBash("sleep 10", { timeoutMs: 10 })).resolves.toMatchObject({
      output: "partial output\n",
      stderr: "",
      timedOut: true,
      closeSignal: "SIGTERM",
    });
  });

  it("scopes explicit environment variables without filtering sensitive names", async () => {
    const cwd = process.cwd();
    const environment = new LocalExecutionEnvironment({
      cwd,
      home: process.env.HOME ?? cwd,
      env: {
        GH_CONFIG_DIR: "/srv/cowork/gh",
        SESSION_TOKEN: "session-secret",
      },
      backend: createLocalToolExecutionBackend({
        env: {
          cwd: () => cwd,
          home: () => cwd,
          platform: () => process.platform,
          env: () => ({
            PATH: process.env.PATH,
            HOST_TOKEN: "host-secret",
            VISIBLE_HOST_VALUE: "visible",
          }),
        },
      }),
    });

    const result = await environment
      .getToolExecutionBackend()
      .runBash(
        `node -e 'process.stdout.write([process.env.HOST_TOKEN ?? "unset", process.env.SESSION_TOKEN, process.env.VISIBLE_HOST_VALUE].join("|"))'`,
      );

    expect(result.stdout).toBe("unset|session-secret|visible");
    expect(environment.snapshot()).toEqual({
      kind: "local",
      cwd,
      home: process.env.HOME ?? cwd,
      env: {
        GH_CONFIG_DIR: "/srv/cowork/gh",
        SESSION_TOKEN: "session-secret",
      },
    });
  });

  it("loads prompt context larger than the tool output preview budget", async () => {
    const home = await mkdtemp(join(tmpdir(), "tau-local-env-context-"));
    try {
      const repo = join(home, "repo");
      await mkdir(repo, { recursive: true });
      const largeAgents = `large context marker\n${"x".repeat(1_100_000)}`;
      await writeFile(join(repo, "AGENTS.md"), largeAgents, "utf8");
      const environment = new LocalExecutionEnvironment({
        cwd: repo,
        home,
        backend: createLocalToolExecutionBackend(),
      });

      const runtimeContext = await environment.resolveRuntimeContext({
        cwd: repo,
        includeAgentContext: true,
      });

      expect(runtimeContext.promptBootstrap.promptContext.projectContextBlock).toContain(
        largeAgents,
      );
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("returns the session inspection before the parent closes stdin", async () => {
    const home = await mkdtemp(join(tmpdir(), "tau-local-inspection-"));
    const backend = createLocalToolExecutionBackend({
      spawn: (command, args, options) =>
        spawnWithCapture(command, args, {
          ...options,
          keepStdinOpen: true,
          onSpawn(child) {
            child.stdout.once("data", () => child.stdin.end());
          },
        }),
    });
    try {
      const files = await inspectSessionFiles({
        cwd: home,
        home,
        backend,
        includeAgentContext: true,
      });
      expect(files.promptBootstrap.promptContext.home).toBe(home);
    } finally {
      await backend.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("consumes the prepared inspection only on the first matching creation", async () => {
    const home = await mkdtemp(join(tmpdir(), "tau-local-prepared-"));
    const backend = createLocalToolExecutionBackend();
    try {
      const cwd = join(home, "project");
      await mkdir(join(cwd, ".tau"), { recursive: true });
      const write = async (version) => {
        await writeFile(join(cwd, "AGENTS.md"), version);
        await writeFile(
          join(cwd, ".tau", "config.json"),
          JSON.stringify({ speech: { vocabulary: [version] } }),
        );
      };
      await write("original");
      const files = await inspectSessionFiles({ cwd, home, backend, includeAgentContext: true });
      const resolver = new LocalExecutionEnvironmentResolver({
        home,
        toolBackend: backend,
        initial: { cwd, home, includeAgentContext: true, files },
      });
      const input = { kind: "local", cwd };
      const options = { includeAgentContext: true, modelResolver: loadModelResolver() };
      const first = await resolver.resolve(input);
      const probe = vi.spyOn(backend, "runNodeHelper");
      const before = await first.inspectSession(options);
      expect(probe).not.toHaveBeenCalled();
      expect(before.runtime.config.speechVocabulary).toEqual(["original"]);
      await write("updated");
      for (const environment of [first, await resolver.resolve(input)]) {
        const after = await environment.inspectSession(options);
        expect(after.runtime.config.speechVocabulary).toEqual(["updated"]);
        expect(after.promptBootstrap.promptContext.projectContextBlock).toContain("updated");
      }
    } finally {
      await backend.dispose();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("restores persisted local execution home", async () => {
    const resolver = new LocalExecutionEnvironmentResolver({
      home: "/host/home",
      toolBackend: createLocalToolExecutionBackend(),
    });

    const environment = await resolver.restore({
      kind: "local",
      cwd: "/repo",
      home: "/stored/home",
      env: { GH_CONFIG_DIR: "/stored/gh" },
    });

    expect(environment.snapshot()).toEqual({
      kind: "local",
      cwd: "/repo",
      home: "/stored/home",
      env: { GH_CONFIG_DIR: "/stored/gh" },
    });
  });

  it("loads runtime config through the persisted local execution home", async () => {
    const storedHome = await mkdtemp(join(tmpdir(), "tau-local-env-home-"));
    try {
      const repo = join(storedHome, "repo");
      await mkdir(join(storedHome, ".config", "tau"), { recursive: true });
      await mkdir(join(repo, ".tau", "prompts"), { recursive: true });
      await writeFile(
        join(storedHome, ".config", "tau", "config.json"),
        JSON.stringify({ speech: { vocabulary: ["StoredHome"] } }),
        "utf8",
      );
      const largePrompt = "x".repeat(1_100_000);
      await writeFile(
        join(repo, ".tau", "prompts", "large.md"),
        `---\nlabel: large\n---\n${largePrompt}`,
        "utf8",
      );
      const resolver = new LocalExecutionEnvironmentResolver({
        home: "/host/home",
        toolBackend: createLocalToolExecutionBackend(),
      });

      const environment = await resolver.restore({
        kind: "local",
        cwd: repo,
        home: storedHome,
      });
      const { runtime } = await environment.inspectSession({
        includeAgentContext: true,
        modelResolver: loadModelResolver(),
      });

      expect(runtime.config.speechVocabulary).toEqual(["StoredHome"]);
      expect(runtime.prompts.find((prompt) => prompt.id === "large")?.template).toBe(largePrompt);
    } finally {
      await rm(storedHome, { recursive: true, force: true });
    }
  });
});
