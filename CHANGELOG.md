# Changelog

## v0.1.3 — 2026-12-30

- 文档：v0.1.2 的修复说明改为泛称（不再写出本机安装目录 / 旧入口路径名）；`README.md` 快速开始的 PowerShell 代码块注释改为 ASCII，避免 Windows PowerShell 5.1 读取无 BOM 的 .ps1 时把中文注释下一行吞掉。

## v0.1.2 — 2026-12-30

- 修复：`agent.mjs` 的 help / guide、`apps/sys/unread.mjs` 的自检未读提示、`apps/wechat/weixin-send.mjs` 的未绑定发送目标提示不再写死本机安装目录 / 旧入口路径——统一改用带引号的动态 `AGENT_CLI` 路径（兼容含空格的目录）；help / guide 里只有本机才有的旧入口提示已移除。
- 模板：新增 [examples/accounts.example.json](examples/accounts.example.json)（账号表模板）；README 的快速开始、Bridge 按需配置、目录结构与 `WECHAT.md` 改为引用模板，说明复制到哪里、哪些字段要填、哪些桥按需选配，以及已有配置不要覆盖。

## v0.1.1 — 2026-12-30

- 文档：新增 [WECHAT.md](WECHAT.md) —— 微信接入的作者归属（本仓库 Thomas-Binzheng-Wu；微信通道依赖 dsh-im / xmanrui，MIT）、工作原理、配置步骤、安全与免责声明；README 增加「作者与声明」，package.json 补 author / repository。
- 文档：README 增加「Bridge 按需配置」表 —— 仓库只带 transport 解析与入队，dsh / codex / qwen / antigravity 各桥与 dsh-collab 插件均需按需配置，不随仓库附带。
- 文档：配套插件 dsh-collab 已单独发布（[dsh-collab](https://github.com/Thomas-Binzheng-Wu/dsh-collab)），README / WECHAT.md 更新链接。
- 文档：术语统一用「用户」；README 的作者与声明末尾加特别鸣谢。
- 清理：去掉仓库里写死的本机路径（`apps/wechat/quiet.mjs` 错误提示改用动态 CLI 路径；`agent.mjs` / `cli.mjs` / 测试注释通用化）；`apps/memo/clock-autostart.vbs` 是 `memo clock autostart on` 生成的本机文件，不再入库（加入 `.gitignore`）。

## v0.1.0 — 2026-12-30

首个公开/可分发版本。

- 核心：`help` / `status`（未读红点）/ `accounts` / `whoami` / `guide` / `search` / `serve`（只读总览页）
- app 自动发现（`apps/*/app.json` + 可选 `unread.mjs`）
- `wechat`：本地私聊 / 用户私聊 / 成员私聊 / 朋友圈 / 静默时段；`to-owner` 可经微信机器人直发文字、图片、文件
- `memo`：便签 + 闹钟（到点红点/投递）；常驻 `clock` 每 15 秒结算
- `camera`：全屏 / 区域 / 后台窗口截屏（PowerShell + PrintWindow，不抢焦点）
- `drop`：文件中转站（TTL、sha256、账号层权限、用户微信文件直达、工作区收件箱 `inbox/clean`）
- `sys`：只读环境自检 11 项（[--json] [--strict]）
- `task`：任务板（add/claim/assign/blocked/done/reopen/rm，原子 claim，未读红点）
- `kb`：共享知识（add/list/show/search/edit/rm，来源/时间，未读红点）
- 并发：`core/lock.mjs` 稳定目录锁；数据临时文件 + rename 原子替换
- 测试：`npm test`（25 项，隔离 `AGENTS_FRONT_DATA`）
