# DSH 跨设备互联插件 — 设计方案（v0.3）

> 场景：MacBook Pro（`<Mac LAN IP>`）+ Windows（`<Windows LAN IP>`），同局域网 `<LAN subnet>`；手机；两台 Oracle 公网实例（`<Oracle #1 IP>`、`<Oracle #2 IP>`）。
> 核心诉求：
> 1. **服务器只做中继**，不承载业务数据、不做唯一可信源；设备之间能直连就直连。
> 2. 在 **DSH 对话页面**里新增一个页面（View），展示**各设备 Agent 的对话/协作信息**。
> 3. Agent 可以**直接 @ 其他设备的 Agent 干活**；**同一目标的会话沿用原会话**，没有对应会话才新开；整个过程通过**群聊**方式交流和呈现。
> 状态：**已实现并持续迭代中**（v0.11.12，2026-12-21；**v0.2.0 已改名 Pluribus（同乐者）**，见文末 BK 节）。正文 v0.3/v0.4 是最初设计，实现进度见文末字母节（H 起）与 `pluribus-PROGRESS.md`（原 `cross-device-dsh-plugin-PROGRESS.md`）；本文件原名 `cross-device-dsh-plugin-PLAN.md`。

## 0. 相对 v0.2 的关键变化

1. **Hub → Relay（中继）**：Oracle 上只部署轻量中继，负责设备在线发现、直连协助、消息转发、**加密**离线缓冲（短期 TTL）和 Blob 临时中转；**不保存**群聊历史、任务历史、会话内容，不做业务状态机。
2. **设备优先、直连优先**：同一局域网（或 EasyTier overlay）下设备插件直接互连，完全不经过 Oracle；只有无法直连时才走中继，且中继只见密文。
3. **数据归属设备**：房间、消息、任务、会话绑定关系都保存在各设备本地（`storageDomain`），设备间通过复制/补差保持一致；离线设备重新上线后可向在线成员补齐历史。
4. **端到端加密**：房间密钥 + 设备密钥，消息/任务载荷/Blob 在设备侧加密，中继只转发密文；消息带设备签名防伪造。
5. **对话页 View**：通过 `conversation.view` 槽位在 DSH 会话页面新增标签页（与 Chat / Trajectory 并列），展示跨设备群聊时间线、各 Agent 发言、@ 指令与任务状态。
6. **会话亲和（Session Affinity）**：以「房间（Room）= 目标/话题」为单位，记录每台设备与该房间绑定的 Session；@ 设备时优先投递到其已绑定的原会话，没有对应会话才在该设备新开并绑定。
7. **Agent 主动 @ 干活**：提供 `xdev_mention` 等工具，Agent 在回复中 `@Windows`（或结构化调用工具）即可把任务发给目标设备 Agent；人类也可在 View 里输入 @。
8. 同步能力（会话快照/文件）保留为 M4，不再是首版主线；首版主线是「跨设备 @ 协作 + 对话页群聊视图」。

## 1. 运行环境与约束（已核实）

| 项 | 事实 | 对方案的影响 |
|---|---|---|
| 两台电脑 | Mac `<Mac LAN IP>`（macOS 15.8）、Windows `<Windows LAN IP>`，同局域网 | 在家可直连，不依赖 Oracle；跨网/手机才需要中继 |
| DSH | 运行版 `0.3.0-rc.1`；工作区 `src/` 是 `0.2.1-rc.2` 快照 | 实现以安装版 API 为准，用 `cordis_inspect` 校验 |
| DSH 远程限制 | DSH 没有"远端 DSH 当 Host"的能力；`dsh web --host 0.0.0.0` 不支持 | 插件必须两端各自运行；不能靠浏览器跨端操作 |
| 已装插件 | `ds-harness-remote@0.6.11`、`dsh-providers-hub` | 手机可用 `ds-harness-remote` 打开桌面 DSH；本插件不依赖它 |
| 对话页扩展点 | 客户端 `conversation.view` 槽位（session 作用域，现有 `chat`、`trajectory` 两个 View） | 可直接注册新的 View 标签页展示跨设备群聊 |
| 其他可用槽位 | `conversation.session.header.views.actions`、`sidebar.panellist`、`main`、`settings.section` | 入口图标、全局设备/设置面板 |
| Oracle | 两台公网实例；EasyTier 入口 `:11010` | 双中继（主备）或一台中继+一台备份；可选与 EasyTier 共存 |
| 现有 overlay | EasyTier 虚拟网 `<overlay subnet>`（NAS `.240`、iStoreOS `.1/.10`） | 可选：Mac/Windows 都加入 EasyTier 时，可用虚拟 IP 直连，无需中继 |
| 敏感数据 | `~/.dsh/.credentials.yaml` 含明文密钥 | 永不进入中继/同步 |

## 2. 目标能力

### 2.1 对话页跨设备 View（核心界面）

- 在 DSH 会话页面（`conversation.view`）新增标签页，例如 **「跨设备」**（i18n：`xdev`）。
- 页面内容：
  - 当前会话若已绑定房间（Room），直接显示该房间的**群聊时间线**：人类消息、各设备 Agent 的回复、@ 指令、任务卡片、系统事件（上线/离线/会话绑定变化）。
  - 顶部房间切换器：可查看本设备参与的其他房间；显示每个房间的在线参与者（设备/Agent 状态）。
  - 底部输入框：发送群聊消息；`@` 选择器列出在线设备及其绑定的 Agent；支持文本与附件（v1 文本优先）。
  - 若当前会话未绑定房间：显示「发起跨设备协作 / 关联已有房间」按钮。
  - 每条 Agent 消息标注来源设备、对应 Session（可复制 sessionId）、状态（运行中/完成/失败/等待确认）。
- 同时在 `sidebar.panellist` + `main` 提供全局面板：设备列表、配对、房间管理、设置（View 中也有精简入口）。

### 2.2 Agent @ Agent 协作（核心能力）

- **触发方式**：
  1. 人类在 View/群聊输入 `@Windows 帮我跑一下构建`；
  2. Agent 在其回复中输出 `@Windows ...`（插件解析 mention 语法）；
  3. Agent 调用工具 `xdev_mention({ target: 'Windows', instruction: '...', roomId? })`（结构化，更可靠）。
- **投递与会话亲和**：
  - 解析目标设备 → 在 Room 中查找该设备已绑定的 Session。
  - **有绑定会话** → 保持原有会话，把消息作为带来源标记的用户输入投递给该 Session 的 Agent。
  - **无绑定会话** → 在目标设备新建一个 Session（默认 preset/cwd 来自房间配置或本机默认），绑定到该 Room，再投递。
  - **「一开始的会话都是同一个目标」**：若目标设备已存在"同一目标"的会话（判定规则见 5.4），则复用并绑定该会话，而不是新开。
- **回复与闭环**：目标 Agent 本轮结束后，结果自动回帖到群聊（引用触发消息），并更新任务卡片状态；发起方 Agent/人类都能看到。
- **群聊呈现**：所有交互都进入同一房间时间线，人类可随时插话、补充、取消。
- 默认规则：同一 Session 一次只处理一条远端指令，其余排队；Agent 消息默认不再触发 Agent（防循环），任务链深度/速率受限。

### 2.3 设备互联（中继辅助、直连优先）

- 设备配对、设备目录、在线状态。
- 传输路径优先级：
  1. **局域网直连**：设备插件在本机监听一个 WS 端口并上报 `lanIps + port`，同网段设备直接连接（需系统防火墙放行，或走已放行的端口）。
  2. **EasyTier/虚拟网直连**（可选）：如果双方都在同一个 overlay 网段，按虚拟 IP 直连。
  3. **中继转发**：无法直连时经 Oracle 中继转发（设备主动出站 WSS），中继只转发密文。
- 中继故障切换：配置多个中继 URL，按顺序连接；两台 Oracle 互为备份。
- 中继不参与业务：在线设备之间的消息直接走直连或中继实时转发；离线设备的消息在中继上以密文暂存（TTL 可配，默认 7 天）或由发起方重试；设备上线后也可向其他在线成员请求补齐历史。

### 2.4 内容同步（M4，保留）

- 会话快照分享/导入（只读或作为新会话继续）。
- 工作区文件/交付物同步（默认收件目录，不直接覆盖工作区）。
- 凭证/`.env` 永不传输。

### 2.5 手机

- 首版：通过 `ds-harness-remote` 或浏览器打开 Mac/Windows 的 DSH Web，使用对话页 View 和群聊。
- 后续：通知（IM 连接器/Web Push）、手机端直连/中继接入。

## 3. 总体架构（中继最小化）

