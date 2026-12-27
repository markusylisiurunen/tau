# Models and credentials

A persona selects a provider and model, and credentials authorize the request. The host makes model calls, so model credentials belong where the host runs. In a remote session, that is usually not your terminal.

## API keys

Set a provider's usual environment variable, such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `GEMINI_API_KEY`, or use the global configuration:

```json
{
  "apiKeys": {
    "anthropic": "sk-ant-...",
    "openai": "sk-...",
    "google": "..."
  }
}
```

The environment variable wins. Keys are keyed by provider ID, and values are literal strings. Restart the process after changing either source.

The agent's Bash commands do not inherit variables whose names end in `_KEY`, `_SECRET`, `_TOKEN`, or `_PASSWORD`. When the agent runs a `tau tool` command, the key therefore needs to be in global configuration on that machine.

## Feature keys

| Feature | Environment variable | `apiKeys` entry | Read by |
| --- | --- | --- | --- |
| Web search and fetch | `EXA_API_KEY` | `exa` | Host |
| Google images | `GEMINI_API_KEY` | `google` | Host |
| `/speak` rewriting, spelling hints, transcript cleanup, OpenAI images | `OPENAI_API_KEY` | `openai` | Client, runner, or host |
| `/listen`, `/speak`, Telegram transcription and voice, speech generation | `ELEVENLABS_API_KEY` | `elevenlabs` | Client, runner, or host |
| PDF OCR | `MISTRAL_API_KEY` | `mistral` | Host or command |
| `@tau/models` chat and decisions, `@tau/history` find, search and chapters, `@tau/transcript` search and chapters, OpenRouter tool | `OPENROUTER_API_KEY` | `openrouter` | Host or command |

## ChatGPT subscription

The `openai-codex` provider uses a ChatGPT Plus or Pro account through OAuth. Personas with `chatgpt` in their ID use it, such as `gpt-6.2-sol-chatgpt-coder`. Run these on the host:

```sh
tau auth login codex
tau auth list
tau auth use codex --account developer@example.com
tau auth logout codex --account developer@example.com
```

At most one account is active. The first login activates it, and later logins add an account without switching. Logging out the active account leaves none active. Tau never switches accounts by itself, including when one runs out of usage. A change applies to later requests without a restart.

## Google AI Ultra plan

If Google has approved your app for AI Ultra access, configure that app in the Tau host's global `config.json`:

```json
{
  "googleAiUltra": {
    "clientId": "your-client-id.apps.googleusercontent.com",
    "clientSecret": "your-client-secret",
    "appName": "YourApp",
    "appVersion": "1.0.0"
  }
}
```

Tau sends `appName/appVersion (platform; node/version; architecture)` as the `User-Agent` for Ultra generation requests, using the host's runtime details. Run `tau auth login google-ai-ultra` on the host, then use a persona with `ultra` in its ID, such as `gemini-4-neon-ultra-coder`. A custom persona with provider `google-ai-ultra` can use only the models bundled with your Tau version, and `tau models refresh` cannot add to them. Run the login command again when Google's grant expires or if you change the OAuth client. `tau auth logout google-ai-ultra --account default` removes the saved sign-in.

The plan uses a shared monthly allowance. Tau won't fall back to a paid Gemini API key. See [Google's eligibility guide](https://ai.dev/connect) and [Unpaid Services terms](https://ai.google.dev/gemini-api/terms#unpaid-services).

## Other credentials

- MCP servers: see [MCP](mcp.md).
- Claude Code workers: sign in with Claude Code on the execution environment. See [subagents](subagents.md).
- Remote history and Fly Sprites: see [history](history.md) and [remote sessions](remote-sessions.md).

## Model catalog

Tau ships a model catalog with limits, capabilities, and prices. A host refreshes it from `pi.dev` in the background at startup if the cache is older than four hours. To refresh right away, run:

```sh
tau models refresh
```

A session keeps its catalog until `/reload`. A catalog record can change a model's endpoint and headers, so treat this refresh like a software update channel. Set `TAU_OFFLINE` to skip automatic checks.

Personas and native subagent launch models must name a model in the catalog. Tau skips a persona with an unknown model, and one unknown entry makes it ignore that file's whole `launchModels` list. Both show a warning. If a newly released model is missing, run `tau models refresh`. If it is still missing, update Tau, because a release can add models before `pi.dev` lists them.

## Verifying

Check a credential by making a small request with the intended persona. Do not print the environment or configuration into a transcript. If a secret ends up in a session or log, rotate it at the provider.
