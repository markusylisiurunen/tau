import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  formatAutoCompactThreshold,
  parseAutoCompactThreshold,
} from "../core/commands/auto_compact.js";
import { type AutomationAction, automationChoices } from "../core/commands/automations.js";
import {
  type CommandDispatchContext,
  type CommandRegistry,
  createCommandRegistry,
} from "../core/commands/index.js";
import { getElevenLabsApiKey, getOpenAIApiKey } from "../core/config/index.js";
import type { ClientConfig } from "../core/config/ownership.js";
import type {
  DiffReviewSnapshotSource,
  StartedDiffReviewBridge,
} from "../core/diff_review/index.js";
import {
  captureDiffReviewSnapshot,
  DiffReviewBridge,
  type DiffReviewToolLauncher,
} from "../core/diff_review/index.js";
import { buildDiffReviewInstructions } from "../core/diff_review/review_instructions.js";
import type { HistoryDiagnostic } from "../core/history/history_manager.js";
import { type CoreDeps, createDefaultCoreDeps } from "../core/runtime/deps.js";
import { getEffectiveAutoCompactThresholdTokens } from "../core/session/auto_compaction_threshold.js";
import { runDirectBashCommand } from "../core/session/direct_bash.js";
import {
  buildToolRunPresentation,
  parseToolRunPresentation,
  TOOL_UI_FACET_VERSION,
} from "../core/tools/presentation.js";
import { TOOL_NAME_BASH } from "../core/tools/tool_names.js";
import { REASONING_LEVELS, type ReasoningEffort } from "../core/types.js";
import { listProjectInstructionFiles } from "../core/utils/context_builder.js";
import { formatAdaptiveNumber, formatCwd, formatTokenWindow } from "../core/utils/format.js";
import { extractAssistantText } from "../core/utils/messages.js";
import {
  cleanupSpeechTranscript,
  nextSpeechCleanupStyle,
  type PreparedSpeechCleanup,
  prepareSpeechCleanup,
  type SpeechCleanupStyle,
} from "../core/utils/speech_cleanup.js";
import {
  getSpeechToTextRecordingMaxDurationMs,
  getSpeechToTextStreamingSampleRate,
  SPEECH_TO_TEXT_CLIENT_MAX_DURATION_MS,
  type SpeechToTextDependencies,
} from "../core/utils/speech_to_text.js";
import { collectSpeechToTextContext } from "../core/utils/speech_to_text_context.js";
import { composeSpeechVocabulary } from "../core/utils/speech_to_text_keywords.js";
import { formatTauUserText, splitTauUserText } from "../core/utils/user_text.js";
import { APP_VERSION } from "../core/version.js";
import { launchBuiltInDiffTool } from "../diff_tool/launcher.js";
import type {
  SessionProtocolCreateParams,
  SessionProtocolDraft,
  SessionProtocolEphemeralMessage,
  SessionProtocolMessage,
  SessionProtocolNativeAgent,
  SessionProtocolPendingUserMessage,
  SessionProtocolSnapshot,
  SessionProtocolToolRun,
} from "../protocol/session_protocol.js";
import {
  allEntries,
  mainAgent,
  pendingUserText,
  workerRuns,
} from "../protocol/session_protocol.js";
import type {
  TauSdkClientToolContext,
  TauSdkClientToolExecutionEnvironment,
  TauSdkSession,
  TauSdkSessionChange,
} from "../sdk/types.js";
import {
  copyAssistantCodeToClipboard,
  copyAssistantTextToClipboard,
} from "./chat_controller/assistant_clipboard.js";
import {
  type DiffReviewReturnedReview,
  DiffReviewService,
} from "./chat_controller/diff_review_service.js";
import { formatDiffReviewUserMessage } from "./chat_controller/diff_review_user_message.js";
import { buildHistoryMessageModel } from "./chat_controller/history_message_model.js";
import { InterruptLifecycle } from "./chat_controller/interrupt_lifecycle.js";
import {
  formatDurationMs,
  formatFooterTokenCount,
  formatSessionCost,
} from "./chat_controller/status_format.js";
import type { ChatInputMode, ChatView, ChatViewInputHandlers } from "./chat_view.js";
import { copyTextToClipboard } from "./clipboard.js";
import { DOUBLE_PRESS_WINDOW_MS } from "./constants.js";
import {
  cleanupListenTempFile,
  createListenTempFilePath,
  createListenTranscription,
  deleteListenTempFile,
  getSpeechToTextApiKeyErrorMessage,
  LISTEN_CAPTURE_START_TIMEOUT_MS,
  LISTEN_RECORDING_MIN_BYTES,
  type ListenRecording,
  type RetainedListenAudio,
  readListenAudio,
  resolveSpeechToTextCredentials,
  startListenAudioCapture,
} from "./listen_capture.js";
import { exportMarkdown } from "./markdown_export.js";
import {
  createSdkDiffSnapshotDeps,
  createSdkToolExecutionBackend,
} from "./session_tool_execution_backend.js";
import { runSpeechPlaybackTask } from "./speech_playback.js";
import type { AppIntroModel } from "./ui/app_intro.js";
import type { ChatMessageModel } from "./ui/chat_message_model.js";
import type { EditorSubmissionMode } from "./ui/custom_editor.js";
import type { ToolUiModel } from "./ui/tool_ui_model.js";

export type SessionChatControllerOptions = {
  view: ChatView;
  session: TauSdkSession;
  createSession?: (input: SessionProtocolCreateParams) => Promise<TauSdkSession>;
  targetLabel: string;
  configuredClientToolNames?: string[];
  config: ClientConfig;
  diffToolLauncher?: DiffReviewToolLauncher;
  deps?: CoreDeps;
  speechToTextDeps?: SpeechToTextDependencies;
  themeIds?: string[];
  onExit?: () => void;
};

const TRANSCRIPTION_GUIDANCE =
  "Some or all of this message may have been transcribed from speech and may contain misheard words or other transcription errors.";

const MCP_UNAVAILABLE_EXPLANATIONS: Record<
  Extract<SessionProtocolSnapshot["catalog"]["mcp"], { status: "unavailable" }>["reason"],
  string
> = {
  remoteExecution:
    "unavailable: this session runs on a remote machine, but servers would run on the Tau host",
};

const LISTEN_CAPTURE_START_CANCELLED = Symbol("listen capture start cancelled");

type ReasoningSelection = {
  level: ReasoningEffort;
  waitingInputs: string[];
  timer?: ReturnType<typeof setTimeout>;
  saving?: Promise<boolean>;
};

export class SessionChatController {
  private readonly view: ChatView;
  private session: TauSdkSession;
  private readonly createSession?: (input: SessionProtocolCreateParams) => Promise<TauSdkSession>;
  private readonly targetLabel: string;
  private readonly configuredClientToolNames: string[];
  private readonly config: ClientConfig;
  private markdownExportAbortController?: AbortController;
  private readonly diffToolLauncher?: DiffReviewToolLauncher;
  private readonly deps: CoreDeps;
  private readonly speechToTextDeps?: SpeechToTextDependencies;
  private readonly themeIds: string[];
  private readonly commandRegistry: CommandRegistry<CommandDispatchContext>;
  private readonly commandHandlers: CommandDispatchContext;
  private readonly interruptLifecycle = new InterruptLifecycle();
  private readonly diffReviewService: DiffReviewService;
  private snapshot: SessionProtocolSnapshot;
  private readonly renderedMessageIds: string[] = [];
  private readonly viewMessageIds = new Map<string, string>();
  private readonly usedViewMessageIds = new Set<string>();
  private readonly hiddenCommandKeys = new Set<string>();
  private renderSegment = 0;
  private eventUnsubscribe?: () => void;
  private ephemeralUnsubscribe?: () => void;
  private subagentActivitiesUnsubscribe?: () => void;
  private pendingIdleNotification = false;
  private programStatus: "idle" | "working" | "done" | "error" | "clear" = "clear";
  private observationFailed = false;
  private activeShellCommands = 0;
  private interruptTarget?: number | string;
  private pendingSubmissions = 0;
  private compactRequest?: TauSdkSession;
  private reasoningSelection?: ReasoningSelection;
  private localDiffReviewInProgress = false;
  private switchingSessionOrPersona = false;
  private isBashMode = false;
  private isBashIncognito = false;
  private showThinking = false;
  private lastTurnDurationMs = 0;
  private turnTimer?: { interval: ReturnType<typeof setInterval>; startedAt: number };
  private lastEmptySubmitAt?: number;
  private disposed = false;
  private listenRecording?: ListenRecording;
  private retainedListenAudio?: RetainedListenAudio;
  private listenTransition?: Promise<void>;
  private listenStartupAbortController?: AbortController;
  private activeListenTranscription?: ListenRecording["transcription"];
  private activeListenCleanup?: AbortController;
  private preparedListenCleanup?: PreparedSpeechCleanup;
  private listenActivityLabel?: string;
  private listenPreview?: ReturnType<ChatView["beginEditorTextPreview"]>;
  private editorHiddenSystemMessages: string[] = [];
  private submissionHiddenSystemMessages: string[] = [];
  private pendingEditorMutations = 0;
  private speechActivityLabel?: string;
  private autoSpeak = false;
  private pendingAutoSpeak?: AssistantMessage;
  private lastAutoSpeakMessageId?: string;
  private speakTask?: {
    abortController: AbortController;
    completion: Promise<void>;
  };

  constructor(options: SessionChatControllerOptions) {
    this.view = options.view;
    this.session = options.session;
    this.createSession = options.createSession;
    this.snapshot = this.session.state;
    this.targetLabel = options.targetLabel;
    this.configuredClientToolNames = options.configuredClientToolNames ?? [];
    this.config = options.config;
    this.diffToolLauncher = options.diffToolLauncher;
    this.deps = options.deps ?? createDefaultCoreDeps();
    this.speechToTextDeps = options.speechToTextDeps;
    this.themeIds = options.themeIds ?? [];
    this.commandRegistry = createCommandRegistry();
    this.commandHandlers = {
      help: () => this.showHelp(),
      copySessionId: () => this.copySessionId(),
      copyText: () => this.copyLastAssistantText(),
      exportResponse: () => this.exportLastAssistantResponse(),
      copyCode: () => this.copyLastAssistantCode(),
      exit: () => options.onExit?.(),
      newSession: () => this.createNewSession(),
      diff: (argsText) => this.startDiffReview(argsText),
      automations: async (command) => {
        const session = this.session;
        try {
          await session.automations(command);
          if (!this.disposed && session === this.session && command.action === "run")
            this.view.showFooterNotice(`started ${command.id}`, "default");
        } catch (error) {
          if (!this.disposed && session === this.session)
            this.view.addTranscriptNotice(`failed to ${command.action} automation`, "error", [
              formatSessionError(error),
            ]);
        }
      },
      compact: () => this.compactSession(),
      reload: () => this.reloadContent(),
      listen: (action) => this.handleListenCommand(action),
      speak: () => this.speakLastAssistantMessage(),
      autoSpeak: (enabled) => this.setAutoSpeak(enabled),
      autoCompact: (input) => this.setAutoCompactThreshold(input),
      persona: (id) => this.setPersona(id),
      prompt: (id) => this.insertPrompt(id),
      theme: (id) => this.switchTheme(id),
      unknown: () =>
        this.view.addTranscriptNotice("unknown command", "error", ["type /help for commands"]),
    };
    this.diffReviewService = new DiffReviewService({
      view: this.view,
      interruptLifecycle: this.interruptLifecycle,
      refreshStatus: () => this.refreshStatus(),
      startSession: (args) => this.startDiffReviewBridge(args, this.session, this.snapshot),
      onReviewReturned: (review) => this.handleReturnedDiffReview(review, this.session),
    });
  }

