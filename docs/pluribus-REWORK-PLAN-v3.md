# Pluribus 返工计划 v3（@ 派发 · 原生会话承载 · 自动发现配对）

> 基线：`@local/pluribus` 0.2.2（`af84a5e`），运行版 DSH **0.3.0-rc.3**（`cordis_inspect` Runtime.getVersion 实测），Web GUI `http://127.0.0.1:51945`。
> profile 以 `link:` 安装本目录（`~/.dsh/profiles/desktop/package.json`）→ 改 Host 侧文件热重载；改 `client.js` 必须刷新页面。
> **本文件是唯一权威**。`pluribus-REWORK-PLAN.md`(v1)、`pluribus-REWORK-PLAN-v2.md` 保留仅作对照，其中结论已被实测更正（见 §0）。
> 所有 DSH API 事实见 §7，均已对安装版源码/README 核实，不要凭记忆改。

## 0. v1 / v2 中已被更正的结论

| 旧说法 | 实际（已核实） |
|---|---|
| 默认名兜底读 `process.env.HOSTNAME` | Node 里该变量**不存在**（实测 `undefined`），必须用 `os.hostname()` |
| 只需修 `parseMentions` | `stripMentions` 同样按 `\S+` 删 token：`@DSH Device hi` → `"Device hi"`，会吃掉半句 |
| 「新增支持 deviceId 提及」 | 现在 `@<deviceId>` 解析结果就是 `[]`（只按 name 匹配） |
| 「对端没回音 = confirm 机制」 | 目标端 `confirm` 分支只 `emit('task-pending')`，**不 `reportTaskUpdate`**；发送端从不发 `task.create` → 发送端 `tasks:0` 不能证明未送达 |
| 未提在线性 | 对端 `lastSeen` 已 1h43m 前、`/healthz` 不可达，但 `online` 写死 `true`、UI 圆点写死 `on` |
| 未提重连/同步 | `dialLanPeers()`、历史同步、outbox flush **都只在 relay 事件里触发**，而 `relayUrl` 为空 → 一次都跑不到 |
| 未提 relay 覆盖 peers | relay `welcome`/`devices` 直接整体替换 `state.peers` → 拉黑会被冲掉 |
| 「本机房间消息也回显」 | 原生用户消息已在会话里，回显会重复 → 本机消息**不**回显 |
| 「进入提示用 system 行」 | `system/message` 在 Chat 里有折叠/隐藏规则，行为不可控 → 统一 `user/message` + `source.kind:'pluribus'`，用 `conversation.chat.user.before` 渲染头部 |
| 未提「删标签页会删掉唯一确认入口」 | `TaskCard`（允许/拒绝）只在 `PluribusView` 里 → 必须先有原生确认 UI 再删标签页 |

## 1. 目标与成功标准

**目标**：把 Pluribus 从「自带聊天页的半成品」改成「DSH 原生会话里的 @ 派发层」——消息只在原生会话页看，输入只用原生输入框，`@` 决定派给谁，配对能自动发现、一键邀请。

**成功标准**
1. 配对：A 在管理页发现 B → 点「邀请配对」→ B 的 DSH 界面弹出小消息弹窗（请求 + 本机配对码 + 「对方配对码」输入框）→ B 填 A 的码 → 成功、弹窗自动消失；填错 → 不消失、可重试。传统「IP + 配对码」仍可用。配对一次后重启/断网再连**不需要重新配对**。
2. 会话：原生输入框打字 → 房间内所有设备都能在**自己的原生会话**里看到（不唤醒对端 agent）；对端 agent 回复同样回到会话。
3. 派发：输入框左侧独立 `@` 按钮 → **独立**成员浮层（全体成员 / 分组 / 设备，与原生 `@` 文件菜单、`/` 命令菜单互不干扰）→ 选中插入纯文本 `@名字 `。不写 `@` = 只给本机；`@全体成员` = 含本机、每台设备各执行一次；`@分组`/`@设备` = 只派给对应 agent。
4. 指令：消息里带 `/指令` 时**指令优先**——在目标设备上真实执行同名斜杠指令（白名单），默认**静默执行**；非白名单指令退化为文本任务。
5. 管理：同乐者独立页是**唯一管理页**（本机改名、配对、设备踢出、分组增删改、房间增删改、成员移除、设置）；会话页**没有**「同乐者」标签页、**没有**头部「加入协作」胶囊。
6. DSH Go：只有一个入口胶囊；面板含配对（优先扫码，不能则降级地址+码）、设备、分组、房间。
7. 回归：`node --test tests/` 基线 **168/168** 不得回退。

## 2. 已确认的产品决策

