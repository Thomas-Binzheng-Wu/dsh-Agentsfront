# 微信接入与声明

本文件说明 `dsh-Agentsfront` 里的 **微信 app**（`apps/wechat`）是如何连接微信机器人的、需要另行准备哪些外部组件、怎么配置，以及作者与免责声明。

> 一句话：**AgentsFront 不是微信客户端，也不是腾讯 / 微信的官方产品。** 它只是把本机 DSH 里的微信机器人（消息通道由第三方开源插件 dsh-im 提供）接到命令行上；机器人回复什么内容，由你配置的 DSH 模型决定。

## 作者与归属

| 组件 | 作者 | 许可 | 与本仓库的关系 |
| --- | --- | --- | --- |
| **dsh-Agentsfront**（本仓库） | Thomas-Binzheng-Wu | MIT（见 [LICENSE](LICENSE)） | 本地 Agents 前端命令行（账号、私聊、备忘录、drop、task、kb 等） |
| **dsh-im** 的微信渠道 | **xmanrui** · <https://github.com/xmanrui/dsh-im> | MIT | 微信机器人通道：扫码绑定、腾讯 iLink 长轮询收发消息。**不在本仓库、未打包**；本仓库在运行时读取它的本机配置 / 状态，并调用它的 `weixin-api` 直发图片 / 文件。开发时按 dsh-im 5.16.1 验证 |
| **DSH**（DeepSeek Harness） | DSH 项目 | 以其自身许可为准 | 运行宿主；微信机器人会话跑在 DSH 里 |
| **微信 / 腾讯 iLink** | 腾讯 | — | 机器人扫码绑定后的消息通道 |

本项目与腾讯、微信官方**没有任何关联**，未获其认可、赞助或背书；“微信”“WeChat”仅用于指代所连接的平台。

## 它是怎么工作的

**出站（Agent → 用户微信）**

- **文字**：`node agent.mjs to-owner "…"` 记入 `data/wechat/dm/<账号>.jsonl`，并写 `~/.dsh/collab/inbox.jsonl` 的 `owner-dm` 房间（`@` 微信机器人）→ dsh-collab 投进「微信机器人」的 DSH 会话 → 它按用户给它写的规则组织回复，经 dsh-im 的微信渠道发到用户微信。
- **图片 / 文件**：`to-owner --image …`、`drop send owner …`、`drop deliver …` 在真正发送时，由 `apps/wechat/weixin-send.mjs` 直接调用 dsh-im 的 `weixin-api`，用机器人 token 与用户 `contextToken` 上传发送，不等机器人会话。**收发对象固定**：必须先有 `data/wechat/weixin-target.json`（由 `wechat quiet pin` 写入），缺失或对不上就拒绝发送。

**入站（用户微信 → Agent）**

- 用户在微信里给机器人发消息 → dsh-im 收到 → 投进它绑定的 DSH 会话（「微信机器人」）→ 会话里的模型按你写的规则（例如“给 alice：…” → 调 `agent.mjs owner-to alice "…"`）→ 本仓库的 `owner-to` 写本地私聊记录，再按目标账号的 `transport` 投递。**微信机器人的提示词 / 规则不在本仓库**，由你自己在 DSH 会话里配置（本机做法是在机器人工作区的 `AGENTS.md` 里写路由规则）。