  start(): void {
    this.view.setThinkingVisibility(this.showThinking);
    this.view.addMessage({
      type: "app_intro",
      title: `tau v${APP_VERSION} · ${this.snapshot.sessionId}`,
      body: this.buildStartupIntroBody(),
    });
    this.followSession();
  }

  private followSession(): void {
    this.observationFailed = false;
    this.eventUnsubscribe = this.session.subscribe(
      (snapshot, change) => {
        this.snapshot = snapshot;
        if (change) this.onSessionChange(change);
        else {
          this.syncRenderedHistory();
          this.syncProgramStatus();
        }
        for (const [agentId, reason] of Object.entries(snapshot.unavailable)) {
          if (change?.previous.unavailable[agentId] === reason) continue;
          const title =
            agentId === snapshot.sessionId
              ? "agent unavailable"
              : `subagent ${agentId} unavailable`;
          this.view.addTranscriptNotice(title, "error", [reason]);
        }
        this.refreshStatus();
      },
      (error) => {
        this.observationFailed = true;
        this.discardReasoningSelection();
        this.pendingIdleNotification = false;
        this.refreshStatus();
        this.setProgramStatus("error");
        this.view.addTranscriptNotice("failed to follow session", "error", [error.message]);
      },
    );
    this.ephemeralUnsubscribe = this.session.onEphemeral((message) => this.onSdkEphemeral(message));
    this.subagentActivitiesUnsubscribe = this.session.onSubagentActivities(() =>
      this.syncSubagentUi(),
    );
  }

  private stopFollowingSession(): void {
    this.eventUnsubscribe?.();
    this.ephemeralUnsubscribe?.();
    this.subagentActivitiesUnsubscribe?.();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.discardReasoningSelection();
    this.setProgramStatus("clear");
    this.markdownExportAbortController?.abort();
    this.endListenPreview();
    this.stopFollowingSession();
    this.listenStartupAbortController?.abort(LISTEN_CAPTURE_START_CANCELLED);
    this.activeListenTranscription?.abort();
    this.activeListenCleanup?.abort();
    if (this.listenTransition) {
      await this.listenTransition;
    }
    if (this.listenRecording) {
      await this.cancelListenCapture();
    }
    await this.diffReviewService.cancel();
    if (this.speakTask) {
      this.speakTask.abortController.abort();
      await this.speakTask.completion;
    }
    this.stopTurnTimer();
    try {
      await this.session.unobserve();
    } catch {
      // The transport may already be closing; detach is best-effort during UI disposal.
    }
  }

  showSessionConfigWarnings(diagnostic: { cwd: string; warnings: string[] }): void {
    const directory = formatPathForSessionDisplay(
      diagnostic.cwd,
      this.snapshot.executionEnvironment.home,
    );
    this.view.addTranscriptNotice(
      diagnostic.warnings.length === 1 ? "configuration warning" : "configuration warnings",
      "default",
      [`found while loading ${directory}`, ...diagnostic.warnings],
    );
  }

  showHistoryDiagnostic(diagnostic: HistoryDiagnostic): void {
    if (diagnostic.event === "history_recording") {
      const title =
        diagnostic.status === "recovered"
          ? "history recording resumed"
          : diagnostic.status === "dropped"
            ? "some history was not recorded"
            : "history recording delayed";
      const tone = diagnostic.status === "dropped" ? "error" : "default";
      this.view.showFooterNotice(title, tone);
      this.view.addTranscriptNotice(title, tone, [JSON.stringify(diagnostic, null, 2)]);
      return;
    }
    const title = diagnostic.quarantined
      ? "history replication blocked"
      : "history replication delayed";
    const tone = diagnostic.quarantined ? "error" : "default";
    this.view.showFooterNotice(title, tone);
    this.view.addTranscriptNotice(title, tone, [
      JSON.stringify(diagnostic, null, 2),
      ...(diagnostic.quarantined
        ? [
            "inspect blocked sessions with tau history status; retry with tau history retry --session <session-id> on the host",
          ]
        : []),
    ]);
  }

  getInputHandlers(): ChatViewInputHandlers {
    return {
      onCtrlT: () => this.toggleThinkingVisibility(),
      onShiftTab: () => this.cycleReasoningLevel(),
      onCtrlP: () => void this.cyclePersonality(),
      onCtrlS: () => void this.stashEditorToClipboard(),
      onToggleRecording: () => void this.toggleListenCapture(),
      onCycleRecordingStyle: () => this.cycleListenCleanupStyle(),
      recordingShortcut: this.config.speech.recordingShortcut,
      onDisabledSubmit: (mode) => {
        if (this.listenRecording && !this.listenTransition) {
          void this.runListenTransition(() => this.stopListenCapture(mode));
        }
      },
      onCtrlG: () => this.interruptSelectedSubagent(),
      onEscape: () => void this.interrupt(),
      beforeSubmit: (text) => {
        const allowed = this.beforeSubmit(text);
        this.submissionHiddenSystemMessages = allowed ? [...this.editorHiddenSystemMessages] : [];
        return allowed;
      },
      onChange: (text) => this.handleEditorChange(text),
      onSubmit: (text) => void this.handleSubmit(text, this.takeHiddenSystemSubmission()),
      onQueueSubmit: (text) =>
        void this.handleSubmit(text, this.takeHiddenSystemSubmission(), "queue"),
      onAltUp: () => void this.cancelPendingMessagesIntoEditor(),
      onAltDown: () => this.cycleSubagentSelection(),
    };
  }

  private beforeSubmit(text: string): boolean {
    if (this.isBlockingSessionOperationActive()) return false;
    if (!text.trimStart().startsWith("/") || !this.isSingleLineInput(text)) return true;
    const command = this.commandRegistry.parse(text);
    if (command.type === "compact" && this.compactRequest === this.session) return false;
    return (
      command.type === "unknown" ||
      !this.isSessionOperationActive() ||
      this.commandRegistry.allowsDuringStreaming(command)
    );
  }

  private takeHiddenSystemSubmission(): string[] {
    const hiddenSystemMessages = this.submissionHiddenSystemMessages;
    this.submissionHiddenSystemMessages = [];
    this.editorHiddenSystemMessages = [];
    return hiddenSystemMessages;
  }

