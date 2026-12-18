import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { type AgentRunOptions, AgentRuntime, createAgentSpec } from "../agent/agent_runtime.js";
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
import type { Transcript } from "../session/transcript.js";
import type { AgentJobs } from "../tools/agent_jobs.js";
import { ToolCatalog } from "../tools/catalog.js";
import type { ToolRunPresentation } from "../tools/presentation.js";
import type { Persona } from "../types.js";
import { getUsageCostTotal, getUsageTotals } from "../usage/logs.js";
import { extractAssistantText } from "../utils/messages.js";
import { isTauUserMessageHidden, stripTauUserMetadataFromMessage } from "../utils/user_metadata.js";
import type { ContentBlock, TraceItem } from "./events.js";
import { buildSubagentSystemPrompt } from "./prompt.js";
import { formatSubagentsForPrompt } from "./registry.js";
import type { SubagentRuntime, SubagentRuntimeOptions } from "./runtime.js";
import { answerTraceRequest, type TraceAnswers, type TraceRequest } from "./trace.js";
import type { NativeSubagentConfig } from "./types.js";

function nativeContent(content: (TextContent | ImageContent)[]): ContentBlock[] {
  return content.map((block) =>
    block.type === "text"
      ? { type: "text", text: block.text }
      : { type: "image", data: block.data, mimeType: block.mimeType },
  );
}

export function readNativeTrace<R extends TraceRequest>(
  transcript: Transcript,
  request: R,
): TraceAnswers[R["type"]] {
  const items = transcript.items.flatMap(({ id, message: raw }): TraceItem[] => {
    if (isTauUserMessageHidden(raw)) return [];
    const message = stripTauUserMetadataFromMessage(raw);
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
  return answerTraceRequest(items, request);
}

export class NativeSubagentRuntime implements SubagentRuntime {
  readonly agent: AgentRuntime;
  private readonly jobs: AgentJobs;
  private readonly historySink?: HistoryRecordSink;
  private readonly historyAdapter = new NativeHistoryAdapter();
  private readonly toolPresentations = new Map<string, ToolRunPresentation>();
  private readonly blockedToolCalls = new Map<string, string>();

  constructor(
    private readonly config: NativeSubagentConfig,
    private readonly options: SubagentRuntimeOptions,
  ) {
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
    this.jobs = options.jobs.create();
    try {
      this.agent = new AgentRuntime({
        readState: () => options.store.read(options.id),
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
          await options.onEvent({ type: "native_event", event });
          await this.recordEvent(event);
          if (this.historySink) {
            for (const input of this.historyAdapter.translate(event)) await this.historySink(input);
          }
        },
        clock: options.deps.clock,
      });
      this.historySink = options.openHistory?.();
    } catch (error) {
      this.jobs.release();
      throw error;
    }
  }

  async readTrace<R extends TraceRequest>(request: R): Promise<TraceAnswers[R["type"]]> {
    return readNativeTrace(this.options.store.transcript(this.options.id), request);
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
  runTurn(options: AgentRunOptions) {
    this.toolPresentations.clear();
    this.blockedToolCalls.clear();
    return this.agent.runTurn(options);
  }

  interrupt(): void {
    this.agent.interrupt();
  }

  dispose(): void {
    this.interrupt();
    this.agent.dispose();
    this.jobs.release();
  }

  private async recordEvent(event: AgentEvent): Promise<void> {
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
