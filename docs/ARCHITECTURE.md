# 哈基搬运工 · AGY Porter — 架构与核心契约（v0.3.2）

## 1. 定位与边界

- **一句话定位**：面向个人图书馆门户的全网素材自动化「下载 → 校验 → 元数据索引 → 归档入库」执行中枢。
- **双层解耦**：
  - **哈基信使（`agy-pulse`）**：轻量、只读、零 Token 情报雷达，负责发现上新与展示消息流。
  - **哈基搬运工（`agy-porter`）**：独立执行层，负责限速拉取、最高画质封装、多盘存量认领防重下与个人图书馆规范落盘。
- **代码与数据彻底分离**：
  - 插件源码仓库完全通用脱敏，不写死个人盘符、目录名或凭据。
  - 个人配置、目标库映射、登录态凭据、去重账本与临时暂存区全部存储在独立数据目录 `~/.agy-porter/`（支持 `AGY_PORTER_HOME` 环境变量覆盖，可由 `agy-pocket` 统一加密同步）。

## 2. 执行架构（路线 A：插件壳 + 可脱壳无头 Worker）

- **MCP Server + 侧边栏面板（`scripts/mcp-server.mjs` + `ui/porter.html`）**：
  - 浏览任务队列（待放行 / 排队与搬运中 / 已入库 / 失败核补）、粘贴链接/合集入队、执行多盘存量认领、审批半自动任务、管理订阅源与落盘目录映射。
- **独立可脱壳无头 Worker（`scripts/worker.mjs`）**：
  - 可脱离 Antigravity 单独运行（`npm run worker:once` 单轮清空或 `npm run worker` 后台守护轮询），关闭 IDE 也不中断大文件下载或长系列慢速搬运。
  - 面板、MCP 与独立 Worker 通过原子目录锁 `.agy-porter.lock/` 共享 `~/.agy-porter/` 账本，杜绝并发抢写。
- **通用三阶段静默防下架定时流水线（`lib/pipeline.mjs` + `scripts/pipeline.mjs`）**：
  - 读取外置 `<dataDir>/pipeline.json`，以全子进程 `windowsHide: true` 与剥离 `ANTIGRAVITY_*` 洁净环境按序串联「Step 1 信使巡检（异常容错不阻断）→ Step 2 零成本待办探测与条件搬运 → Step 3 仅在 `archivedCount > 0` 时触发外置 `postArchiveCommand`」；
  - 内置原子文件互斥锁 `<dataDir>/locks/auto-archive.lock`（活跃持锁安全跳过、死 PID / 超龄 3 小时 stale lock 自动原子回收）与 `1 MiB × 3` 滚动脱敏日志 `<dataDir>/logs/auto-archive.log`。

## 3. 四大核心契约

### 3.1 统一任务状态机

`pending` → `[awaiting_approval]` → `downloading` → `verifying` → `archiving` → `done` / `failed`（以及用户主动取消的 `cancelled`）。

- 每条任务强制携带规范化 `dedupeKey`（例如 `bilibili:video:BV184DQBWEFh` 或含分 P 的 `bilibili:video:BV184DQBWEFh:p2`），跨「排队中 / 已完成 / 存量已认领」全局强去重。

### 3.2 多盘存量认领（Adopt Existing）与防重下

