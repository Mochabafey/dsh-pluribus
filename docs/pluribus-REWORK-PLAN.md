# Pluribus 返工计划（调查结论 + 改造方案）

> 日期：2026-12-22 ｜ 版本基线：`@local/pluribus` 0.2.2（`af84a5e`）｜ 本文件只做调查与计划，尚未改任何代码。
> 行号指调查时的 `client.js` / `src/host/core.js` / `index.js`。

## 一、九个问题的根因（全部有代码或运行时证据）

### 1. UI 差：自带输入框 + 独立标签页
- `client.js:1456` 注册 `conversation.view` 标签「同乐者」，整页是插件自绘的聊天窗口；输入框是 `client.js:943-947` 的 `<textarea class=pluribus-composer>`，和 DSH 原生 composer 完全两套。
- 头部还有 `conversation.session.header.utilities` 的「加入协作」胶囊（`client.js:1461`）。
- 结论：聊天内容与原生对话割裂，同一件事有两个输入框、两个视图。

### 2. 设备名一直是 `DSH Device` 且改不了
- 默认名：`core.js:70-72` `state.deviceName || config.deviceName || process.env.HOSTNAME || 'DSH Device'`。两台机器的状态里都已落盘 `'DSH Device'`（`~/.dsh/storages/pluribus/state.json` 实测本机与对端同名），`config.deviceName` 为空，于是永远是这个默认值。
- 改名入口只有一个：`client.js:997-1002`，藏在「同乐者」标签页右栏设置区的一个无保存按钮的 input，`onBlur` 才调 `device.updateCard`；全局面板（`client.js:1312/1339`）只读展示。
- **真正改不了的原因**：`applySnapshot`（`client.js:443-455`）每 2 秒把 `status` 整体换成服务端快照（`status: snapshot.status || base.status`）。输入框 `onChange` 只改本地 `state.status.deviceName`，下一次轮询立即覆盖回旧名，失焦时保存的还是旧名。没有本地草稿态。
- 附带：设备名含空格，而 `parseMentions` 的正则 `@([^\s@，。,.!?;:：；]+)`（`src/shared/protocol.js:69`）不能匹配带空格的名字，`@DSH Device` 解析结果是 `[]`（已用 node 实测）。两台设备同名也无法区分。

### 3. 用户输入没有任何 agent 收到；独立「同乐者」窗口有没有用
- 人类在插件输入框发消息走 `room.send` → `core.sendMessage`（`core.js:1383`）→ `parseMentions(text, devices)`。名字带空格 → `mentions: []` → 目标端 `handleMentions`（`core.js:1071-1083`）`targets.length === 0` 直接 return，**没有任何任务被创建**。已实测：`parseMentions('@DSH Device hi', ...)` → `[]`。
- 本机用户自己发的消息：`handleMentions` 第一行 `if (msg.sender?.deviceId === this.deviceId) return`（`core.js:1072`）→ 本机 agent 也不会被唤醒。
- 本机用户消息也不会并入本机会话：`mergeIntoBoundSessions` 里 `if (msg.sender?.deviceId === this.deviceId) return`（`core.js:925`）。
- 原生对话里的用户输入也不会上行到房间：`onSessionEvent` 只处理 `turn/end` 且只针对 task（`core.js:983-984`）。
- 唯一能正常生成 mention 的是 agent 调 `pluribus_mention`（按 deviceId）。但目标端 `dispatchPolicy=confirm`（`core.js:1101-1107`）→ 任务停在 `awaiting-confirm`，必须有人在目标机点「允许」；插件没有通知/未读提醒。我实测发过一条 mention（seq 6），对端没有任何回音，本机 tasks 仍为 0——与上述机制一致。
- 结论：独立「同乐者」窗口不是没用，但它把**聊天、任务确认、房间管理**都锁在一个非原生页面里，且输入路径本身是断的。方向应为：**原生对话承载全部对话内容**；插件页面只做「设备/配对/房间管理」。

### 4. 有配对码但没有输入配对码的地方
- `LanPairBox`（`client.js:1046-1098`）只有一个输入框，placeholder 是「对方地址（ip:端口）」，`connect` 时把**自己生成的 `code`** 作为 `pairCode` 发给对方（`client.js:1072`），**没有输入「对方配对码」的字段**。对方 `takeLanPairCode(msg.pairCode)` 校验的是对方自己的码 → 除非两边码碰巧一样，否则永远失败。
- 另有硬 bug：拨号方 `lan.connect(h, p, null, code)`（`core.js:274`）`expectDeviceId=null`；收到对端 `lan.frame` 时 `const id = this.conns.get(expectDeviceId)?.deviceId || expectDeviceId`（`src/host/lan.js:198`）→ `id=null` → `onPeerFrame(null, …)` 直接 return（`core.js:1399`）。**配对成功后拨号方也收不到任何帧**。
- `pairViaLan` 不 await `connect` 结果、失败无提示（`core.js:274`），UI 只显示「连接中」空消息。

