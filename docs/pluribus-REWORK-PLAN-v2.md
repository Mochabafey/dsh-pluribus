# Pluribus 返工计划 v2（修订版，取代 v1）

> 基线：`@local/pluribus` 0.2.2（`af84a5e`），运行版 DSH **0.3.0-rc.3**（`cordis_inspect` Runtime.getVersion 实测），Web GUI `http://127.0.0.1:51945`。
> profile 以 `link:` 方式安装本目录（`~/.dsh/profiles/desktop/package.json`），改 Host 代码热重载；改 `client.js` 需刷新页面。
> 本文件是给下一个模型/人的**自包含交接文档**：所有 DSH API 事实都在 §5 列好，不必重新推导。**尚未改任何代码。**
> v1（`pluribus-REWORK-PLAN.md`）保留作对照，但其中 9 处结论已被本文件更正，见 §0。

## 0. v1 的错误与遗漏（必须按 v2 执行）

| # | v1 的说法 | 实际（已核实） | 影响 |
|---|---|---|---|
| 1 | 默认名兜底是 `process.env.HOSTNAME` | Node 进程里 `process.env.HOSTNAME` **不存在**（实测 `undefined`；`os.hostname()` 才是 `huangdashideMacBook-Pro`），所以永远落到字面量 `'DSH Device'` | 修默认名必须用 `os.hostname()`，v1 的写法改了也没用 |
| 2 | 只提 `parseMentions` 不支持空格 | `stripMentions()` 同样按 `\S+` 删 token，实测 `@DSH Device hi` → `"Device hi"`；`@MacBook Pro 跑测试` → `"Pro 跑测试"` | 即使解析修好，**指令正文会被吃掉半句**，必须一起改成「按已匹配设备名精确剥离」 |
| 3 | 「支持 deviceId 提及」是新增能力 | 实测 `parseMentions('@2e413544-…-f3c0 hi')` → `[]`，**现在连 deviceId 都 @ 不中**（只按 name 匹配） | Agent 唯一能用的 mention 路径（`pluribus_mention` 走 deviceId）之外的文本 @ 全废 |
| 4 | 「对端没回音与 confirm 机制一致」 | 目标端 `receiveMention` 在 `confirm` 分支只 `emit('task-pending')` 就 return，**不调 `reportTaskUpdate`**；而发送端从不发 `task.create`（`FRAME.taskCreate` 只有入站处理，全仓无出站调用） | 发送端 `tasks: 0` **不能证明没送达**；反过来说，发送方永远看不到「对方待确认」。这是「双方都像没反应」的直接原因 |
| 5 | 未提对端在线性 | 对端 `lastSeen` 已是 **约 1 小时 43 分前**，`192.168.5.62:8788/healthz` 现在 **不可达**；而 `ensurePeerCard`/`card()` 把 `online` 写死 `true`，UI 的绿点也是写死的 `on`（`client.js:956/973/1338/1343`） | 「在线」是假的；v1 把没回音全归因于 mention/confirm，不完整 |
| 6 | 未提 LAN 重连与历史同步 | `dialLanPeers()` 只在 **relay welcome / relay devices** 时调用；`syncRoomHistoryAfterConnect()` 只在 **relay welcome** 里调用。`relayUrl` 为空 → **永不重连、永不同步历史**；`sendFrame` 失败只进 `state.outbox`，而 outbox **只在 relay welcome 时 flush** | 「配对后看不到消息 / 断了就再也连不上」的根因，v1 漏了 |
| 7 | 未提 relay 目录覆盖 peers | `onRelayFrame` 的 `welcome`/`devices` 分支直接 `this.state.peers = stripSelf(frame.peers)` | 一旦配了 relay，**LAN 配对的设备和被拉黑的设备都会被目录整体覆盖**（拉黑会失效）。踢人/拉黑必须在这里过滤 |
| 8 | 「对本机房间消息也回显」 | 原生用户消息已经在会话里（`source.kind:'user'`），再作为 `pluribus` 行回显会**重复** | 改为：本机消息**不**回显进本机会话，只上行到房间 |
| 9 | 「进入提示用 system 行」 | `system/message` 是 surface 事件，Chat 对 system 行有折叠/隐藏规则（`dsh-client-ui-chat` README「Hidden Chat rows」），行为不可控 | 统一用 `user/message` + `source.kind:'pluribus'`/`form:'notice'`，再用 **`conversation.chat.user.before`** 链式槽按 `source` 渲染「设备名 · IP · 已进入」头部（v1 完全没提这个原生扩展点） |