| 项 | 决定 |
|---|---|
| 成员粒度 | **设备级**（对端用它绑定的会话，没有则新建） |
| 房间 | **保留**，只在同乐者独立页管理；会话页不暴露房间切换 |
| 普通消息可见性 | 所有设备都能看到，但**不唤醒**（只有被 `@` 的才执行） |
| `@全体成员` | **含本机**，不限次数 |
| `/指令` + `@` | **白名单真执行**；非白名单 → 文本任务 |
| `@` 浮层 | **独立 `@` 按钮 + 独立浮层**，与原生 `@`/`/` 菜单彼此独立 |
| 分组 | **全网共享，任一设备可改**；内置「本地」= 本机 |
| 远程派发确认 | **配对后默认自动**（`dispatchPolicy: auto`），管理页可按设备改回 `confirm` |
| Go 端配对 | **内置扫码**（能力待验证，不能则降级） |
| 消息呈现 | **群聊气泡风格**（原生用户气泡 + 气泡上方的设备名/IP/时间/标签头） |
| 配对弹窗 | 小消息弹窗，DSH 界面弹出；成功自动消失、失败保留可重试；**不依赖**弹窗，管理页同样可配对 |

## 3. 关键设计决定

### 3.1 指令格式：`@目标 /指令 参数`（mention 在前），不支持 `/goal @目标 内容`

已核实：
- 输入机只在 `trimmed.startsWith('/')` 时进入裁决（`dsh-client-ui-conversation/src/client/input/machine.ts`），**以 `@` 开头的草稿直接作为普通用户消息发送** → 通过 `ctx.on('session/event')` 的 `user/message`（`source.kind==='user'`）可靠拿到全文，**无需拦截**。
- `/goal @X …` 会被原生 `goal` 命令源先认领（`adjudicate()` 按 trigger 源**注册顺序**轮询，首个非 `undefined` 获胜，Pluribus 无法保证先注册），且 `command/run` 在 handler 之前**已提交**（post-commit 事件流，无法否决）→ 本地必然执行、远程派发不可控。

规则：先吃掉开头的若干 `@目标` token；剩余文本以 `/name` 开头且 `name` 在白名单 → **指令派发**（`name` + `args`），其后全部文本都是该指令参数；否则 → **文本任务**。`/goal @X …` 不拦截，只在 placeholder 与 `@` 浮层底部提示「指令请写在 @ 之后」。

### 3.2 「指令执行默认隐藏」

`ctx.commands.find(agent, name)` 返回**含 `handler` 的定义**；`ctx.commands.execute()` 才追加 `command/run`/`command/done`（Chat 会据此渲染命令行）。
- 默认 `remoteCommandMode: 'silent'`：直接 `definition.handler({ commandId, agent, rawInput, attachments: [], signal })` → 不产生命令行；随后追加一条 `pluribus` 提示行作审计痕迹（人可见、模型可见）。
- 可选 `'logged'`：走 `ctx.commands.execute(agent, '/name args', [], signal)`。
- 白名单默认 `['goal','plan']`，配置 `commandWhitelist` 可扩展。

### 3.3 对方只需要知道自己被 @ 了

目标设备提示前缀固定：`【同乐者 · 你被 @ 了】来自 <设备名>（<IP:端口>，<LAN/中继>）`，保留「不可信外部输入」警示；文本任务走 `agent.followup()`（唤醒），普通房间消息走 `session.append`（不唤醒）。

### 3.4 消息与唤醒分流（防回环）

| 来源 | 房间消息 | 唤醒？ | 本机会话 |
|---|---|---|---|
| 本机原生 `user/message`（`source.kind==='user'`） | 上行 | 仅本机（原生已处理） | 已是原生行，**不再回显** |
| 本机 `turn/end` 最终文本（`syncAgentReplies` 开） | `agent-reply` | 否 | 不回显 |
| 对端房间消息（无 mention） | — | **否** | 追加 `source.kind:'pluribus'` 提示行 |
| `@目标` 文本任务 | 留痕 | **是**（目标设备） | 追加提示行 + 结果回写 |
| `@目标 /指令` | 留痕 | 静默执行命令 | 追加提示行 + 结果回写 |

回环防护：只有 `source.kind==='user'` 才上行；Pluribus 自己追加的行一律 `source.kind:'pluribus'`；有 task 在跑的会话跳过通用 `agent-reply` 同步。

## 4. 信息架构（改造后）

