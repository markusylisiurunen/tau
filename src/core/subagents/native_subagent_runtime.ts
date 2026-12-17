import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import {
  AgentRuntime,
  type AgentState,
  type AgentSubturnResult,
  createAgentSpec,
} from "../agent/agent_runtime.js";
import {
  type AgentCapabilities,
  formatCapabilitiesForPrompt,
  workerCapabilities,
} from "../agent/capabilities.js";
import type { AgentEvent } from "../agent/events.js";
import { NotificationInbox } from "../agent/notification_inbox.js";
import { NativeHistoryAdapter } from "../history/agent_history_recorder.js";
import type { HistoryRecordSink } from "../history/recorder.js";
import { resolveAgentModel } from "../runtime/agent_model.js";
import { formatModelPromptNotes } from "../runtime/model_prompt_notes.js";
import type { AgentJobs } from "../tools/agent_jobs.js";
import { ToolCatalog } from "../tools/catalog.js";
import type { ToolRunPresentation } from "../tools/presentation.js";
import type { Persona } from "../types.js";
import { getUsageCostTotal, getUsageTotals } from "../usage/logs.js";
import { extractAssistantText } from "../utils/messages.js";
import { runtimeFailure } from "./errors.js";
import type { ContentBlock, TraceItem } from "./events.js";
import { buildSubagentSystemPrompt } from "./prompt.js";
import { formatSubagentsForPrompt } from "./registry.js";
import type {
  SubagentRuntime,
  SubagentRuntimeOptions,
  SubagentRuntimeOutcome,
  SubagentRuntimeSettlement,
} from "./runtime.js";
import { answerTraceRequest, type TraceAnswers, type TraceRequest } from "./trace.js";
import type { NativeSubagentConfig } from "./types.js";

function nativeContent(content: (TextContent | ImageContent)[]): ContentBlock[] {
  return content.map((block) =>
    block.type === "text"
      ? { type: "text", text: block.text }
      : { type: "image", data: block.data, mimeType: block.mimeType },
  );
}

export class NativeSubagentRuntime implements SubagentRuntime {
  private readonly agent: AgentRuntime;
  private readonly jobs: AgentJobs;
  private readonly historySink?: HistoryRecordSink;
  private readonly historyAdapter = new NativeHistoryAdapter();
  private readonly toolPresentations = new Map<string, ToolRunPresentation>();
  private readonly blockedToolCalls = new Map<string, string>();
  private steering: { prompt: string; submitted: boolean }[] = [];
  private readonly deliveries = new Set<Promise<void>>();
  private interrupted = false;
  private savedRevision?: number;

  constructor(
    private readonly config: NativeSubagentConfig,
    private readonly options: SubagentRuntimeOptions,
    restored?: AgentState,
  ) {
    this.jobs = options.jobs.create();
    const persona: Persona = {
      ...options.agents.persona,
      id: options.personaId ?? "agent",
      label: "subagent",
      description: "Background agent",
      source: "project",
      systemPrompt: options.agents.persona.systemPrompt,
      model: config.model,
      settings: config.settings,
      subagentLaunchModels: options.agents.persona.subagentLaunchModels,
    };
    const capabilities = workerCapabilities({
      delegation: options.delegation,
      config: options.config,
    });
    const agents = capabilities.delegation.available
      ? {
          ...options.agents,
          supervisor: options.supervisor,
          callerId: options.id,
          persona,
          cwd: config.workingDirectory,
          subagentSystemPrompt: config.systemPrompt,
          autoCompactThresholdTokens: config.autoCompactThresholdTokens,
        }
      : undefined;
    this.agent = new AgentRuntime({
      ...(restored ? { state: restored } : {}),
      agentId: options.id,
      spec: createAgentSpec({
        autoCompactThresholdTokens: config.autoCompactThresholdTokens,
        ...resolveAgentModel(persona, options.config, {
          includeModelNotice: true,
          deps: options.deps,
        }),
        systemPrompt:
          buildSubagentSystemPrompt(config.systemPrompt, { sessionIds: options.sessionIds }) +
          (agents ? formatSubagentsForPrompt(persona) : "") +
          formatAppendedCapabilities(capabilities) +
          formatAppendedModelNotes(config.model),
        tools: ToolCatalog.createSubagentRegistry({
          backend: options.backend,
          cwd: config.workingDirectory,
          config: options.config,
          bashJobs: this.jobs.bashJobs,
          codeJobs: this.jobs.codeJobs,
          history: options.history,
          transcript: () => options.store.transcript(options.id),
          mcp: options.mcp,
          notifications: new NotificationInbox(),
          capabilities,
          ...(agents ? { agents } : {}),
        }),
      }),
      eventSink: async (event) => {
        if (event.type === "tool_result_buffered")
          await options.store.bufferResult(options.id, event.historyEntryId, event.message);
        if (event.type === "tool_call_admitted")
          await options.store.admit(options.id, event.historyEntryId, event.toolCall);
        if ("revision" in event && event.revision !== this.savedRevision) {
          const state = this.agent.snapshot();
          await options.onEvent({
            type: "native_state",
            state,
            ...(event.type === "compaction_end" && event.outcome === "compacted"
              ? { through: event.result.through }
              : {}),
          });
          this.savedRevision = state.revision;
        }
        await this.recordEvent(event);
        if (this.historySink) {
          for (const input of this.historyAdapter.translate(event)) await this.historySink(input);
        }
      },
      clock: options.deps.clock,
    });
    this.historySink = options.openHistory?.();
    this.savedRevision = restored?.revision;
  }

