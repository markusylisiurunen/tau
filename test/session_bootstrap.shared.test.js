import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  loadClientConfig,
  loadHostConfig,
  loadSessionConfig,
} from "../dist/core/config/ownership.js";
import { loadRuntimeConfig } from "../dist/core/config/runtime.js";
import { loadModelResolver } from "../dist/core/models/catalog.js";
import { PersonaSelectionError } from "../dist/core/persona_selection.js";
import { resolveSessionBootstrap } from "../dist/host/session_bootstrap.js";

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "tau-session-bootstrap-"));
  const home = join(root, "home");
  const write = (directory, config) => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "config.json"), JSON.stringify(config));
  };
  const deps = (cwd) => ({
    fs: {
      readFile: (path) => readFileSync(path, "utf-8"),
      exists: (path) => existsSync(path),
      listDir: (path) => readdirSync(path),
      stat: (path) => statSync(path),
    },
    env: { getEnv: () => ({}), cwd: () => cwd, home: () => home },
  });
  return { root, home, write, deps, cleanup: () => rmSync(root, { recursive: true }) };
}

const server = (command) => ({ type: "stdio", command });

function writeConflictingProjects(fx) {
  const daemon = join(fx.home, "daemon");
  const project = join(fx.home, "project");
  fx.write(join(fx.home, ".config", "tau"), {
    apiKeys: { openai: "global-key" },
    speech: { vocabulary: ["Personal"], voiceId: "global-voice" },
    mcpServers: { shared: server("global-server") },
    history: { endpoint: "https://history.example.com", apiKey: "history-key" },
  });
  fx.write(join(daemon, ".tau"), {
    speech: { vocabulary: ["Daemon"], voiceId: "daemon-voice" },
    mcpServers: { daemon: server("daemon-server") },
  });
  fx.write(join(project, ".tau"), {
    speech: { vocabulary: ["Project"] },
    mcpServers: { project: server("project-server") },
  });
  return { daemon, project };
}

async function bootstrap(fx, cwd, options = {}) {
  return resolveSessionBootstrap({
    cwd,
    runtime: await loadRuntimeConfig(cwd, fx.deps(cwd), loadModelResolver()),
    hostProviders: { apiKeys: { openai: "host-key" } },
    ...options,
  });
}

describe("config ownership", () => {
  it("gives each process only the settings it owns", () => {
    const fx = createFixture();
    try {
      const { daemon } = writeConflictingProjects(fx);
      const deps = fx.deps(daemon);

      const host = loadHostConfig(daemon, deps);
      expect(Object.keys(host).sort()).toEqual(["apiKeys", "history"]);

      const client = loadClientConfig(daemon, deps);
      expect(client).not.toHaveProperty("mcpServers");
      expect(client).not.toHaveProperty("history");
      expect(client.apiKeys).toEqual({ openai: "global-key" });
      expect(client.speech).toEqual({
        voiceId: "daemon-voice",
        personalVocabulary: ["Personal"],
      });

      const session = loadSessionConfig(daemon, deps);
      expect(session).not.toHaveProperty("apiKeys");
      expect(session).not.toHaveProperty("history");
      expect(session).not.toHaveProperty("speech");
      expect(Object.keys(session.mcpServers).sort()).toEqual(["daemon", "shared"]);
      expect(session.speechVocabulary).toEqual(["Daemon", "Personal"]);
    } finally {
      fx.cleanup();
    }
  });

  it("takes the Ultra app identity from global host config only", async () => {
    const fx = createFixture();
    try {
      const googleAiUltra = {
        clientId: "host-id",
        clientSecret: "host-secret",
        appName: "ExampleApp",
        appVersion: "1.0",
      };
      const project = join(fx.home, "project");
      fx.write(join(fx.home, ".config", "tau"), { googleAiUltra });
      fx.write(join(project, ".tau"), {
        googleAiUltra: { ...googleAiUltra, clientId: "project-id" },
      });
      const deps = fx.deps(project);
      const host = loadHostConfig(project, deps);
      expect(host.googleAiUltra).toEqual(googleAiUltra);
      expect(loadClientConfig(project, deps)).not.toHaveProperty("googleAiUltra");
      expect(loadSessionConfig(project, deps)).not.toHaveProperty("googleAiUltra");
      expect((await bootstrap(fx, project, { hostProviders: host })).config.googleAiUltra).toEqual(
        googleAiUltra,
      );
      expect(
        (await bootstrap(fx, project, { hostProviders: {} })).config.googleAiUltra,
      ).toBeUndefined();
    } finally {
      fx.cleanup();
    }
  });

  it("includes the global level in directories outside home", () => {
    const fx = createFixture();
    try {
      writeConflictingProjects(fx);
      const outside = join(fx.root, "srv");
      fx.write(join(outside, ".tau"), { speech: { vocabulary: ["Outside"] } });
      const deps = fx.deps(outside);

      expect(loadClientConfig(outside, deps).speech.personalVocabulary).toEqual(["Personal"]);
      expect(loadSessionConfig(outside, deps)).toMatchObject({
        mcpServers: {},
        speechVocabulary: ["Outside", "Personal"],
      });
    } finally {
      fx.cleanup();
    }
  });
});