```
DSH 原生会话页（唯一聊天界面）
  ├─ 左侧工具行：独立 @ 按钮（conversation.input.left）→ 独立成员浮层（conversation.input.overlay, id=pluribus-members）
  ├─ 气泡上方：conversation.chat.user.before 按 source.kind==='pluribus' 渲染「头像 · 设备名 · IP:端口 · 传输 · 时间 · 类型」
  ├─ 输入框提示：conversation.input.placeholder（已加入房间 X / 指令写在 @ 之后）
  ├─ composer 下方：conversation.composer.dock（待确认任务条；未送达提示）
  ├─ 斜杠命令：/pluribus join|leave|say|pair|status|group（ctx.commands.register，不产生模型消息）
  └─ 没有「同乐者」标签页、没有头部「加入协作」胶囊

同乐者管理页（sidebar.panellist + main key=pluribus，唯一管理入口）
  ├─ 本机：改名（草稿+保存）、IP:端口、LAN/中继、策略
  ├─ 配对：自动发现的局域网设备 → 邀请配对；生成配对码；输入「对方地址 + 对方配对码」；待处理邀请
  ├─ 设备：在线（按 lastSeen）、传输、IP、解除配对（踢出 + 拉黑）
  ├─ 分组：新建 / 改名 / 删除 / 勾选成员（全网共享）
  ├─ 房间：新建 / 改名 / 目标 / 删除 / 邀请 / 移除成员 / 绑定会话（打开会话）
  └─ 任务：进行中 / 最近完成

全局弹窗（shell.overlay）
  └─ 配对请求小弹窗：对方信息 + 本机配对码 + 「对方配对码」输入 + 确认/拒绝；成功自动消失，失败保留可重试

DSH Go：单一入口胶囊 + 面板（配对[扫码优先] / 设备 / 分组 / 房间）
```

## 5. 分阶段实施

### P0 地基与配对（Host / 协议）

| # | 改动 | 验收 |
|---|---|---|
| 0.1 | 工具返回值清洗（`JSON.parse(JSON.stringify(v))`）；`addRoomMessage` 仅在有值时写 `replyTo/taskId/sessionId` | `pluribus_read_room` 不再报 `INVALID_TOOL_OUTPUT`；新增「工具返回值 JSON 往返深度相等」测试 |
| 0.2 | mention 解析重写（设备名/分组名/deviceId 最长优先、大小写不敏感、边界校验、`@all`/`@全体`/`@全体成员`）；`stripMentions` 按已匹配 token 精确剥离 | `@DSH Device hi` 命中；`@MacBook Pro 跑测试` 命中且正文 `跑测试`；`@<deviceId> hi` 命中；未知 `@foo` → `[]` |
| 0.3 | 设备名：默认 `os.hostname()`；`setDeviceName` 校验（非空、无 `@`、≤32）；与本机重名的对端显示名加 ` (2)`；旧 state `'DSH Device'` 迁移 | 重启后不再是 `DSH Device`；重名有后缀 |
| 0.4 | 在线性：`lan.ping/pong` 心跳（服务端已实现、当前无人调用）；`online` 由 `lastSeen`（>30s 离线）计算；定时 10–15s `dialLanPeers()`；LAN (re)connect 后也 `syncRoomHistoryAfterConnect()`；`sendFrame` 失败入 outbox 并**在 LAN 恢复时也 flush** | 拔网线再插上自动恢复；UI 不再假在线 |
| 0.5 | 配对协议修复：拨号方 `expectDeviceId=null` → 收帧 `id=null` 被丢弃；在 `lan.welcome` 后把 conn 绑到真实 deviceId；`pairViaLan` 返回 Promise；**UI 传「对方配对码」** | A 生成码 → B 填 A 的地址+码能配上，且 B 能收到 A 的消息 |
| 0.6 | 自动发现 + 邀请：UDP 广播/单播（`node:dgram`，`discoveryPort` 默认 8789，5s 一次）信标；维护 `discovered`（15s 过期）；A 点「邀请配对」→ 单播 `pair.invite`（含 A 的 addrs/port、`inviteId`、5 分钟过期）→ B 存 `pendingInvites` 并弹窗；B 提交 A 的码 → 走现有 `lan.hello.pairCode` 通道 → 双方落盘 peers + 公钥 → **自动加入默认全局房间**并互发 `room.invite` → 立即同步历史 | 不手输 IP 也能配对；配对后双方在同一默认房间 |
| 0.7 | 配对弹窗（`shell.overlay`，root 作用域）：对方信息 + 本机配对码 + 「对方配对码」输入 + 确认/拒绝；成功自动消失、失败保留可重试；管理页同功能 | 任意页面都能弹出；失败不消失 |
| 0.8 | 任务可见性：`confirm` 分支也 `reportTaskUpdate`；发送端建本地 task（`status:'sent'`）并随 `task.update` 推进；`dispatchPolicy` 默认 `auto`，旧 `confirm` 迁移（当前没有原生确认 UI，留着等于死锁） | 发送端 `pluribus_list_tasks` 能看到「已发送/等待确认/运行中/完成」 |
| 0.9 | 默认全局房间：无房间时创建「同乐者」房间，新配对设备自动加入；会话未指定房间时绑定到它 | 配对后无需手动建房即可对话 |

