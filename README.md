# Pluribus（同乐者）— 跨设备协作插件

名字取自拉丁语「E pluribus unum」（合众为一）。

剧里，一场病毒把 99.9999% 的人类连成一个和平、快乐、没有谎言的蜂巢意识「融合（The Joining）」，地球上只剩 13 个孤独的免疫者。剧外，dsh-pluribus 把多台 DeepSeek Harness 设备连起来，多台设备、多个 Agent，合起来像一个团队。区别只有一处：这里的「融合」完全自愿，你随时可以退房，也不会有人微笑着劝你放弃自己的会话。

如果你手上有好几台机器、好几个 Agent，却还在手动复制粘贴上下文、来回切窗口派活，那你大概就是那个孤独的免疫者。

装上之后能做的事：

- 在 DSH 的**原生会话输入框**里打字：消息只在原生会话页看，不加额外的聊天页。
- 输入框左边的独立 `@` 按钮 → 选「全体成员 / 分组 / 设备」→ 插入纯文本 `@名字 `，决定派给谁；不写 `@` 就只留在本机。
- 在原生输入框写 `@设备名 任务内容`，被 @ 的设备用它绑定的会话接着干，结果回到各自的原生会话。
- 配对自动发现：局域网设备互相可见，一键「邀请配对」，对方在 DSH 界面里填上配对码即可；传统「IP + 配对码」仍可用。
- 服务器只做中继；同一局域网或 overlay 内的设备自动发现后优先直连，隐私和延迟都留在本地。
- 没有中继也能连：6 位配对码，10 分钟内有效，像一场限时的自愿同化。

它不是记忆插件，是一张跨设备、多 Agent 的协作网。

---

## 剧情设定 vs 插件功能

| 《Pluribus》剧情 | dsh-pluribus 插件 |
|---|---|
| 99.9999% 人类融合成蜂巢意识 | 多台 DSH 设备进入同一个房间 |
| 地球上仅剩 13 个免疫者 | 没配对、没进房间的单机 Agent |
| 蜂巢统一协调行动 | `@设备名 任务内容`、`pluribus_mention` 派活 |
| 共享意识、没有秘密 | 消息可并入会话、房间内共享上下文 |
| 「为你好」的强制同化 | 局域网配对码 / 房间邀请，自愿加入，可随时退出 |
| 集体很和平，但个体可能痛苦 | 集体很高效，但你会被队友疯狂 @ |

---

## 核心特性

- **原生会话承载**：消息只在 DSH 原生会话页看，输入只用原生输入框；房间消息以 `source.kind: 'pluribus'` 的 `user/message` 行出现，气泡上方带来源头（设备名 · IP:端口 · 传输 · 时间 · 类型）。不再有「同乐者」会话标签页，也没有头部「加入协作」胶囊。
- **`@` 派发**：输入框左侧独立 `@` 按钮 → 独立成员浮层（全体成员 / 分组 / 设备，带搜索）→ 插入纯文本 `@名字 `。`@全体成员` = 含本机、每台设备各执行一次；`@分组`/`@设备` 只派给对应 agent；不写 `@` = 只在本机。
- **`/指令` 优先**：`@设备 /goal 做完 X` 这种写法会在目标设备上**静默执行**同名的白名单斜杠命令（默认 `goal`、`plan`，可配置 `commandWhitelist`）；非白名单退化为文本任务。`/goal @目标 …` 不支持，指令请写在 `@` 之后。
- **管理页（唯一管理入口）**：侧栏「同乐者」→ 本机（改名/地址/设置）、配对（自动发现 + 邀请 + 配对码 + 手动 IP）、设备（在线/传输/踢出）、分组（分享、增删改）、房间（增删改/邀请/移除成员/绑定会话）、任务。会话页不再暴露房间切换。
- **会话融合但不夺舍**：对端房间消息并入你绑定的会话（不唤醒）；被 @ 时才 `agent.followup` 唤醒。本机原生输入只上行、不回显；本机 agent 的回合最终文本会同步回房间。
- **双连接模式**：配置同一个 `relayUrl`（见 [`cordis.patch.yml`](cordis.patch.yml)）就自动发现，优先局域网直连，失败再走中继；不配中继就用局域网配对码直连。UDP 8789 发现 + 心跳在线性（30s 无心跳即离线）。
- **18 个模型工具**：`pluribus_list_devices`、`pluribus_list_rooms`、`pluribus_read_room`、`pluribus_mention`、`pluribus_list_groups`、`pluribus_manage_group`、`pluribus_delete_room`、`pluribus_kick_device` 等，让 Agent 自己也能感知房间、读历史、点名其他设备。

<details>
<summary>完整工具列表</summary>

