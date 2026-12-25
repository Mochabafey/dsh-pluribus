# Pluribus（同乐者）进度文档（上下文压缩后先读这里）

> 对应目标：持续测试并完善 `@local/pluribus（原 @local/dsh-xdev）`（跨设备 DSH 协作插件），直到完善。
> 每轮做完事情后，在本文件顶部追加一条「最新状态」，不要删除历史。本文件原名 `cross-device-dsh-plugin-PROGRESS.md`。
> 相关文档：[PLAN](pluribus-PLAN.md)（设计与里程碑）、[IDEAS](pluribus-IDEAS.md)（待办/缺陷/想法）。

## 最新状态（2026-12-25，配对 UI 缺口补齐：本机资料 / 输入卡三口径 / 设备页 / 方式3 两段式 / 无码探测）

**一条硬规则不变**：任何配对路径都只有一端出码、另一端输码。本轮只补 UI 缺口，不动已生效的配对码/二维码/邀请/固定/@ 变蓝。

**波次与测试（最终全量 467/467；基线 427/427，新增 40 项）**
- 波 1（并行）：A1 core.js `state.profile` + `profile.get`/`profile.set` + `tests/profile.test.mjs`（10/10）；A2 dshgo.js 面板同步 + tests/dshgo 66/66 + views/pluribus.json（5 个 tab：配对/设备/分组/房间/我的；最坏 v2 53 节点 / v1 32 节点）。
- 波 2（并行）：B1 lan.js 无认证探测路径 + core.probePair + `pair.probe` RPC + `tests/pair-probe.test.mjs`（6/6）；B2 client.js 个人信息卡改读本机 profile（删掉 `resolveAccountService` / `loadPersonalProfile` / `accountClientMetadata` / `unwrapRemoteResult` / `activeLocaleOf` 与 package.json 的 ui-settings-account 依赖）。
- 波 3（串行，都在 client.js）：C1 输入信息卡三口径 + 配对信息卡五行/配对URL 行；C2 设备页 + 方式3 两段式（probe → 点击配对 → 输码）。client 101 → 111/111。
- 波 4（主会话）：审 diff、跑全量、更新 README / DETAIL / 本文件。
- 校验：`node --test tests/` → **467 tests / 467 pass / 0 fail**（连续多次复跑；偶发一次 `tests/lan.test.mjs` 的「LAN direct path works and survives relay outage」超时是既有 flake——该测试靠 relay 的 12s 后台重拨 + 12s waitFor，复跑 6 次该用例与 5 次 lan.test 全绿，与本轮改动无关，未改该测试）。`ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/merge-roundtrip.test.mjs` → 1/1。

**改了哪些文件**
- Host：`src/host/core.js`（profile 状态/校验/card 广播 + probePair）、`src/host/lan.js`（probe 路径：`lan.hello probe:true` → `lan.probe` 应答后关闭）、`src/host/dshgo.js`（面板同步）、`index.js`（`profile.get`/`profile.set`/`pair.probe`）、`src/host/discovery.js` 未动。
- Client：`client.js`（个人信息卡改本机 profile；输入信息卡三口径 + 6 格码；配对信息卡五行；设备页；方式3 两段式；新 i18n zh/en 同步）、`package.json`（移除 `@deepseek-ai/dsh-client-ui-settings-account`，inject 6 项）、`views/pluribus.json`。
- 测试：新增 `tests/profile.test.mjs`、`tests/pair-probe.test.mjs`；改 `tests/client.test.mjs`、`tests/branding.test.mjs`、`tests/dshgo.test.mjs`。
- 文档：`README.md`（配对说明 + 测试数 467）、`docs/DETAIL.md`、本文件。

**本机自定义资料（不是 DeepSeek 登录账号）**
- `state.profile = { userName, userId, avatar }`：`userId` 由 `state.deviceId` 的 sha256 派生 `DSHO###`（首次固定、跨重启稳定）；老 state 无 profile 时 `normalizeLoadedState()` 补默认并落盘；`userName` 默认 `''`（未设置）。
- `profile.set` 校验与 `setDeviceName` 同规格：非空、≤32 字符、不含 `@`；`avatar` 可选（≤64 清洗）。`card()` 与 `status()` 带 profile，随设备名片广播给对端（`ensurePeerCard` 合并），**不写进房间消息**。
- client 个人信息卡：读 `profile.get`、写 `profile.set`；头像 = 首字母 + 按 userId 哈希的稳定配色（`profileAvatarColor`），不上传图片；四态（未设置/已设置/保存中/保存失败）+ 读取失败都有 UI 与测试；保存失败保留草稿、轮询不覆盖草稿；「扫描添加」定位配对区。不再出现「账号不可用」。

**无码探测（方式3 第一段）**
- `pair.probe({host,port})` → `core.probePair` → `lan.probe`：发 `lan.hello {probe:true}`（无 pairCode/card/签名），服务端在 `acceptLanHello` 之前回 `lan.probe {deviceId,name,lanPort,lanAddrs}` 后半关闭。成功 `{ok:true,deviceId,name,lanPort,lanAddrs,endpoints}`；失败 `{ok:false,reason,error}`，reason：`invalid-host-port` / `lan-off` / `timeout` / `refused` / `unreachable` / `bad-probe` / `self`（refused 为 best-effort：Node 的 WebSocket error 常无 code，关闭端口可能报 unreachable）。
- 安全约束（tests/pair-probe.test.mjs 逐条断言）：探测不建立信任（不进 conns/pending、不调 acceptLanHello、不写 peers）；不消耗/不作废配对码（20 次探测后 `lanPairCode` 不变、`lanPairFails` 不变、原码仍能配对）；不绕过配对（探测后仍需带码）；`lan.probe` 应答只含 6 个公开字段，不含配对码/私钥/公钥/card/settings。
- 旧版本对端不认识 probe：会走普通 hello → `lan.reject` → 我们归为 `bad-probe`（提示「对方设备不支持搜索配对（可能版本较旧），请直接输入配对码」）；注意旧版服务端若正开着码，会把无码 hello 记一次错码计数（旧版行为，新版服务端不会）。

**输入信息卡 / 配对信息卡 / 设备页**
- 输入信息卡：IP 与端口拆成两个输入框（占位 192.168.1.114 / 8080）；6 位码 = 6 个独立格子（逐位输入自动前进、粘贴 6 位自动填满、退格回上一格、←→ 移动、回车提交）；配对 URI 独立输入框；三者共用「连接」→ `lan.pair {host,port,code}`（URI 优先，走 `parsePairUri`；IP 框里粘贴 `ip:端口` 自动拆分兼容）。
- 配对信息卡五行：设备名 / 设备 ID / IP 地址 / 当前配对码 / 配对URL（`pair.card.uri`，可复制）；无码（none/expired/burned）时不显示旧 URI 与旧二维码。
- 设备页：分「发现设备」（每行 IP + 端口 + 「邀请配对」→ `pair.invite`，底部「已发现 N 台」）与「已配对设备」（已连接显示「已连接」，离线显示「离线」；解除配对/拉黑保留两步确认）；无发现设备显示空态。
- 方式3 两段式：IP + 端口（不填码）→「搜索」→ `pair.probe` → 「已发现设备 <名字>」+「点击配对」→ 才出现输码框 → `lan.pair` 带码拨号；探测失败显示具体原因（超时/不可达/被拒绝/不支持等）；码错显示具体原因且可重试；成功后清空探测状态。
- DSH Go 面板（手机）同步：统一输入信息卡（IP / 端口 / 6 位码 / 配对 URI 四个 textField + 一个 `pairConnect`）；配对信息卡「配对链接」行（有码才显示）；设备 tab 发现设备（点条目邀请）+ 已发现 N 台 + 已配对设备「已连接」+ IP:端口；新增「我的」tab（本机 profile 只读行 + `profileSave` 表单，v1 只读 profile 行）；节点预算最坏 v2 53 / v1 32。

**真机 / 未验证（如实）**
- 本轮**未做真机验收**、未重启 DSH；client.js 改动需刷新 Web GUI、Host 改动需重启 DSH 才生效。
- 真机待验：个人信息卡显示/保存（`profile.get/set`）、输入信息卡三个口径与 6 格码粘贴/逐位/退格、配对信息卡五项齐全、设备页发现设备「邀请配对」+ 底部台数、方式3 搜到设备→点击配对→输码成功、连续探测 20 次后对方码仍有效（单测已覆盖，真机待验）、手机 DSH Go 新 tab/输入卡/我的 tab。
- DSH Go 真实 bridge 的 v2 多字段 form / 5 个 tab / `profileSave` 待验证；bridge 仍无 dialog/sheet；邀请到达不能把面板置前（沿用上轮结论，仅 refresh）。
- `docs/DETAIL.md` 已同步配对说明；DSH Go 的「我的」tab 账号资料在手机端未验证。

**顺手改了/发现**
- `README.md` 测试数 427 → 467，配对说明补输入卡三口径/设备页/个人资料/方式3。
- 既有断言按新 UI 逐条更新：删掉 3 个旧 account 个人卡测试与 accountClientMetadata 断言 → 新增 5 个本机 profile 测试；`manual/paste` 旧测试改为输入卡三口径；设备页 `pluribus-global-device` 行保持 class 不变（兼容两步确认测试）；`pairCardState` 测试保留；branding 断言 inject 改 6 项并加「不含 remote.account / 无 account helper」。
- 旧 `pairManual`/`pairFromPaste` 仍作为 `pairConnect` 别名保留；旧 `pair.invite` 的「邀请配对」按钮文本保留（设备页发现行用它）。
- 一个既有 flake：`tests/lan.test.mjs` 的 LAN direct path 测试偶发 12s 超时（relay 重拨节奏 + 负载），与本轮无关，未改；复跑稳定。

## 最新状态（2026-12-24，v0.3.0 返工：配对重做（一端出码、一端输码）+ @ 提及变蓝）

**一条硬规则**：任何配对路径都只有一端出码、另一端输码。邀请流程：被邀请方点「同意」后出码并停在弹窗里等待；邀请方输这一次码并拨号。pair.accept / pair.reject 走 UDP 单播（此时双方还没有 LAN/relay 连接，不能走 frame）。

**波次与测试（最终全量 427/427；基线 311/311，新增 116 项）**
- 波 A（并行）：A1 discovery.js pair.accept/pair.reject + respond()（tests/discovery 18/18）；A2 lan.js dialing 键加 pairCode、配对拨号 8s / 后台 4s、拒绝原因回传（tests/lan 25/25）；A3 protocol.js parsePairUri 支持 http(s)://…/pair（tests/protocol 23/23）。波 A 后全量 328/328。
- 波 B：core.js + index.js 状态机与 RPC（tests/pair-flow 新 24/24、rpc-contract 8/8、lan-rpc 1/1、host-extra 47/47、task-lifecycle 32/32）。波 B 后全量 359/359。
- 波 C（并行）：C1 client.js（tests/client 98/98、branding 9/9、package.json inject）；C2 dshgo.js + tests/dshgo 54/54 + views/pluribus.json。C 后全量 426/426。主会话补 11.1 固定态「离开页面仍每 10 分钟轮换」的模块级 rotator + 测试（client 99/99）→ **427/427**。
- 主会话：lan.js GET /pair 页面 + tests/lan-http 新 5/5；发现信标 pairFlow:'inviter-codes' 能力位；protocol pairHttpUri / PAIR_CODE_TTL_MS / PAIR_INVITE_TTL_MS（10 分钟）；README / docs/DETAIL.md / 本文件。
- 校验：`node --test tests/` → **427 tests / 427 pass / 0 fail**；`ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" --test tests/merge-roundtrip.test.mjs` → 1/1。