### P1 会话承载与 @ 派发

| # | 改动 | 验收 |
|---|---|---|
| 1.1 | 分组数据模型 + 同步：`state.groups`；内置「本地」= 本机（不落盘为共享分组）；CRUD 广播 `group.sync`（整表快照 + `rev`，LWW，删除用 tombstone）；任一设备可改 | A 建的分组 B 能看到并可改；删除后两端消失 |
| 1.2 | 目标解析 `resolveTargets(text, {devices, groups, selfId})` | `@全体成员`/`@本地`/`@设备2`/`@某分组` 解析正确、去重 |
| 1.3 | 原生输入上行：`onSessionEvent` 监听 `user/message`，**仅** `source.kind==='user'`（实测还有 `runtime-context`/`ptc-mode`/`skill-catalog`/`time-context`/`retry`，必须排除）、会话已绑定房间、文本非空 → 房间消息 + 解析目标；本机消息**不**回显 | 绑定后打字对端房间收到；插件追加的行不被转发 |
| 1.4 | 对端消息下行：保留 `passiveMerge`，补 system 行与本机可见性；进入/离开/被踢 → 追加提示行（含设备名 + IP:端口） | 对端上线会在本机会话出现「设备名（IP）已进入」 |
| 1.5 | 派发：新增 `FRAME.dispatch`；发送端为每个目标设备建 task；目标端文本 → `pickOrCreateSession` + `agent.followup()`（带「你被 @ 了」前缀）；指令 → 白名单静默执行；结果 `turn/end` → 房间消息 + `task.update`；链深上限沿用 `maxChainDepth` | `@设备2 跑测试` 设备2 被唤醒并回结果；`@设备2 /goal 做完 X` 设备2 静默建 goal 并回结果 |
| 1.6 | 派发回执：派发后立即在本会话追加 `pluribus` 提示行（派给谁、是否含本机、指令名、是否静默）；未送达标注「等待上线」 | 会话里能看到派发结果；模型不会重复执行 |
| 1.7 | 本机回复同步：`turn/end` 最终文本 → `agent-reply`（`syncAgentReplies` 默认开；有 task 在跑的会话跳过） | 对端能在会话里看到本机 agent 回复 |
| 1.8 | 删除 `conversation.view`（`PluribusView`）与 `conversation.session.header.utilities`（`JoinButton`）注册；保留 `main` + `sidebar.panellist` | 会话页无「同乐者」标签、无头部胶囊 |
| 1.9 | 原生渲染：`conversation.chat.user.before`（chain，`select: owner => owner.source?.kind === 'pluribus' ? owner.source : null`）渲染头像/设备名/IP:端口/传输/时间/类型；`conversation.input.placeholder`；`conversation.composer.dock` 待确认任务条 + 未送达提示 | 房间消息带来源头；待确认任务能在对话页批准 |
| 1.10 | 独立 `@` 按钮 + 浮层：`conversation.input.left` 注册按钮；`conversation.input.overlay`（id `pluribus-members`, order 10，与原生 `slash-menu` order 0 / `command-popup` order 1 互不干扰）渲染「全体成员 / 分组 / 设备（在线点 · IP · 传输）」+ 搜索 + 「管理分组…」；选中插入**纯文本** `@名字 `（`inputActions.insertText(text, captureInsertion())`，降级 `SessionInput.setDraft`，再降级提示手动输入）；只在打开时接管 ↑↓/Enter/Esc | 点 `@` 出我们的浮层；原生 `@` 文件菜单、`/` 命令菜单行为不变 |
| 1.11 | 斜杠命令 `/pluribus`（不产生模型消息）：`join [房间]`、`leave`、`say <文本>`（只发房间不唤醒）、`pair`、`status`、`group add|rm|list` | `/pluribus status` 在会话里返回状态文本且不产生模型消息 |

### P2 管理页（唯一管理入口）

| # | 改动 | 验收 |
|---|---|---|
| 2.1 | 管理页重写：本机（改名草稿+保存、地址、状态、设置）、配对（发现列表+邀请、生成码、输入地址+对方码、待处理邀请）、设备（在线/传输/IP/踢出）、分组（增删改、成员勾选）、房间（新建/改名/目标/删除/邀请/移除成员/绑定会话→`uiWorkspace.openSession`）、任务 | 所有管理动作在管理页可完成；`applySnapshot`/`applyPanelSnapshot` **不再覆盖**改名草稿 |
| 2.2 | Host 新增 RPC + 工具：`room.delete`（owner，广播 `room.deleted`，各端删房间+消息+解绑）、`room.kick`（owner，广播 `room.memberRemoved`）、`peer.remove`（断 LAN、从 peers/房间/分组移除、写入 `state.blocked`，并在 `acceptLanHello`/`onPeerFrame`/`handleIncomingRoomMessage`/relay `welcome`+`devices` 里过滤）、`group.create/update/delete`、`groups.list`；工具 `pluribus_delete_room`、`pluribus_kick_device`、`pluribus_list_groups`、`pluribus_manage_group` | 踢出后对方无法再连、消息不再到达；中继不会复活被拉黑设备；删房间两端同步消失 |
| 2.3 | 破坏性操作二次确认（删房间、踢人、解除配对）；被踢方保留历史但不再收消息 | 误点不会直接生效 |

