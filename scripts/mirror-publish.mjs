#!/usr/bin/env node
/**
 * Publish a verified mirror tree to a PRIVATE GitHub repository release.
 *
 * Why a release and not git: the archives are ~207 MB (linux) / ~536 MB
 * (windows); git blocks files over 100 MB, and release assets are capped at
 * 2 GiB each with no total-size or bandwidth limit.
 *
 * Compliance guard: refuses to upload to a public repository, because
 * BINARY-LICENSE.md forbids redistributing the binary and only allows keeping
 * an unmodified copy on internal infrastructure.
 *
 * Usage:
 *   GITHUB_TOKEN=ghp_xxx node scripts/mirror-publish.mjs \
 *     --repo me/cloak-kernel --tag chromium-v146.0.7680.177.5 \
 *     --dir mirror/dist/chromium-v146.0.7680.177.5
 *
 *   ... --dry-run     # print what would happen, touch nothing
 *   ... --force       # re-upload assets that already exist
 */

import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import https from 'node:https';
import path from 'node:path';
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

const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';

async function api(pathname, { method = 'GET', body } = {}) {
	const res = await fetch(`https://api.github.com${pathname}`, {
		method,
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: 'application/vnd.github+json',
			'X-GitHub-Api-Version': '2022-11-28',
			'User-Agent': 'cloak-kernel-mirror',
			...(body ? { 'Content-Type': 'application/json' } : {}),
		},
		body: body ? JSON.stringify(body) : undefined,
	});
	const text = await res.text();
	let data = null;
	try {
		data = text ? JSON.parse(text) : null;
	} catch {
		data = text;
	}
	return { status: res.status, ok: res.ok, data };
}

function formatBytes(bytes) {
	return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function sha256File(file) {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(file)) hash.update(chunk);
	return hash.digest('hex');
}

function parseChecksums(text) {
	const result = new Map();
	for (const line of text.trim().split('\n')) {
		const match = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
		if (match) result.set(match[2].trim(), match[1].toLowerCase());
	}
	return result;
}

async function ensureRelease(repo, tag, { dryRun }) {
	const existing = await api(`/repos/${repo}/releases/tags/${tag}`);
	if (existing.ok) return existing.data;
	if (existing.status !== 404) {
		throw new Error(`查询 release 失败: HTTP ${existing.status} ${JSON.stringify(existing.data)}`);
	}
	if (dryRun) return { id: 0, tag_name: tag, assets: [], upload_url: 'dry-run' };

	console.log(`[publish] 创建 release ${tag}`);
	const created = await api(`/repos/${repo}/releases`, {
		method: 'POST',
		body: {
			tag_name: tag,
			name: `CloakBrowser kernel ${tag.replace(/^chromium-/, '')}`,
			body:
				'Private mirror of the upstream keyless CloakBrowser kernel.\n\n' +
				'Binaries are unmodified copies of the official releases and are kept ' +
				'for internal CI use only. See BINARY-LICENSE.md upstream.',
			draft: false,
			prerelease: false,
		},
	});
	if (!created.ok) {
		throw new Error(`创建 release 失败: HTTP ${created.status} ${JSON.stringify(created.data)}`);
	}
	return created.data;
}

