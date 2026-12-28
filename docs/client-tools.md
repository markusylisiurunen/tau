# Client tools

A client tool is a tool that an attached client offers to the session. The model sees an ordinary tool, but it runs in the client. In a remote session, that means your laptop, while the agent's files are on another machine.

The TUI offers `diff_review` and `prefill_input`. Telegram offers [file delivery tools](telegram.md#files-and-voice). You can provide your own tools as [SDK handlers](sdk.md#provide-client-tools).

Only the main agent can call client tools. They exist while their client observes the session, and running calls are cancelled when it detaches. Names must be unique across host tools and all observing clients, so start extra TUI clients with `--no-client-tools`.