**改了哪些文件**
- Host：`src/host/discovery.js`（PAIR_ACCEPT_TYPE/PAIR_REJECT_TYPE、validatePairAccept/validatePairReject、respond()、pair.accept/reject 分发、invite flow、beacon pairFlow 能力位、DEFAULT_INVITE_TTL_MS=10min）、`src/host/lan.js`（dialing 键 `host:port:pairCode`、PAIR_CONNECT_TIMEOUT_MS=8000、connectFailure/lastFailure、_rejectConn 带原因 + lan.reject、acceptLanHello 兼容 boolean 与 `{ok,reason}`、GET /pair 自包含 HTML 页面）、`src/host/core.js`（见下）、`src/host/dshgo.js`（配对卡片三态、粘贴 URL、同意/拒绝独立、邀请条目不再 reject、到达时尝试置前）、`index.js`（RPC 新契约）、`src/shared/protocol.js`（pairHttpUri、TTL 常量、parsePairUri http 形式）、`package.json`（dsh.client.inject 增加 ui-input-trigger + ui-settings-account；version 未动）。
- Client：`client.js`（PairRequestOverlay 双模式、管理页配对信息卡/固定/10 分钟刷新/已过期 vs 已失效、outgoing 邀请、粘贴链接、个人信息卡、@ InputTriggerSource chip+lexicon、pair.fail.* zh/en）、`views/pluribus.json`。
- 测试：`tests/discovery.test.mjs`、`tests/lan.test.mjs`、`tests/lan-http.test.mjs`（新）、`tests/protocol.test.mjs`、`tests/pair-flow.test.mjs`（新）、`tests/rpc-contract.test.mjs`、`tests/lan-rpc.test.mjs`、`tests/host-extra.test.mjs`、`tests/task-lifecycle.test.mjs`、`tests/rename-compat.test.mjs`、`tests/client.test.mjs`、`tests/branding.test.mjs`、`tests/dshgo.test.mjs`。
- 文档：`README.md`（配对说明改为「一端出码、一端输码」；测试数改引用本文件）、`docs/DETAIL.md`、`views/pluribus.json` 配对文案、本文件。

**配对重做（接口/行为）**
- `core.invitePair({deviceId})`：不要求也不生成码；记录 outgoing（`to:{deviceId,name,host,port,lanPort,lanAddrs}`、`status:'pending'`、`legacy`）并带 `flow:'inviter-codes'`；`discovery.invite()` 返回 null → 抛 `invite not delivered`（不落记录）；返回 `{inviteId, delivered:true, legacy}`。`legacy:true`（beacon 无 pairFlow）时 UI 明确提示「对方版本较旧，请改用二维码/手动方式」。
- `core.respondPairInvite({inviteId, accept})`：忽略 code。accept:true → `newLanPairCode({force:true})` + UDP 单播 `pair.accept`（本机 lanPort/lanAddrs/deviceId）；返回 `{ok:true, code, uri, endpoints, expiresAt}`（已被接受时幂等返回同码 `alreadyAccepted:true`）；邀请保留为 `status:'accepted'`+`code`，直到对方拨号成功（acceptLanHello 移除 incoming）或过期。accept:false → UDP `pair.reject`，清掉该邀请正在用的码并删除邀请。accept 永远不 lan.connect。
- `core.pairWithInvite({inviteId, code})`：从 outgoing 取端点 → `lan.connect(host, port, null, code)`；失败保留邀请并返回 `{ok:false, reason, error}`（reason：invite-missing / not-accepted / code-required / no-endpoint / lan-off / no-code-open / code-expired / code-burned / code-mismatch / blocked / missing-signature / bad-signature / timeout / unreachable）；成功删记录 + joinDefaultRoomFor + syncRoomHistoryAfterConnect，返回 `{ok:true, deviceId}`。
- `core.onPairAccept/onPairReject`：更新 outgoing 为 accepted（带对方端点）或删除 + `lastPairRejection`。`listPairInvites()` incoming（带 status/flow/code），新增 `listOutgoingPairInvites()`。
- `acceptLanHello` 返回 `{ok, reason}` 并逐条 `log.warn`：blocked / no-code-open / code-mismatch / code-expired / code-burned / missing-signature / bad-signature（unknown-peer / accept-error 在 lan.js 兜底），lan.js `_rejectConn(conn, reason)` 带原因并回 `lan.reject`，拨号方 `connectFailure()` 得到同一原因。
- `status()` 加 `lanPairState:'open'|'none'|'expired'|'burned'`、`outgoingInvites`、`pairFailure`；`events.poll` 加 `outgoingInvites`、`pairFailure`、`lastPairRejection`。RPC：`pair.respond` 新返回体、新增 `pair.dial` / `pair.outgoing` / `pair.cancel`；`lan.pairCode {force}`。
- 配对码与邀请 TTL 统一 10 分钟（`PAIR_CODE_TTL_MS = PAIR_INVITE_TTL_MS = DEFAULT_INVITE_TTL_MS`，测试断言三者一致）。`newLanPairCode({force:false})` 在有进行中 incoming（pending 或 accepted 未拨号）时保留原码；`force:true`（手动刷新）才换。10 次错码作废（burned）与过期（expired）分开显示。
- `/pair` 页面（lan.js GET /pair）：自包含 HTML、无脚本无外部资源；**只回显链接自带参数并做 HTML 转义**，不读本机当前码/私钥/凭据；带 code 显示地址+码，不带 code 提示「请在设备上生成配对码」；其他路径仍 404。二维码与 pairInfo().uri 统一为 `http://<host>:<port>/pair?host=…&port=…&code=…&deviceId=…`，`pluribus://pair?…` 继续兼容为 `pluribusUri`。
- `pairUri` 旧形式保留；tests/lan-http 5 项覆盖 http 往返、转义、无码不泄露、404。

**邀请弹窗 / 管理页 / 手机面板**
- 11.2 最终采用「先点同意才出码」（较晚的合集说明为准）：被邀请方弹窗初始只有 同意/拒绝（无输入框、不显示本机码）；同意 → 弹窗不关闭，显示返回的 6 位码 + 「已同意，等待对方输入配对码」；拒绝 → 不生成码并关闭；过期 → 「邀请已过期」。邀请方一发邀请立即弹窗：pending 显示「等待对方同意…」且输入/配对禁用；accepted 后输入码点「配对」→ `pair.dial`；拒绝 → 关闭并提示「对方拒绝了配对邀请」；取消 → `pair.cancel`。
- 管理页：配对信息卡（设备名/ID/LAN 地址/6 位码/二维码+http URL、「刷新」force、全局一份「固定」开关）；未固定进页生成一次码、停留每 10 分钟轮换、离开清定时器；已固定进出不换码、离开页面后仍由模块级 rotator 每 10 分钟轮换（回来页面由页内 refresher 接管）；有 incoming pending/accepted 时不自动换码；过期/失效分别提示。incoming 行 pending 只有同意/拒绝，accepted 显示大码+等待；新增 outgoing 行（等待 / 已同意输入码 / 旧版提示 / 取消）；新增「粘贴配对链接」输入（http 或 pluribus，内联 parsePairUri）；手动失败用 `pairFailure` 具体原因。
- 个人信息卡：`ctx.remote.account` 只读（getState → getProfile，带 client metadata）；显示用户名（name ?? contact ?? 未登录）、用户 ID、头像（加载失败回退首字母圆形）；「扫描添加」定位到配对卡；服务缺失/未登录/失败分别提示；不写 state.json、不发 core/relay。`dsh.client.inject` 增加 ui-settings-account（branding 测试钉住 7 项数组）。
- DSH Go 面板（手机）：配对 tab 顶部状态驱动配对卡（incoming pending：同意/拒绝；incoming accepted：本机码+等待；outgoing accepted：「对方已同意，请输入配对码」+ 单字段表单 `dialInvite`；outgoing pending：「等待对方同意…」；无邀请不显示卡）；`caps.components` 有 dialog|sheet|modal 才包一层，否则内联 stack（真实构建没有）；邀请条目 action 改为 acceptInvite（不再默认拒绝）；独立 `acceptCard/rejectCard`；新增「粘贴配对 URL」单字段表单（parsePairUri → pairViaLan）；`dialInvite`、`cancelInvite` 用具体失败原因；节点预算每状态 ≤120、深 ≤8、快照 ≤32KiB。池内 `dshGo` 无 open/emit（只有 panel/on/refresh），邀请到达只能 `dshGo.refresh()` 重取视图，**不能把面板顶到前台**（已尽力链：open/emit/effect，都没有则 refresh；待 bridge 提供）。

**@ 提及变蓝（DSH composer 的 trigger source，不动 DSH 源码）**
- 在 `client.js` apply 里用嵌套 `ctx.inject(['inputTriggers'], …)` 注册 source（trigger '@'、name 'pluribus'、showGroupTitle false）；模块级 `inject` 仍为 `['slots','connection','locale']`，inputTriggers 缺失不抛错、其余槽位照常。候选复用 `memberSections`+`flattenMembers`（全体成员/分组/设备，按 query 过滤），空缓存时补一次 `events.poll` 并遵守 `signal.aborted`；`onPick` 返回 `{insert:{source:'pluribus', ref:'@名字', label:'名字', clipboardText:'@名字'}}`（无 appearance → 渲染 @ 标记；clipboardText 就是 pluribus mention token，提交展开后 parseMentions 仍能解析）。
- `lexicon()` 只返回纯 ASCII 名字/deviceId/ASCII 组名（`^[A-Za-z0-9_-]+$`），同步、零 fetch、畸形快照不清空旧缓存；缓存变化通知 `subscribeLexicon` 监听者；`warm()` 预热一次。含中文（如「GO之飞鱼」）走原生 @ 菜单选中的 chip；手输中文名仍是白字（DSH 的 scanTextRefs 正则只匹配 `[\w-]+`，不动 DSH）。
- 我们自己的 `@` 按钮 / 成员浮层 / `insertPlainMention` 未改：仍插纯文本（ASCII 名会因 lexicon 变蓝，中文名仍白字）。改成 chip 需要 session 作用域 ctx，留到下一轮。

**真机 / 未验证（如实）**
- 本轮**未做真机验收**：未重启 DSH（Host 改动不热重载，需重启）；client.js 需刷新 Web GUI。真机待验：手机↔电脑双向邀请（各只输一次码）、故意输错码/不生成码/拉黑后桌面日志出现对应原因、手机点邀请条目不再拒绝、`/pair` 页面手机相机扫码打开与粘贴配对、配对卡固定/取消/手动刷新/10 分钟自动刷新、个人信息卡真实账号显示、原生 @ 菜单里 pluribus 分组观感、chip 不可就地编辑/整颗删除是否可接受、提交后 chip 展开的 mention 仍被 parseMentions 解析、candidates 抛错表现。
- 无法本机验证：DSH Go 真实 bridge 的 on(id)/v2 form/refresh/是否能把面板置前（bridge 无 open）；账号资料只在桌面 Web GUI 可用，手机 DSH Go 拿不到（未验证）。
- 未做（下一轮）：手稿第 4 张协作页（多选 agent 累积「已被选择」、「经理」汇总、锁定开关）；成员浮层纯文本插入改 chip（需 session 作用域 ctx）。

**顺手改了/发现**
- `views/pluribus.json` 静态兜底与 README/DETAIL 的配对说明改为「一端出码、一端输码」+ 10 分钟 + 粘贴 URL。
- 旧断言按新固定契约逐条更新（invitePair 返回体、respondPairInvite 不再收 code/不 lan.connect、acceptLanHello 返回 `{ok,reason}`、pairInfo().uri 改 http 等），均在各自测试文件里保留了等价/更强的断言；无「删断言换绿」。

## 最新状态（2026-12-23，v0.3.0 返工：@ 派发 · 原生会话承载 · 自动发现配对）

按 [REWORK v3](pluribus-REWORK-PLAN-v3.md) 执行，按波次串行派发子代理（W1 protocol/transport/surface-a 并行 → W2 core-a → W3 core-b → W4 surface-b/client/dshgo 并行 → W5 主会话集成）。

