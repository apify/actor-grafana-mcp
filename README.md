# Grafana MCP Server

Remote, **read-only** [MCP](https://modelcontextprotocol.io) server for your Grafana instance, running as an Apify Standby Actor.
It wraps the official [`grafana/mcp-grafana`](https://github.com/grafana/mcp-grafana) (v2.7.0) with `--disable-write`,
so only tools that read data from Grafana are exposed (dashboards, datasources, Prometheus, Loki, Tempo, Pyroscope, alerting, OnCall, incidents).

The one exception is `query_sql` (kept with `--enable-write-tools query_sql`), so SQL datasources such as Athena can be queried.
It sends the SQL as written, so it can change data if the datasource credentials allow it.
Only add SQL datasources to Grafana whose credentials are read-only.

## Setup

1. Create a Grafana service account (a **Viewer** role is enough) and a token for it.
2. Create a **task** for this Actor and fill in:
   - **Grafana URL**, e.g. `https://grafana.example.com`
   - **Grafana service account token** (stored as a secret)
   - **Grafana organization ID** (optional)
3. In the task's Standby settings, make sure the Actor input is passed to Standby runs.
4. Copy the task's Standby URL and append `/mcp`. This is the MCP endpoint.

Every request needs an Apify API token. Prefer a scoped token that can only run this Actor/task.

## Grafana on a tailnet

If Grafana is reachable only through [Tailscale](https://tailscale.com), also fill in:

- **Tailscale auth key**: a reusable auth key, or an OAuth client secret (`tskey-client-...`) with the `auth_keys` scope.
  OAuth client secrets do not expire, auth keys expire after at most 90 days.
- **Tailscale tags**, e.g. `tag:grafana-mcp`. Required with an OAuth client secret.

Set **Grafana URL** to the tailnet address, e.g. `https://grafana.<tailnet>.ts.net`.
Each Standby run joins as an ephemeral node named `apify-grafana-mcp-<runId>`, and Tailscale removes it after the run ends.
Only Grafana traffic goes through Tailscale. Limit the tag in your tailnet policy to the Grafana host, e.g.:

```json
{ "grants": [{ "src": ["tag:grafana-mcp"], "dst": ["tag:grafana"], "ip": ["443"] }] }
```

## Connecting clients

| Client | How |
|---|---|
| Claude Code | `claude mcp add --transport http grafana https://<task-standby-host>/mcp --header "Authorization: Bearer <APIFY_TOKEN>"` |
| Claude API (MCP connector), Claude Managed Agents | Server URL `https://<task-standby-host>/mcp`, Apify token as the bearer / authorization token |
| claude.ai, Claude Desktop | Custom connector with URL `https://<task-standby-host>/mcp?token=<APIFY_TOKEN>`. If your organization has request-header auth for connectors, use an `Authorization: Bearer <APIFY_TOKEN>` header instead of the query parameter. |

## Notes

- Grafana URL, credentials and org come only from the Actor input; the proxy forwards only MCP transport headers, so `Authorization` and `X-Grafana-*` overrides never reach the server.
- Without credentials, the server still starts and lists tools, and its `initialize` instructions explain how to configure them. Tools that query Grafana fail; public-docs tools still work.
- Pricing: free; you pay only for Apify platform usage of the Standby runs.