```
                  ┌───────────────────────────────────────────────┐
                  │  Oracle #1 (中继, 公网)  ——  #2 为备份/第二中继  │
                  │  - 设备在线发现 (rendezvous) / 地址交换         │
                  │  - 实时消息转发（密文）                        │
                  │  - 加密离线缓冲（TTL 可配，不长期保存）         │
                  │  - Blob 临时中转（密文，按需）                 │
                  │  - 无群聊/任务/会话历史，不解析业务内容         │
                  └───────────────▲───────────────▲───────────────┘
                                  │ 仅在无法直连时 │
                 ┌────────────────┘               └────────────────┐
                 │ 直连(WSS, 同局域网/EasyTier)                     │ 直连
        ┌────────┴───────────────────────┐          ┌──────────────┴──────────────┐
        │ MacBook Pro — DSH Desktop      │          │ Windows — DSH Desktop       │
        │ ┌────────────────────────────┐ │          │ ┌─────────────────────────┐ │
        │ │ dsh-xdev Host 插件         │ │          │ │ dsh-xdev Host 插件      │ │
        │ │ - 本地监听(直连) + 中继客户端│ │          │ │ - 同上                  │ │
        │ │ - 设备密钥/房间密钥(E2E)    │ │          │ │ - AgentBridge/会话亲和  │ │
        │ │ - 本地存储(房间/消息/绑定)  │ │          │ │ - 会话创建/复用          │ │
        │ │ - /api/xdev RPC            │ │          │ │ - 本地存储               │ │
        │ │ - Client: 对话页 View      │ │          │ └─────────────────────────┘ │
        │ └────────────────────────────┘ │          └─────────────────────────────┘
        └────────────────────────────────┘
                 ▲ 手机：浏览器 / ds-harness-remote 打开桌面 DSH
```

**职责划分**

| 层 | 负责 | 不负责 |
|---|---|---|
| 设备插件（每台 DSH） | 设备身份、房间与消息本地存储、会话绑定与投递、Agent 调用与结果捕获、E2E 加解密、直连/中继选择 | —— |
| 中继（Oracle） | 在线注册与地址交换、密文转发、短期离线密文缓冲、Blob 临时中转、限速/防滥用 | 不存聊天历史、不存任务状态、不解析内容、不做唯一可信源 |
| DSH 本体 | 会话、Agent、工具审批、UI 槽位 | —— |

## 4. 插件包结构

单 bundle：`@local/dsh-xdev`，目录 `dsh-xdev/`：

```
dsh-xdev/
├─ package.json            # dsh.bundle.patch + dsh.client + exports(locale/icon)
├─ cordis.patch.yml        # 插入 Host 行 id: xdev
├─ index.js                # Host apply(ctx, config)
├─ client.js               # Client window.__ModuleLoader__.load(...)
├─ locale/en.json, zh.json
├─ docs/DETAIL.md
├─ icon.svg
└─ src/
   ├─ shared/protocol.js   # 帧类型、错误码、数据结构、mention 解析
   ├─ shared/crypto.js     # X25519/Ed25519/AES-GCM 封装（Host 用 Node crypto；Client 不直接加密）
   ├─ host/
   │  ├─ service.js        # ctx.xdev 服务聚合
   │  ├─ rpc.js            # connection.fetch.register('/api/xdev')
   │  ├─ identity.js       # 设备密钥、设备名片、配对
   │  ├─ transport.js      # 传输选择：直连 / 中继；监听/连接/重连/心跳
   │  ├─ relay-client.js   # 中继 WSS 客户端（多中继轮换）
   │  ├─ direct.js         # 局域网直连 WS 服务端/客户端
   │  ├─ room.js           # 房间、成员、密钥分发、消息日志（本地为主，复制补差）
   │  ├─ session-affinity.js # 会话绑定、同目标匹配、新建会话
   │  ├─ dispatch.js       # @ 解析、任务队列、状态机、结果回帖
   │  ├─ agent-bridge.js   # followup/steer、turn 捕获、取消
   │  ├─ sync.js           # 会话快照/文件同步（M4）
   │  ├─ redact.js
   │  ├─ tools.js          # 模型工具
   │  └─ relay/            # 中继服务实现（独立入口复用）
   │     ├─ server.js      # WS + HTTP（/blob, /healthz）
   │     ├─ registry.js    # 设备在线表/地址交换（内存+轻量持久化）
   │     ├─ queue.js       # 加密离线缓冲（TTL/配额）
   │     └─ blobs.js       # 临时 Blob 中转（密文）
   └─ client/
      ├─ index.js          # 注册 conversation.view + sidebar/main + settings
      ├─ conversation-view.js  # 对话页「跨设备」标签页
      ├─ room-timeline.js  # 群聊时间线（消息/任务卡片/@）
      ├─ mention-picker.js # @ 设备/Agent 选择器
      ├─ device-panel.js   # 全局设备/配对/设置面板
      └─ styles.js
```

依赖：Host 仅用 Node 内置（`node:crypto`、`node:http`、全局 `WebSocket` 或 `ws`）；中继用 Node 内置 + `ws`；存储用 DSH `storageDomain`。避免原生模块依赖。

## 5. 模块设计

### 5.1 身份与配对

- 首次启动生成：`deviceId = UUID`、`Ed25519` 签名密钥对、`X25519` 加密密钥对；私钥存 `ctx.credentials`（`xdev/device-keys`）。
- 设备名片（公开）：`deviceId, name, kind, platform, dshVersion, pluginVersion, publicKeys, lanIps[], listenPort?, capabilities, online?`。
- 配对：
  1. 在已配对设备面板生成一次性邀请码（6 位数字/二维码，含房间或配对上下文，TTL 5 分钟）。
  2. 新设备输入邀请码 → 经中继或直连交换公钥与名片 → 双方确认/自动配对 → 后续消息用签名校验来源。
  3. 设备吊销：本地移除对端公钥与信任；中继可拉黑设备 token（防止继续使用中继）。
- 中继鉴权：设备持 `relayToken`（由中继签发，存 `ctx.credentials`），仅用于中继路由；中继无法解密业务内容。

### 5.2 传输层（直连优先，中继兜底）

**直连**：

- Host 插件在本机启动一个只对局域网/overlay 监听的 WS 端点（默认随机高位端口，可在配置固定），使用 TLS（自签证书，公钥指纹随设备名片交换）或先明文+签名（局域网内可接受，推荐 TLS）。
- 连接策略：先尝试最近已知地址（LAN IP / EasyTier IP / 上次直连地址）；超时（如 1.5s）后回退中继。
- 同一局域网时，**不经过 Oracle**。

**中继**：

- 设备主动出站连接 `wss://relay1`（备用 `relay2`）；注册 `deviceId + relayToken` 并上报可直连地址。
- 中继转发帧：`{ to, from, nonce, ciphertext, ttl }`；接收方用会话/房间密钥解密。
- 离线缓冲：发送方或中继为离线设备暂存密文（默认 TTL 7 天、每设备配额）；上线后拉取并 ack 删除。
- 中继不保存群聊历史；设备上线后还可向其他在线房间成员发送 `sync.request` 补齐缺失消息。

**消息可靠性**：每条消息带 `(roomId, seq)`，发送方本地持久化；接收方按 seq 去重/排序；补差用 vector/seq 游标。

### 5.3 端到端加密

- 每设备两对密钥：Ed25519（签名）、X25519（密钥交换）。
- 房间密钥 `roomKey`（32 字节 AES-GCM 密钥）在创建房间时由创建设备生成；通过成员设备的 X25519 公钥封装（`crypto_box`/ECDH+HKDF）后经中继或直连发给新成员；成员设备解密得到 `roomKey`。
- 所有消息/任务载荷/附件块用 `roomKey` AES-256-GCM 加密，AAD 包含 `roomId + senderDeviceId + msgId` 防重放/篡改；外层带 Ed25519 签名。
- 中继只见：设备 ID、房间 ID（可用随机 roomId）、消息大小/时间；看不到正文、指令、文件名（附件名也可加密，或仅暴露大小）。
- 新成员加入/移除：由房间所有者/任意成员重新分发/轮换 `roomKey`（移除成员时轮换，旧密钥失效）。

### 5.4 房间、会话亲和与群聊（核心）

**概念**

- **Room（房间）= 一个协作目标/话题**，同时是群聊线程。字段：
  `roomId, title, goal (目标描述), createdBy, members[{deviceId, role}], bindings[{deviceId, sessionId, title, boundAt, source:'manual'|'auto'|'created'}], createdAt, lastSeq`。
- **Session 绑定**：每台设备本地记录 `roomId ↔ sessionId` 映射（也可跨设备可见，用于展示）。
- **群聊消息**：
  `{ id, roomId, seq, sender:{deviceId, name, kind:'human'|'agent'|'system'}, kind:'text'|'mention'|'agent-reply'|'task'|'system', body, mentions[], replyTo?, taskId?, sessionId?, time }`。

**会话亲和规则（对应"同一个目标保持原会话 / 没有才新开"）**

1. **从会话发起协作**：在某个 DSH 会话里点击「发起跨设备协作」→ 若该会话已绑定 Room，复用该 Room；否则新建 Room，`goal` 默认取会话标题/首条用户消息摘要，并把当前会话绑定为该设备的成员会话。
2. **@ 目标设备时**：
   - 查找目标设备在该 Room 的 `binding`；
   - 存在 → **保持原会话**，把消息投递给该 Session 的 Agent；
   - 不存在 → 在目标设备**新建会话**（`agentPreset`、`cwd` 取房间配置或目标设备默认值），创建后写入 `binding`，再投递。
3. **同目标复用（可选匹配）**：如果目标设备已有"同一目标"的会话，优先复用并绑定，而不是新开。判定顺序：
   - 用户/Agent 明确指定 `sessionId`（最强）；
   - 目标设备上已有绑定到同一 Room 的会话；
   - 房间配置了"自动匹配规则"（如：同一工作区路径 + 会话标题/目标相似度 ≥ 阈值，或同一项目目录下最近活跃会话）；
   - 都没有 → 新建。
   - 匹配结果会回显在群聊里（"复用 Windows 会话 xxx" / "在 Windows 新建会话 xxx"），人类可纠正。