**波次与测试**
- W1：protocol 19/19、transport 42/42（lan 18、lan-rpc 1、discovery 11、relay 12）、surface-a 11/11；波次边界全量 **208/208**。
- W2：core-a 自有 5 文件 81/81；波次边界全量 236 项中 1 失败（lan-rpc 旧断言 `lan.pair` 返回 `{dialing:true}` → 现为 Promise<boolean>，主会话改断言）→ **236/236**。
- W3：core-b 自有 5 文件 39/39；波次边界全量 **251/251**。
- W4：surface-b rpc-contract 6 + command-pluribus 8（另 tool-join 6 绿）；client 69/69（client 61 + branding 8）；dshgo 19/19。主会话修 `tests/tools-lossless.test.mjs` 计数 14→18 并补 4 个新工具调用；版本 0.2.2→0.3.0（branding/dshgo 断言同步）。
- W5：全量 `node --test tests/` → **295 tests / 295 pass / 0 fail**（基线 168 不回退）。

**改了哪些文件**
- 新增：`src/host/discovery.js`、`tests/discovery.test.mjs`、`tests/tools-lossless.test.mjs`、`tests/rpc-contract.test.mjs`、`tests/command-pluribus.test.mjs`。
- 改：`src/shared/protocol.js`、`src/host/lan.js`、`src/host/core.js`、`index.js`、`client.js`、`src/host/dshgo.js`、`views/pluribus.json`、`cordis.patch.yml`、`package.json`（version 0.3.0 + dshGo 单一入口）、`locale/zh.json`、`locale/en.json`、`README.md`、`docs/DETAIL.md`、`docs/pluribus-PROGRESS.md`、`docs/pluribus-IDEAS.md`；测试文件 host-address / rename-compat / read-cursor / messaging / host-extra / task-lifecycle / merge-roundtrip / snapshot / encryption / fuzz（仅 task-lifecycle 有新增；其余保持）/ tool-join / tools-lossless / client / branding / dshgo / lan / lan-rpc / relay / protocol；3 份 v3 计划 docs 加入仓库。

**功能要点**
- 协议：`parseMentions` 重写（最长优先、可含空格名、deviceId、边界、`@all/@全体/@全体成员`）；`stripMentions(text, matched)` 精确剥离；新增 `resolveTargets`；FRAME 新增 9 个（pair.* / group.sync / dispatch / room.deleted / room.memberRemoved / peer.blocked）。
- 传输：`lan.js` 重写（expectDeviceId=null 以 welcome.deviceId 绑定、心跳 10s/30s 超时、统一 conn 路由、port 0 支持）；`discovery.js` UDP 信标（8789，5s，15s 过期；校验不可信输入；单播 pair.invite）。relay 无 FRAME 白名单，原样透传（测试钉住）。
- 核心：`onlineOf` 30s 在线性；`dialLanPeers` 12s 定时；onLanState→flushOutbox+syncRoomHistoryAfterConnect；`pairViaLan` Promise<boolean>；DiscoveryService 接入；`invitePair/listPairInvites/respondPairInvite`；dispatchPolicy 默认 auto（旧 confirm 迁移）；发送端 sent 占位 task；`ensureDefaultRoom`（id `room-default`，标题「同乐者」，joinSession 无 roomId/新配对自动加入）；设备名默认 `os.hostname()`、`DSH Device` 迁移、setDeviceName 校验、重名显示后缀；`groups` CRUD + `group.sync` LWW（rev/tombstone）；`dispatch` 文本/静默指令（白名单 goal/plan，silent handler / logged execute）/链深；原生 `user/message`（仅 source.kind==='user'）上行；对端消息下行、进入/离开提示；`turn/end` agent-reply 同步（task 在跑跳过）；`deleteRoom/kickMember/removePeer/blocked` 过滤。
- 表面：工具 14→18（`pluribus_delete_room`/`pluribus_kick_device`/`pluribus_list_groups`/`pluribus_manage_group`），`tool()` 返回值 JSON 往返 lossless；RPC 新增 §10.3 全部；`/pluribus join|leave|say|pair|status|group …` 命令（不产生模型消息）。
- 客户端：删除 `conversation.view`/`conversation.session.header.utilities`；新增 6 个原生槽位（`pluribus-at`、`pluribus-members`、`chat.user.before` 来源头、placeholder、`pluribus-tasks`、`shell.overlay` 配对弹窗）+ 管理页 `main`/`sidebar.panellist` 重写（配对/设备/分组/房间/任务/设置；改名草稿不被 poll 覆盖；破坏性操作二次确认）。
- DSH Go：单一入口 `composer.actions`（删 `composer.strip`），`on('pluribus-open')` 处理器；面板四区（配对/设备/分组/房间）；`views/pluribus.json` v1 静态兜底无 `$` 绑定；扫码能力降级（无 camera/scan bridge 时显示地址+码+手动表单）待验证。

**真机验证**
- 用 plugin_manager 对 `include:pluribus` 做 disable→enable 重载后：`/healthz` 的 name 变成 `huangdashideMacBook-Pro`（hostname 迁移生效）；state 出现 groups/blocked/pendingInvites，settings 变为 dispatchPolicy auto / remoteCommandMode silent / syncAgentReplies true / commandWhitelist [goal,plan]。
- 工具列表重新可见 18 个 `pluribus_*` 工具；client Slots 树里 `pluribus-at`(60)、`pluribus-members`(10)、`pluribus-tasks`(20)、`pluribus.pair-request` 都 active；`conversation.view` 不再有 pluribus occupant；`main`/`sidebar.panellist` 已注册。DSH 版本 0.3.0-rc.3。
- 实机日志仅出现 UDP 广播 `EHOSTUNREACH 255.255.255.255:8789`（本机环境广播不通，属已知外部条件），无插件加载/注册错误。
- 未验证：对端 Linux `192.168.5.62:8788` 离线 → 双端实机验收（发现→邀请→弹窗填码→默认房→原生输入→@ 派发→回显）待做；DSH Go 真实 bridge 的 on(id)/v2 form/扫码待验证。

**未决 / 已知外部条件**
- 对端离线；relayUrl 为空；dispatchPolicy 保持 auto。防火墙需放行 TCP 8788 + UDP 8789；跨网段广播可能不通，保留手动 IP+配对码。
- DSH Go 扫码本机无法验证。
- 客户端 client.js 改动需刷新 Web GUI 才生效（本轮通过 Slots inspect 已确认新槽位 active，未做人工点击 UI 验证）。

## 最新状态（2026-12-21，v0.2.2 按 DSH 原生组件对齐控件细节）

- 来源：pluribus-review 审计的 P1 项；按安装版 `dsh-client-ui-primitives` 源码对齐：
  - Switch → 原生 `Switch.module.css`：36px 轨道：`--dsw-alias-border-l3`；开：`--dsw-alias-brand-primary`；滑块 16px、`--dsw-alias-switch-thumb`、开时 `--dsw-alias-label-primary-foreground` 且 `translateX(16px)`；focus-visible offset 2px。
  - Checkbox → 原生 `Checkbox.module.css`：`appearance:none`、16px、`0.5px solid var(--dsw-alias-border-l4)`、`--dsw-radius-xs`、选中 `--dsw-alias-button-primary-fill` + 勾形；focus-visible offset 2px；行间距 8px、13px 字。
  - 去掉重复的 `.pluribus-header-btn:focus-visible`；补齐硬编码文案的 i18n（`message.agent`/`message.self`/`task.unnamed`，zh/en 各 3 key）。
- 新增 native fidelity 回归测试 1 项（client 49 项）；全套 **168/168**。DSH Go check zh 通过。
- 仍为 P1 未做（记录在 IDEAS）：`<select>` 未覆盖 appearance、Input 高 32px vs 原生 14px 字、TaskCard 按钮无 type、菜单无 roving focus、全局页空态标题字号、`pluribus-global-sr` 死 CSS。

## 最新状态（2026-12-21，v0.2.1 修复会话头部按钮原生样式）

- 用户截图反馈：会话页头部「加入协作」按钮是裸文本、下拉菜单是裸文字堆叠。根因：`JoinButton`（conversation.session.header.utilities）用了 `.pluribus-header-btn/.pluribus-menu` 等类名，但组件自身没渲染 `<style>{css}</style>`；只有「同乐者」标签页与全局面板渲染了 CSS，所以在「对话」标签下（仅 JoinButton 挂载）样式全丢。
- 修复（client.js）：JoinButton 自己渲染 `<style>`；trigger 采用 DSH 原生 header 动作样式（24px 胶囊、`border-radius:999px`、`0.5px solid var(--dsw-alias-border-l2)`、`--dsw-alias-bg-layer-1`、`font:inherit` 12px、hover `--dsw-alias-bg-layer-2`、focus-visible、disabled、内联 SVG 箭头）；菜单用 DSH 原生 Menu token（`--dsw-menu-surface-fill`、`--dsw-menu-backdrop-filter`、`--dsw-elevation-prominent`、`--dsw-radius-lg`、`--dsh-menu-row-height:34px`、hover/active/focus-visible），`-webkit-app-region:no-drag`，Esc 关闭。文案/结构/行为不变。
- 验证：**167/167**（`tests/client.test.mjs` 48，新增 JoinButton 自注入样式与原生 token 回归；新增 `tests/branding.test.mjs` 8 项命名一致性）。真机：重载后 AX 读到 trigger 25px 高（原裸文本无盒），打开菜单为 220×279 卡片、行高 35px、在 header 下方展开可见，Esc 关闭正常。
- 文档：三份文档改名为 `pluribus-*.md`（仓库 docs 与工作区），内部链接与 README 链接同步；PLAN 追加 BK 节；本文件顶部新增两条（v0.2.0 改名 + v0.2.1 按钮修复）。
- 版本 0.2.1；提交见 git log。

## 最新状态（2026-12-21，v0.2.0 改名 Pluribus（同乐者））

**项目从 dsh-xdev / XDev / 跨设备 改名为 Pluribus（同乐者）；包版本 0.2.0。本轮只改文档与命名，历史章节里的 dsh-xdev 保留原貌。**

