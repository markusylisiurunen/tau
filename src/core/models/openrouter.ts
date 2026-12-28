import { z } from "zod";
import type { ApiKeysConfig } from "../config/index.js";
import { getOpenRouterApiKey } from "../config/schema.js";
import { parseMediaJson, readMediaResponse } from "../utils/media_validation.js";
import { withOpenRouterBudget } from "./openrouter_budget.js";
import {
  type DecisionLimits,
  decisionResponse,
  parseDecisionInput,
  validateDecisionAnswers,
} from "./openrouter_decisions.js";
import {
  decodeOpenRouterText,
  OPENROUTER_REQUEST_BYTES,
  OPENROUTER_RESPONSE_BYTES,
  OPENROUTER_TEXT_BYTES,
  type OpenRouterAttachment,
  type OpenRouterMediaAdapter,
  type OpenRouterMediaPart,
  prepareOpenRouterAttachments,
} from "./openrouter_media.js";

export type OpenRouterRequestOptions = {
  config: ApiKeysConfig;
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
};

type ChatMessage =
  | { role: "assistant"; content: string }
  | { role: "user"; content: Array<{ type: "text"; text: string } | OpenRouterAttachment> };

export type OpenRouterChatInput = {
  model: string;
  system?: string;
  reasoning?: string;
  serviceTier?: string;
  schema?: Record<string, unknown>;
  messages: ChatMessage[];
};

export type OpenRouterDecisionsInput = {
  model: string;
  value: unknown;
  attachments: OpenRouterAttachment[];
};

export type Operation = "decisions" | "chat";
export type OpenRouterModel = {
  id: string;
  inputs: string[];
  reasoning: string[];
  serviceTiers: string[];
  role: string;
  decisionLimits?: DecisionLimits;
};
export const openRouterModels: Record<Operation, OpenRouterModel[]> = {
  decisions: [
    {
      id: "openai/gpt-6-luna-decisions",
      decisionLimits: { questions: 200, choices: 255, scoreLevels: [2, 10] },
      inputs: ["state", "questions", "image"],
      reasoning: [],
      serviceTiers: [],
      role: "Recommended first choice for classification, scoring, and verification with text or images.",
    },
    {
      id: "google/gemini-decision-2",
      decisionLimits: { choices: 255 },
      inputs: ["state", "questions", "image", "audio", "video"],
      reasoning: [],
      serviceTiers: [],
      role: "Classification and scoring with text, images, audio, or video.",
    },
    {
      id: "typesafe/jev-1.16",
      inputs: ["state", "questions", "image"],
      reasoning: [],
      serviceTiers: [],
      role: "High-volume text, JSON, or PNG/JPEG image decisions when cost is the priority.",
    },
  ],
  chat: [
    {
      id: "google/gemini-4-carbon",
      inputs: ["text", "image", "audio", "video"],
      reasoning: ["low", "medium", "high"],
      serviceTiers: ["flex"],
      role: "Multimodal analysis of text, images, audio, and video.",
    },
    {
      id: "google/gemini-4-neon",
      inputs: ["text", "image", "audio", "video"],
      reasoning: ["low", "medium", "high", "xhigh"],
      serviceTiers: ["flex"],
      role: "Fast coding and debugging with screenshots or recordings.",
    },
    {
      id: "google/gemini-helium",
      inputs: ["text", "image", "audio", "video"],
      reasoning: ["minimal", "low", "medium", "high", "xhigh"],
      serviceTiers: ["flex"],
      role: "Complex reasoning across documents, images, audio, and video.",
    },
    {
      id: "openai/gpt-6-luna",
      inputs: ["text", "image"],
      reasoning: ["none", "low", "medium", "high", "xhigh", "max"],
      serviceTiers: ["flex"],
      role: "Cheap everyday extraction, summarization, and routine image understanding.",
    },
    {
      id: "openai/gpt-6.1-terra",
      inputs: ["text", "image"],
      reasoning: ["low", "medium", "high", "xhigh", "max"],
      serviceTiers: ["flex"],
      role: "Efficient visual reasoning, writing, and everyday coding.",
    },
    {
      id: "openai/gpt-6.2-sol",
      inputs: ["text", "image"],
      reasoning: ["low", "medium", "high", "xhigh", "max"],
      serviceTiers: [],
      role: "Coding, debugging, and technical reasoning.",
    },
    {
      id: "openai/gpt-6.3-astra",
      inputs: ["text", "image", "audio"],
      reasoning: ["low", "medium", "high", "xhigh", "max"],
      serviceTiers: [],
      role: "Difficult coding, engineering, and technical analysis.",
    },
    {
      id: "anthropic/claude-haiku-5.5",
      inputs: ["text", "image"],
      reasoning: ["none", "low", "medium", "high", "xhigh", "max"],
      serviceTiers: [],
      role: "Fast, cheap summarization, routine text and image work, and low-cost second opinions.",
    },
    {
      id: "anthropic/claude-sonnet-5.6",
      inputs: ["text", "image"],
      reasoning: ["low", "medium", "high", "xhigh", "max"],
      serviceTiers: [],
      role: "Writing, coding, and general-purpose reasoning.",
    },
    {
      id: "anthropic/claude-opus-5.6",
      inputs: ["text", "image"],
      reasoning: ["low", "medium", "high", "xhigh", "max"],
      serviceTiers: [],
      role: "Premium generalist for writing, synthesis, and difficult second opinions.",
    },
    {
      id: "deepseek/deepseek-v4.1-flash-1214",
      inputs: ["text", "image"],
      reasoning: ["none", "low", "high", "max"],
      serviceTiers: [],
      role: "Bulk extraction from text and images when cost is the priority. Some providers may use prompts for training.",
    },
    {
      id: "mistralai/mistral-5-nano",
      inputs: ["text", "image"],
      reasoning: ["low", "high", "max"],
      serviceTiers: [],
      role: "Cheap, high-volume text and image work when latency matters. Some providers may use prompts for training.",
    },
    {
      id: "mistralai/mistral-5-flash",
      inputs: ["text", "image"],
      reasoning: ["low", "high", "max"],
      serviceTiers: [],
      role: "Low-cost reasoning and coding with text or images. Some providers may use prompts for training.",
    },
  ],
};