### P3 DSH Go

- `dshGo.contributes` 只留**一个**入口（建议 `composer.actions` 一个「同乐者」；删 `composer.strip`）；为每个非静态 id 注册 `on(id)`（当前两个入口都没有处理器）；面板改为「配对 / 设备 / 分组 / 房间」，去掉 keyValue 状态墙；`views/pluribus.json` 精简为 v1 兜底（无 `$` 绑定）。
- **扫码**：二维码 `pluribus://pair?host=…&port=…&code=…&deviceId=…`。bridge 有摄像头/图片能力 → 内置扫码；否则降级为「显示本机地址 + 配对码文本」。**该能力无法在本机验证**（无 dsh-Go 源码/bridge/adb），标为待验证，不阻塞 P0–P2。
- 清单预算按第三方标准复核（`composer.actions ≤ 2`、`composer.strip ≤ 1`、`panels ≤ 4`、id 跨插槽唯一、按语言计码点上限、面板 32768 B / 120 节点 / 深度 8、静态 effect 仅 `insert|command|open|link|copy|toast`），落地前用实际 bridge `check.mjs` 复核。

### P4 验证、迁移、发布

- **单测**（基线 168/168）：`protocol`、`lan`、`discovery`、`host`（上行过滤、派发、静默命令、room.delete/kick/peer.remove/blocked、lossless、迁移）、`client`（不注册 view/胶囊、@ 浮层插入、改名草稿、配对弹窗成功/失败、管理页 CRUD）、`dshgo`（单入口 + `on(id)`）。`tests/client.test.mjs` 中「注册了 view 与胶囊」的断言改写为「不注册」；`tests/dshgo.test.mjs` 补 `on(id)`。
- **双端实机**（对端 Linux `192.168.5.62:8788`，**当前离线**）：发现→邀请→弹窗填码→自动进默认房间→原生输入→对端收到→`@` 派发→结果回显；再验改名、踢出、删房间、分组。
- **迁移**：设备名 `'DSH Device'` → `os.hostname()`；`dispatchPolicy: confirm` → `auto`；无房间则建默认全局房间；旧 `source.kind:'pluribus'`/`'xdev'` 行保留可渲染。
- **版本 0.3.0**（新增 frame 类型 + IA 变更，**两端必须同升**）；更新 README / DETAIL / PROGRESS / IDEAS。

## 6. 数据结构与接口变更（汇总）

**state.json 新增**：`groups{}`、`blocked[]`、`pendingInvites{}`、`settings.remoteCommandMode('silent'|'logged')`、`settings.syncAgentReplies(bool)`、`settings.commandWhitelist(string[])`；`discovered` 只在内存。

**FRAME 新增**：`pair.invite`、`pair.accept`、`pair.reject`、`pair.revoke`、`group.sync`、`dispatch`、`room.deleted`、`room.memberRemoved`、`peer.blocked`。

**RPC 新增**：`room.delete`、`room.kick`、`peer.remove`、`groups.list`、`group.create`、`group.update`、`group.delete`、`pair.invites`、`pair.respond`、`pair.invite`、`discovery.list`。

**工具新增**：`pluribus_delete_room`、`pluribus_kick_device`、`pluribus_list_groups`、`pluribus_manage_group`（并修 lossless JSON）。

**客户端槽位**：`conversation.input.left`（@ 按钮）、`conversation.input.overlay`（成员浮层）、`conversation.chat.user.before`（来源头）、`conversation.input.placeholder`、`conversation.composer.dock`、`shell.overlay`（配对弹窗）、`main` + `sidebar.panellist`（管理页）；**移除** `conversation.view`、`conversation.session.header.utilities`。

## 7. 已核实的 DSH API 事实（交接用）