- **命名与位置**：英文名 Pluribus，中文名 同乐者（取自「E pluribus unum」）；GitHub 仓库 https://github.com/Mochabafey/dsh-pluribus （公开，默认分支 `main`，原 `dsh-xdev` 仓库改名而来，中间一度叫过 Pluribus，最终 dsh-pluribus）；本地目录由 `Deepseek/dsh-xdev` 移到 `Deepseek/Pluribus`。
- **改了什么**：包名 `@local/pluribus`（0.2.0，原 `@local/dsh-xdev`）；Host 行 id / 客户端 slot id `pluribus`（原 `xdev`）；14 个模型工具全部 `pluribus_*`（原 `xdev_*`）；RPC `/api/pluribus`（原 `/api/xdev`）；LAN 与中继 WS 路径 `/pluribus`（原 `/xdev`）；relay 环境变量 `PLURIBUS_*`（原 `XDEV_*`）；状态目录 `$DSH_HOME/storages/pluribus/state.json`（原 `storages/xdev/state.json`）；DSH Go 静态视图 `views/pluribus.json`（原 `views/xdev.json`）；UI 文案改为「同乐者」/「Pluribus」（含中继 UI 标签）。
- **兼容策略**：首次启动自动从 `$DSH_HOME/storages/xdev/state.json` 迁移到 `$DSH_HOME/storages/pluribus/state.json`，`deviceId`、房间、消息、绑定、密钥全部保留，旧文件保留不动；若新状态已存在则优先用新状态。旧 `xdev-msg:` / `xdev-lan-hello:` 的 Ed25519 签名仍验证通过（新签名 `pluribus-*`）；并入会话的 `source.kind` 新值为 `pluribus`，旧会话里的 `xdev` 行保留。
- **验证**：单测 **158/158 通过**；新增 `tests/rename-compat.test.mjs` 3 项（状态迁移、新状态优先于旧状态、旧签名兼容与防伪造）。真机重启/刷新 DSH NEXT 后侧栏与会话标签显示「同乐者」；标签页显示「局域网监听: 已就绪」，原 4 个房间（3 个「协作」+「UI 验收房间」）仍在，历史消息在；全局面板标题「同乐者」，原绑定/设置（`dispatchPolicy=confirm`、`passiveMerge=true`、`mergeLimit=20`）保留；旧 `~/.dsh/storages/xdev/state.json` 的 mtime 未变（17:11）。
- **文档**：三份文档由 `cross-device-dsh-plugin-*.md` 改名为 `pluribus-*.md`，内部互相引用同步更新；文末 PLAN 新增 BK 节（改名详情）。
- **UI 问题已修（待用户视觉复核）**：会话头部「加入协作」按钮在「对话」页显示为无样式纯文本（用户截图反馈）；根因是 `JoinButton` 组件没有渲染 `<style>`（CSS 只由「同乐者」标签页与全局面板渲染）。修复：JoinButton 自注入样式；trigger 改为 DSH 原生 header 动作样式（`height:24px` 胶囊、`border-radius:999px`、`0.5px solid var(--dsw-alias-border-l2)`、`--dsw-alias-bg-layer-1`、`font:inherit`、12px，带内联 SVG 下拉箭头）；菜单改为原生 Menu 卡片（`--dsw-menu-surface-fill`、`--dsw-menu-backdrop-filter`、`--dsw-elevation-prominent`、`--dsw-radius-lg`、34px 行高、hover/active/focus-visible 用 `--dsw-alias-interactive-bg-*`、分隔线 `--dsw-alias-border-l2`），并加 `-webkit-app-region:no-drag`。真机 AX 复核：trigger 25px 高、菜单卡片 220×279、行高 35px、菜单在 header 下方可见、Esc 可关。新增 client 测试 1 项（48 项 client）；新增 `tests/branding.test.mjs` 8 项（命名一致性）；全套 **167/167**。
- **待办**：JoinButton 样式修复后真机复核（按钮与下拉菜单恢复 DSH 原生样式）；原有非阻断项（附件分享、Windows 实机联调、解锁后新建房间选中复测）仍在。

## 最新状态（2026-12-21 02:40，xdev-ui 全局面板：sidebar.panellist + main）

**改了 `client.js` + `tests/client.test.mjs`（xdev-ui 独占，未碰 Host/relay）**

- **新增 `sidebar.panellist` 入口**：`{name:'sidebar.panellist', id:'xdev', order:30, label:()=>t('view.xdev')}`，组件 `XdevPanelIcon({size, active})` 返回内联 `<svg width/height=size ... viewBox='0 0 16 16' aria-hidden='true'>`（rect/path/circle 用 `currentColor`，不 import 任何 icon 包）。没有注册 `sidebar.panel.icon` / `sidebar.panel.trailing`。
- **新增 `main` keyed 面板**：`{name:'main', key:'xdev', locale:NS, inject:()=>({ctx})}`，组件 `XdevPanel`（根级、无 sessionId）。与 sidebar id 同名，点侧栏条目即打开总览。
- **`XdevPanel` 内容**（根级全局面板，无会话也能看）：
  - 设备卡：设备名、deviceId（`<code>`）、中继状态（relayReady/relayUrl）、LAN 监听状态（lanReady）、`lanAddrs:lanPort`（多地址列表）、LAN/防火墙提示、在线设备列表（含本机「本机」标签 + peers 的 局域网直连/经中继/连接中 标签）。
  - 房间卡：标题（空则回退 id）、目标、`N 名成员`、`最新序号 N`、最后一条消息摘要 + 时间（摘要通过 `room.messages {limit:1}` **仅在 lastSeq 变化时**拉取，`lastMessageOf` + `messagePreview` + `stampLabel`）、未读标签（`lastSeq` 与已读游标差，`seedSeen` 首轮以 lastSeq 初始化，不出现幽灵未读）与「标为已读」。
  - 任务卡：`panelTaskGroups` 分「等待确认 / 进行中 / 最近完成（最多 6 条）」。只有发往本机的任务（`taskIsLocal`：`toDeviceId === status.deviceId` 或缺失）才显示 允许/拒绝/取消 按钮 → `task.confirm|task.deny|task.cancel {taskId}`；同行显示「发往本机」/「来自 <deviceId>」/时间。已完结任务不再可操作。
  - 头部：标题、副标题、「每 2 秒自动刷新」+「刷新」按钮（重新 `events.poll`）、错误 `role=alert`。
  - **跳转（可选，已做但安全降级）**：通过 `openSessionAction(ctx)` 取 `ctx.get('uiWorkspace')?.openSession`；有则对绑定到该房间的本地会话（`boundSessionForRoom`：先查 `bindings` 映射，再查 `room.bindings` 本机条目）显示「打开会话」→ `uiWorkspace.openSession(sessionId)`（DSH 原生行为：切回会话并 `selectPanel(null)`）；没有该服务就只读显示 sessionId（不显示按钮）。没改 inject 声明（`ctx.get` 是 cordis 无 inject 读取，已核实源码语义），拿不到不会抛。
  - 轮询：与 XdevView 相同的 `setTimeout` 链，2s；`useEffect` 卸载清理（有专门测试：卸载后 2.3s 内不再发 RPC）。
- **健壮性/纯函数**（都挂在 `__test`）：`applyPanelSnapshot`（合并 poll，永不丢 bindings）、`seedSeen`、`lastMessageOf`、`messagePreview`、`stampLabel`、`panelTaskGroups`、`taskIsLocal`、`boundSessionForRoom`、`openSessionAction`；`TaskCard` 增加 `canAct`/`busy` 两个可选 prop（XdevView 原有调用不变）。
- **i18n**：zh/en 各加 20 个 `global.*` key（+`global.active` / `global.recent`），两边集合一致；样式在原有 `css` 字符串里追加 `.xdev-global-*`（页面容器 `height:100%; overflow:auto`，960px 居中列、`padding-top: calc(28px + var(--dsh-frame-top-clearance, 0px))` macOS 标题栏避让，沿用 `--dsw-radius-lg/md/sm`、`--dsw-alias-border-l3`、`--dsw-alias-bg-layer-1`、`--dsw-alias-state-business-primary`、`:focus-visible`；`role`/`aria-*` 保留）。
- **测试 `tests/client.test.mjs`**：原 23 → **40 项**（新增 17 项：4 个 slot 注册 + key/id 对齐 + 不注册 sidebar.panel.*、icon svg size/currentColor、9 个新 helper、XdevPanel 渲染/确认拒绝取消/刷新/未读+标为已读/打开会话/无 uiWorkspace 降级/空状态+错误 alert/卸载停轮询/稀疏数据/样式与 token）。
- **结果**：`cd dsh-xdev && node --test tests/` → **103 tests / 103 pass / 0 fail**（含 lead 的 tool-join 与 relay/host 新增；client 40/40），全套连跑 5+ 次稳定。顺手把上一轮那条含固定 `sleep(2300)` 的未读测试改成轮询等待，消除并跑时的偶发超时。
- **未做 / 风险**：真机 CUA 视觉验收未做（当前会话环境 CUA 锁屏，无法截图）；`uiWorkspace.openSession` 走 `ctx.get`，若产品后续禁止未 inject 读取或服务名变更，房间行会静默退回只读（不会崩）；全局面板的「已读」是页面内游标，不写回 Host（与 XDevView 一致；`room.markRead` RPC 不存在）；DSH Go 静态 `views/xdev.json` 未动。**`client.js` md5 = `c7e1d91f10484e5a24650002752f7219`，1280 行。**

## 最新状态（2026-12-21 01:40，xdev-ui 客户端 UI；lead 的 v0.5.4 见下一条）

**改了 `client.js`（仅此源码文件）+ 新增 `tests/client.test.mjs`（22 项）**

- **「加入协作」按钮改成房间弹层**：列出 `rooms.list` 的房间（当前绑定的房间带 ✓，`aria-checked`）、`新建房间`、已绑定时 `解绑当前会话`；选房间 → `room.join {sessionId, roomId}`，新建 → `room.join {sessionId}`，解绑 → `room.leave {sessionId}`。每 3s 轮询 `binding.get` + `rooms.list`，Esc / 点外部关闭；已绑定时按钮显示「已加入协作 · 房间名」。
- **房间管理接进 XDev 视图**：顶部栏新增「新建房间 / 改名 / 邀请设备 / 解绑」按钮，对应内联面板：改名（标题+目标，回车或保存 → `room.rename`）、邀请（只列 peers 里尚未在房间的成员，checkbox 多选 → `room.invite {roomId, deviceIds}`）、新建（标题[可空] + 目标 + 同时勾选邀请 → `rooms.create {title, goal, members, boundSessionId, boundSessionTitle}` 并绑定当前会话）；空状态里也能直接新建（带标题/目标/邀请）。Esc 关闭面板。
- **LAN 端点展示**：侧栏新增「本机局域网地址」区块，按 `status.lanPort` + `status.lanAddrs` 渲染 `ip:port`（`<code>` 可选中复制）；显示 LAN 监听状态（lanReady 已就绪/未就绪），无地址/未就绪时给出提示文案；中继状态保留。
- **未读提示**：房间切换器里，非当前房间显示「N 条新消息」（基于 `room.lastSeq` 与已读游标，切到该房间并拉到消息后清零；首轮游标初始化为 lastSeq，不出现幽灵未读）。游标只增不减，防止短页回退。
- **健壮性**：`events.poll` 合并抽成纯函数 `applySnapshot`（永不丢 `messages`，防 `slot.crashed` 回归）；`pickRoomId` 保证当前房间失效时回退到绑定房间/第一个房间；`toggleId` 不可变更新。
- **i18n**：zh/en 同步新增 ~35 个 key（房间管理/LAN/菜单/未读），测试校验两边 key 完全一致且所有字面 `t('…')` 都能解析。
- **测试 `tests/client.test.mjs`**：vm 加载 bundle + React stub（无 DOM）；桩 `window.__ModuleLoader__.load`、假 ctx（effect/locale/slots）、假 RPC host + 极简 hook runtime 渲染组件。覆盖：bundle 加载注册两个 slot、i18n 对齐、无 `@deepseek-ai` 依赖/无 DOM/CSS token 与 focus-visible、纯 helper（inviteCandidates / lanEndpointLabels / unreadCounts / pickRoomId / toggleId / joinMenuItems / applySnapshot / sameBinding）、以及 XdevView 改名/邀请/解绑/新建/未读/LAN 未就绪、JoinButton 选房间/新建/解绑/Esc 的行为测试（断言 RPC method + payload 形状未变）。
- **结果**：`node --test tests/` **84 tests / 84 pass / 0 fail**（其中 client 22/22）；`node --test tests/client.test.mjs` 22/22。
- **未做 / 留给 lead**：真机页面刷新后的视觉验收（CUA）；`sidebar.panellist` 全局面板与跨会话未读；DSH Go 静态面板仍是 `views/xdev.json`；LAN 防火墙逐原因诊断未做；未改任何 Host/RPC 方法名与 payload 形状。

## 最终状态（2026-12-21 08:30，v0.14.3 收尾验收）

- 全套测试 **155 / 155 pass / 0 todo**（16 个测试文件），连跑 3 次稳定。
- DSH Go 官方 `check.mjs`：manifest ok、view renders。
- 运行时：`include:xdev` active=224 failed=0；LAN `/healthz` 正常；无 slot.crashed。
- 14 个模型工具、4 个客户端 slot、relay + LAN 直连 + LAN 配对码、E2E 加密、会话并入、任务串行、链深上限、会话快照、全局面板、已读游标、settings UI 全部就绪。
- 剩余（非阻断、需外部条件）：附件（图片/文件）分享；Windows 实机双端联调（需要那台机器）；桌面解锁后复测「新建房间自动选中」（代码已修 + 结构测试覆盖）。

