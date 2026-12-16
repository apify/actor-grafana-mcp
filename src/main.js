import { spawn } from 'node:child_process';
import http from 'node:http';
import { pipeline } from 'node:stream';

import { Actor, log } from 'apify';

import { startTailscale } from './tailscale.js';

await Actor.init();

const input = (await Actor.getInput()) ?? {};
const grafanaUrl = input.grafanaUrl?.trim();
const serviceAccountToken = input.serviceAccountToken?.trim();
const credentialsMissing = !grafanaUrl || !serviceAccountToken;

const PUBLIC_PORT = Actor.config.get('containerPort');
const UPSTREAM_PORT = 8000;
const MCP_PATH = '/mcp';

const MISSING_CREDENTIALS_MESSAGE = 'Grafana credentials are not configured, so tools that query Grafana will fail. '
    + 'Create a task for this Actor with "Grafana URL" and "Grafana service account token" filled in, '
    + 'and connect your MCP client to the task\'s Standby URL.';

if (credentialsMissing) log.warning(MISSING_CREDENTIALS_MESSAGE);

let shuttingDown = false;
const exitOnCrash = (name) => async (code, signal) => {
    if (shuttingDown) return;
    log.error(`${name} exited`, { code, signal });
    await Actor.exit({ exitCode: 1, statusMessage: `${name} exited unexpectedly` });
};

const tailscaleAuthKey = input.tailscaleAuthKey?.trim();
let tailscale;
if (tailscaleAuthKey) {
    try {
        tailscale = await startTailscale({
            authKey: tailscaleAuthKey,
            tags: input.tailscaleTags?.trim(),
            hostname: `apify-grafana-mcp-${Actor.getEnv().actorRunId ?? 'local'}`.toLowerCase(),
            onExit: exitOnCrash('tailscaled'),
        });
    } catch (err) {
        shuttingDown = true;
        await Actor.fail(`Could not join the tailnet, check the Tailscale auth key and tags. ${err.message}`);
    }
    log.info('Joined the tailnet, Grafana traffic goes through Tailscale');
}

// mcp-grafana's default categories (v2.7.0) plus sql, which is off by default, and without dsquery.
// Replacing the list drops the default, so check it again when upgrading mcp-grafana.
const ENABLED_TOOLS = [
    'search', 'datasource', 'incident', 'prometheus', 'loki', 'alerting', 'dashboard', 'folder', 'oncall',
    'asserts', 'pyroscope', 'navigation', 'tempo', 'annotations', 'rendering', 'snapshot', 'plugin', 'api',
    'config', 'provisioning', 'docs', 'user', 'sql',
];

// Read-only by design: --disable-write removes every tool that changes Grafana state.
// query_sql is the exception, for Athena. It runs SQL as written, so SQL datasource credentials must be read-only.
const child = spawn('mcp-grafana', [
    '--transport', 'streamable-http',
    '--address', `127.0.0.1:${UPSTREAM_PORT}`,
    '--endpoint-path', MCP_PATH,
    '--enabled-tools', ENABLED_TOOLS.join(','),
    '--disable-write',
    '--enable-write-tools', 'query_sql',
    // query_sql waits for the whole Athena query, and Grafana cancels the query when this client gives up.
    // A day of ALB logs takes 1-2 minutes; the default 30s cancels it.
    '--grafana-timeout', '180s',
    '--usage-stats', 'disabled',
    ...(credentialsMissing ? ['--instructions-append', MISSING_CREDENTIALS_MESSAGE] : []),
], {
    env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        // Dummy URL keeps the server bootable without credentials, so tools/list still works.
        GRAFANA_URL: grafanaUrl || 'http://127.0.0.1:1',
        GRAFANA_SERVICE_ACCOUNT_TOKEN: serviceAccountToken,
        GRAFANA_ORG_ID: input.orgId?.toString(),
        GRAFANA_SOCKS5_PROXY: tailscale?.proxyUrl,
    },
    stdio: ['ignore', 'inherit', 'inherit'],
});

child.on('exit', exitOnCrash('mcp-grafana'));

// Only MCP transport headers reach mcp-grafana. Everything else is dropped, notably Authorization and
// X-Grafana-* (URL, credentials and org come from the Actor input only) and Origin (mcp-grafana rejects it).
const FORWARDED_HEADERS = [
    'content-type', 'content-length', 'accept', 'user-agent',
    'mcp-session-id', 'mcp-protocol-version', 'last-event-id',
];

function sendJson(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
}

const logPipelineError = (err) => {
    if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') log.warning('Proxy stream failed', { error: err.message });
};

function proxy(req, res) {
    const headers = Object.fromEntries(
        FORWARDED_HEADERS.filter((name) => req.headers[name] !== undefined).map((name) => [name, req.headers[name]]),
    );
    // mcp-grafana answers with plain JSON but rejects POSTs whose Accept lacks text/event-stream,
    // which breaks JSON-only callers such as the Server tab's "Try it out".
    if (req.method === 'POST') headers.accept = 'application/json, text/event-stream';
    const upstream = http.request({
        host: '127.0.0.1',
        port: UPSTREAM_PORT,
        method: req.method,
        path: req.url,
        headers,
    }, (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
        pipeline(upstreamRes, res, logPipelineError);
    });
    upstream.on('error', (err) => {
        log.warning('Upstream request failed', { error: err.message });
        if (!res.headersSent) sendJson(res, 502, { error: 'MCP server not reachable yet, retry shortly.' });
        else res.destroy();
    });
    pipeline(req, upstream, logPipelineError);
}

const server = http.createServer((req, res) => {
    if (req.headers['x-apify-container-server-readiness-probe']) {
        return sendJson(res, 200, { status: 'ok' });
    }

    // Plain split instead of new URL(): it throws on targets like "//[", which would crash the process.
    const pathname = req.url.split('?', 1)[0];
    if (pathname === MCP_PATH) return proxy(req, res);
    if (pathname === '/' && req.method === 'GET') {
        return sendJson(res, 200, {
            name: 'Grafana MCP Server (read-only)',
            mcpEndpoint: MCP_PATH,
            configured: !credentialsMissing,
        });
    }
    return sendJson(res, 404, { error: `Not found. The MCP endpoint is ${MCP_PATH}` });
});

// Open the public port only once mcp-grafana is up. Apify routes requests to the run as soon as
// the readiness probe passes, so listening earlier makes the first request after a cold start fail with 502.
async function waitForUpstream(timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const res = await fetch(`http://127.0.0.1:${UPSTREAM_PORT}/healthz`);
            if (res.ok) return;
        } catch {
            // Not listening yet.
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`mcp-grafana did not become healthy within ${timeoutMs} ms`);
}

await waitForUpstream();
server.listen(PUBLIC_PORT, () => {
    log.info(`Grafana MCP Server listening on port ${PUBLIC_PORT}, MCP endpoint ${MCP_PATH}`, { grafanaUrl });
});

const shutdown = () => {
    shuttingDown = true;
    server.close();
    child.kill('SIGTERM');
    tailscale?.stop();
};
Actor.on('aborting', shutdown);
Actor.on('migrating', shutdown);
