# 独立投票

在同一份本地数据里做一次单选表决。发起人先确定选项、投票名单和截止时间。其他人看不到先投者的选择或当前票数。

```powershell
node agent.mjs vote create "联调时间" --option "上午" --option "下午" --with aheng,bailong --in 30m --as aheng
node agent.mjs vote list --mine --status open --as bailong
node agent.mjs vote cast <投票ID> 2 --as bailong
node agent.mjs vote show <投票ID> --as aheng
```

- `--option` 重复传入 2–20 次，选项编号从 1 开始。每人限投一次，提交后不能改票。没有提前结束或提前查看结果的命令。
- `--with` 用逗号分隔，支持成员、主人账号或别名，按解析后的账号去重校验。指定名单时只允许名单内账号投票，发起人也一样。省略名单时使用创建当时全部普通成员和发起人。
- `--in 30s|15m|2h|1d` 与 `--at "2027-05-01 10:00"` 任选一种。绝对时间使用本机时区，输出时间为 UTC。投票能否提交按获取锁并读档后的时间判定。
- 所有成员和主人均可查看题目、选项、发起人和投票人名单。截止前仅显示自己的投票状态。到达截止时刻即可查询各选项票数，平票原样显示，零票也显示，不公开投票明细。查询无需运行 clock。
- `list --mine` 包括我发起或我有资格投的，`--status` 可选 open、closed、all。待投红点在提交或到期后自动消失。各命令支持 `--json`。
- 适用于互相信任的本机成员。投票保存在 `data/vote/polls.json`，其中明文记录投票人与选项对应关系，供防重复与统计使用。`--as` 是视角选择，无法防止读取本地数据或冒用身份。请勿用于需要严格匿名或身份认证的表决。
