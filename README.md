<div align="center">
  <img src="./assets/logo.png" width="140" alt="哈基搬运工 · AGY Porter" />
  <h1>哈基搬运工 · AGY Porter</h1>
  <p>与哈基信使双层解耦的本地素材自动搬运、多盘存量认领防重下与个人图书馆规范入库执行中枢</p>
  <p>
    <img src="https://img.shields.io/badge/version-v0.3.2-263f5c?style=flat-square" alt="version" />
    <img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="license" />
    <img src="https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square" alt="node" />
    <img src="https://img.shields.io/badge/worker-headless-blue?style=flat-square" alt="headless-worker" />
  </p>
</div>

**哈基搬运工（AGY Porter）** 专注「执行层重活」，与专注只读情报雷达的 **哈基信使（`agy-pulse`）** 双层解耦：信使负责轻量零 Token 盯梢，搬运工负责限速拉取最高画质、存量防重下校验、元数据索引与原子入库。

> 📖 详细上手与排障手册：[docs/GUIDE.md](./docs/GUIDE.md) ｜ 架构与契约设计详文：[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)

## 核心特性

- **路线 A 双入口执行引擎（侧边栏控制台 + 独立可脱壳无头 Worker）**
  - 平时在 Antigravity 侧边栏/分屏面板粘贴链接、审批待放行项、查看进度；
  - 遇到几百集的长系列或需要通宵限速慢爬的任务，可在任意终端启动 `npm run worker`（`scripts/worker.mjs`），关掉 IDE 也不中断、不丢断点。
- **多盘只读存量认领（Adopt Existing）防重下与磁盘余量自动溢流**
  - 支持在 `~/.agy-porter/config.json` 中配置多个只读扫描根目录（`scanRoots`）、主写入根目录（`writeRoot`）、磁盘余量安全阈值（`minFreeSpaceGb`，默认 `50` GB，`0` 表示关闭）与备用溢流根目录列表（`fallbackWriteRoots`）；
  - 严格只读扫描 `scanRoots + writeRoot + fallbackWriteRoots` 本地已有系列目录，按 `BVID / CID` 登记跨状态去重账本，**零改动老文件、绝不重复下载已有视频**，精准支持「仅追新增 / 仅补缺集 / 仅拉最新 N 期」；
  - 内置下载前预检与入库前复检双道空间门禁及**全盘余量总预警线（`allDisksLowThresholdGb` / `minFreeSpaceGb`）**：主盘余量低于阈值时按序自动溢流至首个充足备用目录并镜像子目录结构；全部写入盘均告急时**立即安全暂停本批下载（严禁写入、排队任务安全保留待恢复态不标 failed、复检阶段保留暂存区产物）**，向 `agy-pulse` 推送 **24 小时节流冷却** 的高可读性「全盘存储余量告急，请新增硬盘」告警，并在任意写入盘空间恢复高于阈值后自动清除冷却态。
- **V1 首发 B 站适配器（绝不设 4K 60fps 硬上限）**
  - 主力调度本机 **`BBDown`**（默认拉取最高可用画质，支持 8K / 杜比视界 / HDR / Hi-Res 与同名 `.xml` 弹幕；内置 `--force-replace-host false --allow-pcdn` 抗 CDN 403、同名弹幕 `.ass` 自动去重与 Windows UTF-8/GBK 双解码防乱码），缺失时自动回退 `yt-dlp` + `ffmpeg`；
  - 支持单视频 `BV`、公开收藏夹 `fav`、UP 主合集 `season`、旧版视频列表 `series` 及 `up:<mid>:<keyword>` 关键词筛选；
  - 默认采用清爽的同系列扁平目录（`<标题>.<BVID>.<CID>.mp4` + 同名 `.xml` 弹幕），所有下载先在独立暂存区完成并经 `ffprobe` 校验后再跨盘原子移入目标库；
  - 内置通用「跨盘自动续号」识别（`lib/naming.mjs`）：入库前跨 `scanRoots + writeRoot + fallbackWriteRoots` 只读识别目标系列目录既有序号风格（支持 `01.`、`001_`、`01_`、`1.` 等），无编号目录严格维持零前缀，且完整保留操作系统允许的原有标题符号。
