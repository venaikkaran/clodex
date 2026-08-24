# Anthropic routing policy

Clodex treats Anthropic wire compatibility and native Claude identity as separate facts.
A provider id, an OAuth setting, or an Anthropic-format request does not prove that a
credential came from Claude Code. Clodex therefore never adds Claude Code identity
metadata, billing attribution, user-agent headers, or session headers to configured
routes.

The unmatched first-party path in selective proxy mode is different. It forwards the
original request to `api.anthropic.com` without rewriting its headers or body. Claude
Code remains the owner of that native request and identity.

## Beta provenance

Configured provider `anthropic-beta` values are operator authority. Clodex normalizes
and sends those values exactly. Client values are not forwarded by default.

Two request capabilities can preserve an exact client beta:

- `context-1m-2025-08-07` requires the exact token, a requested `[1m]` model id,
  and a route that advertises at least one million context tokens.
- `advanced-tool-use-2025-11-20` and `tool-search-tool-2025-10-19` require the
  exact token and a forwarded tool-search or `defer_loading` tool.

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
custom endpoint URLs cannot be replaced by cached per-model metadata.
