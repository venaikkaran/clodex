# Routing profiles

`clodex profiles` stores named routing snapshots in `~/.clodex/config.json`.
Each profile contains:

- **favorites**, which enable explicit Clodex provider routes; and
- **aliases**, which give those routes short names such as `sol`, `terra`, or
  `luna`; and
- **built-in remaps**, which make Claude Code's `sonnet`, `opus`, `haiku`, or
  `fable` selector resolve to a configured Clodex route.

Profiles do not save accounts, effort fallback, context stops, compaction mode,
or Secondwind mode. Those settings remain independent.

```bash
clodex profiles                 # list
clodex profiles save work
clodex profiles show work
clodex profiles use work
clodex profiles delete work
```

Profile names use 1 to 32 lowercase letters, digits, hyphens, or underscores.
Applying a profile replaces all three routing fields in one locked config
update, then reloads a running daemon. A standalone server keeps its startup
snapshot until restarted.

## Built-in remaps and strict routing

Open `clodex models`, choose **Configure aliases**, then choose `sonnet`,
`opus`, `haiku`, or `fable`. A built-in can point only to a currently configured
Clodex favorite or short alias. Choose **Native default** to remove the remap.

Clodex uses Claude Code's supported `ANTHROPIC_DEFAULT_*_MODEL` environment
variables for the launch. A user-set native Claude value wins over a saved
remap. A user-set non-Claude value is rejected; configure that route in Clodex
instead.

Without a remap, `fable`, `opus`, `sonnet`, `haiku`, and every `claude-*` model
id pass to Anthropic. With a remap, the built-in selector resolves to its exact
configured Clodex route. Native Claude names still cannot be saved as short
Clodex aliases.

A missing, disabled, unknown, or stale remap target fails closed. It never
falls through to Anthropic or silently substitutes Sol. The stale target stays
reserved until its route is restored or the remap is removed.

Do not apply a profile while a response or tool call is still running. Existing
Claude sessions can use route or alias changes for names already available to
that process. A changed built-in remap needs a new Claudex launch because the
child environment is fixed at launch.

## Reasoning effort fallback

Effort fallback is a global setting, not part of a profile:

```bash
clodex models --effort-policy down
clodex models --effort-policy up
clodex models --effort-policy provider-default
clodex models --effort-policy exact
```

- `down` is the default. It uses the nearest supported effort at or below the
  request, or the model's lowest level when none is lower.
- `up` uses the nearest supported effort at or above the request, or the
  model's highest level when none is higher.
- `provider-default` omits an unsupported effort and lets the provider choose.
- `exact` returns an error instead of changing or omitting the request.

The dashboard Models view changes the same setting with `e`. Clodex records a
privacy-safe diagnostic when it changes or omits an effort.