  async readTrace<R extends TraceRequest>(request: R): Promise<TraceAnswers[R["type"]]> {
    return answerTraceRequest(this.traceItems(), request);
  }

  private traceItems(): TraceItem[] {
    return this.agent.historyEntriesSnapshot.flatMap(({ id, message }): TraceItem[] => {
      if (message.role === "user")
        return [
          {
            key: id,
            kind: "input",
            content:
              typeof message.content === "string"
                ? [{ type: "text", text: message.content }]
                : nativeContent(message.content),
          },
        ];
      if (message.role === "toolResult")
        return [
          {
            key: `${id}/${message.toolCallId}`,
            kind: "tool_result",
            callId: message.toolCallId,
            toolName: message.toolName,
            outcome: message.isError ? "failed" : "succeeded",
            content: nativeContent(message.content),
          },
        ];
      if (message.role !== "assistant") return [];
      // Adjacent text blocks form one entry, and calls keep their place between them.
      const items: TraceItem[] = [];
      for (const [index, block] of message.content.entries()) {
        const last = items.at(-1);
        if (block.type === "text") {
          if (last?.kind === "assistant") last.content.push({ type: "text", text: block.text });
          else
            items.push({
              key: `${id}#${index}`,
              kind: "assistant",
              content: [{ type: "text", text: block.text }],
            });
        } else if (block.type === "toolCall") {
          items.push({
            key: `${id}/${block.id}`,
            kind: "tool_call",
            callId: block.id,
            toolName: block.name,
            arguments: [{ type: "json", value: JSON.parse(JSON.stringify(block.arguments)) }],
          });
        }
      }
      return items;
    });
  }

  get model() {
    const { model } = this.config;
    return {
      provider: model.provider,
      id: model.id,
      reasoning: this.agent.spec.attribution.reasoningEffort,
    };
  }

  get contextWindow(): number {
    return this.config.model.contextWindow;
  }
  get pendingSteering(): number {
    return this.steering.length;
  }

  steer(prompt: string): void {
    this.steering.push({ prompt, submitted: false });
    this.deliverSteering();
  }

  private deliverSteering(): void {
    if (this.interrupted || this.agent.status !== "running") return;
    for (const input of this.steering) {
      if (input.submitted) continue;
      const submission = this.agent.steer(input.prompt);
      input.submitted = true;
      const delivery = submission.applied
        .then(
          () => {
            const index = this.steering.indexOf(input);
            if (index >= 0) this.steering.splice(index, 1);
          },
          () => {}, // Unapplied input is returned with settlement.
        )
        .finally(() => this.deliveries.delete(delivery));
      this.deliveries.add(delivery);
      void submission.result.catch(() => {});
    }
  }

  async submit(prompt: string): Promise<SubagentRuntimeSettlement> {
    this.interrupted = false;
    this.toolPresentations.clear();
    this.blockedToolCalls.clear();
    let outcome: SubagentRuntimeOutcome;
    try {
      const result = await this.agent.submit(prompt);
      outcome = this.turnOutcome(result.terminalResult);
    } catch (error) {
      outcome = runtimeFailure(error);
    } finally {
      await Promise.all(this.deliveries);
    }
    const unconsumed = this.interrupted ? [] : this.steering.map((input) => input.prompt);
    this.steering = [];
    return { outcome: this.interrupted ? { status: "interrupted" } : outcome, unconsumed };
  }