export function resolveOpenRouterModel(
  operation: Operation,
  id: string,
  reasoning?: string,
): OpenRouterModel {
  const model = openRouterModels[operation].find((model) => model.id === id);
  if (!model) throw new Error(`unsupported ${operation} model; use ${operation} --list-models`);
  if (reasoning !== undefined && !model.reasoning.includes(reasoning))
    throw new Error("unsupported reasoning effort");
  return model;
}

const chatResponse = z.object({
  model: z.string().min(1),
  id: z.string().optional(),
  provider: z.string().optional(),
  service_tier: z.string().nullish(),
  usage: z
    .looseObject({
      prompt_tokens: z.number().int().nonnegative(),
      completion_tokens: z.number().int().nonnegative(),
      total_tokens: z.number().int().nonnegative(),
      cost: z.number().nonnegative().nullable().optional(),
    })
    .optional(),
  choices: z.tuple([
    z.object({
      finish_reason: z.enum(["stop", "length", "content_filter"]),
      native_finish_reason: z.string().nullable().optional(),
      message: z.object({
        role: z.literal("assistant"),
        content: z
          .union([z.string(), z.array(z.object({ type: z.literal("text"), text: z.string() }))])
          .nullish()
          .transform((content) =>
            typeof content === "string"
              ? content
              : (content?.map((part) => part.text).join("") ?? null),
          ),
        refusal: z.string().nullable().optional(),
        tool_calls: z.array(z.unknown()).max(0).optional(),
      }),
    }),
  ]),
});

/** Thrown when no OpenRouter key is configured, which callers can report as unavailable. */
export class OpenRouterMissingKeyError extends Error {
  readonly code = "unavailable";
  constructor() {
    super("configure OPENROUTER_API_KEY or global apiKeys.openrouter on this machine");
    this.name = "OpenRouterMissingKeyError";
  }
}

export class OpenRouterRequestError extends Error {
  constructor(
    readonly status: number | undefined,
    message: string,
    readonly code?: "moderation" | "model_access",
  ) {
    super(message);
  }
}