## 最新状态（2026-12-21 08:21，v0.14.2 重载验证）

- 重新 toggle `include:xdev`：`active=224 failed=0 notLoaded=0 pending=0`，LAN `/healthz` 正常，`slot.crashed` 计数 0。
- state.json 现在含 `boxKey`（X25519）与 `reads`；settings = {dispatchPolicy: confirm, passiveMerge: true, mergeLimit: 20}。
- 旧的 LAN 配对码已过期（expiresAt 1797808623831 < now），符合 10 分钟有效期。
- 当前会话（session-692c…）绑定在 `UI 验收房间`（room-mxwgo1bk-…），另一会话绑在 room-<id>。
- 桌面仍锁屏；解锁后待复测「新建房间自动选中」（已修，见 v0.12.1/v0.12.2）。

## 最新状态（2026-12-21 08:18，v0.14.1 链深上限）

- 之前消息里只有 `chain` 数组但**从未真正限制**：agent 互 @ 可无限 ping-pong。
- 新增 `chainDepth`（房间消息字段，`addRoomMessage` 保留）；task 记录 `depth = message.chainDepth + 1`；agent 回帖带 `chainDepth: task.depth`；`handleMentions` 在 `chainDepth >= config.maxChainDepth`（默认 8）时忽略并 warn。
- `cordis.patch.yml` 声明 `maxChainDepth: 8`。
- 新增测试：depth 0 允许、depth 8 被拦、depth 3 允许。**155 tests / 155 pass / 0 todo**。

## 最新状态（2026-12-21 08:08，v0.14 会话快照分享）

- Host：`sessionSnapshot(session)`（从 `snapshotEvents()` 抽 user/message 与 assistant/message 的文本，成对 role/text 列表，最多 200 条）；`shareSessionSnapshot({sessionId, roomId})` 把文本格式化成「【会话快照】标题 / 用户：… / 助手：…」并作为 `kind:'snapshot'` 房间消息发出（truncate 16000）。
- 新工具 `xdev_share_session_snapshot`（roomId 可选，默认会话绑定房间）。工具总数 14。
- Client：`snapshot` 消息显示「会话快照」标签（zh/en `message.snapshot`）。
- 测试：`tests/snapshot.test.mjs` 2 项（序列化顺序、发到房间 + 不建任务）。**154 tests / 154 pass / 0 todo**。
- 仍是 M5 的最小版：只分享文本转录，不含附件/图片/文件。
- 桌面锁屏中，解锁后仍需复测「新建房间自动选中」。

## 最新状态（2026-12-21 07:50，v0.13.1 双向拨号 transport 竞态修复）

- 抓到偶发失败：`LAN direct path works and survives relay outage` 断言 `'relay' !== 'lan'`（本轮全套跑多次后复现）。
- 根因：双向拨号时一条 LAN socket 关闭，`onLanState(id, false)` 无条件把 `peer.transport` 设为 relay/offline，即使另一条 LAN socket 仍活着（`lan.conns` 里有）。
- 修复：`onLanState` 用 `connected || this.lan?.isConnected(deviceId)` 决定 live；有活连接时保持 `lan`。
- 同时把 lan/merge 测试的 waitFor 超时从 6s 放宽到 12s（负载高时偶发超时）。
- 新增 1 项测试（live socket 保持 lan；无 live 回退 relay）。**152 tests / 152 pass / 0 todo**；之后连跑 12 次全套无失败。

## 最新状态（2026-12-21 07:37，v0.13 端到端加密）

- 新增设备 X25519 `boxKey`（`state.boxKey`，随 `deviceKey` 一起生成）；`card()` 带 `boxPublicKey`，中继 `cardSummary` 透传。
- `sealFrame(to, frame)`：用 ECDH（diffieHellman）得到 shared secret → sha256 → AES-256-GCM（随机 12 字节 IV，authTag）；`openFrame(from, sealed)` 解密并 JSON.parse，失败返回 null。
- `sendFrame` 对除 `card`/`sealed` 外的所有帧自动封装为 `{type:'sealed', v:1, iv, tag, ct}`；`onPeerFrame` 收到 sealed 先解密再递归分发；解不开就 warn 并丢弃。中继/网络只看到密文。
- 新增 `tests/encryption.test.mjs` 3 项：加解密 roundtrip + 篡改失败；sealed 帧走 onPeerFrame 能分发到房间消息；无 box 公钥的 sealed 帧被丢弃。
- **151 tests / 151 pass / 0 todo**（连跑 3 次稳定）。DETAIL.md 更新加密说明；IDEAS 勾掉端到端加密。
- 注意：首次卡片交换仍是明文（box 公钥需要可见），这是标准 TOFU 式交换；后续可加指纹校验。

## 最新状态（2026-12-21 07:28，v0.12.2 同类选中竞态一并修）

- 审计所有 `setRoomId(...)` 调用点，发现另两处同样的顺序竞态：
  - `join()`（从空房间视图的「加入协作」）`setRoomId(res.roomId)` 在 `await load()` 之前 → 改为 load 后再 set。
  - 空状态房间列表按钮 `room.join(...); setRoomId(r.id); await load()` → 改为 load 后再 set。
- 新增 1 项结构回归测试（load 在 setRoomId 前）。**148 tests / 148 pass / 0 todo**。
- 桌面仍锁屏（SESSION_LOCKED），解锁后要复测「新建房间自动选中」。

## 最新状态（2026-12-21 07:20，v0.12.1 真机发现新建房间选中竞态）

- 真机操作「新建房间」→ 创建成功、会话绑定新房间（state 正确），但界面仍停在旧房间（切换器显示旧房间）。
- 原因：`submitPanel` 里 `setRoomId(created.id)` 先执行，但 `state.rooms` 还是旧列表 → `pickRoomId` effect（rooms 旧、currentRoomId 不在旧列表）回退到旧 binding，把选择改回去。
- 修复：创建成功后先 `await load()`（刷新 rooms），再 `setRoomId(created.id)`。
- 新增 client 测试断言 load() 在 setRoomId 之前。**147 tests / 147 pass / 0 todo**。
- 已 toggle 插件让 client 重新加载；随后桌面再次锁定（SESSION_LOCKED），下一次解锁后要复测「新建房间后选中新房间」。
- 另外手动在房间切换器里选「UI 验收房间」可成功切换（说明创建与列表都正常，只是默认选中的竞态）。

## 最新状态（2026-12-21 07:06，v0.12 真机 UI 验收完成）

**桌面解锁后，用 CUA AX 树（当前模型不支持图片，改用无障碍树）在真实 DSH NEXT 中逐项验收，全部通过：**
- 「跨设备」标签页打开成功：解绑 / 新建房间 / 改名 / 邀请设备按钮齐全；房间消息与 `DSH Device` 06:58 的 `@` 消息显示正常。
- LAN 区块：`<LAN IP>:8788` 显示「局域网监听: 已就绪」；点「生成配对码」→ 显示 6 位码 `<6-digit-code>` + 「配对码 10 分钟内有效」。
- 全局面板（侧栏「跨设备」）：标题/副标题/「每 2 秒自动刷新」/刷新按钮；设备卡片（局域网监听已就绪、设备 · 1）；房间 3 个（带摘要「DSH Device: @ 06:58」、「最新序号 2」、打开会话按钮）；任务 0。
- 点「打开会话」→ 回到会话页；头部「已加入协作 · 协作」弹层展开：3 个房间 + 「新建房间」+「解绑当前会话」；按 Esc 关闭。
- 在 XDev 输入框发 `UI acceptance test after unlock` → 消息立即显示，state.json 落库 `seq 3, sender.kind human, transport self`。
- `role=switch` 被动并入开关：点一下 → `passiveMerge:false` 落盘；再点 → `true` 落盘。
- 无 slot.crashed。

**结论**：①界面、⑤传输标注、④真实运行时 —— 真机验收通过。剩余：E2E 体积加密、附件/会话快照、Windows 实机联调。

## 最新状态（2026-12-21 07:16，v0.11.23 防公钥替换）

- 安全修复：`acceptLanHello` 合并 `msg.card` 时之前会覆盖 `state.peers[deviceId].publicKey`——peer 可在 hello 里带一个新公钥来替换我们信任的密钥。现在：若已有公钥，card 里的 publicKey 被忽略（只允许改名字）。
- 新增测试：B 用自己已信任的私钥签名 hello，但 card 里塞 Evil 的公钥 → 签名校验通过，但 `state.peers[B].publicKey` 仍是原来的 B 公钥。
- **146 tests / 146 pass / 0 todo**。

## 最新状态（2026-12-21 07:10，v0.11.22 配对码防暴力猜）

- `takeLanPairCode` 现在记录错误次数 `state.lanPairFails`：连续 10 次猜错 → **作废当前配对码**并清空计数（必须重新生成）。6 位码（90 万种）+ 10 分钟有效期，加上这个锁定后暴力猜不现实。
- 新增测试：猜错 9 次码仍有效，第 10 次后码被烧掉，原正确码也不再生效。
- **145 tests / 145 pass / 0 todo**。

## 最新状态（2026-12-21 07:02，v0.11.21 被动并入开关与上下文条数 UI）

- XdevView 设置区新增：
  - 「把群聊消息并入本会话」`role=switch` 开关（`aria-checked`）→ `settings.set {passiveMerge}`，带 CSS token 样式（`xdev-switch`）。
  - 「上下文条数上限」数字输入（1–200）→ `settings.set {mergeLimit}`。
- i18n 新增 4 个 key（zh/en）：`settings.passive`、`settings.passive.hint`、`settings.limit`、`settings.limit.hint`。
- 新增 1 项 client 测试（key 存在 + switch 标记 + css class）。**144 tests / 144 pass / 0 todo**。

## 最新状态（2026-12-21 06:56，v0.11.20 read_room 默认房间）

- `xdev_read_room` 的 `roomId` 也变为可选：省略时用当前会话绑定的房间；未绑定报错。三个房间相关工具（mention/send_message/read_room）现在都支持省略 roomId。
- 新增 1 项测试：绑定会话后 read_room 省略 roomId 返回该房间的消息；未绑定报错。
- **143 tests / 143 pass / 0 todo**。

## 最新状态（2026-12-21 06:50，v0.11.19 工具默认房间）

- `xdev_mention` / `xdev_send_message` 的 `roomId` 变为**可选**：省略时用当前会话绑定的房间（`state.bindings[sessionId].roomId`）；未绑定则报 `roomId is required (this session is not bound to a room)`。之前必填 `roomId` 对 Agent 不友好。
- 新增 1 项测试：绑定会话后省略 roomId 能发 mention 与消息；未绑定会话报错。
- **142 tests / 142 pass / 0 todo**。

## 最新状态（2026-12-21 06:42，v0.11.18 LAN 配对 RPC 测试）

- 新增 `tests/lan-rpc.test.mjs`：通过 `index.js` 的 `/api/xdev` 路由验证 `lan.pairCode` 返回 6 位码、`lan.pair` 正常返回 `dialing:true`、非法 host/port 报 `invalid host or port`。此前这两个 RPC 只有 core 方法测试，没走路由。
- 探针确认：`lan.pairCode` 返回 `{code:'693429'}`，`lan.pair` → `{host,port,dialing:true}`；`lan:false` 时 `lan.pair` 报「LAN listener is not running」。
- **141 tests / 141 pass / 0 todo**。

## 最新状态（2026-12-21 06:36，v0.11.17 XdevView 任务按钮仅本地任务）

- 缺陷：XdevView 里的 `TaskCard` 之前对**所有任务**都显示允许/拒绝/取消按钮（没有传 `canAct`）；只有全局面板（XdevPanel）用了 `taskIsLocal`。
- 修复：XdevView 的 `tasks.map(task => h(TaskCard, {..., canAct: taskIsLocal(task, state.status?.deviceId)}))`。
- 新增 client 测试 1 项（taskIsLocal 语义）。**140 tests / 140 pass / 0 todo**。