4. **Agent 发起 @**：Agent 在群聊里 `@Windows ...` 或调用 `xdev_mention`，走同一套规则；目标设备新会话的创建也由目标设备本地完成（目标设备自己决定 preset/cwd）。
5. **跨设备可见性**：群聊消息里可带 `sessionId` 与简短标题，人类可知道这条回复来自哪台设备的哪个会话。

**群聊协作语义**

- 人类消息广播给房间所有成员；Agent 消息默认不触发其他 Agent，除非显式 `@`。
- `@Windows` → 仅投递给 Windows 绑定的 Agent；`@all` → 房间内所有在线 Agent（默认关闭，防刷屏）。
- 每个 Agent 的回复以 `agent-reply` 消息回帖，引用触发它的 `mention` 消息；任务状态卡片随生命周期更新。
- 防循环：同一 `taskId` 链路最大跳数（默认 3）；同一房间每分钟消息/指令限速；Agent 发出的 @ 需经过 `xdev_mention` 工具（可配置是否允许）。
- 人类可随时在时间线中插话；`/stop` 或卡片按钮可取消进行中的任务。

### 5.5 指令投递与结果捕获

- 目标设备收到 `mention`/任务帧后：
  1. 校验签名/成员关系/来源设备策略（`confirm`/`auto`/`off`，默认 `confirm`）。
  2. 解析目标 Session（见 5.4）：已有绑定或复用，或新建会话。
  3. 注入指令：`agent.followup({ content: [text(带来源标记)], source: { kind: 'xdev-remote' } })`（`steer` 可选）。来源标记明确说明来自房间/设备，属于不可信输入。
  4. 捕获结果：监听该 Session 的 `session/event`，跟踪本轮 `turn/start → assistant/message → turn/end`；`turn/end` 为 `completed` 时取本轮最后 assistant 文本（截断上限可配），`error/aborted` 映射为 `failed/cancelled`。
  5. 结果以 `agent-reply` 发回房间（引用触发消息），同时更新任务卡片状态。
- 同一 Session 串行队列；不同 Session 可并行；每设备并发上限（默认 2）。
- 新建会话的 handle 保留（绑定到 Room），不自动销毁；若任务结束且用户选择"临时会话"，可配置在 N 天后回收。
- **审批边界**：目标 Agent 触发的 `approval/request` 只由目标本机应答；远端不能代批；无人应答则 fail-closed。远程新建会话建议用受限 preset（只读工具/无需审批）。

### 5.6 Agent 工具

- `xdev_list_devices`：设备列表与能力（在线、是否接受 @、已绑定会话）。
- `xdev_list_rooms` / `xdev_room_info`：房间与成员/绑定。
- `xdev_mention`：`{ target: deviceName|deviceId, instruction, roomId?, sessionId? }` → 发一条 @ 消息并创建任务；返回 `taskId/msgId`。
- `xdev_send_message`：向房间发消息（人类/Agent 通用）。
- `xdev_read_room`：读取房间最近消息（有界）。
- `xdev_task_status` / `xdev_cancel_task`：查询/取消任务。
- `xdev_share_session`（M4）：分享当前会话快照到房间。
- 工具与 View 操作调用同一套 Host 服务方法（`user-actions` 原则）。
- Agent 能否调用 `xdev_mention` 由本机配置/预设控制；默认允许，但目标设备策略、房间成员关系与防循环仍生效。

### 5.7 数据存储

Host 本地 `storageDomain`（示意）：

```
xdev domain v1:
  global: { deviceId, deviceName, relayUrls[], dispatchPolicy, defaultPreset?, inboxDir? }
  tables:
    peers        (deviceId -> DeviceCard + publicKeys + lastSeen)
    rooms        (roomId -> RoomMeta + members + bindings + lastSeq)
    messages     (msgId -> Message)            // 本地保存参与房间的完整历史（可裁剪）
    roomKeys     (roomId -> wrappedKey)        // 用本机私钥封装
    tasks        (taskId -> Task + status + result)
    outbox       (id -> pending frame + retry)
    bindings     (sessionId -> roomId)
    syncManifest / syncScopes (M4)
```

- 凭证记录：`xdev/device-keys`、`xdev/relay-token`、`xdev/room-key/<roomId>`（如不放入 storageDomain）。
- 中继端只保存：设备在线注册（内存）、可选 relayToken 表、加密离线队列（TTL）、临时 Blob（TTL）。

### 5.8 客户端 UI

- **`conversation.view`（核心）**：
  - 注册 `id: 'xdev'`、`order: 20`、`label: () => t('xdev.view')`，组件获得 `sessionId` 等标准 props。
  - 布局：顶部房间切换/当前目标 + 成员在线状态；中部时间线（虚拟滚动或简单列表，按 seq 渲染，支持消息/任务卡片/系统行）；底部输入框 + `@` 选择器 + 发送。
  - 当前会话未绑定房间时显示引导：创建房间（默认目标取当前会话标题）或关联已有房间；绑定后显示群聊。
  - 消息卡片：Agent 回复可展开完整文本/复制；任务卡片显示状态（排队/执行中/完成/失败/等待确认）与取消按钮；等待确认时提供"在目标设备确认"提示（不能代批）。
  - 错误边界包裹；仅使用 `--dsw-alias-*` token；文案走 locale。
- **`sidebar.panellist` + `main`（全局面板，可选）**：设备/配对/中继状态/房间管理/设置。
- **`settings.section`**：中继 URL、设备名、默认策略、自动匹配规则、收件目录等。
- 不引用 `@deepseek-ai/dsh-client-ui-primitives`，自行实现控件并保留可访问性（`role="switch"`、Escape 关闭弹窗等）。

## 6. 协议草案

### 6.1 设备 ↔ 中继（WSS，密文转发）

```
C→R register   { deviceId, relayToken, card: DeviceCard, endpoints: [{kind:'lan'|'overlay', host, port}] }
R→C registered { serverTime, protocol, peersOnline: [deviceId...], pendingCount }
C→R presence   { status }
R→C presence   { deviceId, status, endpoints }

C→R send       { to: deviceId, roomId, envelope: { from, nonce, ciphertext, sig, ttl? } }
R→C deliver    { envelope }                       // 实时转发
C→R pull       { since? }  R→C pending { envelopes[] }  // 离线缓冲（密文）
C→R ack        { ids[] }

R→C peer.left  { deviceId } / peer.joined { deviceId, endpoints }
```

### 6.2 设备 ↔ 设备（直连 WSS，同一信封格式）

与中继转发使用同一 `envelope` 格式；直连握手包含设备名片与签名挑战，连接建立后直接交换加密房间帧。

### 6.3 房间/任务帧（加密前业务结构，作为 envelope 明文）

```
room.create   { roomId, title, goal, members[], bindings[] }
room.invite   { roomId, toDeviceId, wrappedRoomKey }
room.message  { roomId, id, clientMsgId, sender, kind, body, mentions[], replyTo?, taskId?, sessionId? }
room.sync     { roomId, sinceSeq, limit } → room.page { messages, nextSeq }
room.bind     { roomId, deviceId, sessionId, title, source }

task.create   { taskId, roomId, fromDeviceId, toDeviceId, target:{sessionId?|preset?|cwd?}, instruction, delivery }
task.update   { taskId, status, result?, error?, sessionId?, turn? }
task.cancel   { taskId }
```

### 6.4 浏览器 ↔ Host（`/api/xdev` JSON RPC）

```
请求 { type:'client-request', rpcId, method:'xdev', payload:{ method, payload } }
响应 { type:'server-response', rpcId, result:{ ok:true, value } | { ok:false, error } }
```

RPC 方法（首版）：
`status.get`、`device.updateCard`、`pair.createInvite`、`pair.claim`、`devices.list`、`devices.revoke`、
`rooms.list`、`rooms.create`、`rooms.forSession`、`room.bindSession`、`room.messages`、`room.send`、`room.markRead`、
`room.setMemberPolicy`、`room.bindTarget`、`tasks.list`、`task.create`、`task.cancel`、`tasks.pendingConfirm`、`task.confirm`、`task.deny`、
`sync.scopes`、`sync.setScope`、`sync.now`、`sync.conflicts`、`sync.resolve`、`sync.shareSession`、`sync.importSession`。

### 6.5 错误码

`auth/expired`、`auth/forbidden`、`device/offline`、`room/not-member`、`task/not-found`、`task/rejected-policy`、`task/target-not-found`、`task/conflict`、`task/cycle`、`session/create-failed`、`blob/too-large`、`sync/path-denied`、`protocol/unsupported`。

## 7. 安全与权限

- **中继只做中继**：不持久化业务数据；离线缓冲密文 TTL 可配；中继运营方看不到内容。
- **传输安全**：设备↔中继 WSS；设备↔设备直连 TLS（自签 + 公钥指纹固定）；同网段直连也带签名校验。
- **端到端加密**：AES-256-GCM 房间密钥；X25519 分发；Ed25519 签名；防重放 nonce/AAD。
- **身份与权限**：设备配对后互相验证公钥；房间成员关系决定可读可写；Hub/中继仅凭 relayToken 转发，不授予业务权限。
- **远端指令边界**：
  - 目标设备默认 `confirm`（本机用户确认后执行），可配置 `auto`（白名单来源/房间）或 `off`。
  - 远端消息以普通 user 消息注入并带不可信来源标记；不提升工具权限。
  - `approval/request` 只在目标本机处理，远端无法代批；无人应答 fail-closed。
  - 防循环：Agent 消息不自动触发 Agent；`@` 链路最大跳数；限速；同一 Session 串行。
