# Changelog

All notable changes to `agy-porter` (哈基搬运工 · AGY Porter) are documented in this file.

## [0.3.2] - 2027-01-02

### Fixed
- **配合 `agy-pulse v0.6.1` 方案 C 强化跨信箱与账本安全**：
  - 校验派单附带的 `pulseMailbox` 摘要（16 位规范化路径 SHA-256），异信箱消费时零详情请求、零凭据读取并保留原单，非法摘要隔离为 `.invalid`；无摘要旧单兼容首次消费绑定。
  - 单期下载若识别到所属合集，通过严格白名单校验的 `detectedSeason` 回流给哈基信使补确认卡片（绝不触碰既有老视频原件）。
  - 账本、回执与派单读取统一采用严格 UTF-8 致命解码（`TextDecoder('utf-8', { fatal: true })`），遇非法字节拒写并原样保留原件与 `pendingReceipt` 待修复后补投，消费确认前按原字节哈希复核。
  - 启动 Pulse 子进程时显式剔除 Cookie / SESSDATA / `bili_jct` / `buvid` / `dedeuserid` 等凭据环境变量，并强化分量脱敏。

## [0.3.1] - 2026-12-31

### Added
- **与哈基信使（`agy-pulse v0.5.1+`）入库成功自动静默已读联动（零源码耦合 `receiptVersion: 2`）**：
  - 全链路透传跨插件关联键：`drainInboxRequests` → `consumeInbox` → `enqueueInput` / `enqueueSeasonBackfillJob` → `jobs.json`（含 `retryFailedJobs` 重试自动保留）→ `processNextJob` → `runQueueBatch` 批次摘要一路保留 `pulseMessageId`、`pulseDedupeKey`、`pulseSourceId`、`bvid`、`dedupeKey`、`sourceUrl`、`jobId`、`usedFallbackRoot`、`resolvedWriteRoot`、`errorCode`。
  - 新增独立无耦合销账引擎 `lib/pulse-reconcile.mjs` 并升级 `lib/pulse-bridge.mjs` 的 `pushPulseReceipt`（附 `reconcilePulseReadState`）：
    - 在复用 `<pulseDataDir>/.write-locks/` 票据锁的单次临界区内原子完成：读取 `<pulseDataDir>/config.json`（`collectors.bilibili.autoReadOnPorterSuccess`，缺失默认 `true`，仅显式 `=== false` 回退旧行为）→ 读取 `messages.jsonl` → 执行三连销账 → 追加 `receiptVersion: 2` 聚合回执 → 同目录临时文件 + `fsyncSync` + Windows 重试 `renameSync` 原子替换 `messages.jsonl` → 同步更新 `unread-summary.json`。
    - 全成功入库（`succeededItems.length > 0 && failedCount === 0 && awaitingApprovalCount === 0`，含备用盘溢流成功 `usedFallbackCount > 0`）时，新回执直标 `read: true`；精准销账对应 B 站源消息（按 `pulseMessageId > pulseDedupeKey > bvid/sourceUrl`），严格保护首次合集提级交互卡片（`series_upgrade` + `upgradePrompted: true`）、`note_only`、`already_tracked_series`、纯送学源与所有非搬运渠道（GitHub / RSS / 折扣雷达 / 本地仓库 / Gmail）。
    - 支持跨批次累计追踪 `resolvedFailedKeys`，多失败历史回执仅在全部失败项均证实入库成功后才整条标为 `read: true` 并写入 `reconciledAt`；安全兼容旧版纯文本单失败回执（仅精确 BV/URL 或严格全等标题 `>= 6` 字）。
    - 混合批次、含失败、待审批或告警回执严格保持 `read: false` 强提醒。

### Fixed
- 独立无头 `scripts/worker.mjs`、MCP `porter_run` 与侧边栏手动触发入库时自动复用共享 `post-archive.lock` 触发 `postArchiveCommand`，避免与定时流水线双触发（继承自 `ee98014`）。

## [0.3.0] - 2026-12-28

### Added
- 新增全盘余量总预警线（`allDisksLowThresholdGb`）自动安全暂停（严禁把排队任务标为永久 `failed`，入库复检阶段保留 `staging/` 产物）与 24 小时冷却节流信使告警（空间恢复自动清除冷却态）。
- 完整对接 `agy-pulse v0.5.0` 三路分拣派单（`single_download` / `series_upgrade`）与合集历史全集回补单安全转为 `awaiting_approval` 结构化待办并按存量去重拆单。

## [0.2.1] - 2026-12-26

### Added
- 新增 `lib/naming.mjs` 跨盘自动续号识别（支持 `01.` / `001_` / `01_` / `1.` 等既有目录编号风格，无编号目录零前缀），同时完整保留操作系统允许的原标题符号。

## [0.2.0] - 2026-12-24

### Added
- 新增双道磁盘空间门禁与备用盘自动溢流（`minFreeSpaceGb` + `fallbackWriteRoots`）、全链路 `pulseDataDir` 隔离防串台、`BBDown` 抗 CDN 403 参数优化与同名弹幕 `.ass` 自动过滤，以及通用三阶段静默防下架定时流水线 `lib/pipeline.mjs` / `scripts/pipeline.mjs`。

## [0.1.0] - 2026-12-16

### Added
- 首发哈基搬运工核心引擎、可脱壳无头 Worker、多盘只读存量认领防重下（`adopted.json`）、B 站最高画质无硬上限适配器（`BBDown` 主力 + `yt-dlp` 兜底）、侧边栏控制台 UI 与 MCP Server。