另外 v1 漏掉的两条硬约束：
- **删掉「同乐者」标签页之前，必须先有原生侧的「待确认任务」按钮**。现在 `TaskCard`（允许/拒绝/取消）只渲染在 `PluribusView` 里；标签页一删，`dispatchPolicy=confirm` 的任务就**再也没人能在界面上批准**，远程唤醒彻底死掉。
- **DSH Go 清单违规**（按外部标准文档 [DSH-Go 原生插件标准](https://cdn.jsdelivr.net/npm/@mpd-dsh/mpd@0.21.1/docs/dsh-go-standard.zh-CN.md)，第三方 bundle 钉住的规范，**落地前请用实际 bridge/`check.mjs` 复核**）：每个非静态贡献 id 需要一个 `on(id)` 处理器；现在 `composer.strip: pluribus-status` 与 `composer.actions: pluribus-open` 都没有 `on(...)`，只注册了 `panel('pluribus')`。同时 `composer.actions ≤ 2`、`composer.strip ≤ 1`、`panels ≤ 4`、id 跨插槽唯一、`stripText ≤ 24` / `composerAction ≤ 10` / `panelTitle ≤ 16` 码点（按语言分别计）、面板视图预算 32768 B / 120 节点 / 深度 8、静态 effect 仅 `insert|command|open|link|copy|toast`。

## 1. 根因清单（对应用户 9 条，证据已核实）

1. **UI 割裂**：`client.js` 注册 `conversation.view`（自绘聊天页 + 自带 `<textarea class=pluribus-composer>`）+ `conversation.session.header.utilities`（「加入协作」胶囊）+ `main`/`sidebar.panellist`（全局面板）。两套输入框、两套视图。
2. **名字改不了**：默认名 `'DSH Device'`（§0-1）；唯一改名入口在标签页右栏、只靠 `onBlur` 提交；`applySnapshot`/`applyPanelSnapshot` 每 2s 用 `snapshot.status` **整体覆盖** `state.status`，输入框 `onChange` 的本地草稿立刻被冲掉，失焦时提交的是旧值。全局面板只读。
3. **没人收到**：
   - 文本 `@` 解析对带空格名字和 deviceId 都返回 `[]`（实测）。
   - 本机用户消息在 `handleMentions`（`sender.deviceId === this.deviceId` 早退）和 `mergeIntoBoundSessions`（同样早退）两处被排除。
   - 原生对话的输入**从不上行**：`onSessionEvent` 只处理 `turn/end` 且只服务 task。
   - 即使 mention 命中：目标端 `confirm` 策略下只 `emit('task-pending')`，**不发 `task.update`、不给会话追加任何可见行**；发送端也没有本地 task 记录（无 `task.create` 出站）。对端还没人（Linux 无头）→ 永远停在待确认。
   - `stripMentions` 会吃掉半句指令（§0-2）。
4. **配对码没处填**：`LanPairBox` 只有「对方地址」一个输入，连接时发的是**自己生成的码**；对方 `takeLanPairCode` 校验自己的码 → 必失败。且 `pairViaLan` → `lan.connect(h,p,null,code)` 的 `expectDeviceId=null`，收帧时 `this.conns.get(null)?.deviceId || null` → `onPeerFrame(null,…)` 直接 return → **拨号方收不到任何帧**。失败无反馈（不 await、无错误）。
5. **DSH Go**：`composer.strip` 与 `composer.actions` 同指 `panel:pluribus`、同文案「同乐者」→ 一长一短两个等价胶囊；面板/静态视图只有 keyValue 状态墙，**无配对输入**；缺 `on(id)` 处理器（§0 末）。
6. **不能踢人**：RPC 表（`index.js` `handleRpc`）无 `peer.remove`/`room.kick`/`room.delete`；`core.js` 无对应方法；`room.leave` 只解绑会话；`acceptLanHello` 对 `state.peers` 已知设备永久放行，无黑名单；relay 目录还会覆盖 peers（§0-7）。
7. **配对后无法交流**：4 + 3 + §0-6（不重连、不同步历史、outbox 不 flush）+ 配对成功后不自动建房/邀请 + 工具输出含 `undefined`（`addRoomMessage` 无条件写 `replyTo/taskId/sessionId` → `pluribus_read_room` 报 `value is not lossless JSON`，已复现）。
8. **房间管理缺失**：只有新建/改名/邀请/解绑；无删除房间、无移除成员；管理散在标签页顶部按钮，全局面板只有摘要。
9. **其他**：`online` 写死、无心跳（`lan.ping` 服务端有实现但**无人调用**）、`sendFrame` 失败静默、工具输出非 lossless JSON、`lanAddresses()` 只给 en0（192.168.5.5）。

## 2. 需要拍板的 4 个决策（无异议按「默认」执行）

| 决策 | 选项 | 默认建议 |
|---|---|---|
| D1 原生输入框的语义 | A：绑定房间后，原生输入既给本机 Agent 也发到房间；B：只发房间不唤醒本机 | **A**（简单、符合「融合」）；另提供 `/pluribus say <文本>`（命令不产生模型消息）作为「只发房间不唤醒」的手段 |
| D2 本机 Agent 的回复是否同步到房间 | A：每轮 `turn/end` 的最终文本作为 `agent-reply` 发到房间（不带 mention，不唤醒对端）；B：不同步 | **A**，并加房间级开关 `syncAgentReplies`（默认开）；有 task 在跑的会话走 task 路径，避免重复发帖 |
| D3 远程任务策略 | A：保持 `confirm` 但必须有原生可见的允许/拒绝；B：改 `auto` | **A 为默认**，但要**按设备**可设 `auto`（无头 Linux 对端必须设 `auto`，否则永远没人批准）；把「本机待确认」做成 composer 下方常驻条 + 会话内提示行 |
| D4 设备名规则 | A：允许空格（解析已支持）；B：禁止空格 | **A**，但禁止 `@`、首尾空格，长度 1–32；配对时若与本机重名，本地把对方显示名加 ` (2)` 后缀并提示改名；默认名用 `os.hostname()` |

## 3. 目标形态

```
DSH 原生对话页（唯一聊天界面；不再有「同乐者」标签页、不再有头部胶囊）
  · 绑定房间的会话：原生输入 → 本机 Agent + 上行到房间
  · 房间消息 → user/message（source.kind='pluribus', form='notice'），不唤醒本机 Agent
  · 设备进入/离开 → 同上 notice 行；用 conversation.chat.user.before 按 source 渲染「设备名 · IP:端口 · 已进入」
  · 待确认任务 → conversation.composer.dock 常驻条（允许/拒绝/取消）+ 会话内 notice 行
  · /pluribus join|leave|say|pair … 斜杠命令（ctx.commands.register，不产生模型消息）
同乐者管理页（sidebar.panellist + main key=pluribus，唯一管理入口）
  · 本机：改名（草稿 + 保存）、IP:端口、LAN/中继状态、策略
  · 配对：生成 6 位码 / 输入「对方地址 + 对方配对码」→ 连接（成功/失败/超时明确反馈）
  · 设备：在线（按 lastSeen 计算）、传输方式、IP、解除配对（踢出 + 拉黑）
  · 房间：新建/改名/目标/删除/成员邀请/移除成员/绑定会话（打开会话）
DSH Go：单一入口胶囊 + 配对页 + 设备/房间精简管理
```

## 4. 实施顺序（每步都给了验收标准；**严格按序**）

### P0 链路打通（不动 IA，先让「配对→消息→唤醒」真的能用）
1. **工具输出 lossless**：在 `index.js` 的 `tool()` 包装里对 `execute` 返回值做 `JSON.parse(JSON.stringify(value))`（一次性覆盖 14 个工具）；`addRoomMessage` 改为仅在有值时写 `replyTo/taskId/sessionId`。
   验收：`pluribus_read_room` 不再报 `INVALID_TOOL_OUTPUT`；新增测试断言工具返回值 `JSON.stringify` 往返后深度相等。
2. **mention 解析 + 剥离**：`parseMentions(text, devices)` 改为「按已知设备名最长优先、大小写不敏感、其后必须是边界（空白/标点/行尾）」，并支持 `@<deviceId>` 与 `@all`（仅已配对设备）；`stripMentions` 改为按**已匹配的名字/id** 精确剥离，不吞正文。
   验收：`@DSH Device hi` → 命中；`@MacBook Pro 跑测试` → 命中且指令为 `跑测试`；`@2e41…f3c0 hi` → 命中；未知 `@foo` → `[]`；补 `tests/protocol.test.mjs`。
3. **设备名**：默认名 `os.hostname()`（可带平台后缀）；`setDeviceName` 校验（非空、无 `@`、≤32）；配对/收到 card 时若与本机重名则本地加后缀；旧 state 里仍是 `'DSH Device'` 的在 `start()` 里迁移为 hostname（用户自定义名不动）；前端改名用**独立草稿 state + 「保存」按钮**，`applySnapshot`/`applyPanelSnapshot` 不再覆盖草稿。
   验收：重启后名字不再是 `DSH Device`；输入未保存时轮询不冲掉；重名有后缀。
4. **配对修复**：`LanPairBox` 增加「对方配对码」输入，`lan.pair` 传**对方码**；`lan.js` 拨号方在 `welcome` 后把 conn 绑定到真实 deviceId，收 `lan.frame` 用该 id（修 `expectDeviceId=null` 丢帧）；`pairViaLan` 返回 Promise（成功/超时/拒绝），UI 显示结果；成功后自动建房并互发 `room.invite`，并立即 `syncRoomHistoryAfterConnect()`。
   验收：两台机器用「A 生成码 → B 填 A 的地址+码」能配上，且 B 能收到 A 的房间消息。
5. **LAN 保活与重连**：定时（10–15s）`dialLanPeers()`；`lan.ping/pong` 心跳；`online` 由 `lastSeen`（>30s 视为离线）计算，UI 圆点跟随；LAN (re)connect 后也调 `syncRoomHistoryAfterConnect()`；`sendFrame` 失败时给 UI/会话一个可见的「未送达」提示。
   验收：拔网线再插上能自动恢复；UI 不再显示假在线。
6. **任务可见性**：`receiveMention` 在 `confirm` 分支也 `reportTaskUpdate(task)`；`mention()` 在发送端建一条本地 task 记录（`status: 'sent'`）并随 `task.update` 推进；`confirm` 时向**绑定会话**追加 notice 行 + 在 composer dock 显示允许/拒绝；执行结果 `turn/end` 回写房间（已有）。
   验收：发送端 `pluribus_list_tasks` 能看到「等待对方确认/运行中/完成」；对端有待确认时本机对话里看得见。
7. **原生输入上行**：`onSessionEvent` 监听 `user/message`，仅当 `source.kind === 'user'`（**排除** `pluribus`/`runtime-context`/`ptc-mode`/`skill-catalog`/`time-context`/`retry` 等——本机会话日志里这些都真实存在）、会话已绑定房间、文本非空时 `sendMessage`；本机消息**不**回显进本机会话。
   验收：绑定后在原生输入框打字 → 对端房间收到；插件自己追加的行不会被转发（无回环）。

### P1 并入原生对话（IA 重构；**必须先有 P0-6 的原生确认 UI**）
8. 删 `conversation.view` 与 `JoinButton`（`conversation.session.header.utilities`）注册及 `PluribusView`；保留 `main` + `sidebar.panellist`。
   验收：会话页无「同乐者」标签、无头部胶囊；`tests/client.test.mjs` 里断言这两个 slot 的用例改写为「不注册」。
9. 原生渲染：注册 `conversation.chat.user.before`（chain，`select: owner => owner.source?.kind === 'pluribus' ? owner.source : null`）渲染设备名/IP/类型；注册 `conversation.composer.dock`（待确认任务条）与 `conversation.input.placeholder`（提示「此会话已加入房间 X」）；注册 `ctx.commands.register` 的 `/pluribus`（`join|leave|say|pair|status`，`recordInput` 视情况设 false）。
   验收：房间消息在原生对话里带来源头；待确认任务能在对话页批准。
10. 管理页补全：改名、地址、生成/输入配对码、设备踢出、房间新建/改名/**删除**/邀请/**移除成员**/绑定会话（`uiWorkspace.openSession`）、设置。
11. Host 新增：`room.delete`（owner；新增 `FRAME.roomDeleted` 广播，各端删房间+消息+解绑）、`room.kick`（owner；`FRAME.roomMemberRemoved`）、`peer.remove`（`lan.disconnect(id)`、从 peers 与所有房间成员移除、写入 `state.blocked`，并在 `acceptLanHello`/`onPeerFrame`/`handleIncomingRoomMessage`/relay `welcome`+`devices` 里过滤 blocked）；工具 `pluribus_delete_room`、`pluribus_kick_device`。`room.leave` 保持只解绑。
    验收：踢出后对方无法再连、消息不再到达；relay 目录不会复活被拉黑设备。
12. 进入/离开提示：成员上线/加入/离开/被踢 → 向绑定会话追加 notice 行（含设备名 + IP:端口）。

### P2 DSH Go
13. `package.json` 的 `dshGo.contributes` 只留**一个**入口（建议 `composer.actions` 一个「同乐者」；删 `composer.strip`）；为每个非静态 id 注册 `on(id)`；面板改为「配对（生成码 / 输入地址+对方码 / 连接结果）+ 设备（改名/踢出）+ 房间（精简）」，去掉状态墙；`views/pluribus.json` 同步精简为 v1 兜底（无 `$` 绑定）。
    注意：v1 视图组件没有文本输入；若 bridge 的 caps 不支持 v2 `form`/`textField`，Go 端**无法输入配对码**——此时降级为「只显示本机地址+生成码，提示从另一台设备发起配对」，并在文档写明。用实际 bridge 的 `check.mjs` 复核清单与预算。

### P3 验证与收尾
14. 单测：`protocol`（mention/strip）、`lan`（拨号方收帧、对方码、心跳）、`host`（上行、待确认可见、room.delete/kick/peer.remove、blocked 过滤、lossless）、`client`（不注册 view/胶囊、管理页配对/改名/删除、user.before/dock/placeholder、命令）、`dshgo`（单入口 + `on(id)`）。基线现在是 **168/168**（`node --test tests/`），改完不得回退。
15. 双端实机（对端 Linux `192.168.5.62:8788`，当前**离线**；`relayUrl` 为空）：配对 → 自动进房 → 原生输入 → 对端收到（对端需 `dispatchPolicy=auto` 或有人在它上面点允许）→ 结果回显；再验改名、踢出、删房间。
16. 版本 0.3.0（协议新增 frame 类型 + IA 变更，两端同升）；更新 README / DETAIL / PROGRESS / IDEAS。

### 4.5 文件级改动地图（按「先改哪个文件」交接）

| 文件 | 现状（已核实） | 涉及步骤 |
|---|---|---|
| `src/shared/protocol.js`（114 行） | `parseMentions`/`stripMentions` 按 `@(\S+)`；`FRAME` 无 `room.deleted`/`room.memberRemoved` | P0-2 重写解析与剥离；P1-11 加两种 frame |
| `src/host/core.js`（1612 行） | 默认名读 `process.env.HOSTNAME`（Node 里不存在）；`addRoomMessage` 无条件写 `replyTo/taskId/sessionId`；`receiveMention` 的 `confirm` 分支不 `reportTaskUpdate`；`mention()` 不建本地 task；`onSessionEvent` 只处理 task 的 `turn/end`；无 delete/kick/peer.remove/blocked；无心跳与 LAN 重连；`dialLanPeers`/`syncRoomHistoryAfterConnect`/outbox flush 都只在 relay 事件里触发 | P0-1/3/5/6/7、P1-11/12 |
| `src/host/lan.js`（221 行） | 拨号方 `expectDeviceId=null` → 收 `lan.frame` 时 id 为 `null` 被丢弃；`lan.ping` 有服务端实现但无调用方 | P0-4、P0-5 |
| `index.js`（311 行） | `handleRpc` 无 delete/kick/peer.remove；`tool()` 未清洗返回值；无删除/踢人工具 | P0-1、P1-11 |
| `client.js`（1485 行） | 注册 `conversation.view` + `conversation.session.header.utilities` + `main` + `sidebar.panellist`；自绘 `pluribus-composer`/`<textarea>`；`applySnapshot`/`applyPanelSnapshot` 用 `snapshot.status` 整体覆盖；`LanPairBox` 只有「对方地址」一个输入；在线圆点写死 `on`；`TaskCard` 只在 `PluribusView` 里渲染 | P0-3/4/5/6、P1-8/9/10 |
| `src/host/dshgo.js`、`views/pluribus.json`、`package.json` 的 `dshGo` | `composer.strip` + `composer.actions` 两个等价入口；无 `on(id)`；面板只有状态墙 | P2-13 |
| `tests/*`（18 个文件） | 基线 168/168；`client.test.mjs` 断言注册了 view 与胶囊；`dshgo.test.mjs` 断言 `panel('pluribus')` | P3-14（删/改对应断言，新增覆盖） |

交接纪律：
- 改 Host 侧（`core.js`/`lan.js`/`index.js`/`protocol.js`）→ profile 是 `link:` 安装，保存即热重载；改 `client.js` → **必须刷新 Web GUI 页面**才生效。
- 每步改完先跑 `node --test tests/`（基线 168/168），再跑下一步；不要一次改完 P0 再测。
- 不要动 `~/.dsh/storages/pluribus/state.json` 手工伪造数据；用真实双端或测试里的临时 `DSH_HOME`。
- 对端（Linux `192.168.5.62`）当前离线，且它跑的是**同一份源码目录的旧版本**——协议加新 frame 后两端都要升到 0.3.0。

## 5. 已核实的 DSH API 事实（交接用，别再猜）

- **会话追加**：`session.append('user/message', { role:'user', content:[{type:'text',text}], source:{kind} }, { surfaceOp:'append' })`；surface 事件必须带 `surfaceOp`。`tests/merge-roundtrip.test.mjs` 在 DSH 运行时下通过（用 `ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test` 跑），说明现有 `source.kind:'pluribus'`/`form:'notice'` 形状合法。
- **不唤醒 vs 唤醒**：`agent.inject(msg)` 只加上下文不唤醒；`agent.followup({content, source})` 排队下一轮并唤醒；`agent.cancel(cause)` 中止。`ctx.agents.get(id)` 返回 Agent；`ctx.agents.create/resume` 返回 `AgentHandle`（`handle.agent`）。
- **建会话**：`ctx.sessionController.create({ cwd, agentPreset? })` → `{ sessionId }`；`ctx.sessionController.resolveAgent(sessionId)` → `{ agent } | { error }`。
- **事件**：`ctx.on('session/event', (session, event) => …)`；`event.type`（如 `user/message`、`turn/end`），`event.data`（`user/message` 的 `data` 形状为 `{ content, source, role, id }`；`turn/end` 的 `data.reason.kind` ∈ `completed|aborted|error`）。
- **本机会话日志里真实存在的 `user/message` source.kind**（解码 `session.v4.jsonl.zstd` 得到）：`user`、`runtime-context`、`ptc-mode`、`skill-catalog`、`time-context`、`retry` → 上行过滤必须只放 `user`。
- **命令**：`ctx.commands.register({ name, description, input?:{hint}, handler })`，handler 收到 `{ agent, rawInput }`，返回 `{ kind:'success'|'error', text? }`；**不产生模型消息**；`recordInput` 默认 true。
- **客户端槽位（名称/类型已核对）**：`conversation.chat.user.before`（chain，owner `{ source, kind:'user'|'steering' }`，`select` 非 null 即当选，渲染在用户气泡上方）、`conversation.input.placeholder`（chain，按 `sessionId` 匹配）、`conversation.composer.dock`（list，composer 卡片下方）、`conversation.input.dock`（list，composer 上方）、`conversation.chat.node`（keyed，替换某类节点渲染）、`main`（keyed，key=侧栏 id）、`sidebar.panellist`（list）。链式槽 `select` 必须是 owner 的纯函数。
- **工具返回值**必须是 lossless JSON（含 `undefined` 会报 `INVALID_TOOL_OUTPUT`）。
- **运行时版本** 0.3.0-rc.3；`package.json` 的 `engines.dsh: ^0.3.0-rc.1` 兼容。

## 6. 验证手册

```sh
cd ~/Documents/Deepseek/Pluribus
node --test tests/                                   # 基线 168/168
ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/merge-roundtrip.test.mjs   # 需要 DSH 运行时
node -e "import('./src/shared/protocol.js').then(m=>console.log(m.parseMentions('@DSH Device hi',[{deviceId:'a',name:'DSH Device'}])))"
curl -s -m 3 http://<对端IP>:8788/healthz            # 对端在线性
python3 -c "import json;s=json.load(open('$HOME/.dsh/storages/pluribus/state.json'));print(s['deviceName'],list(s['rooms']),len(s['tasks']))"
```

## 7. 未决 / 需要外部条件

- 对端 Linux 当前离线且无头：`confirm` 策略下没人批准 → 实机唤醒测试前必须把它设成 `auto`，或接受手动批准。
- `relayUrl` 为空：跨网段/手机场景仍需中继；LAN 直连只在同网段/overlay 可用。
- DSH Go 的 v2 表单能力未知（无本地 bridge 源码），配对输入可能只能降级。
- 附件分享、Windows 实机联调仍不在本轮范围。
