# OpenRouter

`tau tool openrouter` makes single model requests for typed decisions and for analyzing text or media. It has no session or conversation, and only what you pass is sent. Its output is model judgment, so never use it as a security or permission check.

## Credentials and requirements

Needs `OPENROUTER_API_KEY` or `apiKeys.openrouter` in global configuration. When the agent runs the command, use global configuration, because Bash commands do not inherit keys. Audio and video also need `ffprobe` from FFmpeg.

```sh
tau tool openrouter decisions --help
tau tool openrouter chat --list-models
```

`--model` is required and must be one of these exact IDs:

| Operation | Model | Use for |
| --- | --- | --- |
| `decisions` | `openai/gpt-6-luna-decisions` | First choice, supports text and images |
| `decisions` | `google/gemini-decision-2` | Judgments about audio or video |
| `decisions` | `typesafe/jev-1.16` | High volume when cost matters most |
| `chat` | `google/gemini-4-carbon` | Multimodal analysis |
| `chat` | `google/gemini-4-neon` | Fast coding and debugging |
| `chat` | `google/gemini-helium` | Complex reasoning across mixed media |
| `chat` | `openai/gpt-6-luna` | Cheap extraction and summaries |
| `chat` | `openai/gpt-6.1-terra` | Visual reasoning, writing, everyday coding |
| `chat` | `openai/gpt-6.2-sol` | Coding and technical reasoning |
| `chat` | `openai/gpt-6.3-astra` | Difficult coding and engineering problems |
| `chat` | `anthropic/claude-haiku-5.5` | Cheap summaries, routine work, second opinions |
| `chat` | `anthropic/claude-sonnet-5.6` | Writing, coding, general reasoning |
| `chat` | `anthropic/claude-opus-5.6` | Difficult reasoning and second opinions |
| `chat` | `deepseek/deepseek-v4.1-flash-1214` | Bulk extraction when cost matters most |
| `chat` | `mistralai/mistral-5-nano` | Cheap, high-volume work when latency matters |
| `chat` | `mistralai/mistral-5-flash` | Low-cost reasoning and coding |

Some providers for DeepSeek V4.1 Flash and both Mistral 5 models may use prompts for training. Before sending private data, disable providers that train on prompts in your OpenRouter account settings.

## Input and examples

### Decisions

A decision asks independent typed questions about some `state`:

```sh
tau tool openrouter decisions --model openai/gpt-6-luna-decisions --input - <<'JSON'
{
  "state": { "ticket": "The checkout page crashes when I click Pay." },
  "questions": {
    "is_bug": { "type": "noul", "instructions": "Is this broken product behavior?" },
    "team": {
      "type": "choice",
      "instructions": "Which team should own this?",
      "criteria": { "payments": "Checkout or billing", "other": "Anything else" }
    },
    "urgency": {
      "type": "score",
      "instructions": "How urgent is it?",
      "criteria": ["Can wait", "Fix soon", "Blocking revenue"]
    }
  }
}
JSON
```

`--input` also takes a file path. Add media with repeatable `--image` flags, and for Gemini, `--audio` and `--video`. Answers have this shape:

- `noul`: a probability from 0 to 1
- `choice`: the name of a category
- `score`: a position in the `criteria` list, possibly fractional

```json
{
  "requested_model": "openai/gpt-6-luna-decisions",
  "model": "openai/gpt-6-luna-decisions-20261006",
  "answers": { "is_bug": { "type": "noul", "noul": 0.96 } },
  "usage": { "input_tokens": 100, "output_tokens": 0, "cost": 0.00001 }
}
```

Luna accepts at most 200 questions and up to 64 PNG, JPEG, or WebP images. Gemini accepts the same images, audio, and video as chat. Jev accepts up to 16 PNG or JPEG images, with each side between 256 and 1,568 pixels.

### Chat

```sh
tau tool openrouter chat \
  --model google/gemini-helium \
  --prompt 'Compare this recording with the reference.' \
  --system 'Separate observations from assumptions.' \
  --video ./recording.mp4 --image ./reference.png --reasoning high
```

Use `--prompt` or `--prompt-file`, and `--system` or `--system-file`. All chat models accept `--image` (PNG, JPEG, WebP). Gemini and Astra accept `--audio` (WAV, MP3). Only Gemini accepts `--video` (H.264 MP4). Each flag can repeat.

For work that can wait, `--service-tier flex` asks for cheaper, lower-priority processing, usually at about half price. The Gemini models, Luna, and Terra support it. Tau waits up to 20 minutes for a Flex request and 10 minutes for other requests. Flex can fail when capacity is short. Flex is a preference, not a spending cap: if no Flex endpoint is available, the request can run at standard rates. When the provider reports it, `service_tier` in the output names the tier that served the request.

Stdout has `answer` and `finish_reason`. `stop` means a complete answer, `length` means the answer was cut off, and `content_filter` or a `refusal` field means the model refused. Check these, because all of them exit successfully.

## Outputs and recovery

Output is one JSON object on stdout, with diagnostics on stderr. Failures exit nonzero. Requests are never retried, because the provider may already have charged for one with an unknown result.

Input over Tau's limits fails before sending. Limits include 20 MiB of text, 64 attachments, 32 MiB per image, 256 MiB per audio or video file, and two hours of combined media. A request within these limits can still exceed a model's or provider's limit.