## 最新状态（2026-12-21 06:30，v0.11.16 工具冒烟测试）

- 新增 1 项工具冒烟测试：`xdev_list_devices` / `xdev_list_rooms` / `xdev_read_room` 的形状与返回值；工具数 ≥13。
- **139 tests / 139 pass / 0 todo**。

## 最新状态（2026-12-21 06:24，v0.11.15 xdev_list_tasks）

- 新增 `xdev_list_tasks` 工具（按 status / roomId 过滤、limit 默认 20 上限 100、按 createdAt 倒序）。工具总数 13。
- 新增 1 项测试（过滤 status/room、limit 生效）。**138 tests / 138 pass / 0 todo**。
- DETAIL.md 补上 xdev_list_tasks。

## 最新状态（2026-12-21 06:18，v0.11.14 房间管理工具）

- 新增 4 个 Agent 可调用的模型工具：`xdev_create_room`（可带 members 名字/id、可选 bind 当前会话）、`xdev_invite_to_room`、`xdev_rename_room`、`xdev_leave_session`。工具总数从 8 → **12**。
- 新增端到端测试（create→bind→rename→invite→leave）。**137 tests / 137 pass / 0 todo**。
- 待同步：`docs/DETAIL.md` 的工具列表 + README 的工具说明还没加这 4 个（下一轮补）。

## 最新状态（2026-12-21 06:12，v0.11.13 文档一致性）

- 清理 PLAN 里过时的「尚未实现」表述：顶部状态改为「已实现并持续迭代中（v0.11.12）」，并给 v0.4/v0.5 的「待办」段落加注（直连、DSH Go 动态面板、离线成员传输标签等后续已做）。
- 仍剩 2 条真待办：端到端加密（体积加密）、附件/会话快照（M5）。
- 测试 136/136。

## 最新状态（2026-12-21 06:05，v0.11.12 重载验证）

- 重新 enable `include:xdev`（toggle）：日志 `active=224 failed=0 notLoaded=0 pending=0`，LAN `/healthz` 正常，`slot.crashed` 计数 0。
- 状态文件没有 `reads` 字段（旧 state 无此键；运行时 `state.reads` 走默认 `{}`，首次 `room.read` 写入——已确认逻辑正确，不是 bug）。
- 测试 136/136（13 个测试文件）。

## 最新状态（2026-12-21 06:02，v0.11.11 消息体量限制）

- `addRoomMessage` 现在把文本截断到 16000 字符（`truncate`），mentions 截到 50 个——防止 peer 塞入超大消息撑爆状态文件 / 中继帧。
- 新增 1 项测试（20000 字 → 截断带「已截断」；80 个 mentions → 50）。
- **136 tests / 136 pass / 0 todo**。

## 最新状态（2026-12-21 05:58，v0.11.10 打包/文档）

- 新增 `README.md`（快速开始、局域网配对步骤、开发命令、三文档指针）；`package.json` 加 `files: README.md` 与 `scripts: {test, relay}`。
- 测试 135/135；DSH Go check renders。

## 最新状态（2026-12-21 05:52，v0.11.9 历史请求限流 + 中继透传测试）

- `room.history.request` 的 `limit` 现在被夹到 1–200（非数字回退 100）——之前是 `slice(-(frame.limit || 100))`，任意 peer 传 9999 会拿到全量 2000 条。
- 新增 2 项测试：relay 的 peer card 透传 `lanEndpoints`（LAN 自动拨号依赖）；history.request limit 夹取。
- **135 tests / 135 pass / 0 todo**。

## 最新状态（2026-12-21 05:46，v0.11.8 停止时释放等待者）

- `stop()` 现在会释放所有 `sessionWaiters`（避免插件卸载/重载时留下悬挂 Promise——之前那些等待 turn/end 的 waiter 永远等不到，可能阻止测试进程退出）。
- 新增 1 项测试：两个任务排队时 `sessionWaiters.size === 1`，`stop()` 后归 0。
- **133 tests / 133 pass / 0 todo**。

## 最新状态（2026-12-21 05:40，v0.11.7 同会话任务串行）

- 探针发现：同会话两个任务同时 followup，`taskForSession` 被第二个覆盖 → 第一个任务的 turn/end 会把「正在跑的那个」标成 done，状态错乱。
- 修复：`waitForSessionTaskDone(sessionId)` + `releaseSessionTask()`；executeTask 在真正 followup 前等上一个任务 turn/end；onSessionEvent / cancelTask / sweepTaskTimeouts / executeTask catch 里都会 release。**一个 session 同一时间只跑一个任务**。
- 死锁发现：`receiveMention` 的 auto 分支 `await this.executeTask(task)` → 第二个任务会等第一个 turn/end，但 await 卡住了 receiveMention（进而卡住 turn/end 的调度）→ 测试挂死。改成 fire-and-forget（`.catch`）后解决。
- 新测试：同会话两个任务，第二个在第一个 turn/end 前不 followup、之后才 followup 且 taskForSession 换人。**132 tests / 132 pass / 0 todo**。

## 最新状态（2026-12-21 05:30，v0.11.6 模糊测试）

- 新增 `tests/fuzz.test.mjs`：3 个 seed × 200 步随机操作（本地发消息 / 低 seq 冲突的实时帧 / 历史页合并 / joinSession / unbindSession / cancelTask），每步断言：
  - 房间内 seq 不重复、`lastSeq >= maxSeq`、消息数 ≤2000、每条有 id；
  - 每个 binding 指向存在的 room，且该 room 的 `bindings` 里列着这个 session。
- 先用手写探针跑了 5 个 seed 都过；正式测试 3 seed。**131 tests / 131 pass / 0 todo**。

## 最新状态（2026-12-21 05:24，v0.11.5 历史/实时重复处理修复）

- 缺陷：历史补差把一条带 @mention 的消息合并进来后（不触发 mention），**同一帧又以实时消息到达**时，`handleIncomingRoomMessage` 只查 `deliveredMessages`（内存 id 集合）——没记过 → 会再走一遍 mention/任务创建，产生重复任务。
- 修复：`handleIncomingRoomMessage` 在 delivered 检查后加一条：若 `roomMessages(roomId)` 已有同 id 消息，直接 return（历史合并过的 id 视为已处理）。
- 新增 1 项测试：历史页合并 @mention 消息（无任务）→ 同帧实时到达 → 不建任务、不重复消息。
- **128 tests / 128 pass / 0 todo**；DSH Go check renders。

## 最新状态（2026-12-21 05:18，v0.11.4 历史消息验签）

- `mergeHistoryMessages` 现在也校验签名：已知公钥的 peer 的伪造/无签名历史消息会被丢弃（warn），真签名才合并。历史页和实时帧一样不可信。
- 新增 1 项测试：历史页里 forged / unsigned / good 三条 → 只接受 good。
- **127 tests / 127 pass / 0 todo**。

## 最新状态（2026-12-21 05:12，v0.11.3 重连后自动补历史）

- 新增 `syncRoomHistoryAfterConnect()`：relay welcome 之后，对每个房间找一个在线的成员，发 `room.history.request`（limit 200）→ 对端回 `room.history.response` → `mergeHistoryMessages` 落地。中继离线队列在内存里、重启即丢，这个自动补差把丢的历史找回来。
- 新增 1 项测试：welcome 后 relay.send 里出现 `room.history.request` 且目标/房间正确。
- **126 tests / 126 pass / 0 todo**；DSH Go check renders。

## 最新状态（2026-12-21 05:05，v0.11.2 历史补差真正生效）

- 发现 `room.history.response` 以前**只 emit 事件、不落地**（`shareRoomHistory` 请求了却没把返回的历史合并进来）→ 中继重启/离线补差拿不到历史。
- 修复：新增 `mergeHistoryMessages(roomId, messages)`——按 id 去重、seq 冲突时本地重排（同 v0.11 的 `sigSeq` 机制）、更新 lastSeq、**不触发 mention/会话并入**（避免历史被当新消息重复处理）；`onPeerFrame` 的 `roomHistoryResponse` 分支调用它。
- 新增 1 项测试：历史页含碰撞 seq 1 → 合并成功且 seq 无重复；不触发 mention；重复页是 no-op。
- 测试：**125 tests / 125 pass / 0 todo**；DSH Go check renders。

## 最新状态（2026-12-21 04:58，v0.11.1 配对后拨号方认识对方）

- 探针发现：用配对码 LAN 直连后，**拨号方 B 的 peers 是空的**（只有接受方 A 认识 B）——因为 `lan.welcome` 没带 acceptor 的 card，B 的 `onLanState` 又只更新已存在的 peer。
- 修复：`lan.welcome` 带上 `card: core.card()`；拨号方收到 welcome 后 `acceptLanWelcome(id, card)` 登记对方（名字/公钥），再 `onLanState`。现在 B 也能看到 A 的名字并拿到公钥（后续消息签名校验也能用）。
- 新增测试：配对后拨号方 peers 有 acceptor、名字对、带 publicKey。**124 tests / 124 pass**；lan 测试连跑 3 次稳定。

## 最新状态（2026-12-21 04:50，v0.11 并发 seq 冲突修复）

- **真实缺陷**：两台设备在互相收到对方消息前各自 `addRoomMessage`，都会取 `lastSeq+1 = 1`。之前 `handleIncomingRoomMessage` 直接 push → 同一房间两条消息同 seq，`lastSeq` 不涨，`mergeCursor`/未读游标/分页都会被破坏。
- 修复：接收方遇到 seq 已被占用或 ≤ lastSeq 时，给该消息本地重排 `seq = lastSeq+1`，并把原签名用的 seq 记进 `sigSeq`（`messageChallenge` 用 `sigSeq ?? seq`，签名仍可验证）。`lastSeq` 随 accepted.seq 递增。
- 回归测试：`tests/messaging.test.mjs` 新增 1 项（并发 seq 1 → 本地变 2、sigSeq=1、后续 seq 3 正常）；`host-extra` 的 mergeCursor 测试按新的 seq（系统消息占 1 → 对端 2/3/4）更新期望。
- 手工探针（两 core 互发）确认：A `[1 fromA, 2 fromB]`、B `[1 fromB, 2 fromA]`，lastSeq=2。
- 测试：**123 tests / 123 pass / 0 todo**，连跑 3 次稳定。

## 最新状态（2026-12-21 04:42，v0.10.4 设置项可见）

- `cordis.patch.yml` 补齐 Host 实际读取但未声明的配置键：`lanPortTries`、`defaultPreset`、`confirmTimeoutMs`、`taskTimeoutMs`。
- Client：XdevView 的「设备设置」里新增**远程指令策略**下拉（需确认 / 自动执行 / 拒绝 → `settings.set {dispatchPolicy}`），并显示说明文案；i18n 新增 5 个 key（zh/en）。
- 新增 client 测试（策略 i18n key 存在）。**122 tests / 122 pass / 0 todo**；client 编译通过。
- 仍锁屏。

## 最新状态（2026-12-21 04:33，v0.10.3 mergeLimit 生效）

- 发现 `settings.mergeLimit`（默认 20）此前只存不读——`historyText()` 硬编码 `limit = 30`。现在 `historyText` 默认用 `settings.mergeLimit`（1–200 夹紧），显式 limit 参数仍然优先；`setSettings({mergeLimit})` 会真正影响投递给模型的房间上下文条数。
- 新增测试（`tests/read-cursor.test.mjs`）：mergeLimit=5 → 只包含最新 5 条；显式 limit=2 生效。
- **121 tests / 121 pass / 0 todo**；DSH Go check renders。
- 尝试 touch client.js 触发 HMR：日志 4 分钟没动静（HMR watcher 可能没监听，或 watcher 只在 dev 下运行）；client 已用 vm.Script 编译通过，无语法错误。
- 仍锁屏。

## 最新状态（2026-12-21 04:26，v0.10.2 测试稳定性）

