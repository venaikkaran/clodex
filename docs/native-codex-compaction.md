# Native provider compaction

> **Candidate validation (2026-09-01):** Real Fable 5.1 Hybrid compaction stored
> matching Anthropic and OpenAI private checkpoints without filling the context
> window. Recall survived model switching and a daemon restart. Tools, both
> child-provider directions, and direct Terra routing also passed.

Clodex supports Anthropic server compaction and OpenAI native compaction. Both
are provider operations, not ordinary prompts that ask another model to
summarize a chat.

Portable and Hybrid request Anthropic server compaction. Once the input reaches
50,000 tokens, Anthropic returns a readable continuation plus an exact
provider-private compaction block; below that point, it returns readable text
only. Clodex stores a returned block unchanged and restores it only when the
Claude model, credential identity, effort, endpoint, system, tools, session,
and agent still match. Credential identity uses Claude Code's validated stable
account UUID when present, or the exact credential fingerprint when a caller
has no UUID. An access-token refresh within the same Claude account keeps native
recovery; a different account UUID fails closed to readable text. The private
block is never sent to OpenAI.

OpenAI native compaction is a Responses API feature. It returns opaque OpenAI
state that Claude cannot read.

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

- Every manual or automatic Claude compact boundary covers one completed
  conversation prefix for that main or child agent.
- Claude's readable continuation is the canonical cross-provider checkpoint.
- Anthropic server compaction returns that continuation and, when its trigger
  is reached, an exact Claude-private block. Clodex then creates the matching
  OpenAI checkpoint when available. Both provider-private checkpoints cover the
  same frozen prefix.
- Ordinary Claude turns also maintain a hidden native-only rolling checkpoint.
  This lets Claude use its full 1M window while a later GPT switch can resume
  inside the smaller OpenAI working window.
- You may switch between Claude and GPT after a response and its tool work have
  finished.
- Hybrid checkpoints do not lock the branch.
- Hidden rolling work never runs a normal GPT answer. It compacts the previous
  opaque checkpoint plus only the new visible tail.

This is the normal daily-use mode. Claude can restore its exact private block;
other compatible routes continue from the readable text plus new turns. A GPT
route uses a matching opaque OpenAI checkpoint when one exists. Optional
OpenAI or checkpoint failure never makes a valid readable compact fail.

Compaction model choice is fixed and sequential:

| Active model | Readable attempts | Native attempts |
| --- | --- | --- |
| Sol | Fable, Opus, Sonnet | Sol only |
| Terra | Fable, Opus, Sonnet | Terra only |
| Luna | Opus, Sonnet | Luna only |
| Fable | Fable, Opus, Sonnet | Sol, Terra |
| Opus | Opus, Sonnet | Sol, Terra |
| Sonnet or Haiku | Sonnet | Sol, Terra, Luna |

Haiku remains selectable for chat but is never used as a compactor. Fallback
occurs only for a typed unavailable, unsupported, overload, or capacity error.
Authentication, rate-limit, malformed-request, context, cancellation,
transport, timeout, and generic server errors do not spend another model call.
For automatic Claude-side rolls, a successful native fallback stays selected
and can move only downward until the next visible compact boundary.

### Portable

- Native OpenAI compaction and OpenAI checkpoint recovery are disabled.
- Claude `/compact` uses Anthropic server compaction. It returns readable text
  for switching and may also restore its exact Claude-private block later.
- The branch may switch providers and models.

Use this when easy handoff matters more than OpenAI's native context quality.
`CLODEX_OPENAI_COMPACTION=0` is an emergency override that disables native
compaction and checkpoint loading.

### OpenAI locked

- Compatible GPT routes may create automatic native checkpoints.
- On a compatible GPT route, Claude `/compact` requests native OpenAI
  compaction instead of a readable summary. On a Claude route, Clodex returns a
  clear error asking you to switch to Sol, Terra, or Luna before `/compact`.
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
not fit, Hybrid may continue only from a target-compatible rolling checkpoint
whose covered messages are an exact prefix of that session and agent branch.
Clodex briefly waits for an in-flight roll; otherwise it asks the user to retry
or run `/compact`.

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