  private async handleSubmit(
    text: string,
    hiddenSystemMessages: string[] = [],
    mode: EditorSubmissionMode = "steer",
  ): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) {
      if (this.isSessionOperationActive()) {
        return;
      }

      const now = Date.now();
      if (
        this.lastEmptySubmitAt !== undefined &&
        now - this.lastEmptySubmitAt <= DOUBLE_PRESS_WINDOW_MS
      ) {
        this.lastEmptySubmitAt = undefined;
        await this.submitToSession();
      } else {
        this.lastEmptySubmitAt = now;
      }
      return;
    }

    this.lastEmptySubmitAt = undefined;

    if (!this.beforeSubmit(text)) {
      this.view.showFooterNotice("wait for tau to become idle before submitting input", "default");
      return;
    }

    if (trimmed.startsWith("!")) {
      await this.runShellInput(trimmed);
      return;
    }

    if (trimmed.startsWith("/") && this.isSingleLineInput(text)) {
      const parsed = this.commandRegistry.parse(trimmed);
      if (parsed.type !== "unknown") {
        await this.commandRegistry.dispatch(parsed, this.commandHandlers);
        return;
      }
    }

    await this.submitToSession({
      text: formatTauUserText({ text: trimmed, hiddenSystemMessages }),
      mode,
    });
  }

  public async onUserInput(text: string): Promise<void> {
    await this.handleSubmit(text);
  }

  private showHelp(): void {
    this.view.addMessage({
      type: "transcript_text",
      text: this.commandRegistry.buildHelpText({
        contextFiles: this.getContextFilePaths(),
        skills: this.snapshot.catalog.skills,
        themes: this.themeIds,
        recordingShortcut: this.config.speech.recordingShortcut
          ? `${this.config.speech.recordingShortcut.gesture === "double-tap" ? "double-tap " : ""}${this.config.speech.recordingShortcut.key}`
          : "ctrl+y",
        formatPath: (path) =>
          formatPathForSessionDisplay(path, this.snapshot.executionEnvironment.home),
      }),
    });
  }

  private switchTheme(themeId: string): void {
    this.view.updateTheme(themeId);
    this.view.showFooterNotice(`theme set to ${themeId}`, "default");
  }

  private handleEditorChange(text: string): void {
    if (!text.trim()) this.editorHiddenSystemMessages = [];
    else this.submissionHiddenSystemMessages = [];
    const wasBash = this.isBashMode;
    const wasBashIncognito = this.isBashIncognito;

    if (text.trim().length > 0) {
      this.lastEmptySubmitAt = undefined;
    }

    const trimmed = text.trimStart();
    const isIncognito = trimmed.startsWith("!!");
    this.isBashIncognito = isIncognito;
    this.isBashMode = trimmed.startsWith("!") && !isIncognito;

    if (wasBash !== this.isBashMode || wasBashIncognito !== this.isBashIncognito) {
      this.refreshStatus();
    }
  }

  getAutocompleteSources(): {
    automations: (action: AutomationAction) => Promise<Array<{ id: string; label: string }>>;
    personas: () => Array<{ id: string; label?: string }>;
    prompts: () => Array<{ id: string; label: string }>;
    themes: () => Array<{ id: string }>;
    autocompletePaths: (query: string, limit: number) => Promise<string[]>;
    skills: () => string[];
  } {
    return {
      automations: async (action) => {
        const session = this.session;
        try {
          const items =
            action === "disable"
              ? session.state.automations
              : await session.automations({ action: "list" });
          if (this.disposed || session !== this.session) return [];
          const choices = automationChoices(items, action).map((item) => ({
            id: item.id,
            label: item.description || item.execution.type,
          }));
          for (const item of items) {
            if ("diagnostic" in item)
              choices.push({ id: item.id, label: `invalid: ${item.diagnostic}` });
          }
          if (!choices.length)
            this.view.showFooterNotice(`no automations to ${action}.`, "default");
          return choices;
        } catch (error) {
          if (!this.disposed && session === this.session)
            this.view.showFooterNotice(formatSessionError(error), "error");
          return [];
        }
      },
      personas: () =>
        this.snapshot.catalog.personas.map((persona) => ({
          id: persona.id,
          label: persona.label,
        })),
      prompts: () =>
        this.snapshot.catalog.prompts.map((prompt) => ({
          id: prompt.id,
          label: prompt.label,
        })),
      themes: () => this.themeIds.map((id) => ({ id })),
      autocompletePaths: async (query, limit) =>
        (await this.session.autocompletePaths({ query, limit })).paths,
      skills: () => this.snapshot.catalog.skills.map((skill) => skill.name),
    };
  }

  private buildStartupInventorySummary(): string {
    const parts: string[] = [];
    const contextFiles = this.getContextFilePaths();
    if (contextFiles.length > 0) {
      parts.push(`${contextFiles.length} context file${contextFiles.length === 1 ? "" : "s"}`);
    }
    if (this.snapshot.catalog.skills.length > 0) {
      parts.push(`${this.snapshot.catalog.skills.length} skills`);
    }
    if (this.configuredClientToolNames.length > 0) {
      const count = this.configuredClientToolNames.length;
      parts.push(`${count} client tool${count === 1 ? "" : "s"}`);
    }
    const { mcp } = this.snapshot.catalog;
    if (mcp.status === "unavailable") {
      parts.push("MCP unavailable");
    } else if (mcp.servers.length > 0) {
      const count = mcp.servers.length;
      parts.push(`${count} MCP server${count === 1 ? "" : "s"}`);
    }
    return parts.join(" · ");
  }

  private buildStartupIntroBody(): AppIntroModel["body"] {
    const lines: AppIntroModel["body"] = [
      "`/help` commands · `@` files · `@@` skills and agents · `!` or `!!` bash",
    ];

    const summary = this.buildStartupInventorySummary();
    if (summary) lines.push("", summary);

    const contextFiles = this.getContextFilePaths()
      .sort((a, b) => b.split("/").length - a.split("/").length || a.localeCompare(b))
      .map((path) => formatPathForSessionDisplay(path, this.snapshot.executionEnvironment.home));
    if (contextFiles.length > 0) {
      lines.push("", "context files:");
      for (const contextFile of contextFiles) {
        lines.push(`  ${contextFile}`);
      }
    }

    if (this.snapshot.catalog.skills.length > 0) {
      const names = this.snapshot.catalog.skills
        .map((skill) => skill.name)
        .sort((a, b) => a.localeCompare(b));
      lines.push("", "skills:", { names });
    }

    if (this.configuredClientToolNames.length > 0) {
      const names = [...this.configuredClientToolNames].sort((a, b) => a.localeCompare(b));
      lines.push("", "client tools:", { names });
    }

    const { mcp } = this.snapshot.catalog;
    if (mcp.status === "unavailable") {
      lines.push("", "MCP servers:", `  ${MCP_UNAVAILABLE_EXPLANATIONS[mcp.reason]}`);
    } else if (mcp.servers.length > 0) {
      const names = [...mcp.servers].sort((a, b) => a.localeCompare(b));
      lines.push("", "MCP servers:", { names });
    }

    return lines;
  }

  private async runShellInput(trimmed: string): Promise<void> {
    const incognito = trimmed.startsWith("!!");
    const command = trimmed.slice(incognito ? 2 : 1).trim();
    if (!command) return;
    await this.runSessionBashCommand(command, {
      addToContext: !incognito,
      labelOverride: incognito ? "incognito" : "you ran",
    });
  }

  private async runSessionBashCommand(
    command: string,
    options: { addToContext: boolean; labelOverride: string },
  ): Promise<void> {
    const toolCallId = randomUUID();
    const workingDirectory = this.snapshot.executionEnvironment.cwd;
    // Alongside other work, the output is recorded in the background so this card can finish.
    // During a turn, it joins the turn at its next step.
    const duringTurn = this.isSessionOperationActive();
    if (options.addToContext) this.hiddenCommandKeys.add(toolCallId);

    this.activeShellCommands += 1;
    this.view.updateLocalToolUi({
      toolCallId,
      status: "running",
      presentation: buildToolRunPresentation({
        toolName: TOOL_NAME_BASH,
        subject: command,
        metadata: [formatCwd(workingDirectory)],
      }),
    });
    this.refreshStatus();

    try {
      const backend = createSdkToolExecutionBackend({
        executionEnvironment: this.session,
        cwd: this.snapshot.executionEnvironment.cwd,
      });
      const result = await runDirectBashCommand({
        command,
        backend,
        workingDirectory,
        actionLabel: options.labelOverride,
        addToContext: options.addToContext,
        addUserText: async (text) => {
          const recording = this.session.send(text, { mode: "record", clientKey: toolCallId });
          if (!duringTurn) return (await recording).messageId;
          void recording.catch((error) => {
            this.view.addTranscriptNotice("failed to add command output", "error", [
              formatSessionError(error),
            ]);
          });
          return toolCallId;
        },
      });
      this.view.updateLocalToolUi({
        toolCallId,
        status: result.exitCode === 0 ? "succeeded" : "failed",
        presentation: result.presentation,
      });
    } catch (error) {
      const reason = (error as Error).message || "bash failed";
      this.view.updateLocalToolUi({
        toolCallId,
        status: "blocked",
        presentation: buildToolRunPresentation({
          toolName: TOOL_NAME_BASH,
          subject: command,
          details: [{ text: reason }],
          metadata: [formatCwd(workingDirectory)],
        }),
      });
    } finally {
      this.activeShellCommands -= 1;
      this.refreshStatus();
      this.view.requestRender();
    }
  }

  private isLocalCommandOutput(messageId: string): boolean {
    for (const key of this.hiddenCommandKeys) {
      if (this.snapshot.clientKeys[key] === messageId) return true;
    }
    return false;
  }

  private async cancelPendingMessagesIntoEditor(): Promise<void> {
    this.pendingEditorMutations++;
    try {
      const { cancelled } = await this.session.cancelPendingMessages();
      this.restorePendingMessages(cancelled);
    } catch (error) {
      this.view.addTranscriptNotice("failed to cancel pending messages", "error", [
        (error as Error).message,
      ]);
    } finally {
      this.pendingEditorMutations--;
    }
  }

  private restorePendingMessages(cancelled: SessionProtocolPendingUserMessage[]): void {
    if (cancelled.length === 0) return;
    const restored = [
      ...cancelled.filter((message) => message.mode === "steer"),
      ...cancelled.filter((message) => message.mode === "queue"),
    ].map(pendingUserText);
    this.restoreEditorText(restored);
  }

  private restoreEditorText(messages: string[]): void {
    const restored = messages.map(splitTauUserText);
    const draft = splitTauUserText(this.view.getEditorText());
    const hiddenSystemMessages = [
      ...restored.flatMap((message) => message.hiddenSystemMessages),
      ...this.editorHiddenSystemMessages,
      ...draft.hiddenSystemMessages,
    ];
    this.view.setEditorText(
      [...restored, draft]
        .map((message) => message.displayText)
        .filter(Boolean)
        .join("\n\n"),
    );
    this.editorHiddenSystemMessages = hiddenSystemMessages;
    this.view.requestRender();
  }

  private cycleSubagentSelection(): void {
    this.view.cycleSubagentSelection(1);
    this.view.requestRender();
  }

  private async submitToSession(input?: {
    text: string;
    mode: EditorSubmissionMode;
  }): Promise<void> {
    const session = this.session;
    this.pendingSubmissions++;
    try {
      const selection = this.reasoningSelection;
      if (selection) {
        if (input) selection.waitingInputs.push(input.text);
        if (!(await this.flushReasoning(true))) {
          const waiting = selection.waitingInputs.splice(0);
          if (waiting.length && !this.disposed && session === this.session)
            this.restoreEditorText(waiting);
          return;
        }
      }
      if (this.disposed || session !== this.session) return;
      if (input) await session.send(input.text, { mode: input.mode });
      else await session.retry();
    } catch (error) {
      if (this.disposed || session !== this.session) return;
      if (input) this.restoreEditorText([input.text]);
      this.view.addTranscriptNotice(input ? "failed to send message" : "failed to retry", "error", [
        formatSessionError(error),
      ]);
    } finally {
      this.pendingSubmissions--;
      this.refreshStatus();
    }
  }

  private async interrupt(): Promise<void> {
    this.pendingAutoSpeak = undefined;
    if (this.interruptLifecycle.interruptActiveTask()) {
      this.view.showFooterNotice("interrupted", "default");
      return;
    }

    if (
      this.listenStartupAbortController ||
      this.listenRecording ||
      this.listenTransition ||
      this.listenPreview
    ) {
      this.listenStartupAbortController?.abort(LISTEN_CAPTURE_START_CANCELLED);
      this.activeListenTranscription?.abort();
      this.activeListenCleanup?.abort();
      this.endListenPreview();
      this.listenActivityLabel = undefined;
      if (this.listenRecording) {
        void this.runListenTransition(() => this.cancelListenCapture());
      }
      this.refreshStatus();
      return;
    }

    if (this.speakTask) {
      if (!this.speakTask.abortController.signal.aborted) {
        this.speakTask.abortController.abort();
      }
      this.view.showFooterNotice("interrupted", "default");
      return;
    }

    const agent = mainAgent(this.snapshot);
    const compaction = this.activeCompaction;
    const target =
      compaction?.kind === "manualCompaction"
        ? compaction.id
        : this.isAgentRunning && !agent.execution?.interruptRequested
          ? agent.execution?.revision
          : undefined;
    if (target === undefined || this.interruptTarget === target) return;

    const session = this.session;
    this.interruptTarget = target;
    this.pendingEditorMutations++;
    try {
      const result = await session.interrupt();
      if (this.disposed || session !== this.session) return;
      this.restorePendingMessages(result.cancelled);
      if (!result.interrupted && this.interruptTarget === target) this.interruptTarget = undefined;
    } catch (error) {
      if (this.disposed || session !== this.session) return;
      if (this.interruptTarget === target) this.interruptTarget = undefined;
      this.view.addTranscriptNotice("failed to interrupt assistant", "error", [
        (error as Error).message,
      ]);
    } finally {
      this.pendingEditorMutations--;
    }
  }

  private async handleListenCommand(action: "record" | "retry" | "discard"): Promise<void> {
    switch (action) {
      case "record":
        await this.startListenCaptureFromCommand();
        return;
      case "retry":
        await this.retryRetainedListenAudio();
        return;
      case "discard":
        await this.discardRetainedListenAudio();
        return;
    }
  }

  private async toggleListenCapture(): Promise<void> {
    if (this.listenTransition) {
      if (this.listenStartupAbortController) {
        this.listenStartupAbortController.abort(LISTEN_CAPTURE_START_CANCELLED);
        this.view.showFooterNotice("cancelled speech recording startup", "default");
      } else {
        this.view.showFooterNotice("speech recording state change already in progress", "default");
      }
      return;
    }

    if (this.listenRecording) {
      await this.runListenTransition(() => this.stopListenCapture());
      return;
    }

    await this.startListenCaptureFromCommand();
  }

  private cycleListenCleanupStyle(): void {
    const recording = this.listenRecording;
    if (!recording) return;
    recording.cleanupStyle = nextSpeechCleanupStyle(recording.cleanupStyle);
    this.prepareListenCleanup(recording.cleanupStyle);
    this.refreshStatus();
  }

  private prepareListenCleanup(style: SpeechCleanupStyle): void {
    this.preparedListenCleanup?.dispose();
    this.preparedListenCleanup =
      style === "off"
        ? undefined
        : prepareSpeechCleanup({
            style,
            apiKey: getOpenAIApiKey(this.config, this.deps.env.env()),
            webSocketFactory: this.speechToTextDeps?.webSocketFactory,
          });
  }

  private async startListenCaptureFromCommand(): Promise<void> {
    if (this.pendingEditorMutations > 0 || this.pendingSubmissions > 0) {
      this.view.showFooterNotice("wait for the input update before recording", "default");
      return;
    }
    if (this.listenTransition) {
      this.view.showFooterNotice("speech recording state change already in progress", "default");
      return;
    }

    if (this.listenRecording) {
      this.view.showFooterNotice("speech recording already in progress", "default");
      return;
    }

    if (this.listenActivityLabel) {
      this.view.showFooterNotice("speech transcription already in progress", "default");
      return;
    }

    this.pendingAutoSpeak = undefined;
    const abortController = new AbortController();
    this.listenStartupAbortController = abortController;
    try {
      await this.runListenTransition(async () => {
        if (this.speakTask) {
          this.speakTask.abortController.abort();
          await this.speakTask.completion.catch(() => {});
        }
        if (!this.disposed && !abortController.signal.aborted) {
          await this.startListenCapture(abortController);
        }
      });
    } finally {
      if (this.listenStartupAbortController === abortController) {
        this.listenStartupAbortController = undefined;
      }
    }
  }

  private async runListenTransition(task: () => Promise<void>): Promise<void> {
    if (this.listenTransition) {
      return;
    }

    const transition = task();
    this.listenTransition = transition;

    try {
      await transition;
    } finally {
      if (this.listenTransition === transition) {
        this.listenTransition = undefined;
      }
    }
  }

  private async startListenCapture(abortController: AbortController): Promise<void> {
    if (this.deps.env.platform() !== "darwin") {
      this.view.showFooterNotice("/listen is currently supported only on macOS.", "default");
      return;
    }

    if (!resolveSpeechToTextCredentials(this.config, this.deps)) {
      this.view.addTranscriptNotice("speech-to-text is not configured", "error", [
        getSpeechToTextApiKeyErrorMessage("use /listen"),
      ]);
      return;
    }

    this.beginListenPreview();
    const retainedAudio = this.retainedListenAudio;
    let audioPath: string | undefined;
    let transcription: ListenRecording["transcription"] | undefined;
    let completion: ListenRecording["completion"] | undefined;
    try {
      audioPath = await createListenTempFilePath(this.deps);
      if (this.disposed) throw new Error("speech recording startup cancelled");
      abortController.signal.throwIfAborted();
      transcription = this.createSpeechTranscription("streaming");
      this.activeListenTranscription = transcription;
      const capture = startListenAudioCapture({
        deps: this.deps,
        audioPath,
        signal: abortController.signal,
        streamingSampleRate: getSpeechToTextStreamingSampleRate(),
        onAudioChunk: (audio) => transcription?.appendAudio(audio),
      });
      completion = capture.completion;
      await this.waitForListenCaptureStart(capture.started, abortController);
      abortController.signal.throwIfAborted();
      if (retainedAudio) {
        try {
          await deleteListenTempFile(retainedAudio.audioPath);
          if (this.retainedListenAudio === retainedAudio) {
            this.retainedListenAudio = undefined;
          }
        } catch (error) {
          abortController.abort();
          transcription.abort();
          await completion.catch(() => undefined);
          await cleanupListenTempFile(audioPath);
          if (abortController.signal.reason !== LISTEN_CAPTURE_START_CANCELLED && !this.disposed) {
            this.view.addTranscriptNotice("failed to replace retained recording", "error", [
              (error as Error).message,
              `recording retained at ${retainedAudio.audioPath}`,
            ]);
          }
          return;
        }
      }

      abortController.signal.throwIfAborted();
      const recording: ListenRecording = {
        audioPath,
        startedAt: Date.now(),
        stopRequested: false,
        abortController,
        completion,
        transcription,
        cleanupStyle: this.config.speech.cleanupStyle ?? "off",
      };
      recording.maxDurationTimeout = setTimeout(() => {
        if (this.listenRecording !== recording || this.listenTransition) return;
        void this.runListenTransition(() => this.stopListenCapture());
      }, getSpeechToTextRecordingMaxDurationMs());
      this.listenRecording = recording;
      this.prepareListenCleanup(recording.cleanupStyle);
      this.refreshStatus();
      void this.watchListenRecording(recording);
    } catch (err) {
      const cancelled =
        this.disposed || abortController.signal.reason === LISTEN_CAPTURE_START_CANCELLED;
      abortController.abort();
      transcription?.abort();
      await completion?.catch(() => undefined);
      if (audioPath) {
        await cleanupListenTempFile(audioPath);
      }
      if (!cancelled) {
        this.view.addTranscriptNotice("failed to start recording", "error", [
          (err as Error).message,
        ]);
      }
    } finally {
      this.activeListenTranscription = undefined;
      if (!this.listenRecording) this.endListenPreview();
    }
  }

  private async waitForListenCaptureStart(
    started: Promise<void>,
    abortController: AbortController,
  ): Promise<void> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        started,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => {
            const error = new Error("timed out waiting for microphone audio");
            abortController.abort(error);
            reject(error);
          }, LISTEN_CAPTURE_START_TIMEOUT_MS);
          timeout.unref?.();
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  private async stopListenCapture(mode?: EditorSubmissionMode): Promise<void> {
    const recording = this.listenRecording;
    if (!recording) return;

    const preview = this.listenPreview;
    recording.stopRequested = true;
    this.clearListenRecordingMaxDurationTimeout(recording);
    this.listenRecording = undefined;
    this.activeListenTranscription = recording.transcription;
    this.refreshStatus();
    recording.abortController.abort();

    try {
      try {
        await recording.completion;
      } catch (err) {
        if (this.listenPreview === preview) {
          this.view.addTranscriptNotice("failed to record audio", "error", [
            (err as Error).message,
          ]);
        }
        recording.transcription.abort();
        this.endListenPreview();
        await cleanupListenTempFile(recording.audioPath);
        return;
      }
      if (this.listenPreview !== preview || this.disposed) {
        recording.transcription.abort();
        await cleanupListenTempFile(recording.audioPath);
        return;
      }

      const durationMs = Math.min(
        Math.max(Date.now() - recording.startedAt, 0),
        SPEECH_TO_TEXT_CLIENT_MAX_DURATION_MS,
      );
      const transcribed = await this.transcribeListenAudioFile(
        { audioPath: recording.audioPath, durationMs, cleanupStyle: recording.cleanupStyle },
        recording.transcription,
      );
      if (mode && transcribed && !this.disposed) this.view.submitEditor(mode);
    } finally {
      this.activeListenTranscription = undefined;
    }
  }

  private async retryRetainedListenAudio(): Promise<void> {
    if (this.pendingEditorMutations > 0 || this.pendingSubmissions > 0) {
      this.view.showFooterNotice("wait for the input update before transcribing", "default");
      return;
    }
    if (this.listenRecording || this.listenTransition || this.listenActivityLabel) {
      this.view.showFooterNotice("speech recording state change already in progress", "default");
      return;
    }

    const retainedAudio = this.retainedListenAudio;
    if (!retainedAudio) {
      this.view.showFooterNotice("no failed speech recording to retry", "default");
      return;
    }

    await this.runListenTransition(async () => {
      await this.transcribeListenAudioFile(retainedAudio);
    });
  }

  private async discardRetainedListenAudio(): Promise<void> {
    if (this.listenRecording || this.listenTransition || this.listenActivityLabel) {
      this.view.showFooterNotice("speech recording state change already in progress", "default");
      return;
    }

    const retainedAudio = this.retainedListenAudio;
    if (!retainedAudio) {
      this.view.showFooterNotice("no failed speech recording to discard", "default");
      return;
    }

    try {
      await deleteListenTempFile(retainedAudio.audioPath);
      if (this.retainedListenAudio === retainedAudio) {
        this.retainedListenAudio = undefined;
      }
      this.view.showFooterNotice("discarded retained speech recording", "default");
    } catch (error) {
      this.view.addTranscriptNotice("failed to discard speech recording", "error", [
        (error as Error).message,
        `recording retained at ${retainedAudio.audioPath}`,
      ]);
    }
  }

  private beginListenPreview(): void {
    this.listenPreview = this.view.beginEditorTextPreview();
    this.view.setEditorInputEnabled(false);
  }

  private endListenPreview(): void {
    this.preparedListenCleanup?.dispose();
    this.preparedListenCleanup = undefined;
    const preview = this.listenPreview;
    this.listenPreview = undefined;
    preview?.cancel();
    this.view.setEditorInputEnabled(true);
  }

  private createSpeechTranscription(mode: "streaming" | "file"): ListenRecording["transcription"] {
    const credentials = resolveSpeechToTextCredentials(this.config, this.deps);
    if (!credentials) {
      throw new Error(getSpeechToTextApiKeyErrorMessage("transcribe speech"));
    }
    const preview = this.listenPreview;
    return createListenTranscription({
      credentials,
      vocabulary: composeSpeechVocabulary(
        this.snapshot.catalog.speechVocabulary,
        this.config.speech.personalVocabulary,
      ),
      mode,
      context: collectSpeechToTextContext(mainAgent(this.snapshot)),
      speechToTextDeps: this.speechToTextDeps,
      onProgress: (text) => {
        if (preview && this.listenPreview === preview) preview.update(text);
      },
    });
  }

  private async transcribeListenAudioFile(
    recording: RetainedListenAudio,
    transcription?: ListenRecording["transcription"],
  ): Promise<boolean> {
    const { audioPath } = recording;
    if (this.disposed) {
      transcription?.abort();
      if (this.retainedListenAudio?.audioPath === audioPath) {
        this.retainedListenAudio = undefined;
      }
      await cleanupListenTempFile(audioPath);
      return false;
    }
    if (!this.listenPreview) this.beginListenPreview();
    const preview = this.listenPreview!;
    try {
      if (recording.durationMs > SPEECH_TO_TEXT_CLIENT_MAX_DURATION_MS) {
        transcription?.abort();
        this.retainedListenAudio = recording;
        this.view.addTranscriptNotice("failed to transcribe speech", "error", [
          "audio is longer than 20 minutes",
          `recording retained at ${audioPath}`,
          "run /listen discard to delete it",
        ]);
        return false;
      }

      let audio: Buffer;
      try {
        audio = await readListenAudio(audioPath);
      } catch (error) {
        transcription?.abort();
        if (this.listenPreview === preview) {
          this.view.addTranscriptNotice("failed to read speech recording", "error", [
            (error as Error).message,
          ]);
        }
        if (this.retainedListenAudio?.audioPath === audioPath) {
          this.retainedListenAudio = undefined;
        }
        await cleanupListenTempFile(audioPath);
        return false;
      }

      if (this.disposed || this.listenPreview !== preview) {
        transcription?.abort();
        if (this.retainedListenAudio?.audioPath === audioPath) {
          this.retainedListenAudio = undefined;
        }
        await cleanupListenTempFile(audioPath);
        return false;
      }
      if (audio.byteLength < LISTEN_RECORDING_MIN_BYTES) {
        transcription?.abort();
        this.view.showFooterNotice("recording too short, try again", "default");
        if (this.retainedListenAudio?.audioPath === audioPath) {
          this.retainedListenAudio = undefined;
        }
        await cleanupListenTempFile(audioPath);
        return false;
      }

      let activeTranscription = transcription;
      let text: string;
      this.listenActivityLabel = "transcribing voice input";
      this.refreshStatus();
      try {
        activeTranscription ??= this.createSpeechTranscription("file");
        this.activeListenTranscription = activeTranscription;
        text = await activeTranscription.finish({
          audio,
          mimeType: "audio/wav",
        });
        if (this.listenPreview !== preview) return false;
        this.retainedListenAudio = undefined;
        try {
          await deleteListenTempFile(audioPath);
        } catch (error) {
          this.view.addTranscriptNotice("failed to delete speech recording", "error", [
            (error as Error).message,
            `recording remains at ${audioPath}; delete it manually`,
          ]);
        }
        if (this.listenPreview !== preview) return false;
      } catch (error) {
        if (this.listenPreview !== preview) return false;
        this.retainedListenAudio = recording;
        this.view.addTranscriptNotice("failed to transcribe speech", "error", [
          (error as Error).message,
          `recording retained at ${audioPath}`,
          "run /listen retry to try again, or /listen discard to delete it",
        ]);
        return false;
      } finally {
        activeTranscription?.abort();
        if (this.activeListenTranscription === activeTranscription) {
          this.activeListenTranscription = undefined;
        }
        this.listenActivityLabel = undefined;
        this.refreshStatus();
      }

      const cleanup = await this.cleanupListenTranscript(text, recording.cleanupStyle, preview);
      if (!cleanup || this.listenPreview !== preview) return false;
      preview.commit(cleanup.text);
      if (
        cleanup.text.trim() &&
        !this.editorHiddenSystemMessages.includes(TRANSCRIPTION_GUIDANCE)
      ) {
        this.editorHiddenSystemMessages.push(TRANSCRIPTION_GUIDANCE);
      }
      return !cleanup.failed && Boolean(cleanup.text.trim());
    } finally {
      if (this.listenPreview !== preview) {
        if (this.retainedListenAudio?.audioPath === audioPath) {
          this.retainedListenAudio = undefined;
        }
        await cleanupListenTempFile(audioPath);
      } else {
        this.endListenPreview();
      }
    }
  }

  private async cleanupListenTranscript(
    transcript: string,
    style: SpeechCleanupStyle,
    preview: ReturnType<ChatView["beginEditorTextPreview"]>,
  ): Promise<{ text: string; failed: boolean } | undefined> {
    if (style === "off" || !transcript.trim()) return { text: transcript, failed: false };
    preview.update(transcript);
    const abortController = new AbortController();
    this.activeListenCleanup = abortController;
    this.listenActivityLabel = "cleaning up voice input";
    this.refreshStatus();
    try {
      const input = {
        transcript,
        context: collectSpeechToTextContext(mainAgent(this.snapshot)),
        vocabulary: composeSpeechVocabulary(
          this.snapshot.catalog.speechVocabulary,
          this.config.speech.personalVocabulary,
        ),
        signal: abortController.signal,
      };
      const text = this.preparedListenCleanup
        ? await this.preparedListenCleanup.finish(input)
        : await cleanupSpeechTranscript({
            ...input,
            style,
            apiKey: getOpenAIApiKey(this.config, this.deps.env.env()),
            fetchImpl: this.speechToTextDeps?.fetchImpl,
          });
      if (abortController.signal.aborted || this.listenPreview !== preview) return undefined;
      return { text, failed: false };
    } catch (error) {
      if (abortController.signal.aborted || this.listenPreview !== preview) return undefined;
      this.view.addTranscriptNotice("failed to clean up speech", "error", [
        (error as Error).message,
        "inserted the transcript without cleanup",
      ]);
      return { text: transcript, failed: true };
    } finally {
      if (this.activeListenCleanup === abortController) this.activeListenCleanup = undefined;
      this.listenActivityLabel = undefined;
      this.refreshStatus();
    }
  }

  private async cancelListenCapture(): Promise<void> {
    const recording = this.listenRecording;
    if (!recording) return;

    recording.stopRequested = true;
    this.clearListenRecordingMaxDurationTimeout(recording);
    this.listenRecording = undefined;
    this.endListenPreview();
    this.refreshStatus();

    recording.abortController.abort();
    recording.transcription.abort();
    try {
      await recording.completion;
    } catch {
      // ignore disposal errors
    }
    await cleanupListenTempFile(recording.audioPath);
  }

  private async watchListenRecording(recording: ListenRecording): Promise<void> {
    try {
      const result = await recording.completion;
      this.clearListenRecordingMaxDurationTimeout(recording);
      if (this.listenRecording !== recording || recording.stopRequested) return;

      this.listenRecording = undefined;
      recording.transcription.abort();
      this.endListenPreview();
      this.refreshStatus();
      const detail =
        result.exitCode !== null
          ? `ffmpeg exited with code ${result.exitCode}`
          : result.closeSignal
            ? `ffmpeg terminated by signal ${result.closeSignal}`
            : "ffmpeg exited";
      this.view.addTranscriptNotice("recording stopped unexpectedly", "error", [detail]);
      await cleanupListenTempFile(recording.audioPath);
    } catch (err) {
      this.clearListenRecordingMaxDurationTimeout(recording);
      if (this.listenRecording !== recording || recording.stopRequested) return;

      this.listenRecording = undefined;
      recording.transcription.abort();
      this.endListenPreview();
      this.refreshStatus();
      const error = err as NodeJS.ErrnoException;
      if (error.code === "ENOENT") {
        this.view.addTranscriptNotice("ffmpeg not found", "error", [
          "install it with: brew install ffmpeg",
        ]);
      } else {
        this.view.addTranscriptNotice("failed to record audio", "error", [error.message]);
      }
      await cleanupListenTempFile(recording.audioPath);
    }
  }

  private clearListenRecordingMaxDurationTimeout(recording: ListenRecording): void {
    if (!recording.maxDurationTimeout) return;
    clearTimeout(recording.maxDurationTimeout);
    recording.maxDurationTimeout = undefined;
  }

  private async createNewSession(): Promise<void> {
    if (this.isSessionOperationActive()) {
      this.view.showFooterNotice(
        "cannot create a new session while another session operation is running",
        "default",
      );
      return;
    }

    if (!this.createSession) {
      this.view.addTranscriptNotice("cannot create a new session", "error");
      return;
    }

    const { settings } = mainAgent(this.snapshot);
    const createInput: SessionProtocolCreateParams = {
      executionEnvironment: this.createExecutionEnvironmentInputFromSnapshot(),
      attributes: {
        source: "tui",
        ...(this.snapshot.attributes.repository
          ? { repository: this.snapshot.attributes.repository }
          : {}),
      },
      personaId: settings.personaId,
      ...(settings.reasoning !== undefined ? { reasoning: settings.reasoning } : {}),
    };
    this.switchingSessionOrPersona = true;
    this.discardReasoningSelection();
    this.refreshStatus();

    try {
      const nextSession = await this.createSession(createInput);
      if (this.disposed) {
        await nextSession.unobserve();
        return;
      }
      const previousSession = this.session;
      this.stopFollowingSession();
      this.stopTurnTimer();
      this.lastTurnDurationMs = 0;
      this.interruptTarget = undefined;
      this.pendingIdleNotification = false;
      this.autoSpeak = false;
      this.pendingAutoSpeak = undefined;
      this.lastAutoSpeakMessageId = undefined;
      this.setProgramStatus("clear");
      this.session = nextSession;
      this.snapshot = nextSession.state;
      this.view.resetToolUiSession();
      this.view.clearFooterNotice();
      this.startLocalUiSession();
      this.addSessionIdentityMessage();
      this.followSession();

      try {
        await previousSession.unobserve();
      } catch (detachError) {
        this.view.addTranscriptNotice("failed to detach previous session", "error", [
          (detachError as Error).message,
        ]);
      }
    } catch (error) {
      this.view.addTranscriptNotice("failed to create session", "error", [
        (error as Error).message,
      ]);
    } finally {
      this.switchingSessionOrPersona = false;
      this.refreshStatus();
    }
  }

  private createExecutionEnvironmentInputFromSnapshot(): SessionProtocolCreateParams["executionEnvironment"] {
    const snapshot = this.snapshot.executionEnvironment;
    switch (snapshot.kind) {
      case "local":
        return { kind: "local", cwd: snapshot.cwd };
      case "fly-sprite":
        return {
          kind: "fly-sprite",
          spriteName: snapshot.spriteName,
          cwd: snapshot.cwd,
        };
    }
  }

  private onSdkEphemeral(message: SessionProtocolEphemeralMessage): void {
    const event = message.event;
    if (event.type === "feedback.notice") {
      this.view.showFooterNotice(event.title, event.tone, event.durationMs);
    }
  }

  private onSessionChange(change: TauSdkSessionChange): void {
    const { previous } = change;
    const before = mainAgent(previous);
    const current = mainAgent(this.snapshot);
    const resync = change.type === "resync";
    const invalidatesSpeech =
      resync ||
      change.events.some(
        (event) => event.type === "context.compacted" && event.agentId === current.id,
      );
    if (invalidatesSpeech) this.pendingAutoSpeak = undefined;
    if (resync) this.view.clearFooterNotice();
    if (resync || current !== before) this.syncRenderedHistory(resync ? undefined : before);
    if (
      this.reasoningSelection &&
      (before.settings.personaId !== current.settings.personaId ||
        !isDeepStrictEqual(before.model, current.model) ||
        !isDeepStrictEqual(
          before.policy.allowedReasoningLevels,
          current.policy.allowedReasoningLevels,
        ))
    ) {
      this.discardReasoningSelection();
    }
    if (
      before.lifecycle === "running" &&
      current.lifecycle === "idle" &&
      !previous.unavailable[current.id]
    ) {
      this.pendingIdleNotification = true;
    }
    if (this.snapshot.unavailable[current.id]) this.pendingIdleNotification = false;
    if (
      resync ||
      change.events.some((event) => "agentId" in event && event.agentId !== current.id)
    ) {
      this.syncSubagentUi();
    }
    this.syncProgramStatus(previous);
    if (this.autoSpeak && !invalidatesSpeech) {
      if (before.lifecycle !== "running" && current.lifecycle === "running") {
        this.pendingAutoSpeak = undefined;
        this.speakTask?.abortController.abort();
        this.lastAutoSpeakMessageId = lastAssistantEntry(current)?.id;
      }
      if (
        before.lifecycle === "running" &&
        current.lifecycle === "idle" &&
        current.idleReason?.status === "completed"
      ) {
        this.queueAutoSpeak();
      }
    }
  }

  private syncRenderedHistory(previous?: SessionProtocolNativeAgent): void {
    const agent = mainAgent(this.snapshot);
    if (
      previous &&
      agent.timeline.items === previous.timeline.items &&
      agent.windows === previous.windows
    ) {
      if (agent.draft && agent.draft !== previous.draft) {
        this.view.updateAssistantMessage(
          this.getViewMessageId(agent.draft.id),
          draftModel(agent.draft),
        );
      }
      if (agent.tools !== previous.tools || agent.facets !== previous.facets) {
        for (const item of agent.timeline.items) {
          if (item.type !== "tool") continue;
          const tool = agent.tools[item.toolId]!;
          if (toolChanged(previous, agent, tool)) {
            this.view.updateMessage(this.getViewMessageId(item.id), {
              type: "tool",
              tool: buildToolUiModel(this.snapshot, tool),
            });
          }
        }
      }
      return;
    }

    const entries = new Map(allEntries(agent).map((entry) => [entry.id, entry]));
    let index = 0;
    const render = (id: string, build: () => ChatMessageModel | undefined, changed = false) => {
      const viewId = this.getViewMessageId(id);
      const existing = this.renderedMessageIds[index] === viewId;
      if (existing && previous && !changed) {
        index++;
        return;
      }
      const model = build();
      if (!model) return;
      // A discarded preview or a newly inserted outcome can shift the remaining rows.
      if (!existing) {
        if (index < this.renderedMessageIds.length)
          this.view.removeMessages(this.renderedMessageIds.splice(index));
        this.renderedMessageIds.push(this.view.addMessage(model, viewId));
      } else if (model.type === "assistant" || model.type === "assistant_partial") {
        this.view.updateAssistantMessage(viewId, model);
      } else {
        this.view.updateMessage(viewId, model);
      }
      index++;
    };
    for (const item of agent.timeline.items) {
      if (item.type === "message") {
        const { draft } = agent;
        if (draft?.id === item.messageId) {
          // Even an empty draft holds its position ahead of any streaming tools.
          render(item.messageId, () => draftModel(draft), draft !== previous?.draft);
          continue;
        }
        if (this.isLocalCommandOutput(item.messageId)) continue;
        const entry = entries.get(item.messageId)!;
        const message = entry.message;
        if (message.role === "toolResult" && agent.tools[message.toolCallId]) continue;
        render(entry.id, () => buildHistoryMessageModel(message), previous?.draft?.id === entry.id);
        if (message.role === "assistant") {
          const notice = getMessageOutcomeNotice(message);
          if (notice) render(`presentation:outcome:${entry.id}`, () => notice);
        }
      } else if (item.type === "tool") {
        const tool = agent.tools[item.toolId]!;
        render(
          item.id,
          () => ({ type: "tool", tool: buildToolUiModel(this.snapshot, tool) }),
          !previous || toolChanged(previous, agent, tool),
        );
      } else if (item.type === "notice") {
        const { title, content, severity, kind } = item.notice;
        render(item.id, () => ({
          type: "transcript_notice",
          title,
          showAll: kind === "notifications",
          ...(content ? { content } : {}),
          tone: severity === "error" ? "error" : "default",
        }));
      }
    }
    if (index < this.renderedMessageIds.length)
      this.view.removeMessages(this.renderedMessageIds.splice(index));
  }

  private getViewMessageId(protocolId: string): string {
    const existingId = this.viewMessageIds.get(protocolId);
    if (existingId) return existingId;

    let viewId = protocolId;
    if (this.usedViewMessageIds.has(viewId)) {
      const baseId = `timeline-segment:${this.renderSegment}:${protocolId}`;
      viewId = baseId;
      for (let suffix = 2; this.usedViewMessageIds.has(viewId); suffix += 1) {
        viewId = `${baseId}:${suffix}`;
      }
    }
    this.viewMessageIds.set(protocolId, viewId);
    this.usedViewMessageIds.add(viewId);
    return viewId;
  }

  private setProgramStatus(state: typeof this.programStatus): void {
    if (state === this.programStatus) return;
    this.programStatus = state;
    this.view.setProgramStatus(state);
  }

  private syncProgramStatus(previous?: SessionProtocolSnapshot): void {
    if (this.disposed) return;
    const agent = mainAgent(this.snapshot);
    if (!previous || mainAgent(previous).pendingUserMessages !== agent.pendingUserMessages) {
      this.view.setPendingUserMessages(
        agent.pendingUserMessages.messages.filter((m) => m.mode !== "record"),
      );
    }
    if (agent.lifecycle === "running") {
      this.setProgramStatus(this.snapshot.unavailable[agent.id] ? "error" : "working");
      return;
    }
    if (
      previous &&
      mainAgent(previous).lifecycle === "idle" &&
      mainAgent(previous).execution?.revision === agent.execution?.revision
    )
      return;
    if (agent.execution?.finishedAt !== undefined && !this.isWorking) {
      this.stopTurnTimer();
      this.lastTurnDurationMs = agent.execution.finishedAt - agent.execution.startedAt;
    }
    const reason = agent.idleReason;
    if (reason?.status === "failed" || reason?.status === "blocked") {
      if (reason.status === "blocked" || this.getLastAssistantMessage()?.stopReason !== "error") {
        this.view.addTranscriptNotice("failed to run assistant", "error", [reason.message]);
      }
      this.setProgramStatus("error");
    } else {
      this.setProgramStatus(previous && reason?.status === "completed" ? "done" : "idle");
    }
  }

  private syncSubagentUi(): void {
    const { agents } = this.session.subagentActivities;
    this.view.reconcileSubagentUiSession(
      workerRuns(this.snapshot)
        .filter(({ id }) => !this.snapshot.unavailable[id])
        .map((state) => {
          const activity = agents[state.id];
          return {
            state,
            activities: activity?.runRevision === state.run.revision ? activity.activities : [],
          };
        }),
    );
  }

  private sendPendingIdleNotification(): void {
    if (
      !this.pendingIdleNotification ||
      this.isWorking ||
      mainAgent(this.snapshot).pendingUserMessages.messages.length > 0
    ) {
      return;
    }

    this.pendingIdleNotification = false;
    this.view.sendTerminalNotification("tau is waiting for your input");
  }

  private get isAgentRunning(): boolean {
    return (
      !this.observationFailed &&
      !this.snapshot.unavailable[this.snapshot.sessionId] &&
      mainAgent(this.snapshot).lifecycle === "running"
    );
  }

  private get isWorking(): boolean {
    return this.isAgentRunning || this.activeShellCommands > 0 || this.localDiffReviewInProgress;
  }

  private isSessionOperationActive(): boolean {
    return this.isWorking || this.pendingSubmissions > 0 || this.isBlockingSessionOperationActive();
  }

  private isBlockingSessionOperationActive(): boolean {
    return (
      this.activeCompaction?.kind === "manualCompaction" ||
      this.localDiffReviewInProgress ||
      this.switchingSessionOrPersona
    );
  }

  private startLocalUiSession(): void {
    this.renderSegment += 1;
    this.viewMessageIds.clear();
    this.hiddenCommandKeys.clear();
    this.renderedMessageIds.splice(0);
    this.view.addMessage({ type: "session_divider", label: "new session" });
  }

  private addSessionIdentityMessage(): void {
    this.view.addTranscriptNotice("session id", "default", [this.snapshot.sessionId]);
  }

  private toggleThinkingVisibility(): void {
    this.showThinking = !this.showThinking;
    this.view.setThinkingVisibility(this.showThinking);
    this.view.showFooterNotice(
      this.showThinking ? "thoughts visible" : "thoughts hidden",
      "default",
    );
  }

  private async cyclePersonality(): Promise<void> {
    const personas = this.snapshot.catalog.personas;
    if (personas.length === 0) {
      this.view.showFooterNotice("no personas available.", "default");
      return;
    }

    const current = mainAgent(this.snapshot).settings.personaId.toLowerCase();
    const currentIndex = personas.findIndex((persona) => persona.id.toLowerCase() === current);
    const next = personas[(currentIndex + 1 + personas.length) % personas.length]!;
    await this.setPersona(next.id);
  }

  private async setAutoCompactThreshold(input: string): Promise<void> {
    try {
      const threshold = parseAutoCompactThreshold(input);
      if (threshold !== undefined) {
        await this.session.setAutoCompactThreshold(threshold);
      }
      this.view.addTranscriptNotice("auto-compact", "default", [
        formatAutoCompactThreshold(mainAgent(this.snapshot).settings),
        ...(threshold !== undefined
          ? ["the agent checks this threshold before the next model call."]
          : []),
      ]);
    } catch (error) {
      this.view.addTranscriptNotice("failed to set auto-compact", "error", [
        (error as Error).message,
      ]);
    }
  }

  private cycleReasoningLevel(): void {
    if (this.disposed || this.switchingSessionOrPersona || this.observationFailed) return;
    const allowed = this.getAllowedReasoningLevels();
    const confirmed = mainAgent(this.snapshot).settings.reasoning ?? "none";
    this.reasoningSelection ??= { level: confirmed, waitingInputs: [] };
    const selection = this.reasoningSelection;
    selection.level = allowed[(allowed.indexOf(selection.level) + 1) % allowed.length]!;
    clearTimeout(selection.timer);
    if (!selection.saving && selection.level === confirmed) {
      this.reasoningSelection = undefined;
    } else {
      selection.timer = setTimeout(() => {
        selection.timer = undefined;
        void this.flushReasoning(false);
      }, 300);
    }
    this.refreshStatus();
  }

  private discardReasoningSelection(): void {
    clearTimeout(this.reasoningSelection?.timer);
    this.reasoningSelection = undefined;
  }

  private async flushReasoning(immediate: boolean): Promise<boolean> {
    while (this.reasoningSelection) {
      const selection = this.reasoningSelection;
      // A newer keypress gets its own debounce unless input is waiting to be sent.
      if (selection.timer && !immediate) break;
      clearTimeout(selection.timer);
      selection.timer = undefined;
      if (!selection.saving) {
        if (selection.level === (mainAgent(this.snapshot).settings.reasoning ?? "none")) {
          this.discardReasoningSelection();
          this.refreshStatus();
          break;
        }
        selection.saving = this.saveReasoning(selection, selection.level);
      }
      if (!(await selection.saving)) return false;
    }
    return true;
  }

  private async saveReasoning(
    selection: ReasoningSelection,
    level: ReasoningEffort,
  ): Promise<boolean> {
    try {
      await this.session.setReasoning(level);
      if (selection !== this.reasoningSelection) return false;
      if (
        selection.level === level &&
        (mainAgent(this.snapshot).settings.reasoning ?? "none") !== level
      ) {
        throw new Error(
          "the session has a different reasoning effort. check it before submitting again",
        );
      }
      return true;
    } catch (error) {
      if (selection !== this.reasoningSelection) return false;
      this.view.addTranscriptNotice("failed to change reasoning", "error", [
        formatSessionError(error),
      ]);
      return selection.level !== level;
    } finally {
      selection.saving = undefined;
      if (selection === this.reasoningSelection && selection.level === level) {
        this.discardReasoningSelection();
        this.refreshStatus();
      }
    }
  }

  private getAllowedReasoningLevels(): ReasoningEffort[] {
    const { model, policy } = mainAgent(this.snapshot);
    if (!model.reasoning) return ["none"];
    const levels = policy.allowedReasoningLevels;
    return levels?.length ? [...new Set(levels)] : REASONING_LEVELS;
  }

  private async setPersona(rawId: string): Promise<void> {
    const id = rawId.trim();
    if (!id) {
      this.view.addTranscriptNotice("missing persona id", "error");
      return;
    }

    const persona = this.snapshot.catalog.personas.find(
      (candidate) => candidate.id.toLowerCase() === id.toLowerCase(),
    );
    if (!persona) {
      this.view.addTranscriptNotice("unknown persona", "error", [id]);
      return;
    }

    if (this.isSessionOperationActive()) {
      this.view.showFooterNotice(
        "cannot switch persona while a session turn is running",
        "default",
      );
      return;
    }

    this.switchingSessionOrPersona = true;
    const saving = this.reasoningSelection?.saving;
    this.discardReasoningSelection();
    this.refreshStatus();
    try {
      if (saving) await saving;
      if (this.disposed || this.observationFailed) return;
      const session = this.session;
      await session.setPersona(persona.id);
      const { settings, policy, model } = mainAgent(this.snapshot);
      if (session === this.session && settings.personaId === persona.id) {
        this.view.showFooterNotice(`switched to ${policy.personaLabel} (${model.id})`, "default");
      }
    } catch (error) {
      this.view.addTranscriptNotice("failed to switch persona", "error", [
        (error as Error).message,
      ]);
    } finally {
      this.switchingSessionOrPersona = false;
    }
  }

  private async insertPrompt(rawId: string): Promise<void> {
    const id = rawId.trim();
    if (!id) {
      this.view.addTranscriptNotice("missing prompt id", "error");
      return;
    }

    const prompt = this.snapshot.catalog.prompts.find(
      (candidate) => candidate.id.toLowerCase() === id.toLowerCase(),
    );
    if (!prompt) {
      this.view.addTranscriptNotice("unknown prompt", "error", [id]);
      return;
    }

    this.pendingEditorMutations++;
    try {
      const resolved = await this.session.resolvePrompt(prompt.id);
      this.view.setEditorText(resolved.text);
    } catch (error) {
      this.view.addTranscriptNotice("failed to load prompt", "error", [(error as Error).message]);
    } finally {
      this.pendingEditorMutations--;
    }
  }

  private async reloadContent(): Promise<void> {
    if (
      this.isSessionOperationActive() ||
      Object.values(this.snapshot.agents).some((agent) => agent.lifecycle === "running")
    ) {
      this.view.showFooterNotice("wait for all agents to become idle before reloading", "default");
      return;
    }

    try {
      const result = await this.session.reload();
      this.refreshStatus();

      for (const warning of result.warnings) {
        this.view.addTranscriptNotice("configuration warning", "default", [warning]);
      }

      const summary = [
        `${result.counts.personas} personas`,
        `${result.counts.prompts} prompts`,
        `${result.counts.skills} skills`,
        ...formatContextFileReloadSummary(this.getContextFilePaths().length),
      ].join(", ");
      this.view.showFooterNotice(`reloaded: ${summary}.`, "default");
    } catch (error) {
      this.view.addTranscriptNotice("failed to reload session content", "error", [
        (error as Error).message,
      ]);
    }
  }

  private async compactSession(): Promise<void> {
    const session = this.session;
    this.compactRequest = session;
    try {
      await session.compact();
    } catch (error) {
      if (this.disposed || session !== this.session) return;
      this.view.addTranscriptNotice("failed to compact session", "error", [
        formatSessionError(error),
      ]);
    } finally {
      if (this.compactRequest === session) this.compactRequest = undefined;
    }
  }

  private setAutoSpeak(enabled: boolean | undefined): void {
    if ((enabled ?? !this.autoSpeak) && this.deps.env.platform() !== "darwin") {
      this.view.showFooterNotice("auto-speak is currently supported only on macOS", "default");
      return;
    }
    const next = enabled ?? !this.autoSpeak;
    if (next && !this.autoSpeak) {
      this.lastAutoSpeakMessageId = lastAssistantEntry(mainAgent(this.snapshot))?.id;
    }
    this.autoSpeak = next;
    if (!this.autoSpeak) {
      this.pendingAutoSpeak = undefined;
      this.speakTask?.abortController.abort();
    }
    this.view.showFooterNotice(`auto-speak ${this.autoSpeak ? "on" : "off"}`, "default");
    this.refreshStatus();
  }

  private queueAutoSpeak(): void {
    if (!this.autoSpeak) return;
    const entry = lastAssistantEntry(mainAgent(this.snapshot));
    if (!entry || entry.id === this.lastAutoSpeakMessageId) return;
    this.lastAutoSpeakMessageId = entry.id;
    if (entry.message.stopReason === "stop" || entry.message.stopReason === "length") {
      this.pendingAutoSpeak = entry.message;
    }
  }

  private drainAutoSpeak(): void {
    if (!this.pendingAutoSpeak || this.isSessionOperationActive()) return;
    const message = this.pendingAutoSpeak;
    this.pendingAutoSpeak = undefined;
    if (
      !this.autoSpeak ||
      this.disposed ||
      this.listenRecording ||
      this.listenTransition ||
      this.listenActivityLabel ||
      this.speakTask ||
      mainAgent(this.snapshot).pendingUserMessages.messages.length > 0
    )
      return;
    void this.speakLastAssistantMessage(message);
  }

  private async speakLastAssistantMessage(message?: AssistantMessage): Promise<void> {
    if (this.speakTask) {
      this.view.showFooterNotice("speech playback already in progress", "default");
      return;
    }

    if (this.isSessionOperationActive()) {
      this.view.showFooterNotice("wait for the assistant to finish before speaking", "default");
      return;
    }

    if (this.deps.env.platform() !== "darwin") {
      this.view.showFooterNotice("/speak is currently supported only on macOS.", "default");
      return;
    }

    const lastAssistant = message ?? this.getLastAssistantMessage();
    if (!lastAssistant) {
      this.view.showFooterNotice("no assistant message to speak yet.", "default");
      return;
    }

    const sourceText = extractAssistantText(lastAssistant).trim();
    if (!sourceText) {
      this.view.showFooterNotice("last assistant message was empty.", "default");
      return;
    }

    const openAIApiKey = getOpenAIApiKey(this.config, this.deps.env.env());
    const elevenLabsApiKey = getElevenLabsApiKey(this.config, this.deps.env.env());
    if (!openAIApiKey || !elevenLabsApiKey) {
      this.view.addTranscriptNotice("speech synthesis is not configured", "error", [
        "set OPENAI_API_KEY or apiKeys.openai for rewriting and ELEVENLABS_API_KEY or apiKeys.elevenlabs for synthesis to use /speak",
      ]);
      return;
    }

    this.speechActivityLabel = "rewriting for speech";
    this.refreshStatus();

    const abortController = new AbortController();
    const completion = this.runSpeakTask({
      openAIApiKey,
      elevenLabsApiKey,
      sourceText,
      signal: abortController.signal,
    });
    const task = { abortController, completion };
    this.speakTask = task;

    try {
      await completion;
    } catch (err) {
      if (abortController.signal.aborted) {
        return;
      }
      this.view.addTranscriptNotice("failed to synthesize speech", "error", [
        (err as Error).message,
      ]);
    } finally {
      if (this.speakTask === task) {
        this.speakTask = undefined;
      }
      this.speechActivityLabel = undefined;
      this.refreshStatus();
      this.view.requestRender();
    }
  }

  private async runSpeakTask(args: {
    openAIApiKey: string;
    elevenLabsApiKey: string;
    sourceText: string;
    signal: AbortSignal;
  }): Promise<void> {
    await runSpeechPlaybackTask({
      deps: this.deps,
      openAIApiKey: args.openAIApiKey,
      elevenLabsApiKey: args.elevenLabsApiKey,
      voiceId: this.config.speech.voiceId,
      sourceText: args.sourceText,
      signal: args.signal,
      onActivityLabel: (hint) => {
        this.speechActivityLabel = hint;
        this.refreshStatus();
      },
    });
  }

  private refreshStatus(): void {
    if (this.disposed) return;
    this.syncTurnTimer();
    this.sendPendingIdleNotification();
    this.drainAutoSpeak();
    const activityLabel = this.getActivityLabel();
    const { policy, settings } = mainAgent(this.snapshot);
    this.view.updateStatus({
      automations: this.snapshot.automations,
      footer: activityLabel
        ? { type: "activity", label: activityLabel }
        : {
            type: "regular",
            cwdLabel: this.getFooterCwdLabel(),
            contextUsage: this.getContextUsageString(),
            sessionCost: this.getSessionCostString(),
            duration: this.getTurnDurationString(),
          },
      editor: {
        ...(this.listenRecording
          ? { mode: "recording", recordingStyle: this.listenRecording.cleanupStyle }
          : { mode: this.getInputMode() }),
        personaName: policy.personaLabel,
        reasoning: settings.reasoning ?? "none",
        reasoningSelection: this.reasoningSelection?.level,
      },
    });
  }

  private getInputMode(): Exclude<ChatInputMode, "recording"> {
    if (this.isBashIncognito) return "bash_incognito";
    if (this.isBashMode) return "bash";
    return "normal";
  }

  private getActivityLabel(): string | undefined {
    if (this.activeCompaction) {
      return "compacting context";
    }
    if (this.listenActivityLabel) {
      return this.listenActivityLabel;
    }
    return this.diffReviewService.getActivityLabel(this.speechActivityLabel);
  }

  private get activeCompaction() {
    if (this.observationFailed || this.snapshot.unavailable[this.snapshot.sessionId])
      return undefined;
    return Object.values(mainAgent(this.snapshot).operations).find(
      (operation) =>
        operation.status === "running" &&
        (operation.kind === "autoCompaction" || operation.kind === "manualCompaction"),
    );
  }

  private getContextUsageString(): string {
    const { model, usage, settings } = mainAgent(this.snapshot);
    const {
      input,
      cacheRead: read,
      cacheWrite: write,
      output,
      contextWindowUsageTokens,
      contextWindow: windowTokens,
    } = usage;
    const stats = `↑${formatFooterTokenCount(input)} ↓${formatFooterTokenCount(output)} r${formatFooterTokenCount(read)} w${formatFooterTokenCount(write)}`;
    const percent = windowTokens > 0 ? (contextWindowUsageTokens / windowTokens) * 100 : 0;
    const percentStr = `${formatAdaptiveNumber(percent, 1, 3)}%`;
    const threshold =
      settings.autoCompactThresholdTokens === null &&
      settings.effectiveAutoCompactThresholdTokens >=
        getEffectiveAutoCompactThresholdTokens(model.contextWindow, null)
        ? ""
        : ` (${formatTokenWindow(settings.effectiveAutoCompactThresholdTokens)})`;
    return `${stats} · ${percentStr}/${formatTokenWindow(windowTokens)}${threshold}`;
  }

  private getSessionCostString(): string {
    return formatSessionCost(this.snapshot.costTotal);
  }

  private getTurnDurationString(): string {
    return formatDurationMs(
      this.turnTimer ? Date.now() - this.turnTimer.startedAt : this.lastTurnDurationMs,
    );
  }

  private syncTurnTimer(): void {
    if (!this.isWorking) {
      this.stopTurnTimer();
      return;
    }
    if (!this.turnTimer) {
      this.view.startWorkingIcon();
      this.turnTimer = {
        interval: setInterval(() => this.refreshStatus(), 1000),
        startedAt: Date.now(),
      };
    }
    if (this.isAgentRunning)
      this.turnTimer.startedAt = mainAgent(this.snapshot).execution!.startedAt;
  }

  private stopTurnTimer(): void {
    if (!this.turnTimer) return;
    clearInterval(this.turnTimer.interval);
    this.lastTurnDurationMs = Date.now() - this.turnTimer.startedAt;
    this.turnTimer = undefined;
    this.view.stopWorkingIcon();
  }

  private getLastAssistantMessage(): AssistantMessage | undefined {
    return lastAssistantEntry(mainAgent(this.snapshot))?.message;
  }

  private getFooterCwdLabel(): string {
    const cwd = formatPathForSessionDisplay(
      this.snapshot.executionEnvironment.cwd,
      this.snapshot.executionEnvironment.home,
    );
    return this.isRemoteSessionTarget() ? `remote · ${cwd}` : cwd;
  }

  private isRemoteSessionTarget(): boolean {
    return this.targetLabel !== "in-process" || this.snapshot.executionEnvironment.kind !== "local";
  }

  private getContextFilePaths(): string[] {
    return [
      ...new Set(
        listProjectInstructionFiles(mainAgent(this.snapshot).prompt.environment).filter(Boolean),
      ),
    ];
  }

  private async exportLastAssistantResponse(): Promise<void> {
    if (this.markdownExportAbortController) {
      this.view.showFooterNotice("response export already in progress", "default");
      return;
    }
    const config = this.config.markdownExport;
    if (!config) {
      this.view.addTranscriptNotice("markdown export is not configured", "error", [
        "Set markdownExport in the terminal client's global config.json.",
      ]);
      return;
    }
    const entry = allEntries(mainAgent(this.snapshot)).findLast(
      ({ message }) =>
        message.role === "assistant" &&
        (message.stopReason === "stop" || message.stopReason === "length"),
    );
    if (entry?.message.role !== "assistant") {
      this.view.showFooterNotice("no completed response to export", "default");
      return;
    }
    const markdown = entry.message.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    if (!markdown.trim()) {
      this.view.showFooterNotice("no response text to export", "default");
      return;
    }
    const abortController = new AbortController();
    this.markdownExportAbortController = abortController;
    this.view.showFooterNotice("exporting response", "default");
    try {
      const url = await exportMarkdown({
        config,
        markdown,
        env: this.deps.env.env(),
        signal: abortController.signal,
      });
      if (!this.disposed) this.view.addTranscriptNotice("response exported", "default", [url]);
    } catch (error) {
      if (!this.disposed) {
        this.view.addTranscriptNotice("failed to export response", "error", [
          (error as Error).message,
        ]);
      }
    } finally {
      this.markdownExportAbortController = undefined;
    }
  }

  private async copySessionId(): Promise<void> {
    try {
      await copyTextToClipboard(this.snapshot.sessionId);
      this.view.showFooterNotice("copied session id to clipboard.", "default");
    } catch (error) {
      this.view.addTranscriptNotice("failed to copy to clipboard", "error", [
        (error as Error).message,
      ]);
    }
  }

  private async copyLastAssistantText(): Promise<void> {
    await copyAssistantTextToClipboard({
      view: this.view,
      message: this.getLastAssistantMessage(),
    });
  }

  private async copyLastAssistantCode(): Promise<void> {
    await copyAssistantCodeToClipboard({
      view: this.view,
      message: this.getLastAssistantMessage(),
    });
  }

  async runClientDiffReview(rawArgs: unknown, context: TauSdkClientToolContext): Promise<string> {
    const session = this.session;
    const snapshot = this.snapshot;
    return await this.diffReviewService.runModelTool(rawArgs, context.signal, {
      startSession: (args) =>
        this.startDiffReviewBridge(args, session, snapshot, context.executionEnvironment),
    });
  }

  prefillInput(text: string): string {
    if (this.listenPreview) {
      throw new Error("Cannot prefill input while speech input is active.");
    }
    if (this.view.getEditorText().length > 0) {
      throw new Error("Cannot prefill input because the editor already contains text.");
    }

    this.view.setEditorText(text);
    return "Placed the draft in the input editor. The user hasn't sent it.";
  }

  private async startDiffReview(argsText: string): Promise<void> {
    if (this.diffReviewService.isActive()) {
      this.view.showFooterNotice("diff review is already active.", "default");
      return;
    }

    if (!this.isDiffReviewIdle()) {
      this.view.showFooterNotice("wait for tau to become idle before starting /diff.", "default");
      return;
    }

    const session = this.session;
    const snapshot = this.snapshot;
    this.localDiffReviewInProgress = true;
    this.refreshStatus();
    try {
      await this.diffReviewService.start(argsText, {
        startSession: (args) => this.startDiffReviewBridge(args, session, snapshot),
        onReviewReturned: (review) => this.handleReturnedDiffReview(review, session),
      });
    } finally {
      this.localDiffReviewInProgress = false;
      this.refreshStatus();
    }
  }

  private isDiffReviewIdle(): boolean {
    return (
      !this.isSessionOperationActive() &&
      !this.listenRecording &&
      !this.listenTransition &&
      !this.listenActivityLabel &&
      !this.speakTask
    );
  }

  private async startDiffReviewBridge(
    args: {
      source: DiffReviewSnapshotSource;
      workingDirectory?: string;
      signal: AbortSignal;
    },
    session: TauSdkSession,
    sessionSnapshot: SessionProtocolSnapshot,
    executionEnvironment: TauSdkClientToolExecutionEnvironment = session,
  ): Promise<StartedDiffReviewBridge> {
    const cwd = sessionSnapshot.executionEnvironment.cwd;
    const backend = createSdkToolExecutionBackend({ executionEnvironment, cwd });
    const snapshot = await captureDiffReviewSnapshot({
      cwd,
      source: args.source,
      ...(args.workingDirectory !== undefined ? { workingDirectory: args.workingDirectory } : {}),
      signal: args.signal,
      deps: createSdkDiffSnapshotDeps({ backend, cwd }),
    });
    const ephemeral = await session.createEphemeralContext({
      workingDirectory: snapshot.cwd,
      instructions: buildDiffReviewInstructions(snapshot),
    });
    const bridge = new DiffReviewBridge({
      snapshot,
      contextWindow: mainAgent(sessionSnapshot).model.contextWindow,
      submitThreadMessage: (options) =>
        session.submitEphemeralThread({
          contextId: ephemeral.contextId,
          threadId: options.threadId,
          ...(options.forkFromThreadId ? { forkFromThreadId: options.forkFromThreadId } : {}),
          message: options.message,
          ...(options.reasoning !== undefined ? { reasoning: options.reasoning } : {}),
        }),
      deps: this.deps,
    });
    const unsubscribeEphemeral = session.onEphemeral((message) => {
      const event = message.event;
      if (
        event.type !== "ephemeral-agent.thread-update" ||
        event.contextId !== ephemeral.contextId
      ) {
        return;
      }
      bridge.applyThreadUpdate(event.threadId, {
        costTotal: event.update.costTotal,
        usage: { ...event.update.usage },
        ...(event.update.lastActivityText
          ? { lastActivityText: event.update.lastActivityText }
          : {}),
      });
    });
    try {
      await bridge.start();
      if (args.signal.aborted) {
        throw new Error("diff review start aborted");
      }
      await bridge.launchTool(this.diffToolLauncher ?? launchBuiltInDiffTool);
    } catch (error) {
      unsubscribeEphemeral();
      await session.closeEphemeralContext(ephemeral.contextId).catch(() => undefined);
      await bridge.cancel("launch_failed").catch(() => undefined);
      await bridge.close().catch(() => undefined);
      throw error;
    }

    const result = bridge.result.finally(async () => {
      unsubscribeEphemeral();
      await session.closeEphemeralContext(ephemeral.contextId).catch(() => undefined);
    });

    return { bridge, result };
  }

  private async handleReturnedDiffReview(
    review: DiffReviewReturnedReview,
    session: TauSdkSession,
  ): Promise<void> {
    const clientKey = randomUUID();
    try {
      await session.send(formatDiffReviewUserMessage(review), { mode: "record", clientKey });
    } catch (error) {
      if (this.session !== session || !Object.hasOwn(this.snapshot.clientKeys, clientKey))
        throw error;
    }
    if (this.session === session) {
      this.view.removeMessages([review.viewMessageId]);
    }
  }

  private interruptSelectedSubagent(): void {
    const selectedId = this.view.getSelectedSubagentId();
    if (!selectedId) {
      this.view.showFooterNotice("no active subagent selected", "default");
      return;
    }

    void this.session
      .interruptSubagent(selectedId)
      .then((result) => {
        if (!result.found) {
          this.view.showFooterNotice(`unknown subagent id: ${selectedId}`, "default");
        }
      })
      .catch((err) => {
        this.view.addTranscriptNotice("failed to interrupt subagent", "error", [
          (err as Error).message,
        ]);
      });
  }

  private async stashEditorToClipboard(): Promise<void> {
    const text = this.view.getExpandedEditorText();
    if (!text.trim()) {
      this.view.showFooterNotice("no input to stash yet", "default");
      return;
    }

    this.pendingEditorMutations++;
    try {
      await copyTextToClipboard(text);
      this.view.setEditorText("");
      this.view.showFooterNotice("stashed input to clipboard", "default");
    } catch (err) {
      this.view.addTranscriptNotice("failed to copy to clipboard", "error", [
        (err as Error).message,
      ]);
    } finally {
      this.pendingEditorMutations--;
    }
  }

  private isSingleLineInput(text: string): boolean {
    return !/[\r\n]/.test(text);
  }
}