- **与哈基信使（`agy-pulse v0.5.1+`）零侵入双向联动、三路分拣消费与入库自动静默已读**
  - 完整消费 `~/.agy-porter/inbox/` 派单（支持单期 `single_download`、连载首期 `series_upgrade` 保留完整 `triageRoute` / `seasonId` / `seasonTitle` / `ownerMid` / `pulseMessageId` / `pulseDedupeKey` / `pulseSourceId` 元数据，以及 `kind: "season"` + `backfillHistory: true` 合集历史全集回补单安全转为 `awaiting_approval` 结构化待办任务防失控下载）；严防 `targetSubdir` 路径穿越（`..` 等非法段拦截隔离）；
  - 整批完工、主盘溢流、全盘余量告急自动暂停（24h 节流防刷屏）或出现需人工放行阻塞时，通过单锁原子写回推 `receiptVersion: 2` 聚合回执到 `~/.agy-pulse/`（支持全链路透传 `pulseDataDir` 隔离防串台）；遵循信使 `collectors.bilibili.autoReadOnPorterSuccess`（缺省开启）在全成功入库（含备用盘溢流成功）时自动静默三连销账（对应 B 站源消息 + 历史已完全恢复的失败回执 + 本次新回执均置 `read: true` 并同步刷新 `unread-summary.json`），同时严格保护失败项、待放行项、告警回执、首次合集提级交互卡片与非搬运渠道消息。

## 数据隔离与安全边界

- 插件程序目录：`~/.gemini/config/plugins/agy-porter/`
- 独立数据目录（支持 `AGY_PORTER_HOME` 覆盖）：`~/.agy-porter/`
  - `config.json`：非敏感目录映射、限速与追更源清单
  - `secrets.json`（`0o600`）：可选本机登录态凭据，绝不写入命令行参数、日志或元数据索引
  - `jobs.json` / `adopted.json` / `state.json` / `disk-alert-state.json`：带目录锁的任务队列、存量去重账本、Worker 状态与全盘余量 24h 告警冷却态
  - `pipeline.json` / `locks/` / `logs/`：可选的定时防下架流水线外置配置、并发互斥锁与自动轮转脱敏日志
  - `staging/` / `inbox/` / `indexes/`：下载暂存区、外部派单收件箱与面向个人图书馆门户的集中元数据索引

## 安装与开发

- **Windows 双击安装**：双击根目录 **`install.bat`**（自动复用 Antigravity 内置 `agy-node`，免单独装 Node.js）。
- **命令行安装与测试**：

```bash
node --test
node scripts/install.mjs
```

- **启动独立可脱壳无头 Worker**：

```bash
# 单轮清空当前排队任务（末尾输出 PORTER_SUMMARY_JSON 结构化摘要）
npm run worker:once

# 纯 JSON 模式单轮运行（适合外部定时脚本零猜测解析）
node scripts/worker.mjs --once --json

# 持续后台轮询消费信使派单与队列
npm run worker
```

- **无人值守定时防下架流水线（脱离 IDE 运行）**：

  `scripts/pipeline.mjs` 提供通用的三阶段条件串联编排（`信使巡检 → 条件搬运 → 可选归档后钩子`），全部读取外置 `<dataDir>/pipeline.json` 配置，内置原子防重入锁（含 stale lock 回收）、`1 MiB` 滚动脱敏日志与全子进程 `windowsHide: true`：

```bash
# 读取 ~/.agy-porter/pipeline.json 执行一轮条件串联
node scripts/pipeline.mjs --json

# 调试或手工全链路核验（强制执行搬运与已配置的后处理钩子）
node scripts/pipeline.mjs --config /path/to/pipeline.json --force-porter --force-post-archive --json
```

  `pipeline.json` 可选字段：`nodePath`、`pulsePollScript`、`porterWorkerScript`、`postArchiveCommand`（开源默认留空，仅在有新视频入库 `archivedCount > 0` 时触发）、`timeouts`、`lock` 与 `log`。Windows 计划任务建议配合 `wscript.exe //B //Nologo` 无窗 VBS 包装启动以彻底避免黑框弹窗。