- 抓到一次全套测试偶发失败：`LAN direct path works and survives relay outage`（6600ms 超时）——原因是它用 `Math.random()` 在 18930–18969 / 19020–19059 里挑端口，可能与其他并行测试撞端口（lane `/healthz` 端口、relay 测试等）。
- 修复：`tests/lan.test.mjs` 改用 `net.createServer().listen(0)` 让 OS 分配空闲端口（relay 端口与 LAN 端口都是），unknown-device 测试同样。连跑 4 次 lan 测试、5 次全套 120/120 全过。
- 其余状态：120 tests，client 42，DSH Go check renders。

## 最新状态（2026-12-21 04:20，v0.10.1 配对码过期）

- 配对码加 **10 分钟有效期**（`lanPairCodeExpiresAt`）；`takeLanPairCode` 过期自动清空并拒绝；`status.lanPairExpiresIn`（剩余秒数）；Client 配对框显示「配对码 N 分钟内有效」。
- 新增测试：过期拒绝 + 状态清理。**120 tests / 120 pass / 0 todo**；全套连跑 3 次稳定。
- Client 编译通过。

## 最新状态（2026-12-21 04:15，v0.10 LAN 配对码）

- **配对码方案**（参考 dsh-chatroom 的 LAN 房间码）：`newLanPairCode()` 生成 6 位一次性码（`state.lanPairCode`，`status.lanPairOpen`）；`takeLanPairCode()` 校验并消耗；`acceptLanHello` 允许「未知设备 + 正确配对码」这条信任路径（原有：经中继已知设备 + 签名）。
- LAN dialer `connect(host, port, expectDeviceId, pairCode)` 的 hello 带 `pairCode`；新 RPC `lan.pairCode`、`lan.pair {host,port,code}`。
- Client：XdevView LAN 区块新增 `LanPairBox`（「生成配对码」/显示 code/「对方地址（ip:端口）」输入 + 连接），i18n 新增 9 个 key（zh/en）。
- 测试：新增 1 项（6 位码、错码拒、一次性、未知设备用码加入、陌生人错码拒）。**119 tests / 119 pass**。
- 仍锁屏，真机验收待解锁。

## 最新状态（2026-12-21 04:05，v0.9.3 运行验证）

- 复查 DSH 日志：19:07:43 曾有一次 client HMR 加载失败 `SyntaxError: Identifier 'busy' has already been declared`（就是 v0.7.4 引入 `busyDeviceIds` 时我短暂重名、后来改为 `busyMap` 的那一刻；旧版 rev 5c39… 报错）。当前 client.js 编译通过（vm.Script）、未再出现该错误。
- 重新 enable `include:xdev`：`active=224 failed=0 notLoaded=0 pending=0`，LAN `/healthz` 正常。
- 注意：该错误只在全量重载 client bundle 时出现；`node --test` 的 vm 加载路径当时也报过同一错，改 `busyMap` 后 42 项 client 测试通过、此后无复发。
- 状态文件：rooms 3 / messages 1 / reads 尚未落盘（旧 state 无 reads 字段，运行时内存已默认 {}，首次 `room.read` 会写入）。
- 测试 118/118；DSH Go check renders。

## 最新状态（2026-12-21 04:05，v0.9.2 房间消息签名）

- 房间消息防伪造：`messageChallenge(msg)`（roomId/seq/senderId/time/text 的 sha256 digest）+ Ed25519 签名；本机创建的每条消息自动 `signMessage()`（`sig` 字段），转发时随消息走。
- `handleIncomingRoomMessage` 对**已知公钥**的 peer 校验签名：无签名/伪造 → 丢弃并 warn；未知设备（无公钥）不拦截（向后兼容旧 peer）。
- 新增测试（`tests/lan.test.mjs`）：自己发的消息带 sig；伪造/无签名被丢弃；真签名通过；无公钥设备不拦。
- 测试：**118 tests / 118 pass / 0 todo**。
- 剩余 IDEAS：端到端加密（体积加密未做）、附件/会话快照。

## 最新状态（2026-12-21 03:55，v0.9.1 测试与校验）

- 新增 `tests/merge-roundtrip.test.mjs`：两台 core 经真实中继，B 发消息 → A 的 bound session 收到 `user/message`（`source.kind=xdev`、`form=notice`、`surfaceOp=append`）1 次。**并确认用安装版 `snapshotSessionEvent` 校验该事件 VALID**（需带 `surfaceOp:'append'`，否则 INVALID——我们的 append 调用带了）。
- 新增 host-extra 测试：`room.messages limit:1` 的最后一页假设（全局面板摘要依赖）—— `limit:1` 返回 seq 最大那条，`beforeSeq` 过滤后同样。
- 发现 `uiWorkspace` 是 Client 可选服务（`ctx.get('uiWorkspace')` 是它的官方可选访问方式），所以 `openSessionAction` 现有写法不需要改 inject。IDEAS 该条可勾掉。
- 测试：**117 tests / 117 pass**。
- 仍锁屏，真机 UI 验收待解锁。

## 最新状态（2026-12-21 03:45，v0.9 DSH Go 动态面板 + 官方校验）

- **DSH Go 动态面板**：新增 `src/host/dshgo.js`，`index.js` 里 `registerDshGo(ctx, core)`，用 `ctx.inject(['dshGo'], ...)`（不加入顶层 inject）。注册 `dshGo.panel('xdev', {view, data, actions})`：view 用 keyValue/list/actions + `{$:'data.*'}` 绑定；data 2s 推送快照（设备、relay/lan 状态、地址、peers、rooms、待确认任务），返回 cancel；actions refresh/confirm/deny。无 bridge 时静默跳过。
- **DSH Go 官方校验**（从 GitHub 下载 `sdk/plugin-kit` 到 /tmp 运行 `check.mjs`）：此前报 2 个错——`effect.page` 必须是 `panel:<id>`（已改 `panel:xdev`）、静态 view 的 `text` 必须是字符串不能是 `{zh,en}`（已重写 `views/xdev.json`）。现在 manifest 与 view 均 **renders, 0 error**。`dshGo` 422 字节（≤16KiB），每 slot 数量符合上限，id 均合法。
- 新测试 `tests/dshgo.test.mjs` 2 项：panel 注册、view 形状、data 推送+取消、no bridge 跳过。
- 测试：**115 tests / 115 pass**。

## 最新状态（2026-12-21 03:25，v0.8.1 LAN 监听失败诊断）

- Host：`status.lanError`（`{code,message}`）；`startLan()` 失败时记录并 emitStatus；LAN 端口尝试次数可配 `lanPortTries`（默认 8）。
- Client：XdevView 与全局面板在 LAN 状态行下显示「LAN 监听失败: code message」；新增 zh/en `lan.error` key。
- 新增 1 项测试（占住端口 → EADDRINUSE → lanError 记录）。**113 tests / 113 pass**。
- 仍锁屏，真机验收待解锁。

## 最新状态（2026-12-21 03:20，v0.8 LAN hello 签名）

- LAN 握手签名：`lanHelloProof()`（ts + Ed25519 签名 `xdev-lan-hello:1:<deviceId>:<ts>`），LAN hello 带 `ts/sig`；`acceptLanHello` 对**已知公钥的 peer** 强制校验签名与 10 分钟时间窗，伪造/缺失拒绝；未知设备仍拒绝。新增测试（真 peer key 签名通过、forged 拒绝、无 proof 拒绝、陌生人拒绝）。
- 测试：**112 tests / 112 pass / 0 todo**。
- 仍锁屏，真机验收待解锁。

## 最新状态（2026-12-21 03:10，v0.7.4）

- 成员侧栏「执行中 / running」指示：新 helper `busyDeviceIds(tasks)` 统计每个 `toDeviceId` 的 queued/running 任务；peers 行显示 `执行中` 标签，本机有任务时也追加一行。使用现有 `task.status.running` i18n key。新增 client 测试 1 项。
- 测试：**111 tests / 111 pass / 0 todo**（client 42）。
- 仍锁屏，真机验收待解锁。

## 最新状态（2026-12-21 03:03，v0.7.3）

- 补 `xdev_list_devices` 的 self 卡片测试（transport 不参与 mention 解析）。**110 tests / 110 pass / 0 todo**。
- 重新 enable include:xdev：active=224 failed=0，LAN health 正常（本轮 Host 代码：room.read、outbound task.cancel、markRoomRead 已生效）。
- 仍锁屏，CUA 不可用。

## 最新状态（2026-12-21 03:00，v0.7.2）

- `cancelTask`：如果任务属于另一台设备（本机只存 task.update 副本，`toDeviceId !== this.deviceId`）→ 发 `task.cancel` 帧请持有设备取消。新增 2 项测试。
- 中继 `history.request` 分支补测试（转发为带 from 的 `RELAY.frame` 给在线 peer）。新增 1 项。
- 测试：**109 tests / 109 pass / 0 todo**。
- 仍锁屏（CUA SESSION_LOCKED），真机 UI 验收待解锁。

## 最新状态（2026-12-21 02:52，v0.7.1 持久化已读游标）

- Host：`XdevCore.state.reads`（roomId→seq）、`markRoomRead()`（clamp 到 lastSeq、单调不减、写入 scheduleSave）；`events.poll` 多返回 `reads`；新 RPC `room.read {roomId,seq}`（index.js）。
- Client：`seedSeenFromReads` 首屏用 Host 游标（无则 lastSeq），XdevView 看完消息后 `room.read` 持久化，全局面板「标为已读」也调 `room.read`。
- 测试：新增 `tests/read-cursor.test.mjs` 2 项 + client 测试 1 项（共 106 tests / 106 pass）。
- 修复测试：vm 跨 realm 的 deepEqual 断言改为逐字段比较。

## 最新状态（2026-12-21 02:45，v0.7 全局面板交付）

- `xdev-ui` 交付全局面板：`sidebar.panellist#xdev`（order 30，内联 svg 跨设备图标）+ `main#xdev`（root 面板）。client.js 1280 行（md5 c7e1d91f10484e5a24650002752f7219），tests/client.test.mjs 40 项。
- 全局面板内容：设备/网络卡（中继+LAN 状态、`lanAddrs:lanPort`、peers 带 LAN/中继标签）、房间卡（成员数、lastSeq、最后一条摘要、未读/标为已读）、任务卡（待确认/进行中/最近完成，仅本机任务可操作按钮）、2s 轮询+刷新、可选打开会话（`ctx.get('uiWorkspace')?.openSession`，无则降级）、zh/en 各 +21 key。
- 复测：**103 tests / 103 pass / 0 todo**（40 client）；`cordis_inspect` 确认 `sidebar.panellist` 占用者新增 `xdev` active order 30，`conversation.view` 多出 `dsh-context` 的 context/fleet  occupants（不冲突）。
- 重新 enable `include:xdev`：`active=224 failed=0`，LAN `/healthz` 正常。
- 真机 CUA 仍 SESSION_LOCKED（无法点开面板/截图）。
- 遗留：已读游标仅内存（Host 无 room.markRead）；全局面板中非本机任务只读；`uiWorkspace.openSession` 走 ctx.get 非 inject；Go 静态面板未动。

## 最新状态（2026-12-21 01:55，v0.6.2）

- `docs/DETAIL.md` 更新：补上 `xdev_join_session` 工具、房间管理/全局面板说明、LAN 明文/仅已知设备可连的说明。
- 已派 `xdev-ui` 做 **全局面板**（`sidebar.panellist` + `main` keyed，与 providers-hub 的 JetHub 面板同款）：设备/房间/待确认任务总览、LAN 状态与地址、2s 轮询。已把 slot 契约（sidebar.panellist 注册 id=xdev、order 30、label；组件 props 有 size/active；main 注册 key='xdev'；**不要**注册 sidebar.panel.icon）发给它。等它交付后 review。
- 真机：DSH 仍锁屏（CUA SESSION_LOCKED），LAN `/healthz` 正常；host state 最后写入 00:31。
- 测试 85/85 通过。

