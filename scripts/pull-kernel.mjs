#!/usr/bin/env node
/**
 * Consumer side: pull the kernel from a PRIVATE mirror release and print the
 * path for CLOAKBROWSER_BINARY_PATH.
 *
 * The wrapper's downloader sends no Authorization header, so a private repo
 * cannot be used as CLOAKBROWSER_DOWNLOAD_URL. Instead we authenticate here
 * with the workflow's GITHUB_TOKEN, unpack the archive, and hand the binary to
 * the wrapper via the CLOAKBROWSER_BINARY_PATH override (ensureBinary() honours
 * it and skips downloading entirely).
 *
 * Usage (inside a workflow step):
 *   MIRROR_REPO=me/cloak-kernel GITHUB_TOKEN=${{ secrets.MIRROR_TOKEN }} \
 *     node scripts/pull-kernel.mjs --platform linux-x64 --out .cloak --github-env
 *
 * Flags:
 *   --platform   linux-x64 | windows-x64          (default: detected)
 *   --tag        release tag                      (default: latest)
 *   --out        extraction dir                   (default: .cloak)
 *   --github-env append CLOAKBROWSER_BINARY_PATH to $GITHUB_ENV
 *   --json       machine readable summary
 */

import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, chmodSync, readFileSync } from 'node:fs';
import { appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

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

const token = process.env.MIRROR_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const repo = process.env.MIRROR_REPO || '';

function detectPlatform() {
	if (process.platform === 'win32') return 'windows-x64';
	if (process.platform === 'linux') return process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64';
	return `${process.platform}-${process.arch}`;
}

function formatBytes(bytes) {
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function api(pathname, accept = 'application/vnd.github+json') {
	const res = await fetch(`https://api.github.com${pathname}`, {
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: accept,
			'X-GitHub-Api-Version': '2022-11-28',
			'User-Agent': 'cloak-kernel-consumer',
		},
	});
	return res;
}

async function sha256File(file) {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(file)) hash.update(chunk);
	return hash.digest('hex');
}

async function downloadAsset(asset, dest) {
	const res = await api(`/repos/${repo}/releases/assets/${asset.id}`, 'application/octet-stream');
	if (res.status >= 300 && res.status < 400) {
		const location = res.headers.get('location');
		const plain = await fetch(location); // signed URL: never forward the token
		if (!plain.ok || !plain.body) throw new Error(`下载失败: HTTP ${plain.status}`);
		await save(plain, dest, asset.size);
		return;
	}
	if (!res.ok || !res.body) throw new Error(`下载失败: HTTP ${res.status}`);
	await save(res, dest, asset.size);
}

async function save(res, dest, expectedSize) {
	const total = Number(res.headers.get('content-length') || expectedSize || 0);
	let received = 0;
	const stream = Readable.fromWeb(res.body);
	stream.on('data', (chunk) => {
		received += chunk.length;
		if (process.stderr.isTTY && total) {
			process.stderr.write(`\r  下载 ${Math.floor((received / total) * 100)}%   `);
		}
	});
	await pipeline(stream, createWriteStream(dest));
	if (process.stderr.isTTY) process.stderr.write('\n');
}

