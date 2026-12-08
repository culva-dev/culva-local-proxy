# Culva Local Proxy

Culva Local Proxy is a standalone terminal application that keeps the upstream
provider credential on the user's machine while using hosted Culva memory and
deterministic context compression.

```text
Codex / Claude Code / SDK
          |
          | local harness token
          v
http://127.0.0.1:8765/v1
          |
          +-- Culva key ------> api.spmos.ai memory
          |
          +-- provider key -> configured provider Base URL
```

The proxy owns only the provider Base URL, provider API key, Culva key, and local
listener authentication. **It does not select, validate, cache, or rewrite a
model.** Downstream harnesses can call `GET /v1/models` through the proxy and
send their selected `model` unchanged in Chat Completions, Responses, or
Anthropic Messages requests.

## What this package is not

This proxy keeps the provider credential local. It is not the memory API: the
owner-control surfaces (source edits, feedback, lessons, sessions, skills,
teams, artifacts, delegated keys) live in the hosted memory plane and are
reached directly over `/v2` or MCP. See the [memory lifecycle](https://docs.spmos.ai/memory-lifecycle),
[teams](https://docs.spmos.ai/teams) and [MCP server](https://docs.spmos.ai/mcp) guides.

## Install

> The published npm release is `0.1.5`. This repository is at `0.4.0` after the
> Culva rename; install the published version until `0.4.0` is released.

```bash
npm install --global @spmos/local-proxy
culva
```

The first run opens an English-only terminal wizard with blue Culva ASCII art.
Provider search is derived from the models.dev `models.json` dataset delivered
through jsDelivr, so it remains reachable in environments where `models.dev`
cannot be fetched directly. Catalog model counts are discovery metadata only;
model selection is never written to Local Proxy configuration.

### Upgrading to 0.4.0

Install the new package above and use `culva` in place of `spm`. Rename your
shell and service variables as listed in the [changelog](CHANGELOG.md).
With the default paths, if `culva/local-proxy.json` is missing, the CLI reads
`spm/local-proxy.json` under `$XDG_CONFIG_HOME` (normally `~/.config`). It
uses the old `spm` key only when `culva` is absent. Reading does not copy or
modify the file. The next `culva setup` writes a new configuration under
`culva/` and generates a new local token; update downstream clients afterward.
Setting `CULVA_CONFIG_HOME` explicitly restricts reads and writes to that directory.

## Commands

```bash
culva setup
culva start
culva catalog --refresh
culva config
culva config path
culva config token
culva doctor
culva print-config codex
culva print-config claude
```

## BYO provider configuration

The Custom BYO flow accepts:

- HTTPS Base URL
- OpenAI-compatible or Anthropic Messages wire API
- bearer, `x-api-key`, or `api-key` authentication
- API key
- custom headers as JSON
- query parameters as JSON

Use the literal value `$API_KEY` in a custom header or query parameter when the
provider requires its secret outside the standard authentication header.

## Secret handling

The configuration is written atomically to
`$CULVA_CONFIG_HOME/local-proxy.json`, `$XDG_CONFIG_HOME/culva/local-proxy.json`, or
`~/.config/culva/local-proxy.json`, with mode `0600` where supported. Secrets are
masked by `culva config` and request/response bodies are never logged.

The following environment variables override stored secrets:

```text
CULVA_API_KEY
CULVA_LOCAL_PROVIDER_API_KEY
CULVA_LOCAL_PROXY_TOKEN
```

For the strongest process boundary, run the proxy in a dedicated shell or user
service and remove the provider/Culva keys from the downstream harness process.

## Protocol and security behavior

- Listener binds only to `127.0.0.1`, `::1`, or `localhost`.
- Browser `Origin` requests and unexpected `Host` values are rejected.
- Provider endpoints must use HTTPS and resolve only to public addresses.
- Client, edge, cookie, and Culva headers are removed before provider egress.
- OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages are supported.
- Codex zstd request bodies are decoded locally.
- Provider JSON response bytes and SSE chunks are relayed without reserialization.
- `previous_response_id` requests bypass recall mutation and compression.
- If hosted recall fails, the complete original request is forwarded unchanged.
- A hosted `429` is retried once after `Retry-After`; a second one surfaces. Hosted `/v2` admits 120 requests a minute per client IP, and revoking the Culva key stops memory calls at once.

Culva still receives recall queries and memory content. This package keeps the
provider credential local; it is not an offline or zero-disclosure memory mode.

## Continuity and capture hygiene in 0.1.1

Version `0.1.1` adds a stricter continuity contract:

- keep the two most recent eligible complete exchanges;
- remove older history only when recall returns `status=recalled`,
  `gate_reason=passed`, and evidence from the exact removal set;
- preserve the full request on empty, degraded, unrelated, protected-context,
  or provider-managed recall paths;
- emit `x-culva-continuity-state` with the commit or safe-bypass reason;
- transport `source_kind` and `role_spans` to hosted ingest while retaining a
  stable identity for exact repeated content.

The same release narrows streamed assistant capture to visible Chat content,
Responses `output_text`, and Anthropic `text_delta`. Reasoning/thinking, tool
arguments, signatures, and partial JSON are not sent to memory. These changes
are covered by the repository's 32-test Local Proxy suite. The continuity gate
also recognizes deterministic input identities created by `0.1.0`, so an
upgrade does not require old content to be re-ingested before it can prove
continuity.

## Tool-output elision in 0.1.2

Version `0.1.2` ports the hosted gateway's tool-output elision to the local
path, across all three protocols (Chat Completions tool messages, Responses
`function_call_output`, Anthropic `tool_result` blocks):

- tool outputs older than `proxy.elisionKeepRounds` assistant rounds
  (default 4) become candidates;
- a candidate is replaced by a bounded stub only when the identical content
  is already persisted in hosted Culva and extraction-ready (readiness is
  checked per request through the memory status tool); otherwise the full
  output is kept and captured in the background so a later turn can elide it;
- Anthropic `tool_use`/`tool_result` pairing is never broken: only the
  block content is stubbed, and blocks carrying `cache_control` breakpoints
  are never touched;
- responses carry `x-culva-elided-items` / `x-culva-elided-tokens`, and
  `x-culva-continuity-state` reports `elided_tool_output` when a request was
  served with stubs.

Configuration (all optional):

- `proxy.elisionEnabled` (default `true`);
- `proxy.elisionKeepRounds` (default `4`);
- `proxy.elisionCaptureLimit` (default `8`, bounds background capture work
  per request).

Elision is best-effort: any readiness-check or capture failure leaves the
request body untouched.

## End-user partitions and live doctor in 0.1.3

Version `0.1.3` adds tenant-internal end-user partitions and a live `doctor`.

Partitions let one Culva key serve many end users with isolated memory spaces
(the key needs the `memory:partition` scope):

- `culva.userPartition` in the configuration (the setup wizard asks for it)
  sets the default partition for every memory call;
- `CULVA_USER_PARTITION` overrides it without editing the file;
- the per-request header `x-culva-user-partition` overrides it for a single
  request, so one Local Proxy can serve many downstream users.

Partition values must match `^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$` — use a
stable opaque id (for example your internal user UUID), not a secret or a
display name. An invalid header value fails the request closed with
`400 culva_invalid_user_partition` rather than silently mixing memory spaces.

`culva doctor` now also verifies the node.js version, that the configured port
is free, and — live — that the Culva API is reachable and accepts the key,
closing the "doctor passes but the live request fails" gap. `culva start`
prints the active memory mode and partition at launch.
