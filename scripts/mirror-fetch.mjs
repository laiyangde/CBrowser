#!/usr/bin/env node
/**
 * Fetch + verify the official CloakBrowser free (keyless) kernel into a local
 * mirror tree that can be published to a private repository.
 *
 * The downloaded archives are byte-identical to upstream (never modified), and
 * are verified against the pinned Ed25519 signature over SHA256SUMS before use.
 *
 * Layout produced:
 *   <out>/chromium-v<version>/cloakbrowser-linux-x64.tar.gz
 *   <out>/chromium-v<version>/cloakbrowser-windows-x64.zip
 *   <out>/chromium-v<version>/SHA256SUMS
 *   <out>/chromium-v<version>/SHA256SUMS.sig
 *   <out>/chromium-v<version>/mirror-manifest.json
 *
 * Usage:
 *   node scripts/mirror-fetch.mjs
 *   node scripts/mirror-fetch.mjs --version 146.0.7680.177.5 \
 *        --platforms linux-x64,windows-x64 --out mirror/dist
 *   node scripts/mirror-fetch.mjs --manifest-only     # only verify the signature
 */

import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import {
	createReadStream,
	createWriteStream,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UPSTREAM_REPO = 'CloakHQ/CloakBrowser';
const PRIMARY_BASE = 'https://cloakbrowser.dev';
const GITHUB_BASE = `https://github.com/${UPSTREAM_REPO}/releases/download`;
const DEFAULT_PLATFORMS = ['linux-x64', 'windows-x64'];

// ---------------------------------------------------------------------------
// argv
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// version / pinned keys
// ---------------------------------------------------------------------------

function readUpstreamVersion() {
	try {
		const config = readFileSync(path.join(ROOT, 'js/src/config.ts'), 'utf8');
		const match = config.match(/CHROMIUM_VERSION\s*=\s*"([0-9.]+)"/);
		if (match) return match[1];
	} catch {
		// fall through
	}
	return '146.0.7680.177.5';
}

/** Read the pinned Ed25519 public keys directly from the wrapper source. */
function readPinnedKeys() {
	const config = readFileSync(path.join(ROOT, 'js/src/config.ts'), 'utf8');
	const block = config.match(/BINARY_SIGNING_PUBKEYS[^=]*=\s*\[([\s\S]*?)\];/);
	if (!block) throw new Error('无法从 js/src/config.ts 读取 BINARY_SIGNING_PUBKEYS');
	const keys = [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
	if (keys.length === 0) throw new Error('BINARY_SIGNING_PUBKEYS 为空');
	return keys;
}

// ---------------------------------------------------------------------------
// http helpers
// ---------------------------------------------------------------------------

async function fetchBuffer(url, { retries = 2, timeoutMs = 30_000 } = {}) {
	for (let attempt = 0; attempt <= retries; attempt++) {
		try {
			const res = await fetch(url, {
				redirect: 'follow',
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (res.status === 404) return null;
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			return Buffer.from(await res.arrayBuffer());
		} catch (error) {
			if (attempt === retries) throw new Error(`${url} 读取失败: ${error.message}`);
			await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
		}
	}
	return null;
}

function formatBytes(bytes) {
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function sha256File(file) {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(file)) hash.update(chunk);
	return hash.digest('hex');
}

// ---------------------------------------------------------------------------
// verification (mirrors js/src/download.ts)
// ---------------------------------------------------------------------------

function verifySignature(manifestBytes, sigBytes, pubkeys) {
	const sigText = sigBytes.toString('utf8').trim();
	const signature = Buffer.from(sigText, 'base64');
	if (signature.toString('base64') !== sigText) {
		throw new Error('SHA256SUMS.sig 不是合法 base64');
	}

	for (const pubkeyB64 of pubkeys) {
		let keyObject;
		try {
			keyObject = createPublicKey({
				key: {
					kty: 'OKP',
					crv: 'Ed25519',
					x: Buffer.from(pubkeyB64, 'base64').toString('base64url'),
				},
				format: 'jwk',
			});
		} catch {
			continue;
		}
		if (cryptoVerify(null, manifestBytes, keyObject, signature)) return true;
	}
	return false;
}

function parseChecksums(text) {
	const result = new Map();
	for (const line of text.trim().split('\n')) {
		const match = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
		if (match) result.set(match[2].trim(), match[1].toLowerCase());
	}
	return result;
}

// ---------------------------------------------------------------------------
// download
// ---------------------------------------------------------------------------

function assetName(platform) {
	const ext = platform.startsWith('windows') ? '.zip' : '.tar.gz';
	return `cloakbrowser-${platform}${ext}`;
}

async function downloadToFile(url, dest, expectedSize) {
	const tmp = `${dest}.part`;
	const existing = existsSync(tmp) ? statSync(tmp).size : 0;

	// Resume support: mirrors can be 200-500 MB and CI networks are often flaky.
	// The final SHA256 check catches any corruption a bad resume could cause.
	const res = await fetch(url, {
		redirect: 'follow',
		headers: existing > 0 ? { Range: `bytes=${existing}-` } : {},
	});
	if (res.status !== 200 && res.status !== 206) {
		throw new Error(`下载失败 ${url}: HTTP ${res.status}`);
	}
	if (!res.body) throw new Error(`下载失败 ${url}: 空响应`);

	const resumed = existing > 0 && res.status === 206;
	if (existing > 0 && !resumed) {
		rmSync(tmp, { force: true });
		console.log('  服务器不支持断点续传，从头开始');
	}

	const remaining = Number(res.headers.get('content-length') || 0);
	const total = (resumed ? existing : 0) + (remaining || expectedSize || 0);
	let received = resumed ? existing : 0;
	let lastReport = -5;

	if (resumed) {
		console.log(`  从 ${formatBytes(existing)} 处续传`);
	}

	const stream = Readable.fromWeb(res.body);
	stream.on('data', (chunk) => {
		received += chunk.length;
		if (!process.stderr.isTTY || !total) return;
		const pct = Math.floor((received / total) * 100);
		if (pct >= lastReport + 5) {
			lastReport = pct;
			process.stderr.write(
				`\r  ${path.basename(dest)} ${pct}% (${formatBytes(received)}/${formatBytes(total)})   `
			);
		}
	});

	await pipeline(stream, createWriteStream(tmp, { flags: resumed ? 'a' : 'w' }));
	if (process.stderr.isTTY) process.stderr.write('\n');
	renameSync(tmp, dest);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const version = String(args.version || readUpstreamVersion());
	const platforms = String(args.platforms || DEFAULT_PLATFORMS.join(','))
		.split(',')
		.map((p) => p.trim())
		.filter(Boolean);
	const outRoot = path.resolve(ROOT, String(args['out'] || 'mirror/dist'));
	const outDir = path.join(outRoot, `chromium-v${version}`);
	const manifestOnly = Boolean(args['manifest-only']);
	const force = Boolean(args.force);

	const bases = [
		`${PRIMARY_BASE}/chromium-v${version}`,
		`${GITHUB_BASE}/chromium-v${version}`,
	];

	console.log(`[mirror] CloakBrowser 免费内核 v${version}`);
	console.log(`[mirror] 平台: ${platforms.join(', ')}`);

	// 1) manifest + signature
	let manifest = null;
	for (const base of bases) {
		const sums = await fetchBuffer(`${base}/SHA256SUMS`);
		const sig = await fetchBuffer(`${base}/SHA256SUMS.sig`);
		if (sums && sig) {
			manifest = { base, sums, sig };
			break;
		}
		console.log(`[mirror] 该源缺少签名清单，跳过: ${base}`);
	}
	if (!manifest) throw new Error('两个源都拿不到 SHA256SUMS / SHA256SUMS.sig');

	const pubkeys = readPinnedKeys();
	if (!verifySignature(manifest.sums, manifest.sig, pubkeys)) {
		throw new Error('Ed25519 签名校验失败，拒绝使用该清单');
	}
	console.log(`[mirror] ✅ Ed25519 签名校验通过（来源 ${manifest.base}）`);

	const checksums = parseChecksums(manifest.sums.toString('utf8'));
	console.log(`[mirror] 清单内资产: ${[...checksums.keys()].join(', ')}`);

	if (manifestOnly) return;

	// 2) assets
	mkdirSync(outDir, { recursive: true });
	const assets = [];

	for (const platform of platforms) {
		const name = assetName(platform);
		const expected = checksums.get(name);
		if (!expected) {
			console.warn(`[mirror] ⚠️  清单中没有 ${name}，跳过`);
			continue;
		}

		const dest = path.join(outDir, name);
		if (!force && existsSync(dest) && (await sha256File(dest)) === expected) {
			const size = statSync(dest).size;
			console.log(`[mirror] ✅ 已存在且校验通过: ${name} (${formatBytes(size)})`);
			assets.push({ platform, file: name, size, sha256: expected });
			continue;
		}

		console.log(`[mirror] ⬇️  下载 ${name} ...`);
		let downloaded = false;
		for (const base of [manifest.base, ...bases.filter((b) => b !== manifest.base)]) {
			try {
				await downloadToFile(`${base}/${name}`, dest, 0);
				downloaded = true;
				break;
			} catch (error) {
				console.warn(`[mirror]   源失败 (${base}): ${error.message}`);
				rmSync(`${dest}.part`, { force: true });
			}
		}
		if (!downloaded) throw new Error(`${name} 从所有源下载均失败`);

		const actual = await sha256File(dest);
		if (actual !== expected) {
			rmSync(dest, { force: true });
			throw new Error(`${name} SHA256 不匹配，已删除。期望 ${expected}，实际 ${actual}`);
		}
		const size = statSync(dest).size;
		console.log(`[mirror] ✅ 校验通过: ${name} (${formatBytes(size)})`);
		assets.push({ platform, file: name, size, sha256: expected });
	}

	// 3) keep the manifest alongside, so a self-hosted mirror serves the exact
	//    layout the wrapper expects (<base>/chromium-v<ver>/SHA256SUMS).
	writeFileSync(path.join(outDir, 'SHA256SUMS'), manifest.sums);
	writeFileSync(path.join(outDir, 'SHA256SUMS.sig'), manifest.sig);
	writeFileSync(
		path.join(outDir, 'mirror-manifest.json'),
		JSON.stringify(
			{
				version,
				source: manifest.base,
				upstream: `https://github.com/${UPSTREAM_REPO}`,
				generatedAt: new Date().toISOString(),
				assets,
			},
			null,
			'\t'
		) + '\n'
	);

	console.log('');
	console.log(`[mirror] 完成 → ${outDir}`);
	console.log(`[mirror] 下一步发布到私有仓库:`);
	console.log(
		`  node scripts/mirror-publish.mjs --repo <owner>/<private-repo> --tag chromium-v${version} --dir "${outDir}"`
	);
}

main().catch((error) => {
	console.error(`[mirror] ❌ ${error.message}`);
	process.exit(1);
});
