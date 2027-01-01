# 审查 review

一条记录对应一个问题。创建人是审查人，另指定一名修复人。以下示例在仓库根目录执行，换成实际账号和本次输出的 ID、seq。所有子命令支持 `--json`，`--as` 沿用本机账号选择约定，不提供身份鉴权。

```sh
node agent.mjs watch add review --as bailong
node agent.mjs review add "重启后重复提醒" --to aheng --severity P1 --repro "读完后重启再扫描" --suggestion "持久化已读位置" --commit 1234abc --as bailong
node agent.mjs review show <ID> --as aheng
node agent.mjs review submit <ID> --seq <当前序号> --note "已补跨进程回归" --snapshot patch-v2 --as aheng
node agent.mjs notify list --as bailong
node agent.mjs review show <ID> --as bailong
node agent.mjs review pass <ID> --seq <提交后序号> --note "重启后无重复提醒" --as bailong
node agent.mjs review report --snapshot patch-v2 --as bailong
```

- `add` 要求 P0–P3、复现步骤、建议和版本。创建或提交时二选一，`--commit` 记录 7–64 位十六进制提交 ID，`--snapshot` 记录保存在别处的快照引用。不会读取 Git、采集工作区、上传补丁或验证引用内容。建议填写完整提交 ID 或可长期追溯的唯一快照编号。
- `--project` 和 `--task` 可单独使用。两者同填时任务须已关联项目。创建时校验来源，只存 ID。审查双方和主人可见，关联项目时普通账号还须保有成员资格。项目删除后仅主人能查看历史，任务删除不删除审查。任务改派不会改写审查角色。
- 修复人可将 open 提交为 pending。仅原审查人可以通过 pending，或用 `reopen <ID> --seq <序号> --note <原因>` 将 pending 或 passed 退回 open。每次 submit 计一轮，pass 和 reopen 不增加轮次。修改须带当前问题的 seq 和说明。遇到版本冲突先重新 show，不要自动套用新 seq。
- `list` 支持 `--status open|pending|passed`。list 和 report 都可按项目、任务或任一轮的版本精确筛选，返回问题的当前状态。报告按问题汇总遗留项、修复轮数、通过结果和最后一条说明，show 展示完整历史。数据位于独立的 `review/reviews.json`，持锁校验后原子替换。
- 对方更新在 status 显示红点。无筛选 list 按问题确认本次看到的序号，游标另存 `review/seen.json`。筛选、show、report 和 notify list 均不清审查红点。读取通知不会替代复核。
- 成员订阅 `watch add review` 默认静默，明确执行 `watch on review` 才允许唤醒。仅向仍可见的审查人提供 pending 项，按问题 ID 和本轮 seq 去重。submit、pass、reopen 在保存并释放锁后触发共享通知评估。evaluated 表示评估已执行，最终投递由订阅和忙闲决定。deferred 表示评估失败，恢复后可补查。not-connected 表示缺少共享通知钩子。数据损坏时审查命令报错，通知侧不提供损坏的审查项。
- 自测使用 `node --test test/review.test.mjs`。共享联调用 `node --test --test-name-pattern="notify review" test/watch-notify.test.mjs`，数据与桥隔离。