Fable 5.1 uses its full 1,000,000-token Claude window and Anthropic server
compaction. Standard Sol, Terra, and Luna use the same limits as Codex CLI: a
272,000-token working window, native compaction at 244,800 tokens (90 percent), and a
258,400-token hard usable stop (95 percent). The trigger uses the raw working
window; request admission uses the hard usable stop. Hidden Hybrid rolling
checkpoints arm earlier, at 226,400 tokens, to preserve the switch guard's
32,000-token host and tool reserve. This does not change the active OpenAI
model's normal 244,800-token trigger. A positive integer can lower the native
trigger:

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

OpenAI native and paired checkpoints live under
`~/.clodex/responses-checkpoints`. A
file can contain retained messages, tool state, a readable summary, and opaque
OpenAI state. A paired record binds both halves to the same transcript cursor.

Exact Anthropic blocks live under
`~/.clodex/anthropic-compaction-checkpoints`. They are private files with the
same `0700` directory and `0600` file protections. Clodex keeps at most 16
generations and reuses one only for its exact matching Claude identity and
validated account UUID. Callers without that UUID must match the exact
credential fingerprint. Different account UUIDs fail closed to readable
fallback.

- The directory is mode `0700`; checkpoint files are mode `0600`.
- Symlinked stores and malformed files are rejected.
- Each file is limited to 64 MiB.
- Normal cache checkpoints expire after seven days and may be evicted oldest
  first.
- Rolling `shadow` checkpoints do not expire. They are marker-free, branch
  matched, and capped at 16 per partition and 256 total.
- A successful manual native checkpoint is marked `locked`. It has no time
  expiry and is never silently evicted.
- Hybrid store version 5 keeps at most 16 synchronized pairs per partition and
  removes the oldest pair only after a newer complete pair is durable.
- Native store version 4 separates cache, rolling shadow, and locked files.
  Cache and shadow checkpoints each have independent 16-per-partition and
  256-total limits. Locked checkpoints have their own 256-entry global limit,
  so repeated compaction does not evict an older transcript marker. The 257th
  lock fails instead of deleting an old one.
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

The existing daemon status and dashboard overview show each recent rolling
checkpoint by short session and agent hashes, its Sol/Terra/Luna owner, and
whether it is healthy, rolling, stale, or missing. They never display prompt or
opaque checkpoint content.

The guarded live probe spends provider usage and is disabled by default:

```bash
CLODEX_LIVE_COMPACTION_PROBE=1 \
bun run scripts/probe-openai-compaction.ts
```

Automated tests do not prove that a provider currently accepts the protocol.
For this candidate, the full gate passed 1,880 main tests, 6 listener-isolation
tests, 31 environment-isolation tests, 35 HTTP proxy-server tests, and 13
outbound-proxy tests: 1,965 tests total, followed by a clean build.

Paid validation covered Fable 5.1 Hybrid compaction, switching, restart recall,
tools, both child-provider directions, and the dashboard. Secondwind shadow
mode passed without failures and was restored to `off`. The test used a short
cached transcript instead of filling either provider's context window. Portable
and OpenAI-locked behavior remains covered by the prior live release test and
the automated suite. Long silent Workflows were not run.

## Protocol references

- [OpenAI compaction guide](https://developers.openai.com/api/docs/guides/compaction)
- [Anthropic compaction guide](https://platform.claude.com/docs/en/build-with-claude/compaction)
- [OpenAI Responses WebSocket mode](https://developers.openai.com/api/docs/guides/websocket-mode)
- [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)
- [Codex remote compaction source](https://github.com/openai/codex/blob/main/codex-rs/core/src/compact_remote_v2.rs)