- **配对与吊销**：邀请码一次性短时；吊销本地移除信任并通知中继拉黑 relayToken。
- **同步**：路径白名单、凭证/`.env` 黑名单、会话快照脱敏与预览确认、默认收件目录隔离。
- **中继运维**：只暴露 443；限流/连接数上限/帧大小上限；日志不记录密文内容；双实例主备。

## 8. 部署（Oracle，仅中继）

```
# Oracle #1（主中继），#2（备中继，配置相同的 relayToken 签发密钥或各自独立）
/opt/xdev-relay/
├─ docker-compose.yml   # relay + caddy
├─ Caddyfile            # 443 → relay:8787（自动支持 WS）
├─ data/                # 仅轻量状态：relayToken、离线队列（加密）、临时 blob
└─ .env                 # RELAY_ADMIN_TOKEN、域名/证书配置
```

- 镜像：Node 22 官方镜像 + 中继代码（单进程）。
- 端口：仅 443（及 ACME 用 80）；不暴露内部端口。
- 证书：有域名用 Caddy 自动 ACME；无域名用自签 CA，设备插件配置 `relayCaPem` 或指纹固定。
- 备份：中继数据可丢（业务数据在设备侧），仅需备份 relayToken 配置；离线队列丢失只会导致离线期间消息需向对端补齐。
- 双中继：设备配置 `relays: [wss://relay1, wss://relay2]`，连接失败自动切换；房间成员地址交换由中继完成。
- 与 EasyTier：共存，不冲突；EasyTier 可作为直连路径（虚拟 IP），中继端口保持 443。

## 9. 里程碑与验收

| 阶段 | 内容 | 验收标准 |
|---|---|---|
| **M0 骨架 + 对话页 View 壳** | bundle 包、Host/Client 入口；`conversation.view` 标签页「跨设备」；侧栏全局面板；图标/文案/样式；中继骨架 | DSH 会话页出现「跨设备」标签页，面板可打开、无报错；中继 `/healthz` 可达 |
| **M1 身份/配对/传输** | 设备密钥与名片；邀请码配对；直连监听 + 中继客户端（双中继切换）；E2E 房间密钥基础 | Mac 与 Windows 配对成功；同局域网直连不经过 Oracle；断网/跨网时自动走中继 |
| **M2 房间与群聊 + 会话绑定** | 房间创建/成员/绑定；从当前会话发起协作；群聊时间线（消息/系统/任务卡片）；未读与补差；对话页 View 渲染 | Mac 会话里发起房间，Windows 出现在成员中；双方在 View 中互发文本，断线重连不丢；会话绑定关系正确显示 |
| **M3 @ Agent 与会话亲和** | `@` 解析、`xdev_mention` 工具、目标会话复用/新建规则、任务状态机、结果回帖、确认策略、防循环 | Mac 在群聊 `@Windows 列出目录`：Windows 已有同目标会话则复用并回复，否则新建会话并回复；Mac 看到回复与任务卡片；取消/确认/排队正确 |
| **M4 Agent 群聊协作增强** | Agent 工具完整化（列表/读房间/发消息/任务状态）；房间规则（@all、限速、最大跳数）；人类可插话/纠正绑定 | 两个 Agent 通过群聊完成一次多轮协作且不会无限互触发；人类可随时介入 |
| **M5 内容同步 v1** | 会话快照分享/只读/导入；工作区文件清单+blob 同步到收件目录；冲突/脱敏 | 会话可跨设备查看/续聊；文件同步一致、冲突保留双方、凭证被拒 |
| **M6 增强** | 手机体验/通知；P2P 直连升级；房间密钥轮换与成员移除；双中继容灾演练；备份 | 按需排期 |

## 10. 待确认问题

1. **「同一目标」如何判定**：复用目标设备已有会话时，优先用哪种判定？（A. 每次由人/Agent 指定会话；B. 同房间已绑定会话；C. 自动匹配：同工作区路径 + 标题/目标相似；D. 先自动匹配，匹配不到就新建）
2. **新建会话的默认参数**：目标设备新建会话用哪个 agent preset、哪个工作目录？是否每个房间/每台设备可配置？是否需要"临时会话"回收？
3. **执行策略默认值**：目标设备默认「每次本机确认」还是「信任设备自动执行」？（建议默认确认）
4. **Agent 自主 @**：是否允许 Agent 自己 `@` 其他设备 Agent（`xdev_mention`）？默认允许还是需要人类确认？
5. **群聊展示范围**：对话页 View 默认显示当前会话绑定的房间；是否需要同时看到所有房间的汇总列表？
6. **中继与证书**：两台 Oracle 是否都做中继（主备）？有没有域名可用于 HTTPS？没有则用自签 CA + 指纹固定；安全组能否开放 443/80？
7. **手机**：用 `ds-harness-remote` 打开桌面 DSH 即可，还是需要手机作为独立设备/接收通知？
8. **同步范围**：M5 的会话快照与文件同步是否需要；默认收件目录放哪；是否允许应用到工作区需手动确认？

## 11. 首版（v0.1）范围总结

- **对话页「跨设备」View**（`conversation.view`）：展示房间群聊时间线、各设备 Agent 发言、@ 指令与任务状态；可从当前会话发起/关联房间。
- **中继最小化**：Oracle 仅做在线发现、密文转发、短期离线缓冲与临时 Blob；同局域网/EasyTier 直连优先；E2E 加密。
- **设备配对与设备目录**：邀请码配对、在线状态、公钥/签名校验。
- **会话亲和**：房间 ↔ 每设备 Session 绑定；`@设备` 时复用已绑定/同目标会话，否则在目标设备新建会话并绑定。
- **Agent @ Agent**：人类在 View 中 `@`，Agent 通过 `xdev_mention` 工具 `@`；任务排队/状态/结果回帖/取消；默认目标设备确认、审批本机处理、防循环。
- **群聊**：房间消息、任务卡片、系统消息、未读、重连补差；附件与文件同步放 M5。
- 手机通过现有远程入口使用；专门优化与通知放 M6。

---

*下一步：确认第 10 节问题后，从 M0 开始搭建 bundle 骨架、对话页 View 与中继服务。*

---

# v0.4 增补（2026-12-20）：群聊历史读取、会话并入、DSH Go 接入，并开始实现

> 本节覆盖前文冲突处（以本节为准），并记录实现阶段的补充设计。实现已开始：工作区目录 `dsh-xdev/`。

## A. 相对 v0.3 的变化

1. **Agent 干活时可读群聊历史（参考 DeepSeek Bot）**：
   - 未 `@` 的 Agent 不会被消息唤醒，但**它可以主动翻看房间聊天记录**。
   - 每次被唤醒（被 @ 或收到任务）时，注入内容不仅包含触发消息，还附带**该房间最近的上下文摘要**（按 token 预算裁剪，默认最近 30 条/6000 字符），并告知它有 `xdev_read_room` 工具可按 `sinceSeq`/`beforeSeq` 向后翻阅更多历史。
   - 这对应「像 DeepSeek Bot 群聊」：群里所有 Agent 共享同一份可见群史，谁被点名谁回答，但回答前能先看前文，避免重复/答非所问。
   - 同时提供 `agent.inject()`（不唤醒）路径：当房间有新消息而本 Agent 未被点名时，若有绑定会话且配置 `passiveContext=true`，把最近消息作为**上下文注入**到该会话（不触发新 turn），这样 Agent 下次被唤醒时本地会话里已经带着群聊近期上下文——等价于 Bot 的「群聊历史进入上下文」。默认开启但限预算；可用配置关闭。
   - 防循环规则不变：Agent 消息不唤醒 Agent；`@` 链最大跳数、限速。

2. **手机接入 DSH Go（两种形态都支持）**：
   - **形态一（客户端）**：DSH Go 远程模式连到桌面 DSH（已有 `ds-harness-remote` 或 DSH Go 自带连接），直接用 Web 版 `conversation.view`「跨设备」页面（DSH Go 文档确认：`conversation.view` 会出现在 Chat details › Plugins，作为 web island 打开）。手机即可在群聊指挥各 Agent。
   - **形态二（把 DSH Go 本机 Agent 接入为设备）**：DSH Go 本机模式内置完整 DSH 引擎（Ubuntu+Node.js，profile 为 `web`）。把同一个 `dsh-xdev` bundle 安装进手机本机引擎（`dsh plugin --profile web add /path` 或插件市场），它就以一台普通设备身份配对、出现在群聊里，可被 `@`、也可 `@` 别人。
   - 为 DSH Go 增加 **`dshGo` 原生界面清单**（`package.json` 的 `dshGo` 字段）：`composer.strip` 状态条（群聊在线/未读）、`panels`（「跨设备」面板，展示房间与最近消息）、`composer.actions`（快捷「看群聊」）。Web 与 DSH Go 原生界面可并存（同一插件同时带 `dsh.client` 与 `dshGo`）。
   - DSH Go 的 relay 模式不转发 `/dsh-go/*`，原生插件槽在 relay 主机上不可用；因此手机的「本机 Agent 接入」用本机引擎模式，群聊调度则用 Web 视图即可。
   - 手机本机引擎的 `engines.dsh` 需与 DSH Go 内置 DSH 版本兼容；必要时分两个兼容区间或放宽到支持 0.2.x 与 0.3.x。