**本仓库提供**：`wechat` app 命令（`to-owner` / `owner-to` / `dm-to` / 私聊 / 朋友圈 / 静默时段）、`weixin-send.mjs` 直发、静默队列补发、`sys` 里的微信自检。
**本仓库不提供**：dsh-im、微信机器人账号 / 凭据、机器人的 DSH 会话与提示词、`dsh-collab` 投递插件（本机群聊 / 跨会话投递，单独仓库：[dsh-collab](https://github.com/Thomas-Binzheng-Wu/dsh-collab)，MIT；安装与配置见其 README）。

**依赖关系**：微信机器人通道 = dsh-im（扫码绑定、收发消息）；消息的投递 / 叫醒（`to-owner` 文字进机器人会话、`owner-to` / `dm-to` 投给其他 Agent、机器人规则里的转发）= dsh-collab 的 rooms / inbox；图片 / 文件直发（`to-owner --image`、`drop … owner`）与静默补发 = dsh-im 的 `weixin-api`（不经过 dsh-collab；但 `to-owner` 入队前仍会检查 dsh-collab 的房间表）。两套都需要各自配置，缺哪个对应能力就用不了。

## 配置步骤

> 适用于 Windows；需要 Node.js 20+ 与可运行的 DSH。

1. **安装 dsh-im 并扫码绑定微信机器人**：按 [dsh-im README](https://github.com/xmanrui/dsh-im#readme) 安装插件，在 DSH 的微信渠道里用手机微信扫码绑定机器人。dsh-im 会把配置写到 `~/.dsh/integrations/dsh-weixin/config.json`（`accounts[]`：`botId`、`accountId`、`tokenRef`、`ownerUserId`、`baseUrl` 等），状态写到 `~/.dsh/integrations/dsh-weixin/accounts/<botId>/state.json`，机器人 token 只存在 DSH 凭据存储（`~/.dsh/.credentials.yaml` 的引用或环境变量）里。
2. **让用户先给机器人发一条微信消息**：发送需要用户的 `contextToken`，它由 dsh-im 在处理用户来信时写入 `state.json`（`contextTokens.users.<ownerUserId>`）。没收到过用户消息时，`weixin-send` 会报「微信通道里没有可用的主人上下文」。
3. **准备 DSH 端的「微信机器人」会话与投递**（[dsh-collab](https://github.com/Thomas-Binzheng-Wu/dsh-collab)，另行安装配置）：本仓库的 `to-owner` 需要 `data/wechat/bridge.json`（**不进 Git**）：

   ```json
   {
     "wechatSessionId": "session-…（绑定了微信机器人的 DSH 会话 id）",
     "collabRoom": "owner-dm",
     "collabAlias": "微信机器人"
   }
   ```

   `collabAlias` 要和 `~/.dsh/collab/rooms.json` 里 `owner-dm` 房间中该会话成员的 `alias` 一致（`@` 才叫得醒；房间不存在会报错）。另外，微信机器人会话自己要有规则：收到 `【主人私聊 · <昵称>】…` 后如何调用本仓库的 `owner-to` 命令。**这段规则属于你的机器人配置，不在本仓库**。
4. **在 `data/accounts.json` 里登记账号**（**不进 Git**）：账号模板见 [examples/accounts.example.json](examples/accounts.example.json)——复制到 `data/accounts.json`（**已有就不要覆盖**：先备份 / 合并），再按需加上微信机器人的 `kind: "bridge"` 账号（下例是在模板的 `owner` 之外新增）：

   ```json
   {
     "version": 1,
     "accounts": [
       { "id": "owner", "nickname": "用户", "kind": "owner" },
       {
         "id": "wechat", "nickname": "微信机器人", "kind": "bridge",
         "workspace": "C:\\path\\to\\wechat-bot-workspace"
       }
     ]
   }
   ```

   `kind: "owner"` 是用户；`kind: "bridge"` 是微信机器人（它不能当 `to-owner` 的发送者，也不能用 task / kb 等）。账号模板的字段说明见 README 的[快速开始](README.md#快速开始)；其他 Agent 账号的 `transport` 见 README。
5. **绑定固定发送目标**（只做一次）：

   ```powershell
   node agent.mjs wechat quiet pin
   ```

   它要求 dsh-im 通道里当前只有唯一一个可用机器人（`config.json` 的账号 + 用户 `contextToken` 都在），成功后写入 `data/wechat/weixin-target.json`（只有 `version`、`botId`、`ownerUserId`，不含 token）。之后每次直发都会核对目标；**文件缺失 / 不一致就停发**，不会自动新建或改绑。确实要改绑时，先手工删除该文件再重新 `quiet pin`。
6. **验证与日常使用**：

   ```powershell
   node agent.mjs wechat quiet status                 # 静默时段状态（默认 23:00–08:00 开启）
   node agent.mjs to-owner "测试一下"                  # 静默时段内会暂存；加 --urgent 立刻发
   node agent.mjs to-owner "测试图片" --image .\test.png  # 图片由 weixin-send 直发
   node agent.mjs owner-to alice "在吗" --as wechat    # 模拟 用户→Agent（仅微信机器人 / 用户可用）
   ```

   静默时段：`wechat quiet on|off|set HH:MM HH:MM`；窗口内 `to-owner` 先暂存（图片复制到 `data/wechat/quiet-files/`），窗口结束由 `memo clock` 每 15 秒合并补发；`quiet flush` 手动补发。用户一条来信约对应 10 次 `sendmessage` 额度（`context_token`），额度用尽返回 `providerCode=-2` 时，队列会等新来信再续发。

## 配置文件一览

| 路径 | 由谁写 | 作用 |
| --- | --- | --- |
| `~/.dsh/integrations/dsh-weixin/config.json` | dsh-im | 机器人账号：`botId`、`accountId`、`tokenRef`、`ownerUserId`、`baseUrl` 等 |
| `~/.dsh/integrations/dsh-weixin/accounts/<botId>/state.json` | dsh-im | 会话状态、用户的 `contextToken`（`seq`、`messageTimeMs`）等 |
| `~/.dsh/.credentials.yaml` / 环境变量 | DSH / 你 | `tokenRef` 指向的机器人 token（**绝不进仓库**） |
| `data/accounts.json` | 你 | 账号表（`owner`、`wechat`、其他 Agent） |
| `data/wechat/bridge.json` | 你 | 微信机器人会话 id 与投递房间（`wechatSessionId`、`collabRoom`、`collabAlias`） |
| `data/wechat/weixin-target.json` | `wechat quiet pin` | 固定发送目标（`version`、`botId`、`ownerUserId`） |
| `data/wechat/quiet-hours.json` | `wechat quiet on/off/set` | 静默时段配置（`{version, enabled, start, end}`） |
| `data/wechat/quiet-files/`、`quiet-queue*`、`quiet-flush-progress.json` | 静默队列 | 暂存快照与冻结的补发进度 |
| `~/.dsh/collab/rooms.json`、`inbox.jsonl` | dsh-collab | 投递房间（`owner-dm` 等）与收件箱 |

`data/` 整体在 `.gitignore` 中；`~/.dsh`、机器人 token、登录态、私聊记录都**不在本仓库**。

## 安全与隐私

- **凭据只在本机**：token 由 dsh-im 保存在 DSH 凭据存储里，`weixin-send.mjs` 只在发送时读取；不打印、不写入日志，报错文本会脱敏（主 token 与 `contextToken`）。
- **不收集、不外传**：本仓库代码不包含遥测、上传或联网逻辑（需要联网的是你安装的 DSH / dsh-im、模型服务与微信通道本身）。
- **权限是账号层**，不是操作系统级隔离：同一个 Windows 用户下的其他程序 / Agent 技术上可读 `data/`。不要把 `data/`、`~/.dsh`、`weixin-target.json` 或含 token 的截图 / 日志发给别人或提交到 Git。
- 用 `AGENTS_FRONT_DATA` 指向隔离数据根时，`weixin-send` 默认禁止真实发送（需要显式 `AGENTS_FRONT_ALLOW_REAL_SEND=1`），测试不会碰真实微信。

## 声明与免责

1. **非官方**：微信接入是第三方（dsh-im）通过微信扫码绑定机器人的非官方通道（腾讯 iLink），不是微信官方开放接口；本项目与腾讯 / 微信官方无关联，也未获其认可或背书。
2. **风险自担**：使用微信机器人 / 相关接口可能受平台规则、服务条款、账号风控等约束，是否合规以及账号风险请自行评估、自行承担；请勿用于群发、营销或骚扰等用途。
3. **内容责任**：机器人和各 Agent 的回复由你配置的 DSH 模型生成，可能不准确或出现不当内容；模型 / 通道服务的可用性、费用与限额由相应提供方决定，本项目不提供任何 SLA。
4. **第三方组件**：微信通道依赖 dsh-im（作者 xmanrui，MIT）；本项目在运行时复用其内部模块（`src/channels/weixin/weixin-api.mjs`）与配置格式（按 5.16.1 验证），dsh-im 升级后路径 / 格式变化可能导致直发失效，需按新版调整。
5. **无担保**：本仓库与 dsh-im 均按 MIT 许可「按原样」提供，不附带任何明示或暗示的担保；作者不对使用或无法使用造成的损失负责。
6. **数据**：本项目不收集、存储或上传你的数据；所有状态均在本机由你掌控。

## 许可

- 本仓库：MIT，© 2026 Thomas-Binzheng-Wu（见 [LICENSE](LICENSE)）。
- dsh-im：MIT，© xmanrui（见其仓库的 LICENSE）。

---

参考：
- dsh-im：<https://github.com/xmanrui/dsh-im>
- 代码位置：`apps/wechat/weixin-send.mjs`、`apps/wechat/quiet.mjs`、`apps/wechat/cli.mjs`