function formatSessionError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const data =
    typeof error === "object" && error !== null ? (error as { data?: unknown }).data : undefined;
  const cause =
    typeof data === "object" &&
    data !== null &&
    "cause" in data &&
    typeof data.cause === "string" &&
    data.cause.trim()
      ? data.cause.trim()
      : undefined;
  return cause && cause !== message ? `${message}: ${cause}` : message;
}

function lastAssistantEntry(agent: SessionProtocolNativeAgent) {
  return allEntries(agent).findLast(
    (entry): entry is SessionProtocolMessage & { message: AssistantMessage } =>
      entry.message.role === "assistant",
  );
}

function getMessageOutcomeNotice(message: AssistantMessage): ChatMessageModel | undefined {
  if (message.stopReason === "error") {
    return {
      type: "transcript_notice",
      tone: "error",
      title: message.content.some((content) => content.type === "toolCall")
        ? "model request failed after tool execution"
        : "model request failed",
      content: [message.errorMessage ?? "the model provider returned an unknown error"],
    };
  }
  if (message.stopReason === "aborted") {
    return { type: "transcript_notice", tone: "default", title: "assistant turn interrupted" };
  }
  return undefined;
}

function draftModel(draft: SessionProtocolDraft) {
  let text = "";
  const thinking: string[] = [];
  for (const content of draft.message.content) {
    if (content.type === "text") text += content.text;
    if (content.type === "thinking") thinking.push(content.thinking);
  }
  return { type: "assistant_partial" as const, text, thinking: thinking.join("\n\n") };
}