`pluribus_list_devices`、`pluribus_list_rooms`、`pluribus_read_room`、`pluribus_send_message`、`pluribus_mention`、`pluribus_share_session_snapshot`、`pluribus_list_tasks`、`pluribus_task_status`、`pluribus_cancel_task`、`pluribus_join_session`、`pluribus_create_room`、`pluribus_invite_to_room`、`pluribus_rename_room`、`pluribus_leave_session`、`pluribus_delete_room`、`pluribus_kick_device`、`pluribus_list_groups`、`pluribus_manage_group`

</details>

---

## 快速开始

1. **安装**：DSH 里 插件 → 添加 → 本地目录，或 `plugin_manager install_bundle`。包名 `@local/pluribus`，Host id `pluribus`。**两端都需 0.3.0**（新增 frame 类型，旧版不识别）。
2. **配对**：侧栏「同乐者」管理页 →「配对」：同一局域网的设备会自动出现在「发现的设备」里 → 点「邀请配对」→ 对方 DSH 界面弹出小消息弹窗（填本机配对码 + 对方的配对码）→ 配对成功、自动加入默认「同乐者」房间。传统方式仍可用：生成 6 位配对码（10 分钟有效）+ 「地址:端口」手动配对。防火墙需放行 **TCP 8788**（LAN WS）与 **UDP 8789**（发现）；跨网段广播可能不通，请用手动方式。
3. **加入会话**：在管理页把某个会话绑定到房间（`/pluribus join [房间]` 也可）。绑定后，原生输入框里打的字就是房间消息；对端消息也会出现在这个原生会话里。
4. **派活**：输入框左边点 `@` 选目标 → 插入 `@设备名 ` → 写任务；或被 @ 的设备自己处理。`@设备 /goal 做完 X` 会静默执行白名单指令。
5. **有中继**：两台设备配同一个 `relayUrl`，自动发现后优先局域网直连；没有中继也能用（局域网直连）。
6. **命令**：`/pluribus join|leave|say <文本>|pair|status|group add|rm|list`（不产生模型消息）。

---

## 安全提示 /「为你好」警告

本插件不会消除你的 bug，也不会承诺无痛开发，更不会替你决定什么是幸福。

它只负责把多台设备和多个 Agent 连成一个协作团队。如果某个 Agent 开始以「为你好」的名义强行同步你的配置、覆盖你的会话，请记住你仍然是那个免疫者：退出房间、断开配对，或者干脆拔网线。

---

## 文档

- 设计文档：[PLAN](docs/pluribus-PLAN.md)
- 进度记录：[PROGRESS](docs/pluribus-PROGRESS.md)
- 待办/想法：[IDEAS](docs/pluribus-IDEAS.md)
- 插件详情：[DETAIL](docs/DETAIL.md)
- 返工计划（进行中）：[REWORK v3](docs/pluribus-REWORK-PLAN-v3.md)

---

## 开发

```sh
node --test tests/          # 294 项测试
node relay/server.js        # 本地中继（可选）
```

中继部署与限制见 [relay/README.md](relay/README.md)；安全模型见 [docs/DETAIL.md](docs/DETAIL.md)。

<details>
<summary>从 dsh-xdev 改名（v0.2.0）</summary>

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

两端需同时升级到 0.2.0 或更高；旧版客户端不识别新路径与新签名。

## v0.3.0 返工（@ 派发 · 原生会话承载 · 自动发现配对）

- 删除「同乐者」会话标签页与头部「加入协作」胶囊；新增 `conversation.input.left`（`@` 按钮）、`conversation.input.overlay`（成员浮层）、`conversation.chat.user.before`（来源头）、`conversation.input.placeholder`、`conversation.composer.dock`（待确认任务条）、`shell.overlay`（配对弹窗）与 `main`/`sidebar.panellist` 管理页。
- 新增 FRAME：`pair.invite`/`pair.accept`/`pair.reject`/`pair.revoke`、`group.sync`、`dispatch`、`room.deleted`、`room.memberRemoved`、`peer.blocked`；新增 RPC：`discovery.list`、`pair.invite`、`pair.invites`、`pair.respond`、`groups.list`、`group.create/update/delete`、`room.delete`、`room.kick`、`peer.remove`；新增 4 个工具。
- 迁移：设备名 `'DSH Device'` → `os.hostname()`；`dispatchPolicy: confirm` → `auto`（已无原生确认 UI）；无房间时会话/配对自动进默认「同乐者」房间（id `room-default`）。
- DSH Go：单一入口（`composer.actions` 一个「同乐者」），面板分「配对 / 设备 / 分组 / 房间」；扫码能力待验证（无 bridge 时降级为地址+配对码）。
- 详细计划：[REWORK v3](docs/pluribus-REWORK-PLAN-v3.md)。

</details>

---

E pluribus unum.
合众为一，但保留退出键。