function extract(archive, outDir) {
	mkdirSync(outDir, { recursive: true });
	const isZip = archive.endsWith('.zip');
	const result = isZip
		? process.platform === 'win32'
			? spawnSync(
					'powershell',
					['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${outDir}' -Force`],
					{ stdio: 'inherit' }
				)
			: spawnSync('unzip', ['-o', archive, '-d', outDir], { stdio: 'inherit' })
		: spawnSync('tar', ['-xzf', archive, '-C', outDir], { stdio: 'inherit' });

	if (result.status !== 0) throw new Error(`解压失败（exit ${result.status}）`);

	// Wrapper flattens a single top-level directory after extraction; do the same.
	const entries = readdirSync(outDir);
	if (entries.length === 1) {
		const only = path.join(outDir, entries[0]);
		if (statSync(only).isDirectory()) {
			for (const child of readdirSync(only)) {
				renameSync(path.join(only, child), path.join(outDir, child));
			}
			rmSync(only, { recursive: true, force: true });
		}
	}
}

function findBinary(dir) {
	const names = process.platform === 'win32' ? ['chrome.exe'] : ['chrome'];
	for (const name of names) {
		const direct = path.join(dir, name);
		if (existsSync(direct)) return direct;
	}
	const stack = [dir];
	while (stack.length) {
		const current = stack.pop();
		for (const entry of readdirSync(current, { withFileTypes: true })) {
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) stack.push(full);
			else if (names.includes(entry.name)) return full;
		}
	}
	throw new Error('解压后未找到 chrome 可执行文件');
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const platform = String(args.platform || detectPlatform());
	const tag = String(args.tag || 'latest');
	const outDir = path.resolve(String(args.out || '.cloak'));
	const platformAsset = `cloakbrowser-${platform}${platform.startsWith('windows') ? '.zip' : '.tar.gz'}`;

	if (!repo) throw new Error('缺少 MIRROR_REPO=owner/name');
	if (!token) {
		throw new Error(
			'缺少 token：设 MIRROR_TOKEN（跨仓库读私有 Release 的 PAT）或 GITHUB_TOKEN'
		);
	}

	console.log(`[kernel] ${repo} @ ${tag} → ${platformAsset}`);

	const releaseRes =
		tag === 'latest'
			? await api(`/repos/${repo}/releases/latest`)
			: await api(`/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`);

	if (!releaseRes.ok) {
		throw new Error(`获取 release 失败: HTTP ${releaseRes.status}（token 权限或 tag 不存在）`);
	}
	const release = await releaseRes.json();
	const assets = release.assets || [];
	const asset = assets.find((a) => a.name === platformAsset);
	if (!asset) {
		throw new Error(`release ${release.tag_name} 中没有 ${platformAsset}`);
	}

	mkdirSync(outDir, { recursive: true });
	const archivePath = path.join(outDir, platformAsset);
	await downloadAsset(asset, archivePath);
	console.log(`[kernel] 下载完成 ${formatBytes(asset.size)}`);

	// Verify against the mirrored SHA256SUMS when it is present.
	const sumsAsset = assets.find((a) => a.name === 'SHA256SUMS');
	if (sumsAsset) {
		const sumsPath = path.join(outDir, 'SHA256SUMS');
		await downloadAsset(sumsAsset, sumsPath);
		const text = readFileSync(sumsPath, 'utf8');
		const line = text.split('\n').find((l) => l.trim().endsWith(platformAsset));
		if (line) {
			const expected = line.trim().split(/\s+/)[0].toLowerCase();
			const actual = await sha256File(archivePath);
			if (actual !== expected) {
				rmSync(archivePath, { force: true });
				throw new Error(`SHA256 不匹配：期望 ${expected}，实际 ${actual}`);
			}
			console.log('[kernel] ✅ SHA256 校验通过');
		}
	}

	extract(archivePath, outDir);
	const binary = findBinary(outDir);
	if (process.platform !== 'win32') chmodSync(binary, 0o755);
	rmSync(archivePath, { force: true });

	if (args['github-env']) {
		const envFile = process.env.GITHUB_ENV;
		if (!envFile) throw new Error('--github-env 需要 GITHUB_ENV 环境变量');
		appendFileSync(envFile, `CLOAKBROWSER_BINARY_PATH=${binary}\n`);
	}

	if (args.json) {
		console.log(
			JSON.stringify({ binaryPath: binary, platform, tag: release.tag_name, asset: asset.name }, null, 2)
		);
	} else {
		console.log(`[kernel] CLOAKBROWSER_BINARY_PATH=${binary}`);
	}
}

main().catch((error) => {
	console.error(`[kernel] ❌ ${error.message}`);
	process.exit(1);
});
