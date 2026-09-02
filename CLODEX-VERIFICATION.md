# Clodex 3.5 verification criteria

Use this checklist for the zero-patch Claudex release. Record command output
and file references for every result. Items marked **[LIVE]** use real provider
requests and must never be added to the automated test suite.

## A. Package and isolation

- A1. `package.json` is version 3.5.0 and exposes only `clodex` and
  `clodex-claude` as executable commands.
- A2. `bun dist/cli.js --help`, after a fresh build, uses Clodex branding and
  describes the daemon endpoint as the normal Claude transport.
- A3. Runtime state uses `~/.clodex`, with `CLODEX_HOME` available for an
  isolated test home.
- A4. `clodex claude` requires a pristine Claude Code 2.1.257 or newer binary;
  the release candidate is validated with 2.1.258. `CLODEX_CLAUDE_PATH` can pin
  the private Claudex copy without changing the normal `claude` command. Main
  and wrapped child processes receive `DISABLE_UPDATES=1`.
- A5. Model picker settings and generated agents are written only when
  `CLAUDE_CONFIG_DIR` names the isolated Claudex configuration. The normal
  `~/.claude` directory is rejected even when inherited explicitly, and is not
  read or changed by that sync.
- A6. `src/patcher` and binary patch dependencies are absent. `clodex patch`
  is a harmless compatibility command that never reads or changes a Claude
  binary.
- A7. `bun pm pack --dry-run` contains the built commands, docs, README,
  license, and package metadata needed at runtime.

## B. Authenticated daemon endpoint

- B1. `clodex daemon install` creates the per-user service. `clodex daemon
  status` reports the expected version, process, endpoint port, and control
  socket.
- B2. `clodex claude` uses the restart-stable daemon endpoint. It does not use
  the certificate-based proxy used by standalone `clodex server --proxy`.
- B3. Every Claude launch receives a signed launch ticket. Requests without a
  valid ticket fail before any provider request is made.
- B4. Native Claude model names without an explicit built-in remap pass to
  Anthropic with Claude Code's original authentication and request headers.
- B5. Only enabled Clodex route ids and aliases are translated. Unknown,
  disabled, malformed, or stale aliases fail clearly and never fall back to
  Sol or another model.
- B6. Translated Anthropic-format routes enforce the configured destination,
  authentication, redirect, and beta-header rules.
- B7. A launch ticket pins its provider account, compaction mode, and Fast
  preference for the parent and inherited child processes.

## C. Models, switching, and child agents

- C1. `clodex models` manages enabled routes and aliases. Sol, Terra, and Luna
  appear in Claude Code's `/model` menu when enabled.
- C2. The model picker records each route's real context window in the isolated
  Claude settings. The daemon resolves effort support at the provider route.
- C3. Unsupported effort defaults to rounding down. The saved
  `provider-default`, `up`, `down`, and `exact` policies behave as documented.
- C4. Routing profiles save and restore favorites, aliases, and built-in
  remaps without replacing provider credentials or session state. Context and
  effort settings remain independent.
- C5. The `PreModelSwitch` hook permits a switch only after the current turn
  and tools complete. It denies an oversized switch that needs readable
  compaction, or an OpenAI-locked branch targeting an incompatible route.
- C6. Without an explicit built-in remap, native Claude selectors stay on
  Anthropic. A configured remap uses its exact Clodex route, while fully
  qualified `claude-*` model ids remain native.
- C7. Clodex creates only the available `clodex-sol`, `clodex-terra`, and
  `clodex-luna` agent files. It never overwrites a user-owned file.
- C8. A Claude parent can run those generated OpenAI agents. A GPT parent can
  run a standard Claude child. Only each child's visible result returns to its
  parent.

## D. Compaction

- D1. Hybrid is the default. Portable and OpenAI-locked can be selected per
  launch or as the saved default.
- D2. A main-thread Hybrid boundary returns a readable continuation and, at
  Anthropic's 50,000-token trigger, an exact Claude-private block. It then
  creates a matching OpenAI checkpoint when available. The readable
  continuation is canonical across providers. The Anthropic block is bound to
  Claude Code's validated stable account UUID when present, or to the exact
  credential fingerprint when the caller has no UUID.
- D3. A Hybrid opaque half is published only after both halves succeed and are
  stored durably. Native failure leaves the new readable summary usable.
- D4. Portable mode uses Anthropic server compaction for readable continuity
  and exact same-route, same-account Claude recovery. An access-token refresh
  within the same validated Claude account keeps native recovery; a different
  account UUID fails closed to readable fallback. Portable never sends a native
  OpenAI compaction request.
- D5. OpenAI-locked mode locks one agent branch only after a native checkpoint
  succeeds and is durable. A failed checkpoint does not lock it. On a Claude
  route, `/compact` clearly requires switching to Sol, Terra, or Luna first.