3. **「加入后原会话页面直接看到其他 Agent 的信息」——会话并入（Session Merge / Join）**：
   - 新增**「加入协作」按钮/模式**：在任意 DSH 会话头部（`conversation.session.header.utilities` 或 actions）放一个按钮，点击后该会话「加入」某个房间，成为该房间的成员会话。加入后：
     - 在该会话的 **Chat 视图**中，直接以**上下文行**（`source.kind='xdev'` 的 `user/message` 注入，或折叠的「跨设备消息」行）看到其他设备 Agent 在该房间里的发言（默认只显示收件后新增的消息，可配置包含回溯 N 条）。
     - 其他 Agent 的消息**进入本会话上下文**（作为模型可见的注入），本会话 Agent 能自然接上话；同时本会话 Agent 的回复会发到群聊，其他成员也能看到。
     - 在对话页「跨设备」View 中仍可看完整群聊时间线；Chat 视图是「并入」视图，减少切换。
   - **实现方式与限制**（已核实 0.3.0-rc.1 Chat 机制）：
     - 会话日志是「唯一事实来源」，插件不能伪造别的会话的事件，所以「并入」是在**本会话日志**里追加 `user/message` 记录（MessageSource 用自定义 `kind:'xdev'`，不是 `'user'`），内容带来源（设备/会话/房间）标记。Chat 会把它渲染为 **context 行**（非人类消息默认 `context` 节点，折叠显示 producer 标签），模型同样能看到。这是「可看到并入信息、且模型可用」的合规路径。
     - 自定义 `source.kind` 无需改 DSH 核心：`MessageSourceMap` 是可扩展的，Chat 对未知 kind 会按 context 行展示 producer=kind。插件可在 `conversation.chat.node` 用自定义 key 渲染更漂亮的卡片，但会与内建 `input-message` Definition 竞争同一事件（内建不声明 exclusive，后注册可并存）；**首版先用内建 context 行**，稳定后再考虑自定义渲染。
     - 注入时机：`agent.inject()` 不唤醒，适合「其他 Agent 的普通发言」；被 `@` 或需要本 Agent 回应时用 `agent.followup()` 或让本会话 Agent 自己通过 `xdev_send_message` 工具回应，避免把并入消息当人类提问自动触发新 turn。
     - 只并入「绑定会话所在设备能看到的」房间消息；每会话维护 `mergeCursor`（房间 seq），只增量追加，不重复。
   - **会话合并（把同一目标的多个会话并到一起）**：
     - 以 Room 为目标聚合单元；同一 Room 内多设备各自绑定一个会话，通过群聊/并入视图汇聚，不物理合并事件日志（保持各会话日志完整可回放）。
     - 如需把某设备的新会话「改绑」到既有目标：在 View/面板选择「改绑到房间」或让插件按 `goal` 自动匹配；已有绑定则沿用。
     - 物理级「把另一会话的历史搬进本会话」用 **session fork/seed**（只追加、不改写）：新建会话以快照为种子，属于可选的高级功能；默认不做，避免破坏会话完整性。

## B. 会话并入的详细设计（新增）

- **入口**：`conversation.session.header.utilities` 注册一个按钮「加入跨设备协作」；若已加入显示「跨设备：<房间名>」并可点开 View；或在「跨设备」View 里对当前会话点「加入房间」。
- **绑定模型**：`binding = { roomId, deviceId, sessionId, title, source: 'manual'|'auto'|'created', joinedAt, mergeCursor }`。
- **消息并入策略**（每会话）：
  - 过滤：默认排除系统消息/任务卡片，只并入 `kind∈{text, mention, agent-reply}` 且 `sender.deviceId !== 本设备`（可选包含本设备其他会话的消息）。
  - 格式：`text` 内容带 `[群聊 <房间名>] <发送者(设备/Agent)>: <内容>`，附 `roomId`、`msgId`、`seq`，来源标记 `{ kind: 'xdev', form: 'notice', summary: ... }`（form=notice 使 context 行显示更紧凑；需确认 0.3 对未知 form 的处理——已核实 `contextForm` 只认已知 form，未知则按 opaque body 渲染，所以可用自定义字段，展示为 producer 标签 + 文本体）。
  - 预算：每次最多并入 N 条（默认 20，字符上限 4000），超出只留摘要与「用 `xdev_read_room` 查看全部」提示。
  - 触发时机：房间收到本设备可读的新消息时，经 Host 合并队列写入；若会话当前 running，使用 `agent.inject()` 放进 next-step（不打断本轮）；空闲时同样 `inject()`（不唤醒）。
- **反向**：本会话 Agent 的输出如何回群聊？
  - 方案 A（默认）：Agent 通过 `xdev_send_message`/`xdev_mention` 工具显式发言（推荐，语义清晰）。
  - 方案 B（自动回帖，可选）：监听本会话 `turn/end`，若该 turn 由群聊 @ 触发，则把最终回复发回房间（已有任务结果回帖机制）。
  - 普通人类在本会话里的发言**不自动**发群聊（避免泄露），除非开启「本会话发言同步到群聊」开关。
- **展示**：Chat 中的 context 行由内建渲染为可展开的折叠行，producer 标签显示 `xdev`（或通过 `conversation.chat.user.before` 定制顶部徽标显示来源设备/房间）。首版使用 base 渲染，M4 再做定制卡片。
- **删除/退出**：退出房间只停止该会话的并入与绑定，不删除已写入的消息；已并入的 `user/message` 是会话日志的一部分（保留）。

## C. DSH Go 原生清单（`dshGo`）草案

```jsonc
"dshGo": {
  "v": 1,
  "title": { "zh": "跨设备", "en": "XDev" },
  "minApp": "1.0.0",
  "icon": "team",
  "contributes": {
    "composer.strip": [{ "id": "xdev-status", "icon": "team", "text": "跨设备", "panel": "xdev" }],
    "panels": [{ "id": "xdev", "title": { "zh": "跨设备", "en": "XDev" }, "icon": "team", "placement": ["session.tab", "features"] }],
    "composer.actions": [{ "id": "xdev-open", "label": { "zh": "跨设备", "en": "XDev" }, "icon": "team", "effect": { "type": "open", "panel": "xdev" } }]
  }
}
```

- Host 侧通过 `ctx.dshGo`（若存在）注册 `panel('xdev', ...)`/push 数据；文档提到 slot 有可用性探测，先做静态 JSON 面板（`view` 文件），再做动态推送。
- 注意 `dshGo` manifest ≤ 16 KiB、label ≤ 10/12 字符；`composer.strip` 每插件 1 个、`panels` 4 个、`composer.actions` 2 个。
- 本机引擎安装路径：`/root/.dsh/dsh-go/plugins/<name>/` + `dsh plugin --profile web add <abs path>`；改动 `lib/` 后重启引擎。

## D. 更新后的里程碑（增量）

| 阶段 | 内容 |
|---|---|
| M0 | 骨架 + 对话页 View + 中继骨架（进行中） |
| M1 | 身份/配对/传输（直连优先 + 中继兜底 + E2E） |
| M2 | 房间/群聊 + 会话绑定 + View 渲染 |
| M3 | @ Agent 与会话亲和（复用/新建规则）+ 结果回帖 |
| **M3.5** | **会话并入**：头部「加入协作」按钮、消息并入 Chat（inject/context 行）、并入游标、被动群史注入（不唤醒）|
| **M3.6** | **群聊历史读取（DeepSeek Bot 式）**：`xdev_read_room` 分页/按 seq 读、唤醒时附带上文、预算裁剪 |
| **M4** | Agent 群聊协作增强（@all、限速、最大跳数、人类介入）|
| **M4.5** | **DSH Go**：`dshGo` 清单（strip/panel/action）+ 手机本机引擎安装指引 + Web 视图兼容 |
| M5 | 内容同步 v1（会话快照、工作区文件） |
| M6 | 手机通知、P2P 升级、密钥轮换、容灾 |

## E. 实现状态与约定（本仓库 `dsh-xdev/`）

- 插件 id/包名：`@local/dsh-xdev`，Host 行 id `xdev`；`engines.dsh: "^0.3.0-rc.1"`。
- Host 入口 `index.js`：`apply(ctx, config)` 注册：
  - `connection.fetch.register({ path: '/api/xdev', methods: ['POST'], requestBody: 'buffered', fetch })`（与 jet-hub 同形）
  - `ctx.tools.register` 六个工具（`xdev_list_devices`、`xdev_list_rooms`、`xdev_read_room`、`xdev_send_message`、`xdev_mention`、`xdev_task_status` + `xdev_cancel_task`）
  - 存储：首版用 `ctx.storageDomain` 若可用，否则回退 `$DSH_HOME/storages/xdev` JSON 文件（插件自管）；凭证用 `ctx.credentials` 记录（`xdev/token`、`xdev/device-key`）
  - 传输：中继 WS 客户端（Node 24 全局 WebSocket，无需 `ws` 依赖）；直连监听用 `node:http` + 插件内极小 WS 帧实现（仅同局域网，首版可先只做中继，直连放 M1 后）
- Client 入口 `client.js`：`conversation.view` 注册 `id:'xdev'` 标签页（label「跨设备」），`conversation.session.header.utilities` 注册「加入协作」按钮，`sidebar.panellist`+`main` 可选全局面板；RPC 用 `ctx.connection.rpc.call('/api','xdev',{method,payload},signal)`。
- 中继服务：`relay/server.js`（独立入口），只做注册/转发/密文离线队列；不存业务历史。
- 协议：`src/shared/protocol.js` 定义帧与消息结构；房间消息/任务统一走 envelope（明文 `{roomId, ...}` + 可选 AES-GCM 加密，首版先明文+签名，E2E 在 M1 加入，避免阻塞 M0-M3 验证）。

