# Use Claude and Codex models in one Claude Code session

[![npm version](https://img.shields.io/npm/v/%40bman654%2Fclodex.svg)](https://www.npmjs.com/package/@bman654/clodex)

**clodex** is a local bridge for Claude Code. It sends explicit Clodex model
routes to OpenAI, while normal Claude model names continue to Anthropic with
Claude Code's own login. You may also explicitly remap a built-in selector such
as `sonnet` to one configured Clodex route. You keep Claude Code's interface and
tools while choosing the model that handles each completed turn.

Sign in with a ChatGPT/Codex subscription, or use an OpenAI or OpenCode Go API
key. Pick an enabled model from Claude's `/model` menu and keep the Claude Code
experience around it:

- main sessions, resumable sessions, and Claude Code's child-agent tools;
- Claude Code's terminal UI, system prompt, tools, skills, hooks, and MCPs;
- model aliases such as `sol`, `terra`, and `luna` in prompts and agent
  frontmatter; and
- long-running context with prompt caching and optional native Codex
  compaction.

One local daemon handles selective routing, translation, OpenAI WebSocket
continuation, caching, compaction, accounts, metrics, and diagnostics for every
Claude session and its children. The terminal dashboard is only a view and
control panel for that daemon. It is not required for Clodex to work.

![Model picker](./docs/model-picker.png)

> clodex is derived from the original [relay-ai](https://github.com/jacob-bd/relay-ai) project, heavily modified and streamlined for this one use case, with the full commit history preserved.

Contributions are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md) for how to scope a PR and what the quality bar is.

When installing a local checkout, use `bun run install:global`. It replaces an
older global tarball cleanly, retains one stable package archive, and verifies
that every runtime artifact matches the checkout.

## Quick start

Clodex launches a separate, pristine Claude Code binary without changing it.
This release requires Claude Code **2.1.257 or newer** and is validated with
**2.1.258**. Your normal `claude` installation and settings stay separate and
can be updated independently.

Clodex never finds Claude through `PATH`. Put the reviewed private binary at
the stable pin below, or set `CLODEX_CLAUDE_PATH` to its absolute path:

```bash
mkdir -p ~/.local/share/claudex/current
ln -sfn /absolute/path/to/private/claude ~/.local/share/claudex/current/claude
```

The default Clodex Claude settings live in `~/.claude-clodex`; normal Claude
continues to use `~/.claude`. A custom `CLODEX_HOME` gets its own
`$CLODEX_HOME/claude-config`, unless an absolute, non-`~/.claude`
`CLAUDE_CONFIG_DIR` is set. Every private Claude process gets
`DISABLE_UPDATES=1`, so only a reviewed pin change can replace its binary.

Clodex targets **Bun 1.4.0**. `bun --revision` shows the exact build in use.
Compatibility PRs record the validated revision and run the full repository
gate before installation.

For this checkout on macOS, install the exact code you reviewed:

```bash
cd /path/to/clodex
bun install --frozen-lockfile
bun run check:ci
bun run install:global
```

`bun --version` must report 1.4.0 or newer. The local installer builds the
checkout, installs a content-addressed package under `~/.clodex/packages`, and
checks that the installed runtime matches the build.

Then sign in to OpenAI and choose the models Claude should show:

```bash
clodex providers auth openai
clodex models
clodex models --alias sol=clodex:openai-oauth:gpt-5.6-sol
clodex models --alias terra=clodex:openai-oauth:gpt-5.6-terra
clodex models --alias luna=clodex:openai-oauth:gpt-5.6-luna
clodex daemon install
clodex daemon status
clodex claude
```

Claude models need no Clodex provider entry. On the first `clodex claude`
launch, sign in to Anthropic inside the isolated Claude configuration. That
login does not change the normal Claude configuration. After setup, use
`clodex claude` for mixed-model sessions. Inside Claude Code, `/model` can
switch between native Claude models and enabled Clodex aliases after the
current response and tool work have finished.

In a terminal, bare `clodex` opens the optional daemon dashboard. `clodex
start` installs or starts the persistent daemon without opening the dashboard.
Closing the dashboard does not stop the daemon.

OAuth credentials are stored in the OS credential store. Browser-based ChatGPT
sign-in is available with `clodex providers auth openai --browser`. API-key
users can use `clodex providers add`. Favorites and aliases feed `/model`,
routing, and subagent model selection. Routing profiles save favorites,
aliases, and built-in remaps. Clodex writes its model picker and agent entries
through Claude Code's supported configuration files.

## What you get inside Claude Code

| Claude Code capability | With Codex models through clodex |
| --- | --- |
| Main sessions and named child agents | Yes |
| Claude Code system prompt, skills, tools, and model frontmatter | Yes |
| Anthropic and OpenAI models in the same Claude installation | Yes |
| Correct per-model context windows in Claude Code | Yes |
| Persistent shared daemon and OpenAI WebSocket continuation | Yes |
| Stable prompt-cache routing and explicit cache breakpoints | Yes |
| Selectable readable and provider-native compaction | Hybrid is the default; policy is per launch and per agent branch |
| In-process Secondwind tool-output optimization | Built in; defaults off |

Clodex can also expose a local Anthropic-compatible endpoint, but
the primary path is `clodex claude`: Claude Code remains the client and clodex
routes only the selected configured models.

### Claude Code Plans and ToS

Clodex does not duplicate Claude Code's OAuth flow. Its authenticated local
endpoint passes unremapped native Claude requests to Anthropic with Claude
Code's own credentials unchanged. Only configured Clodex routes are translated.

## How it works

`clodex claude` routes every main session and Claude-spawned child through one
restart-stable, authenticated local endpoint. Signed launch tickets keep
Clodex routes on their parent's account selection and compaction policy. Native
Claude requests do not use a Clodex provider account: the endpoint passes them
to Anthropic with Claude Code's original authentication.

```mermaid
flowchart LR
  CC["Claude Code"] --> D["Clodex daemon"]
  CHILD["Workflows and subagents"] --> D
  D --> R{"Explicit Clodex route?"}
  R -->|"yes"| SW{"Secondwind mode"}
  SW --> CACHE["Translation, cache routing, and compaction"]
  CACHE --> OAI["OpenAI Responses WebSocket"]
  R -->|"no: native Claude model"| ANT["Anthropic API"]
```

Standalone `clodex server` supports:

- **`--proxy`** — selectively reroutes configured provider models while Anthropic
  requests retain Claude Code's own login.
- **`--endpoint`** — exposes a local Anthropic-format gateway and model catalog.

See [background agents](docs/background-agents.md) for wrapper and service
details.

## Efficiency and context lifecycle

### Prompt caching

Clodex keeps cacheable prefixes stable across main sessions and child-agent
branches:

- stable session-derived `prompt_cache_key` routing;
- OpenAI cache breakpoints and 30-minute cache options on supported API-key
  models;
- removal of changing Anthropic billing metadata from OpenAI OAuth prompts;
- persistent WebSocket `previous_response_id` continuation, isolated by
  account, model, effort, session, and agent lineage; and
- unchanged request bytes when Secondwind has nothing to rewrite.

The dashboard reports uncached input, cache reads, cache writes, output, cache
share, API-equivalent cost, and the current OpenAI login's rate windows.

### Context and compaction modes

Portable and Hybrid ask Anthropic for server compaction. Once the input reaches
50,000 tokens, Anthropic returns a readable continuation and an exact
Claude-private block; below that point, the result remains readable only.
Clodex can replay the private block only to the same compatible Claude route
and credential identity. It uses Claude Code's validated stable account UUID
when present, or the exact credential fingerprint when a caller has no UUID.
An access-token refresh within the same Claude account therefore keeps native
checkpoint recovery; a different account UUID fails closed to the readable
continuation. OpenAI native compaction instead returns opaque OpenAI state that
Clodex must also replay unchanged. Provider-private state never crosses between
Anthropic and OpenAI; the readable continuation is what makes switching safe.

Clodex therefore offers three modes for each new launch:

| Mode | Automatic long-context handling | Claude `/compact` | Model switching |
| --- | --- | --- | --- |
| `hybrid` (default) | Claude keeps its full readable window and matching Claude-private state; hidden OpenAI checkpoints roll at the active native route's smaller limit | Creates one readable continuation plus provider-private Claude and OpenAI checkpoints when available | Allowed at completed turn boundaries; an oversized GPT switch requires a matching rolling checkpoint |
| `portable` | Anthropic server compaction keeps a readable continuation and may restore its exact Claude-private block; native OpenAI compaction is disabled | Readable continuation; Claude-private state when the 50,000-token trigger is reached | Allowed through the readable continuation |
| `openai-locked` | Native OpenAI checkpoints on compatible GPT routes | Native on compatible OpenAI OAuth; on a Claude route, switch to Sol, Terra, or Luna before `/compact` | Allowed until the manual native checkpoint succeeds; then only a compatible OpenAI route may continue that agent branch |

> **Candidate validation (2026-09-01):** Claude Code 2.1.258 passed real Fable
> 5.1 Hybrid compaction without filling its context window. It stored matching
> Anthropic and OpenAI private checkpoints. Recall survived model switching and
> a daemon restart. Tools, both child-provider directions, direct Terra routing,
> the dashboard, and Secondwind shadow mode passed. Process-scoped network
> checks confirmed that Claude and OpenAI traffic reached the correct provider
> hosts. The full automated gate and build passed in an isolated candidate; no
> production promotion was performed.

Choose a mode for one launch with:

```bash
clodex claude --compaction hybrid
clodex claude --compaction portable
clodex claude --compaction openai-locked
```

The dashboard's Models view saves the default for new launches: press `h`, `p`,
or `l`, then confirm with `Enter`. A successful manual native compaction must be
stored durably before `openai-locked` locks the branch. A provider or storage
failure returns an error and leaves it unlocked. The lock belongs only to that
main or child agent branch, not the whole Claude session and not the daemon.

In hybrid mode, Claude's readable history remains the portable source of truth.
At a visible `/compact`, Anthropic returns that readable continuation and, when
its 50,000-token trigger is reached, an exact Claude-private block. Clodex
stores the private block only for the same Claude model, credential identity,
effort, endpoint, system, tools, session, and agent. Credential identity is the
validated stable Claude account UUID when present, otherwise the exact
credential fingerprint. A token refresh in the same account keeps recovery; a
different account UUID uses the readable continuation instead. Clodex then
creates the matching OpenAI checkpoint when available. After ordinary Claude
turns, it also maintains an OpenAI checkpoint when the native route reaches its
own threshold. This does not shorten Claude's 1M window or run a normal GPT
answer. A native failure leaves the valid readable continuation usable. Clodex
never replaces conversation content with an empty marker.

The OpenAI account must match. Models may share opaque state only when OpenAI
supplies the same compatibility hash. Without that hash, the model and resolved
effort must also match exactly.

Before a switch to a smaller OpenAI window, Clodex checks the active readable
branch. It may use only a compatible rolling checkpoint from that exact session
and agent branch. Otherwise the switch is blocked with a clear request to run
`/compact` first.

Clodex uses the same remote-compaction v2 flow as Codex CLI: a warm response
chain sends an in-band `compaction_trigger`, while a cold/manual request sends
the full current context plus that trigger through the normal Responses
transport. The public standalone compact endpoint remains an explicit test or
custom-transport seam; ChatGPT OAuth does not depend on it.
Fable 5.1 uses its full 1,000,000-token Claude window. Standard Sol, Terra, and
Luna follow Codex CLI's 272,000-token working policy: native compaction at 244,800
tokens and a 258,400-token hard usable stop. Hybrid rolling checkpoints arm at
226,400 tokens so a later switch still has 32,000 tokens for host instructions
and tools. Only genuine 1M Claude identities receive the client `[1m]` suffix.
Set `CLODEX_OPENAI_COMPACTION=0` as an
emergency switch that disables native compaction, or lower the trigger with
`CLODEX_OPENAI_COMPACT_THRESHOLD`. See the
[native compaction guide](docs/native-codex-compaction.md) for the exact safety
and recovery rules.

### Secondwind

[Secondwind](https://github.com/orchetron/secondwind) 0.3.2 is bundled with Clodex.
There is no separate service or fee. It optionally optimizes tool output before
Clodex translates a request:

- `off` bypasses it;
- `shadow` measures a lossless rewrite while sending the original request; and
- `on` sends rewritten tool outputs, with fail-open fallback.

Each Claude conversation keeps a reusable Secondwind session on a stable worker,
so repeated tool outputs use Secondwind's freeze cache. Different conversations
remain parallel across a machine-sized Bun child-process pool. Workers recycle
after bounded request or resident-memory budgets, returning native allocator
high-water memory to the OS.

Secondwind runs only on translated Clodex routes. Native Claude requests pass
through unchanged. The selected daemon-wide mode persists and applies to the
next translated request.
New installations and upgrades without a saved Secondwind mode start in `off`.
Saved modes remain unchanged. Use the dashboard's Secondwind view to confirm a
live change to `shadow` or `on`.
Secondwind reports measured tool-output tokens and the percentage of those tokens saved, cache-aware
API-equivalent savings, lifetime totals, top parent sessions, and median/p95
latency.

An initial Luna/medium codec-stress screen used three fresh sessions per
condition. All hidden graders passed, while median total input fell in each
case:

| Benchmark | Correct off / on | Median input off | Median input on | Change |
| --- | ---: | ---: | ---: | ---: |
| Null, empty, and absent values | 3/3 · 3/3 | 139K | 118K | −15.2% |
| Parent-child dependency join | 3/3 · 3/3 | 163K | 118K | −27.5% |
| Grouped path restoration | 3/3 · 3/3 | 126K | 119K | −5.3% |

Across optimized requests, Secondwind rewrote 42 blocks and removed 23,992 of
53,178 measured tool-output tokens (45.1%). See the
[benchmark report](benchmarks/secondwind/results/luna-medium-2026-07-30/README.md)
for the method, latency, and raw results.

## Persistent daemon and dashboard

The **daemon** is the background engine. It keeps the authenticated endpoint,
OpenAI WebSocket pools, compaction checkpoints, OpenAI sign-in state, Secondwind workers,
metrics, and diagnostics alive across Claude sessions. Its benefit is faster
continuation and reliable recovery for long sessions and child agents. Its cost
is one small background process and local state under `~/.clodex`.

The **dashboard** is an optional terminal control panel for that daemon. It
shows status and usage and lets you change models, effort fallback, Secondwind,
diagnostics, and the default compaction mode. It does not provide account or xAI
controls. Closing it does not stop or weaken the daemon.

```bash
clodex daemon install       # macOS LaunchAgent; starts at login
clodex start                # install/start the persistent daemon; no dashboard
clodex-claude               # launch a bridged Claude session
clodex                      # start if needed, then open the Ink dashboard
clodex stop                 # stop the daemon
```

Bare `clodex` starts the daemon if needed and opens five views: Overview, Usage,
Diagnostics, Secondwind, and Models. Press `1`–`5` to switch views. Usage
supports day/last-7-days/last-30-days navigation with `Tab`, `Shift+Tab`, `←`,
`→`, and `0`.
Secondwind mode changes require confirmation. Secondwind processes every translated
Clodex request before provider translation; native Claude bypasses it. The Models view enables or disables
models in the live route catalog and native picker settings used by new Claude launches.
It also changes the effort fallback and saved compaction mode. Press `h` for
hybrid, `p` for portable, or `l` for OpenAI locked, then `Enter` to confirm.
The Diagnostics view switches between compact error-only logs and full lifecycle logs;
full mode records native compaction start, completion, duration, and recovery details.

### Usage, caching, and API-equivalent cost

The Usage view shows input, cache reads, cache writes, output, request failures,
cache share, and what the same Sol, Terra, and Luna traffic would cost at
published OpenAI API rates. Subscription usage is not billed by these figures.

![Clodex usage dashboard with token history, cache share, and API-equivalent cost](./docs/dashboard-usage.png)

### Secondwind savings and latency

The Secondwind view reports measured tool-output tokens removed, percent saved,
cache-aware estimated savings, top sessions, and median/p95 latency added by the
optimizer.

![Clodex Secondwind dashboard with measured token savings and latency](./docs/dashboard-secondwind.png)

Metrics are retained for 400 days in owner-only SQLite. They aggregate in memory
and flush as one compact batch row each minute or after 1,000 records; dashboard
reads do not force disk writes, and shutdown flushes immediately. Cost figures
for Sol, Terra, and Luna include Standard/Fast, cache, and long-context pricing.
They are API-equivalent estimates, not ChatGPT subscription charges.

## CLI reference

### `clodex claude [options] [claude-flags]`

Launch Claude Code bridged to OpenAI models. Unrecognized flags (and everything after `--`) pass through to Claude Code (`-c`, `--resume`, `--print`, …).

| Flag | Effect |
| --- | --- |
| `--endpoint` | Accepted for compatibility; `clodex claude` always uses the daemon's selected transport |
| `--save-mode` | Accepted with `--endpoint` for compatibility |
| `--dry-run` | Resolve the same daemon model as a real launch and print a preview without starting the daemon or Claude Code |
| `--trace` | Write debug logs to `~/.clodex/logs/` and show errors on exit |
| `--fast` | Request OpenAI Fast processing for ChatGPT/Codex OAuth models in this launch |
| `--compaction <hybrid\|portable\|openai-locked>` | Select context policy for this launch; otherwise use the saved mode or hybrid |
| `--provider <id>` | Boot provider id; requires `--model` and an enabled favorite |
| `--model <id>` | Boot model id; requires `--provider` and an enabled favorite |
| `--help`, `--version` | Help / version |

Notes:

- `--proxy` belongs to standalone `clodex server` and is rejected by
  `clodex claude`.
- Every real `clodex claude` launch uses the persistent daemon. An explicit
  provider/model that is not an active favorite fails instead of starting a
  temporary proxy or silently choosing another model.
- A new session without an explicit model honors the isolated Claude setting
  first, then the last saved launch provider/model. A resumed session keeps its
  saved model. Claude's own `--model` flag overrides these defaults.
- `--fast` sets the initial Fast state for this Claude session and is signed into
  the launch ticket for inherited processes. Claude `/fast on` and `/fast off`
  override it per request for OpenAI OAuth routes.
- Change models only after the current answer and its tool work have finished.
  Claude Code carries the readable transcript across providers. Clodex never
  sends Anthropic private thinking to OpenAI or OpenAI opaque compaction state
  to Anthropic.
- In `openai-locked` mode, a successful native `/compact` locks only that agent
  branch. Before that success, model switching remains available. A native
  Claude child remains portable and may return its visible result to the locked
  parent.
- In a Clodex-launched Claude, `/fast` is session-only. It does not write the
  Fast preference to `~/.claude-clodex/settings.json` or change bare Claude.
  OpenAI API-key routes remain Standard.
- OpenAI can serve a Fast request on the Standard tier. Clodex reports the
  actual `service_tier` in Claude usage and trace logs instead of claiming Fast.
- Claude Code may save the launched model to
  `~/.claude-clodex/settings.json`. This affects later `clodex claude` launches,
  not bare `claude`.
- Non-interactive stdin reuses your last provider/model instead of showing the
  wizard.

### `clodex server [options]`

Foreground gateway, same two bridge modes, no Claude Code launch — point any Anthropic-format client at it.

Common options (both modes):

| Flag | Effect |
| --- | --- |
| `--endpoint` | Endpoint mode for this run: Anthropic-format HTTP gateway |
| `--proxy` | Proxy mode for this run: selective `api.anthropic.com` MITM proxy (default when nothing is saved; local only) |
| `--save-mode` | With `--endpoint`/`--proxy`: save that mode as the `server` default |
| `--port <1-65535>` | Listen port (default 17645) |
| `--no-discovery` | Don't advertise this server in `~/.clodex/server-runtime.json` (`CLODEX_NO_DISCOVERY=1` also works). Use it for a standalone endpoint the `clodex-claude` wrapper should ignore. |
| `--ws-diagnostics` | Log sanitized request envelopes and WebSocket head decisions |
| `--help`, `--version` | Help / version |

Endpoint mode only (an error if combined with `--proxy`):

| Flag | Effect |
| --- | --- |
| `--quick`, `--saved` | Start immediately from saved/default settings, skipping the wizard |
| `--listen local\|network` | One-run listen mode override |
| `--providers all\|favorites\|id1,id2` | One-run provider catalog override |
| `--mask-gateway-ids` / `--no-mask-gateway-ids` | Mask or expose vendor names in discovery model ids (see below) |
| `--password <value>` | One-run network-mode server password |

Bare `clodex server` uses the saved mode, defaulting to proxy. Endpoint mode
opens its wizard only on a TTY; `--quick` and non-interactive launches use saved
settings. Network endpoint mode requires a saved password or `--password`.

Endpoint discovery masks vendor strings by default for Claude clients that
reject non-Anthropic model ids. Requests may still use the masked id, canonical
`clodex:<provider>:<model>` id, or a saved alias. Use
`--no-mask-gateway-ids` when readable discovery ids are preferred.

Endpoint-mode endpoint (default port 17645):

```
ANTHROPIC_BASE_URL=http://127.0.0.1:17645/anthropic
```

Local endpoint mode accepts any API key; network mode requires its password.
Proxy mode prints the proxy and CA environment to export—do not set
`ANTHROPIC_BASE_URL` there. Multiple standalone servers may coexist through
`~/.clodex/server-runtime.json`; `--no-discovery` keeps one private.

Examples:

```bash
# Endpoint gateway serving only your favorites, no prompts, for a local client
clodex server --endpoint --quick --providers favorites

# Proxy mode for an existing-auth Claude Code (export the env it prints)
clodex server --proxy
```

### `clodex patch [--restore]`

This is a legacy compatibility command. Current releases use Claude Code's
supported settings and agent files, so the command never reads or changes a
Claude Code binary.

| Flag | Effect |
| --- | --- |
| `--restore` | Refuse safely and direct legacy recovery to the preserved 3.2 tool |
| `--trace` | Accepted for compatibility; no binary is inspected |
| `--help` | Help |

Legacy backups and patch manifests are left untouched. Use the separately
preserved Clodex 3.2 installation only when restoring its old versioned binary.

### `clodex models` / `clodex favorites`

Manage favorite models (max 20) and short aliases. Favorites feed the
endpoint-mode `/model` switch menu, proxy-mode routing, and Claude's native
model settings. Saved to `~/.clodex/config.json`.

| Flag | Effect |
| --- | --- |
| *(none)* | Interactive manager for favorites, aliases, and built-in Sonnet/Opus/Haiku/Fable remaps |
| `--list` | Print the exact `clodex:<provider-id>:<model-id>` names (and aliases) without opening the manager |
| `--alias <name=target>` | Save a short name for a favorite, e.g. `--alias sol=clodex:openai-oauth:gpt-5.6-sol` (the `clodex:` prefix is optional in the target) |
| `--unalias <name>` | Remove a saved short name |
| `--effort-policy <provider-default\|up\|down\|exact>` | Choose how unsupported reasoning effort is omitted, rounded, or rejected |
| `--context <model>=standard\|max\|default\|tokens>` | Select a model's effective context stop |
| `--save` | Persist the accompanying `--context` selection and reload a running daemon |
| `--help`, `--version` | Help / version |

### `clodex profiles`

Save and switch complete routing snapshots. Each profile contains favorites,
explicit Clodex aliases, and built-in remaps.

```bash
clodex profiles save work
clodex profiles list
clodex profiles show work
clodex profiles use work
clodex profiles delete work
```

Native names such as `fable`, `opus`, `sonnet`, `haiku`, and `claude-*` route to
Anthropic unless you explicitly configure a built-in remap. See [routing
profiles](docs/routing-profiles.md) for strict validation and reload behavior.

Clodex uses one effort vocabulary: `off`, `none`, `minimal`, `low`, `medium`,
`high`, `xhigh`, and `max`. `off` and `none` are equivalent. The default policy
is `down`, which uses the nearest supported effort at or below the request. If
there is no lower choice, it uses the model's lowest level. Adjusted requests
include `x-clodex-effort-resolution`; Clodex prints at
most 32 unique, privacy-safe adjustment warnings per running server. Native
Anthropic routes use adaptive thinking plus `output_config.effort`. Policy
changes reload a running daemon. Standalone servers keep their startup policy.
Native message and token-count requests use the same policy.

### `clodex providers [subcommand]`

| Subcommand | Effect |
| --- | --- |
| *(none)* | Provider hub wizard |
| `add` | Choose subscription sign-in or add an OpenAI or OpenCode Go API key |
| `auth openai` | Sign in with ChatGPT/Codex-plan OAuth (device code or browser) |
| `auth openai --browser` | Sign in through a loopback browser callback |
| `auth xai` | Legacy: sign in with a SuperGrok subscription (device code) |
| `list` | Show configured providers |
| `remove <id>` | Remove a provider by id |
| `refresh-models [id]` | Update cached model lists |

The normal setup uses `openai` (API key), `opencode-go` (API key), or
`openai-oauth` (ChatGPT/Codex plan). OpenCode Go uses a curated mixed-protocol
catalog; see [docs/opencode-go.md](./docs/opencode-go.md). The legacy
`xai-oauth` command remains available only when explicitly invoked; it is not
part of the normal help, setup, or dashboard flow.

### Root

```
clodex --help       # overview of all commands
clodex --version    # version
```

## Configuration

- Config lives under `~/.clodex`; override it with `CLODEX_HOME`. Legacy
  `~/.relay-ai` config migrates automatically without modifying the source.
- Credentials live in the OS credential store. Recovery metadata and mutation
  locks are fail-closed and serialized under the native `~/.clodex` account
  home. Use Clodex commands rather than deleting keychain entries or active lock
  files manually. Local filesystems must support hard links.
- Set `CLODEX_CREDENTIAL_HELPER` to an absolute executable to use an external
  secure store; see [credential helpers](docs/credential-helpers.md).
- Anonymous routes strip credential-bearing headers; authenticated routes
  forward configured provider headers.
- Configured Anthropic routes use a negative-only identity and beta policy, and
  block unsafe credential destinations and redirects. See
  [Anthropic routing policy](docs/anthropic-routing-policy.md).
- `CLODEX_CLAUDE_PATH` selects a private Claude Code binary. Without it,
  Clodex requires `~/.local/share/claudex/current/claude`; it never falls back
  to the normal `claude` command on `PATH`.
- `HTTP_PROXY`, `HTTPS_PROXY`, and `NO_PROXY` apply to Clodex OAuth, discovery,
  OpenAI HTTP, and Responses WebSocket traffic.

### Local state and backups

- `~/.clodex/config.json` stores routing preferences. `accounts.json` stores
  account labels and ids, while OAuth secrets remain in the macOS Keychain or
  configured credential helper.
- `~/.clodex/responses-checkpoints` can contain readable messages, tool state,
  and opaque OpenAI state. Cache checkpoints expire after seven days. A
  successful manual native checkpoint is pinned because deleting it would make
  its Claude marker unusable; Clodex refuses a new locked checkpoint instead of
  silently evicting an old one when its quota is full.
- `~/.clodex/anthropic-compaction-checkpoints` contains exact Claude-private
  compaction blocks. They are reused only by an exact matching Claude route and
  validated account UUID, or by an exact credential fingerprint when no UUID is
  available. A different account UUID or another mismatch continues from the
  readable summary instead.
- `~/.clodex/http-proxy` contains the private local certificate authority used
  only by Clodex-launched processes. Keep all of `~/.clodex` private. Clodex
  creates sensitive directories as `0700` and sensitive files as `0600`.
- For a backup, stop the daemon first and copy `~/.clodex` to encrypted storage.
  Back up the credential store separately. Provider-private checkpoints are not
  a portable export and still require their matching account identity and route.
- Do not delete a locked checkpoint while its agent branch matters. Make a
  readable handoff in a new portable turn before retiring native state.

## Known limitations

- Cost display inside Claude Code is inaccurate for translated provider models
  because Claude Code applies its own pricing table.
- Clodex does not patch or replace Claude Code's Workflow runner, and it does
  not raise its timeouts or limits. Long silent Workflow behavior was not live
  validated on the pristine 2.1.258 candidate. Use normal named Agent children
  for the tested path; a two-child parallel smoke is still pending.
- Claude Code reads model picker metadata when a Claudex process starts. Restart
  Claudex after changing a model's context window or effort capabilities.
- ChatGPT/Codex OAuth requires `store:false` upstream; some OpenAI cache controls are intentionally omitted on OAuth routes because they returned empty responses during compatibility testing.
- An already-oversized legacy Claude transcript that never acquired a native
  compaction checkpoint may not be recoverable in place. Create a new session
  from a portable handoff instead of repeatedly replaying it.

## License

MIT — see [LICENSE](LICENSE).
