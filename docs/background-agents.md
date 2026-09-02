# Daemon, dashboard, and child agents

Clodex has two separate parts:

- The **daemon** is the background engine. It keeps routing, OpenAI WebSocket
  continuation, compaction checkpoints, Secondwind workers, accounts, metrics,
  and diagnostics alive across Claude sessions.
- The **dashboard** is an optional terminal view and control panel. Closing it
  does not stop the daemon. You can use Clodex for months without leaving the
  dashboard open.

The daemon costs one small per-user background process and local storage under
`~/.clodex`. In return, main sessions, resumable sessions, and child agents
share stable routing and recovery.

## Selective routing

`clodex claude` connects Claude Code to a restart-stable, authenticated local
endpoint on port `17647`. Set `CLODEX_DAEMON_PORT` before installing the service
to change it.

```mermaid
flowchart LR
  UI["Claude Code"] --> D["Clodex daemon endpoint"]
  CHILD["Workflow or child agent"] --> D
  D --> R{"Requested model"}
  R -->|"explicit Clodex alias"| SW["Optional Secondwind"]
  SW --> OPENAI["Translated provider route"]
  R -->|"native Claude model"| ANT["Anthropic API"]
  TUI["Optional dashboard"] -->|"local control socket"| D
```

The important rules are:

- Only configured Clodex model ids and aliases are translated.
- Native Claude model ids pass to Anthropic with Claude Code's original login
  and request headers.
- A stale, disabled, or unknown Clodex alias returns a clear error. It never
  falls back to Sol or another default model.
- Every local request requires a signed launch ticket. Native Anthropic
  requests still use Claude Code's own provider authentication.
- Secondwind runs only on translated routes. Native Claude requests are not
  rewritten.

Configured Anthropic-compatible provider routes use Clodex's stricter
authentication, destination, redirect, and beta-feature checks. They do not
inherit Claude Code identity claims. This is separate from unchanged native
Claude passthrough. See the [Anthropic routing policy](anthropic-routing-policy.md).

Standalone `clodex server --proxy` creates a private local certificate
authority under `~/.clodex/http-proxy`. Normal `clodex claude` endpoint mode
does not use it. Clodex never installs a system-wide trusted certificate.

## Setup on macOS

The current checkout requires Bun 1.4.0 or newer and a pristine private Claude
Code **2.1.257 or newer** binary used only by the Claudex launcher. This
candidate is validated with **2.1.258**. Your normal `claude` installation and
settings stay separate and can be updated normally.
Clodex requires that private binary at
`~/.local/share/claudex/current/claude`, or at the absolute path in
`CLODEX_CLAUDE_PATH`. It never falls back to the normal `claude` command.
Clodex rejects the normal `~/.claude` directory, selects `~/.claude-clodex`
itself, and disables self-updates in every private Claude process. A separate
shell launcher is not required for isolation.

```bash
cd /path/to/clodex
bun install --frozen-lockfile
bun run check:ci
bun run install:global
```

Sign in to Anthropic on the first `clodex claude` launch; that login belongs to
the isolated Claude configuration. Configure OpenAI through Clodex, choose
routes, and install the daemon:

```bash
clodex providers auth openai
clodex models
clodex models --alias sol=clodex:openai-oauth:gpt-5.6-sol
clodex models --alias terra=clodex:openai-oauth:gpt-5.6-terra
clodex models --alias luna=clodex:openai-oauth:gpt-5.6-luna
clodex profiles save daily
clodex daemon install
clodex daemon status
```

Launch the shared setup with `clodex claude`. The lower-level
`clodex-claude` wrapper is useful for direct or resumed launches:

```bash
clodex claude --compaction hybrid
clodex-claude
clodex-claude --resume <session-id>
```

`clodex claude` installs the absolute `clodex-claude` process-wrapper path in
the child environment. Claude-spawned processes inherit the same daemon and
signed policy. Do not point `CLAUDE_CODE_PROCESS_WRAPPER` at a short-lived
version-manager shim.

Model and profile changes rewrite only Clodex-owned picker rows and generated
`clodex-sol`, `clodex-terra`, and `clodex-luna` agent files. This happens for
CLI changes and dashboard changes; user-owned agent files are left unchanged.

## Model switching and child agents

Use Claude Code's normal `/model` command for the main thread and the generated
agent names below for OpenAI children. Change a model only after the current
response and its tool work are complete. Clodex does not interrupt or move an
in-progress provider turn.

In hybrid mode, every main or child agent keeps separate readable history and
provider-private checkpoint state. At a visible compact boundary, Anthropic
returns a readable continuation plus an exact Claude-private block when its
50,000-token trigger is reached; Clodex also creates the matching OpenAI
checkpoint when available. Ordinary Claude turns maintain a hidden OpenAI
checkpoint without running a GPT answer. Private state never crosses providers.
This allows a thread to use Fable, then Sol, then Fable again after completed
turns.