## 最新状态（2026-12-21 01:48，v0.6.1）

- 新增模型工具 `xdev_join_session`（`index.js`）：Agent 可自己把当前会话加入房间（无 `roomId` 时新建）。测试 `tests/tool-join.test.mjs` 1 项。**总 85 tests / 85 pass**。
- xdev-ui 交付已在上一节，见 v0.6 段落。

## 最新状态（2026-12-21 01:45，v0.6 UI）

**xdev-ui 交付（已 review，测试全绿 84/84）** — `client.js` 852 行，md5 a4fd613e4835fbd66a4c09ae196f9468；`tests/client.test.mjs` 22 项。
- 「加入协作」按钮改成房间弹层：列 rooms（当前带 ✓）、新建房间、已绑定时解绑；Esc / 点外部关闭。选房间 `room.join {sessionId, roomId}`，新建 `room.join {sessionId}`，解绑 `room.leave`。
- XDev 顶部栏：新建/改名（标题+目标）/邀请设备（只列未加入 peers，checkbox 多选）/解绑，内联面板 Esc 关闭。
- 侧栏「本机局域网地址」：`lanAddrs:lanPort` 可复制 + lanReady 状态 + 防火墙提示。
- 未读：房间切换器上非当前房间显示「N 条新消息」，切过去清零（单调游标，没有幽灵未读）。
- 健壮性：`applySnapshot` 合并式 setState 防止 `slot.crashed` 回归；`pickRoomId`/`toggleId`/`sameBinding` 纯函数。
- i18n 新增 ~35 个 key（zh/en 一致）；样式用 DSH token（radius/primary fill/interactive hover/elevation/focus-visible）。

**待验**：头部弹层是 `position:absolute` 在 `.xdev-pop` 内、z-index 1100（backdrop fixed 1099）。宿主 header 是 grid 且无 overflow:hidden，https 推测不会被裁；但 **DSH 已锁定屏幕**（刚才 CUA 返回 SESSION_LOCKED），无法真机点开确认。下次解锁后要验证，万一被裁改成 fixed + portal。

**测试**：84/84 pass。
## 最新状态（2026-12-21 01:35，v0.5.4）

**本轮修复（xdev-tester 第二批挖出的 8 个 bug，已全部转回归测试）**
1. `unbindSession` 现在同步清 `room.bindings`，并向房间成员广播 `room.bind` `removed:true`；leave 后 mention 不再复用旧 session。
2. `bindSession` 同步维护 `room.bindings`（加/删），换房会清理旧房间里的本会话条目。
3. 换房间时 `mergeCursor` 归零（seq 是房间内序号），新房间低 seq 消息不再被跳过。
4. `readRoom` 对非数字/NaN `limit` 回退 50，`limit>200` 仍截到 200。
5. 对端 `room.bind` 改为按 `deviceId+sessionId` 匹配（同设备多 session 不再互相覆盖），并支持 `removed`。
6. `inviteToRoom` 对 `deviceIds` 去重，重复只发一份 invite。
7. 同一房间重复 `joinSession` 不再追加第二条 system「加入了协作」消息。
8. `createRoom` 先建完整成员表再发 `room.invite`，有 relay 时首个受邀者也能看到完整 members。

**LAN 地址**
- 虚拟网卡正则覆盖 br0/br123、zt0、awdl0、llw0、lo0；接受数字 family 4；公网 IPv4 仍返回（排序靠后）。
- 测试更新：`tests/host-address.test.mjs` 8 项全通过。

**测试**：**84 tests / 84 pass / 0 todo**（含 xdev-ui 的 `tests/client.test.mjs`）。特别注意：`client.js` 由 `xdev-ui` 正在改（已见 room.rename / room.invite / LAN 地址展示等代码），本轮 lead 未改它。

## 最新状态（2026-12-21 00:55，v0.5.3）

**本轮**
- 中继重复 hello 幽灵设备：同 socket 再次 hello 换 id 时删旧条目、同一 id 新连接接管时关旧连接（`relay/server.js`）。
- `lanAddresses()` 升级：私有网段优先（192.168 → 10. → 172.16-31），虚拟网卡（vmnet/vEthernet/docker/bridge/utun/tailscale 等）排后并带 `virtual: true`；仍过滤 loopback 与 APIPA 169.254。真机返回 `[{"name":"en0","address":"<LAN IP>","virtual":false}]`。
- 新增 `tests/messaging.test.mjs` 5 项（clientMsgId 幂等、重复帧、transport 标签与 lastTransport、超时扫描）。全套 **33 tests / 33 pass**。
- 已派两个 subagent：`xdev-tester`（第二批 host/relay 测试 + 已知 bug 复现）、`xdev-ui`（client.js 房间管理/邀请/LAN 地址展示/加入协作按钮改造 + client 测试）。**client.js 现由 xdev-ui 独占，lead 本轮不要改它**。

## 最新状态（2026-12-21 00:45，v0.5.2）

**本轮新增/修复**
- 消息幂等：`addRoomMessage` 支持 `clientMsgId`（重复发送返回既有消息，不涨 seq）；`handleIncomingRoomMessage` 按 `clientMsgId` 丢弃重发帧。
- 任务超时：`sweepTaskTimeouts()` + 30s 定时器（`.unref()`）；`awaiting-confirm` 超 30 分钟 → `failed task/timeout`；`running` 超时 → cancel agent、清 inbound、failed。可用 `config.confirmTimeoutMs` / `config.taskTimeoutMs` 调整。
- **LAN 启动顺序竞态**：之前 `connectRelay()` 在 `startLan()` 之前，hello 里 `lanEndpoints` 为空 → 对端不会拨号（测试偶发失败）。现在先起 LAN 再连 relay，LAN 就绪后 `broadcastCard()` 再发一次。
- 离线成员的 `lastTransport`（`lan`/`relay`）记录在 `room.members[].lastTransport` + `lastSeen`，UI 在「离线」标签旁显示「局域网直连/经中继」。
- 测试新增 3 项：clientMsgId 幂等（发送侧+接收侧）、任务超时。合计 28 tests / 28 pass（连跑 5 次稳定）。
- `docs/DETAIL.md` 已更新 LAN 直连说明。

## 最新状态（2026-12-21 00:30，v0.5.1）

**本轮修掉 5 个真 bug（由子代理 xdev-tester 发现，已转回归测试）**
1. `denyTask` 不落盘也不 emit → 加 `scheduleSave()` + `emit({type:'task'})`。
2. `denyTask` 无状态守卫（可改回 done、running 时 deny 不清 agent）→ 仅 `awaiting-confirm` 可 deny。
3. `cancelTask` 与 `executeTask` 竞态：在 `create/resolveAgent` await 期间取消，回来仍会 running + followup → 每个 await 之后检查 `task.status`。
4. `executeTask` 抛错只被 warn 吞掉 → 现在进入 `failed` 终态、带 `error{code:'task/execute-failed'}` 与 `finishedAt`，并通知来源设备。
5. `createXdevMessage` 丢弃 `meta.taskId` → source 现在带 `taskId`。

**其它修复**
- **XdevView 客户端崩溃**（日志 `slot.crashed`，`state.messages` undefined）：`load()` 的 `setState` 替换了整个对象、丢掉 `messages` 字段 → 改成 `{...prev, ...}`，并给 `.messages/.tasks` 全部加默认值。**已修，但还没在真机页面重新点开验证过**（下一步）。
- `joinSession(roomId)` 换房间时清理旧 room.bindings 里的本会话条目。
- 客户端按钮/输入框样式对齐 DSH 原生 Button/Input token（`--dsw-radius-md/sm`、`--dsw-alias-button-primary-fill`、交互背景、focus-visible）。

**测试现状**：25 tests / 25 pass（protocol 5、lan 2、task-lifecycle 12、relay 6）。`tests/task-lifecycle.test.mjs` 末尾 5 个 `test.todo` 已改成真回归测试。

**真机事实**
- 真实 Host 的 LAN 监听 `http://127.0.0.1:8788/healthz` 返回 `{ok:true,deviceId:'<device-id>'}`。
- 重新启用 `include:xdev` 后日志：`plugins.summary active=224 failed=0`。
- 通过 CUA 已能把「跨设备」tab 点出（AX 树中出现房间名、输入框、成员、设备设置），**之前渲染即崩的问题已不再出现**（修复后打开成功）。

**UI 实测（2026-12-21 00:32）**
- 用 CUA 的 AX 树在「跨设备」tab 的输入框填 `UI test: hello xdev` 并点发送，**消息已渲染并落库**（`state.json` room-mxvy2nam 的 seq 1）；同时发现 UI 发的消息 `sender.kind` 是 `agent`，已改为 `human`。

**下一步**
- 下一次 reload 时验证人类消息标签 `sender.kind=human`。
- 把 PLAN 里的 H 节「尚未完成」更新（DETAIL 已更新 LAN 说明）。
- 继续 IDEAS 里的 TODO（API 群聊未读、任务超时等）。

## 最新状态（上一轮快照，保留）（2026-12-20 深夜，v0.5）

**做完的**
- Host 核心：`index.js` + `src/host/core.js`（约 1000 行）。房间/消息/绑定/任务、`/api/xdev` RPC、7 个模型工具、中继 WS 客户端、`@` 解析与确认、`turn/end` 结果回帖、会话并入（`user/message`, `source.kind='xdev'`）。
- **LAN 直连**：`src/host/lan.js`（零依赖 WS 监听 8788/拨号），`card().lanEndpoints`，中继目录转发，`sendFrame` 优先 LAN、回落中继；`peer.transport` / `msg.transport`。
- 客户端：`client.js`（`conversation.view` 「跨设备」+ 会话头「加入协作」），成员/消息上显示「局域网直连」/「经中继」标签。
- 中继：`relay/server.js` + `relay/ws-server.js`，零依赖；`/healthz`、token、离线队列、转发 `lanEndpoints`。
- 测试：`tests/protocol.test.mjs`（5）、`tests/lan.test.mjs`（2）通过；子代理 `xdev-tester` 正在新增 task-lifecycle / relay 测试。
- 文档：PLAN 追加 H 节（v0.5）；本 PROGRESS；IDEAS。

**运行中验证**
- 插件装在 desktop profile（`include:xdev` active）；两个 slot 在 `cordis_inspect` 中 active。
- 注意：当前 DSH NEXT 运行 `0.3.0-rc.3`（`DSH_INSTALL_DIR=/Applications/DSH NEXT.app/...`），旧日志/旧说明里的 `0.3.0-rc.1` 是上一天信息。
- `DSH_WEB_URL` 端口每次重启会变（见过 58177/58999）；当前环境变量里读。

**下一步（优先级）**
1. 等 `xdev-tester` 结果，把发现的 bug 修掉。
2. 客户端 UI 与 DSH 原生贴合（参考 `dsh-client-ui-primitives` 源码的样式，不 import 它）。
3. 在真实 DSH 里验证「加入协作」按钮/并入消息显示（CUA 无屏幕录制权限时，可用 `cordis_inspect`/日志/API 验证）。
4. 会话标题、成员离线时的传输标记、任务超时、消息幂等。
5. 文档：把 `docs/DETAIL.md` 的「直连未实现」限制更新掉。

**已知坑**
- `relay/ws-server.js` 的 conn 需要外部挂 `socket.on('message')` → 调 `conn.onMessage(socket,text)` 和 `conn.onClose()`，否则收不到/关不掉（LAN 与 relay 都要这样接）。
- `core.svc(name)`：先 `ctx.get(name)` 再 `ctx[name]`；避免直接 `this.ctx.agents`（未 inject 会抛）。
- `ctx.on('session/event', (session, event) => ...)` 签名；要用 `session.snapshotEvents()` 取消息，`event.data.turn` 对齐。
- 新增配置字段后要重启 Host 才生效（或热重载），`cordis.patch.yml` 的 config 与 `core.config` 要对上。
