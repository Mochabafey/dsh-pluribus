# Pluribus（同乐者）规划 / 想法 / 缺陷（IDEAS）

> 用途：持续规划时把「要改进的、想加的、发现的 bug」记在这里；每轮挑 1–2 条做掉。
> 对应进度：[PROGRESS](pluribus-PROGRESS.md)；设计：[PLAN](pluribus-PLAN.md)。本文件原名 `cross-device-dsh-plugin-IDEAS.md`；v0.2.0 起项目改名 Pluribus（同乐者），历史条目保留原名与原貌。

## 已完成（v0.2.0 改名 + 兼容，2026-12-21）

- [x] 项目改名 **Pluribus（同乐者）**：包名 `@local/pluribus`（0.2.0）、Host 行 id / 客户端 slot id `pluribus`、14 个工具 `pluribus_*`、RPC `/api/pluribus`、WS 路径 `/pluribus`、relay 环境变量 `PLURIBUS_*`、状态目录 `$DSH_HOME/storages/pluribus/`、静态视图 `views/pluribus.json`、UI 文案「同乐者」/「Pluribus」；仓库 https://github.com/Mochabafey/dsh-pluribus 。
- [x] 兼容：首次启动自动从 `storages/xdev/state.json` 迁移（deviceId/房间/消息/绑定/密钥保留，旧文件不动，新状态优先）；旧 `xdev-msg:` / `xdev-lan-hello:` 签名仍验证通过（新签名 `pluribus-*`）；并入会话 `source.kind` 新值 `pluribus`，旧 `xdev` 行保留。单测 158/158，新增 `tests/rename-compat.test.mjs` 3 项。
- [x] 文档：三份文档改名为 `pluribus-PLAN.md` / `pluribus-PROGRESS.md` / `pluribus-IDEAS.md` 并同步互相引用；PLAN 新增 BK 节；PROGRESS 顶部新增改名状态。
- [x] **会话头部「加入协作」按钮无样式** ✅ v0.2.1：根因 `JoinButton` 组件未渲染 `<style>`（CSS 只由 Pluribus 标签页与全局面板渲染）。修复：JoinButton 自注入样式；trigger 用原生 header 动作样式（24px 胶囊、`0.5px var(--dsw-alias-border-l2)`、`--dsw-alias-bg-layer-1`、12px、SVG 箭头）；菜单用原生 Menu token（`--dsw-menu-surface-fill`、`--dsw-menu-backdrop-filter`、`--dsw-elevation-prominent`、`--dsw-radius-lg`、34px 行高）；真机 AX 复核 trigger 25px、菜单 220×279、行高 35px、Esc 可关；测试 167/167。

## 已完成（v0.3.0 返工，2026-12-23）

- [x] v3 返工：原生会话承载（删除 conversation.view / header capsule，新增 @ 按钮/成员浮层/来源头/placeholder/dock/配对弹窗）；`@` 派发（文本任务 + 白名单 `/指令` 静默执行）；原生 `user/message` 上行 + 对端下行 + `turn/end` 回复同步；UDP 自动发现 + 邀请配对 + 等待配对弹窗；管理页重写（配对/设备/分组/房间/任务/设置，二次确认）；分组 sync LWW；`room.delete`/`room.kick`/`peer.remove`/blocked；工具 18 个；RPC 新增；`/pluribus` 命令；DSH Go 单入口 + 四区面板 + on(id)；设备名 hostname/重名后缀/`dispatchPolicy: confirm`→`auto` 迁移。
- [x] 全量 **295/295**（基线 168）。

## 已完成（v0.3.0 配对重做 + @ 蓝色，2026-12-24）

- [x] **配对重做（一端出码、一端输码）**：邀请流程改为被邀请方点「同意」后出码、邀请方输一次码并拨号；pair.accept/pair.reject 走 UDP 单播（discovery.respond），不再走 sendFrame；acceptLanHello 返回 `{ok,reason}` 并逐条 log.warn + lan.reject 回传原因；lan.js dialing 键加 pairCode、配对拨号 8s；`pair.respond` 不再收码/不 lan.connect，`pair.dial` 新 RPC、`events.poll.outgoingInvites`；TTL 统一 10 分钟；`lanPairState` 区分 expired/burned；`GET /pair` 自包含 HTML（只回显 URL 参数）；二维码改 http 链接；配对卡「刷新/固定/10 分钟轮换/进行中邀请不换码」；个人信息卡（ctx.remote.account 只读）；DSH Go 配对卡三态 + 粘贴 URL（没有摄像头扫码）。
- [x] **@ 提及变蓝**：client.js 在嵌套 `ctx.inject(['inputTriggers'])` 注册 pluribus InputTriggerSource（onPick 插入 ReferenceChip：ref/label/clipboardText=`@名字`，无 appearance → @ 标记；lexicon 只给纯 ASCII 名字/deviceId；subscribeLexicon 缓存变化通知；warm 预热一次）。我们自己的 @ 按钮/成员浮层保持纯文本插入不变。
- [x] 全量 **427/427**（基线 311，新增 116）。
- [ ] **下一轮（手稿第 4 张协作页，未做）**：@ 选择器多选累积到「已被选择」、可同时给多个 agent 派发、「经理」汇总、锁定开关；以及把成员浮层的纯文本插入改成 chip 插入（需要 session 作用域 ctx，本轮只做了原生 @ 菜单的 chip）。