- `config.scanRoots` + `config.writeRoot` + `config.fallbackWriteRoots`：支持多盘历史库与溢流备用盘统一纳入防重下只读认领（自动去重合并）。
- `config.minFreeSpaceGb`（默认 `50` GB，`0` 关闭单盘溢流阈值检查）、`config.allDisksLowThresholdGb`（默认 `null`，未设时跟随 `minFreeSpaceGb`，显式设 `0` 可单独关闭全盘预警）与 `config.fallbackWriteRoots`（默认 `[]`）：提供批次执行前预检、单任务下载前预检与入库移入前复检多道安全门禁。主盘余量不足时自动按序溢流至首个满足 `freeBytes >= minFreeSpaceBytes + artifactBytes` 的备用根并镜像相同子目录结构；当**全部配置写入盘**均低于预警阈值（`allDisksLow: true`）时，**立即安全暂停本批下载（严禁写入、严禁把排队任务标为永久 `failed`，安全保留在 `pending` 待恢复态，入库复检阶段同时保留 `staging/` 产物）**，通过 `lib/pulse-bridge.mjs` 向 `agy-pulse` 投递高可读性「全盘存储余量告急，请新增硬盘」告警，并将冷却态持久化于 `<dataDir>/disk-alert-state.json`（默认 24 小时内同状态不重复刷屏；当后续任意一块写入盘空间恢复高于阈值时自动清除告警冷却态）。
- `lib/adopt.mjs` 以**严格只读**方式递归扫描，从文件名提取 `BVID`（及可选 `CID`、是否带同名 `.xml` 弹幕）登记进 `adopted.json`，**绝不移动、重命名或修改任何老文件**。
- 新追更或补缺集时同时核查 `adopted.json` 与 `jobs.json`，实现：
  - `new-only`：仅搬运存量之后的新增内容；
  - `fill-missing`：精准补全系列中缺失的集数，跳过已存在项。

### 3.3 可插拔站点适配器契约（Adapter Interface）

`lib/adapters/index.mjs` 注册所有站点适配器，每个适配器统一实现：

- `id` / `displayName` / `mediaType`
- `canHandle(input)`
- `expand(source, ctx)`：将单条链接、合集、列表或 UP 主关键词规则展开为标准化待搬条目
- `fetch(job, stagingDir, ctx)`：调用底层工具拉取资源至 `stagingDir`
- `verify(job, stagingDir, ctx)`：校验产出主文件非空、封装完整并提取实际质量元数据

**V1 首发适配器：`bilibili`**
- **主力引擎**：本机 `BBDown`（强制优先拉取最高可用画质——严禁设置 4K 60fps 硬上限，原生支持 8K / 杜比视界 / HDR / Hi-Res / 同名 `.xml` 弹幕；v0.2.0 默认携带 `--force-replace-host false --allow-pcdn` 抗 CDN 403、自动过滤与 `.xml` 同名的弹幕 `.ass` 并兼容 Windows UTF-8/GBK 双解码）；
- **兜底引擎**：`yt-dlp` + `ffmpeg`；
- **支持源形态**：单视频 `BV`、公开收藏夹 `fav`、UP 主合集 `season`、旧版视频列表 `series`、以及 `up-keyword`（UP 主投稿 + 标题关键词过滤）。

### 3.4 扁平落盘与个人图书馆索引契约

- 默认沿用清爽的**同系列扁平单目录**风格：
  - `<writeRoot>/<targetSubdir>/<可选序号><标题>.<BVID>.<CID>.mp4`
  - 同名 `<可选序号><标题>.<BVID>.<CID>.xml` 弹幕紧贴主视频并排。
- 结构化元数据（含 `schemaVersion`、`mediaType`、`sourcePlatform`、`sourceId`、`bvid`、`cid`、`title`、`creator`、`series`、`publishedAt`、`fetchedAt`、`quality`、`files`、`sha256`）集中写入 `~/.agy-porter/indexes/<seriesKey>.json`（可选同步写系列目录内单文件 `.porter-index.json`），避免每集散落过多零碎副文件。
- 所有下载先落在 `~/.agy-porter/staging/<jobId>/`，经校验通过后再原子移入目标库，绝不在正式库残留 `.part` 半残文件。

### 3.5 与哈基信使（`agy-pulse v0.5.1+`）双向零侵入协议、三路分拣与自动静默已读契约

