# Pluribus（同乐者）— 跨设备协作插件

> 名字取自「E pluribus unum」（合众为一）：多台设备、多个 Agent，合起来像一个团队。

把多台 DeepSeek Harness 设备连起来：群聊、@ 其他设备的 Agent 干活、把别人的消息并入自己的会话。服务器只做中继，同一局域网（或 overlay）的设备自动直连。

- 设计文档：[PLAN](docs/cross-device-dsh-plugin-PLAN.md)
- 进度记录：[PROGRESS](docs/cross-device-dsh-plugin-PROGRESS.md)
- 待办/想法：[IDEAS](docs/cross-device-dsh-plugin-IDEAS.md)
- 插件详情：[DETAIL](docs/DETAIL.md)

## 快速开始

1. 在 DSH 里安装本目录为 bundle（插件 → 添加 → 本地目录，或 `plugin_manager install_bundle`）。包名 `@local/pluribus`，Host 行 id `pluribus`。
2. 打开任一对话 → 「同乐者」标签页 → 创建房间；或点会话标题栏的「加入协作」。
3. 两台设备：都配置同一个 `relayUrl`（见 `cordis.patch.yml`）→ 自动发现后优先 **局域网直连**，否则走中继。
4. 没有中继也可以：在「同乐者」侧栏「局域网配对」生成 6 位配对码（10 分钟有效），把「地址:端口 + 配对码」发给对方，对方填进「对方地址」并连接。
5. 在房间里写 `@设备名 任务内容`，或让 Agent 调 `pluribus_mention` 工具。

## 模型工具（14 个）

`pluribus_list_devices`、`pluribus_list_rooms`、`pluribus_read_room`、`pluribus_send_message`、`pluribus_mention`、`pluribus_share_session_snapshot`、`pluribus_list_tasks`、`pluribus_task_status`、`pluribus_cancel_task`、`pluribus_join_session`、`pluribus_create_room`、`pluribus_invite_to_room`、`pluribus_rename_room`、`pluribus_leave_session`。

## 开发

```sh
node --test tests/          # 158 项测试
node relay/server.js        # 本地中继（可选）
```

中继部署与限制见 [relay/README.md](relay/README.md)；安全模型见 [docs/DETAIL.md](docs/DETAIL.md)。

## 从 dsh-xdev 改名

v0.2.0 起项目由 **dsh-xdev / XDev / 跨设备** 更名为 **Pluribus / 同乐者**：

| 旧 | 新 |
|---|---|
| 包名 `@local/dsh-xdev` | `@local/pluribus` |
| Host 行 id / 客户端 slot id `xdev` | `pluribus` |
| 工具 `xdev_*` | `pluribus_*` |
| RPC `/api/xdev`、LAN/中继 WS 路径 `/xdev` | `/api/pluribus`、`/pluribus` |
| 状态目录 `$DSH_HOME/storages/xdev` | `$DSH_HOME/storages/pluribus`（首次启动自动迁移旧状态，旧文件保留） |
| 中继环境变量 `XDEV_*` | `PLURIBUS_*` |
| 消息签名挑战 `xdev-msg:` / `xdev-lan-hello:` | `pluribus-msg:` / `pluribus-lan-hello:`（仍接受旧签名） |
| 并入会话行 `source.kind: "xdev"` | `"pluribus"`（旧会话里的 `xdev` 行保留） |

两端需同时升级到 0.2.0；旧版客户端不识别新路径与新签名。