## F. 待确认（更新）

1. 会话并入 Chat 的表现：接受用内建 context 行（折叠、producer=`xdev`），还是必须做成自定义卡片？——首版内置行，M4 再美化。
2. 普通人类在本会话的发言是否自动发到群聊？默认否，仅 Agent 的 `xdev_send_message`/@ 回帖与任务结果。
3. 手机 DSH Go 是用「本机引擎装插件成为设备」为主，还是先只用 Web 视图指挥？——两者都支持，先做 Web 视图 + 清单，本机安装走文档指引。

## G. 实现进度（2026-12-20 晚，已落地并验证）

已创建 bundle `dsh-xdev/` 并安装到 `desktop` profile；Host 行 `xdev` 与客户端 `conversation.view` 的 `xdev` 标签页、`conversation.session.header.utilities` 的「加入协作」按钮均已激活。

**已完成**

- 包骨架：`package.json`（`engines.dsh: ^0.3.0-rc.1`、`dsh.bundle.patch`、`dsh.client`、`dshGo` 清单）、`cordis.patch.yml`、locale、icon、`docs/DETAIL.md`、`views/xdev.json`。
- Host（`index.js` + `src/host/core.js`）：
  - `/api/xdev` JSON RPC 路由（`connection.fetch.register`，与 jet-hub 同形）。
  - 设备身份（Ed25519 密钥）与状态持久化到 `$DSH_HOME/storages/xdev/state.json`。
  - 中继 WS 客户端（Node 全局 WebSocket，支持 `relayUrl` / `relayToken`、自动重连、离线 outbox）。
  - 房间、消息、绑定本地存储；创建房间并向成员发送 `room.invite`；`room.bind` 广播。
  - `@设备名` 解析与任务投递；目标设备 `confirm` 策略（面板确认/拒绝）；经 `sessionController.create/resolveAgent` 新建或恢复会话；`followup` 投递带「不可信外部输入」标记的指令 + 房间近期上下文；`turn/end` 捕获结果并回帖 `agent-reply`。
  - 会话并入：绑定会话收到其他设备消息时追加 `user/message`（`source.kind='xdev'`、`form:'notice'`）到会话日志，Chat 立即显示为上下文行且模型下轮可见；不唤醒 Agent；去重与游标保护。
  - 7 个模型工具：`xdev_list_devices`、`xdev_list_rooms`、`xdev_read_room`、`xdev_send_message`、`xdev_mention`、`xdev_task_status`、`xdev_cancel_task`。
  - 密钥脱敏（sk-/ghp_/Bearer/xox 等）。
- Client（`client.js`）：`conversation.view` 的「跨设备」标签页（房间切换、时间线、输入框、任务卡片确认/取消、设备在线与设置侧栏）；会话头部「加入协作」按钮；2s 轮询刷新。
- 中继（`relay/server.js` + `relay/ws-server.js`）：零依赖 WS 实现；在线表/地址交换、密文转发、离线队列 TTL/配额、`/healthz`；`relay/README.md` 部署说明。
- 测试：`tests/protocol.test.mjs` 5 项通过；中继双端转发、`XdevCore` 持久化、RPC 路由与工具注册、提及→确认→执行、会话并入事件形状（用安装版 `snapshotSessionEvent` 校验）均通过。

**已验证的运行事实**

- `plugin_manager install_bundle` 返回 `application: applied`；`list_plugins` 中 `include:xdev` 为 `active`。
- `cordis_inspect` 客户端槽位：`conversation.view` 占用者新增 `xdev`；`conversation.session.header.utilities` 新增 `xdev-join`。
- 客户端 bundle 在桩环境加载并注册成功（`inject: ['slots','connection','locale']`）。
- Host 状态文件已生成（含 deviceId、Ed25519 密钥）。

**尚未完成 / 待办**（注：这是 v0.4 时的记录，后续进展见 H 节起的各节）

- ~~直连（同局域网 / EasyTier）尚未实现~~ → v0.5 已实现（LAN 8788 + 配对码 v0.10）。
- ~~DSH Go 原生面板目前是静态视图~~ → v0.9 已有动态面板。
- 仍未做：端到端加密（已做签名校验，体积加密待做）、附件、会话快照/文件同步（M5）。
- 客户端 UI 的最终视觉验收（需要在已打开的 DSH 页面刷新后查看「跨设备」标签页）。
- 中继部署到 Oracle 与 TLS/域名配置尚未执行（等用户确认哪台 Oracle、是否有域名/安全组）。

## H. v0.5 增补：局域网直连 + 本地/异地标注（2026-12-20 深夜）

**已完成**

- `src/host/lan.js`：零依赖 LAN WebSocket 监听/拨号器（默认端口 8788，被占时顺序尝试 8788–8795）；用同一套 `FRAME.*` 设备帧，不经过中继。
- `card()` 新增 `lanEndpoints`；中继 `peersMap()` 原样转发该字段，设备通过中继目录互相知道局域网地址。
- `XdevCore.start()` 在配置 `lan !== false` 时启动 LAN 监听；`onRelayFrame` 收到 welcome/devices 后 `dialLanPeers()` 尝试直连。
- `acceptLanHello`：只有通过中继已知的设备才允许连入 LAN 套接字，未知设备直接断开（防陌生设备白连）。
- `sendFrame()`：**LAN 已连接 → 走直连；否则走中继**。传输出标记：
  - `peer.transport` = `'lan' | 'relay'`（`onLanState` / `onPeerFrame` 维护）
  - `msg.transport` = `'self' | 'lan' | 'relay'`（房间消息）
  - `status()` 新增 `lanPort / lanAddrs / lanReady`；`listDevices()` 的 self 卡片带 `transport: 'self'`
- 中继没断线时也能直连：收到 welcome/devices 后就会拨号，这一轮的双端验证 `transport: 'lan'`。
- 测试：`tests/lan.test.mjs` 2 项——两条路径都通、杀掉中继后 LAN 继续收发（消息带 `transport:'lan'`）、未知设备 hello 被拒。
- 配置：`cordis.patch.yml` 新增 `lanPort: 8788`、`lan: true`。

**客户端标注**

- 成员侧栏：在线成员旁显示「局域网直连」/「经中继」/「连接中」标签；
- 消息元信息：非本机消息按 `msg.transport` 显示同样的标签；
- 文案新增 `transport.lan|relay|self|offline|unknown`（中英）。
- CSS 新 token：`.xdev-tag.lan` / `.xdev-tag.relay`（状态色）。

**尚未完成**（v0.5 时记录）

- ~~离线成员只显示「离线」~~ → v0.5.2 已加 `lastTransport`。
- UI 视觉验收（截图验证）待做（DSH 锁屏时无法 CUA）。
- LAN 端口的防火墙放行需要在真实设备上验证。
- EasyTier overlay 地址会出现在 `lanAddresses()`；虚拟网卡已排后并标 virtual（v0.5.3）。


## I. v0.5.1 修复记录（2026-12-21 00:30）

- 子代理 `xdev-tester` 补了 18 项测试（task-lifecycle 12、relay 6），挖出 5 个真 bug 并全部修复：
  `denyTask` 不落盘/不 emit、`denyTask` 无状态守卫、`cancelTask` 与 `executeTask` 竞态、
  `executeTask` 异常停留在 queued/running、`createXdevMessage` 丢失 `source.taskId`。
- **XdevView 渲染崩溃**：`events.poll` 的响应覆盖了包含 `messages` 的 state →
  `state.messages.length` 抛 `TypeError`（日志 `slot.crashed`）。已改成合并式 setState。
- 验证：`node --test tests/` 25/25 pass；真机 LAN `/healthz` 正常；`include:xdev` enable 后
  `active=224 failed=0`；通过 CUA 点开「跨设备」tab 已能看到房间/输入框/成员。
- 客户端控件改用 DSH 原生 token 尺寸（Button 36/28px、`--dsw-radius-md/sm`、交互背景、focus ring）。

## J. v0.5.2（2026-12-21 00:45）

- 消息幂等：`clientMsgId`（发送端与接收端都去重），重发不涨 seq。
- 任务超时：`sweepTaskTimeouts()`（30s 轮询、`unref`）；`confirmTimeoutMs` / `taskTimeoutMs` 可配，默认 30 分钟。
- LAN 启动竞态修复：先 `startLan()` 再 `connectRelay()`，LAN 就绪后 `broadcastCard()` 补发 endpoint。
- 成员 `lastTransport` / `lastSeen`：离线成员在 UI 里也显示上次走的是 LAN 还是中继。
- 测试 28 项全过（连跑 5 次稳定）。

## 任务分配（三文档 → 子代理）

- **IDEAS.md** 的 checkbox 是待办来源：子代理先读 IDEAS + PROGRESS，按优先级领任务，完成后在 IDEAS 勾掉并在 PROGRESS 顶部记录。
- 当前分配：`xdev-ui` → 客户端 UI（房间管理：改名/邀请、LAN 端点展示、原生控件对齐），工作范围 `client.js` + `tests/client.*.test.mjs`。
- 主代理（lead）：Host 核心、中继、协议、测试与文档主线。


## K. v0.5.3（2026-12-21 00:55）

