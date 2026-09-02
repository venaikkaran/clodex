# Anthropic routing policy

Clodex treats Anthropic wire compatibility and native Claude identity as separate facts.
A provider id, an OAuth setting, or an Anthropic-format request does not prove that a
credential came from Claude Code. Clodex therefore never adds Claude Code identity
metadata, billing attribution, user-agent headers, or session headers to configured
routes.

The unmatched first-party path in selective proxy mode is different. It forwards the
original headers to `api.anthropic.com`. Its Messages body remains native except that
Clodex consumes its own `speed` field, removes Clodex-wrapped OpenAI private state, and
may normalize `thinking` or `output_config.effort` under the configured effort policy.
All other native fields remain intact. Claude Code remains the owner of that request
and identity.

## Beta provenance

The filtering rules in this section apply only to configured routes. Unmatched native
Anthropic requests keep the complete client `anthropic-beta` header unchanged.

Configured provider `anthropic-beta` values are operator authority. Clodex normalizes
and sends those values exactly. Client values are not forwarded by default.

Six request capabilities can preserve an exact client beta:

- `context-1m-2025-08-07` requires the exact token, a requested `[1m]` model id,
  and a route that advertises at least one million context tokens.
- `advanced-tool-use-2025-11-20` and `tool-search-tool-2025-10-19` require the
  exact token and a forwarded tool-search or `defer_loading` tool.
- `context-management-2025-06-27` requires the exact token and a strictly
  validated `clear_thinking_20251015` or `clear_tool_uses_20250919` edit.
- `compact-2026-01-12` requires the exact token and either a strictly validated
  server-compaction edit or an exact stored compaction block.
- `interleaved-thinking-2025-05-14` requires the exact token, enabled thinking
  with a safe integer budget of at least 1,024, and a named client tool or a
  recognized Anthropic server-tool type.
- `thinking-token-count-2026-05-13` requires the exact token on a streamed
  Messages request with omitted thinking display. Enabled thinking also requires
  a safe integer budget of at least 1,024; adaptive thinking does not.

Clodex's dedicated server-compaction request removes inherited context edits,
including `clear_thinking`, and sends one standalone compact edit. Anthropic
rejects the special paused compaction flow when those edits are combined.

The destination path must be `/v1/messages` or `/v1/messages/count_tokens`.
The relay recomputes the result from the final URL and body on every send, including
an OAuth refresh retry. The Anthropic SDK fetch wrapper also removes SDK-generated
betas and reapplies only configured values at its final wire boundary.

## Authentication and destinations

OAuth routes send `Authorization: Bearer`. Anthropic and custom Anthropic templates
prove an `x-api-key`-only API-key contract. Other compatible gateways keep the legacy
dual header envelope unless their template gains explicit provenance.

Before a configured route can send a credential, Clodex rejects ambiguous URLs,
embedded user information, query strings, fragments, unsafe schemes, and redirects.
HTTPS is required except for literal loopback development endpoints. Provider-owned
custom endpoint URLs cannot be replaced by cached per-model metadata. Model discovery
also removes every credential-bearing configured header before applying the selected
canonical authentication header.

When a native Anthropic alias maps to another upstream model id, Clodex rewrites only
the response model in JSON or the SSE `message_start` event. This preserves the exact
requested alias for Claude Code context-window lookup while leaving unmatched native
passthrough responses unchanged.