Fable 5.1 uses its full 1,000,000-token window. Sol, Terra, and Luna keep Codex
CLI's 272,000-token working policy and compact at their own smaller limit.

An Anthropic private checkpoint is bound to Claude Code's validated stable
account UUID when present. Callers without that UUID fall back to an exact
credential fingerprint. An access-token refresh within the same Claude account
keeps native recovery; a different account UUID fails closed to the readable
summary.

Clodex reuses Claude Code's Agent and Workflow tools rather than adding another
dispatcher:

- A GPT parent can start a Fable, Opus, Sonnet, or Haiku child.
- A Claude parent can start the generated `clodex-sol`, `clodex-terra`, or
  `clodex-luna` child when that alias is enabled.
- Clodex creates those agent files only in its isolated Claude configuration.
  It never replaces a user-owned agent file with the same name.
- Every child gets its own transcript identity. Claude children use readable
  Claude context. Compatible GPT children use separate native OpenAI
  checkpoint state.
- Only the child's visible answer returns to its parent.

Each child's readable and opaque state belongs only to that child. An
OpenAI-locked parent does not lock a native Claude child because the child is a
separate agent branch. Claude Code's own nesting and concurrency limits still
apply.

Clodex does not patch the stock Workflow runner or raise its timeouts, token
budgets, or agent caps. Long silent Workflow behavior was not live-validated on
the pristine 2.1.258 client. Candidate smoke passed both child-provider
directions, direct Terra routing, tools, the dashboard, and Secondwind shadow
mode. Process-scoped network checks confirmed that Claude traffic reached
Anthropic and OpenAI traffic reached OpenAI. The candidate stayed isolated and
was stopped after testing; no production promotion was performed.

See [native compaction](native-codex-compaction.md) for hybrid, portable, and
OpenAI-locked behavior.

## Dashboard and service commands

Bare `clodex` starts the daemon if needed and opens the dashboard. `clodex
start` starts the daemon without a dashboard. `clodex stop` stops it.

- `1` through `5`: Overview, Usage, Diagnostics, Secondwind, Models
- Secondwind: `o`, `s`, `n` choose off, shadow, on; `Enter` confirms
- Models: arrow keys choose, `Space` stages enable/disable, `e` changes effort
  fallback, `h`/`p`/`l` choose hybrid/portable/OpenAI locked, `Enter` confirms
- `r`: refresh
- `q`: close the dashboard; the daemon keeps running

Optional upstream account-management and xAI features remain available through
their explicit `clodex accounts` and provider commands. They are not shown in
the normal dashboard or root help for this setup.

Service commands:

```bash
clodex daemon status
clodex daemon restart
clodex daemon logs
clodex daemon stop
clodex daemon uninstall
```

`clodex daemon install` creates a macOS LaunchAgent and starts it at login. On
other operating systems, run `clodex daemon run` under the user's service
manager.

## Secondwind

Secondwind 0.3.2 is bundled as a Clodex dependency. There is no separate
subscription or fee.

- `off`: bypass it. This is the default.
- `shadow`: measure a proposed lossless rewrite but send the original request.
- `on`: send rewritten tool output; failures fall back to the original.

Start with `shadow`, inspect the dashboard, then use `on` when the measured
results look useful. The mode is daemon-wide but affects only translated
Clodex routes.

## Storage and privacy

- `~/.clodex/clodex.sock` is the owner-only daemon control socket.
- `~/.clodex/daemon-metrics.sqlite` stores timestamps, route ids, hashed session
  ids, token counts, latency, and status. It does not store prompt or response
  text, OAuth tokens, or launch tickets.
- `~/.clodex/responses-checkpoints` may contain readable messages, tool state,
  and opaque OpenAI state. Treat it as sensitive.
- OAuth secrets remain in the macOS Keychain or configured credential helper.

Stop the daemon before copying `~/.clodex` for an encrypted backup. Back up the
credential store separately. OpenAI opaque state still requires the matching
account and compatible route.

## Troubleshooting

- `clodex daemon status`: check process, endpoint, and active-session state.
- `clodex daemon logs`: print daemon and inference log paths.
- `clodex-claude --check`: exits `0` when the discovered daemon is reachable.
- `CLODEX_REQUIRE_SERVER=1`: fail closed instead of launching unbridged Claude.
- Port occupied: set `CLODEX_DAEMON_PORT`, then reinstall the LaunchAgent.
- Child agent cannot connect: verify that the process wrapper and Bun paths are
  absolute and still exist.
- Clodex alias fails: run `clodex models --list`; do not expect a fallback model.