- **信使 → 搬运工（`~/.agy-porter/inbox/<jobReqId>.json`）**：
  - **单期派单（`triageRoute: "single_download"` 或 `"series_upgrade"`）**：`drainInboxRequests` 校验并干净保留 `input`、`bvid`、`dedupeKey`、`sourceUrl`、`targetSubdir`（单期默认 `B站 - 我的收藏夹`，连载首期为 `B站 - up主合集/<UP主>/<合集名>`）、`series`、`creator`、`title`、`autoApprove`、`origin`、`pulseMessageId`、`pulseDedupeKey`、`pulseSourceId`、`triageRoute`、`seasonId`、`seasonTitle`、`ownerMid`，并贯穿 `jobs.json`（含 `retryFailedJobs` 重试保留）、`processNextJob` 与 `runQueueBatch` 批次摘要直达回执提交阶段；严防 `targetSubdir` 路径穿越（含 `..`、绝对路径、盘符、UNC 或控制字符的派单一律改名 `.invalid` 拦截隔离）。
  - **合集历史全集回补派单（`kind: "season"`, `backfillHistory: true`, `origin: "agy-pulse:series-upgrade"`）**：`consumeInbox` 识别后绝不静默丢弃或直接按单视频 URL 报错失败，亦不绕过门禁触发失控全集下载；统一落盘为 `status: "awaiting_approval"`、`mediaType: "collection"`、`kind: "season"`、`backfillHistory: true`（含 `seasonId`、`ownerMid`、`seasonTitle`、`targetSubdir`）的结构化合集待办任务。用户显式放行后，由 `processNextJob` 拦截并安全调用 `adapter.expand` 按本地存量账本去重拆单为缺集单视频任务，绝不把合集 URL 误喂给 `BBDown`。
- **搬运工 → 信使（零源码耦合、单锁原子三连销账，`receiptVersion: 2`）**：
  - 遵循聚合不刷屏原则，在复用 `<pulseDataDir>/.write-locks/` 票据锁的单次临界区内完成：读 `config.json`（`collectors.bilibili.autoReadOnPorterSuccess`，缺失默认 `true`，仅显式 `=== false` 回退旧行为）→ 读 `messages.jsonl` → 执行三连销账 → 追加新回执 → 同目录临时文件 + `fsyncSync` + Windows 重试 `renameSync` 原子替换 `messages.jsonl` → 同步刷新 `unread-summary.json`。
  - 仅当开关开启、非告警/非审批回执（排除 `porter:all-disks-low:` / `porter:approval:` / `porter:season-backfill:`）且 `succeededItems.length > 0 && failedCount === 0 && awaitingApprovalCount === 0`（含备用盘溢流成功）时，新回执直标 `read: true`；同时按 `pulseMessageId > pulseDedupeKey > bvid/sourceUrl` 精准销账对应 B 站源消息（严禁误伤 `note_only`、`already_tracked_series`、纯送学源、首次 `series_upgrade` 提级交互卡片及 GitHub/RSS/折扣雷达/本地仓库/Gmail 等非搬运消息），并跨批次累计追踪 `resolvedFailedKeys`，仅当旧失败回执全部失败项均证明入库成功后才整条标为 `read: true` 并记 `reconciledAt`。
  - 含失败、待审批、全盘余量告警（按 `disk-alert-state.json` 默认 24h 节流冷却）或开关关闭时，回执固定 `read: false` 强提醒（支持全链路透传 `pulseDataDir` 隔离防串台）。
- **单轮结构化摘要（`scripts/worker.mjs --once [--json]`）**：单轮退出时稳定输出结构化 JSON（含 `processed` / `succeeded` / `failed` / `awaitingApproval` / `archivedCount` / `usedFallbackCount` / `archivedPaths` / `paused` / `pausedReason` / `allDisksLow` / `diskAlert` / `halted` / `haltReason`），全盘余量暂停时返回 `ok: true`、`pausedReason: "all_disks_low"` 且退出码保持 `0`，便于外部定时编排脚本精准决策。

## 4. 刻意暂缓项与预留接口

- **V2 站点适配器槽位**：ArtSee 慢爬与 429 退避、漫画站、`gallery-dl` 通用画廊适配器（直接按 Adapter 接口插入 `lib/adapters/`）。
- **半自动网盘与强风控接管**：已内置 `awaiting_approval` 状态机与 `porter_approve` 接口，后续可挂接「接管浏览器/网盘本地下载目录继续整理入库」。
- **常驻服务壳**：独立无头 `scripts/worker.mjs` 已与 MCP 解耦，后续可零改造挂载 Windows 计划任务或系统服务。