## 待验证 / 待办（v0.3.0 之后）

- [ ] 双端实机验收：对端 Linux 192.168.5.62:8788 当前离线。需：同网段 → 管理页发现对方 → 邀请配对 → 对方弹窗填码 → 成功自动消失进默认「同乐者」房 → 原生输入 → 对端收到 → `@` 派发 → 结果回显；再验改名、踢出、删房间、分组、错误配对码重试。
- [ ] DSH Go 真实 bridge 验证：`on('pluribus-open')`、v2 form 提交字段（event.value.values / data.form.*）、扫码（当前无 camera/scan capability，走地址+码降级）；**邀请到达时把面板顶到前台**：bridge 只暴露 panel/on/refresh，没有 open/emit API，目前只能 refresh 重取视图、不能置前（待 bridge 提供）。
- [ ] 真机验收配对重做 + @ 蓝色：手机↔电脑双向邀请各只输一次码；故意错码/不生成码/拉黑时桌面日志出现对应原因；手机点邀请条目不再拒绝；`/pair` 页面手机相机扫码可打开；配对卡固定/取消/手动刷新/10 分钟自动刷新；个人信息卡；原生 @ 菜单多出 pluribus 分组的观感、chip 整颗删除、提交后 chip 展开的 mention 仍能解析、手输中文名仍白字。
- [ ] 客户端 UI 人工目检（`@` 浮层在真实 composer 内的定位/portal、来源头时间、pair 弹窗样式）；需要刷新 Web GUI。
- [ ] UDP 广播在本机 EHOSTUNREACH（255.255.255.255 广播失败）→ 实际局域网环境确认发现可用；不可用则依赖手动 IP+配对码。

## 缺陷（待修）

- [x] 全局面板的「已读」只在页面内存（刷新后重置）；Host 没有 `room.markRead` RPC → 需要 `room.read` 持久化游标（per device per room）。✅ v0.7.1 `room.read` + `state.reads`


