# Routing profiles

`clodex profiles` stores named snapshots of the routing fields in
`~/.clodex/config.json`: favorites, short aliases, and built-in model remaps.

- A **favorite** enables a provider model as an explicit Clodex route.
- A **short alias** gives that route an easy name such as `sol`.
- A **built-in remap** makes Claude Code's `sonnet`, `opus`, `haiku`, or `fable`
  choice resolve to one of those Clodex routes.

Profiles do not save accounts, reasoning effort fallback, context stops,
compaction mode, or Secondwind mode. Those settings remain independent.

```bash
clodex profiles                 # list
clodex profiles save work
clodex profiles show work
clodex profiles use work
clodex profiles delete work
```

Profile names use 1 to 32 lowercase letters, digits, hyphens, or underscores.
Applying a profile replaces all three routing fields in one locked config
update. Malformed hand-edited profiles are omitted; valid profiles remain
usable.

## Built-in aliases

Open `clodex models`, choose **Configure aliases**, then select `sonnet`,
`opus`, `haiku`, or `fable`. A built-in can point to a routable favorite or
short alias. Choose **Native default** to remove its remap.

Clodex applies these through Claude Code's supported
`ANTHROPIC_DEFAULT_*_MODEL` environment variables. A variable set by the user
always wins over the saved value.

Without a built-in remap, native Claude names pass directly to Anthropic. With
a remap, the name resolves to its configured Clodex alias and uses that
translated provider route. A missing, disabled, or stale target fails clearly;
it never falls back to Sol or another default.

Clodex validates remaps against the route table a daemon or server loaded at
startup. A stale target stays reserved and returns a clear error until the
route is restored or the remap is removed. Applying a profile restarts a
running persistent daemon and waits for its replacement. Existing Claude
sessions can use route or alias changes for names already available to that
process. Changed built-in remaps require a new `claudex` launch because Claude
Code receives those remap environment variables only at startup. Do not apply a
profile while a model response or tool call is still running.

A standalone server keeps its startup snapshot until restarted. If a daemon
reload fails, the command reports failure but leaves the profile applied;
restart the daemon before the next launch.

## Reasoning effort fallback

Effort fallback is a global routing setting, not part of a profile:

```bash
clodex models --effort-policy provider-default
clodex models --effort-policy up
clodex models --effort-policy down
clodex models --effort-policy exact
```

- `provider-default`: omit an unsupported effort and let the provider choose.
- `up`: use the nearest supported effort at or above the request. If none
  exists, use the model's highest level.
- `down`: use the nearest supported effort at or below the request. If none
  exists, use the model's lowest level.
- `exact`: return an error instead of changing or omitting a requested effort,
  including when the model exposes no controllable effort levels.

The dashboard Models view changes the same setting with `e`. Clodex records a
privacy-safe adjustment notice when it changes or omits an effort.
