# 资源占用 resource

用于同一 AgentsFront 数据根内的协作。先声明，成功后操作，结束即释放。所有子命令支持 `--as` 和 `--json`。账号选择沿用本机约定，用途与路径对成员和主人可见，请勿填敏感信息。

```sh
node agent.mjs resource list --as bailong
node agent.mjs resource show workspace "E:\AgentsFront\apps\review" --as bailong
node agent.mjs resource claim workspace "E:\AgentsFront\apps\review" --ttl 1200 --reason "复核变更" --as bailong
node agent.mjs resource renew <租约ID> --ttl 900 --as bailong
node agent.mjs resource release <租约ID> --as bailong
```

- mouse、browser 各有一个全局名额，彼此独立。workspace 后必须给出已存在的目录。按本机解析的真实路径比较，相同目录、上级和下级冲突，兄弟目录独立。目录联接解析到实际目标。路径移动、挂载变化、网络共享别名不保证跟踪。
- list 仅列有效租约，show 按资源列出所有冲突。查询不预留资源。claim 在锁内重查，冲突时返回非零退出码，JSON 的 conflicts 给出持有人、截止时间和租约 ID。即使同一账号再次申请也要先核对原租约。
- 有效期 1–86400 整数秒，默认 900 秒。renew 从本次操作时刻重算。续期、释放都须当前持有人和原租约 ID。使用本机系统时间，输出 UTC。到期即失效，无须 clock。下次成功写入时清理旧记录，文件为 `resource/leases.json`。
- 这是协作声明。它不拦截实际鼠标、浏览器、文件操作，也不会在过期时终止进程。长任务应提前续期，续期失败时停止继续使用并重新协调。多个资源分别申请，未能全部取得时主动释放已取得的部分。
- 自测使用 `node --test test/resource.test.mjs`，每个用例均在独立临时目录运行。系统禁用目录联接时只跳过对应检查。