const moderationError = z.object({ metadata: z.object({ reasons: z.array(z.string()) }) });

function requestFailure(status: number, error?: unknown): Error {
  if (status === 403 && moderationError.safeParse(error).success) {
    return new OpenRouterRequestError(
      status,
      "OpenRouter flagged the input for moderation",
      "moderation",
    );
  }
  const kind =
    status === 401
      ? "authentication failed; check OPENROUTER_API_KEY or global apiKeys.openrouter"
      : status === 402
        ? "insufficient credits; check OpenRouter billing"
        : status === 403
          ? "request forbidden; check key permissions and content policy"
          : status === 429
            ? "rate limited; wait before deciding whether to retry"
            : status >= 500
              ? "provider or OpenRouter service failure"
              : "request rejected";
  return new OpenRouterRequestError(
    status,
    `OpenRouter ${kind} (status ${status}); no automatic retry`,
    [401, 402, 403].includes(status) ? "model_access" : undefined,
  );
}

async function requestOpenRouter(
  operation: Operation,
  body: unknown,
  options: OpenRouterRequestOptions,
  timeoutMs = 10 * 60 * 1000,
): Promise<unknown> {
  const payload = JSON.stringify(body);
  if (Buffer.byteLength(payload) > OPENROUTER_REQUEST_BYTES)
    throw new Error("encoded request exceeds 512 MiB; reduce text or attachments");
  const key = getOpenRouterApiKey(options.config, options.env);
  if (!key) throw new OpenRouterMissingKeyError();
  if (!/^[\x21-\x7e]+$/.test(key))
    throw new OpenRouterRequestError(
      undefined,
      "OpenRouter API key must contain only printable ASCII without whitespace",
      "model_access",
    );
  const { getGlobalDispatcher } = (await import("undici")).default;
  const init = {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]),
    // Node's five-minute header and body timeouts can expire before the request deadline.
    dispatcher: getGlobalDispatcher().compose(
      (dispatch) => (request, handler) =>
        dispatch({ ...request, headersTimeout: timeoutMs, bodyTimeout: timeoutMs }, handler),
    ),
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: payload,
  } as const;
  const response = await (options.fetchImpl ?? fetch)(
    `https://openrouter.ai/api/v1/${operation === "decisions" ? "decisions" : "chat/completions"}`,
    init,
  );
  if (!response.ok) {
    if (response.status === 403) {
      // A moderation response can contain the flagged text. Keep only the classification.
      let error: unknown;
      try {
        const bytes = await readMediaResponse(response, 64 * 1024);
        error = JSON.parse(decodeOpenRouterText(bytes)).error;
      } catch {
        options.signal.throwIfAborted();
      }
      throw requestFailure(response.status, error);
    }
    await response.body?.cancel();
    throw requestFailure(response.status);
  }
  const value = parseMediaJson(
    decodeOpenRouterText(await readMediaResponse(response, OPENROUTER_RESPONSE_BYTES)),
    "OpenRouter response",
  );
  if (value && typeof value === "object" && "error" in value) {
    const error = z.object({ code: z.number().int() }).safeParse(value.error);
    if (error.success) throw requestFailure(error.data.code, value.error);
    throw new Error("OpenRouter returned a provider error; no automatic retry");
  }
  return value;
}

export async function requestOpenRouterDecisions(
  { model, value, attachments }: OpenRouterDecisionsInput,
  options: OpenRouterRequestOptions & { mediaAdapter: OpenRouterMediaAdapter },
) {
  options.signal.throwIfAborted();
  const spec = resolveOpenRouterModel("decisions", model);
  if (attachments.some((item) => !spec.inputs.includes(item.kind)))
    throw new Error("unsupported attachment modality for the selected decision model");
  const input = parseDecisionInput(model, value, spec.decisionLimits);
  const textBytes = Buffer.byteLength(JSON.stringify(input));
  if (textBytes > OPENROUTER_TEXT_BYTES) throw new Error("decisions input exceeds its byte limit");
  return await withOpenRouterBudget(attachments, textBytes, options.signal, async () => {
    const media = await prepareOpenRouterAttachments(
      attachments,
      options.mediaAdapter,
      options.signal,
      model === "typesafe/jev-1.16" ? "jev" : "standard",
    );
    const text = typeof input.state === "string" ? input.state : JSON.stringify(input.state);
    const state = media.length ? [text, ...media] : text;
    const result = decisionResponse.safeParse(
      await requestOpenRouter("decisions", { model, state, questions: input.questions }, options),
    );
    if (!result.success) throw new Error("OpenRouter returned an invalid decisions response");
    validateDecisionAnswers(input, result.data);
    return { requested_model: model, ...result.data };
  });
}

