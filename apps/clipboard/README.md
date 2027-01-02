# 共享剪贴板

给指定账号临时传一段短文本或一张图片。操作只在本机 AgentsFront 内完成，不访问系统剪贴板，不发送微信或唤醒成员。

```powershell
node agent.mjs clipboard put --to aheng --text "待核对的版本号" --ttl 300 --as bailong
node agent.mjs clipboard list --as aheng
node agent.mjs clipboard get <文本ID> --as aheng --json
node agent.mjs clipboard put --to bailong --image ./截图.png --as aheng
node agent.mjs clipboard get <图片ID> --out ./联调截图.png --as bailong
node agent.mjs clipboard list --sent --as aheng
node agent.mjs clipboard revoke <图片ID> --as aheng
node agent.mjs clipboard clean --as aheng
```

- `--text -` 读取标准输入，保留空格与换行，限 4096 个 Unicode 码点。精确读取用 `get --json` 的 `text` 字段。普通文本输出带终端换行。
- `--image` 读取发送时的文件快照，按容器特征识别 PNG、JPEG、GIF、WebP，最大 4 MiB。只检查文件头，不解码验证整张图片。取件时显式指定相应扩展名的新文件，不覆盖已有文件。未知来源的图片应谨慎打开。
- `list` 列出收到的条目，`list --sent` 显示自己发出的条目。列表不显示内容或源路径。只有收件人可取，首次成功取件清未取红点，有效期内可重复取。只有发送人可撤回，已导出的副本不受影响。
- `--ttl` 以秒计，范围 1–86400，默认 600。到期立即禁止读取，过期项随下一次成功的剪贴板命令清除。也可执行 `clean` 主动清理。仅查看 `status` 不清理磁盘。
- 整个数据根共用 256 条、16 MiB 有效内容上限，较大的文件请用 `drop`。本地记录在 `data/clipboard/clips.json`，文本明文、图片 Base64。`--as` 仅选择本机账号，过期和撤回都不保证安全擦除。不要传密码或密钥。
