# Native OpenAI/Codex compaction

OpenAI native compaction is a Responses API feature. It is not a prompt that
asks a model to summarize a chat.

Clodex gives OpenAI a complete, ordered Responses input sequence. It can
contain user and assistant messages, reasoning items, tool calls, tool results,
and other Responses items. OpenAI returns a canonical output array containing
opaque compaction state. Clodex keeps that opaque item unchanged, while also
retaining recent user messages and any developer instruction chunks that it
moved out of the size-limited top-level `instructions` field.
The endpoint is stateless: the caller sends the full current context, and that
input must still fit the model window. Clodex never prunes the returned array.

The operation needs:

- credentials for a compatible OpenAI Responses route;
- the model and resolved reasoning effort;
- a complete, dependency-safe input prefix; and
- enough time and provider quota for the compaction request.

Clodex first tries an in-band `compaction_trigger` on a matching live response
head. This preserves the warm OpenAI cache. If there is no usable live head, it
uses `POST /responses/compact`.

## Choose a mode

The setting is signed into each new launch ticket. It does not change an
already running launch.

```bash
clodex claude --compaction hybrid
clodex claude --compaction portable
clodex claude --compaction openai-locked
```

The dashboard Models view saves the default for later launches. Press `h` for
hybrid, `p` for portable, or `l` for OpenAI locked, then press `Enter`.

### Hybrid (default)

- Compatible GPT routes create native checkpoints automatically near their
  context limit.
- Claude `/compact` still creates a readable Claude Code summary.
- You may switch between Claude and GPT after a response and its tool work have
  finished.
- Automatic native checkpoints do not lock the branch.

This is the normal daily-use mode. Claude Code's readable transcript remains
the shared record. Each compatible GPT route can also keep private OpenAI state
behind that record.

### Portable

- Native OpenAI compaction and native checkpoint recovery are disabled.
- Claude `/compact` creates a readable Claude Code summary.
- The branch may switch providers and models.

Use this when easy handoff matters more than OpenAI's native context quality.
`CLODEX_OPENAI_COMPACTION=0` is an emergency override that disables native
compaction and checkpoint loading.

### OpenAI locked

- Compatible GPT routes may create automatic native checkpoints.
- On a compatible GPT route, Claude `/compact` requests native OpenAI
  compaction instead of a readable summary. On other routes, it cannot create
  a native lock.
- The branch locks only after native compaction succeeds and Clodex durably
  stores the marker and opaque state.
- A provider, validation, or storage failure returns a clear error. It does not
  fake success, silently make a readable summary, or lock the branch.

After that successful manual compact, only a compatible OpenAI route may
continue that agent branch. The lock does not cover the whole Claude session,
the daemon, or sibling agents.

The current native routes are ChatGPT OAuth `gpt-5.6-sol` with full Responses
and `gpt-5.6-luna` with Responses Lite. Terra is readable/portable only.

## Model switching

Switch only at a completed turn boundary. Do not change models while a response
or its tool calls are still running.

For example, one readable thread can use Fable for one turn, Sol for the next,
then Fable again. When Sol returns later in hybrid mode, Clodex can recover its
matching checkpoint and add readable turns produced since Sol last ran.

Checkpoint reuse always requires the same OpenAI account and the same Claude
session and agent branch. If OpenAI model metadata supplies `comp_hash`, Clodex
accepts another route only when that hash matches. Without it, model id and
resolved effort must match exactly. An exact transcript prefix or native marker
must also match; Clodex does not guess between possible histories.

OpenAI opaque state is private to OpenAI. Claude cannot read it. Clodex also
removes Anthropic private thinking signatures before sending readable history
to OpenAI, and removes OpenAI private reasoning or compaction state before an
Anthropic request. Visible messages, tool calls, and tool results remain
portable.

## Main agents and child agents

Clodex uses Claude Code's normal Agent tool, workflows, and agent teams. It does
not add a second workflow engine.