## 架构留门与刻意暂缓项

- **已预留可插拔槽位**：`lib/adapters/index.mjs` 已定义统一 Adapter 契约，V2 可无缝插拔 ArtSee 慢爬、漫画站、`gallery-dl` 通用画廊及网盘半自动接管。
- **刻意暂缓**：暂不内置强反爬绕过或自动验证码识别，遇需登录/风控源统一停在 `awaiting_approval` 等待用户放行。

## 🐱 哈基开源插件家族与联动

<div align="center">
  <a href="https://github.com/cishengfu/haji-agy-family">
    <img src="https://raw.githubusercontent.com/cishengfu/haji-agy-family/main/showcase/haji-family-showcase.gif" alt="哈基家族 Antigravity 开源七件套全家福宣传动图" width="760" />
  </a>
  <p>
    🎬 <a href="https://github.com/cishengfu/haji-agy-family">查看哈基家族主页、1080p 高清宣传片（MP4）与统一 DESIGN.md 设计规范 →</a>
  </p>
</div>

七款插件全部采用「毛绒简笔白猫」视觉与独立数据目录，**零侵入可单独安装**，组合使用时按需自动联动：

| 插件 | 仓库 | 核心定位 | 家族联动亮点 |
| :--- | :--- | :--- | :--- |
| **哈基秘书** | [`agy-memory`](https://github.com/cishengfu/agy-memory) | 跨工作区长期记忆、主题 `[[双链]]`、L3 原话双册归档与清醒梦体检 | 记忆核心中枢：与随笔条件联动防走歪，为信使直聊提供只读摘要，被随身哈基米全量加密带走 |
| **随身哈基米** | [`agy-pocket`](https://github.com/cishengfu/agy-pocket) | U 盘 AES-256-GCM 加密随身包、永久换机与借机零残留清痕还原 | 统一打包同步全家族插件、记忆库、随笔本、信使、哨兵与搬运工账本（强排凭据与暂存区），支持借机增量归巢合并 |
| **哈基随笔** | [`agy-scratchpad`](https://github.com/cishengfu/agy-scratchpad) | 零 Hook 侧边栏双栏 Markdown 暂存本与影子置顶常驻小抄 | 与哈基秘书条件性双写并只读探测墓碑自动清理，接收哈基信使一键转存情报 |
| **哈基信使** | [`agy-pulse`](https://github.com/cishengfu/agy-pulse) | 零 Token 多源主动巡检（GitHub/RSS/B站收藏夹·合集·视频列表/本地Git/Gmail入箱）、永久侧边栏消息流与双模对话 | 消息流不占主会话上下文；支持白名单 `autoPorter` 自动入队与气泡一键交给搬运工 |
| **哈基哨兵** | [`agy-ctx-guard`](https://github.com/cishengfu/agy-ctx-guard) | 独立左侧栏哨戒控制台：黄金舒适区水位、只读 SQLite 多会话收件箱、客观交付回执与插件开销审计 | 高水位时自动探测本机是否安装哈基秘书，已安装时跳过冗余交接提示，直接无缝新开会话交接 |
| **哈基的远视主义** | [`farsight`](https://github.com/cishengfu/farsight) | 轻量全局架构协作规则：先看终局、顺手留门、复核旧上限与排查必溯源全链路 | 配合哈基秘书沉淀架构决定，用哈基随笔承接显式标出的「暂缓项与预留门」 |
| **哈基搬运工（当前项目）** | [`agy-porter`](https://github.com/cishengfu/agy-porter) | 与哈基信使双层解耦的本地素材搬运、多盘只读存量认领防重下与个人图书馆入库执行中枢 | 接收哈基信使派单并回推批量完工摘要；支持独立无头 Worker、B 站最高画质无硬上限与跨盘原子落盘 |

## License

[MIT](./LICENSE)
