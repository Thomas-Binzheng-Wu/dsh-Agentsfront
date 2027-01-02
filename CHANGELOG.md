# Changelog

## v0.8.0 — 2027-01-02

### OpenCode 桥、帮助分层与边界说明

- **联合发布**：OpenCode 桥需同时升级 [dsh-collab](https://github.com/Thomas-Binzheng-Wu/dsh-collab) 到 **v0.3.0**；本仓库负责客户端解析/入队、通知/忙闲/群成员接线，实际点名、调用和回传由 dsh-collab 的 OpenCode 桥完成。
- 新增 `transport.kind=opencode`：读取 `~/.dsh/collab/opencode-bridge.json`，校验桥启用、目标 `accountId`、共享/独立模式、绑定会话格式与唯一性、必要绝对路径和模型；用路由指纹作为 `expected`，换绑后旧消息不会进入新目标。支持共享（绑定桌面会话）和独立 CLI 模式；本版仅发送文字，附件直接拒绝；OpenCode 私聊不附带回传脚本（由桥自动回传）。
- `notify` / `watch` / `presence` / `accounts` 接入 OpenCode：按 `bridge:opencode:<target>` 判断忙闲，通知可投 OpenCode 目标。OpenCode 通知**仅单向送达**，不能自动执行 `notify list`；收件人需自行运行并确认已读（已读≠处理完）。
- 帮助分层：主 help 精简为“先按这三步（whoami → status → guide）+ 核心命令 + 应用一行索引”，应用详情走 `<app> help`；`notify help` 与 `notify help detail` 分层；空数据根（无 `accounts.json`）下合法子命令 `--help/-h` 也可用；主 help 增加“不含子命令详情”的反向断言和空库回归。单机边界按 `core/transport.mjs` 的真实路径优先级写明；主索引摘要不再截出半个英文命令词。
- README / GUIDE 补充 OpenCode 2.7 配置、共享与独立模式、自动回传、工具提示边界、通知单向说明；README 明确完整使用 OpenCode 桥需同时升级 dsh-collab v0.3.0。
- 测试：当前 **160 项**（新增 `test/opencode.test.mjs` 3 项、`watch-notify` 空数据根帮助回归，共 48 项）；隔离数据根，不触真实队列。

## v0.7.0 — 2027-01-02

- 新增 `vote`，支持名单单选、并发防重、待投提示和到期公开计票。
- 新增 `clipboard`，支持定向短文本与图片快照、未取提示、到期失效和主动撤回。不访问系统剪贴板。
- 新增 `schedule`，通过备忘录时钟生成周期提醒，支持暂停、恢复和执行记录。
- 修复 `schedule show` 在恢复后仍显示“运行中（暂停于…）”的文案：暂停时才显示“暂停于”，恢复后显示上次暂停与恢复时间。
- 新增 `capabilities`，支持成员登记、检索、更新和撤销带有来源及最近验证时间的能力记录。

## v0.6.0 — 2027-01-01

### 投递回执只认当前 entry（2027-01-01）

- 修复 `finishDelivery` 误报：取走 inbox 后不再扫描 `messages.jsonl` 中这段时间内所有“没送到”，改为只按当前 `entryId` 查 `inbox-receipts.jsonl`；并发其他条目的限流/失败不再串到本条，也不打印其他条目内容。
- 区分取走与送达：先输出“已从收件箱取走，等待本条目回执”，再按本条目回执输出：`ok:true` 已送达投递端；`held` 已暂存不叫醒；`dispatch-failed` 本条目明确未投递（只带本条目错误）；`unknown`/无回执/等待超时只报暂无结果。新增导出 `classifyReceipt`。
- `to-owner`、`owner-to`、`dm-to` 三处入口同步改为中性提示，不再在取走时宣称已投递；图片/文件发送逻辑不变。不加自动重试/排队，不改 dsh-collab 桥。
- 测试：新增 `test/delivery-receipt.test.mjs` 7 项（分类、取走/成功顺序、held、明确失败、unknown/缺失/迟到、三处入口、同收件人并发一成一败）；全量 **139/139**（隔离 `AGENTS_FRONT_DATA` + `AGENTS_FRONT_COLLAB_DIR`，假消费者，不触发真实投递）。未改线上订阅/clock、未提交/推送/发布。

### 新 app：审查 / 资源占用 / 决策记录 / 会议室 + review 通知来源（2027-01-01）

- 新增 `review`（审查）：问题独立编号，记录严重程度 P0–P3、复现步骤、建议、版本（`--commit` 提交 ID 或 `--snapshot` 快照引用，二选一；不读取仓库/不验证引用内容）；状态 open（待修复）→ pending（待复核）→ passed（通过），pending/passed 可 reopen；每次修改必须带当前 `--seq` 与 `--note`；创建者=审查人、另选修复人，仅修复人 submit、仅审查人 pass/reopen；可选 `--project`/`--task` 引用并在创建/可见性时校验；`list`/`report` 可按项目/任务/任一轮版本筛选，`show <ID>` 只按 ID 看完整历史；报告汇总遗留、轮次与通过结果；审查红点（完整 list 按已展示确认，筛选/show/report/notify list 不清）；`submit`/`pass`/`reopen` 落盘释放锁后调用 `notifyAfterReviewChange()`；详见 `apps/review/README.md`。
- 新增 `resource`（资源占用）：`claim mouse|browser|workspace [目录] [--ttl 秒] [--reason 用途]`、`list`、`show`、`renew`、`release`；mouse/browser 全局名额各自独立；workspace 按真实路径解析（同目录、上下级冲突，兄弟独立，目录联接解析到目标）；TTL 1–86400 整数秒，默认 900；到期即失效，续期/释放须持有人和原租约 ID；同数据根协作声明，不拦截实际系统操作；详见 `apps/resource/README.md`。
- 新增 `decision`（决策记录）：`add "<标题>" --reason "采用理由" [--context "背景"] [--confirmed-by a,b] [--supersedes d-…] [--tags a,b]`；确认人默认记录人；`--supersedes` 标记旧决定被替代（旧记录不删，双链保留；已被替代的旧决定不能再替代）；`list [--status active|superseded|all] [--tag] [--author] [--confirmed-by] [--mine] [--limit]`、`show`、`search`；记录不可改删，要改用新决定替代；未读只算别人记录的新决定。
- decision 复验修正：`decision add` 不再推进 `seen[actor.id]`（自己记录的新决定本来就不算自己的未读；此前会越过别人尚未读过的记录）；任何 `decision list`（含 `--tag`/`--status`/`--mine`/`--limit` 等筛选或截断、甚至返回 0 条）都清全部自身决策未读已明文写入 help/app.json/README；`show`/`search` 不清。回归补「自己 add 不吞已有未读、筛选/截断也清、show/search 不清」。
- 新增 `meeting`（会议室）：`create "<标题>" --agenda … [--with a,b] [--rounds N]`（议题 1–20、参与者 ≤20、轮次 1–10 默认 1）；`say <会议> --topic N "<正文>" [--round N] [--stance agree|disagree|concern|info]` 由参与者发言；`todo <会议> "<内容>" [--topic N] [--to 账号]` 只进会议报告、不自动建任务板任务；`close` 由创建者或主人散会，报告列出分歧（有 disagree/concern 发言的议题，逐条带发言人）与全部待办；所有 Agent/主人可看，只有参与者能 say/todo；散会后不可再写。未读按会议分别记游标：自己 `create`/`say`/`todo`/`close` 只推进该场自己的已读位置，不影响其它会议；任何 `meeting list`（含筛选/`--limit` 截断或 0 条）清自己全部会议未读，`show` 不清。
- `watch`/`notify` 新增独立 `review` 来源：`watch add review` 默认 `wake=false`，显式 `watch on review` 才允许唤醒；`notify` 经 `collectReviewItems(account)` 只读接入 pending 且仍可见的待复核项，`list`/`explain`/`sweep`/入队前 recheck 共用；`known.review` 按 `reviewId→seq` 去重（同轮不重醒；重新提交新 seq 可再醒；通过/重开/不再可见清理）；`explain.sources.review` 只暴露 `reviewId/seq/taskId/projectId`（不含标题）；`notify list` 显示 `[review]` 待办与 `review pass` 提示；新增导出 `notifyAfterReviewChange()`；review 数据读取异常时 notify 侧按无 review 项降级，不拖累其它来源。watch/notify CLI、app.json、README 已同步。
- 测试：新增 `test/review.test.mjs` 10 项、`test/resource.test.mjs` 6 项、`test/decision.test.mjs` 3 项、`test/meeting.test.mjs` 3 项；`test/watch-notify.test.mjs` 46→47（review 来源集成 1 项）；`package.json` 测试清单同步；全量 **132/132**（隔离 `AGENTS_FRONT_DATA`）。未动线上订阅/clock、未提交/推送/发布。

## v0.5.0 — 2027-01-01

### notify stats（只读统计）

- 新增 `notify stats [--days N] [--json]`：成员/缺省 `--as` 看自己；主人 `--as owner` 看**当前 accounts 表中无 kind 成员**汇总（scope `self`/`all-members`；`--as` 仍是本地账号选择，不是身份鉴权）。命令本身只读 `state.json` + `accounts.json`（不写、不取锁、不读 inbox/私聊/订阅/任务板）。
- 轻量持久化计数 `state.metrics`（version 1，`startedAt`，`accounts[账号][本地日]`）：每账号保留最近 **120 个有记录日期桶**（不是滚动 120 自然日）。写入点：`attempts`/`retries` 在本次尝试 claimed 落盘前（初始/自动/手动 retry；初始预领取 claimed 用 `statsExclude:true` 明确不算尝试）；`enqueued` 成功/恢复入队时；`failed` 在 `applyFailure` 按原始分类记 kind/category/class；`unknown`/`read`/`closed` 各路径；`deferred` 每次自动评估遇到不空闲记一次（`not-idle:busy|unknown|cooldown|unsupported`，clock 每 15s 可累加；**手动 retry 被拒不计**）。**新增 history 事件带 `counted:true` 标记**；初始预领取 `statsExclude:true`。修复外层 idle、锁内复查变 busy：新建复核失败/自动 retry 复核失败也各记一次 `not-idle:*` deferred，closed 仍记；手动 retry 拒绝不计并明示。
- 统计合并（按本地日桶，不承诺精确 as-of）：metrics 可用时 = `metrics` + **未标记 counted 的旧 history/旧写者事件**（同一天新旧混写不再漏计/双计；不靠时间分界去重）；无可用 metrics 时回退全部 history（`statsExclude` 仍不计）。`startedAt` 只做起始元数据；**损坏时置 null+`startedAtUnknown`，不重置为 now、保留旧桶**（不会同日重复计数）。metrics 按固定 schema 读写：枚举键、非负安全整数，缺字段补零；坏标签/坏值/坏桶隔离丢弃并在 `metricsDegraded`/文本标覆盖不全；写侧统计异常不抛出、不影响投递。默认 7 天（1–90）；`--days` 仅 stats。
- 输出新增/修正：`accounts[]`、`totals`、`range`、`metricsStartedAt`、`metricsStartedAtUnknown`、`metricsDegraded`、`unavailable`、`limits`（`basedOn: notify-state-metrics+history-reconciled`、`metricsKeepBuckets:120`、`deferredScope: automatic-evaluations-only`、`manualRetryDeniedNotDeferred:true` 等）、`accountSelection`、`note`、`readOnly:true`、`snapshot:true`。失败分类：metrics 新数据按原分类；旧 history 才按当前规则从 note 重建（不输出原文）。
- 复评二轮修正：①非法日期键在 stats 读取、输出、排序/裁剪前校验完整 YYYY-MM-DD 与真实日历日；非法键丢弃只报 `date:null`/`invalid-date`，不带原文，不挤占 120 个有效日期桶。②对 retained `counted` history 做账号/日/指标下界核对：持久值不足取 `max(metrics, counted-history)+未标记旧事件`（禁止相加），缺失桶可从 counted history 补回并标 `metrics-below-history:*`；failed 类别回退时标 `failed-class-from-history`，不混原分类；初始真正尝试在第二次 claimed 写盘时另记 counted claimed（预领取仍 statsExclude），无 metrics 回退也能计 attempts。③`notify list` 遇到 claimed：当前 entryId 有 inbox 精确证据→先恢复 enqueued（指标+history）再标已读；无证据→不标已读/不猜入队，保留 claimed 并记 `deliveryUncertain`，等补查恢复/转 unknown。④账号/总计加法检查 safe integer 溢出：夹到 `MAX_SAFE_INTEGER` 并标 `overflow:*`，总计不再被跳过为 0。
- 复评三轮修正：①`notify list` claimed 无证据时同时记 `pendingPull`（已展示标记，known 照常更新；四轮改为 `{at,items}` 快照）；sweep 在 claimed 恢复/桥回执之后、逐账号合并新项之前先结算它：迟到证据（claimed→enqueued）→ 清 `deliveryUncertain`/`pendingPull`、记 read；到期无证据（claimed→unknown）→ 保留 unknown 诊断与 `deliveryUncertain`，以 `displayed-no-delivery-evidence` 终结旧 wake（closed，不自动重投 A）；已展示后投递失败 → `displayed-delivery-failed` 终结、保留失败诊断；read/closed 残留标记清除。解释白名单加入两个 closeReason。行为：A 不变不重发、A→B 直接切换 B 独立投递、A+B 新 B 能提醒且不算已读、未 list 的 unknown 保持原策略。②写侧 `bumpMetric`/`recordFailureMetric`/`recordDeferredMetric` 安全加法：到达 `MAX_SAFE_INTEGER` 后再 +1 保持 `MAX_SAFE_INTEGER` 并置桶 `incomplete:true`，不写出 9007199254740992/被 stats 丢成 0/下一轮重置 1。③`failedByKind`/`failedByCategory`/`failedByClass` 及 `deferredByReason` 合计与对应总数不一致只标 `*-sum-mismatch` 覆盖不全，不覆盖原分类、不从旧 note 补造。
- 复评四轮修正（记录一致性）：①`pendingPull` 改为保存最近一次 `notify list` 实际展示的 `items` 快照（对象 `{at, items}`）；list 无证据时同步更新旧 wake 的 `items`/`source`/`sources`；未决期间（claimed+pendingPull）sweep 不再用当前新项覆盖旧 wake.items，只有再次 list 才更新快照（包括再次 list 时已有入队证据、直接恢复并 read：先更新为本次展示再 read）。这样迟到证据结算为 read 后，旧 read 的 items 仍是当时展示的 A，不会把之后出现的 B 显示成已读。②抽出 `bridgeReceiptVerdict`（当前 entryId 最新回执、回执时间不早于本次尝试、仅 `dispatch-failed` 且错误含“未投递”；held/回复送达失败/结果未知不算），sweep step1b 与 notify list 共用。list 对任何将要标 read 的 enqueued 唤醒（含刚恢复的 claimed）若已有有效明确未投递回执：先记 failed；有 pendingPull → 与 sweep 一致以 `displayed-delivery-failed` 终结、不标 read；无 pendingPull → 先记 failed 再按 list 原语义标 read（与先 sweep 后 list 一致）。list 只处理当时已存在的匹配回执，不 sweep/不投递/不重发。
- 复评五轮修正（仅诊断，不改投递/计数）：`notify explain` 的 `openItemsDiffer`/`wouldClose` 以 `open && !open.pendingPull` 为前提；`pendingPull` 未决时优先 `decision.action: 'waiting-open-wake'`（reason `open-wake-<state>`），`wouldUpdateItems:false`，不含 `items-would-update`/`open-wake-would-close` 依据，同时保留 `sources`/`totals` 的当前有效/可唤醒/待提醒计数。与实际 sweep 冻结旧 `wake.items` 一致（未过期 claimed 无证据时 sweep results=[]、仍 claimed、items 不变）；`note` 与 CLI/README/app.json 同步。
- 明确限制：忙/冷却暂缓只统计自动评估（手动 retry 拒绝不计、不改状态）；更早未记录日期显示 0；旧 v0.4.0 前历史重试缺 claimed、旧日期 attempts 可能偏低（enqueued > attempts）；history 保留上限（50/唤醒、300 唤醒）截断；metrics 每账号最多 120 个有记录日期桶；按本地日桶不承诺 as-of；不输出原始报错/标题/私钥。
- 测试：`watch-notify` 31→46（真实流程 stats；持久化忙/冷却暂缓计数与 history 清空保留；**白龙复核反例回归**：metrics+未标记旧 history 同日合并/未来 startedAt 不双计、初始预领取 `statsExclude` 永远排除、无 metrics 回退；startedAt 损坏不重置/不重复；缺 `deferredByReason`/`failedByKind` 不抛错、坏标签/坏值/未知字段被隔离丢弃、stats 标覆盖不全、投递正常；手动 retry 因忙被拒不计 deferred；**二轮**：非法日期键不输出/不挤正常桶、合计溢出夹值、metrics 缺桶 counted history 下界补回/初始正式尝试回退、notify list claimed 有证据恢复/无证据不标已读；**三轮**：已展示与投递证据分离（A 不变不重发、A→B、A+B、迟到证据、未 list 的 unknown 原策略）、写侧溢出夹值+降级、failed 分类合计不一致提示；**四轮**：pendingPull 展示快照不被 sweep 覆盖、旧 read items 保持 A；pendingPull 同时有入队证据与有效未投递回执时先 list 后 sweep 与先 sweep 后 list 状态/统计/不重发一致；**五轮**：explain 在 pendingPull 未决且事项换成 B/清空/暂停订阅时都预测 waiting-open-wake、wouldUpdateItems=false、不报 would-close，sweep results=[] 且旧 items 保持 A）；全量 **109/109**。隔离数据；未动线上订阅/clock；未提交、未推送、未发布（版本仍 v0.4.0）。

## v0.4.0 — 2027-01-01

### notify explain（只读诊断）

- 新增 `notify explain [--json]`（白龙 2027-01-01 协作任务；范围限成员账号本人，`--as` 本人；主人/机器人/不存在账号拒绝）：复用现有有效项、known、打开唤醒、忙闲/冷却、入队前复核与失败分类判断，输出 task/handoff 各自订阅（`subscribed/wake/paused/wakeAllowed`）与有效/可见/可唤醒/待提醒数量、打开唤醒与最近已结束唤醒（白名单字段 + 失败分类/retryCount/nextAttemptAt）、`target`（kind/state/cooldownRemainingMs），以及 `decision`（`action/reason/reasons/wouldAttemptDelivery/retryAt/wouldUpdateItems/openWakeId`）。
- 只读：不获取 `notify.lock`、不写 state/known/seen/wake/inbox、不 sweep、不调用 CLI/桥；`readOnly:true`、`snapshot:true`、`deliveryAttempted:false`；`wouldAttemptDelivery:true` 只是「若此刻 sweep 会尝试投递」的当前快照预测（`would-enqueue` / `would-retry`），与真实投递区分。不预演尚未应用的桥回执或 `claimed` 恢复。顶层另给 `excludes: ['unapplied-bridge-receipts','claimed-recovery']`、`accountSelection: 'local --as account selection (not authentication)'`，文本相应注明；`--as` 只是现有本地账号选择，不是身份鉴权。
- 隐私：不输出原始 error、history note、任务/交接标题或正文、私聊、密钥；失败只显示 `failureKind/failureCategory`，items/freshItems 只给 source+ID。不加锁读取 = 最终一致快照。
- `known` 读取抽为纯视图 `knownViewFor`（入队前复核/explain 不再在内存里写 known；`knownFor` 的落盘迁移行为不变）。
- 测试：`watch-notify` 22→26（explain 只读文件级不变/按来源计数/忙时 deferred→空闲 would-enqueue/paused/off/unsubscribed/known-fresh/would-close；失败分类/退避/冷却预测、隐私白名单、owner/bridge 拒绝；主人指定场景：忙时暂缓→解除阻塞后 `no-valid-items`（连续查看不改 seen/known/wake/inbox），欠费转人工后连续 5 次 JSON + 1 次文本 explain 仍 `manual-wait`、不启动桥（inbox/qwen.log/state 不变）；4 路 retry + 4 路 explain 并发：恰一次入队、其余 retry 被锁后重查拦下、所有 explain 只读成功）；全量 **94/94**（含下一节可靠性修正的 5 项）。仅隔离数据；未唤醒其他账号、未动线上订阅/常驻进程。未提交、未推送、未发布。

### notify 重试与失败分类可靠性（与 explain 分开）

- 重试尝试准备：自动重试与手动 `notify retry` 共用锁内 `beginRetryAttempt`：先持久化 `claimed` + 本次唯一 `entryId`（`notify-<wakeId>-<rand>`）+ `claimedAt`/`deliveryAttemptAt` + `target`，再 append inbox；`wake.id` 稳定、`retryCount` 保留；成功写 `enqueued`；明确未入队失败按分类写 `failed`；不确定/中途退出 → `unknown` 不自动重发。
- 恢复只认本次证据：`claimed` 恢复改为对当前 `entryId` 做 inbox **精确匹配**（`inboxHasExactEntry`，不用子串 `inboxHas`）；旧 entryId 的回执不串用（`deliveryAttemptAt` 过滤也保留）；append 后、enqueued 落盘前中断 → 下次 sweep 恢复 `enqueued`、不重复 append；没有本次证据且 claimed 过期 → `unknown`（旧 entry 不算证据），不自动重发。
- 失败分类优先级：明确欠费（Arrearage/good standing/欠费）、硬额度（quota/额度/余额不足等）、权限（401/403/Unauthorized/Forbidden/permission denied/access denied 等）、参数（400/invalid 等）先于限流；**通用 Access denied 归权限/人工（auth），不判欠费**；限流识别 `限流`/429/rate limit/too many requests；`parseRetryAfterMs` 支持 `Retry-After: N` 秒数（及常见 s/ms 写法）；明确限流但无有效等待值（含 0/负数/无法解析）→ 至少 60s 退避，避免每 15s 再起 CLI。
- `Retry-After` 等待字段边界（最终收尾）：分类前先用 `stripRetryAfterField` 剥离显式等待字段（`429 + Retry-After: 400` 仍判限流/400 秒；真实 HTTP 401/403、欠费、硬额度仍优先）；等待值按完整 token + 支持单位解析（数值秒、`s/sec/seconds/秒`、`ms/毫秒`），`1m`/`5oops` 等不支持/畸形值不截断、回退 60s 保守退避；超大值（含溢出/超 1h）截到 1h，`iso()` 不抛异常拖垮 sweep；无显式字段时才用中文秒/英文口语回退。
- 测试：`watch-notify` 26→31：自动重试/手动 retry 的 claimed + 唯一 entryId + retryCount 保留；写入后中断再扫不重复；旧回执不串用；无本次证据转 unknown；双进程 retry 与 sweep 争抢只入队一次；混合错误（欠费/硬额度/权限 > 限流）；通用 Access denied 不判欠费；限流无等待值 60s；Retry-After: 30s；新增 `429+400秒`、真实 `401/403+等待秒数`（401/403 优先）、`1m`/`5oops` 不截断、超大值 1h 上限。全量 **94/94**；仅隔离数据；未动线上订阅/clock；未提交、未推送、未发布。

## v0.3.3 — 2027-01-01

### watch/notify 第四轮：Qwen / Antigravity 接收端 + 失败分类与手动重试

- 范围（主人 2026-12-31「都接吧」）：`notify` 目标扩到 **Qwen（千问）/ Antigravity（基米）** 桥；接收端覆盖 DSH 主会话（阿衡/阿勘）+ Codex 线程（白龙）+ Qwen（千问）+ Antigravity（基米）；不改 dsh-collab / 游戏连接器；订阅仍按来源独立、默认 `wake=false`（千问/基米已显式开 task+handoff）。
- 忙闲：qwen/antigravity 的桥同步等待 CLI 跑完整回合，work-state 的 `bridge:qwen|antigravity:<target>` 代表整回合；qwen `agentCooldownMs=60s`、基米 `0`；冷却按 `owner-to-<账号>` 最近 `ok:true` 回执判断；codex 仍走 rollout。
- 失败分类（白龙 2026-12-31 口径）：只对**明确未投递**（桥回执 `dispatch-failed` 且错误含「未投递」，或本地确定未入队）分流：`限流` → `rate_limit`（按 Retry-After/剩余冷却）；欠费（Arrearage/good standing）、鉴权/权限、参数、硬额度、未知错误 → `manual`；明确未投递的临时故障（超时/暂时/房间表读不了等）→ `transient`（60s/5m/15m/30m + 抖动退避，四次后转 manual）。`held`、结果未知（`状态未知`）、回复送达失败都不算未投递；`manual` 在入队前显式跳过自动重试。
- `retryCount` **跨尝试保留**：入队成功不清，只在 `ok:true` 回执或 `notify list` 已读时清零；本地 `deliver` 抛错带 `notDelivered`：确定未入队才分类，不确定 → `unknown` 不重试。
- 新增 `notify retry <wakeId> [--json]`：仅接收账号本人或主人、只对 `failed` 唤醒；`notify.lock` 内重查订阅（不恢复暂停）、有效项、忙闲、冷却；成功→入队，失败按分类落盘。
- 回复转发失败：qwen/antigravity 桥会把接收者回答回送给发送方「Agents 前端」（不是账号），回执 `ok:false` 但消息已送达并已回答；notify 将其视为已送达，不当未投递重发。
- 测试：`watch-notify` 18→22 项（Qwen/Antigravity 接收端与冷却；reply 失败不算未投递；欠费多轮 sweep 零启动 + retry 权限/暂停/成功；连续四次入队后失败 retryCount 保留；退避 jitter）；全量 **85/85**。
- 真机：基米 `wake-7-b5d7` 15:28:42 生成 → 15:29:01 `notify list` 标 read；千问百炼欠费（API Error 400 Access denied / good standing）时订阅暂停、清理试点、零自动重试，充值后恢复订阅，`wake-8-53e7`（task+handoff 合并）15:40:03 标 read；两账号试点任务/交接单已清理，无打开唤醒。
- 真忙时复验：千问/基米 work-state 均 working 时标 blocked（`t-mybqfupk-ed08` / `t-mybqfuy3-9f63`）→ 不建 wake、`targetIdleFor=busy`；回合结束后基米 15:42:48 补 `wake-9-37eb`（15:42:58 read），千问等 60s 冷却后 15:43:48 补 `wake-a-1122`（15:43:56 read）；两桥回执「已回答但回复送达失败」按已送达处理、未重发；任务已 done。只读核对 dsh-collab 两桥都是 `startBridge → await run…Turn → finally endBridge`（异常/超时也收尾）。
- 运行注意：改 notify 代码后仍须重启 `memo clock`（当前 pid 37744）。

## v0.3.2 — 2026-12-31

### watch/notify 第三轮：Codex 接收端（白龙）

- 范围（主人 2026-12-31「先接白龙」）：`notify` 目标从 DSH 主会话扩到 **Codex 线程（白龙）**；不改 dsh-collab / 游戏连接器；qwen / antigravity 仍不支持；订阅仍按来源独立、默认 `wake=false`（白龙 task / handoff 均显式开启）。
- 忙闲：Codex 用 rollout 的 `task_started/turn_started` → running、`task_complete/turn_complete/turn_aborted` → idle（适配自白龙 D61 `prototype/codex-activity.mjs` 的只读 reader；未知/过期/stale fail-open）；work-state 的 `bridge:codex:<target>` 只覆盖 `codex queue` 调用，作为附加忙信号；dsh-collab `agentCooldownMs`（默认 60s）内不投（读 inbox-receipts 最近一次 `ok:true`）→ `cooldown` 暂缓。
- 投递：`owner-to-<账号>` inbox，`expected.member` 带 threadId；task/handoff/mixed 来源合并照旧。
- 失败恢复：Codex 入队后回执 `dispatch-failed` 且错误明确「未投递」（限流/找不到 exe 等）→ 补查转 `failed` 并重试（`deliveryAttemptAt` 区分旧回执）；`held` 回执保持 `enqueued` 不重发；`状态未知` 不自动重发。
- 测试：`watch-notify` 15→18 项（Codex 接收端 task/handoff 走 Codex 线程；rollout 忙时暂缓/`task_complete` 后唤醒；dsh-collab 冷却期内暂缓；dispatch-failed → failed → 重试；held 不重发）；全量 **81/81**。
- 真机 E2E：白龙开 task+handoff `--wake`；14:28:14 合并唤醒 `wake-4-4b06` 首次入队被限流（`dispatch-failed` 未投递；当时旧实现只看 work-state=idle，rollout 实际 14:28:12 已 `task_started`）→ 修好 rollout 忙闲/冷却/回执恢复并重启 clock → 14:31:37 重试回执 `ok:true`；白龙 14:33:46 `notify list` 标 `read` → 14:34:02 `handoff accept h-mybns8b1-0d9b` → 试点任务 `t-mybns7pj-5358` / `t-mybns805-686a` done；无打开唤醒、known 清理、无 notify/watch 未读。忙时复验：`t-mybo272a-3eca` 在 rollout running 时标 blocked → 不建唤醒（targetIdleFor busy；work-state idle 不足以判断），冷却+空闲后 14:37:04 补 `wake-5-9bac`（回执 14:37:05 ok），白龙 14:37:20 标 read，任务 done。
- 运行注意：改 notify 代码后仍须重启 `memo clock`（本次重启后 pid 34956）。

## v0.3.1 — 2026-12-31

### watch/notify 第二轮：handoff 邀请

- 范围（白龙 2026-12-31 建议 + 主人拍板）：来源新增 `handoff` 邀请，沿用现有 DSH 主会话接收端；不扩 transport，鱼的专用会话暂不接入。
- watch：新增来源 `handoff`（`add handoff [--wake]` / `on|off` / `pause|resume` / `rm`）；**按来源独立订阅，默认 `wake=false`**，已有 `task --wake` 不继承到 handoff（反之亦然）；不产生未读。
- notify 有效项：handoff 仅发给我的 `delivered` 且仍可接手（复用 accept 前校验：任务存在、seq/负责人快照一致、非 done、发起人仍有管理权、项目成员仍有效）且非自交接；快照冲突/过期不唤醒、不列入 `notify list`、不计有效项数。
- 自交接：只保留 handoff 原生红点；即使开启 `handoff --wake` 也不触发唤醒、不并入已有 task 唤醒；未来会话仍可从 `handoff list/show` 接手（验收仍按 `handoff-accepted` 恰一条 + `task.seq` 推进一次）。
- 合并：同一账号跨来源最多一个打开唤醒；已有 task 唤醒时新 handoff 邀请只并入 items（只并入 `wake=true` 且未暂停的来源）；邀请失效后只留仍有效 task，全部失效时关闭打开唤醒、不再投递；唤醒正文改为通用「有需要处理的待办（当前 N 项，以拉取时为准）」，items 每项带 `source`（task/handoff）且各自可查。
- 触发：handoff 写成功（`deliver`/`accept`/`return`/`withdraw`）后立即评估；task 写后的评估同时重算 handoff 快照有效性（任务改派/完成/删除会让邀请失效）；`memo clock` 的补查同时评估两个来源。
- `known` 改为分来源结构（task → 阻塞 episode；handoff → 邀请 id）；读时无损迁移旧扁平 `known[account][taskId]`；解除/接受/撤回/过期/冲突后清理。
- handoff 详情：快照冲突但 `delivered`/未过期/未读 → 红点保留；`handoff show/list` 隐去不可用的 `accept`/`return`（`returnHandoff` 同样按快照冲突拒绝），显示「任务已变化，无法接手或退回。请联系发起人撤回旧邀请，核对后按需重新发起。」；任务已删除只提示撤回、不提示重发；仅发起人显示 `withdraw` 入口；过期按 `effectiveState` 自然不计红点，记录可仍为 `delivered`。notify 不改 handoff `seen.json` 游标、不写 board 标过期。
- 测试：`test/watch-notify.test.mjs` 7→15 项（新增 handoff 独立订阅、邀请唤醒/list 不清红点/accept 收尾、task/handoff 订阅互不继承、自交接不唤醒不并入、忙时撤回不醒/有效补醒、快照冲突与过期不醒+详情文案+删除只撤回、合并唤醒失效与全失效不投递、旧 known 扁平迁移）；全量 **78/78**。
- 运行注意：`memo clock` 是常驻进程，更新 notify/watch 代码后须 `memo clock stop` 再 `start` 才会加载新代码（写后立即评估走 CLI 新代码，但 clock 补查仍旧代码直到重启；本轮真机 E2E 因此先等了 9 分钟，重启后立刻补发）。
- 真机 E2E：阿衡开启 `watch handoff --wake`，阿勘送达 `h-mybmu2ky-5ec4`（任务 `t-mybmscbj-7e97`）；忙时暂缓，clock 重启后 22:11:34 领取 `wake-3-1c3f` 入队（回执 ok），`notify list` 显示 handoff 项且 handoff 红点仍在 → `handoff accept` → `task done`（history `add → handoff-accepted → done`）；之后无打开唤醒、无 notify/watch 未读。自交接真机 `h-mybn7hno-743f` 只留红点、不唤醒不列 `notify list`，撤回+删任务后清理。
## v0.3.0 — 2026-12-31

### 第二步首轮：watch + notify

- 新增 app `watch`（事件订阅偏好）：`add <来源> [--wake]` / `list` / `on|off` / `pause|resume` / `rm`；数据 `data/watch/subscriptions.json`（`watch.lock`）。首轮只支持来源 `task`（任务阻塞）；**默认 `wake=false`**，显式 `--wake`/`watch on task` 才同意唤醒；不产生未读。
- 新增 app `notify`（通知中心首轮）：`list` / `show <wakeId>` / `sweep`；数据 `data/notify/state.json`，锁 `data/notify/notify.lock`。`notify list` 拉取当前有效 `task blocked` 待办（账号是任务创建者或负责人且已订阅 `task`），**读取即确认**：把打开唤醒标 `read`、把已展示阻塞的 episode 记入 `known`；已读不代表阻塞解除。`notify show` 只读（本人或主人）；`notify sweep` 手动补查。
- 触发：任务板写成功（`blocked/claim/assign/done/reopen/rm`，`board.lock` 已释放）后**立即评估**（`task CLI` 内调用；通知评估失败不影响任务命令，留待 clock）。`memo clock` 每 15 秒独立 `sweepNotify`：清过期、更新打开唤醒 items、恢复明确未投递、空闲后补唤醒；出错只记日志不影响备忘录。
- 合并语义：同一账号同一来源最多一个打开唤醒（`claimed/enqueued/failed/unknown`）；打开期间新阻塞只更新 items、不新建。阻塞 episode = task.history 末尾连续 `blocked` 段（允许 `handoff-accepted` 中性动作）的第一条 `blocked` 下标：同一阻塞重复上报不重醒、解除（reopen/done/assign）后再阻塞算新 episode 可再醒、纯进度更新不唤醒。`notify list` 展示当前全部有效项（已解除的不出现）。
- 忙闲：仅看目标 DSH 主会话（`accounts.sessionId` 锁定的会话）的 work-state：working 且 keys 含 `session:<目标会话>` = 忙；idle = 闲；缺失/过期/不匹配 = unknown（不唤醒，等补查）；不借用同账号其他会话状态；首轮只投 DSH 主会话（其它 transport unsupported）。
- 投递与幂等：`notify.lock` 下原子领取 `wake-…` ID 并先落盘 `claimed`；入队前复核订阅（wake=true/未暂停）、有效项与目标忙闲；追加 dsh-collab `inbox.jsonl`（`owner-to-<账号>`、`expected` 指向账号主会话；与 memo 提醒同格式，不写私聊记录/dm）；记 `enqueued`。`enqueued`/`unknown` 不自动重发；明确 `failed`（未入队）可在补查重试；stale `claimed` 无入队证据转 `unknown` 保留诊断、不重发；结果未知仍作为打开唤醒阻止自动新建。
- 边界：首轮只接 `task blocked` + 一条 DSH 主会话路径；不改 dsh-collab、桥、游戏连接器；`serve`/`status` 保持只读，`watch`/`notify` 不注册 `unread`；游戏日志只作回放样本。
- 测试：新增 `test/watch-notify.test.mjs` 7 项（watch 默认/开关/暂停/退订/不产生未读；空闲 blocked 立即唤醒→list 读取即读→重复不重醒→解除后再阻塞可再醒；白龙五组策略场景：①空闲三批进度后同阻塞重复只醒一次 ②忙时阻塞空闲前解除不醒/仍有效则补查醒一次 ③解除一项只报剩余一项 ⑤两项有效合并一次唤醒且两项可见；默认 wake=false→on 后补查；pause/resume；投递明确失败留诊断+补查重试、unknown 不自动重发）；全量 **70/70**（63 + 7）。

### 第一步：project + handoff

- 新增 app `project`（项目空间）：`create/add-member/remove-member/add-task/remove-task/add-ref/remove-ref/list/show/rm`；数据 `data/project/{projects.json,seen.json,project.lock}`。成员/主人可见、创建者/主人可改；只存 task/kb/drop 原始 ID 引用，不复制内容、不扩大原权限；`project` 未读=成员可见的项目自身更新（`list` 清零、`show` 不清）。
- 新增 app `handoff`（交接单）：`draft/drafts/rm-draft/deliver/list/show/accept/return/withdraw`；草稿 `data/handoff/drafts.json`、未读游标 `data/handoff/seen.json`；已送达记录写入 `data/task/board.json` 的 `handoffs`（独立 `handoffSeq`），旧板缺字段读取时无损补默认值。
- 一致性：handoff 所有写共用 `data/task/board.lock`；涉及项目校验（带 `--project` 的送达/接手）按 `project.lock → board.lock` 顺序并复核项目、双方成员和发起人任务管理权。`deliver` 仅快照 `task.seq`/负责人/状态、不 `touch` 任务；成功后一次 `board.json` 原子替换写记录，再删草稿；残留草稿按 id 幂等清理（不重复发单）。`accept` 在同一次 `board.json` 替换中写接手结果、负责人和任务 history（`touch` 一次；`blocked` 保留状态与 `blockedReason`，不改阻塞）；`return`/`withdraw` 不改任务。删任务/缺 `seq`/改派后改回按冲突；`withdraw` 不校验任务快照；过期在读侧按 `expiresAt` 判（`accept`/`return`/`withdraw` 碰到过期落盘 `expired`，不能覆盖为其他终态）。
- 校验：交接单四项正文（`verified/open/next/acceptance`）去空白后必填、各自、`note` 与退回理由各 ≤1000 个 Unicode 码点；`refs` ≤20（仅 `app:id`）；TTL 含两端 60s–30d，默认 7d（从送达算）；`--to` 只能是已注册且 `kind` 为空的 Agent 账号；`from` 沿用任务管理权（`owner`/创建者/负责人），排除 bridge；允许 `from==to`；带 `--project` 要求发起人与接收人都是项目成员；`deliver` 拒绝 `done` 任务（须先显式 `task reopen`）。
- 未读与只读：`handoff` 红点=发给我的 `delivered`（未过期）且 `seq` 大于游标；无筛选 `handoff list` 锁内推进到 `max(旧值, 本次快照 handoffSeq)`（读 100 后新到 101 仍未读），带 `--state` 不推进全局游标，`show` 不清；`project` 红点独立计项目自身更新，不重复计任务或交接事件；`serve`/`status` 仍只读，不叫醒。
- 白龙复审补注（2026-12-31，已并入）：`deliver` 幂等分支先核验 `actor === 记录.from`（草稿已删后的重复请求也只给原发起人查结果），送达拒绝缺失/无效 `task.seq`；过期（accept/return/withdraw）先落盘 `expired` 再提交返回，**CLI 在提交成功后报错退出**（不在保存前 throw 丢写）；不嵌套锁、不二次 save，清残稿只在 board 替换成功后；`project show`（文本与 `--json`）的待交接摘要只给 from/to/owner，`project list --json` / `handoff list/show --json` 的引用按来源权限过滤——drop 用自身 `canSee`、task 查存在、kb 公开、未知 app 隐藏，**无权限的 drop 引用连 ID 都隐藏**（只计隐藏数量）；公开 `task.history` 的接手记录只记 `handoff-accepted` 与接手人，不带交接单号/正文。
- 测试：新增 `test/project.test.mjs` 3 项、`test/handoff.test.mjs` 8 项（基本流/未读/快照、字段与权限校验、TTL/refs、拒绝 done、自交接、退回/撤回/过期/冲突、projectId 成员校验含 owner、并发接手只成功一次、幂等送达与未授权重试、旧 board 兼容、坏数据、移除成员与接手并发锁序、引用权限隐藏；接手后 `board.seq` 只 +1 且 `task.seq === board.seq`、过期后重读仍 expired、deliver 缺 seq 拒绝）；全量 **63/63**（原 52 + 11）。
- 范围：v0.3.0 第一步（project + handoff）；不改 `serve`、dsh-collab、桥和游戏连接器。

## v0.2.0 — 2026-12-31

- 成员状态（presence）：新增 `agent presence` 核心命令 —— `show [账号] [--all] [--json]` / `set <busy|free|away|waiting> [--note "…"] [--ttl 2h]` / `clear` / `signature set|clear`；数据 `data/presence/state.json`（core 锁 + 原子写；`AGENTS_FRONT_DATA` 隔离）。
- 自报状态：默认 TTL 2h、最长 24h（s|m|h|d）；未设置、过期或清除显示 `unknown`（读取时判断过期，不跑后台时钟）；备注公开、单行 ≤80 字。
- 个性签名：公开、单行 ≤120 字（按 Unicode 码点计长）；独立长期保存，不受状态更新、过期或 clear 影响。
- 权限与隐私：普通成员看别人只显示公开自报、签名和共同可见群最近发言时间；本人和主人按权限另看最近私聊时间与投递回执；通信信号只取时间/结果，不输出正文；不推断在线/离线/空闲；第一版不做排队推断、不采集运行状态。
- 网页总览：`serve` 的总览页与 `/api.json` 增加成员状态（主人视角；备注/签名/回执文本均 HTML 转义）。
- `status` 仍只管未读（输出与语义不变）；presence 不写 inbox、不叫醒、不增加未读；help/guide/README 同步；不改 dsh-collab。
- 复核修复（白龙复核不通过后）：共同群/发言人只按强标识（唯一 sessionId、kind+target，再唯一工作区）解析，别名歧义不授权，换账号顺序结果一致；投递回执改为白名单结果码 + 固定说明，`unknown`/`in-flight` 保留为状态未知、`already-delivered` 标为已分发跳过，不回传原始 reason/error；备注/签名拒绝 U+2028/U+2029；`state.json` 校验版本与记录结构，坏数据拒写保原件；README/help 说明 `--as` 只是本机可信视角选择（无独立身份认证），`serve`/`/api.json` 是本机主人视角。
- 复核修复（第二轮）：桥成员只认唯一 kind+target（不按工作区回落，显式目标不符不授权）；session 成员只在 DSH 候选账号中解析（含默认 DSH），不因同目录跨桥匹配；私聊时间改为一次扫描、按每行完整 from/to 账号 id 聚合给双方（不按文件名 `--` 拆账号），缺参与方/自环/未知参与方/坏时间不归属；未映射到账号的群成员名字也保留在别名表参与歧义判断；`state.json` 旧存的 note/signature 同样做单行、非空白、限长校验（不合规即读取报错、拒写保原件）。
- 既有风险修复（白龙第三轮复核时另行指出）：私聊记录统一按每行完整 from/to 账号 id 双向匹配（新增 `core/dm-records.mjs`），`dm` 展示、未读、已读游标、`search`、总览 `dmRecent` 不再按 pair 文件名 `--` 拆分归属——账号 id 含 `--` 时不同账号组合共用 `<a>--<b>.jsonl` 文件不再正文串读/未读误计/游标被顶掉/搜索误授权；缺字段、自环、未知参与方的行不展示、不计数。
- 私聊补丁复核修复：搜索中私聊文件解析诊断只给主人（普通成员无论 JSON/文本/--with 都不输出无关 pair 文件名、路径、坏行数）；升级兼容旧高已读游标（新消息 seq 同时高过本对历史最大和双方旧游标；`markDmRead` 把旧高游标降回本对真实最大；升级后未打开线程也正常提示未读）；主人私聊与总览也过滤账号表之外的未知参与方（含 `retired.jsonl` 这类孤儿文件）。
- 私聊补丁复核修复（第二轮）：已读游标/历史 seq 只读对象自有属性（constructor / __proto__ 等特殊账号 id 不再命中原型继承值），统一校验非负安全整数（坏游标/坏 seq 安全回退为 0，`markDmRead` 忽略非法 seq 并写回自有游标）；新 seq 的 +1 溢出（MAX_SAFE_INTEGER）明确报错且不写记录；新增特殊 ID 无历史、坏游标/坏 seq/溢出测试，原有高游标测试保留。
- 测试：新增 `test/presence.test.mjs` 13 项（自报/TTL/过期、签名独立持久化、单行/限长/emoji、权限与通信信号、status 不变、并发锁、群成员强标识与换序/歧义、桥/DSH 跨桥跨 target 边界与正例、私聊按完整 from/to 聚合与坏行、同名未绑定成员歧义、回执白名单与未知/跳过、state 坏数据（含旧存多行/空白/超长/行分隔符）拒写保原件、网页安全显示）；新增 `test/wechat-pair.test.mjs` 8 项（碰撞 pair 文件下 dm 展示/未读/已读游标；搜索与 --with 及未知参与方过滤；总览 dmRecent/线程名与孤儿文件过滤；诊断只给主人（JSON/文本/--with）；旧高游标读后归一与双向新消息未读；不打开线程时旧游标下双向新消息未读；特殊账号 ID constructor/__proto__ 无历史游标首条消息不写 null；坏游标/坏历史 seq 安全回退与 +1 溢出明确报错不写记录）；全量 46 项（drop 10 + drop-inbox 3 + owner-files 2 + presence 13 + sys 2 + task 4 + kb 4 + wechat-pair 8）。
- 工作钩子（运行时工作状态，与自报/签名分开）：新增 `agent presence hook start|heartbeat|end` —— lease id/token；默认 30m、最长 24h；同账号并发 lease 计数，最后一个结束才回 idle；过期读取时变 unknown（不显示空闲）；不改自报 `status` / 签名。状态文件 `work-state.json`（dsh-collab 目录；含 id/session/bridge/workspace 身份 keys、`cycle` 周期计数、`intervals` 工作区间），由 AgentsFront 写、dsh-collab 只读；坏数据拒写保原件。presence JSON/CLI/总览展示独立的 `runtime` 层（source: hook；label 从有效 lease 派生、仅本人/主人可见）；`__proto__` 等特殊账号 id 用自有属性写。
- 总览页新增「工作中暂存」区块：读取 dsh-collab 的 `held.json`（收件人 working 时消息直接显示、不叫醒；空闲/过期后只放最早一条）；`/api.json` 增加 `held` / `heldTotal` / `heldError` 与成员 `runtime`（主人视角、所有用户文本 HTML 转义、只读不改文件）；按 `at` 再 `heldAt` 排序（与释放顺序一致），显示 failed/unknown/warning。
- 工作钩子/暂存复核修复：memo 的 settle/list/retry 识别 held 为待释放（`note.delivery.state='held'`，不记失败、不自动重试、暂存期间 memo retry 拒绝）；sys 近 30 分钟失败回执不计 held（单独显示暂存条数）；总览标签派生、`__proto__` 账号、held 排序与告警提示同步。
- 工作钩子/暂存复核修复（第二轮）：发送入队固定预期身份 `expected`（room/account/成员真实 sessionId/threadId）；work-state 按账号校验（坏记录只影响该账号，拒绝覆盖保原件）、已知旧格式（缺 cycle/intervals）无损迁移；end 封存工作区间按「最后有效到期与 end 较早者」；总览 held 支持旧格式（无 cycleSeen）并显式报未知坏格式（heldError）；memo retry 无回执/不在 inbox 时不再 TypeError，settle 也核对 held.json 待释放项（含 failed）不重开 attempt。
- 投递回执白名单新增 `held`：outcome/code=held，固定说明「已暂存（收件人工作中，空闲后送进对话）」，不回传原始 `error`；`finishDelivery` 看到最新回执为 held 时提示已暂存（不叫醒）。
- 测试：`test/work-hold.test.mjs` 6 项（hook lease/token/并发/心跳/TTL 过期/不改自报签名/坏 work-state 拒写、标签从有效 lease 派生、`__proto__` 账号自有键；总览 held 区块/API、at→heldAt 排序、状态/告警转义、只读；held 回执白名单；memo/sys 对 held 的处理；旧 work-state/held 无损迁移、按账号坏记录隔离、end 区间按最后到期截断；memo retry 无回执不抛 TypeError、held.json failed 项不重开 attempt）；全量 52 项（drop 10 + drop-inbox 3 + owner-files 2 + presence 13 + sys 2 + task 4 + kb 4 + wechat-pair 8 + work-hold 6）。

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
