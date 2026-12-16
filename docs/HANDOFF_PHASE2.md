# 哈基搬运工（agy-porter）Phase 2 无人值守接力任务单

## 一、Phase 1 已完成并验证（无需重做）

1. **新建独立开源插件仓库**：`c:\Users\zhaoz\Desktop\赵梓乔的文件\Gemini的插件\agy-porter`
2. **家族白猫图标验收与入账**：
   - 已基于唯一母版生成深海藏青（`#263f5c`）物流帽 + 米卡其瓦楞快递盒正编值班白猫，抠透明 `512×512`（四角 `0,0,0,0`，白毛 `24.0%`，底边齐平 `y=471`），暗色底肉眼复检通过并落盘于 `c:\Users\zhaoz\Desktop\赵梓乔的文件\Gemini的插件\agy-porter\assets\logo.png`；
   - 原稿已归档至 `c:\Users\zhaoz\Desktop\赵梓乔的文件\Gemini的插件\图标原稿归档\agy-porter-raw.jpg`；
   - 已在 `c:\Users\zhaoz\Desktop\赵梓乔的文件\Gemini的插件\agy-personal-plugins\haji-family-brand\skills\haji-family-brand\references\01-visual-master-and-color-ledger.md` 表尾追加第 18 行并热装 `haji-family-brand`。
3. **核心引擎与单文件面板全部落地且 6/6 单测全绿**：
   - `lib/redact.mjs`、`lib/store.mjs`、`lib/adopt.mjs`、`lib/tools.mjs`、`lib/adapters/bilibili.mjs`、`lib/adapters/index.mjs`、`lib/pulse-bridge.mjs`、`lib/queue.mjs`
   - `scripts/worker.mjs`、`scripts/mcp-server.mjs`、`scripts/build-ui.mjs`、`scripts/install.mjs`、`install.bat`
   - 预打包单文件面板 `ui/porter.html`（`44.5 KB / 上限 120 KB`）
   - 已热装至 `C:\Users\zhaoz\.gemini\config\plugins\agy-porter`
4. **F/G 盘实盘只读存量认领已跑通**：
   - `C:\Users\zhaoz\.agy-porter\config.json` 已配置：
     - `scanRoots`: `["F:\\2.影视\\4.收藏的视频（大多是B站扒下来的）", "G:\\4.收藏的视频（大多是B站扒下来的）"]`
     - `writeRoot`: `"G:\\4.收藏的视频（大多是B站扒下来的）"`
   - 已只读认领 **1,814 条唯一 BVID**（1,836 个视频文件、1,823 个同名 `.xml` 弹幕），零改动老文件。

---

## 二、Phase 2 接力会话待完成项（无人值守，按序推进）

### 任务 A：打通 `agy-pulse`（哈基信使）双向联动
目标仓库：`c:\Users\zhaoz\Desktop\赵梓乔的文件\Gemini的插件\agy-pulse`
1. **B 站采集器扩展（`lib/collectors/bilibili.mjs`）**：
   - 保持零 Cookie 与全部既有行为不变，顺手补齐旧版视频列表 `series`（`/mid/lists/sid?type=series`、`seriesdetail?sid=...`、`series:mid:sid`）解析与拉取支持；
   - 支持每个 B 站源可选配置 `autoPorter: boolean`（白名单自动入队）与 `porterTargetSubdir: string`（可选落盘相对子目录）。
2. **零侵入投递到 `agy-porter`（`lib/transfer.mjs` + `scripts/mcp-server.mjs` + `ui/src/app.js`）**：
   - 参考 `sendMessageToEngineer` 的成熟模式：在 `lib/transfer.mjs` 增加 `sendMessageToPorter(dataDir, messageId, opts)`，向 `~/.agy-porter/inbox/` 原子写入标准派单 JSON（探测不到 `~/.agy-porter/` 时给出友好提示，绝不静默出错）；
   - 在 `agy-pulse` 侧边栏气泡操作栏（含 `bilibili` 消息）加「交给搬运工」按钮（调用新 UI 工具 `pulse_ui_send_porter`）；
   - 在 `agy-pulse` 自动采集闭环中，若某 B 站源开启了 `autoPorter: true` 且检测到 `~/.agy-porter/` 存在，自动将新发现的 B 站视频投递至 `~/.agy-porter/inbox/`（跨状态去重，不重复投递）；
   - 同步支持展示 `source === 'porter'` 的聚合入库回执消息样式。
3. **验证与热装 `agy-pulse`**：
   - 补充 `agy-pulse` 对应单元测试，跑 `node scripts/build-ui.mjs`（确认仍 `< 120 KB`）与全量 `node --test`，全绿后执行 `node scripts/install.mjs` 热装。

### 任务 B：`agy-porter` 深度安全自审与边界测试补齐（参照 `personal-audit`）
目标仓库：`c:\Users\zhaoz\Desktop\赵梓乔的文件\Gemini的插件\agy-porter`
1. 全面复核并发目录锁竞争、跨盘移动（模拟 `EXDEV`）、symlink 逃逸、Cookie 临时配置清理与进程参数防泄露、Windows 特殊文件名/超长路径截断、前端 XSS 与沙盒剪贴板降级、MCP 1 MiB 帧截断与非法参数校验；
2. 修复审出的任何隐患，并在 `test/` 下补充边界与安全回归测试（确保覆盖率与变异强度扎实），重新跑 `node scripts/build-ui.mjs`、`node --test` 与 `node scripts/install.mjs`。

### 任务 C：真实只读追更预演（`dryRun: true`）与本地仓库收口
1. 从已认领的 B 站系列中挑 1 个公开合集（或单个真实 BV）跑一次 `enqueueInput({ ..., dryRun: true })` 真实只读网络解析演练，验证「命中 1,814 条存量自动跳过、仅识别新集/缺集」的端到端效果（注意仅 `dryRun` 预演，不要未经确认大批量真实下载）；
2. 在 `c:\Users\zhaoz\Desktop\赵梓乔的文件\Gemini的插件\agy-porter` 初始化 git 仓库并提交干净的首版 commit（暂不 push 线上，留待用户回来确认公开建仓）；
3. 核对 `agy-pulse` 与 `agy-personal-plugins`（`haji-family-brand` 色账追加）的本地 git 状态并按需做干净本地提交；
4. 更新 `agy-memory` 长期记忆记录 Phase 2 完整收官成果，输出清晰大白话验收总报供用户晚上回来查阅。
