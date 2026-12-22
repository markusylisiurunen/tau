import { describe, expect, it } from "vitest";
import {
  allEntries,
  applySessionBatch,
  applySessionProtocolDelta,
  applySessionProtocolSubagentActivitiesMessage,
  createSessionProtocolDeltaMessage,
  createSessionProtocolEphemeralMessage,
  createSessionProtocolErrorResponse,
  createSessionProtocolReadyMessage,
  createSessionProtocolSubagentActivitiesMessage,
  createSessionProtocolSuccessResponse,
  currentEntries,
  durableSessionBatch,
  mainAgent,
  parseSessionProtocolOutgoingLine,
  parseSessionProtocolRequestLine,
  projectSessionProtocolNoticePresentation,
  SESSION_PROTOCOL_ERROR_CODES,
  SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_BYTES,
  SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_DETAILS,
  SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_SUBJECT_BYTES,
  SESSION_PROTOCOL_MAX_SUBAGENT_ASSISTANT_TEXT_BYTES,
  SESSION_PROTOCOL_MAX_SUBAGENT_NOTICE_CONTENT_BYTES,
  SESSION_PROTOCOL_MAX_SUBAGENT_SHORT_TEXT_BYTES,
  SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_DETAILS_BYTES,
  SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_METADATA_BYTES,
  SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_SUBJECT_BYTES,
  SESSION_PROTOCOL_METHODS,
  SESSION_PROTOCOL_VERSION,
  sessionProtocolSnapshotSchema,
  storedSessionBatchSchema,
  validateSessionProtocolParams,
  validateSessionProtocolResult,
  workerRuns,
} from "../dist/protocol/session_protocol.js";
import {
  createProtocolConfig,
  createProtocolExecResult,
  createProtocolImage,
  createProtocolSession,
  createProtocolSnapshot,
} from "./helpers/session_protocol_fixtures.js";

function delta(snapshot, ...events) {
  return createSessionProtocolDeltaMessage({
    sessionId: snapshot.sessionId,
    fromRevision: snapshot.revision,
    toRevision: snapshot.revision + 1,
    events: events.map((event) => ({
      agentId: snapshot.sessionId,
      timestamp: snapshot.revision + 1,
      ...event,
    })),
  });
}
function apply(snapshot, ...events) {
  return applySessionProtocolDelta(snapshot, delta(snapshot, ...events));
}
const text = (value) => [{ type: "text", text: value }];
const metadata = {
  role: "assistant",
  api: "openai-responses",
  provider: "openai",
  model: "gpt-5.5",
  timestamp: 1,
  stopReason: "stop",
  usage: {
    input: 7,
    output: 2,
    cacheRead: 3,
    cacheWrite: 1,
    totalTokens: 13,
    cost: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, total: 1 },
  },
};

