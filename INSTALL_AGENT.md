# AGY Porter（哈基搬运工）Agent 自安装说明

请按以下步骤在本机克隆、验测并安装 `agy-porter`（仓库已内置预打包 `ui/porter.html`，无需执行 `npm install`）：

1. 克隆仓库到本地目录（如 `~/agy-porter`）并进入该目录；
2. 运行全量单元测试确认环境健康：
   ```bash
   node --test
   ```
3. 执行安装脚本（将插件复制到 `~/.gemini/config/plugins/agy-porter` 并幂等初始化独立数据目录 `~/.agy-porter`）：
   ```bash
   node scripts/install.mjs
   ```
4. 提示用户在 Antigravity 的 Plugins 中启用 `agy-porter`，并在面板「设置」里配置本机存量扫描根目录 `scanRoots` 与新文件写入根目录 `writeRoot`。
