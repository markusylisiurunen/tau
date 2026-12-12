# Diff tool

Built-in browser-based diff review tool using the diff-review protocol. The session TUI launches this tool locally for `/diff`.

Keep `src/diff_tool/` as an isolated island. Diff-tool-specific prompts, HTTP handlers, review state, and browser UI code stay here. Shared contracts with Tau core should stay narrow and explicit: the diff-review protocol client plus shared protocol/types. Do not import diff-tool-only logic from `src/core/`.

## Architecture

- `index.ts` — entry point (`runBuiltInDiffToolCommand`): parses launch env vars, connects the protocol client, starts the HTTP server, opens a browser, waits for close
- `protocol_client.ts` — TCP/NDJSON client that talks to Tau's diff review protocol server over a Unix socket. Supports concurrent in-flight requests over one initialized connection, plus the server-initiated `session.close` shutdown handshake. Methods: `getContext`, `listFiles`, `getDiff`, `submitThreadMessage`, `returnReview`, `cancelSession`, `setUiText`
- `http_server.ts` — local HTTP server that serves the React app's static build and exposes the review REST API. It starts an internal bootstrap review thread eagerly, generates the reviewer guide from that context, forks later guide and comment work from the prepared threads, optionally persists review state through a client-owned opaque storage adapter, and shuts down in response to Tau's `session.close` request before the protocol client disconnects.
- `review_state_persistence.ts` — validates and versions persisted review documents, fingerprints their captured diff scope, and separates durable review transcripts from runtime-only ephemeral agent state.
- `launcher.ts` — launches `node <cli> diff-tool` with the client-local working directory and diff-review session environment
- `browser.ts` — opens the URL via `open` (macOS) or `xdg-open` (Linux)
- `app/` — Vite + React TypeScript app (the browser UI)

The React client in `app/src/api.ts`, the handlers in `http_server.ts`, and the development mock in `app/dev-server.js` must agree. Update all three when changing the API.

## React app (`app/`)

Vite + React TypeScript single-page app. Has its own `package.json`, `tsconfig.json`, and `node_modules/`.

Key areas:
- `src/main.tsx` — React root mount and global style imports
- `src/App.tsx` — top-level composition for the shared session, Guide mode and its conversation panel, and Diff mode
- `src/features/` — feature-owned components, hooks, and styles for diff, guide, review, and thread behavior
- `src/ui/` — shared controls and content renderers
- `src/styles/` — global normalization, tokens, and text-input styling
- `src/api.ts` — fetch wrappers for each API endpoint
- `src/types.ts` — app aliases for the narrow contracts exported by `shared_types.ts`

### Install and build

```sh
npm run setup    # from the repository root
cd src/diff_tool/app
npm run build    # outputs to app/dist/
```

The main project build (`npm run build` at repo root) runs the app build automatically and copies `app/dist/` into `dist/diff_tool/app/dist/`.

## Developing the React app

The user starts the dev server. Do not run `npm run dev` or `npx vite` yourself. When the user asks to use `@@skill:agent-browser`, ask them to run this command if needed and share the URL Vite prints:

```sh
cd src/diff_tool/app
npm run dev
```

Vite serves both the app and the mock review in `dev-server.js`. Each process has its own in-memory review. Refreshing the page keeps edits. Restarting Vite resets the sample data. Submitting or cancelling logs the result in that terminal.

To work against a real TUI-created review, the user can set `DIFF_TOOL_API_URL=http://127.0.0.1:<port>` for `npm run dev` using the port from that session. This routes review actions to the live session, including submission and cancellation.

### What to verify with agent-browser

- File list renders all sample files with correct status labels
- Clicking a file loads its individual diff
- "whole diff" button loads the full session diff
- Thread creation: sending a message creates a new thread and shows the mock response
- Thread selection: clicking a thread shows its message history
- Review submission and cancellation
- Guide and Diff layouts at their supported desktop widths
