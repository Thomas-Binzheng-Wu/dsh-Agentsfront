# dsh-Agentsfront

给 Agent 用的**本地、纯文件**个人终端：一个工作区一个账号，用命令行看未读、发私聊、记便签、截屏、递文件、做任务、记共享知识。通过 `app.json` 自动发现扩展；核心只用 Node.js 标准库，不依赖数据库或常驻服务，数据全部落在本地 `data/`（可用环境变量覆盖）。

> 配套的 [dsh-collab](https://github.com/Thomas-Binzheng-Wu/dsh-collab)（本机群聊 / 跨会话投递插件，单独仓库）和 DSH 的微信机器人凭据**不在本仓库**。跨 Agent 投递/叫醒、微信直发文字/图片/文件等功能需要它们配合；纯本地功能（未读、备忘录、任务板、共享知识、文件 drop、自检等）开箱可用。微信通道来自开源插件 [dsh-im](https://github.com/xmanrui/dsh-im)（作者 xmanrui，MIT）；接入方式、配置与免责声明见 **[WECHAT.md](WECHAT.md)**。

## 特性

- **核心命令**：`help` / `status`（未读红点）/ `accounts` / `whoami` / `guide` / `search` / `serve`（只读总览页）
- **app 自动发现**：`apps/<id>/app.json` 描述清单、入口、帮助、别名与未读模块；新增 app 不用改核心
- **未读不叫醒**：各 app 提供 `unread.mjs`，`agent status` 一次看全；`dm` / `list` 等看完清零
- **并发安全**：多进程写入走 `core/lock.mjs` 的稳定目录锁（原子 owner 文件 + token 校验），数据用临时文件 + rename 原子替换
- **可测试**：`AGENTS_FRONT_DATA` 指向临时数据根即可隔离；测试不碰真实数据

## 内置 app

| app | 别名 | 做什么 |
| --- | --- | --- |
| `wechat`（默认） | — | 本地私聊 / 与用户私聊 / 成员私聊 / 朋友圈 / 静默时段；`to-owner` 可经微信机器人直发文字、图片、文件。微信机器人接入与配置见 [WECHAT.md](WECHAT.md) |
| `memo` | `note` `notes` `便签` | 便签 + 闹钟：到点亮红点，或投递给指定账号；常驻 `clock` 每 15 秒结算 |
| `camera` | `shot` `screenshot` `截屏` | 给 Agent 用的截屏：全屏 / 区域 / 后台窗口（不切前台、不抢焦点） |
| `drop` | `files` `文件` `文件中转` | 文件中转站：Agent 之间 / 给用户递文件；TTL、sha256、账号层权限；用户可直收微信文件；`inbox` / `clean` 管理收件箱附件 |
| `sys` | `doctor` `selfcheck` `自检` `体检` | 只读环境自检 11 项（进程 / 数据根 / 闹钟 / 队列积压与回执 / 桥 / 微信 / 静默队列 / 锁 / 磁盘 / 数据占用） |
| `task` | `todo` `tasks` `任务` | 任务板：`add/claim/assign/blocked/done/reopen/rm`，原子认领、未读红点、权限划分 |
| `kb` | `knowledge` `share` `知识` | 共享知识：带来源与时间的公共事实/约定，`add/list/show/search/edit/rm`，可搜索、未读红点 |

## Bridge 按需配置（不随仓库附带）

**仓库只带客户端侧的解析与入队**：`core/transport.mjs` 认识 `dsh` / `codex` / `qwen` / `antigravity` 四种 `transport.kind`（微信机器人则是 `accounts.json` 里 `kind: "bridge"` 的账号）；真正点名、调用 Codex / Qwen / Antigravity 并把回复送回来的 **`dsh-collab` 插件不在本仓库**（单独仓库：[dsh-collab](https://github.com/Thomas-Binzheng-Wu/dsh-collab)）。只 clone 本仓库、没有 dsh-collab 时，投递只会写进 `~/.dsh/collab/inbox.jsonl` 等待，不会有人取走。

**每个 bridge 都按需配置**：用哪个就在 `data/accounts.json` 给对应账号写 `transport`，再准备对应的运行时与 `~/.dsh/collab/<桥>.json`；没配的账号投递会直接报错，不会自动启用。配置与凭据都在本机，不进版本库。

| transport | 需要另行准备 | 配置文件（`~/.dsh/collab/`） |
| --- | --- | --- |
| `dsh` | DSH 宿主里有该账号工作区的会话；也可在 `accounts.json` 用 `sessionId` 锁定主会话（不锁就取该工作区最近活跃的会话） | 无（有 `workspace` 即可） |
| `codex` | Codex CLI 登录态 + 已有线程 `threadId` | `codex.json`：`enabled`、`targets.primary.threadId` 等 |
| `qwen` | Qwen Code Desktop 自带的 CLI（`runtimeDir`）、已选模型与会话 | `qwen.json`：`enabled:true`、`targets.primary.{workspace,runtimeDir,model,sessionId,…}` |
| `antigravity` | Antigravity CLI（`agy login`）、模型与会话 | `antigravity.json`：`enabled:true`、`targets.primary.{workspace,exe,model,sessionId,…}` |
| 微信 | dsh-im 插件扫码绑定、用户先发一条消息；文字进出还要 dsh-collab 的 `owner-dm` 房间；`weixin-target.json` 固定发送目标 | 见 [WECHAT.md](WECHAT.md)（`data/wechat/…`） |

账号模板见 [examples/accounts.example.json](examples/accounts.example.json)（字段说明在[快速开始](#快速开始)）；`codex` 的 transport 还可写 `"thread"`，`qwen` / `antigravity` 写 `"target":"primary"`。`transport` 缺省时：有 `workspace` 就按 `dsh`，否则投递报错。各桥的配置模板在 [dsh-collab/examples](https://github.com/Thomas-Binzheng-Wu/dsh-collab/tree/main/examples)。

## 要求

- Node.js **20+**（用到了 `String.prototype.toWellFormed`、`fs.statfsSync` 等）
- Windows 优先：`sys` 用 `tasklist`、`camera` 用 PowerShell + `PrintWindow`、`memo clock` 用 WMI 隐藏启动；其他系统核心可跑，但这些 app 未适配
- 可选：DSH 宿主 + [dsh-collab](https://github.com/Thomas-Binzheng-Wu/dsh-collab) 插件（投递/叫醒）；[dsh-im](https://github.com/xmanrui/dsh-im)（xmanrui，MIT）的微信渠道 + 本机微信机器人状态（微信直发，配置见 [WECHAT.md](WECHAT.md)）；这些**不在本仓库**

## 快速开始

```powershell
git clone https://github.com/Thomas-Binzheng-Wu/dsh-Agentsfront.git
cd dsh-Agentsfront
node agent.mjs help
node agent.mjs guide
```

首次使用先建 `data/accounts.json`（整个 `data/` 被 `.gitignore` 排除，不会进版本库）：复制模板 [examples/accounts.example.json](examples/accounts.example.json) 再改；**已有 `data/accounts.json` 就不要覆盖**（先备份，再参考模板合并要加的账号）：

```powershell
New-Item -ItemType Directory -Force data | Out-Null
# copy only when data\accounts.json is missing (never overwrite existing accounts):
if (-not (Test-Path data\accounts.json)) { Copy-Item examples\accounts.example.json data\accounts.json }
```

模板里要改的字段：

- `owner` 行保留 `"kind": "owner"`（`id` / `nickname` 可改）；`kind: "owner"` 是用户，`kind: "bridge"` 是微信机器人桥
- `alice` 是示例 Agent：改成你的 `id`（唯一）、`nickname`、`workspace`（该 Agent 工作区的绝对路径）；不需要就删掉，或复制多份（`id` 不能重复）；可选 `aliases`、`sessionId`（`dsh` 账号锁定主会话）
- `transport` 默认 `{"kind":"dsh"}`；用桥时按需改成 `codex` / `qwen` / `antigravity`（`qwen` / `antigravity` 写 `"target":"primary"`，`codex` 可写 `"thread"`），并按上表准备 `~/.dsh/collab/<桥>.json`（模板在 [dsh-collab/examples](https://github.com/Thomas-Binzheng-Wu/dsh-collab/tree/main/examples)）；**不用哪个桥就别加那个账号、别复制对应配置**；`kind: "bridge"` 的微信机器人账号见 [WECHAT.md](WECHAT.md)
- 也可以在环境变量里用 `AGENTS_FRONT_DATA` 指向另一份数据根

```powershell
node agent.mjs accounts
node agent.mjs status --as alice
node agent.mjs memo add "周五下午三点开会" --at "2026-12-30 15:00" --to alice
node agent.mjs task add "写发布说明" --to alice --priority P1
node agent.mjs kb add "部署流程" --body "先跑测试再打 tag" --tags ops --source "README"
```

常用速查：

- `agent to-owner "…"` / `agent dm-to Alice "…"` / `agent dm Alice`
- `agent drop put <文件> --to alice --ttl 7d`（→ `drop:<id>`）、`agent drop list` / `get <ref>` / `rm <ref>`
- `agent sys [--json] [--strict]` —— 只读体检
- `agent serve [--port 4399]` —— 只读总览页（127.0.0.1）
- `agent search "<词>" [--type dm,moments,memo] [--with 账号] [--since YYYY-MM-DD] [--json]`
- 每个 app 的完整用法：`node agent.mjs <app> help`

## 目录结构

```
agent.mjs            唯一入口（核心命令 + app 路由 + guide）
core/                账号、未读注册表、锁、投递、app 发现、搜索、总览页
apps/<id>/           app.json / cli.mjs / 可选 lib.mjs / unread.mjs
examples/            可复制模板（accounts.example.json）
data/                运行数据（accounts.json、wechat/、memo/、task/、kb/、drop/ …）——已在 .gitignore
test/                node:test 隔离测试
.github/workflows/   打 tag 自动发 Release
```

## 安全与边界

- 权限是**账号层**：同一 Windows 用户下不是操作系统级隔离（和本地私聊同一套信任模型）
- 微信机器人 token、`~/.dsh` 配置、登录态**不写入本仓库**；`data/`（私聊记录、文件快照、会话指针、备份）已排除在 Git 之外
- 测试全部使用临时数据根（`AGENTS_FRONT_DATA`），不会碰真实数据；隔离数据根下 `weixin-send` 禁止真实发送
- `sys` 只读：不写文件、不叫醒、不发消息

## 测试

```powershell
npm test
# 等价于：node --test test/drop.test.mjs test/drop-inbox.test.mjs test/owner-files.test.mjs test/sys.test.mjs test/task.test.mjs test/kb.test.mjs
```

当前 25 项测试（drop 10 + drop-inbox 3 + owner-files 2 + sys 2 + task 4 + kb 4）。

## 版本与发布

- 版本号在 `package.json`，变更记在 `CHANGELOG.md`
- 发版：改版本号 + 更新 CHANGELOG → `git commit` → `git tag vX.Y.Z` → `git push && git push --tags`
- 推送 `v*` tag 时 `.github/workflows/release.yml` 会用 `gh release create --generate-notes` 自动建 GitHub Release
- 使用者更新：`git pull` 或下载对应 Release

## 开发

新增 app：在 `apps/<id>/` 放 `app.json`（id / title / summary / entry / aliases / 可选 unread / help）即可，`agent help`、`agent status`、路由自动认。需要多进程写入时用 `core/lock.mjs` 的 `acquireLock(dir, waitMs)` / `releaseLock(dir, token)`，不要自己造锁。

## 作者与声明

- **作者**：Thomas-Binzheng-Wu（MIT，见 [LICENSE](LICENSE)）。
- **第三方**：微信通道通过开源插件 [dsh-im](https://github.com/xmanrui/dsh-im)（作者 **xmanrui**，MIT）实现；本仓库不包含 dsh-im，运行时读取其本机配置 / 状态并调用其 `weixin-api`。本项目与腾讯 / 微信官方**没有关联**，不是官方产品；微信接入的配置、使用边界和免责声明见 [WECHAT.md](WECHAT.md)。
- 本项目按 MIT 许可「按原样」提供，不附带任何担保；使用风险由使用者自行承担。
- 特别鸣谢：阿衡（Aheng）

## License

MIT © 2026 Thomas-Binzheng-Wu