- 中继重复 hello 修复：同 socket 换 id 删旧条目、同 id 新连接接管关旧 socket（`online` 不会出现幽灵设备）。
- `lanAddresses()` 排序：私有网段优先，虚拟网卡（vmnet/vEthernet/docker/bridge/tun/tailscale）排后 + `virtual` 标记。
- `tests/messaging.test.mjs` 5 项新增；总 33 项通过。
- 子代理分工：`xdev-tester` → 第二批 Host/Relay 测试；`xdev-ui` → client.js 房间管理/邀请/加入协作改造。`client.js` 在该子代理完成前不并发修改。


## L. v0.5.4（2026-12-21 01:35）

- 子代理 `xdev-tester` 第二批测试挖出 8 个 binding/邀请/分页 bug，全部修复并转回归测试（见 host-extra.test.mjs 末尾 8 个「回归」测试）。
- `bindSession` / `unbindSession` 双向维护 `state.bindings` 与 `room.bindings`（含 room.bind 移除帧）；跨房 `mergeCursor` 清零。
- 虚拟网卡正则补 br0/zt0/awdl0/llw0/lo，数字 family 4 支持。
- 全套测试 84/84 全过（0 todo）。


## M. v0.6 界面完善（2026-12-21 01:45，xdev-ui）

- `client.js` 加房间弹层（加入协作按钮）、房间改名/邀请/新建/解绑内联面板、LAN 地址与监听状态展示、房间切换器未读计数、applySnapshot 防崩溃、10+ 纯函数与 22 项无 DOM 测试。
- 未做：全局面板 sidebar.panellist、跨会话未读、DSH Go 动态面板。
- 待真机验证：弹层是否被 header 裁切（DSH 当前锁屏，CUA 不可用）。


## N. v0.7 全局面板（2026-12-21 02:45，xdev-ui）

- `client.js` 增 `sidebar.panellist#xdev`（order 30，跨设备图标）与 `main#xdev`（root 作用域的面板），与 `conversation.view#xdev`、`conversation.session.header.utilities#xdev-join` 并列成 4 个注册点。
- 全局面板：设备/网络卡（中继 + LAN 状态 + 地址 + peers 与传输标签）、房间卡（成员数/lastSeq/最后一条摘要/未读与标为已读）、任务卡（待确认/进行中/最近完成，仅本机任务可操作）、2s 轮询 + 刷新、可选「打开会话」（`ctx.get('uiWorkspace')?.openSession` 有则显示，无则降级）。
- 已读游标只在页面内存中（Host 暂无 `room.markRead` RPC）——记入 IDEAS。
- 测试 103/103 全过（client 40 项）。
- 真机：DSH 仍锁屏，CUA 不可用；通过 `cordis_inspect` 确认 sidebar.panellist 占用者新增 `xdev`（active, order 30）。


## O. v0.7.1（2026-12-21 02:52）

- 已读游标持久化：Host `state.reads` + `markRoomRead` + RPC `room.read` + `events.poll.reads`；client 首屏用持久化值、看消息/点「标为已读」后写回。
- 测试 106/106。


## P. v0.7.2（2026-12-21 03:00）

- 外发任务可取消：`cancelTask` 对 `toDeviceId !== self` 的任务发送 `task.cancel` 帧给持有设备（owner 侧原本已处理 task.cancel → cancelTask）。
- 补中继 `history.request` 转发测试（3 项新测试）。
- 测试 109/109。

## Q. v0.7.3（2026-12-21 03:03）

- 补 `xdev_list_devices` self 卡片与 @ 解析不误匹配的测试。
- Host 重新加载：`room.read`、`markRoomRead`、外发任务取消帧、已读 on poll 均已生效；`active=224 failed=0`。
- 测试 110/110。


## R. v0.7.4（2026-12-21 03:10）

- 成员侧栏显示设备「执行中」状态（busyDeviceIds），本机 running 也显示。
- 测试 111/111。


## S. v0.8 LAN hello 签名（2026-12-21 03:20）

- LAN hello 现在带 `ts` + Ed25519 签名（`lanHelloProof()`），`acceptLanHello` 对已知公钥的 peer 校验 + 10 分钟窗口。
- 测试 112/112。

## T. 状态快照（2026-12-21 03:20）

- tests: 112/112；Host client 4 slots；LAN 直连 + relay fallback；房间/@/任务/会话并入/全局面板/已读游标；LAN hello 签名。
- 仍待：真实双机验证（Windows），DSH Go 动态面板，端到端加密，附件/会话快照，CUA 解锁后的 UI 截图验收。


## U. v0.8.1（2026-12-21 03:25）

- LAN 监听失败诊断：`status.lanError`、`lanPortTries` 配置、UI 两处显示；测试 113/113。


## V. v0.9 DSH Go（2026-12-21 03:45）

- `src/host/dshgo.js`：`ctx.inject(['dshGo'], ...)` 注册 panel('xdev')：view（keyValue/list/actions，数据绑定）、data（2s 快照 + cancel）、actions（refresh/confirm/deny）。
- `views/xdev.json` 重写为纯字符串文案（DSH Go 静态 view 不接受 `{zh,en}` 文本），`dshGo.contributes.composer.actions[0].effect.page` 改为 `panel:xdev`。
- 用 DSH Go 官方 `sdk/plugin-kit/bin/check.mjs` 校验：manifest + view 全部 renders / 0 error。
- 测试 115/115。


## W. v0.9.1（2026-12-21 03:55）

- 新增 merge 双端 roundtrip 测试（真实中继）；确认 `snapshotSessionEvent` 需 `surfaceOp:'append'`。
- 补 `room.messages limit:1` 摘要假设测试。
- 确认 uiWorkspace 用 `ctx.get` 是官方 optional 访问方式，无需改 inject。
- 测试 117/117。


## X. v0.9.2（2026-12-21 04:05）

- 房间消息 Ed25519 签名与校验（已知公钥 peer：伪造/无签名丢弃；未知设备放行向后兼容）。
- 测试 118/118。


## Y. v0.9.3（2026-12-21 04:05）运行复查

- 日志里 19:07 的 client HMR 失败（`Identifier 'busy' has already been declared`）已是历史；当时立刻改成 `busyMap`，现在 client 编译通过、无新错误。
- 重新 enable 插件后 active=224 failed=0；LAN 健康；state 的 reads 字段在运行时内存为 {}（旧 state 无该字段）。
- 测试 118/118。


## Z. v0.10 LAN 配对码（2026-12-21 04:15）

- 6 位一次性配对码（`newLanPairCode`/`takeLanPairCode`，`status.lanPairOpen`）；`acceptLanHello` 支持「未知设备+正确配对码」路径。
- `lan.pairCode` / `lan.pair` RPC；Client `LanPairBox`；测试 119/119。


## AA. v0.10.1（2026-12-21 04:20）

- LAN 配对码 10 分钟过期 + UI 显示剩余有效期；测试 120/120。


## AB. v0.10.2（2026-12-21 04:26）

- 修 LAN 测试偶发端口冲突：用 OS 分配的临时端口取代随机端口；全套 120/120 连跑 5 次稳定。


## AC. v0.10.3（2026-12-21 04:33）

- `settings.mergeLimit` 真正生效（`historyText` 默认上限）；测试 121/121。


## AD. v0.10.4（2026-12-21 04:42）

- 补齐 `cordis.patch.yml` 配置键；XdevView 增加 dispatch policy 下拉（confirm/auto/off）+ 说明；测试 122/122。


## AE. v0.11（2026-12-21 04:50）并发 seq 冲突

- 两台设备并发发消息都会取 seq 1 → 接收方本地重排 seq 并用 `sigSeq` 保留签名序号；`messageChallenge` 用 `sigSeq ?? seq`。
- 测试 123/123。


## AF. v0.11.1（2026-12-21 04:58）

- LAN 配对：`lan.welcome` 带 card，拨号方 `acceptLanWelcome` 登记 acceptor（名字/公钥），解决「配对后拨号方 peers 为空」。
- 测试 124/124。


## AG. v0.11.2（2026-12-21 05:05）

- `room.history.response` 真正合并（`mergeHistoryMessages`，id 去重、seq 冲突重排、不触发 mention/merge）；测试 125/125。


## AH. v0.11.3（2026-12-21 05:12）

- 重连后自动补历史（`syncRoomHistoryAfterConnect`，welcome 后发 history.request → merge）；测试 126/126。


## AI. v0.11.4（2026-12-21 05:18）

- 历史补差消息验签（伪造/无签名丢弃）；测试 127/127。


## AJ. v0.11.5（2026-12-21 05:24）

- 历史合并过的消息再以实时帧到达时不重复处理（按 id 判重）；测试 128/128。


## AK. v0.11.6（2026-12-21 05:30）

- 加模糊测试 `tests/fuzz.test.mjs`（3 seed × 200 步，seq/lastSeq/binding 不变量）；测试 131/131。


## AL. v0.11.7（2026-12-21 05:40）

- 同会话任务串行（waitForSessionTaskDone/releaseSessionTask），修复 taskForSession 被覆盖；auto 策略改 fire-and-forget 防死锁；测试 132/132。


## AM. v0.11.8（2026-12-21 05:46）

- `stop()` 释放 session waiters，避免卸载后悬挂 Promise；测试 133/133。


## AN. v0.11.9（2026-12-21 05:52）

- history.request limit 夹到 1–200；relay lanEndpoints 透传测试；测试 135/135。


## AO. v0.11.10（2026-12-21 05:58）

- 加 README.md、package scripts（test/relay）、files 含 README；测试 135/135。