  interrupt(): void {
    this.interrupted = true;
    this.steering = [];
    this.agent.interrupt();
  }

  dispose(): void {
    this.interrupt();
    this.agent.dispose();
    this.jobs.release();
  }

  private turnOutcome(result: AgentSubturnResult): SubagentRuntimeOutcome {
    if (result.aborted || result.finalMessage?.stopReason === "aborted")
      return { status: "interrupted" };
    if (result.blocked)
      return {
        status: "failed",
        failure: { kind: result.blocked.reason, message: result.blocked.message },
      };
    if (result.limitReached)
      return {
        status: "failed",
        failure: { kind: result.limitReached.reason, message: result.limitReached.message },
      };
    if (!result.finalMessage)
      return runtimeFailure(new Error("Subagent run completed without a final assistant message."));
    if (result.finalMessage.stopReason === "error")
      return {
        status: "failed",
        failure: {
          kind: "provider-error",
          message: result.finalMessage.errorMessage ?? "model returned an unspecified error.",
          stopReason: result.finalMessage.stopReason,
        },
      };
    return { status: "succeeded", response: extractAssistantText(result.finalMessage).trim() };
  }

  private async recordEvent(event: AgentEvent): Promise<void> {
    this.deliverSteering();
    if (event.type === "assistant_final") {
      const usage = getUsageTotals(event.message.usage);
      const cost = getUsageCostTotal(event.message.usage);
      await this.options.onEvent({
        type: "usage",
        entry: {
          timestamp: event.message.timestamp,
          personaId: event.personaId,
          provider: event.message.provider,
          model: event.message.model,
          api: event.message.api,
          reasoningEffort: event.reasoningEffort,
          usage,
          cost: { total: cost },
        },
        contextTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
        contextWindow: this.contextWindow,
      });
      const text = extractAssistantText(event.message).trim();
      if (text) {
        await this.options.onEvent({
          type: "activity",
          activity: { type: "assistant", text },
        });
      }
      return;
    }

    if (event.type === "tool_activity") {
      this.toolPresentations.set(event.activity.toolCallId, event.activity.presentation);
      const blockedToolName = this.blockedToolCalls.get(event.activity.toolCallId);
      if (blockedToolName) {
        this.blockedToolCalls.delete(event.activity.toolCallId);
        await this.emitSettledToolActivity(blockedToolName, "blocked", event.activity.presentation);
        this.toolPresentations.delete(event.activity.toolCallId);
      }
      return;
    }

    if (event.type === "tool_run_blocked") {
      const presentation = this.toolPresentations.get(event.toolCallId);
      if (!presentation) {
        this.blockedToolCalls.set(event.toolCallId, event.toolName);
        return;
      }
      this.toolPresentations.delete(event.toolCallId);
      await this.emitSettledToolActivity(event.toolName, "blocked", presentation);
      return;
    }

    if (event.type === "tool_run_finished") {
      const presentation = this.toolPresentations.get(event.toolCallId);
      if (!presentation) {
        throw new Error(`missing presentation for settled tool call '${event.toolCallId}'`);
      }
      this.toolPresentations.delete(event.toolCallId);
      await this.emitSettledToolActivity(event.toolName, event.outcome, presentation);
      return;
    }

    if (event.type === "feedback") {
      await this.options.onEvent({
        type: "activity",
        activity: {
          type: "notice",
          severity: event.tone === "error" ? "error" : "info",
          title: event.title,
          ...(event.presentation === "transcript" && event.content
            ? { content: event.content }
            : {}),
        },
      });
    }
  }

  private async emitSettledToolActivity(
    toolName: string,
    outcome: "succeeded" | "failed" | "blocked" | "cancelled",
    presentation: ToolRunPresentation,
  ): Promise<void> {
    const { actionByStatus, ...terminalPresentation } = presentation;
    await this.options.onEvent({
      type: "activity",
      activity: {
        type: "tool",
        toolName,
        outcome,
        presentation: {
          action: actionByStatus[outcome],
          ...structuredClone(terminalPresentation),
        },
      },
    });
  }
}

function formatAppendedModelNotes(model: Parameters<typeof formatModelPromptNotes>[0]): string {
  const notes = formatModelPromptNotes(model);
  return notes ? `\n\n${notes}` : "";
}

function formatAppendedCapabilities(capabilities: AgentCapabilities): string {
  const block = formatCapabilitiesForPrompt(capabilities);
  return block ? `\n\n${block}` : "";
}
