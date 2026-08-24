# Routing profiles

`clodex profiles` stores named snapshots of the routing fields in
`~/.clodex/config.json`: favorites, short aliases, and built-in model remaps.

```bash
clodex profiles                 # list
clodex profiles save work
clodex profiles show work
clodex profiles use work
clodex profiles delete work
```

Profile names use 1 to 32 lowercase letters, digits, hyphens, or underscores.
Applying a profile replaces all three routing fields in one locked config
update. Invalid hand-edited profile entries are ignored instead of blocking
the command.

## Built-in aliases

Open `clodex models`, choose **Configure aliases**, then select `sonnet`,
`opus`, `haiku`, or `fable`. A built-in can point to a routable favorite or
short alias. Choose **Native default** to remove its remap.

Clodex applies these through Claude Code's supported
`ANTHROPIC_DEFAULT_*_MODEL` environment variables. A variable set by the user
always wins over the saved value.

Clodex validates remaps against the route table a daemon or server loaded at
startup. A stale target is skipped. Applying a profile restarts a running
persistent daemon and waits for its replacement. Existing daemon-backed Claude
sessions reconnect to that replacement, so their next request can use the new
routing. A standalone server keeps its startup snapshot until restarted. If a
daemon reload fails, the command reports failure but leaves the profile applied;
restart the daemon before the next launch.
