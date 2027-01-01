import {
  agentSystemPrompt,
  modelSnapshot,
  type SessionProtocolNativeAgentConfig,
} from "../../protocol/session_protocol.js";
import { type AgentRunOptions, AgentRuntime, createAgentSpec } from "../agent/agent_runtime.js";
import { workerCapabilities } from "../agent/capabilities.js";
import type { AgentEvent } from "../agent/events.js";
import { createMemoryInboxStore, NotificationInbox } from "../agent/notification_inbox.js";
import { NativeHistoryAdapter } from "../history/agent_history_recorder.js";
import type { HistoryRecordSink } from "../history/recorder.js";
import { personaFromConfig } from "../runtime/agent_config.js";
import { resolveAgentModel } from "../runtime/agent_model.js";
import { composeAgentInstructions } from "../runtime/session_prompt_composer.js";
import {
  answerTranscriptRequest,
  type TranscriptAnswers,
  type TranscriptRequest,
} from "../session/transcript_query.js";
import { renderSubagentPrefixPrompt } from "../static/index.js";
import type { AgentJobs } from "../tools/agent_jobs.js";
import { ToolCatalog } from "../tools/catalog.js";
import type { ToolRunPresentation } from "../tools/presentation.js";
import { getUsageCostTotal, getUsageTotals } from "../usage/logs.js";
import { extractAssistantText } from "../utils/messages.js";
import type { SubagentRuntime, SubagentRuntimeOptions } from "./runtime.js";
import type { NativeSubagentConfig } from "./types.js";

export class NativeSubagentRuntime implements SubagentRuntime {
  readonly agent: AgentRuntime;
  private readonly jobs: AgentJobs;
  private historySink?: HistoryRecordSink;
  private readonly historyAdapter = new NativeHistoryAdapter();
  private readonly toolPresentations = new Map<string, ToolRunPresentation>();
  readonly agentConfig: SessionProtocolNativeAgentConfig;
  private readonly boundModel: NativeSubagentConfig["model"];

  constructor(
    config: NativeSubagentConfig,
    private readonly options: SubagentRuntimeOptions,
  ) {
    const { workingDirectory, model, settings, policy } = config;
    const persona = personaFromConfig({
      model,
      settings,
      policy,
      prompt: "prompt" in config ? config.prompt : config.base,
    });
    // The executor and inherited child launches share this private copy, never the saved model.
    this.boundModel = persona.model;
    const capabilities = workerCapabilities({
      delegation: options.delegation,
      config: options.config,
    });
    const prompt =
      "prompt" in config
        ? config.prompt
        : {
            ...config.base,
            identity: renderSubagentPrefixPrompt({ sessionIds: options.sessionIds }),
            agent: composeAgentInstructions(persona, capabilities),
          };
    const agents = capabilities.delegation.available
      ? {
          ...options.agents,
          supervisor: options.supervisor,
          callerId: options.id,
          persona,
          cwd: config.workingDirectory,
          parentPrompt: prompt,
          includeAgentContext: policy.includeAgentContext,
          autoCompactThresholdTokens: settings.autoCompactThresholdTokens,
          defaultAutoCompactThresholdTokens: policy.defaultAutoCompactThresholdTokens,
        }
      : undefined;
    this.jobs = options.jobs.create();
    try {
      this.agent = new AgentRuntime({
        readState: () => options.store.read(options.id),
        agentId: options.id,
        spec: createAgentSpec({
          autoCompactThresholdTokens: settings.effectiveAutoCompactThresholdTokens,
          ...resolveAgentModel(persona, options.config, {
            deps: options.deps,
          }),
          systemPrompt: agentSystemPrompt(prompt),
          modelNotice: prompt.modelNotice,
          tools: ToolCatalog.createSubagentRegistry({
            backend: options.backend,
            cwd: config.workingDirectory,
            home: options.agents.home,
            config: options.config,
            bashJobs: this.jobs.bashJobs,
            codeJobs: this.jobs.codeJobs,
            history: options.history,
            transcript: options.supervisor.scope(options.id),
            mcp: options.mcp,
            notifications: new NotificationInbox(createMemoryInboxStore()),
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
      this.agentConfig = structuredClone({
        runtime: "native",
        model: modelSnapshot(model),
        modelContextKey: this.agent.modelContextKey,
        workingDirectory,
        settings,
        policy,
        prompt,
      });
    } catch (error) {
      this.jobs.release();
      throw error;
    }
  }

  openHistory(sourceId?: string): void {
    this.historySink = this.options.openHistory?.(sourceId);
  }

  forkConfig(sessionIds: string[]): NativeSubagentConfig {
    const { workingDirectory, settings, policy, prompt } = this.agentConfig;
    return {
      kind: "native",
      workingDirectory,
      model: this.boundModel,
      settings,
      policy,
      prompt: { ...prompt, identity: renderSubagentPrefixPrompt({ sessionIds }) },
    };
  }

  async readTranscript<R extends TranscriptRequest>(
    request: R,
  ): Promise<TranscriptAnswers[R["type"]]> {
    const log = this.options.store.transcript(this.options.id);
    return answerTranscriptRequest(log.entries(), request);
  }

  setModelHeaders(headers: NativeSubagentConfig["model"]["headers"]): void {
    if (headers) this.boundModel.headers = { ...headers };
    else delete this.boundModel.headers;
  }

  get model() {
    return {
      provider: this.boundModel.provider,
      id: this.boundModel.id,
      reasoning: this.agent.spec.attribution.reasoningEffort,
    };
  }

  get contextWindow(): number {
    return this.boundModel.contextWindow;
  }
  runTurn(options: AgentRunOptions) {
    this.toolPresentations.clear();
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
      return;
    }

    if (event.type === "tool_call_admitted" && event.blocked) {
      await this.emitSettledToolActivity(
        event.toolCall.name,
        "blocked",
        event.blocked.activity.presentation,
      );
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
