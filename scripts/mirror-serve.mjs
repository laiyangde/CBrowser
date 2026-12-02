#!/usr/bin/env node
/**
 * Optional: serve a mirror tree over HTTP so the wrapper can download from it
 * directly via CLOAKBROWSER_DOWNLOAD_URL.
 *
 * Layout matches what the wrapper requests:
 *   <base>/chromium-v<version>/cloakbrowser-linux-x64.tar.gz
 *   <base>/chromium-v<version>/SHA256SUMS
 *
 * The token lives in the first path segment, because the wrapper cannot send
 * an Authorization header. Keep it long and random; treat it as a secret.
 *
 * Usage:
 *   node scripts/mirror-serve.mjs --dir mirror/dist --token <random> --port 8787
 *   # then in CI / on the runner:
 *   CLOAKBROWSER_DOWNLOAD_URL=http://<host>:8787/<token>
 *
 * Because the official SHA256SUMS is served alongside, the wrapper's checksum
 * verification still passes; do NOT set CLOAKBROWSER_SKIP_CHECKSUM.
 */

import { createReadStream, existsSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg.startsWith('--')) continue;
		const key = arg.slice(2);
		const next = argv[i + 1];
		if (!next || next.startsWith('--')) out[key] = true;
		else {
			out[key] = next;
			i++;
		}
	}
	return out;
}

const args = parseArgs(process.argv.slice(2));
const root = path.resolve(ROOT, String(args.dir || 'mirror/dist'));
const token = String(args.token || process.env.MIRROR_TOKEN || '');
const port = Number(args.port || process.env.PORT || 8787);
const host = String(args.host || '0.0.0.0');

if (!token || token.length < 16) {
	console.error('[serve] 需要一个至少 16 位的 --token（它是唯一的口令）');
	process.exit(1);
}
if (!existsSync(root)) {
	console.error(`[serve] 目录不存在: ${root}`);
	process.exit(1);
}

function tokenMatches(candidate) {
	const a = Buffer.from(candidate);
	const b = Buffer.from(token);
	return a.length === b.length && timingSafeEqual(a, b);
}

function isAllowedFile(name) {
	if (name === 'SHA256SUMS' || name === 'SHA256SUMS.sig' || name === 'mirror-manifest.json') return true;
	return /^cloakbrowser-[a-z0-9-]+\.(tar\.gz|zip)$/.test(name);
}

const server = http.createServer((req, res) => {
	const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
	const parts = url.pathname.split('/').filter(Boolean);

	// /<token>/chromium-v<ver>/<file>
	if (parts.length !== 3 || !tokenMatches(parts[0])) {
		res.writeHead(404);
		res.end('not found');
		return;
	}

	const [, versionDir, fileName] = parts;
	if (!/^chromium-v[0-9.]+$/.test(versionDir) || !isAllowedFile(fileName)) {
		res.writeHead(404);
		res.end('not found');
		return;
	}

	const file = path.join(root, versionDir, fileName);
	if (!existsSync(file) || !statSync(file).isFile()) {
		res.writeHead(404);
		res.end('not found');
		return;
	}

	const size = statSync(file).size;
	res.writeHead(200, {
		'Content-Type': 'application/octet-stream',
		'Content-Length': size,
		'Cache-Control': 'public, max-age=31536000, immutable',
	});
	if (req.method === 'HEAD') return res.end();
	createReadStream(file).pipe(res);
});

server.listen(port, host, () => {
	console.log(`[serve] ${root}`);
	console.log(`[serve] CLOAKBROWSER_DOWNLOAD_URL=http://<host>:${port}/${token}`);
	console.log('[serve] 该 URL 含口令，请只放在 secret 里，不要进日志。');
});