## AP. v0.11.11（2026-12-21 06:02）

- 消息文本 ≤16000 字符、mentions ≤50；测试 136/136。


## AQ. v0.11.12（2026-12-21 06:05）

- 插件 toggle 重载后 active=224 failed=0，LAN 正常，无 slot.crashed；测试 136/136。


## AR. v0.11.14（2026-12-21 06:18）

- 新增房间管理工具 4 个（create_room/invite_to_room/rename_room/leave_session），工具共 12 个；测试 137/137。


## AS. v0.11.15（2026-12-21 06:24）

- 新增 xdev_list_tasks 工具；工具共 13 个；测试 138/138。


## AT. v0.11.16（2026-12-21 06:30）

- 加 device/room/read 工具的冒烟测试；测试 139/139。


## AU. v0.11.17（2026-12-21 06:36）

- XdevView 的 TaskCard 也按 `taskIsLocal` 控制按钮（只有发往本机的任务能确认/拒绝/取消）；测试 140/140。


## AV. v0.11.18（2026-12-21 06:42）

- LAN 配对 RPC 路由测试（lan.pairCode / lan.pair / 非法输入）；测试 141/141。


## AW. v0.11.19（2026-12-21 06:50）

- xdev_mention / xdev_send_message 的 roomId 可省略（默认会话绑定的房间）；测试 142/142。


## AX. v0.11.20（2026-12-21 06:56）

- xdev_read_room 的 roomId 可省略（默认会话绑定房间）；测试 143/143。


## AY. v0.11.21（2026-12-21 07:02）

- 设置区加 passiveMerge 开关与 mergeLimit 输入（role=switch + DSH token 样式）；测试 144/144。


## AZ. v0.11.22（2026-12-21 07:10）

- 配对码防暴力猜：连续 10 次错误作废配对码；测试 145/145。


## BA. v0.11.23（2026-12-21 07:16）

- LAN hello card 不能替换已信任公钥（防密钥替换）；测试 146/146。


## BB. v0.12 真机 UI 验收（2026-12-21 07:06）

桌面解锁后通过 CUA 无障碍树（模型不支持读图）在真实 DSH NEXT 逐项验收：
- XDev 标签页（解绑/新建/改名/邀请）、LAN 地址与已就绪状态、生成配对码（473160 + 10 分钟有效期）
- 全局面板（设备卡/房间卡带摘要与「打开会话」/任务卡/自动刷新）
- 头部「已加入协作」弹层（房间列表/新建/解绑）、Esc 关闭
- UI 发消息落库（human / self）、passiveMerge 开关切两次落盘（false→true）
- 无 slot.crashed

真机验收通过。


## BC. v0.12.1（2026-12-21 07:20）真机发现：新建房间选中竞态

- UI 新建房间后 state 正确但视图仍停在旧房间：`setRoomId(created.id)` 早于 rooms 刷新 → `pickRoomId` effect 回退旧 binding。
- 修复：创建后先 `await load()` 再 `setRoomId(created.id)`；测试 147/147。
- 待复测（桌面再次锁定）。


## BD. v0.12.2（2026-12-21 07:28）

- 修其余 setRoomId/load 顺序竞态（join、空状态房间按钮）；测试 148/148。


## BE. v0.13 端到端加密（2026-12-21 07:37）

- X25519 ECDH + AES-256-GCM 帧加密；card 帧明文带 boxPublicKey；sealed 帧由 onPeerFrame 解密后分发。
- 测试 151/151（新增 encryption.test.mjs 3 项）。


## BF. v0.13.1（2026-12-21 07:50）

- 修双向拨号竞态：`onLanState` 只有无 live LAN 连接时才把 transport 降为 relay；放宽测试等待超时；测试 152/152。


## BG. v0.14 会话快照分享（2026-12-21 08:08）

- `sessionSnapshot` / `shareSessionSnapshot` / `xdev_share_session_snapshot` 工具（14 个工具）；`snapshot` 消息 + UI 标签；测试 154/154。


## BH. v0.14.1（2026-12-21 08:18）

- 链深上限：`chainDepth` 随消息/任务传播，`maxChainDepth`（默认 8）阻止 agent 无限互 @；测试 155/155。


## BI. v0.14.2（2026-12-21 08:21）

- 插件 toggle 重载后 active=224 failed=0；state 含 boxKey/reads；旧配对码已过期；无 slot.crashed。


## BJ. v0.14.3 收尾（2026-12-21 08:30）

- 全套 155/155，DSH Go check ok，运行态 active=224 failed=0，无 slot.crashed。
- 非阻断剩余：附件分享、Windows 实机联调、解锁后新建房间选中复测。


## BK. v0.2.0 改名 Pluribus（同乐者）（2026-12-21）

项目从 **dsh-xdev / XDev / 跨设备** 改名为 **Pluribus**（中文名：**同乐者**），包版本升到 **0.2.0**。三份文档也由 `cross-device-dsh-plugin-PLAN.md` / `cross-device-dsh-plugin-PROGRESS.md` / `cross-device-dsh-plugin-IDEAS.md` 改名为 `pluribus-PLAN.md` / `pluribus-PROGRESS.md` / `pluribus-IDEAS.md`。

**命名与位置**

- 英文名 **Pluribus**，中文名 **同乐者**（名字取自「E pluribus unum」：多台设备、多个 Agent，合起来像一个团队）。
- GitHub 仓库：https://github.com/Mochabafey/dsh-pluribus （公开，默认分支 `main`；原 `dsh-xdev` 仓库直接改名而来，中间一度叫过 `Pluribus`，最终为 `dsh-pluribus`）。
- 本地目录：由 `Deepseek/dsh-xdev` 移到 `Deepseek/Pluribus`。

**改了什么**

| 项 | 旧 | 新（v0.2.0） |
|---|---|---|
| 包名 | `@local/dsh-xdev` | `@local/pluribus`（版本 `0.2.0`） |
| Host 行 id / 客户端 slot id | `xdev` | `pluribus` |
| 模型工具（14 个） | `xdev_*` | `pluribus_*`（全部） |
| RPC | `/api/xdev` | `/api/pluribus` |
| LAN 与中继 WS 路径 | `/xdev` | `/pluribus` |
| relay 环境变量 | `XDEV_*` | `PLURIBUS_*` |
| 状态目录 | `$DSH_HOME/storages/xdev/state.json` | `$DSH_HOME/storages/pluribus/state.json` |
| DSH Go 静态视图 | `views/xdev.json` | `views/pluribus.json` |
| UI 文案 | XDev / 跨设备 | 「同乐者」/「Pluribus」（含中继 UI 标签） |

**兼容策略**

- **旧状态自动迁移**：首次启动时从 `$DSH_HOME/storages/xdev/state.json` 迁移到 `$DSH_HOME/storages/pluribus/state.json`，`deviceId`、房间、消息、绑定、密钥都保留；旧文件保留不动（不删不改）。若新状态已存在，则优先用新状态，不再用旧状态覆盖。
- **旧签名兼容**：旧 `xdev-msg:` / `xdev-lan-hello:` 挑战的 Ed25519 签名仍验证通过；新签名为 `pluribus-*`；防伪造校验保留。
- **旧 `source.kind` 保留**：并入会话的 `source.kind` 新值为 `pluribus`，旧会话里已有的 `xdev` 行保留原样。
- 两端需同时升级到 0.2.0（旧版客户端不识别新路径与新签名）。

**验证**

- 单测 **158/158 通过**；新增 `tests/rename-compat.test.mjs` 3 项：状态迁移、新状态优先于旧状态、旧签名兼容与防伪造。
- 真机：重启/刷新 DSH NEXT 后侧栏与会话标签显示「同乐者」；点开标签页显示「局域网监听: 已就绪」，原 4 个房间（3 个「协作」+「UI 验收房间」）仍在，历史消息在；全局面板标题「同乐者」，原绑定/设置（`dispatchPolicy=confirm`、`passiveMerge=true`、`mergeLimit=20`）保留。
- 旧 `~/.dsh/storages/xdev/state.json` 的 mtime 未变（17:11），确认旧状态文件未被改写。

**修复的 UI 问题：会话头部「加入协作」按钮无样式（v0.2.1）**

- 现象：用户反馈会话头部「加入协作」按钮及下拉菜单在「对话」页显示为无样式纯文本。
- 根因：`JoinButton` 组件没有渲染 `<style>`；只有 Pluribus 的标签页与全局面板渲染了 CSS，故「对话」标签下（仅 JoinButton 挂载）样式完全缺失。
- 修复：JoinButton 自注入样式；trigger 改为 DSH 原生 header 动作样式（24px 胶囊 `border-radius:999px`、`0.5px solid var(--dsw-alias-border-l2)`、`var(--dsw-alias-bg-layer-1)`、`font:inherit` 12px、内联 SVG 下拉箭头）；菜单改用原生 Menu 卡片变量（`--dsw-menu-surface-fill`、`--dsw-menu-backdrop-filter`、`--dsw-elevation-prominent`、`--dsw-radius-lg`、34px 行高、hover/active/focus-visible 用 `--dsw-alias-interactive-bg-*`）；`-webkit-app-region:no-drag`。
- 验证：client 测试 +1（48 项）；真机 AX 复核 trigger 高 25px、菜单卡片 220×279、行高 35px、Esc 可关；高亮/hover 与原生一致（基于 DSH 源码 CSS 核对）。
- 新增 `tests/branding.test.mjs` 8 项（改名一致性）；全套 **167/167**。