function toolChanged(
  previous: SessionProtocolNativeAgent,
  current: SessionProtocolNativeAgent,
  tool: SessionProtocolToolRun,
): boolean {
  return (
    previous.tools[tool.id] !== tool ||
    tool.facetIds.some((id) => previous.facets[id] !== current.facets[id])
  );
}

function formatPathForSessionDisplay(path: string, home: string): string {
  if (!home) {
    return path;
  }
  if (path === home) {
    return "~";
  }
  if (path.startsWith(`${home}/`)) {
    return `~${path.slice(home.length)}`;
  }
  return path;
}

function formatContextFileReloadSummary(count: number): string[] {
  if (count <= 0) {
    return [];
  }
  return [`${count} context file${count === 1 ? "" : "s"}`];
}

const RECOVERED_TOOL_ACTION_LABELS = {
  preparing: "preparing",
  queued: "queued",
  running: "running",
  succeeded: "completed",
  failed: "failed",
  blocked: "blocked",
  cancelled: "cancelled",
};

function buildToolUiModel(
  snapshot: SessionProtocolSnapshot,
  tool: SessionProtocolToolRun,
): ToolUiModel {
  const { facets } = mainAgent(snapshot);
  const facet = tool.facetIds
    .map((id) => facets[id])
    .find(
      (candidate) =>
        candidate?.kind === "tau.tool-ui-events" &&
        candidate.subject.type === "tool" &&
        candidate.subject.id === tool.id,
    );
  return {
    toolCallId: tool.toolCallId,
    status: tool.status,
    presentation: getToolPresentation(snapshot, tool, facet),
  };
}

