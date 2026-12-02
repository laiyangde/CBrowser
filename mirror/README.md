# 私有内核镜像（CloakBrowser v146 keyless）

把官方免费的 v146 内核复制一份到自己**私有仓库的 Release**，供 GitHub Actions 拉取。
本目录只做「搬运 + 校验 + 托管」，不修改二进制。

---

## 为什么需要这套东西

| 事实 | 后果 |
|---|---|
| 内核只以 Release asset 形式存在，仓库 `.git` 里没有（仅 13MB） | fork 拿不到内核，fork 也不会复制上游 Release（实测上游三个 fork 的 releases 都是 0） |
| wrapper 下载器不带 `Authorization` 头（`downloadFile()` 调用处不传 headers） | 私有仓库不能直接当 `CLOAKBROWSER_DOWNLOAD_URL` |
| GitHub 下载 asset 会 302 到签名 S3 URL | 带 token 跟随重定向容易失败，不能靠 `curl -L` 硬来 |
| 上游 `BINARY-LICENSE` 禁止再分发，只允许内部基础设施保存未修改副本 | 公开仓库/公开 fork 上传 = 违规 |

所以走这条链路：**私有 Release 存二进制 → 消费侧用 `GITHUB_TOKEN` 下载 → `CLOAKBROWSER_BINARY_PATH` 接管**（`ensureBinary()` 见到该变量会直接返回，完全不联网）。

---

## 文件

| 文件 | 作用 |
|---|---|
| `scripts/mirror-fetch.mjs` | 从官方源下载 v146，校验 Ed25519 签名 + SHA256，落到 `mirror/dist/chromium-v<ver>/` |
| `scripts/mirror-publish.mjs` | 上传到私有仓库 Release（拒绝公开仓库） |
| `scripts/pull-kernel.mjs` | 消费侧：带 token 下载、解压、输出 `CLOAKBROWSER_BINARY_PATH` |
| `scripts/mirror-serve.mjs` | 可选：自建 HTTP 镜像，供 wrapper 直接下载 |
| `.github/workflows/mirror-sync.yml` | 手动触发的一键同步（下载 → 校验 → 发布） |

---

## 快速开始

### 1. 仓库准备（已完成）

**注意：GitHub 不允许把公开仓库的 fork 改成私有**，所以要新建空仓库再 push：

```bash
# 目标仓库：git@github.com:laiyangde/CBrowser.git（已配置为 origin）
# 注意：GitHub 不允许把公开仓库的 fork 改成私有，所以必须是新建的空仓库再 push
git remote rename origin upstream      # 已执行，保留上游以便跟进版本
git remote add origin git@github.com:laiyangde/CBrowser.git
git push -u origin main
```

### 2. 下载并发布

**当前阶段仓库是公开的**，`mirror-publish.mjs` 默认会拒绝对公开仓库上传，联调时需显式加 `--allow-public`（Actions 里勾选 `allow_public`）。确认链路通后请立刻把仓库转为私有，再按私有流程跑。

本机执行（需要一个对目标仓库有 `contents:write` 的 token）：

```bash
export GITHUB_TOKEN=ghp_xxx

node scripts/mirror-fetch.mjs
#   → mirror/dist/chromium-v146.0.7680.177.5/
#     cloakbrowser-linux-x64.tar.gz    ~207 MB
#     cloakbrowser-windows-x64.zip     ~536 MB
#     SHA256SUMS / SHA256SUMS.sig / mirror-manifest.json

node scripts/mirror-publish.mjs \
  --repo laiyangde/CBrowser \
  --tag chromium-v146.0.7680.177.5 \
  --dir mirror/dist/chromium-v146.0.7680.177.5 \
  --allow-public          # ← 仅公开联调阶段需要；转私有后去掉
```

或者把仓库 push 上去后，在 Actions 里手动跑 **Mirror CloakBrowser kernel**，它用仓库自带的 `GITHUB_TOKEN` 发布到本仓库，不用额外配 secret。

常用参数：

- `--manifest-only`：只验签，不下载
- `--platforms linux-x64`：只取 Linux（本地开发够用）
- `--force` / `--dry-run`：重传 / 只打印动作

### 2.5 公开阶段的下载验证

公开仓库下，Release asset 可以匿名直接拉，不需要 token：

```bash
curl -L -o /tmp/k.tar.gz \
  https://github.com/laiyangde/CBrowser/releases/download/chromium-v146.0.7680.177.5/cloakbrowser-linux-x64.tar.gz
tar -tzf /tmp/k.tar.gz | head
```

这一步只能用来确认「资产传上去了、能下、能解压」。转私有后，这个 URL 需要带上 token，改用下面的 `pull-kernel.mjs`。

### 3. 消费侧（anyrouter 的 workflow）

把 `scripts/pull-kernel.mjs` 复制到消费仓库的 `scripts/` 下，然后：