- 会话追加：`session.append('user/message', {role:'user', content:[{type:'text',text}], source:{kind}}, {surfaceOp:'append'})`；surface 事件必须带 `surfaceOp`（`tests/merge-roundtrip.test.mjs` 在 DSH 运行时下通过）。
- 唤醒 vs 不唤醒：`agent.inject(msg)` 不唤醒；`agent.followup({content, source})` 排队下一轮并唤醒；`agent.cancel(cause)`。
- Agent/会话：`ctx.agents.get(id)` → Agent；`ctx.agents.create/resume` → `AgentHandle`（`.agent`）；`ctx.sessionController.create({cwd, agentPreset?})` → `{sessionId}`；`ctx.sessionController.resolveAgent(id)` → `{agent}|{error}`。
- 事件：`ctx.on('session/event', (session, event) => …)`；`user/message` 的 `event.data` = `{content, source, role, id}`；`turn/end` 的 `data.reason.kind ∈ completed|aborted|error`。本机会话日志里真实存在的 `source.kind`：`user`、`runtime-context`、`ptc-mode`、`skill-catalog`、`time-context`、`retry`。
- 命令：`ctx.commands.register({name, description, input?:{hint}, handler})`，handler 收到 `{agent, rawInput}`，返回 `{kind:'success'|'error', text?}`，**不产生模型消息**；`ctx.commands.execute(agent, line, attachments, signal)` 会追加 `command/run`+`command/done`；`ctx.commands.find(agent, name)` 返回**含 `handler` 的定义**（静默执行依据）；可监听 `commands/change`。
- 输入机：只有 `trimmed.startsWith('/')` 才裁决，否则作为普通消息发送；`adjudicate()` 按 trigger 源注册顺序轮询 `matchEnter`，首个非 `undefined` 获胜。
- 槽位（名称/类型已核对）：`conversation.chat.user.before`（chain，owner `{source, kind:'user'|'steering'}`，渲染在用户气泡上方）、`conversation.input.left`/`right`（list，composer 工具行）、`conversation.input.overlay`（list，composer 卡片内浮动层，固定定位需 portal 到 body）、`conversation.input.placeholder`（chain，按 `sessionId` 匹配）、`conversation.composer.dock`（list，composer 下方）、`shell.overlay`（list，root 全局浮动层）、`main`（keyed）+ `sidebar.panellist`（list）；链式 `select` 必须是 owner 的纯函数。
- 工具返回值必须是 lossless JSON（含 `undefined` → `INVALID_TOOL_OUTPUT`）。
- 客户端服务：`ctx.sessions.scope(sessionId)`、`ctx.uiWorkspace.openSession(target)`、`ctx.layout.selectPanel(id)`、`ctx.locale.register/bind`。

## 8. 风险、边界与外部条件

1. **对端必须升级到 0.3.0**（新 frame 类型），且无头 Linux 无人点确认 → 保持 `auto`。
2. **防火墙**：需放行 TCP `8788`（LAN WS）+ UDP `8789`（发现）；跨网段/EasyTier 可能不通广播 → 保留手动「IP + 配对码」。
3. **`relayUrl` 为空**：跨网/手机场景仍需中继；本轮不强制引入。
4. **消息量**：所有房间消息都进所有绑定会话（不唤醒），长期可能堆积 → 保留 `mergeLimit` 与每房间 2000 条上限。
5. **本机模型仍会看到 `@…/goal …` 原文**（要求「模型也能看到」）→ 靠派发后的提示行避免重复执行；不拦截本地模型。
6. **DSH Go 扫码能力未知**（无 bridge/源码/adb 可验证）→ P3 标为待验证，不阻塞。
7. **命令静默执行**跳过 registry 生命周期日志与附件准入 → 仅限白名单指令，默认 `silent` 可切 `logged`。
8. 附件分享、Windows 实机联调不在本轮范围。

## 9. 交接纪律

- 严格按 P0 → P1 → P2 → P3 → P4；**每步**跑自己拥有的测试文件，波次边界由主会话跑全量；不要一次改完再测。
- 改 Host 侧（`core.js`/`lan.js`/`index.js`/`protocol.js`/新增 `discovery.js`）保存即热重载；改 `client.js` **必须刷新 Web GUI**。
- 不要手工改 `~/.dsh/storages/pluribus/state.json`；用真实双端或测试里的临时 `DSH_HOME`。
- 需要 DSH 运行时的测试用 `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test <file>`。

## 10. 精确接口契约（并行子代理据此对齐，勿自行改名）

### 10.1 `src/shared/protocol.js`