describe("resolveSessionBootstrap", () => {
  it("takes session settings from the session's directory and credentials from the host", async () => {
    const fx = createFixture();
    try {
      const { project } = writeConflictingProjects(fx);
      const { config } = await bootstrap(fx, project);

      expect(Object.keys(config.mcpServers).sort()).toEqual(["project", "shared"]);
      expect(config.speechVocabulary).toEqual(["Project", "Personal"]);
      expect(config.apiKeys).toEqual({ openai: "host-key" });
      expect(config).not.toHaveProperty("history");
    } finally {
      fx.cleanup();
    }
  });

  it("never takes credentials from configuration on the target", async () => {
    const fx = createFixture();
    try {
      const { project } = writeConflictingProjects(fx);
      const { config } = await bootstrap(fx, project, { hostProviders: {} });
      expect(config.apiKeys).toBeUndefined();
      expect(JSON.stringify(config)).not.toContain("global-key");
    } finally {
      fx.cleanup();
    }
  });

  it("applies explicit persona requests and rejects unavailable ones", async () => {
    const fx = createFixture();
    try {
      const { project } = writeConflictingProjects(fx);
      const defaults = await bootstrap(fx, project);
      const other = defaults.personas.find((persona) => persona.id !== defaults.persona.id);

      const requested = await bootstrap(fx, project, {
        personaRequest: { persona: `${other.id}:low`, reasoning: "high" },
      });
      expect(requested.persona.id).toBe(other.id);
      expect(requested.persona.settings.reasoning).toBe("high");

      const selected = await bootstrap(fx, project, {
        personaRequest: {
          selection: { personaId: other.id, autoCompactThresholdTokens: 50_000 },
        },
      });
      expect(selected.persona.id).toBe(other.id);
      expect(selected.initialAutoCompactThresholdTokens).toBe(50_000);

      await expect(
        bootstrap(fx, project, { personaRequest: { persona: "missing-persona" } }),
      ).rejects.toThrow(PersonaSelectionError);
    } finally {
      fx.cleanup();
    }
  });

  it("reopens a captured persona even with no templates and an invalid startup request", async () => {
    const fx = createFixture();
    try {
      const { project } = writeConflictingProjects(fx);
      const defaults = await bootstrap(fx, project);
      const stored = defaults.personas.find((persona) => persona.id !== defaults.persona.id);
      const recovered = await bootstrap(fx, project, {
        runtime: {
          ...(await loadRuntimeConfig(project, fx.deps(project), loadModelResolver())),
          personas: [],
        },
        recoveredPersona: stored,
        personaRequest: {
          selection: { personaId: "missing-persona", autoCompactThresholdTokens: 50_000 },
        },
      });
      expect(recovered.persona).toEqual(stored);
      expect(recovered.initialAutoCompactThresholdTokens).toBeUndefined();
    } finally {
      fx.cleanup();
    }
  });
});