- D6. Native compaction is available to compatible OpenAI OAuth routes,
  including Sol, Terra, and Luna. Reuse requires the same account and endpoint,
  plus a matching live compatibility hash. Without a hash, exact model and
  effort must match.
- D7. OpenAI opaque state is never sent to Anthropic. Anthropic private
  compaction blocks, reasoning, or signatures are never sent to OpenAI.
- D8. Recovery never replaces conversation content with an empty marker. A
  pending or damaged Hybrid journal fails closed and preserves the last
  complete context.
- D9. Claude children use readable context plus exact same-route, same-account
  Anthropic private state when available. Callers without a validated account
  UUID must match the exact credential fingerprint. Compatible GPT children use
  native OpenAI state isolated by session and child identity.
- D10. Automatic thresholds stay below the provider context limit. The
  standard OpenAI policy is 272,000 raw, 244,800 compact, and 258,400 usable.
  Fable 5.1 remains a 1,000,000-token Claude route. The emergency
  `CLODEX_OPENAI_COMPACTION=0` switch disables native compaction.
- D11. A verified native marker remains anchored when a restarted request has
  a stronger exact history match. Only turns after the saved checkpoint are
  sent, and the marker remains durable across later restarts.

## E. Daemon, dashboard, and Secondwind

- E1. Closing the dashboard leaves the daemon running. `clodex start` starts
  the service without opening the dashboard.
- E2. The normal dashboard shows five views: Overview, Usage, Diagnostics,
  Secondwind, and Models. It does not show xAI login or multi-account controls.
- E3. Root help focuses on Claude and OpenAI. Optional upstream account and
  xAI commands still parse and work when explicitly invoked.
- E4. The Models view can stage route, effort, and compaction changes and saves
  only after confirmation.
- E5. Secondwind defaults to off. Shadow measures without changing the request.
  On mode rewrites translated tool output and falls back to the original on an
  optimizer failure. Native Claude requests always bypass it.
- E6. Dashboard diagnostics show routing, failures, and native compaction
  lifecycle without exposing prompts, OAuth tokens, launch tickets, or opaque
  checkpoint content.

## F. Automated checks

- F1. `bun run check:ci` passes: 1,880 main tests, 6 listener-isolation tests,
  31 environment-isolation tests, 35 HTTP proxy-server tests, and 13
  outbound-proxy tests, for 1,965 tests total, followed by a clean build.
- F2. Focused routing tests cover native Claude passthrough, explicit OpenAI
  translation, stale-alias failure, and malformed request rejection.
- F3. Focused compaction tests cover all three modes, Anthropic server
  compaction and exact private-block recovery, atomic Hybrid publication,
  compatibility hashes, recovery, and child isolation.
- F4. Help and dashboard tests prove that optional account and xAI controls are
  hidden from the normal entry points while the explicit account command still
  parses.
- F5. No automated test calls a paid Claude or OpenAI model.

## G. User-style smoke tests

Run these with a separate `CLODEX_HOME`, `CLAUDE_CONFIG_DIR`, daemon port, and
private Claude binary. Do not restart or modify the production daemon.

- G1. **[LIVE, PASSED 2026-09-01]** Fable 5.1 Hybrid `/compact` stored matching
  Anthropic and OpenAI private checkpoints without filling the context window.
- G2. **[LIVE, PASSED 2026-09-01]** Recall survived switching between Fable and
  Sol after compaction and after a candidate daemon restart.
- G3. **[LIVE, PASSED 2026-09-01]** A Fable parent ran a Sol child through
  OpenAI and received its visible answer.
- G4. **[LIVE, PASSED 2026-09-01]** A Sol parent ran a Fable child through
  Anthropic and received its visible answer.
- G5. **[LIVE, PASSED 2026-09-01]** Direct Terra returned `TERRA_351_OK`. The
  sanitized route log recorded provider `openai-oauth`, model `terra`, a
  translated route, and status `200`; a process-scoped socket resolved to
  `chatgpt.com`.
- G6. **[LIVE, PASSED 2026-09-01]** Tool use passed. Process-scoped network
  checks confirmed Claude traffic reached Anthropic and GPT traffic reached
  OpenAI; routing was not inferred from model text.
- G7. **[LIVE, PASSED 2026-09-01]** The dashboard and Secondwind shadow mode
  passed without failures. Secondwind was restored to `off`.
- G8. **[PASSED 2026-09-01]** The candidate stayed isolated and was stopped
  afterward. Production remained untouched; no promotion was performed.

## H. Cleanup and release

- H1. Stop the candidate daemon and remove temporary candidate credentials and
  test state after recording evidence.
- H2. Keep the previous private Claude binary and Clodex package available for
  rollback.
- H3. Do not promote the launcher or restart the production daemon while an old
  private Claude session is still active.
- H4. Run `git diff --check` and `git status`. Commit only intended release
  files, update the roadmap/report, and push the tested branch before merging.