```yaml
    - name: 拉取私有内核
      env:
        MIRROR_REPO: laiyangde/CBrowser
        MIRROR_TOKEN: ${{ secrets.MIRROR_TOKEN }}   # 只需对该私有仓库有读权限
      run: |
        node scripts/pull-kernel.mjs \
          --platform linux-x64 \
          --out .cloak \
          --github-env
```

`--github-env` 会把 `CLOAKBROWSER_BINARY_PATH` 写进 `$GITHUB_ENV`，后续 `npm start` 的进程直接可见。

Windows 版把 `--platform` 换成 `windows-x64`（内部会自动用 `Expand-Archive` 解 zip）。

**`MIRROR_TOKEN` 是什么**：不是 GitHub 的内置变量，只是本脚本约定的环境变量名，值是**一个有读权限的 GitHub token**。因为私有 Release 的 asset 不能匿名下载，`pull-kernel.mjs` 就用它去调 API。

创建方式（fine-grained PAT，最小权限）：

1. GitHub → Settings → Developer settings → **Personal access tokens → Fine-grained tokens** → Generate new token
2. **Repository access** → Only select repositories → 只勾 `laiyangde/CBrowser`
3. **Permissions → Repository permissions → Contents: Read-only**（其余全不勾；Metadata 会自动带上读权限）
4. 生成后立刻存进消费仓库：Settings → Secrets and variables → Actions → New repository secret，Name 填 `MIRROR_TOKEN`

注意：

- 消费仓库的 `GITHUB_TOKEN` **不能**用来读另一个私有仓库，它只对当前仓库有效，所以跨仓库必须单独建 PAT。
- 如果消费仓库**就是**镜像仓库本身，可以不用 PAT，直接用 `${{ secrets.GITHUB_TOKEN }}`，并在 job 上声明 `permissions: contents: read`。
- PAT 有有效期，建议 90 天并记进日历轮换；过期表现为 `HTTP 401`。
- 日志里 GitHub 会自动打码 secret，但别在脚本里 `echo` 它。

### 4. 可选：自建 HTTP 镜像

不想每次走 API，就在内网/对象存储部署一份：

```bash
node scripts/mirror-serve.mjs --dir mirror/dist --token <至少16位随机串> --port 8787

# 消费侧
CLOAKBROWSER_DOWNLOAD_URL=http://<host>:8787/<token>
```

这条路 `SKIP_CHECKSUM` **不用设**：`mirror-fetch` 已经把官方 `SHA256SUMS` 一起放进目录，wrapper 在自定义源上会照常比对 SHA256。

---

## workflow 里要注意的

1. **系统依赖**：删掉 `npx playwright install chromium` 后，`--with-deps` 装的 libnss3 等也没了，要单独跑 `npx playwright install-deps chromium`，否则 chrome 起不来。
2. **Linux 字体**：`fonts-noto-color-emoji`、`fonts-wqy-zenhei` 必装，否则 Windows persona 的 canvas 指纹对不上。
3. **缓存**：把 `.cloak/` 用 `actions/cache` 缓存，key 用镜像 tag，避免每次跑都拉 207MB。
4. **别让它自己更新**：设 `CLOAKBROWSER_AUTO_UPDATE=false`，否则 wrapper 仍会后台回连检查版本。

---

## 合规边界

- **目标状态是私有仓库**。`mirror-publish.mjs` 会先查 `private` 字段，公开仓库默认拒绝；当前 `laiyangde/CBrowser` 仍为公开，属于临时联调，用完请立刻转私有。
- 转私有：仓库 `Settings → General → Danger Zone → Change visibility → Make private`。转完后记得删除本地/CI 里带 `--allow-public` 的命令。
- 二进制**不修改、不重新打包**，只做原样搬运。
- 不要把 token、下载 URL 写进仓库或日志。
- 这是按 `BINARY-LICENSE.md` 的「内部基础设施保存未修改副本」条款做的；公开托管相当于向第三方再分发，与条款冲突。如果要在团队/多项目间共享，建议先发邮件到 `info@cloakbrowser.dev` 拿书面确认。

---

## FAQ

**占 GitHub 配额吗？**
Release asset 单文件上限 2 GiB、单个 release 最多 1000 个资产，官方文档明确「总量和带宽不设限」。它也不计入 Packages/Actions 的存储额度（那 500MB 是 Packages 和 Actions artifacts 的）。

**为什么不直接把 `CLOAKBROWSER_DOWNLOAD_URL` 指向私有 Release？**
asset 下载需要鉴权，而 wrapper 不发鉴权头；且 302 到 S3 后 header 语义还会变。所以「先下载、再喂路径」是唯一稳的做法。

**能提交进 git 吗？**
不能。单文件 100MB 硬限制，而且仓库会瞬间膨胀到 700MB+，`.gitignore` 已排除 `mirror/dist/`。

**上游以后删了 v146 怎么办？**
镜像里已有副本，与你无关；再配合 `CLOAKBROWSER_VERSION=146.0.7680.177.5` 锁定版本即可。