```js
// 保持既有签名，只修行为
export function parseMentions(text, devices)      // devices: [{deviceId, name}]
export function stripMentions(text, matched)      // matched: [{name, deviceId}]，按已匹配 token 精确剥离；缺省时退回旧行为
// 新增
export function resolveTargets(text, { devices, groups, selfId })
// → { targets: [{ kind: 'all'|'group'|'device', id, name, deviceIds: string[] }], rest: string }
//   规则：开头连续 @token；@all/@全体/@全体成员 → kind:'all'（deviceIds = 所有已配对设备 + 本机）
//   分组/设备名最长优先、大小写不敏感、其后必须是边界（空白/标点/行尾）；deviceId 亦可；去重
export const FRAME = { ...既有, pairInvite:'pair.invite', pairAccept:'pair.accept', pairReject:'pair.reject',
  pairRevoke:'pair.revoke', groupSync:'group.sync', dispatch:'dispatch',
  roomDeleted:'room.deleted', roomMemberRemoved:'room.memberRemoved', peerBlocked:'peer.blocked' }
```

### 10.2 `src/host/core.js` 新增/变更方法

```js
// 设备与在线
setDeviceName(name)                       // 校验：非空、无 '@'、≤32
onlineOf(peer)                            // lastSeen 距今 ≤30s
// 分组
listGroups()                              // → [{id,name,memberDeviceIds,createdBy,updatedAt,rev}]
createGroup({ name, memberDeviceIds })    // → group
updateGroup({ groupId, name?, memberDeviceIds? })
deleteGroup({ groupId })
// 派发
dispatch({ roomId, text, targets?, sessionId, originMessageId })
// → { taskIds: string[], targets, command?: {name,args}, rest }
// 文本任务 → agent.followup；白名单指令 → 静默 handler（remoteCommandMode）
// 房间/成员
deleteRoom({ roomId })                    // owner only；广播 room.deleted
kickMember({ roomId, deviceId })          // owner only；广播 room.memberRemoved
removePeer({ deviceId })                  // 断 LAN + 从 peers/房间/分组移除 + blocked
ensureDefaultRoom()                       // 无房间时建「同乐者」
// 配对与发现
listDiscovered()                          // → [{deviceId,name,platform,lanPort,lanAddrs,lastSeen}]
invitePair({ deviceId })                  // 单播 pair.invite
listPairInvites()                         // → [{inviteId, from, expiresAt}]
respondPairInvite({ inviteId, code, accept })
// 设置
setSettings(patch)                        // 新增键：remoteCommandMode / syncAgentReplies / commandWhitelist
```

### 10.3 RPC（`index.js` `handleRpc`）

| method | payload | 返回 |
|---|---|---|
| `discovery.list` | `{}` | `listDiscovered()` |
| `pair.invite` | `{deviceId}` | `{inviteId}` |
| `pair.invites` | `{}` | `listPairInvites()` |
| `pair.respond` | `{inviteId, code, accept}` | `{ok, error?}` |
| `groups.list` | `{}` | `listGroups()` |
| `group.create` | `{name, memberDeviceIds}` | group |
| `group.update` | `{groupId, name?, memberDeviceIds?}` | group |
| `group.delete` | `{groupId}` | `{ok:true}` |
| `room.delete` | `{roomId}` | `{ok:true}` |
| `room.kick` | `{roomId, deviceId}` | room |
| `peer.remove` | `{deviceId}` | `{ok:true}` |
| `events.poll` | `{}` | 既有 + `groups`、`discovered`、`pendingInvites`、`blocked` |

### 10.4 FRAME 载荷

```js
{ type:'pair.invite', inviteId, from:{deviceId,name,platform,lanPort,lanAddrs}, expiresAt }
{ type:'pair.accept'|'pair.reject'|'pair.revoke', inviteId, from:{deviceId,name} }
{ type:'group.sync', groups:[{id,name,memberDeviceIds,createdBy,updatedAt,rev,deletedAt?}], rev }
{ type:'dispatch', taskId, roomId, targets:[{kind,id,name,deviceIds}], kind:'text'|'command',
  command?:{name,args}, instruction, from:{deviceId,name}, originMessageId, depth }
{ type:'room.deleted', roomId, by }
{ type:'room.memberRemoved', roomId, deviceId, by }
{ type:'peer.blocked', deviceId }
```

### 10.5 发现信标（UDP，`node:dgram`）

```js
// 广播/单播，端口 discoveryPort（默认 8789），5s 一次，15s 过期
{ v:1, type:'pluribus.beacon', deviceId, name, platform, lanPort, lanAddrs:[...], ts }
```
安全约束：UDP 内容**不可信**，邀请只触发 UI 提示；实际信任仍必须走现有 6 位配对码 + `lan.hello.pairCode`（`takeLanPairCode`）。

### 10.6 配置键（`cordis.patch.yml` 新增，带默认值）

`discoveryPort: 8789`、`discovery: true`、`remoteCommandMode: 'silent'`、`syncAgentReplies: true`、`commandWhitelist: ['goal','plan']`。

### 10.7 客户端槽位注册（`client.js`）