describe("session_protocol", () => {
  it("validates bounded retention and non-loading collection", () => {
    for (const durationMs of [null, 1, 259_200_000, 2_147_483_647]) {
      expect(
        validateSessionProtocolParams("session.setRetention", { sessionId: "s", durationMs }).ok,
      ).toBe(true);
    }
    for (const durationMs of [undefined, 0, -1, 1.5, 2_147_483_648, Infinity, "1000"]) {
      expect(
        validateSessionProtocolParams("session.setRetention", { sessionId: "s", durationMs }).ok,
      ).toBe(false);
    }
    expect(
      validateSessionProtocolParams("session.setRetention", {
        sessionId: "s",
        durationMs: null,
        extra: true,
      }).ok,
    ).toBe(true);
    expect(validateSessionProtocolParams("session.collect", { sessionId: "s" }).ok).toBe(true);
    expect(validateSessionProtocolParams("session.collect", { sessionId: "" }).ok).toBe(false);
    expect(validateSessionProtocolParams("session.loadStatus", { sessionId: "" }).ok).toBe(false);
    expect(validateSessionProtocolResult("session.loadStatus", { state: "loaded" }).ok).toBe(false);
    expect(validateSessionProtocolResult("session.collect", { disposed: true }).ok).toBe(true);
    expect(validateSessionProtocolResult("session.collect", { disposed: false }).ok).toBe(false);
    expect(
      validateSessionProtocolResult("session.collect", {
        disposed: false,
        status: { state: "unloaded" },
      }).ok,
    ).toBe(false);
    expect(validateSessionProtocolResult("session.collect", { disposed: "true" }).ok).toBe(false);
    expect(validateSessionProtocolResult("session.setRetention", { retainedUntil: null }).ok).toBe(
      true,
    );
    expect(validateSessionProtocolResult("session.setRetention", { retainedUntil: -1 }).ok).toBe(
      false,
    );
  });
  it("validates atomic persona applications and workspace selection", () => {
    for (const selection of [
      { personaId: null },
      { personaId: "chat" },
      { personaId: "chat", reasoning: "high", autoCompactThresholdTokens: 80000 },
    ]) {
      const params = { sessionId: "s", ...selection };
      expect(validateSessionProtocolParams("session.setPersona", params)).toEqual({
        ok: true,
        value: params,
      });
    }
    for (const selection of [
      { personaId: null, reasoning: "high" },
      { personaId: null, autoCompactThresholdTokens: 80000 },
      { personaId: "chat", reasoning: "invalid" },
      { personaId: "chat", autoCompactThresholdTokens: 49999 },
      { personaId: "chat", autoCompactThresholdTokens: Number.MAX_SAFE_INTEGER + 1 },
      { personaId: "chat", autoCompactThresholdTokens: null },
      { personaId: "chat", unexpected: true },
    ]) {
      expect(
        validateSessionProtocolParams("session.setPersona", { sessionId: "s", ...selection }).ok,
      ).toBe(false);
    }
  });

  it("reserves creation attribute capacity and bounds target paths", () => {
    for (const kind of ["local", "fly-sprite"]) {
      for (const count of [30, 31, 32, 33]) {
        for (const overrides of [
          {},
          { machine: "client" },
          { cwd: "/client" },
          { machine: "client", cwd: "/client" },
        ]) {
          const result = validateSessionProtocolParams("session.create", {
            executionEnvironment: { kind, spriteName: "sprite", cwd: "/repo" },
            attributes: {
              ...Object.fromEntries(Array.from({ length: count }, (_, i) => [`key${i}`, "value"])),
              ...overrides,
            },
          });
          expect(result.ok).toBe(count === 30);
          if (!result.ok) expect(result.error.code).toBe("invalid_params");
        }
      }
      for (const length of [1024, 1025]) {
        const result = validateSessionProtocolParams("session.create", {
          executionEnvironment: { kind, spriteName: "sprite", cwd: `/${"a".repeat(length - 1)}` },
          attributes: {},
        });
        expect(result.ok).toBe(length === 1024);
        if (!result.ok) expect(result.error.code).toBe("invalid_params");
      }
    }
  });

  it("validates auto-compaction thresholds for creation and mutation", () => {
    for (const thresholdTokens of [null, 50000, 100000, Number.MAX_SAFE_INTEGER]) {
      expect(
        validateSessionProtocolParams("session.setAutoCompactThreshold", {
          sessionId: "s",
          thresholdTokens,
        }).ok,
      ).toBe(true);
      expect(
        validateSessionProtocolParams("session.create", {
          executionEnvironment: { kind: "local", cwd: "/repo" },
          attributes: {},
          autoCompactThresholdTokens: thresholdTokens,
        }).ok,
      ).toBe(true);
    }
    for (const thresholdTokens of [
      49999,
      -1,
      50000.5,
      "50k",
      Number.MAX_SAFE_INTEGER + 1,
      Infinity,
      undefined,
    ]) {
      expect(
        validateSessionProtocolParams("session.setAutoCompactThreshold", {
          sessionId: "s",
          thresholdTokens,
        }).ok,
      ).toBe(false);
      if (thresholdTokens !== undefined)
        expect(
          validateSessionProtocolParams("session.create", {
            executionEnvironment: { kind: "local", cwd: "/repo" },
            attributes: {},
            autoCompactThresholdTokens: thresholdTokens,
          }).ok,
        ).toBe(false);
    }
  });

  it("preserves bounded client-tool images and rejects invalid image output", () => {
    const image = createProtocolImage();
    const params = {
      sessionId: "session-1",
      callId: "call-1",
      ok: true,
      content: [{ type: "text", text: "before" }, image, { type: "text", text: "after" }],
    };
    expect(validateSessionProtocolParams("session.clientTool.result", params)).toEqual({
      ok: true,
      value: params,
    });
    expect(
      validateSessionProtocolParams("session.clientTool.result", {
        ...params,
        content: Array(16).fill(image),
      }).ok,
    ).toBe(true);
    for (const images of [
      Array(1025).fill({ type: "text", text: "" }),
      Array(17).fill(image),
      [createProtocolImage({ data: "invalid" })],
      [createProtocolImage({ mimeType: "image/gif" })],
      [createProtocolImage({ data: Buffer.alloc(3.5 * 1024 * 1024 + 1).toString("base64") })],
    ]) {
      expect(
        validateSessionProtocolParams("session.clientTool.result", { ...params, content: images })
          .ok,
      ).toBe(false);
    }
    expect(
      validateSessionProtocolParams("session.clientTool.result", {
        ...params,
        ok: false,
        error: "failed",
      }),
    ).toEqual({
      ok: true,
      value: { sessionId: "session-1", callId: "call-1", ok: false, error: "failed" },
    });
  });

  it("round-trips sampled assistant messages into later sampling contexts", () => {
    const sampledMessage = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "Classifying the request..." },
        { type: "text", text: "authentication" },
        {
          type: "toolCall",
          id: "malformed-call",
          name: "lookup_ticket",
          arguments: {},
          argumentsError: "Invalid JSON",
          namespace: "tickets",
          thoughtSignature: "opaque",
        },
      ],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-6.2-sol",
      responseModel: "gpt-6.2-sol-2026-07-01",
      responseId: "response-1",
      providerThinkingLevel: "high",
      thinkingLevel: "high",
      rawStopReason: "end_turn",
      endTurn: true,
      durationMs: 147,
      providerExtension: { nested: [{ kind: "extra" }] },
      diagnostics: [
        {
          type: "provider-retry",
          timestamp: 1,
          error: { name: "Error", message: "retryable", code: 429 },
          details: { attempt: 1 },
          providerState: { wait: 1 },
        },
      ],
      stopReason: "stop",
      usage: {
        input: 42,
        output: 9,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite1h: 0,
        reasoning: 3,
        totalTokens: 51,
        cost: {
          input: 0.0001,
          output: 0.0002,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0.0003,
          totalFromProvider: true,
          extraCost: { amount: 1 },
        },
      },
      timestamp: 1,
    };

    expect(validateSessionProtocolResult("session.sample", { message: sampledMessage })).toEqual({
      ok: true,
      value: { message: sampledMessage },
    });

    expect(
      validateSessionProtocolParams("session.sample", {
        sessionId: "session-1",
        context: {
          systemPrompt: "Classify support tickets.",
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: "I cannot log in" }],
              timestamp: 0,
            },
            sampledMessage,
          ],
          tools: [
            {
              name: "lookup_ticket",
              description: "Look up a ticket.",
              parameters: { type: "object", properties: {} },
            },
          ],
        },
        options: { reasoning: "low", maxTokens: 500, temperature: 0 },
      }),
    ).toEqual({
      ok: true,
      value: {
        sessionId: "session-1",
        context: {
          systemPrompt: "Classify support tickets.",
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: "I cannot log in" }],
              timestamp: 0,
            },
            sampledMessage,
          ],
          tools: [
            {
              name: "lookup_ticket",
              description: "Look up a ticket.",
              parameters: { type: "object", properties: {} },
            },
          ],
        },
        options: { reasoning: "low", maxTokens: 500 },
      },
    });

    expect(
      validateSessionProtocolParams("session.sample", {
        sessionId: "session-1",
        context: { systemPrompt: "system", messages: [] },
        options: { maxTokens: 0 },
      }),
    ).toEqual({
      ok: false,
      error: expect.objectContaining({ code: SESSION_PROTOCOL_ERROR_CODES.invalidParams }),
    });
    expect(
      validateSessionProtocolResult("session.sample", {
        message: { role: "assistant", content: [] },
      }),
    ).toEqual({
      ok: false,
      error: expect.objectContaining({ code: SESSION_PROTOCOL_ERROR_CODES.invalidRequest }),
    });
    expect(
      validateSessionProtocolResult("session.sample", {
        message: { ...sampledMessage, diagnostics: [{}] },
      }),
    ).toEqual({
      ok: false,
      error: expect.objectContaining({ code: SESSION_PROTOCOL_ERROR_CODES.invalidRequest }),
    });
  });

  it("returns structured parse and validation errors", () => {
    const malformed = parseSessionProtocolRequestLine("{not-json}");
    expect(malformed.ok).toBe(false);
    expect(malformed.error.code).toBe(SESSION_PROTOCOL_ERROR_CODES.parseError);

    const unknownMethod = parseSessionProtocolRequestLine(
      JSON.stringify({
        version: SESSION_PROTOCOL_VERSION,
        type: "request",
        id: "req-unknown",
        method: "session.unknown",
        params: {},
      }),
    );
    expect(unknownMethod).toEqual({
      ok: false,
      id: "req-unknown",
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.methodNotFound,
      }),
    });

    const emptyId = parseSessionProtocolRequestLine(
      JSON.stringify({
        version: SESSION_PROTOCOL_VERSION,
        type: "request",
        id: "",
        method: "session.snapshot",
        params: { sessionId: "session-1" },
      }),
    );
    expect(emptyId).toEqual({
      ok: false,
      id: null,
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
      }),
    });

    const invalidSend = parseSessionProtocolRequestLine(
      JSON.stringify({
        version: SESSION_PROTOCOL_VERSION,
        type: "request",
        id: "req-invalid-send",
        method: "session.send",
        params: { sessionId: "session-1", text: 123, mode: "steer" },
      }),
    );
    expect(invalidSend).toEqual({
      ok: false,
      id: "req-invalid-send",
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.invalidParams,
      }),
    });

    const requestWithUnsupportedFields = parseSessionProtocolRequestLine(
      JSON.stringify({
        version: SESSION_PROTOCOL_VERSION,
        type: "request",
        id: "req-unsupported",
        method: "session.send",
        params: { sessionId: "session-1", text: "hello", mode: "steer" },
        legacy: true,
      }),
    );
    expect(requestWithUnsupportedFields).toEqual({
      ok: true,
      request: {
        version: SESSION_PROTOCOL_VERSION,
        type: "request",
        id: "req-unsupported",
        method: "session.send",
        params: { sessionId: "session-1", text: "hello", mode: "steer" },
      },
    });

    const requestWithoutParams = parseSessionProtocolRequestLine(
      JSON.stringify({
        version: SESSION_PROTOCOL_VERSION,
        type: "request",
        id: "req-without-params",
        method: "session.snapshot",
      }),
    );
    expect(requestWithoutParams).toEqual({
      ok: false,
      id: "req-without-params",
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
        message: "request.params is required",
      }),
    });
  });

  it("returns structured parse errors for malformed outgoing messages", () => {
    const malformed = parseSessionProtocolOutgoingLine("{bad-json}");
    expect(malformed).toEqual({
      ok: false,
      reason: "parse_error",
      messageType: null,
      id: null,
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.parseError,
      }),
    });

    const badVersion = parseSessionProtocolOutgoingLine(
      JSON.stringify({
        version: 99,
        type: "ready",
        methods: [...SESSION_PROTOCOL_METHODS],
      }),
    );
    expect(badVersion).toEqual({
      ok: false,
      reason: "unsupported_version",
      messageType: null,
      id: null,
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
        message: "unsupported session protocol version: 99",
      }),
    });

    const duplicateReadyMethods = parseSessionProtocolOutgoingLine(
      JSON.stringify({
        version: SESSION_PROTOCOL_VERSION,
        type: "ready",
        methods: [SESSION_PROTOCOL_METHODS[0], SESSION_PROTOCOL_METHODS[0]],
      }),
    );
    expect(duplicateReadyMethods).toEqual({
      ok: false,
      reason: "invalid_payload",
      messageType: "ready",
      id: null,
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
        message: expect.stringContaining("duplicate session protocol method"),
      }),
    });

    const malformedResponse = parseSessionProtocolOutgoingLine(
      JSON.stringify({
        version: SESSION_PROTOCOL_VERSION,
        type: "response",
        id: "req-9",
        ok: false,
        error: { code: "not-a-code", message: 123 },
      }),
    );
    expect(malformedResponse).toEqual({
      ok: false,
      reason: "invalid_payload",
      messageType: "response",
      id: "req-9",
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
      }),
    });

    const responseWithEmptyId = parseSessionProtocolOutgoingLine(
      JSON.stringify({
        version: SESSION_PROTOCOL_VERSION,
        type: "response",
        id: "",
        ok: true,
        result: {},
      }),
    );
    expect(responseWithEmptyId).toEqual({
      ok: false,
      reason: "response_invalid_id",
      messageType: "response",
      id: null,
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
      }),
    });

    const responseWithUnsupportedFields = parseSessionProtocolOutgoingLine(
      JSON.stringify({
        version: SESSION_PROTOCOL_VERSION,
        type: "response",
        id: "req-10",
        ok: true,
        result: { shutdown: true },
        error: {
          code: SESSION_PROTOCOL_ERROR_CODES.internalError,
          message: "should not be here",
        },
      }),
    );
    expect(responseWithUnsupportedFields).toEqual({
      ok: true,
      message: {
        version: SESSION_PROTOCOL_VERSION,
        type: "response",
        id: "req-10",
        ok: true,
        result: { shutdown: true },
      },
    });

    const oldEventEnvelope = parseSessionProtocolOutgoingLine(
      JSON.stringify({
        version: SESSION_PROTOCOL_VERSION,
        type: "event",
        sessionId: "session-1",
        sessionRevision: 1,
        event: { type: "notice", severity: "info", text: "ok" },
        extra: "not canonical",
      }),
    );
    expect(oldEventEnvelope).toEqual({
      ok: false,
      reason: "unsupported_message_type",
      messageType: null,
      id: null,
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
        message: "unsupported session protocol message type: event",
      }),
    });
  });

  it.each([null, -1])("validates client tool deadline %s in definitions and calls", (timeout) => {
    const valid = timeout === null;
    expect(
      validateSessionProtocolParams("initialize", {
        client: {
          name: "test",
          version: "1",
          tools: [
            {
              name: "review",
              description: "Review",
              parameters: {},
              executionTimeoutMs: timeout,
            },
          ],
        },
      }).ok,
    ).toBe(valid);
    const parsed = parseSessionProtocolOutgoingLine(
      JSON.stringify({
        version: SESSION_PROTOCOL_VERSION,
        type: "session.clientTool.call",
        sessionId: "session-1",
        agentId: "main",
        callId: "call-1",
        toolName: "review",
        arguments: {},
        ackDeadlineMs: 5000,
        executionDeadlineMs: timeout,
      }),
    );
    expect(parsed.ok).toBe(valid);
    if (valid) expect(parsed.message.executionDeadlineMs).toBe(timeout);
  });

  it("validates per-method params", () => {
    for (const [method, value] of [
      [
        "initialize",
        {
          client: { name: "tau-sdk", version: "1" },
        },
      ],
      [
        "initialize",
        {
          client: {
            name: "tau-sdk",
            version: "1",
            tools: [
              {
                name: "local_picker",
                description: "Pick a local item.",
                parameters: { type: "object", properties: {}, additionalProperties: false },
                executionTimeoutMs: 60_000,
              },
            ],
          },
        },
      ],
      [
        "session.interrupt",
        {
          sessionId: "session-1",
        },
      ],
      [
        "session.create",
        {
          executionEnvironment: {
            kind: "local",
            cwd: "/repo",
            env: { GH_CONFIG_DIR: "/srv/cowork/gh" },
          },
          attributes: { source: "test" },
          personaId: "coder",
          reasoning: "high",
        },
      ],
      [
        "session.create",
        {
          executionEnvironment: {
            kind: "fly-sprite",
            spriteName: "sprite-1",
            cwd: "/home/sprite/repo",
          },
          attributes: { source: "test" },
        },
      ],
      ["session.list", {}],
      [
        "session.observe",
        {
          sessionId: "session-1",
        },
      ],
      [
        "session.reload",
        {
          sessionId: "session-1",
        },
      ],
      [
        "session.retry",
        {
          sessionId: "session-1",
        },
      ],
      [
        "session.autocompletePaths",
        {
          sessionId: "session-1",
          query: "src",
          limit: 25,
        },
      ],
      [
        "session.exec",
        {
          sessionId: "session-1",
          execId: "exec-1",
          command: "pwd",
        },
      ],
      [
        "session.exec",
        {
          sessionId: "session-1",
          execId: "exec-1",
          command: "git diff",
          args: ["one", "two"],
          env: { GIT_OPTIONAL_LOCKS: "0" },
          stdinBase64: Buffer.from("input").toString("base64"),
          cwd: "/repo",
          timeoutMs: 30000,
          maxCaptureBytes: 2097152,
        },
      ],
      [
        "session.cancelExec",
        {
          sessionId: "session-1",
          execId: "exec-1",
        },
      ],
      [
        "session.setReasoning",
        {
          sessionId: "session-1",
          reasoning: "max",
        },
      ],
      [
        "session.interruptSubagent",
        {
          sessionId: "session-1",
          subagentId: "subagent-1",
        },
      ],
      [
        "session.ephemeral.create",
        {
          sessionId: "session-1",
          instructions: "review this",
          reasoning: "xhigh",
        },
      ],
      [
        "session.ephemeral.submit",
        {
          sessionId: "session-1",
          contextId: "ephemeral-1",
          threadId: "thread-1",
          message: "review this",
          reasoning: "low",
        },
      ],
      [
        "session.ephemeral.close",
        {
          sessionId: "session-1",
          contextId: "ephemeral-1",
        },
      ],
    ]) {
      const expected = structuredClone(value);
      expect(validateSessionProtocolParams(method, value), method).toEqual({
        ok: true,
        value: expected,
      });
    }

    const invalidInitialize = validateSessionProtocolParams("initialize", {});
    expect(invalidInitialize).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.invalidParams,
      }),
    });

    expect(
      validateSessionProtocolParams("session.create", {
        executionEnvironment: { kind: "local", cwd: "/repo", env: { HOME: "/tmp" } },
      }),
    ).toEqual({
      ok: false,
      error: {
        code: "invalid_params",
        message:
          "session.create params.executionEnvironment.env must use valid environment variable names and string values without null bytes and cannot override HOME",
      },
    });
    expect(validateSessionProtocolParams("session.create", {})).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.invalidParams,
        message: "session.create params.executionEnvironment must be an object",
      }),
    });

    expect(
      validateSessionProtocolParams("session.exec", {
        sessionId: "session-1",
        execId: "exec-1",
        command: "git diff",
        maxCaptureBytes: 24 * 1024 * 1024 + 1,
      }),
    ).toEqual({
      ok: false,
      error: {
        code: "invalid_params",
        message:
          "session.exec params.maxCaptureBytes must be a positive integer no greater than 25165824 when provided",
      },
    });
    for (const [params, message] of [
      [
        { sessionId: "session-1", execId: "exec-1", command: "printf \0" },
        "session.exec params.command must be a non-empty string without null bytes",
      ],
      [
        { sessionId: "session-1", execId: "exec-1", command: "printf", args: ["a\0b"] },
        "session.exec params.args must be an array of strings without null bytes when provided",
      ],
      [
        { sessionId: "session-1", execId: "exec-1", command: "pwd", env: { HOME: "/tmp" } },
        "session.exec params.env must use valid environment variable names and string values without null bytes and cannot override HOME",
      ],
      [
        { sessionId: "session-1", execId: "exec-1", command: "pwd", cwd: "/repo\0bad" },
        "session.exec params.cwd must be a non-empty string without null bytes when provided",
      ],
    ]) {
      expect(validateSessionProtocolParams("session.exec", params)).toEqual({
        ok: false,
        error: { code: "invalid_params", message },
      });
    }

    for (const mode of ["steer", "queue", "record"]) {
      const params = { sessionId: "session-1", text: "review", mode, clientKey: "job-1" };
      expect(validateSessionProtocolParams("session.send", params)).toEqual({
        ok: true,
        value: params,
      });
    }
    for (const invalid of [
      { text: "   " },
      { clientKey: "   " },
      { mode: "unknown" },
      { mode: undefined },
    ]) {
      expect(
        validateSessionProtocolParams("session.send", {
          sessionId: "session-1",
          mode: "steer",
          text: "review",
          ...invalid,
        }),
      ).toMatchObject({ ok: false, error: { code: SESSION_PROTOCOL_ERROR_CODES.invalidParams } });
    }

    for (const workingDirectory of ["", "   ", 42, null]) {
      expect(
        validateSessionProtocolParams("session.ephemeral.create", {
          sessionId: "session-1",
          instructions: "review this",
          workingDirectory,
        }),
      ).toMatchObject({
        ok: false,
        error: { code: SESSION_PROTOCOL_ERROR_CODES.invalidParams },
      });
    }

    expect(
      validateSessionProtocolParams("session.ephemeral.create", {
        sessionId: "session-1",
        instructions: "review this",
        reasoning: "extreme",
      }),
    ).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.invalidParams,
        message:
          "session.ephemeral.create params.reasoning must be one of none, minimal, low, medium, high, xhigh, or max when provided",
      }),
    });

    expect(
      validateSessionProtocolParams("session.ephemeral.submit", {
        sessionId: "session-1",
        contextId: "ephemeral-1",
        threadId: "thread-1",
        forkFromThreadId: "",
        message: "review this",
      }),
    ).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.invalidParams,
        message:
          "session.ephemeral.submit params.forkFromThreadId must be a non-empty string when provided",
      }),
    });

    expect(
      validateSessionProtocolParams("session.ephemeral.submit", {
        sessionId: "session-1",
        contextId: "ephemeral-1",
        threadId: "thread-1",
        message: "review this",
        reasoning: "extreme",
      }),
    ).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.invalidParams,
        message:
          "session.ephemeral.submit params.reasoning must be one of none, minimal, low, medium, high, xhigh, or max when provided",
      }),
    });
  });

  it("validates optional client tool presentation overrides", () => {
    const presentation = {
      subject: "choice a",
      subjectWrap: "character",
      details: [{ text: "preparing choice", wrap: "word" }],
      metadata: ["local"],
    };
    expect(
      validateSessionProtocolParams("session.clientTool.ack", {
        sessionId: "session-1",
        callId: "call-1",
      }),
    ).toEqual({
      ok: true,
      value: {
        sessionId: "session-1",
        callId: "call-1",
      },
    });
    expect(
      validateSessionProtocolParams("session.clientTool.ack", {
        sessionId: "session-1",
        callId: "call-1",
        presentation,
      }),
    ).toEqual({
      ok: true,
      value: {
        sessionId: "session-1",
        callId: "call-1",
        presentation,
      },
    });
    expect(
      validateSessionProtocolParams("session.clientTool.result", {
        sessionId: "session-1",
        callId: "call-1",
        ok: true,
        content: [{ type: "text", text: "picked" }],
        presentation: { details: [], metadata: [] },
      }),
    ).toEqual({
      ok: true,
      value: {
        sessionId: "session-1",
        callId: "call-1",
        ok: true,
        content: [{ type: "text", text: "picked" }],
        presentation: { details: [], metadata: [] },
      },
    });

    const maximumDetailPresentation = {
      details: Array.from(
        { length: SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_DETAILS },
        () => ({ text: "x".repeat(1000) }),
      ),
    };
    expect(
      Buffer.byteLength(JSON.stringify(maximumDetailPresentation), "utf8"),
    ).toBeLessThanOrEqual(SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_BYTES);
    expect(
      validateSessionProtocolParams("session.clientTool.ack", {
        sessionId: "session-1",
        callId: "call-1",
        presentation: maximumDetailPresentation,
      }),
    ).toEqual({
      ok: true,
      value: {
        sessionId: "session-1",
        callId: "call-1",
        presentation: maximumDetailPresentation,
      },
    });

    expect(
      validateSessionProtocolParams("session.clientTool.ack", {
        sessionId: "session-1",
        callId: "call-1",
        presentation: {
          ...presentation,
          subject: "x".repeat(SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_SUBJECT_BYTES + 1),
        },
      }),
    ).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.invalidParams,
      }),
    });
    expect(
      validateSessionProtocolParams("session.clientTool.ack", {
        sessionId: "session-1",
        callId: "call-1",
        presentation: {
          ...presentation,
          details: Array.from(
            { length: SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_DETAILS + 1 },
            () => ({ text: "x", wrap: "word" }),
          ),
        },
      }),
    ).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.invalidParams,
      }),
    });
    expect(
      validateSessionProtocolParams("session.clientTool.ack", {
        sessionId: "session-1",
        callId: "call-1",
        presentation: {
          ...presentation,
          details: Array.from({ length: 5 }, () => ({
            text: "x".repeat(SESSION_PROTOCOL_MAX_CLIENT_TOOL_PRESENTATION_BYTES / 4),
            wrap: "word",
          })),
        },
      }),
    ).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.invalidParams,
      }),
    });
  });

  it("validates per-method results", () => {
    expect(
      validateSessionProtocolResult("initialize", {
        protocolVersion: SESSION_PROTOCOL_VERSION,
        methods: [SESSION_PROTOCOL_METHODS[0], SESSION_PROTOCOL_METHODS[0]],
        alreadyInitialized: false,
      }),
    ).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
        message: expect.stringContaining("duplicate session protocol method"),
      }),
    });

    const snapshot = createProtocolSnapshot();
    expect(validateSessionProtocolResult("session.observe", snapshot).ok).toBe(false);
    const flySnapshot = createProtocolSnapshot({
      executionEnvironment: {
        kind: "fly-sprite",
        spriteName: "sprite-1",
        cwd: "/home/sprite/repo",
        home: "/home/sprite",
      },
    });
    for (const [method, value] of [
      ["session.create", { sessionId: "session-1" }],
      [
        "session.observe",
        {
          snapshot,
          subagentActivities: { revision: 1, agents: {} },
        },
      ],
      ["session.retry", {}],
      ["session.exec", createProtocolExecResult({ command: "pwd" })],
      ["session.cancelExec", { cancelled: true }],
      [
        "session.autocompletePaths",
        {
          paths: ["src/main.ts", "src/tui/"],
        },
      ],
      [
        "session.setReasoning",
        {
          revision: 2,
          settings: {
            ...mainAgent(snapshot).settings,
            personaId: "default",
            reasoning: "high",
          },
        },
      ],
      ["session.snapshot", snapshot],
      [
        "session.interruptSubagent",
        {
          found: true,
        },
      ],
      [
        "session.ephemeral.create",
        {
          contextId: "ephemeral-1",
        },
      ],
      [
        "session.ephemeral.submit",
        {
          threadId: "thread-1",
          response: "looks good",
        },
      ],
      [
        "session.ephemeral.close",
        {
          closed: true,
        },
      ],
      [
        "session.exec",
        {
          output: "diff",
          stdout: "diff",
          stderr: "",
          exitCode: 0,
          truncated: false,
          timedOut: false,
          aborted: false,
          closeSignal: null,
        },
      ],
      ["session.send", { messageId: "history-1" }],
      ["session.compact", { revision: 2 }],
      ["session.setPersona", { revision: 3 }],
      [
        "session.reload",
        {
          revision: snapshot.revision,
          warnings: ["config warning"],
          counts: { personas: 1, prompts: 1, skills: 0 },
        },
      ],
      ["session.snapshot", flySnapshot],
    ]) {
      const expected = structuredClone(value);
      expect(validateSessionProtocolResult(method, value), method).toEqual({
        ok: true,
        value: expected,
      });
    }
  });

  it("captures Pi model fields without request headers and rejects unknown Tau configuration", () => {
    const config = createProtocolConfig();
    config.model.headers = { authorization: "private" };
    config.model.cost.tiers = [
      {
        inputTokensAbove: 272000,
        input: 2,
        output: 9,
        cacheRead: 0.2,
        cacheWrite: 2.5,
        extension: { id: 123 },
      },
    ];
    config.model.thinkingLevelMap = { xhigh: "xhigh", max: "max" };
    config.model.samplingParams = { nested: { preserved: true } };
    const { header, batch, snapshot } = createProtocolSession({ config });
    const { headers: _, ...expected } = config.model;
    expect(mainAgent(snapshot).model).toEqual(expected);
    expect(JSON.stringify(batch)).not.toContain("private");
    expect(
      applySessionBatch(header, storedSessionBatchSchema.parse(JSON.parse(JSON.stringify(batch)))),
    ).toEqual(snapshot);
    expect(() =>
      applySessionBatch(header, { ...batch, events: batch.events.slice(0, 1) }),
    ).toThrow();
    expect(() => applySessionBatch(header, { ...batch, toRevision: 2 })).toThrow();
    expect(() => applySessionBatch({ ...header, sessionId: "other" }, batch)).toThrow();
    expect(() => createProtocolSession({ config: { ...config, headers: {} } })).toThrow();
    const changed = delta(snapshot, { type: "model.changed", model: config.model });
    expect(changed.events[0].model).toEqual(expected);
    const response = createSessionProtocolSuccessResponse("id", "session.snapshot", snapshot);
    expect(response.result).toEqual(snapshot);
    expect(
      validateSessionProtocolResult("session.snapshot", { ...snapshot, runtimeConfig: {} }).ok,
    ).toBe(false);
    expect(() =>
      delta(snapshot, {
        type: "input.accepted",
        messageId: "u",
        mode: "steer",
        content: [createProtocolImage()],
      }),
    ).toThrow();
  });

  it("keeps intermediate Pi instructions and unprocessed input across windows", () => {
    const system = {
      role: "system",
      timestamp: 1,
      content: text("instruction"),
      sections: { extra: "more" },
      toolsRemoved: [{ name: "lookup" }],
    };
    const initial = apply(
      createProtocolSnapshot(),
      { type: "system.recorded", messageId: "instruction", message: system },
      { type: "input.accepted", mode: "steer", messageId: "u0", content: text("start") },
      { type: "agent.started" },
      { type: "input.recorded", messageId: "u0" },
      { type: "assistant.started", messageId: "a0" },
      { type: "assistant.completed", messageId: "a0", metadata, content: text("ready") },
      { type: "agent.idle", reason: { status: "completed" } },
      { type: "input.accepted", mode: "steer", messageId: "u1", content: text("ask") },
      { type: "agent.started" },
      { type: "input.recorded", messageId: "u1" },
      { type: "assistant.started", messageId: "a2" },
      { type: "assistant.completed", messageId: "a2", metadata, content: text("done") },
      { type: "agent.idle", reason: { status: "completed" } },
      { type: "input.accepted", mode: "record", messageId: "u3", content: text("note") },
      { type: "input.recorded", messageId: "u3", content: text("changed note") },
      { type: "operation.started", operationId: "compact", kind: "manualCompaction" },
    );
    const handoff = {
      type: "context.compacted",
      throughMessageId: "a2",
      messageId: "summary",
      content: [...text("<system>continue</system>"), ...text("handoff")],
    };
    const finish = {
      type: "operation.finished",
      operationId: "compact",
      outcome: { status: "succeeded" },
    };
    for (const throughMessageId of ["u3", "missing"]) {
      expect(() => apply(initial, { ...handoff, throughMessageId }, finish)).toThrow();
    }
    const earlier = apply(initial, { ...handoff, throughMessageId: "a0" }, finish);
    expect(currentEntries(mainAgent(earlier)).map((entry) => entry.id)).toEqual([
      "summary",
      "u1",
      "a2",
      "u3",
    ]);
    const failed = apply(initial, { ...finish, outcome: { status: "failed", error: "failure" } });
    expect(mainAgent(failed).windows).toBe(mainAgent(initial).windows);
    const next = apply(initial, handoff, finish);
    const agent = mainAgent(next);
    expect(agent.windows.map((w) => w.entries.map((entry) => entry.id))).toEqual([
      ["instruction", "u0", "a0", "u1", "a2"],
      ["summary", "u3"],
    ]);
    expect(allEntries(agent)[0].message).toEqual(system);
    expect(currentEntries(agent)[1]).toBe(currentEntries(mainAgent(initial)).at(-1));
    expect(currentEntries(agent)[1].message.content).toEqual(text("changed note"));
    expect(agent.usageCheckpoint).toBeUndefined();
    expect(mainAgent(initial).usageCheckpoint.tokens).toBe(13);
    expect(sessionProtocolSnapshotSchema.parse(next)).toEqual(next);
    expect(
      validateSessionProtocolParams("session.sample", {
        sessionId: initial.sessionId,
        context: { systemPrompt: "base", messages: [system] },
        options: {},
      }).value.context.messages,
    ).toEqual([system]);
    for (const outcome of [
      { status: "failed" },
      { status: "skipped" },
      { status: "cancelled" },
      { status: "succeeded", error: "stale" },
    ])
      expect(() => delta(initial, { ...finish, outcome })).toThrow();
  });

  it("derives worker lifecycle, ancestry and aggregate external usage independently of main", () => {
    const initial = createProtocolSnapshot();
    const worker = {
      type: "agent.created",
      parentId: initial.sessionId,
      agentId: "child",
      title: "Review",
      config: createProtocolConfig({ settings: { notifications: false } }),
    };
    const external = {
      type: "agent.created",
      parentId: "child",
      agentId: "leaf",
      title: "External",
      config: {
        runtime: "claudeCode",
        workingDirectory: "/repo",
        model: { provider: "claude-code", id: "model", contextWindow: 128000 },
        settings: { personaId: "persona-1", reasoning: "high", relay: false },
      },
    };
    const started = delta(
      initial,
      worker,
      { type: "agent.started", agentId: "child" },
      external,
      { type: "agent.started", agentId: "leaf" },
      { type: "externalAgent.sessionBound", agentId: "leaf", externalSessionId: "resume" },
      { type: "agent.idle", agentId: "child", reason: { status: "completed" } },
    );
    const parsed = parseSessionProtocolOutgoingLine(JSON.stringify(started));
    expect(parsed.ok).toBe(true);
    const next = applySessionProtocolDelta(initial, parsed.message);
    expect(mainAgent(next)).toBe(mainAgent(initial));
    expect(workerRuns(next).map((worker) => [worker.depth, worker.run.status])).toEqual([
      [1, "succeeded"],
      [2, "running"],
    ]);
    const update = {
      type: "externalAgent.usageReported",
      agentId: "leaf",
      usage: { ...next.agents.leaf.usage, input: 15 },
      costTotal: 3,
    };
    const done = apply(
      next,
      update,
      update,
      { type: "agent.interruptRequested", agentId: "leaf" },
      { type: "agent.idle", agentId: "leaf", reason: { status: "interrupted" } },
    );
    expect(done.costTotal).toBe(3);
    expect(workerRuns(done)[1]).toMatchObject({
      externalSessionId: "resume",
      run: {
        revision: 1,
        startedAt: 2,
        finishedAt: 3,
        status: "interrupted",
        interruptRequested: true,
      },
    });
    expect(sessionProtocolSnapshotSchema.parse(done)).toEqual(done);
    for (const patch of [
      { depth: 0 },
      { parentId: "unknown" },
      { parentId: "leaf" },
      { title: undefined },
    ]) {
      const invalid = structuredClone(done);
      Object.assign(invalid.agents.child, patch);
      expect(sessionProtocolSnapshotSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("parses and constructs typed subagent activity state", () => {
    const message = createSessionProtocolSubagentActivitiesMessage({
      sessionId: "session-1",
      revision: 3,
      events: [
        {
          type: "agent.set",
          agentId: "agent-1",
          state: {
            runRevision: 2,
            activities: [
              { type: "assistant", text: "I found the call sites." },
              {
                type: "tool",
                toolName: "bash",
                outcome: "succeeded",
                presentation: {
                  action: "ran",
                  subject: "npm test",
                  subjectWrap: "character",
                  details: [],
                  metadata: ["exit 0"],
                },
              },
              { type: "notice", severity: "warn", title: "retrying" },
            ],
          },
        },
      ],
    });

    expect(parseSessionProtocolOutgoingLine(JSON.stringify(message))).toEqual({
      ok: true,
      message,
    });
    const baseline = {
      revision: 2,
      agents: {
        "agent-0": { runRevision: 1, activities: [{ type: "assistant", text: "retained" }] },
      },
    };
    const updated = applySessionProtocolSubagentActivitiesMessage(baseline, message);
    expect(updated).toEqual({
      revision: 3,
      agents: {
        ...baseline.agents,
        "agent-1": message.events[0].state,
      },
    });
    expect(
      applySessionProtocolSubagentActivitiesMessage(
        updated,
        createSessionProtocolSubagentActivitiesMessage({
          sessionId: "session-1",
          revision: 4,
          events: [{ type: "agent.remove", agentId: "agent-0" }],
        }),
      ),
    ).toEqual({
      revision: 4,
      agents: { "agent-1": message.events[0].state },
    });

    const createActivityMessage = (activity) =>
      createSessionProtocolSubagentActivitiesMessage({
        sessionId: "session-1",
        revision: 4,
        events: [
          {
            type: "agent.set",
            agentId: "agent-1",
            state: { runRevision: 2, activities: [activity] },
          },
        ],
      });
    const createToolActivity = (presentation = {}) => ({
      type: "tool",
      toolName: "edit",
      outcome: "succeeded",
      presentation: {
        action: "edited",
        subject: "src/large.ts",
        subjectWrap: "character",
        details: [],
        metadata: [],
        ...presentation,
      },
    });
    const createToolDetailsMessage = (details) =>
      createActivityMessage(createToolActivity({ details }));
    expect(() =>
      createToolDetailsMessage(
        Array.from({ length: 100 }, (_, index) => ({
          text: `short line ${index}`,
          wrap: "character",
        })),
      ),
    ).not.toThrow();
    const oversizedDetails = Array.from({ length: 100 }, (_, index) => ({
      text: `${index} ${"x".repeat(500)}`,
      wrap: "character",
    }));
    expect(
      Buffer.byteLength(oversizedDetails.map((detail) => detail.text).join("\n"), "utf8"),
    ).toBeGreaterThan(SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_DETAILS_BYTES);
    expect(() => createToolDetailsMessage(oversizedDetails)).toThrow(
      "session protocol subagent activities message is invalid",
    );
    expect(() =>
      createActivityMessage(
        createToolActivity({
          subject: "😀".repeat(SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_SUBJECT_BYTES / 4 + 1),
        }),
      ),
    ).toThrow("session protocol subagent activities message is invalid");
    expect(() =>
      createActivityMessage(
        createToolActivity({
          metadata: ["😀".repeat(SESSION_PROTOCOL_MAX_SUBAGENT_TOOL_METADATA_BYTES / 4 + 1)],
        }),
      ),
    ).toThrow("session protocol subagent activities message is invalid");
    expect(() =>
      createActivityMessage({
        type: "tool",
        toolName: "😀".repeat(SESSION_PROTOCOL_MAX_SUBAGENT_SHORT_TEXT_BYTES / 4 + 1),
        outcome: "succeeded",
        presentation: createToolActivity().presentation,
      }),
    ).toThrow("session protocol subagent activities message is invalid");
    expect(() =>
      createActivityMessage({
        type: "assistant",
        text: "😀".repeat(SESSION_PROTOCOL_MAX_SUBAGENT_ASSISTANT_TEXT_BYTES / 4 + 1),
      }),
    ).toThrow("session protocol subagent activities message is invalid");
    expect(() =>
      createActivityMessage({
        type: "notice",
        severity: "warn",
        title: "notice",
        content: ["😀".repeat(SESSION_PROTOCOL_MAX_SUBAGENT_NOTICE_CONTENT_BYTES / 4 + 1)],
      }),
    ).toThrow("session protocol subagent activities message is invalid");

    expect(() =>
      createSessionProtocolSubagentActivitiesMessage({
        sessionId: "session-1",
        revision: 4,
        events: [
          {
            type: "agent.set",
            agentId: "agent-1",
            state: {
              runRevision: 2,
              activities: Array.from({ length: 65 }, () => ({
                type: "assistant",
                text: "working",
              })),
            },
          },
        ],
      }),
    ).toThrow("session protocol subagent activities message is invalid");
    expect(() =>
      createSessionProtocolSubagentActivitiesMessage({
        sessionId: "session-1",
        revision: 4,
        events: [
          { type: "agent.remove", agentId: "agent-1" },
          { type: "agent.remove", agentId: "agent-1" },
        ],
      }),
    ).toThrow("session protocol subagent activities message is invalid");
  });

  it("builds ready/delta/error messages with versioned envelopes", () => {
    const ready = createSessionProtocolReadyMessage();
    expect(ready).toEqual(
      expect.objectContaining({
        version: SESSION_PROTOCOL_VERSION,
        type: "ready",
        methods: SESSION_PROTOCOL_METHODS,
      }),
    );
    expect(ready).not.toHaveProperty("sessionId");

    const snapshot = createProtocolSnapshot();
    const settings = { ...mainAgent(snapshot).settings, reasoning: "high" };
    const message = delta(snapshot, { type: "settings.changed", settings });
    expect(parseSessionProtocolOutgoingLine(JSON.stringify(message))).toEqual({
      ok: true,
      message,
    });
    expect(mainAgent(applySessionProtocolDelta(snapshot, message)).settings).toEqual(settings);
    expect(mainAgent(snapshot).settings.reasoning).toBe("none");
    expect(() => applySessionProtocolDelta(snapshot, { ...message, sessionId: "other" })).toThrow();
    expect(() =>
      applySessionProtocolDelta(snapshot, { ...message, fromRevision: 2, toRevision: 3 }),
    ).toThrow();
    for (const invalid of [
      { fromRevision: 0 },
      { toRevision: 1 },
      { sessionId: "" },
      { events: [] },
      { events: [{ ...message.events[0], unexpected: 1 }] },
    ]) {
      expect(parseSessionProtocolOutgoingLine(JSON.stringify({ ...message, ...invalid })).ok).toBe(
        false,
      );
    }
    const ephemeral = createSessionProtocolEphemeralMessage({
      sessionId: "session-1",
      event: {
        type: "ephemeral-agent.thread-update",
        contextId: "ephemeral-1",
        threadId: "thread-1",
        update: {
          costTotal: 0,
          usage: {
            input: 1,
            output: 2,
            cacheRead: 0,
            cacheWrite: 0,
            contextWindowUsageTokens: 3,
            contextWindow: 400000,
          },
          lastActivityText: "reviewing diff",
        },
      },
    });
    expect(ephemeral).toEqual({
      version: SESSION_PROTOCOL_VERSION,
      type: "session.ephemeral",
      sessionId: "session-1",
      event: {
        type: "ephemeral-agent.thread-update",
        contextId: "ephemeral-1",
        threadId: "thread-1",
        update: {
          costTotal: 0,
          usage: {
            input: 1,
            output: 2,
            cacheRead: 0,
            cacheWrite: 0,
            contextWindowUsageTokens: 3,
            contextWindow: 400000,
          },
          lastActivityText: "reviewing diff",
        },
      },
    });
    expect(parseSessionProtocolOutgoingLine(JSON.stringify(ephemeral))).toEqual({
      ok: true,
      message: ephemeral,
    });

    const feedback = createSessionProtocolEphemeralMessage({
      sessionId: "session-1",
      event: {
        type: "feedback.notice",
        title: "retrying after transient error",
        tone: "default",
        presentation: "footer",
        durationMs: 3_000,
      },
    });
    expect(parseSessionProtocolOutgoingLine(JSON.stringify(feedback))).toEqual({
      ok: true,
      message: feedback,
    });

    const successResponse = createSessionProtocolSuccessResponse("req-1", "session.interrupt", {
      interrupted: false,
      cancelled: [],
    });
    expect(successResponse).toEqual({
      version: SESSION_PROTOCOL_VERSION,
      type: "response",
      id: "req-1",
      ok: true,
      result: { interrupted: false, cancelled: [] },
    });
    expect(
      createSessionProtocolSuccessResponse("req-2", "session.unobserve", {
        unobserved: true,
      }),
    ).toEqual({
      version: SESSION_PROTOCOL_VERSION,
      type: "response",
      id: "req-2",
      ok: true,
      result: { unobserved: true },
    });
    expect(() =>
      createSessionProtocolSuccessResponse("req-bad", "session.interrupt", {
        shutdown: true,
      }),
    ).toThrow("session.interrupt result is invalid");
    expect(() =>
      createSessionProtocolSuccessResponse("", "session.interrupt", {
        interrupted: false,
        cancelled: [],
      }),
    ).toThrow("session protocol success response is invalid");

    const errorResponse = createSessionProtocolErrorResponse(
      "req-2",
      SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
      "bad request",
    );
    expect(errorResponse).toEqual({
      version: SESSION_PROTOCOL_VERSION,
      type: "response",
      id: "req-2",
      ok: false,
      error: {
        code: SESSION_PROTOCOL_ERROR_CODES.invalidRequest,
        message: "bad request",
      },
    });
    expect(() =>
      createSessionProtocolErrorResponse("req-bad", "not-a-code", "bad request"),
    ).toThrow("session protocol error response is invalid");
  });

  it("orders steers before queues and keeps client keys after cancellation", () => {
    const initial = createProtocolSnapshot();
    const accepted = {
      type: "input.accepted",
      messageId: "queue",
      mode: "queue",
      content: text("next"),
      clientKey: "__proto__",
    };
    expect(() => apply(initial, accepted)).toThrow();
    const running = apply(
      initial,
      accepted,
      { type: "agent.started" },
      { type: "input.accepted", messageId: "steer", mode: "steer", content: text("now") },
    );
    expect(mainAgent(running).pendingUserMessages.messages.map((input) => input.id)).toEqual([
      "steer",
      "queue",
    ]);
    const idle = { type: "agent.idle", reason: { status: "interrupted" } };
    expect(() => apply(running, idle)).toThrow();
    const done = apply(running, { type: "input.cancelled", messageIds: ["steer", "queue"] }, idle);
    const parsed = sessionProtocolSnapshotSchema.parse(JSON.parse(JSON.stringify(done)));
    expect(Object.entries(parsed.clientKeys)).toEqual([["__proto__", "queue"]]);
    expect(() =>
      apply(parsed, { ...accepted, messageId: "another" }, { type: "agent.started" }),
    ).toThrow();
    expect(initial.clientKeys).toEqual({});
  });

  it("bounds notice presentation before it enters the protocol", () => {
    const presentation = projectSessionProtocolNoticePresentation(
      "t".repeat(600),
      Array.from({ length: 20 }, (_, index) => `${index}:${"x".repeat(5_000)}`),
    );
    expect(presentation.title).toHaveLength(512);
    expect(presentation.title.endsWith("…")).toBe(true);
    expect(presentation.content).toHaveLength(16);
    expect(presentation.content.every((entry) => entry.length <= 4_096)).toBe(true);

    expect(() =>
      createSessionProtocolEphemeralMessage({
        sessionId: "session-1",
        event: {
          type: "feedback.notice",
          title: "t".repeat(513),
          tone: "error",
          presentation: "footer",
          durationMs: 3_000,
        },
      }),
    ).toThrow("session protocol ephemeral message is invalid");

    expect(() =>
      delta(createProtocolSnapshot(), {
        type: "notice.recorded",
        kind: "historyUnavailable",
        noticeId: "n",
        severity: "info",
        title: "test notice",
        content: Array.from({ length: 17 }, () => "detail"),
      }),
    ).toThrow();
  });
});

const call = {
  type: "toolCall",
  id: "call",
  name: "search",
  namespace: "docs",
  thoughtSignature: "signature",
  arguments: { query: "protocol", options: { limit: 2 } },
  extension: { extra: "keep" },
};
const result = {
  role: "toolResult",
  toolCallId: call.id,
  toolName: call.name,
  content: [{ type: "text", text: "found", extension: { nested: [1] } }],
  timestamp: 9,
  durationMs: 3,
  isError: false,
  usage: metadata.usage,
  nestedCalls: {
    calls: [{ id: "nested", name: "fetch", status: "ok", durationMs: 2 }],
    complete: true,
  },
};
function activity(toolCallId, subject) {
  return {
    type: "tool_call_queued",
    toolName: call.name,
    toolCallId,
    presentation: {
      subject,
      subjectWrap: "word",
      metadata: [],
      details: [],
      actionByStatus: {
        preparing: "prepare",
        queued: "queue",
        running: "run",
        succeeded: "done",
        failed: "fail",
        blocked: "block",
        cancelled: "cancel",
      },
    },
  };
}

describe("agent event replay", () => {
  it("keeps attached and replayed conversations equal after retried drafts, reordered blocks and live-only cards", () => {
    const { header, batch, snapshot } = createProtocolSession();
    let host = snapshot;
    let client = structuredClone(host);
    let replay = applySessionBatch(header, batch);
    const commit = (...events) => {
      const message = delta(host, ...events);
      host = applySessionProtocolDelta(host, message);
      const parsed = parseSessionProtocolOutgoingLine(JSON.stringify(message));
      expect(parsed.ok).toBe(true);
      client = applySessionProtocolDelta(client, parsed.message);
      expect(client).toEqual(host);
      expect(sessionProtocolSnapshotSchema.parse(JSON.parse(JSON.stringify(host)))).toEqual(host);
      const stored = durableSessionBatch(message, replay.revision);
      if (stored)
        replay = applySessionBatch(
          replay,
          storedSessionBatchSchema.parse(JSON.parse(JSON.stringify(stored))),
        );
    };
    const messageId = "reply";
    const preview = (id, index) => ({
      type: "tool.previewed",
      messageId,
      contentIndex: index,
      toolName: call.name,
      activity: activity(id, "preview"),
    });
    commit({ type: "agent.started" }, { type: "assistant.started", messageId });
    commit(
      { type: "assistant.preview", messageId, text: { append: "abandoned" } },
      preview("retry", 2),
    );
    expect(replay.revision).toBe(2);
    commit({ type: "assistant.retried", messageId });
    expect(host).toEqual(replay);
    commit(
      {
        type: "assistant.preview",
        messageId,
        text: { append: "partial" },
        thinking: { append: "thinking" },
      },
      preview("partial", 4),
    );
    commit(
      {
        type: "assistant.preview",
        messageId,
        text: { replace: "done" },
        thinking: { append: "..." },
      },
      { type: "tool.discarded", toolCallId: "partial" },
    );
    expect(mainAgent(host).draft.message.content).toEqual([
      { type: "thinking", thinking: "thinking..." },
      ...text("done"),
    ]);
    const completed = { type: "text", text: "done", textSignature: "sig", extra: { id: "early" } };
    commit(
      { type: "assistant.textCompleted", messageId, contentIndex: 2, block: completed },
      preview(call.id, 5),
    );
    commit({
      type: "notice.recorded",
      noticeId: "note",
      kind: "historyUnavailable",
      title: "test",
      severity: "warn",
    });
    commit({ type: "tool.called", messageId, contentIndex: 5, call });
    const admitted = host;
    expect(mainAgent(host).draft.completedBlocks[5]).toEqual(call);
    expect(mainAgent(host).draft.message.content).toHaveLength(3);
    expect(mainAgent(host).timeline).toEqual(mainAgent(replay).timeline);
    expect(() => apply(host, { type: "assistant.retried", messageId })).toThrow();
    commit({ type: "tool.activity", activity: activity(call.id, "live") });
    commit({ type: "tool.started", toolCallId: call.id });
    commit({
      type: "tool.completed",
      result,
      outcome: "succeeded",
      activity: activity(call.id, "final"),
    });
    const signed = {
      type: "text",
      text: "revised",
      textSignature: "sig",
      extra: { id: "provider" },
    };
    const final = {
      ...metadata,
      stopReason: "toolUse",
      durationMs: 100,
      rawStopReason: "tool_calls",
      usage: {
        ...metadata.usage,
        cacheWrite1h: 1,
        reasoning: 1,
        providerStats: { billing: { total: 1 } },
        cost: { ...metadata.usage.cost, totalFromProvider: true },
      },
    };
    commit({
      type: "assistant.completed",
      messageId,
      metadata: final,
      content: [
        signed,
        { type: "reference", contentIndex: 5 },
        { type: "reference", contentIndex: 2 },
      ],
    });
    expect(host).toEqual(replay);
    expect(mainAgent(host).tools.call.call.contentIndex).toBe(1);
    expect(mainAgent(host).pendingCalls[0].result).toEqual(result);
    commit(
      { type: "tool.recorded", messageId: "result", toolCallId: call.id },
      { type: "agent.idle", reason: { status: "completed" } },
    );
    expect(host).toEqual(replay);
    const agent = mainAgent(host);
    expect(currentEntries(agent)).toEqual([
      { id: messageId, message: { ...final, content: [signed, call, completed] } },
      { id: "result", message: result },
    ]);
    expect(agent.timeline.items.map((item) => item.sequence)).toEqual([1, 2, 3]);
    expect(agent.usageCheckpoint).toEqual({
      historyEntryId: messageId,
      modelContextKey: agent.modelContextKey,
      tokens: 13,
    });
    expect(host.costTotal).toBe(1);
    expect(mainAgent(admitted).pendingCalls[0].result).toBeUndefined();
    for (const [state, tamper] of [
      [admitted, (a) => delete a.draft.completedBlocks[5]],
      [
        admitted,
        (a) => {
          a.tools.call.call.contentIndex = 2;
        },
      ],
      [
        host,
        (a) => {
          a.tools.call.call.contentIndex = 0;
        },
      ],
      [
        host,
        (a) => {
          a.tools.call.resultMessageId = messageId;
        },
      ],
      [
        host,
        (a) => {
          a.usageCheckpoint.modelContextKey = "wrong";
        },
      ],
      [
        host,
        (a) => {
          a.usageCheckpoint.historyEntryId = "result";
        },
      ],
      [
        host,
        (a) => {
          a.facets["tool-ui-call"].subject.id = "missing";
        },
      ],
      [
        host,
        (a) => {
          a.windows[0].entries.push(a.windows[0].entries[0]);
        },
      ],
      [
        host,
        (a) => {
          a.timeline.items[0].messageId = "missing";
        },
      ],
    ]) {
      const broken = structuredClone(state);
      tamper(mainAgent(broken));
      expect(sessionProtocolSnapshotSchema.safeParse(broken).success).toBe(false);
    }
  });

  it("retains terminal results during interrupted execution and consumes them once in admission order", () => {
    const messageId = "assistant";
    const blocked = { ...call, id: "blocked", arguments: {}, argumentsError: "invalid arguments" };
    const waiting = { ...call, id: "queued" };
    const started = apply(
      createProtocolSnapshot(),
      { type: "agent.started" },
      { type: "assistant.started", messageId },
      { type: "tool.called", messageId, contentIndex: 0, call },
      { type: "tool.started", toolCallId: call.id },
      { type: "tool.called", messageId, contentIndex: 1, call: blocked },
      {
        type: "tool.completed",
        outcome: "blocked",
        result: { ...result, toolCallId: blocked.id, isError: true, content: text("blocked") },
      },
      { type: "tool.called", messageId, contentIndex: 2, call: waiting },
    );
    expect(() => apply(started, { type: "tool.started", toolCallId: waiting.id })).toThrow();
    expect(() =>
      apply(started, { type: "tool.recorded", messageId: "result", toolCallId: blocked.id }),
    ).toThrow();
    const interrupted = apply(
      started,
      {
        type: "assistant.completed",
        messageId,
        metadata: { ...metadata, stopReason: "aborted" },
        content: [call, blocked, waiting],
      },
      {
        type: "tool.completed",
        outcome: "cancelled",
        cancellation: "mayHaveRun",
        result: { ...result, isError: true },
      },
      {
        type: "tool.completed",
        outcome: "cancelled",
        cancellation: "notStarted",
        result: { ...result, toolCallId: waiting.id, isError: true },
      },
    );
    const recover = {
      type: "toolRecovery.recorded",
      messageId: "recovery",
      toolCallIds: [call.id, blocked.id, waiting.id],
      continueOriginalRequest: false,
    };
    expect(() =>
      apply(interrupted, { ...recover, toolCallIds: recover.toolCallIds.toReversed() }),
    ).toThrow();
    const done = apply(interrupted, recover, {
      type: "agent.idle",
      reason: { status: "interrupted" },
    });
    const agent = mainAgent(done);
    expect(agent.pendingCalls).toEqual([]);
    expect(agent.tools).toMatchObject({
      call: { cancellation: "mayHaveRun" },
      blocked: { status: "blocked" },
      queued: { cancellation: "notStarted" },
    });
    expect(currentEntries(agent).map((entry) => entry.id)).toEqual([messageId, "recovery"]);
    expect(currentEntries(agent)[1].recoveredResults).toEqual(
      mainAgent(interrupted).pendingCalls.map((pending) => pending.result),
    );
    expect(() => apply(done, recover)).toThrow();
    expect(sessionProtocolSnapshotSchema.parse(done)).toEqual(done);
    const incomplete = structuredClone(done);
    currentEntries(mainAgent(incomplete))[1].recoveredResults.pop();
    expect(sessionProtocolSnapshotSchema.safeParse(incomplete).success).toBe(false);
  });

  it("invalidates a measurement when a live tool binding changes during the model request", () => {
    const before = apply(
      createProtocolSnapshot(),
      { type: "agent.started" },
      { type: "assistant.started", messageId: "first" },
      { type: "assistant.completed", messageId: "first", metadata, content: text("first") },
      { type: "assistant.started", messageId: "next" },
    );
    const after = apply(
      before,
      { type: "context.keyChanged", modelContextKey: "new" },
      { type: "assistant.completed", messageId: "next", metadata, content: text("next") },
    );
    expect(mainAgent(before).usageCheckpoint.tokens).toBe(13);
    expect(mainAgent(after).usageCheckpoint).toBeUndefined();
    expect(currentEntries(mainAgent(after))).toHaveLength(2);
  });
});
