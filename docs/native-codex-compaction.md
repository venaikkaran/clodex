# Native OpenAI/Codex compaction

> **Current branch status (2026-08-29):** Portable, Hybrid, and OpenAI-locked
> manual compaction passed in the isolated candidate. Hybrid resumed through
> Fable and Sol. OpenAI-locked resumed from its native checkpoint after a daemon
> restart and rejected an incompatible Claude switch on the first attempt.

OpenAI native compaction is a Responses API feature. It is not a prompt that
asks a model to summarize a chat.

Clodex gives OpenAI a complete, ordered Responses input sequence. It can
contain user and assistant messages, reasoning items, tool calls, tool results,
and other Responses items. OpenAI returns a canonical output array containing
opaque compaction state. Clodex keeps that opaque item unchanged, while also
retaining recent user messages and any developer instruction chunks that it
moved out of the size-limited top-level `instructions` field.
A cold compaction request sends the full current context, which must still fit
the model window. A warm response chain may instead send only an in-band
trigger against its live response id. Clodex never edits the opaque item.

The operation needs:

- credentials for a compatible OpenAI Responses route;
- the model and resolved reasoning effort;
- a complete, dependency-safe input prefix; and
- enough time and provider quota for the compaction request.

Clodex mirrors Codex CLI's remote-compaction v2 flow. It first tries an in-band
`compaction_trigger` on a matching live response head. This preserves the warm
OpenAI cache. Without a usable live head, it opens a fresh normal Responses
request containing the full input followed by `compaction_trigger`. The public
standalone compact endpoint is retained only as an explicit test or custom
transport seam; the ChatGPT OAuth path does not depend on it.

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

- Every manual or automatic main-thread Claude compact boundary covers one
  completed conversation prefix.
- Claude's readable summary is the canonical cross-provider checkpoint and is
  returned immediately.
- OpenAI may compact that exact prefix in the background. Clodex publishes the
  opaque half only after both halves are valid and durable.
- You may switch between Claude and GPT after a response and its tool work have
  finished. Background pairing does not block the readable handoff.
- Hybrid checkpoints do not lock the branch.
- The hidden native half uses the first compatible enabled OpenAI OAuth favorite
  in saved favorite order. It does not require a favorite or alias named `sol`.

This is the normal daily-use mode. Claude continues from the readable summary
plus new turns. A compatible GPT route uses a matching opaque checkpoint when
one exists; otherwise it starts cleanly from the readable summary. Optional
OpenAI or checkpoint failure never makes a valid readable compact fail.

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

Sol, Terra, and Luna use current OpenAI route metadata rather than a hard-coded
compatibility list. Opaque state may cross between them only when the live
catalog supplies the same `comp_hash`. Without that hash, reuse requires the
same model and resolved effort.

## Model switching

Switch only at a completed turn boundary. Do not change models while a response
or its tool calls are still running.

Before switching to a smaller OpenAI window, Clodex checks the active readable
branch and reserves space for Claude's host instructions and tools. If it will
not fit, the switch is blocked with a request to run `/compact` first.

For example, one thread can use Fable for one turn, Sol for the next, then
Fable again. After a hybrid compact, Fable receives the readable half and Sol
receives the matching opaque half. Both receive the same newer turns after the
compact boundary.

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

Clodex uses Claude Code's normal Agent and Workflow tools. It does not add a
second workflow engine or change the stock runner's timeouts and limits.

Each main or child agent has its own transcript identity. Compatible GPT agents
also have separate native checkpoint state. A GPT parent can dispatch a native
Claude selector such as Fable, Opus, Sonnet, or Haiku.
A Claude parent can dispatch a Clodex alias such as Sol. Only the child's
visible result returns to the parent.

A locked GPT parent does not lock a native Claude child. The child remains
portable because it is a separate branch. Claude Code's own limits on child
depth and concurrency still apply.

## Context windows, automatic trigger, and overflow recovery

Fable 5 uses a 1,000,000-token Claude window and Claude's readable compaction.
Standard Sol, Terra, and Luna use the same limits as Codex CLI: a 272,000-token
working window, native compaction at 244,800 tokens (90 percent), and a
258,400-token hard usable stop (95 percent). The trigger uses the raw working
window; request admission uses the hard usable stop. A positive integer can
lower the native trigger:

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
hybrid mode, failure of optional native state does not replace or reject a
valid readable summary. A compatible GPT route can restart from that summary.
In OpenAI-locked mode, failure of manual native `/compact` is also explicit
because a readable fallback would violate the selected policy.

## Durable checkpoints

Native and paired checkpoints live under `~/.clodex/responses-checkpoints`. A
file can contain retained messages, tool state, a readable summary, and opaque
OpenAI state. A paired record binds both halves to the same transcript cursor.

- The directory is mode `0700`; checkpoint files are mode `0600`.
- Symlinked stores and malformed files are rejected.
- Each file is limited to 64 MiB.
- Normal cache checkpoints expire after seven days and may be evicted oldest
  first.
- A successful manual native checkpoint is marked `locked`. It has no time
  expiry and is never silently evicted.
- Hybrid store version 5 keeps at most 16 synchronized pairs per partition and
  removes the oldest pair only after a newer complete pair is durable.
- Native store version 4 separates cache and locked files. Cache checkpoints
  are limited to 16 per partition and 256 total. Locked checkpoints have their
  own 256-entry global limit, so repeated compaction does not evict an older
  transcript marker. The 257th lock fails instead of deleting an old one.
- Valid version 3 native files are migrated conservatively; invalid or
  unscoped old state is not reused.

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

Automated tests do not prove that a provider currently accepts the protocol.
Paid routing, switching, one named child in each provider direction, one
parallel Fable/Sol child pair, all three manual compaction modes, and restart
resume passed for this candidate. Long silent Workflows and paid context-filling
automatic compaction were not run. Run the guarded live probe only when current
provider validation is worth that cost, and record the exact account, model,
and direction tested.

## Protocol references

- [OpenAI compaction guide](https://developers.openai.com/api/docs/guides/compaction)
- [OpenAI Responses WebSocket mode](https://developers.openai.com/api/docs/guides/websocket-mode)
- [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)
- [Codex remote compaction source](https://github.com/openai/codex/blob/main/codex-rs/core/src/compact_remote_v2.rs)