export async function requestOpenRouterChat(
  input: OpenRouterChatInput,
  options: OpenRouterRequestOptions & { mediaAdapter: OpenRouterMediaAdapter },
) {
  options.signal.throwIfAborted();
  const spec = resolveOpenRouterModel("chat", input.model, input.reasoning);
  if (input.serviceTier !== undefined && !spec.serviceTiers.includes(input.serviceTier))
    throw new Error("unsupported service tier for the selected model");
  const turns = input.messages;
  const attachments = turns.flatMap((turn) =>
    turn.role === "user"
      ? turn.content.filter((part): part is OpenRouterAttachment => "kind" in part)
      : [],
  );
  if (attachments.some((attachment) => !spec.inputs.includes(attachment.kind))) {
    throw new Error("unsupported attachment modality for the selected model");
  }
  const text = turns.flatMap((turn) =>
    turn.role === "assistant"
      ? [turn.content]
      : turn.content.flatMap((part) => ("text" in part ? [part.text] : [])),
  );
  if (text.some((value) => !value.trim()) || (input.system !== undefined && !input.system.trim())) {
    throw new Error("message text and system must be nonblank");
  }
  const textBytes =
    text.reduce((total, value) => total + Buffer.byteLength(value), 0) +
    Buffer.byteLength(input.system ?? "") +
    (input.schema === undefined ? 0 : Buffer.byteLength(JSON.stringify(input.schema)));
  if (textBytes > OPENROUTER_TEXT_BYTES) throw new Error("combined model text exceeds 20 MiB");
  return await withOpenRouterBudget(attachments, textBytes, options.signal, async () => {
    const media = (
      await prepareOpenRouterAttachments(attachments, options.mediaAdapter, options.signal)
    ).values();
    const messages: Array<
      | { role: "system" | "assistant"; content: string }
      | { role: "user"; content: Array<{ type: "text"; text: string } | OpenRouterMediaPart> }
    > = [];
    if (input.system !== undefined) messages.push({ role: "system", content: input.system });
    for (const turn of turns) {
      if (turn.role === "assistant") messages.push(turn);
      else
        messages.push({
          role: "user",
          content: turn.content.map((part) => ("kind" in part ? media.next().value! : part)),
        });
    }
    const result = chatResponse.safeParse(
      await requestOpenRouter(
        "chat",
        {
          model: input.model,
          messages,
          stream: false,
          service_tier: input.serviceTier,
          ...(input.schema === undefined
            ? {}
            : {
                response_format: {
                  type: "json_schema",
                  json_schema: { name: "result", strict: true, schema: input.schema },
                },
              }),
          ...(input.reasoning === undefined ? {} : { reasoning: { effort: input.reasoning } }),
          provider: { require_parameters: true },
        },
        options,
        input.serviceTier === "flex" ? 20 * 60 * 1000 : undefined,
      ),
    );
    if (!result.success)
      throw new Error("OpenRouter returned an invalid or unsupported chat response");
    const { choices, ...metadata } = result.data;
    const { message, finish_reason, native_finish_reason } = choices[0];
    if (finish_reason === "stop" && !message.content?.trim() && !message.refusal)
      throw new Error("OpenRouter returned no answer or refusal");
    return {
      requested_model: input.model,
      ...metadata,
      answer:
        input.schema === undefined
          ? message.content
          : finish_reason === "stop" && !message.refusal
            ? parseMediaJson(message.content!, "OpenRouter structured answer")
            : null,
      finish_reason,
      ...(native_finish_reason === undefined ? {} : { native_finish_reason }),
      ...(message.refusal === undefined ? {} : { refusal: message.refusal }),
    };
  });
}
