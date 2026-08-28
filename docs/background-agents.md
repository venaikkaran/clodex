# Daemon, dashboard, and child agents

Clodex has two separate parts:

- The **daemon** is the background engine. It keeps routing, OpenAI WebSocket
  continuation, compaction checkpoints, Secondwind workers, accounts, metrics,
  and diagnostics alive across Claude sessions.
- The **dashboard** is an optional terminal view and control panel. Closing it
  does not stop the daemon. You can use Clodex for months without leaving the
  dashboard open.

The daemon costs one small per-user background process and local storage under
`~/.clodex`. In return, main sessions, resumable sessions, workflows, subagents,
agent teams, and background Claude processes share stable routing and recovery.

## Selective routing

`clodex claude` connects Claude Code to a restart-stable local proxy on port
`17647`. Set `CLODEX_DAEMON_PORT` before installing the service to change it.

```mermaid
flowchart LR
  UI["Claude Code"] --> D["Clodex daemon proxy"]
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
- Translated routes require a signed local launch ticket. Native Anthropic
  passthrough does not use that ticket for provider authentication.
- Secondwind runs only on translated routes. Native Claude requests are not
  rewritten.

Configured Anthropic-compatible provider routes use Clodex's stricter
authentication, destination, redirect, and beta-feature checks. They do not
inherit Claude Code identity claims. This is separate from unchanged native
Claude passthrough. See the [Anthropic routing policy](anthropic-routing-policy.md).

The proxy creates a private local certificate authority under
`~/.clodex/http-proxy`. Clodex adds that certificate only to processes it
launches. It does not install a system-wide trusted certificate.

## Setup on macOS

The current checkout requires Bun 1.4.0 or newer and Claude Code 2.1.250:

```bash
cd /Users/kv/Documents/clodex
bun install --frozen-lockfile
bun run check:ci
bun run install:global
```

Sign in to Claude Code normally for native Anthropic models. Configure OpenAI
through Clodex, choose routes, patch Claude Code, and install the daemon:

```bash
clodex providers auth openai
clodex models
clodex models --alias sol=clodex:openai-oauth:gpt-5.6-sol
clodex profiles save daily
clodex patch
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

## Model switching and child agents

Use Claude Code's normal `/model` command or Agent model field. Change a model
only after the current response and its tool work are complete. Clodex does not
interrupt or move an in-progress provider turn.

Claude Code's readable transcript is the common history. Provider-private
reasoning and compaction state never cross providers. This allows a main thread
to use Fable, then Sol, then Fable again in hybrid or portable mode.

Clodex reuses Claude Code's Agent tool, workflows, and agent teams rather than
adding another dispatcher:

- A GPT parent can start a Fable, Opus, Sonnet, or Haiku child.
- A Claude parent can start a Sol or other configured GPT child.
- Every child gets its own transcript identity. Compatible GPT children also
  get separate native checkpoint state.
- Only the child's visible answer returns to its parent.

An OpenAI-locked parent does not lock a native Claude child because the child
is a separate agent branch. Claude Code's own nesting and concurrency limits
still apply.

See [native compaction](native-codex-compaction.md) for hybrid, portable, and
OpenAI-locked behavior.

## Dashboard and service commands

Bare `clodex` starts the daemon if needed and opens the dashboard. `clodex
start` starts the daemon without a dashboard. `clodex stop` stops it.

- `1` through `6`: Overview, Usage, Accounts, Diagnostics, Secondwind, Models
- Accounts: arrow keys choose, `Enter` selects, `o` signs in to OpenAI
- Secondwind: `o`, `s`, `n` choose off, shadow, on; `Enter` confirms
- Models: arrow keys choose, `Space` stages enable/disable, `e` changes effort
  fallback, `h`/`p`/`l` choose hybrid/portable/OpenAI locked, `Enter` confirms
- `r`: refresh
- `q`: close the dashboard; the daemon keeps running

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

- `clodex daemon status`: check process, proxy, and active-session state.
- `clodex daemon logs`: print daemon and inference log paths.
- `clodex-claude --check`: exits `0` when the discovered daemon is reachable.
- `CLODEX_REQUIRE_SERVER=1`: fail closed instead of launching unbridged Claude.
- Port occupied: set `CLODEX_DAEMON_PORT`, then reinstall the LaunchAgent.
- Child agent cannot connect: verify that the process wrapper and Bun paths are
  absolute and still exist.
- Clodex alias fails: run `clodex models --list`; do not expect a fallback model.
