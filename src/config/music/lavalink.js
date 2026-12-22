import { existsSync, readFileSync } from 'fs';

function parseNodesFromEnv() {
    const raw = process.env.LAVALINK_NODES?.trim();
    if (!raw) {
        return null;
    }

    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

function parseNodesPayload(parsed) {
    if (Array.isArray(parsed)) {
        return parsed;
    }
    if (Array.isArray(parsed?.nodes)) {
        return parsed.nodes;
    }
    return null;
}

function loadNodesFromFile() {
    const nodesFile = process.env.LAVALINK_NODES_FILE?.trim();

    if (!nodesFile || !existsSync(nodesFile)) {
        return null;
    }

    try {
        const parsed = JSON.parse(readFileSync(nodesFile, 'utf8'));
        return parseNodesPayload(parsed);
    } catch {
        return null;
    }
}

function normalizeNode(node) {
    if (typeof node?.host !== 'string' || typeof node.password !== 'string' || !node.password.trim()) return null;
    const host = node.host.trim().toLowerCase();
    if (!/^[a-z0-9.-]+$/.test(host)) return null;
    const local = host === 'localhost' || host === '127.0.0.1' || host.endsWith('.railway.internal')
        || (host === 'lavalink' && process.env.POLYMATH_COMPOSE === 'true');
    const tls = String(node.secure ?? !local).toLowerCase();
    if (!['true', 'false', '1', '0'].includes(tls)) return null;
    const secure = tls === 'true' || tls === '1';
    if (!secure && !local) return null;
    const port = Number(node.port || 2333);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { ...node, host, port, secure, name: node.name || host };
}

export function getLavalinkNodes() {
    // Voice session credentials are shared with the selected node. Never fall
    // back to an unselected third-party service if configuration is missing.
    const host = process.env.LAVALINK_HOST?.trim();
    let nodes;
    if (process.env.LAVALINK_NODES?.trim()) nodes = parseNodesFromEnv();
    else if (host) nodes = [{
        host, port: process.env.LAVALINK_PORT, password: process.env.LAVALINK_PASSWORD,
        secure: process.env.LAVALINK_SECURE || undefined, name: process.env.LAVALINK_NAME || 'Main',
    }];
    else nodes = loadNodesFromFile();
    return (nodes || []).map(normalizeNode).filter(Boolean);
}

export const lavalinkConfig = {
    nodes: getLavalinkNodes(),
    defaultSearchPlatform: process.env.LAVALINK_SEARCH_PLATFORM || 'ytmsearch',
    restVersion: process.env.LAVALINK_REST_VERSION || 'v4',
};

export default lavalinkConfig;
