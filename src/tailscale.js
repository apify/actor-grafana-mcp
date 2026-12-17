import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const STATE_DIR = '/tmp/tailscale';
const SOCKET = `${STATE_DIR}/tailscaled.sock`;
const SOCKS5_ADDRESS = '127.0.0.1:1055';

async function waitFor(check, timeoutMs, what) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (check()) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`${what} did not happen within ${timeoutMs} ms`);
}

function run(command, args) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, args, { stdio: ['ignore', 'inherit', 'inherit'] });
        child.on('error', reject);
        child.on('exit', (code) => {
            if (code === 0) {
                resolve();
            } else {
                reject(new Error(`${command} ${args[1]} exited with code ${code}`));
            }
        });
    });
}

/**
 * Joins the tailnet and returns a SOCKS5 proxy URL that reaches it.
 * Userspace networking because Apify containers have no TUN device and no root.
 * State is in memory, so the node is ephemeral and Tailscale removes it after the run ends.
 */
export async function startTailscale({ authKey, tags, hostname, onExit }) {
    const daemon = spawn('tailscaled', [
        '--tun=userspace-networking',
        '--state=mem:',
        `--statedir=${STATE_DIR}`,
        `--socket=${SOCKET}`,
        `--socks5-server=${SOCKS5_ADDRESS}`,
        '--no-logs-no-support',
    ], {
        // tailscaled logs a lot even when healthy. Join failures show up in the "tailscale up" output instead.
        stdio: 'ignore',
    });
    daemon.on('exit', onExit);

    await waitFor(() => existsSync(SOCKET), 10_000, 'tailscaled socket creation');

    await run('tailscale', [
        `--socket=${SOCKET}`,
        'up',
        `--auth-key=${authKey}`,
        `--hostname=${hostname}`,
        // Grafana may sit behind a subnet router rather than run Tailscale itself.
        '--accept-routes',
        '--timeout=60s',
        ...(tags ? [`--advertise-tags=${tags}`] : []),
    ]);

    return {
        // socks5h so tailscaled resolves the host name, which makes MagicDNS names work.
        proxyUrl: `socks5h://${SOCKS5_ADDRESS}`,
        stop: () => daemon.kill('SIGTERM'),
    };
}