function getToolPresentation(
  snapshot: SessionProtocolSnapshot,
  tool: SessionProtocolToolRun,
  facet: SessionProtocolNativeAgent["facets"][string] | undefined,
) {
  if (facet?.kind !== "tau.tool-ui-events" || facet.version !== TOOL_UI_FACET_VERSION) {
    return buildRecoveredToolPresentation(snapshot, tool);
  }
  if (!Array.isArray(facet.data.events)) {
    throw new Error(`missing tool presentation for '${tool.toolCallId}'`);
  }
  const event = facet.data.events.at(-1);
  if (
    typeof event !== "object" ||
    event === null ||
    !("toolCallId" in event) ||
    event.toolCallId !== tool.toolCallId ||
    !("presentation" in event)
  ) {
    throw new Error(`missing tool presentation for '${tool.toolCallId}'`);
  }
  return parseToolRunPresentation(event.presentation);
}

function buildRecoveredToolPresentation(
  snapshot: SessionProtocolSnapshot,
  tool: SessionProtocolToolRun,
) {
  const result = getRecoveredToolResult(snapshot, tool);
  return buildToolRunPresentation({
    toolName: tool.toolName,
    subject: tool.toolName,
    details: result ? [{ text: result, wrap: "character" }] : [],
    actionOverrides: RECOVERED_TOOL_ACTION_LABELS,
  });
}

function getRecoveredToolResult(
  snapshot: SessionProtocolSnapshot,
  tool: SessionProtocolToolRun,
): string | undefined {
  if (tool.status === "streaming") {
    return undefined;
  }

  const agent = mainAgent(snapshot);
  const resultMessage = tool.resultMessageId
    ? allEntries(agent).find((entry) => entry.id === tool.resultMessageId)?.message
    : agent.pendingCalls.find((pending) => pending.call.id === tool.toolCallId)?.result;
  if (resultMessage?.role === "toolResult" && resultMessage.toolCallId === tool.toolCallId) {
    const text = resultMessage.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n")
      .trimEnd();
    if (text) {
      return text;
    }
  }

  return tool.error?.trim() || undefined;
}