- [x] 离线成员行只显示「离线」，没显示它上次的传输方式（LAN/中继）。可在 `room.members[]` 记 `lastTransport`。✅ v0.5.2
- [x] `room.join` 走 `roomId` 时，如果该 session 之前绑过别的房间，旧 room.bindings 里还留着它 → 需要在 `joinSession` 时清理旧绑定。✅ v0.5.1
- [x] 任务没有超时：目标设备长期无响应时 `awaiting-confirm` / `running` 会一直挂着。需要 `createdAt` + 过期扫描。✅ v0.5.2 `sweepTaskTimeouts`
- [x] 消息幂等：`addRoomMessage` 用 `newId` 与 seq 自增，重发同一条会重复计 seq；可加 `clientMsgId` 去重。✅ v0.5.2
- [x] `conversation.session.header.utilities` 的「加入协作」按钮目前点了就新建房间，没有让用户选已有房间；应改成小弹层 / 下拉（用 MDS 风格`. ✅ v0.6：点开是房间弹层（列出 rooms + 「新建房间」+ 已绑定时「解绑当前会话」，Esc/点外部关闭），选已有房间走 `room.join {sessionId, roomId}`，新建走 `room.join {sessionId}`。
- [x] `client.js` 里 `TaskCard` 的按钮样式与 DSH 原生 Button 不一致（圆角/边框/字号），需要照 `dsh-client-ui-primitives` 的 Button 源码对齐。✅ v0.5.1
- [x] `client.js` 没有处理 `esc` 关闭/卸载清理（没有 overlay，暂不涉及 Modal）。✅ v0.6：头部房间弹层 Esc + 外部点击关闭；XdevView 的改名/邀请/新建内联面板 Esc 关闭；effect 卸载清理定时器已有。
- [x] `xdev_list_devices` 工具返回里 `self` 卡片含 `transport: 'self'`，可能被 `@` 解析误匹配（已按 name 排除，需测试）。✅ v0.7.3 测试：transport 不参与 mention 解析
- [x] 中继 `relay/server.js` 的 `history.request` 分支与设备帧混用 `RELAY.send`，尚未有测试覆盖。✅ v0.7.2 `tests/relay.test.mjs`
- [x] LAN 端口被防火墙拦截时没有提示；`lanReady=false` 时 UI 不显示原因。（v0.8.1：status.lanError + 两处 UI 显示 code/message；防火墙仍靠用户放行）
- [x] `lanAddresses()` 把 Docker/VM 网卡也收集进来，可能把不可达地址排在前面；应参考 `dsh-chatroom` 的做法排序（192.168/10.x 优先、虚拟网卡带标记）。✅ v0.5.3

## 新功能 / 改进

- [x] 全局面板任务区对「发往其他设备」的任务只能看，不能 cancel；可以加 owner-only cancel。✅ v0.7.2 `cancelTask` 转发 task.cancel 给持有设备
- [x] 房间摘要 `room.messages {limit:1}` 假设 Host 返回按 seq 最后一页；若后续改分页方向需同步。✅ v0.9.1 测试确认
- [x] `uiWorkspace.openSession` 目前走 `ctx.get` 而非 inject；经查 `uiWorkspace.access.optional.expression` 正是 `ctx.get("uiWorkspace")`，官方可选服务访问方式，无需改 inject。


- [x] LAN 配对入口：在 XDev 视图里显示本机局域网地址:端口，供对方设备加入（参考 dsh-chatroom 的 LAN 房间码）。✅ v0.6：侧栏「本机局域网地址」列出 `lanAddrs:lanPort`，并显示 LAN 监听状态（lanReady/未就绪）与中继状态。
- [x] 成员编辑：重命名房间、邀请设备进已有房间（`room.rename` / `room.invite` RPC 已存在，界面还没接）。✅ v0.6：顶部栏改名（标题+目标）内联面板、邀请设备（列出 peers 未加入成员，checkbox 多选）、新建房间可填标题/目标并同时勾选邀请；解绑当前会话（`room.leave`）。
- [x] 未读计数 + 侧栏入口（`sidebar.panellist`）——现在只有会话页内 tab。✅ v0.7：新增全局面板（`sidebar.panellist` id=`xdev` order 30 + `main` key=`xdev`）：侧栏「跨设备」入口、设备/中继/LAN 状态与地址、在线设备、房间列表（成员数、最后消息摘要+时间、lastSeq、未读标签 + 标为已读）、任务（待确认/进行中/最近完成，confirm/deny/cancel）、刷新按钮、2s 轮询；有 `uiWorkspace` 时房间行可「打开会话」跳转，没有则只读。侧栏图标是内联 svg（不 import icon 包）。
- [x] 「正在输入 / 正在执行」状态（任务 running 时在成员旁显示）。✅ v0.7.4：`busyDeviceIds(tasks)` → 成员侧栏在排队/执行中的设备旁显示「执行中」标签（本机也显示一行）。
- [x] DSH Go 动态面板（`ctx.dshGo`），现在是静态 `views/xdev.json`。✅ v0.9 `src/host/dshgo.js` 动态面板 + 官方 check.mjs 通过
- [x] 端到端加密（首版明文）；中继只见密文。✅ v0.13：X25519 ECDH + AES-256-GCM 帧加密（card 帧明文用于交换 box 公钥；LAN hello/房间消息 Ed25519 签名）
- [x] 消息附件 / 会话快照分享（M5）。✅ v0.14 会话快照分享（`xdev_share_session_snapshot` + `snapshot` 消息 + UI 标签）；附件仍未做
- [x] `xdev_join_session` 工具：让 Agent 自己把会话加入房间。✅ v0.6.1（`index.js` 新增，`tests/tool-join.test.mjs`）

## 参考（GitHub）

- [dsh-chatroom](https://github.com/dingchenhui0618-arch/dsh-chatroom)：LAN 房间码、assignment 领取、授权三档、离线镜像、实例重连接缝（instance id 恢复成员）、`lanAddresses()` 排序、`opKey` 幂等、错误占位。
- [DSH-Swarm](https://github.com/LoveStudyXin/DSH-Swarm)：DSH Go 2.1.0 的协作内核搬到桌面面板（群成员/任务看板/事件时间轴）。
- [mesh-shared-agent](https://github.com/SongXihao-Alan/mesh-shared-agent)：多地共享个人 Agent + 设备配对 + 会话共享。
- [dsh-everywhere](https://github.com/xingzhen199186/dsh-everywhere)：手机/另一台电脑控制本机 DSH，LAN/Tailscale 多路线。


## 已完成（v0.5.4，2026-12-21 01:35）

- room.leave 残留 room.bindings / 换房 mergeCursor / readRoom 非数字 limit / 对端 room.bind 仅按 deviceId / invite 重复 deviceIds / 重复 join system 消息 / createRoom 边加成员边发 invite → 全部修复并转回归测试（tests/host-extra.test.mjs）。
- 虚拟网卡正则（br0/zt0/awdl0/llw0/lo）、数字 family 4、lanAddresses 排序 → 修复并扩测试。
- 中继重复 hello 幽灵设备 → 修复（relay/server.js）。