### 5. DSH Go 原生界面差：两个胶囊、没有配对页
- `package.json:53-58` `dshGo.contributes["composer.strip"]` 与 `:76-88` `composer.actions` 都指向同一个 `panel:pluribus`，文案都是「同乐者」→ 一长一短两个入口作用相同。
- `views/pluribus.json` 是静态说明文字（「完整界面在对话页的标签页」）；`src/host/dshgo.js:76` 动态面板只输出 keyValue（设备/中继/LAN/在线数）+ 房间列表 + 任务 + 刷新按钮，**没有任何配对输入/生成码/改名/房间管理**。

### 6. 不能踢出设备
- `index.js:56-128` 的 RPC 表没有 `peer.remove` / `room.kick` / `room.delete`；`core.js` 没有对应方法（全仓库 grep 无 removePeer/kick/deleteRoom）。
- `room.leave` 只是解绑会话（`index.js:78-80`），不删房间、不移除成员。
- `acceptLanHello` 对 `state.peers` 里已知设备永久放行（`core.js:236-266`），没有黑名单/遗忘机制。

### 7. 配对完成后还是无法交流、页面也看不到
叠加了 4 + 3 的 bug：
- 配对 UI 用错码 → 实际没配上；
- 即使配上，拨号方 `lan.frame` 因 `expectDeviceId=null` 被丢弃（`lan.js:198`）；
- 配上之后不会自动建房间/邀请，双方没有共同房间可发消息；
- 房间内人类发消息 `mentions: []` → 无任务（见 3）；
- `pluribus_read_room` 等工具返回 `undefined` 字段（本地消息 `replyTo/taskId/sessionId` 为 undefined，`core.js:742-745` 无条件写入），DSH 工具校验报 `value is not lossless JSON`（已用 node 复现：`out.messages.0.replyTo/taskId/sessionId`）。UI 侧走 JSON.stringify 所以页面能看到，但 agent 工具读不到。
- 房间消息进入会话日志的 `passiveMerge` 只对「绑定会话 + 非本机 + 非 mention + 非 system」生效（`core.js:923-927`），覆盖面很窄。

### 8. 没有房间管理；只有一个胶囊；页面不应作为会话查看页
- 房间操作只有：新建/改名/邀请/解绑（`client.js:900-920` 的按钮行）。**没有删除房间、移除成员、把成员踢出**。
- 「加入协作」胶囊在头部（`JoinButton`），管理功能分散在标签页顶部按钮里；全局面板（`sidebar.panellist` + `main` key=pluribus，`client.js:1466-1474`）只有房间摘要/未读/任务，没有管理。
- 方向确认：**撤掉会话头胶囊 + 撤掉「同乐者」会话查看页**，所有管理并入唯一的「同乐者」管理页（全局侧栏面板）；会话内容只在 DSH 原生对话页出现。

### 9. 其他顺手发现（同批修）
- `events.poll` 的 `status` 覆盖本地草稿（同 2）。
- `onSessionEvent` 只认 task 的 `turn/end`；本机原生对话里的 user/assistant 消息都不进房间（双向同步缺失）。
- 无任何送达回执/失败提示：`sendFrame` 返回 false 也没人看。
- 工具输出含 `undefined`（同 7）。
- 默认 `relayUrl: ''`，当前完全依赖 LAN；对端 `lanEndpoints` 存在（192.168.5.62:8788 / 10.145.25.54:8788，`/healthz` 可达），本机 `lanAddresses()` 只给出 192.168.5.5（en0）。

## 二、目标形态（改造后的信息架构）

```
DSH 原生对话页（唯一聊天界面）
  ├─ 会话绑定某个房间时：
  │    · 用户在这里正常输入 → 自动发到房间（同时保留为本会话消息）
  │    · 其他设备的房间消息 → 以 source.kind="pluribus" 的 user/notice 行出现在对话里
  │    · 设备上线/进入 → 原生可见 system 行：「MacBook Pro（192.168.5.5）已进入」
  │    · 被 @ 的任务卡片/确认提示 → 出现在对话内（或 composer 下方状态条）
  ├─ 头部不再有「加入协作」胶囊
  └─ 不再有「同乐者」conversation.view 标签页

同乐者管理页（sidebar 全局面板 main key=pluribus，唯一管理入口）
  ├─ 本机：改名（草稿+保存，唯一性校验）、本机 IP:端口、LAN/中继状态
  ├─ 配对：生成 6 位码 / 输入「对方地址 + 对方配对码」→ 连接；连接结果反馈
  ├─ 设备：在线状态、传输方式、IP、**解除配对（踢出）**
  ├─ 房间：新建 / 改名 / 目标 / **删除** / 成员列表 / 邀请 / **移除成员** / 绑定会话列表
  └─ 设置：dispatchPolicy、passiveMerge 等

DSH Go：只保留一个入口（composer.actions 或 strip 二选一），面板 = 配对页 + 设备/房间精简管理
```

## 三、分阶段实施