function uploadAsset(repo, releaseId, file, { dryRun }) {
	const name = path.basename(file);
	const size = statSync(file).size;

	if (dryRun) {
		console.log(`[publish] (dry-run) 将上传 ${name} (${formatBytes(size)})`);
		return Promise.resolve();
	}

	return new Promise((resolve, reject) => {
		const req = https.request(
			{
				hostname: 'uploads.github.com',
				path: `/repos/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`,
				method: 'POST',
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: 'application/vnd.github+json',
					'X-GitHub-Api-Version': '2022-11-28',
					'User-Agent': 'cloak-kernel-mirror',
					'Content-Type': 'application/octet-stream',
					'Content-Length': size,
				},
		},
			(res) => {
				let body = '';
				res.on('data', (c) => (body += c));
				res.on('end', () => {
					if (res.statusCode >= 200 && res.statusCode < 300) return resolve();
					reject(new Error(`上传 ${name} 失败: HTTP ${res.statusCode} ${body.slice(0, 300)}`));
				});
			}
		);

		req.on('error', reject);

		let sent = 0;
		let lastPct = -5;
		const stream = createReadStream(file);
		stream.on('data', (chunk) => {
			sent += chunk.length;
			if (!process.stderr.isTTY) return;
			const pct = Math.floor((sent / size) * 100);
			if (pct >= lastPct + 5) {
				lastPct = pct;
				process.stderr.write(`\r  ${name} ${pct}% (${formatBytes(sent)})   `);
			}
		});
		stream.on('error', reject);
		req.on('finish', () => {
			if (process.stderr.isTTY) process.stderr.write('\n');
		});
		stream.pipe(req);
	});
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const repo = String(args.repo || '');
	const dir = path.resolve(ROOT, String(args.dir || ''));
	const dryRun = Boolean(args['dry-run']);
	const force = Boolean(args.force);
	const allowPublic = Boolean(args['allow-public']);

	if (!repo || repo.split('/').length !== 2) {
		throw new Error('缺少 --repo <owner>/<name>');
	}
	if (!args.dir || !existsSync(dir)) {
		throw new Error('缺少 --dir，或目录不存在');
	}
	if (!token && !dryRun) {
		throw new Error('缺少 GITHUB_TOKEN（需要目标仓库的 contents:write 权限）');
	}

	const version = (readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8').match(/version=([0-9.]+)/) || [])[1];
	const tag = String(args.tag || (version ? `chromium-v${version}` : ''));

	// 1) compliance guard
	let repoIsPrivate = null;
	if (token) {
		const repoInfo = await api(`/repos/${repo}`);
		if (!repoInfo.ok) {
			throw new Error(`无法访问仓库 ${repo}: HTTP ${repoInfo.status}（token 权限或仓库名有误）`);
		}
		repoIsPrivate = repoInfo.data.private !== false;
		if (!repoIsPrivate && !allowPublic) {
			throw new Error(
				`${repo} 是公开仓库，拒绝上传。\n` +
					'上游 BINARY-LICENSE 禁止再分发二进制，只允许在内部基础设施（含私有制品库 / CI runner）保存未修改的副本。\n' +
					'请改用私有仓库；确知风险并坚持公开托管时加 --allow-public。'
			);
		}
		console.log(`[publish] 目标仓库: ${repo}（${repoIsPrivate ? '私有' : '公开'}）`);
	} else {
		console.log('[publish] dry-run 且未提供 token，跳过仓库检查与上传');
	}

	// 2) local integrity check before uploading anything
	const checksums = parseChecksums(readFileSync(path.join(dir, 'SHA256SUMS'), 'utf8'));
	const uploads = [];

	for (const name of readdirSync(dir).sort()) {
		if (name.endsWith('.part')) continue;
		const file = path.join(dir, name);
		if (!statSync(file).isFile()) continue;
		const expected = checksums.get(name);
		if (expected) {
			const actual = await sha256File(file);
			if (actual !== expected) throw new Error(`${name} 本地校验失败，先重新 fetch`);
		}
		uploads.push(file);
	}

	if (uploads.length === 0) throw new Error('目录为空');

	// small files first so consumers can verify as soon as archives land
	uploads.sort((a, b) => statSync(a).size - statSync(b).size);

	// 3) release
	const release = token
		? await ensureRelease(repo, tag, { dryRun })
		: { id: 0, assets: [] };
	const existing = new Map((release.assets || []).map((a) => [a.name, a]));

	for (const file of uploads) {
		const name = path.basename(file);
		const size = statSync(file).size;
		const prior = existing.get(name);

		if (prior) {
			const sameSize = prior.size === size;
			const digest = typeof prior.digest === 'string' ? prior.digest.replace(/^sha256:/, '') : null;
			const sameHash = digest ? digest === (await sha256File(file)) : true;
			if (sameSize && sameHash && !force) {
				console.log(`[publish] ⏭  已存在，跳过: ${name}`);
				continue;
			}
			if (!force) {
				throw new Error(`${name} 已存在但内容不同，加 --force 覆盖`);
			}
			if (!dryRun) {
				console.log(`[publish] 删除旧资产 ${name}`);
				const del = await api(`/repos/${repo}/releases/assets/${prior.id}`, { method: 'DELETE' });
				if (!del.ok && del.status !== 204) {
					throw new Error(`删除 ${name} 失败: HTTP ${del.status}`);
				}
			}
		}

		if (dryRun) {
			console.log(`[publish] (dry-run) 将上传 ${name} (${formatBytes(size)})`);
			continue;
		}

		console.log(`[publish] ⬆️  ${name} (${formatBytes(size)})`);
		await uploadAsset(repo, release.id, file, { dryRun });
	}

	console.log('');
	console.log(`[publish] 完成: https://github.com/${repo}/releases/tag/${tag}`);
	console.log('[publish] 提醒: 该 release 必须保持私有；消费者请用 GITHUB_TOKEN 通过 API 下载。');
}

main().catch((error) => {
	console.error(`[publish] ❌ ${error.message}`);
	process.exit(1);
});