```js
conversation.input.left        id:'pluribus-at'          order:60   // @ 按钮
conversation.input.overlay    id:'pluribus-members'     order:10   // 成员浮层（原生 slash-menu=0, command-popup=1）
conversation.chat.user.before chain, select: owner => owner.source?.kind === 'pluribus' ? owner.source : null
conversation.input.placeholder chain, select: owner => owner.sessionId ? <提示对象> : null
conversation.composer.dock    id:'pluribus-tasks'       order:20
shell.overlay                 id:'pluribus.pair-request'            // 配对弹窗
main                          key:'pluribus'                          // 管理页
sidebar.panellist             id:'pluribus'             order:30
// 移除：conversation.view / conversation.session.header.utilities
```

## 11. 子代理分工与波次（文件所有权严格互斥）

| 子代理 | 只能修改的文件 | 负责步骤 | 波次 |
|---|---|---|---|
| `protocol` | `src/shared/protocol.js`、`tests/protocol.test.mjs` | 0.2、1.2、FRAME 常量 | W1 |
| `transport` | `src/host/lan.js`、`src/host/discovery.js`(新)、`relay/ws-server.js`、`relay/server.js`、`tests/lan.test.mjs`、`tests/lan-rpc.test.mjs`、`tests/discovery.test.mjs`(新)、`tests/relay.test.mjs` | 0.4(传输侧)、0.5、0.6(传输侧) | W1 |
| `surface-a` | `index.js`（**仅** `tool()` 包装与工具列表，不加 RPC/命令）、`tests/tool-join.test.mjs`、`tests/tools-lossless.test.mjs`(新) | 0.1(工具侧) | W1 |
| `core-a` | `src/host/core.js`、`cordis.patch.yml`(仅新增配置键)、`tests/host-address.test.mjs`、`tests/rename-compat.test.mjs`、`tests/read-cursor.test.mjs`、`tests/messaging.test.mjs`、`tests/host-extra.test.mjs` | 0.1(消息字段)、0.3、0.4(核心侧)、0.6(核心侧)、0.8、0.9 | W2 |
| `core-b` | `src/host/core.js`、`tests/task-lifecycle.test.mjs`、`tests/merge-roundtrip.test.mjs`、`tests/snapshot.test.mjs`、`tests/encryption.test.mjs`、`tests/fuzz.test.mjs` | 1.1、1.3–1.7、2.2(核心方法) | W3 |
| `surface-b` | `index.js`、`tests/rpc-contract.test.mjs`(新)、`tests/command-pluribus.test.mjs`(新) | 1.11、2.2(RPC + 工具表面) | W4 |
| `client` | `client.js`、`locale/`、`tests/client.test.mjs`、`tests/branding.test.mjs` | 0.5(UI 侧)、0.7、1.8–1.10、2.1、2.3 | W4 |
| `dshgo` | `src/host/dshgo.js`、`views/pluribus.json`、`package.json`(仅 `dshGo` 块)、`tests/dshgo.test.mjs` | P3 | W4 |

**波次依赖（不可并行的一律串行）**
- W1 三者并行：`protocol` / `transport` / `surface-a`（文件无交集，且都不依赖 `core.js` 新方法）。
- W2 `core-a` 必须等 W1 完成（要用 `protocol.js` 的新解析与 FRAME 常量、`lan.js`/`discovery.js` 的新接口）。
- W3 `core-b` 必须等 W2 完成（**与 `core-a` 共用 `src/host/core.js`，严禁并行**）。
- W4 三者并行：`surface-b` / `client` / `dshgo`（`surface-b` 与 `client` 通过 §10 契约对齐，测试各自 stub，不互相等待）。
- W5 主会话集成：全量 `node --test tests/`、修 fallout、更新 README/DETAIL/PROGRESS/IDEAS、`package.json` 版本 0.3.0、`git commit`。

**规则**
1. 每个子代理**只改自己拥有的文件**；需要别人文件里的改动时，按 §10 契约对齐，并在报告里写明「需要 X 提供 Y」。
2. 每个子代理**只跑自己拥有的测试文件**，禁止跑全量；全量 `node --test tests/` 只在波次边界由主会话执行。
3. 子代理报告格式：改了哪些文件 / 新增或变更的导出、RPC、FRAME、槽位 / 测试结果 / 未决问题。
4. 波次顺序不可打乱：W1（protocol + transport + surface 并行）→ W2（core-a）→ W3（core-b）→ W4（client + dshgo 并行）→ W5（主会话集成：全量测试、修 fallout、更新 README/DETAIL/PROGRESS/IDEAS、`package.json` 版本 0.3.0、git commit）。
5. 子代理失败时按同一所有权重派；不要合并半成品。
6. 不向用户提问；v3 未覆盖的细节按 §2 既定决策 +「最小改动、向后兼容」处理，并在报告里记录。