### P0 — 打通「配对 → 消息 → 唤醒」（不改 IA，先能用）
1. **配对修复**：`LanPairBox` 增加「对方配对码」输入，`lan.pair` 传对方码；`lan.js` 拨号方收帧用 `this.conns` 的实际 deviceId（保存 `pendingId`/在 welcome 后绑定）；`pairViaLan` 返回 Promise 结果（成功/超时/拒绝），UI 显示；配对成功后自动创建/加入默认房间并互发邀请；配对成功后立即 `syncRoomHistoryAfterConnect`。
2. **mention 解析**：支持带空格的设备名（按已知设备名做最长匹配，大小写不敏感）与 deviceId；`@all` 仅已配对设备。同步补单测。
3. **设备名**：默认名改为 `hostname (platform)` 且非空；`setDeviceName` 校验唯一（同房间/peers 重名拒绝或自动后缀）；前端 input 用本地草稿 + 显式「保存」，轮询不再覆盖草稿；改名入口同时放到管理页设备卡。
4. **用户消息进房间**：`onSessionEvent` 监听 `user/message`（`source.kind === 'user'` 且会话已绑定）→ `core.sendMessage`；`mergeIntoBoundSessions` 对本机房间消息也回显（带来源标记，避免重复）。
5. **唤醒**：`handleMentions` 不再对本机消息早退（本地用户 @ 本机 agent 也走任务/或在原生对话里直接处理）；目标端 `receiveMention` 在 `awaiting-confirm` 时给本机原生对话追加一条可见的「来自 X 的任务待确认」提示行 + 管理页未读；确认后执行，`turn/end` 回写房间。
6. **工具输出**：所有返回给模型的 message/task 对象剔除 `undefined` 字段（`core.readRoom` 等），修 `pluribus_read_room` 的 lossless JSON 错误。

### P1 — 合并进原生对话页（IA 重构）
7. 删除 `conversation.view`「同乐者」标签页注册与 `PluribusView`；删除 `conversation.session.header.utilities` 的 `JoinButton` 胶囊。
8. 管理页（`PluribusPanel`）扩展为完整管理页：本机改名/地址、配对（生成码+输入对方码+地址）、设备列表+踢出、房间 CRUD（新建/改名/删除/成员/邀请/踢出成员）、绑定会话列表（打开会话）、设置。
9. Host 新增 RPC/方法：`room.delete`（owner；广播 room.deleted，各端删本地房间与消息、解绑）、`room.kick`（owner 移除成员；被踢方删房间）、`peer.remove`（断开 LAN、从 peers 与各房间成员移除、拉黑该 deviceId 拒绝再连）；`room.leave` 保持只解绑。工具同步：`pluribus_delete_room`、`pluribus_kick_device`。
10. 会话绑定入口：管理页里「把当前会话加入房间」/在对话页用原生可用方式（不新增胶囊）；绑定后在原生对话显示一条状态行。
11. 进入提示：成员上线/加入房间时向绑定会话追加原生可见 system 行「设备名（IP:端口）已进入」；离开/被踢同理。
12. 原生对话 ↔ 房间双向：原生用户消息上行（P0-4）；房间消息下行保留 `passiveMerge`，补上 system/本机回显；避免循环（pluribus 来源行不回发）。

### P2 — DSH Go
13. `package.json` 的 `dshGo.contributes` 只留一个入口（建议 `composer.actions` 一个「同乐者」）；删 `composer.strip` 或反之。
14. `dshgo.js` 面板改为：配对页（生成码 / 输入地址+对方码 / 连接结果）、设备列表（含改名、踢出）、房间列表（精简）。去掉无用的 keyValue 状态墙；静态 `views/pluribus.json` 同步精简。

### P3 — 验证与收尾
15. 单测：新增/更新 `protocol`（mention 解析）、`lan`（拨号方收帧、配对码）、`host`（用户消息上行、确认提示、room.delete/kick/peer.remove、lossless 输出）、`client`（无 conversation.view/无胶囊、管理页配对/改名/删除）、`dshgo`（单入口）。
16. 双端实机：本机（192.168.5.5）↔ Linux 对端（192.168.5.62:8788）跑通「配对 → 自动进房间 → 原生输入 → 对端收到并确认 → 结果回显」；改名、踢出、删房间各验一遍。
17. 版本 0.3.0（协议/IA 变更，两端需同时升级）；更新 README / DETAIL / PROGRESS / IDEAS。

## 四、兼容与风险
- 旧 state 里 `deviceName: 'DSH Device'` 需迁移：首次启动若仍是默认值则改为 `hostname (platform)`；用户自定义名不动。
- 移除 `conversation.view` 后旧会话里的 `source.kind: "pluribus"` 行仍保留、仍可渲染（Chat 原生渲染未知 source 为普通 user 行）。
- `room.delete`/`kick` 为破坏性操作，UI 二次确认；被踢方保留历史但不再收消息。
- 对端当前跑的是同一份 link 安装（`@local/pluribus`），本机改完即生效（host 热重载），对端需同步更新代码/重载。