Each main or child agent has its own transcript identity. Compatible GPT agents
also have separate native checkpoint state. A GPT parent can dispatch a native
Claude selector such as Fable, Opus, Sonnet, or Haiku.
A Claude parent can dispatch a Clodex alias such as Sol. Only the child's
visible result returns to the parent.

A locked GPT parent does not lock a native Claude child. The child remains
portable because it is a separate branch. Claude Code's own limits on child
depth and concurrency still apply.

## Automatic trigger and overflow recovery

Hybrid mode starts early enough to stay ahead of Claude Code's readable
compaction. It uses the lowest of the configured threshold, 80 percent of the
model window, and 8,000 tokens before Claude's compaction point. For example,
a 258,400-token standard window triggers at 206,720 tokens. OpenAI-locked mode
uses the provider-safe 90 percent limit, or 232,560 tokens for that window. A
positive integer can lower either trigger:

```bash
CLODEX_OPENAI_COMPACT_THRESHOLD=200000 clodex daemon install
```

This setting belongs to the daemon process. Reinstall or restart the daemon
with the value set, then launch Claude normally.

Invalid, fractional, zero, and negative values are ignored. The mode's safety
limit still caps a configured value. After compaction, Clodex rearms only after
the context grows enough to avoid a compaction loop.

A large tool result can cross the hard model limit in one turn. Clodex then
compacts only a complete prefix whose tool-call dependencies are closed, keeps
the untouched tail, and verifies the rebuilt request fits. It never truncates a
Responses item, drops a tool result, or borrows state from another agent.

If no dependency-safe recovery exists, Clodex returns a context error. In
hybrid mode, failure of an optional automatic checkpoint does not replace a
valid normal request. In OpenAI locked mode, failure of manual native `/compact`
is explicit because a readable fallback would violate the selected policy.

## Durable checkpoints

Native checkpoints live under `~/.clodex/responses-checkpoints`. A file can
contain retained messages, tool state, and opaque OpenAI state.

- The directory is mode `0700`; checkpoint files are mode `0600`.
- Symlinked stores and malformed files are rejected.
- Each file is limited to 64 MiB.
- Normal cache checkpoints expire after seven days and may be evicted oldest
  first.
- A successful manual native checkpoint is marked `locked`. It has no time
  expiry and is never silently evicted.
- The store allows at most 16 checkpoints per partition and 256 total. If
  locked entries fill a quota, a new locked compact fails instead of deleting
  an old one.
- Store version 4 separates cache and locked files. Valid version 3 files are
  migrated conservatively; invalid or unscoped old state is not reused.

The native marker in Claude's transcript contains no conversation content. It
is useful only while its exact opaque checkpoint remains available. Deleting
the checkpoint makes that branch unrecoverable. Before retiring a locked
branch, create a readable handoff in a new portable branch.

For backup, stop the daemon and copy all of `~/.clodex` to encrypted storage.
Back up the macOS Keychain or credential helper separately. A file backup does
not make opaque state portable to another provider or account.

## Diagnostics and testing

Full daemon diagnostics record bounded compaction decisions, timing, usage, and
failure categories. They do not record prompt text or opaque state. Enable full
diagnostics in the dashboard or use `--trace`/`--ws-diagnostics` for a
foreground run.

The guarded live probe spends provider usage and is disabled by default:

```bash
CLODEX_LIVE_COMPACTION_PROBE=1 \
bun run scripts/probe-openai-compaction.ts
```

Unit tests do not prove that a provider currently exposes the endpoint. Run a
guarded live probe only when current provider validation is required.

## Protocol references

- [OpenAI compaction guide](https://developers.openai.com/api/docs/guides/compaction)
- [OpenAI Responses WebSocket mode](https://developers.openai.com/api/docs/guides/websocket-mode)
- [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)
- [Codex remote compaction source](https://github.com/openai/codex/blob/main/codex-rs/core/src/compact_remote_v2.rs)
