/**
 * pluribus Client half:
 *  - conversation.view "pluribus": room timeline, @ mentions, task cards, room management
 *  - conversation.session.header.utilities: "加入协作" button (popover: bind to an existing room / new room / unbind)
 * RPC goes through ctx.connection.rpc.call('/api', 'pluribus', {method,payload}, signal).
 */
window.__ModuleLoader__.load({
  id: '@local/pluribus',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React

    const NS = 'pluribus'
    const zh = {
      'view.pluribus': '同乐者',
      'header.join': '加入协作',
      'header.joined': '已加入协作',
      'empty.title': '还没有加入同乐者协作',
      'empty.hint': '点击下方按钮，把当前会话加入一个房间，与其他设备的 Agent 一起协作。',
      'empty.create': '创建协作房间',
      'empty.pickRoom': '选择已有房间',
      'room.switch': '切换房间',
      'room.members': '成员',
      'room.online': '在线',
      'room.offline': '离线',
      'room.bound': '当前会话已绑定',
      'room.unbound': '当前会话未绑定房间',
      'room.manage.new': '新建房间',
      'room.manage.rename': '改名',
      'room.manage.invite': '邀请设备',
      'room.unbind': '解绑',
      'room.new.title': '房间标题',
      'room.new.titlePlaceholder': '例如：发布 0.6 版本',
      'room.new.goal': '目标（可选）',
      'room.new.goalPlaceholder': '这个房间要一起完成什么？',
      'room.new.members': '同时邀请',
      'room.new.submit': '创建',
      'room.rename.submit': '保存',
      'room.invite.title': '邀请设备加入房间',
      'room.invite.submit': '邀请',
      'room.invite.empty': '没有可邀请的设备（先与另一台设备配对）',
      'room.cancel': '取消',
      'room.unread': '{count} 条新消息',
      'menu.rooms': '选择房间',
      'menu.noRooms': '还没有房间，先新建一个',
      'menu.newRoom': '新建房间',
      'menu.unbind': '解绑当前会话',
      'lan.title': '本机局域网地址',
      'lan.status': '局域网监听',
      'lan.ready': '已就绪',
      'lan.error': 'LAN 监听失败',
      'lan.notReady': '未就绪',
      'lan.none': '没有可用的局域网地址',
      'lan.hint': '把「地址:端口」告诉同一局域网的对方设备，可直接配对连接（需在防火墙放行该端口）。',
      'lan.pair.title': '局域网配对',
      'lan.pair.code': '配对码',
      'lan.pair.new': '生成配对码',
      'lan.pair.codeReady': '把配对码发给对方（一次性，新生成会替换旧的）',
      'lan.pair.addr': '对方地址（ip:端口）',
      'lan.pair.connect': '连接',
      'lan.pair.hint': '或让对方在「对方地址」填写你的地址+配对码。',
      'lan.pair.bad': '请输入 ip:端口',
      'lan.pair.expires': '配对码 {minutes} 分钟内有效',
      'input.placeholder': '输入消息，@设备名 呼叫其他设备的 Agent',
      'input.send': '发送',
      'task.pending': '等待本机确认',
      'task.confirm': '允许',
      'task.deny': '拒绝',
      'task.cancel': '取消',
      'task.status.queued': '排队中',
      'task.status.awaiting-confirm': '等待确认',
      'task.status.running': '执行中',
      'task.status.done': '已完成',
      'task.status.failed': '失败',
      'task.status.cancelled': '已取消',
      'task.status.rejected': '已拒绝',
      'settings.title': '设备设置',
      'settings.name': '设备名称',
      'settings.save': '保存',
      'settings.relay': '中继状态',
      'settings.relayReady': '已连接',
      'settings.relayDown': '未连接',
      'settings.policy': '远程指令策略',
      'settings.policy.confirm': '需确认',
      'settings.policy.auto': '自动执行',
      'settings.policy.off': '拒绝',
      'settings.policy.hint': '其他设备 @ 本机时如何处理：需确认=每次由你批准；自动=直接执行；拒绝=不接受远程指令。',
      'settings.passive': '把群聊消息并入本会话',
      'settings.passive.hint': '开启后，其他设备在房间里的消息会作为上下文写进本会话（不唤醒 Agent）。',
      'settings.limit': '上下文条数上限',
      'settings.limit.hint': '每次交给模型参考的最近房间消息条数（1–200）。',
      'status.peers': '在线设备',
      'message.empty': '还没有消息',
      'message.snapshot': '会话快照',
      'message.agent': 'Agent',
      'message.self': '本机',
      'task.unnamed': '任务',
      'error': '出错了',
      'loading': '加载中…',
      'transport.lan': '局域网直连',
      'transport.relay': '经中继',
      'transport.self': '本机',
      'transport.offline': '离线',
      'transport.unknown': '连接中',
      'transport.title': '传输路径',
      'global.subtitle': '不打开会话也能查看设备、房间与任务总览',
      'global.refresh': '刷新',
      'global.device': '本机与设备',
      'global.deviceId': '设备 ID',
      'global.devices': '设备',
      'global.noPeers': '还没有其他设备上线',
      'global.rooms': '房间',
      'global.noRooms': '还没有房间。可在任意会话的「同乐者」标签页或「加入协作」创建。',
      'global.members': '{count} 名成员',
      'global.lastSeq': '最新序号 {seq}',
      'global.open': '打开会话',
      'global.markRead': '标为已读',
      'global.unbound': '未绑定本机会话',
      'global.tasks': '任务',
      'global.noTasks': '还没有同乐者任务',
      'global.forMe': '发往本机',
      'global.from': '来自 {name}',
      'global.autoRefresh': '每 2 秒自动刷新',
      'global.recent': '最近完成',
      'global.active': '进行中',
    }
    const en = {
      'view.pluribus': 'Pluribus',
      'header.join': 'Join collaboration',
      'header.joined': 'Joined',
      'empty.title': 'Not in a collaboration room yet',
      'empty.hint': 'Join the current session to a room to collaborate with agents on other devices.',
      'empty.create': 'Create room',
      'empty.pickRoom': 'Pick an existing room',
      'room.switch': 'Switch room',
      'room.members': 'Members',
      'room.online': 'online',
      'room.offline': 'offline',
      'room.bound': 'Bound to current session',
      'room.unbound': 'Current session is not bound',
      'room.manage.new': 'New room',
      'room.manage.rename': 'Rename',
      'room.manage.invite': 'Invite devices',
      'room.unbind': 'Unbind',
      'room.new.title': 'Room title',
      'room.new.titlePlaceholder': 'e.g. Ship 0.6',
      'room.new.goal': 'Goal (optional)',
      'room.new.goalPlaceholder': 'What should this room work on together?',
      'room.new.members': 'Also invite',
      'room.new.submit': 'Create',
      'room.rename.submit': 'Save',
      'room.invite.title': 'Invite devices to this room',
      'room.invite.submit': 'Invite',
      'room.invite.empty': 'No devices to invite yet (pair another device first)',
      'room.cancel': 'Cancel',
      'room.unread': '{count} new',
      'menu.rooms': 'Choose a room',
      'menu.noRooms': 'No rooms yet — create one first',
      'menu.newRoom': 'New room',
      'menu.unbind': 'Unbind this session',
      'lan.title': 'This device on the LAN',
      'lan.status': 'LAN listener',
      'lan.ready': 'listening',
      'lan.error': 'LAN listener error',
      'lan.notReady': 'not ready',
      'lan.none': 'No LAN address available',
      'lan.hint': 'Share address:port with a device on the same LAN to pair directly (allow the port in the firewall).',
      'lan.pair.title': 'LAN pairing',
      'lan.pair.code': 'Pairing code',
      'lan.pair.new': 'New code',
      'lan.pair.codeReady': 'Send this code to the other device (one-time; generating again replaces it)',
      'lan.pair.addr': 'Other device (ip:port)',
      'lan.pair.connect': 'Connect',
      'lan.pair.hint': 'Or send them your address and the code so they can add you.',
      'lan.pair.bad': 'Enter ip:port',
      'lan.pair.expires': 'Pairing code valid for {minutes} min',
      'input.placeholder': 'Type a message; @device mentions another device\'s agent',
      'input.send': 'Send',
      'task.pending': 'Waiting for local confirmation',
      'task.confirm': 'Allow',
      'task.deny': 'Deny',
      'task.cancel': 'Cancel',
      'task.status.queued': 'Queued',
      'task.status.awaiting-confirm': 'Awaiting confirmation',
      'task.status.running': 'Running',
      'task.status.done': 'Done',
      'task.status.failed': 'Failed',
      'task.status.cancelled': 'Cancelled',
      'task.status.rejected': 'Rejected',
      'settings.title': 'Device settings',
      'settings.name': 'Device name',
      'settings.save': 'Save',
      'settings.relay': 'Relay',
      'settings.relayReady': 'connected',
      'settings.relayDown': 'disconnected',
      'settings.policy': 'Remote instruction policy',
      'settings.policy.confirm': 'Ask me',
      'settings.policy.auto': 'Auto run',
      'settings.policy.off': 'Reject',
      'settings.policy.hint': 'What happens when another device @mentions this one: Ask me = you approve each task; Auto run = execute directly; Reject = refuse remote instructions.',
      'settings.passive': 'Merge room chat into this session',
      'settings.passive.hint': 'When on, other devices\' room messages are written into this session as context (without waking the agent).',
      'settings.limit': 'Context message limit',
      'settings.limit.hint': 'How many recent room messages are handed to the model as context (1–200).',
      'status.peers': 'Online devices',
      'message.empty': 'No messages yet',
      'message.snapshot': 'Session snapshot',
      'message.agent': 'Agent',
      'message.self': 'This device',
      'task.unnamed': 'Task',
      'error': 'Error',
      'loading': 'Loading…',
      'transport.lan': 'LAN direct',
      'transport.relay': 'Via relay',
      'transport.self': 'This device',
      'transport.offline': 'Offline',
      'transport.unknown': 'Connecting',
      'transport.title': 'Transport',
      'global.subtitle': 'Devices, rooms and tasks at a glance without opening a conversation',
      'global.refresh': 'Refresh',
      'global.device': 'This device & network',
      'global.deviceId': 'Device ID',
      'global.devices': 'Devices',
      'global.noPeers': 'No other devices online yet',
      'global.rooms': 'Rooms',
      'global.noRooms': 'No rooms yet. Create one from the Pluribus tab or the Join collaboration button in any conversation.',
      'global.members': '{count} members',
      'global.lastSeq': 'last seq {seq}',
      'global.open': 'Open session',
      'global.markRead': 'Mark read',
      'global.unbound': 'Not bound to a local session',
      'global.tasks': 'Tasks',
      'global.noTasks': 'No Pluribus tasks yet',
      'global.forMe': 'For this device',
      'global.from': 'from {name}',
      'global.autoRefresh': 'Refreshes every 2s',
      'global.recent': 'Recently finished',
      'global.active': 'In progress',
    }

    const css = `
.pluribus-root { display:flex; flex-direction:column; height:100%; min-height:0; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-base); font-size:13px; }
.pluribus-top { display:flex; align-items:center; gap:8px; padding:8px 12px; border-bottom:1px solid var(--dsw-alias-border-l1); flex-wrap:wrap; }
.pluribus-title { font-weight:600; font-size:14px; margin-right:auto; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.pluribus-btn { box-sizing:border-box; display:inline-flex; align-items:center; justify-content:center; gap:4px; height:36px; padding:0 14px; border:none; border-radius:var(--dsw-radius-md); cursor:pointer; font-size:14px; line-height:22px; color:var(--dsw-alias-label-primary); background:transparent; box-shadow:inset 0 0 0 0.5px var(--dsw-alias-border-l3); }
.pluribus-btn:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); }
.pluribus-btn:active:not(:disabled) { background:var(--dsw-alias-interactive-bg-active); }
.pluribus-btn:disabled { cursor:not-allowed; opacity:0.4; }
.pluribus-btn.primary { background:var(--dsw-alias-button-primary-fill); box-shadow:none; color:var(--dsw-alias-label-primary-foreground); }
.pluribus-btn.primary:hover:not(:disabled) { background:var(--dsw-alias-button-primary-hover); }
.pluribus-btn.sm { height:28px; padding:0 10px; font-size:12px; line-height:18px; border-radius:var(--dsw-radius-sm); }
.pluribus-select { height:32px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); border:0.5px solid var(--dsw-alias-border-l4); border-radius:var(--dsw-radius-md); padding:0 8px; font-size:12px; max-width:240px; }
.pluribus-select:focus-visible, .pluribus-textarea:focus-visible, .pluribus-input:focus-visible, .pluribus-btn:focus-visible, .pluribus-global-link:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:1px; }
.pluribus-body { flex:1; min-height:0; display:flex; }
.pluribus-main { flex:1; min-width:0; display:flex; flex-direction:column; }
.pluribus-list { flex:1; min-height:0; overflow:auto; padding:10px 12px; display:flex; flex-direction:column; gap:8px; }
.pluribus-empty { padding:28px 16px; text-align:center; color:var(--dsw-alias-label-secondary); display:flex; flex-direction:column; gap:8px; align-items:center; }
.pluribus-empty .pluribus-panel { width:100%; max-width:440px; box-sizing:border-box; text-align:left; border:0.5px solid var(--dsw-alias-border-l3); border-radius:var(--dsw-radius-md); }
.pluribus-empty .pluribus-panel .pluribus-label { color:var(--dsw-alias-label-secondary); }
.pluribus-msg { display:flex; flex-direction:column; gap:2px; max-width:88%; }
.pluribus-msg.self { align-self:flex-end; align-items:flex-end; }
.pluribus-meta { font-size:11px; color:var(--dsw-alias-label-secondary); display:flex; gap:6px; flex-wrap:wrap; }
.pluribus-bubble { padding:6px 10px; border-radius:10px; background:var(--dsw-alias-bg-layer-1); border:1px solid var(--dsw-alias-border-l1); white-space:pre-wrap; word-break:break-word; }
.pluribus-msg.self .pluribus-bubble { background:var(--dsw-alias-bg-layer-2); }
.pluribus-msg.system { align-self:center; max-width:100%; }
.pluribus-msg.system .pluribus-bubble { background:transparent; border:none; color:var(--dsw-alias-label-secondary); font-size:11px; padding:0; }
.pluribus-msg.agent .pluribus-bubble { border-color:var(--dsw-alias-brand-primary); }
.pluribus-task { border:1px solid var(--dsw-alias-border-l2); border-radius:10px; padding:8px 10px; background:var(--dsw-alias-bg-layer-1); display:flex; flex-direction:column; gap:4px; }
.pluribus-task-head { display:flex; align-items:center; gap:6px; font-weight:600; }
.pluribus-tag { font-size:10px; padding:1px 6px; border-radius:999px; border:1px solid var(--dsw-alias-border-l2); color:var(--dsw-alias-label-secondary); }
.pluribus-tag.running { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-brand-primary); }
.pluribus-tag.done { border-color:var(--dsw-alias-state-success-primary); color:var(--dsw-alias-state-success-primary); }
.pluribus-tag.failed, .pluribus-tag.rejected { border-color:var(--dsw-alias-state-error-primary); color:var(--dsw-alias-state-error-primary); }
.pluribus-tag.awaiting-confirm { border-color:var(--dsw-alias-state-warn-primary); color:var(--dsw-alias-state-warn-primary); }
.pluribus-tag.lan { border-color:var(--dsw-alias-state-success-primary); color:var(--dsw-alias-state-success-primary); }
.pluribus-tag.relay { border-color:var(--dsw-alias-state-warn-label); color:var(--dsw-alias-state-warn-label); }
.pluribus-tag.unread { border-color:var(--dsw-alias-state-business-primary); color:var(--dsw-alias-state-business-primary); }
.pluribus-composer { display:flex; gap:8px; align-items:flex-end; padding:8px 12px; border-top:1px solid var(--dsw-alias-border-l1); }
.pluribus-textarea { flex:1; min-height:36px; max-height:120px; resize:vertical; border:0.5px solid var(--dsw-alias-border-l4); border-radius:var(--dsw-radius-md); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); padding:8px 10px; font:inherit; font-size:14px; line-height:22px; }
.pluribus-textarea::placeholder { color:var(--dsw-alias-label-tertiary); }
.pluribus-input { box-sizing:border-box; width:100%; height:32px; border:0.5px solid var(--dsw-alias-border-l4); border-radius:var(--dsw-radius-sm); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); padding:0 8px; font:inherit; font-size:13px; line-height:20px; }
.pluribus-input::placeholder, .pluribus-goal::placeholder { color:var(--dsw-alias-label-tertiary); }
.pluribus-goal { width:100%; box-sizing:border-box; min-height:52px; font-size:13px; line-height:20px; resize:vertical; }
.pluribus-side { width:240px; border-left:1px solid var(--dsw-alias-border-l1); padding:10px 12px; overflow:auto; display:flex; flex-direction:column; gap:12px; }
.pluribus-section-title { font-size:11px; text-transform:uppercase; letter-spacing:0.04em; color:var(--dsw-alias-label-secondary); margin-bottom:4px; }
.pluribus-row { display:flex; align-items:center; gap:6px; padding:3px 0; font-size:12px; flex-wrap:wrap; }
.pluribus-dot { width:7px; height:7px; border-radius:50%; background:var(--dsw-alias-state-idle-primary); flex:none; }
.pluribus-dot.on { background:var(--dsw-alias-state-success-primary); }
.pluribus-muted { color:var(--dsw-alias-label-secondary); font-size:11px; }
.pluribus-switch { width:36px; height:20px; padding:2px; border:none; border-radius:999px; background:var(--dsw-alias-border-l3); display:inline-flex; align-items:center; cursor:pointer; flex:none; box-sizing:border-box; }
.pluribus-switch.on { background:var(--dsw-alias-brand-primary); }
.pluribus-switch-knob { width:16px; height:16px; border-radius:50%; background:var(--dsw-alias-switch-thumb); transition:transform 120ms ease; display:block; }
.pluribus-switch.on .pluribus-switch-knob { background:var(--dsw-alias-label-primary-foreground); transform:translateX(16px); }
.pluribus-switch:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:2px; }
.pluribus-header-btn { box-sizing:border-box; display:inline-flex; align-items:center; gap:4px; height:24px; max-width:280px; padding:0 8px; border:0.5px solid var(--dsw-alias-border-l2); border-radius:999px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font:inherit; font-size:12px; line-height:18px; cursor:pointer; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; -webkit-app-region:no-drag; }
.pluribus-header-btn-label { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
@media (hover: hover) { .pluribus-header-btn:hover:not(:disabled) { background:var(--dsw-alias-bg-layer-2); } }
.pluribus-header-btn:active:not(:disabled) { background:var(--dsw-alias-interactive-bg-active); }
.pluribus-header-btn[aria-expanded='true'] { background:var(--dsw-alias-bg-layer-2); }
.pluribus-header-btn:disabled { cursor:default; opacity:0.6; }
.pluribus-header-btn:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:1px; }
.pluribus-header-caret { flex:none; color:var(--dsw-alias-label-tertiary); }
.pluribus-pop { position:relative; display:inline-flex; align-items:center; -webkit-app-region:no-drag; }
.pluribus-backdrop { position:fixed; inset:0; z-index:1099; }
.pluribus-menu { position:absolute; top:calc(100% + 6px); right:0; z-index:1100; box-sizing:border-box; min-width:220px; max-width:320px; max-height:360px; overflow:auto; margin:0; padding:4px; display:flex; flex-direction:column; gap:0; border:0; border-radius:var(--dsw-radius-lg); background:var(--dsw-menu-surface-fill); -webkit-backdrop-filter:var(--dsw-menu-backdrop-filter); backdrop-filter:var(--dsw-menu-backdrop-filter); box-shadow:var(--dsw-elevation-prominent); --dsh-menu-row-height:34px; --dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2); --dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2); }
.pluribus-menu-title { padding:6px 8px 4px; font-size:11px; line-height:16px; color:var(--dsw-alias-label-secondary); }
.pluribus-menu-item { display:flex; align-items:center; gap:6px; width:100%; box-sizing:border-box; min-height:var(--dsh-menu-row-height, 34px); padding:6px 8px; border:none; border-radius:var(--dsw-radius-md); background:transparent; cursor:pointer; font:inherit; font-size:13px; line-height:20px; color:var(--dsw-alias-label-primary); text-align:left; }
@media (hover: hover) { .pluribus-menu-item:hover:not(:disabled):not([aria-disabled='true']) { background:var(--dsw-alias-interactive-bg-hover); } }
.pluribus-menu-item:active:not(:disabled) { background:var(--dsw-alias-interactive-bg-active); }
.pluribus-menu-item:focus-visible { background:var(--dsw-alias-interactive-bg-hover); outline:none; }
.pluribus-menu-item.active { font-weight:600; }
.pluribus-menu-item-title { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.pluribus-menu-item-meta { flex:none; font-size:11px; color:var(--dsw-alias-label-secondary); }
.pluribus-menu-check { flex:none; color:var(--dsw-alias-state-business-primary); font-size:12px; }
.pluribus-menu-empty { padding:6px 8px; font-size:13px; line-height:20px; color:var(--dsw-alias-label-secondary); }
.pluribus-menu-sep { height:0.5px; margin:3px 0; background:var(--dsw-alias-border-l2); flex:none; }
.pluribus-panel { display:flex; flex-direction:column; gap:8px; padding:10px 12px; border-bottom:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); }
.pluribus-field { display:flex; flex-direction:column; gap:4px; }
.pluribus-label { font-size:11px; color:var(--dsw-alias-label-secondary); }
.pluribus-checks { display:flex; flex-direction:column; gap:2px; max-height:140px; overflow:auto; }
.pluribus-check { display:flex; align-items:center; gap:8px; padding:3px 0; font-size:13px; line-height:20px; cursor:pointer; }
.pluribus-check input { appearance:none; -webkit-appearance:none; box-sizing:border-box; flex:none; width:16px; height:16px; margin:0; border:0.5px solid var(--dsw-alias-border-l4); border-radius:var(--dsw-radius-xs); background:var(--dsw-alias-bg-layer-1); cursor:inherit; position:relative; }
.pluribus-check input:checked { border-color:var(--dsw-alias-button-primary-fill); background:var(--dsw-alias-button-primary-fill); }
.pluribus-check input:checked::after { content:''; position:absolute; left:4.5px; top:1.5px; width:4.5px; height:8.5px; border:solid var(--dsw-alias-label-primary-foreground); border-width:0 1.6px 1.6px 0; transform:rotate(42deg); }
.pluribus-check input:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:2px; }
.pluribus-panel-actions { display:flex; gap:6px; align-items:center; }
.pluribus-lan-addr { margin:0; }
.pluribus-code { font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size:12px; padding:2px 6px; border-radius:var(--dsw-radius-sm); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); user-select:text; cursor:text; }
.pluribus-global { height:100%; min-height:0; overflow:auto; box-sizing:border-box; padding:0 clamp(20px, 4vw, 48px) 48px; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-base); font-size:13px; }
.pluribus-global-inner { max-width:960px; margin:0 auto; display:flex; flex-direction:column; gap:16px; }
.pluribus-global-head { display:flex; flex-wrap:wrap; align-items:flex-start; justify-content:space-between; gap:12px; padding-top:28px; }
html[data-platform='darwin'] .pluribus-global-head { padding-top:calc(28px + var(--dsh-frame-top-clearance, 0px)); }
.pluribus-global-title { margin:0; font-size:20px; line-height:28px; font-weight:500; }
.pluribus-global-sub { margin:4px 0 0; font-size:13px; line-height:20px; color:var(--dsw-alias-label-secondary); }
.pluribus-global-actions { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.pluribus-global-grid { display:grid; grid-template-columns:minmax(0, 1fr) minmax(0, 1.4fr); gap:16px; align-items:start; }
.pluribus-global-card { min-width:0; box-sizing:border-box; display:flex; flex-direction:column; gap:8px; padding:14px 16px; border:0.5px solid var(--dsw-alias-border-l3); border-radius:var(--dsw-radius-lg); background:var(--dsw-alias-bg-layer-1); }
.pluribus-global-cardhead { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.pluribus-global-cardtitle { display:flex; align-items:center; gap:6px; font-size:13px; font-weight:600; }
.pluribus-global-count { font-size:11px; font-weight:400; color:var(--dsw-alias-label-secondary); }
.pluribus-global-kv { display:flex; align-items:center; gap:8px; flex-wrap:wrap; font-size:12px; line-height:18px; }
.pluribus-global-key { flex:none; min-width:56px; color:var(--dsw-alias-label-secondary); }
.pluribus-global-addrs { display:flex; flex-wrap:wrap; gap:4px; }
.pluribus-global-hint { line-height:16px; }
.pluribus-global-subhead { margin-top:4px; padding-top:8px; border-top:0.5px solid var(--dsw-alias-border-l1); font-size:11px; text-transform:uppercase; letter-spacing:0.04em; color:var(--dsw-alias-label-secondary); }
.pluribus-global-device { display:flex; align-items:center; gap:6px; padding:4px 0; font-size:12px; }
.pluribus-global-devicename { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.pluribus-global-room { display:flex; flex-direction:column; gap:3px; padding:8px 10px; border:0.5px solid var(--dsw-alias-border-l1); border-radius:var(--dsw-radius-md); background:var(--dsw-alias-bg-base); }
.pluribus-global-roomhead { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.pluribus-global-roomtitle { font-size:13px; font-weight:600; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; margin-right:auto; }
.pluribus-global-last { display:flex; align-items:baseline; gap:8px; min-width:0; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); }
.pluribus-global-lasttext { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.pluribus-global-roommeta { display:flex; align-items:center; gap:8px; flex-wrap:wrap; font-size:11px; color:var(--dsw-alias-label-secondary); }
.pluribus-global-link { border:none; background:transparent; padding:0; border-radius:var(--dsw-radius-sm); color:var(--dsw-alias-state-business-primary); font:inherit; font-size:12px; line-height:18px; cursor:pointer; }
.pluribus-global-link:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); text-decoration:underline; }
.pluribus-global-link:disabled { cursor:default; opacity:0.5; }
.pluribus-global-empty { padding:6px 0; font-size:12px; color:var(--dsw-alias-label-secondary); }
.pluribus-global-tasks { display:flex; flex-direction:column; gap:10px; }
.pluribus-global-task { display:flex; flex-direction:column; gap:4px; }
.pluribus-global-taskmeta { display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-size:11px; color:var(--dsw-alias-label-secondary); }
.pluribus-global-error { font-size:12px; color:var(--dsw-alias-state-error-primary); }
.pluribus-global-sr { position:absolute; width:1px; height:1px; margin:-1px; padding:0; overflow:hidden; clip:rect(0 0 0 0); white-space:nowrap; border:0; }
@media (max-width: 900px) { .pluribus-global-grid { grid-template-columns:minmax(0, 1fr); } }
@media (max-width: 760px) { .pluribus-side { display:none; } .pluribus-msg { max-width:96%; } }
`

    function call(ctx, method, payload, signal) {
      const conn = ctx.connection || ctx.get?.('connection')
      if (!conn?.rpc?.call) return Promise.reject(new Error('connection rpc unavailable'))
      return conn.rpc.call('/api', 'pluribus', { method, payload }, signal).then((result) => {
        if (result && result.ok === true) return result.value
        const message = result?.error?.message || 'pluribus call failed'
        const err = new Error(message)
        err.code = result?.error?.code
        throw err
      })
    }

    // ------------------------------------------------------------ pure helpers
    // Kept React-free so tests/client*.test.mjs can exercise them in a VM
    // without a DOM. The components below only call these.

    /** Peers that are not yet members of `room` (pass room=null for "any peer"). */
    function inviteCandidates(peers, room, selfId) {
      const inRoom = new Set((room?.members || []).map(m => m.deviceId))
      if (room && selfId) inRoom.add(selfId)
      return (Array.isArray(peers) ? peers : [])
        .filter(p => p && p.deviceId && p.deviceId !== selfId && !inRoom.has(p.deviceId))
        .map(p => ({ deviceId: p.deviceId, name: p.name || p.deviceId, transport: p.transport || '', online: p.online !== false }))
    }

    /** "192.168.50.174:8788" style labels from status.get / events.poll. */
    function lanEndpointLabels(status) {
      const port = status?.lanPort
      const addrs = Array.isArray(status?.lanAddrs) ? status.lanAddrs : []
      if (!port) return []
      return addrs.filter(a => typeof a === 'string' && a.length > 0).map(a => `${a}:${port}`)
    }

    /** New messages per room from the last-seen seq map. Unknown rooms start at their lastSeq. */
    function unreadCounts(rooms, seen) {
      const out = {}
      for (const r of Array.isArray(rooms) ? rooms : []) {
        if (!r || !r.id) continue
        const last = Number(r.lastSeq || 0)
        const prev = seen && Object.prototype.hasOwnProperty.call(seen, r.id) ? Number(seen[r.id]) : last
        out[r.id] = Math.max(0, last - (Number.isFinite(prev) ? prev : last))
      }
      return out
    }

    /** Which room the view should show: keep a valid current choice, else bound room, else first room. */
    function pickRoomId(rooms, bindingRoomId, currentRoomId) {
      const list = Array.isArray(rooms) ? rooms : []
      const has = (id) => id !== null && id !== undefined && list.some(r => r && r.id === id)
      if (has(currentRoomId)) return currentRoomId
      if (has(bindingRoomId)) return bindingRoomId
      return list.length > 0 ? (list[0].id ?? null) : null
    }

    /** Immutable add/remove for the checkbox selection arrays. */
    function toggleId(ids, id) {
      const list = Array.isArray(ids) ? ids : []
      return list.includes(id) ? list.filter(x => x !== id) : [...list, id]
    }

    /** Rows for the header "加入协作" popover. */
    function joinMenuItems(rooms, bindingRoomId) {
      return (Array.isArray(rooms) ? rooms : []).filter(r => r && r.id).map(r => ({
        id: r.id,
        title: r.title || r.id,
        current: r.id === bindingRoomId,
        members: Array.isArray(r.members) ? r.members.length : 0,
      }))
    }

    /**
     * Merge one events.poll snapshot into the view state WITHOUT dropping the
     * fields another fetch owns (messages are fetched by room.messages). The
     * old code replaced the whole object and crashed on state.messages.
     */
    function applySnapshot(prev, snap, sessionId) {
      const base = prev && typeof prev === 'object' ? prev : {}
      const snapshot = snap && typeof snap === 'object' ? snap : {}
      const bindings = snapshot.bindings && typeof snapshot.bindings === 'object' ? snapshot.bindings : null
      return {
        ...base,
        status: snapshot.status || base.status || null,
        rooms: Array.isArray(snapshot.rooms) ? snapshot.rooms : (Array.isArray(base.rooms) ? base.rooms : []),
        peers: Array.isArray(snapshot.peers) ? snapshot.peers : (Array.isArray(base.peers) ? base.peers : []),
        tasks: Array.isArray(snapshot.tasks) ? snapshot.tasks : (Array.isArray(base.tasks) ? base.tasks : []),
        binding: bindings ? (bindings[sessionId] || null) : (base.binding || null),
        messages: Array.isArray(base.messages) ? base.messages : [],
      }
    }

    function sameBinding(a, b) {
      if (!a && !b) return true
      if (!a || !b) return false
      return a.roomId === b.roomId
    }

    // ----- global panel helpers (React-free; tested in tests/client.test.mjs)

    /** Merge an events.poll snapshot for the root-scoped global panel. Never drops bindings/last previews. */
    function applyPanelSnapshot(prev, snap) {
      const base = prev && typeof prev === 'object' ? prev : {}
      const snapshot = snap && typeof snap === 'object' ? snap : {}
      const bindings = snapshot.bindings && typeof snapshot.bindings === 'object'
        ? snapshot.bindings
        : (base.bindings && typeof base.bindings === 'object' ? base.bindings : {})
      return {
        ...base,
        status: snapshot.status || base.status || null,
        rooms: Array.isArray(snapshot.rooms) ? snapshot.rooms : (Array.isArray(base.rooms) ? base.rooms : []),
        peers: Array.isArray(snapshot.peers) ? snapshot.peers : (Array.isArray(base.peers) ? base.peers : []),
        tasks: Array.isArray(snapshot.tasks) ? snapshot.tasks : (Array.isArray(base.tasks) ? base.tasks : []),
        bindings,
      }
    }

    /** First poll: every room starts "seen" at its lastSeq so old history never shows as unread. */
    function seedSeen(seen, rooms) {
      const next = { ...(seen && typeof seen === 'object' ? seen : {}) }
      for (const r of Array.isArray(rooms) ? rooms : []) {
        if (r && r.id && next[r.id] === undefined) next[r.id] = Number(r.lastSeq || 0)
      }
      return next
    }

    /** Seed the in-memory unread cursor from Host-persisted reads (falling back to lastSeq on first sight). */
    function seedSeenFromReads(seen, rooms, reads) {
      const next = { ...(seen && typeof seen === 'object' ? seen : {}) }
      const table = reads && typeof reads === 'object' ? reads : {}
      for (const r of Array.isArray(rooms) ? rooms : []) {
        if (!r || !r.id) continue
        if (next[r.id] !== undefined) continue
        const persisted = Number(table[r.id])
        next[r.id] = Number.isFinite(persisted) && persisted > 0 ? persisted : Number(r.lastSeq || 0)
      }
      return next
    }

    /** Highest-seq message of a room.messages page (pages may arrive unsorted or with limit). */
    function lastMessageOf(messages) {
      let last = null
      for (const m of Array.isArray(messages) ? messages : []) {
        if (!m) continue
        if (!last || Number(m.seq || 0) >= Number(last.seq || 0)) last = m
      }
      return last
    }

    /** One-line "sender: text" summary for the room list. */
    function messagePreview(msg, max = 64) {
      if (!msg) return ''
      const name = msg.sender?.name || msg.sender?.deviceId || ''
      const body = String(msg.text || '').replace(/\s+/g, ' ').trim()
      const line = name ? (body ? `${name}: ${body}` : name) : body
      const limit = Number.isFinite(max) && max > 0 ? max : 64
      return line.length > limit ? `${line.slice(0, limit)}…` : line
    }

    /** Time label: HH:MM today, M/D HH:MM for older messages. */
    function stampLabel(time, nowMs) {
      const d = new Date(time)
      if (Number.isNaN(d.getTime())) return ''
      const now = new Date(Number.isFinite(nowMs) ? nowMs : Date.now())
      const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
      const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
      return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`
    }

    /** Split tasks for the overview: awaiting confirmation, in flight, recently finished. */
    function panelTaskGroups(tasks, limit = 5) {
      const list = (Array.isArray(tasks) ? tasks : []).filter(t => t && t.id)
      const stamp = t => Number(t.finishedAt || t.startedAt || t.createdAt || 0)
      const byDesc = (a, b) => stamp(b) - stamp(a)
      return {
        pending: list.filter(t => t.status === 'awaiting-confirm').sort(byDesc),
        active: list.filter(t => t.status === 'queued' || t.status === 'running').sort(byDesc),
        recent: list.filter(t => !['awaiting-confirm', 'queued', 'running'].includes(t.status)).sort(byDesc).slice(0, Math.max(0, limit)),
      }
    }

    /** Device ids that currently have a queued/running task (used for the "executing" pill). */
    function busyDeviceIds(tasks) {
      const out = {}
      for (const t of Array.isArray(tasks) ? tasks : []) {
        if (!t || (t.status !== 'queued' && t.status !== 'running')) continue
        const id = t.toDeviceId
        if (!id) continue
        out[id] = (out[id] || 0) + 1
      }
      return out
    }

    /** A task can be confirmed/denied/cancelled locally only when it targets this device. */
    function taskIsLocal(task, selfId) {
      if (!task) return false
      return !task.toDeviceId || task.toDeviceId === selfId
    }

    /** Local session bound to a room: from the global bindings map, else the room's own binding table. */
    function boundSessionForRoom(room, bindings, selfId) {
      if (!room || !room.id) return null
      if (bindings && typeof bindings === 'object') {
        for (const [sessionId, b] of Object.entries(bindings)) {
          if (b && b.roomId === room.id) return sessionId
        }
      }
      const hit = (room.bindings || []).find(b => b && b.deviceId === selfId && b.sessionId)
      return hit ? hit.sessionId : null
    }

    /** uiWorkspace.openSession from the client root context, or null when the service is unavailable. */
    function openSessionAction(ctx) {
      try {
        const ui = ctx?.get?.('uiWorkspace') ?? ctx?.uiWorkspace
        return typeof ui?.openSession === 'function' ? ui.openSession.bind(ui) : null
      } catch { return null }
    }

    function timeLabel(t) {
      try {
        const d = new Date(t)
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
      } catch { return '' }
    }

    function statusLabel(t, s) {
      return t(`task.status.${s || 'queued'}`)
    }

    function TaskCard({ task, t, onConfirm, onDeny, onCancel, canAct = true, busy = false }) {
      const active = !['done', 'failed', 'cancelled', 'rejected'].includes(task.status)
      return h('div', { className: 'pluribus-task' },
        h('div', { className: 'pluribus-task-head' },
          h('span', null, task.instruction ? (task.instruction.length > 60 ? `${task.instruction.slice(0, 60)}…` : task.instruction) : t('task.unnamed')),
          h('span', { className: `pluribus-tag ${task.status}` }, statusLabel(t, task.status)),
        ),
        task.result?.text ? h('div', { className: 'pluribus-bubble' }, task.result.text) : null,
        task.error?.message ? h('div', { className: 'pluribus-muted' }, task.error.message) : null,
        canAct ? h('div', { style: { display: 'flex', gap: '6px', marginTop: '4px' } },
          task.status === 'awaiting-confirm' ? h('button', { className: 'pluribus-btn sm primary', disabled: busy, onClick: () => onConfirm(task.id) }, t('task.confirm')) : null,
          task.status === 'awaiting-confirm' ? h('button', { className: 'pluribus-btn sm', disabled: busy, onClick: () => onDeny(task.id) }, t('task.deny')) : null,
          active && task.status !== 'awaiting-confirm' ? h('button', { className: 'pluribus-btn sm', disabled: busy, onClick: () => onCancel(task.id) }, t('task.cancel')) : null,
        ) : null,
      )
    }

    function PluribusView(props) {
      const { sessionId, t, ctx } = props
      const [state, setState] = useState({ status: null, rooms: [], peers: [], tasks: [], binding: null, messages: [] })
      const [roomId, setRoomId] = useState(null)
      const [text, setText] = useState('')
      const [error, setError] = useState('')
      const [loading, setLoading] = useState(true)
      const [panel, setPanel] = useState(null) // null | 'new' | 'rename' | 'invite'
      const [draft, setDraft] = useState({ title: '', goal: '', members: [] })
      const [busy, setBusy] = useState(false)
      const listRef = useRef(null)
      const seenRef = useRef({}) // roomId -> last seq the user has seen

      const load = useCallback(async () => {
        try {
          const snap = await call(ctx, 'events.poll', {})
          for (const r of (snap && snap.rooms) || []) {
            if (r && r.id && seenRef.current[r.id] === undefined) {
              const persisted = Number(snap.reads?.[r.id])
              seenRef.current[r.id] = Number.isFinite(persisted) && persisted > 0 ? persisted : Number(r.lastSeq || 0)
            }
          }
          setState(prev => applySnapshot(prev, snap, sessionId))
          setError('')
        } catch (e) {
          setError(`${t('error')}: ${e?.message || e}`)
        } finally {
          setLoading(false)
        }
      }, [sessionId, t])

      useEffect(() => {
        let alive = true
        const tick = async () => {
          if (!alive) return
          await load()
          if (alive) timer = setTimeout(tick, 2000)
        }
        let timer = setTimeout(tick, 0)
        return () => { alive = false; clearTimeout(timer) }
      }, [load])

      // Keep a valid room selected: current choice, else the bound room, else the first room.
      useEffect(() => {
        const next = pickRoomId(state.rooms, state.binding?.roomId, roomId)
        if (next !== roomId) setRoomId(next)
      }, [state.binding, state.rooms, roomId])

      const room = state.rooms.find(r => r.id === roomId) || null

      // Load room messages when room changes
      useEffect(() => {
        if (!roomId) { setState(prev => ({ ...prev, messages: [] })); return }
        let alive = true
        const loadMessages = async () => {
          try {
            const page = await call(ctx, 'room.messages', { roomId, limit: 200 })
            if (!alive) return
            const messages = (page && page.messages) || []
            let lastSeen = 0
            for (const m of messages) lastSeen = Math.max(lastSeen, Number(m.seq || 0))
            // Never let a short page pull the seen cursor backwards (that would
            // show phantom unread for messages already anchored from lastSeq).
            const before = Number(seenRef.current[roomId] || 0)
            seenRef.current[roomId] = Math.max(before, lastSeen)
            if (lastSeen > before) {
              // Viewing the room marks its messages as read on the Host too.
              call(ctx, 'room.read', { roomId, seq: lastSeen }).catch(() => {})
            }
            setState(prev => ({ ...prev, messages }))
          } catch { /* keep previous */ }
        }
        loadMessages()
        const timer = setInterval(loadMessages, 2000)
        return () => { alive = false; clearInterval(timer) }
      }, [roomId])

      useEffect(() => {
        const el = listRef.current
        if (el) el.scrollTop = el.scrollHeight
      }, [(state.messages || []).length])

      const join = useCallback(async () => {
        try {
          const res = await call(ctx, 'room.join', { sessionId, roomId: room?.id || undefined })
          setError('')
          await load()
          if (res?.roomId) setRoomId(res.roomId)
        } catch (e) { setError(`${t('error')}: ${e?.message || e}`) }
      }, [sessionId, room, load, t])

      const send = useCallback(async () => {
        const body = text.trim()
        if (!body || !roomId) return
        try {
          await call(ctx, 'room.send', { roomId, text: body, sessionId, senderKind: 'human' })
          setText('')
          const page = await call(ctx, 'room.messages', { roomId, limit: 200 })
          setState(prev => ({ ...prev, messages: (page && page.messages) || [] }))
        } catch (e) { setError(`${t('error')}: ${e?.message || e}`) }
      }, [text, roomId, sessionId, t])

      const act = useCallback(async (method, payload) => {
        try { await call(ctx, method, payload); await load() } catch (e) { setError(`${t('error')}: ${e?.message || e}`) }
      }, [load, t])

      // ----- room management (rename / invite / new / unbind)
      const openNew = useCallback(() => {
        setDraft({ title: '', goal: '', members: [] })
        setError('')
        setPanel('new')
      }, [])

      const openRename = useCallback(() => {
        if (!room) return
        setDraft({ title: room.title || '', goal: room.goal || '', members: [] })
        setError('')
        setPanel('rename')
      }, [room])

      const openInvite = useCallback(() => {
        setDraft({ title: '', goal: '', members: [] })
        setError('')
        setPanel('invite')
      }, [])

      const unbind = useCallback(async () => {
        if (busy) return
        setBusy(true)
        try {
          await call(ctx, 'room.leave', { sessionId })
          setPanel(null)
          await load()
        } catch (e) { setError(`${t('error')}: ${e?.message || e}`) }
        finally { setBusy(false) }
      }, [busy, sessionId, load, t])

      const submitPanel = useCallback(async () => {
        if (busy || !panel) return
        if (panel === 'rename' && !draft.title.trim()) return
        if (panel === 'invite' && !(draft.members || []).length) return
        setBusy(true)
        try {
          if (panel === 'new') {
            const created = await call(ctx, 'rooms.create', {
              title: draft.title.trim() || undefined,
              goal: draft.goal.trim(),
              members: draft.members || [],
              boundSessionId: sessionId,
              boundSessionTitle: '',
            })
            if (created?.id) {
              seenRef.current[created.id] = Number(created.lastSeq || 0)
              // Refresh the snapshot BEFORE selecting the new room: selecting first lets
              // the pickRoomId effect (which sees the old rooms list) fall back to the
              // previous binding and undo the choice.
              await load()
              setRoomId(created.id)
            }
          } else if (panel === 'rename') {
            await call(ctx, 'room.rename', { roomId, title: draft.title.trim(), goal: draft.goal.trim() })
          } else {
            await call(ctx, 'room.invite', { roomId, deviceIds: draft.members || [] })
          }
          setPanel(null)
          await load()
        } catch (e) { setError(`${t('error')}: ${e?.message || e}`) }
        finally { setBusy(false) }
      }, [busy, panel, draft, roomId, sessionId, load, t])

      // tasks visible: those in this room or targeting this device
      const tasks = (state.tasks || []).filter(task => (task.roomId && task.roomId === roomId) || task.toDeviceId === state.status?.deviceId || task.status === 'awaiting-confirm')

      const sortedMessages = [...(state.messages || [])].sort((a, b) => (a.seq || 0) - (b.seq || 0))
      const unread = unreadCounts(state.rooms, seenRef.current)
      const busyMap = busyDeviceIds(state.tasks)
      const boundHere = Boolean(state.binding && state.binding.roomId === roomId)
      const lanLabels = lanEndpointLabels(state.status)
      const candidates = inviteCandidates(state.peers, panel === 'new' ? null : room, state.status?.deviceId)

      const renderNewRoomPanel = () => h('div', {
        className: 'pluribus-panel', role: 'group', 'aria-label': t('room.manage.new'),
        onKeyDown: e => { if (e.key === 'Escape') setPanel(null) },
      },
        h('label', { className: 'pluribus-field' },
          h('span', { className: 'pluribus-label' }, t('room.new.title')),
          h('input', {
            className: 'pluribus-input', value: draft.title, placeholder: t('room.new.titlePlaceholder'), autoFocus: true,
            onChange: e => setDraft(d => ({ ...d, title: e.target.value })),
            onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); submitPanel() } },
          }),
        ),
        h('label', { className: 'pluribus-field' },
          h('span', { className: 'pluribus-label' }, t('room.new.goal')),
          h('textarea', {
            className: 'pluribus-textarea pluribus-goal', rows: 2, value: draft.goal, placeholder: t('room.new.goalPlaceholder'),
            onChange: e => setDraft(d => ({ ...d, goal: e.target.value })),
          }),
        ),
        h('div', { className: 'pluribus-field' },
          h('span', { className: 'pluribus-label' }, t('room.new.members')),
          candidates.length === 0 ? h('div', { className: 'pluribus-muted' }, t('room.invite.empty'))
            : h('div', { className: 'pluribus-checks' }, candidates.map(p => h('label', { key: p.deviceId, className: 'pluribus-check' },
              h('input', {
                type: 'checkbox', checked: (draft.members || []).includes(p.deviceId),
                onChange: () => setDraft(d => ({ ...d, members: toggleId(d.members || [], p.deviceId) })),
              }),
              h('span', null, p.name || p.deviceId),
              p.transport === 'lan' ? h('span', { className: 'pluribus-tag lan' }, t('transport.lan')) : null,
              p.transport === 'relay' ? h('span', { className: 'pluribus-tag relay' }, t('transport.relay')) : null,
            ))),
        ),
        h('div', { className: 'pluribus-panel-actions' },
          h('button', { className: 'pluribus-btn sm primary', disabled: busy, onClick: submitPanel }, t('room.new.submit')),
          h('button', { className: 'pluribus-btn sm', onClick: () => setPanel(null) }, t('room.cancel')),
        ),
      )

      const renderPanel = () => {
        if (!panel) return null
        if (panel === 'new') return renderNewRoomPanel()
        return h('div', {
          className: 'pluribus-panel', role: 'group',
          'aria-label': panel === 'rename' ? t('room.manage.rename') : t('room.manage.invite'),
          onKeyDown: e => { if (e.key === 'Escape') setPanel(null) },
        },
          panel === 'rename' ? h('label', { className: 'pluribus-field' },
            h('span', { className: 'pluribus-label' }, t('room.new.title')),
            h('input', {
              className: 'pluribus-input', value: draft.title, placeholder: t('room.new.titlePlaceholder'), autoFocus: true,
              onChange: e => setDraft(d => ({ ...d, title: e.target.value })),
              onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); submitPanel() } },
            }),
          ) : null,
          panel === 'rename' ? h('label', { className: 'pluribus-field' },
            h('span', { className: 'pluribus-label' }, t('room.new.goal')),
            h('textarea', {
              className: 'pluribus-textarea pluribus-goal', rows: 2, value: draft.goal, placeholder: t('room.new.goalPlaceholder'),
              onChange: e => setDraft(d => ({ ...d, goal: e.target.value })),
            }),
          ) : null,
          panel === 'invite' ? h('div', { className: 'pluribus-field' },
            h('span', { className: 'pluribus-label' }, t('room.invite.title')),
            candidates.length === 0 ? h('div', { className: 'pluribus-muted' }, t('room.invite.empty'))
              : h('div', { className: 'pluribus-checks' }, candidates.map(p => h('label', { key: p.deviceId, className: 'pluribus-check' },
                h('input', {
                  type: 'checkbox', checked: (draft.members || []).includes(p.deviceId),
                  onChange: () => setDraft(d => ({ ...d, members: toggleId(d.members || [], p.deviceId) })),
                }),
                h('span', null, p.name || p.deviceId),
                p.transport === 'lan' ? h('span', { className: 'pluribus-tag lan' }, t('transport.lan')) : null,
                p.transport === 'relay' ? h('span', { className: 'pluribus-tag relay' }, t('transport.relay')) : null,
              ))),
          ) : null,
          h('div', { className: 'pluribus-panel-actions' },
            h('button', {
              className: 'pluribus-btn sm primary',
              disabled: busy || (panel === 'rename' && !draft.title.trim()) || (panel === 'invite' && !(draft.members || []).length),
              onClick: submitPanel,
            }, panel === 'rename' ? t('room.rename.submit') : t('room.invite.submit')),
            h('button', { className: 'pluribus-btn sm', onClick: () => setPanel(null) }, t('room.cancel')),
          ),
        )
      }

      if (!roomId && !loading) {
        return h('div', { className: 'pluribus-root' },
          h('style', null, css),
          h('div', { className: 'pluribus-empty' },
            h('div', { style: { fontWeight: 600, fontSize: '15px' } }, t('empty.title')),
            h('div', null, t('empty.hint')),
            panel === 'new' ? renderNewRoomPanel() : h('button', { className: 'pluribus-btn primary', onClick: openNew }, t('empty.create')),
            state.rooms.length > 0 ? h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', justifyContent: 'center' } },
              state.rooms.map(r => h('button', { key: r.id, className: 'pluribus-btn', onClick: async () => {
                try { await call(ctx, 'room.join', { sessionId, roomId: r.id }); await load(); setRoomId(r.id) } catch (e) { setError(String(e?.message || e)) }
              } }, `${t('empty.pickRoom')}: ${r.title}`)),
            ) : null,
            error ? h('div', { className: 'pluribus-muted' }, error) : null,
          ),
        )
      }

      return h('div', { className: 'pluribus-root' },
        h('style', null, css),
        h('div', { className: 'pluribus-top' },
          h('div', { className: 'pluribus-title' }, room ? room.title : t('view.pluribus')),
          h('select', {
            className: 'pluribus-select', value: roomId || '', onChange: e => setRoomId(e.target.value || null),
            title: t('room.switch'), 'aria-label': t('room.switch'),
          }, state.rooms.map(r => {
            const n = roomId === r.id ? 0 : (unread[r.id] || 0)
            return h('option', { key: r.id, value: r.id }, n > 0 ? `${r.title} · ${t('room.unread', { count: n })}` : r.title)
          })),
          !boundHere && room ? h('button', { className: 'pluribus-btn sm primary', onClick: join, disabled: busy }, t('header.join')) : null,
          boundHere ? h('span', { className: 'pluribus-tag done' }, t('room.bound')) : null,
          state.binding ? h('button', { className: 'pluribus-btn sm', onClick: unbind, disabled: busy, title: t('menu.unbind') }, t('room.unbind')) : null,
          h('button', { className: 'pluribus-btn sm', onClick: () => (panel === 'new' ? setPanel(null) : openNew()), title: t('room.manage.new') }, t('room.manage.new')),
          room ? h('button', { className: 'pluribus-btn sm', onClick: () => (panel === 'rename' ? setPanel(null) : openRename()), title: t('room.manage.rename') }, t('room.manage.rename')) : null,
          room ? h('button', { className: 'pluribus-btn sm', onClick: () => (panel === 'invite' ? setPanel(null) : openInvite()), title: t('room.manage.invite') }, t('room.manage.invite')) : null,
          error ? h('span', { className: 'pluribus-muted' }, error) : null,
        ),
        renderPanel(),
        h('div', { className: 'pluribus-body' },
          h('div', { className: 'pluribus-main' },
            h('div', { className: 'pluribus-list', ref: listRef },
              sortedMessages.length === 0 ? h('div', { className: 'pluribus-empty' }, t('message.empty')) : null,
              sortedMessages.map(msg => {
                const self = msg.sender?.deviceId === state.status?.deviceId
                const system = msg.kind === 'system'
                const agent = msg.sender?.kind === 'agent'
                return h('div', { key: msg.id, className: `pluribus-msg ${self ? 'self' : ''} ${system ? 'system' : ''} ${agent ? 'agent' : ''}` },
                  h('div', { className: 'pluribus-meta' },
                    h('span', null, msg.sender?.name || msg.sender?.deviceId || '?'),
                    msg.sender?.kind === 'agent' ? h('span', { className: 'pluribus-tag' }, t('message.agent')) : null,
                    msg.kind === 'snapshot' ? h('span', { className: 'pluribus-tag' }, t('message.snapshot')) : null,
                    msg.transport === 'lan' ? h('span', { className: 'pluribus-tag lan' }, t('transport.lan')) : null,
                    msg.transport === 'relay' ? h('span', { className: 'pluribus-tag relay' }, t('transport.relay')) : null,
                    h('span', null, timeLabel(msg.time)),
                  ),
                  h('div', { className: 'pluribus-bubble' }, msg.text || ''),
                )
              }),
              tasks.map(task => h(TaskCard, {
                key: task.id, task, t,
                canAct: taskIsLocal(task, state.status?.deviceId),
                onConfirm: id => act('task.confirm', { taskId: id }),
                onDeny: id => act('task.deny', { taskId: id }),
                onCancel: id => act('task.cancel', { taskId: id }),
              })),
            ),
            room ? h('div', { className: 'pluribus-composer' },
              h('textarea', {
                className: 'pluribus-textarea', value: text, placeholder: t('input.placeholder'),
                onChange: e => setText(e.target.value),
                onKeyDown: e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() } },
              }),
              h('button', { className: 'pluribus-btn primary', disabled: !text.trim(), onClick: send }, t('input.send')),
            ) : null,
          ),
          h('div', { className: 'pluribus-side' },
            h('div', null,
              h('div', { className: 'pluribus-section-title' }, `${t('room.members')} · ${t('room.online')}`),
              state.peers.map(p => h('div', { key: p.deviceId, className: 'pluribus-row' },
                h('span', { className: 'pluribus-dot on' }),
                h('span', null, p.name || p.deviceId),
                busyMap[p.deviceId] ? h('span', { className: 'pluribus-tag running' }, t('task.status.running')) : null,
                p.transport === 'lan' ? h('span', { className: 'pluribus-tag lan' }, t('transport.lan')) : null,
                p.transport === 'relay' ? h('span', { className: 'pluribus-tag relay' }, t('transport.relay')) : null,
                p.transport && p.transport !== 'lan' && p.transport !== 'relay' ? h('span', { className: 'pluribus-tag' }, t('transport.unknown')) : null,
                p.deviceId === state.status?.deviceId ? h('span', { className: 'pluribus-tag' }, t('message.self')) : null,
              )),
              (room?.members || []).filter(m => m.deviceId !== state.status?.deviceId && !state.peers.some(p => p.deviceId === m.deviceId))
                .map(m => h('div', { key: m.deviceId, className: 'pluribus-row' },
                  h('span', { className: 'pluribus-dot' }),
                  h('span', null, m.name || m.deviceId),
                  h('span', { className: 'pluribus-tag' }, t('room.offline')),
                  m.lastTransport === 'lan' ? h('span', { className: 'pluribus-tag lan' }, t('transport.lan')) : null,
                  m.lastTransport === 'relay' ? h('span', { className: 'pluribus-tag relay' }, t('transport.relay')) : null,
                )),
              busyMap[state.status?.deviceId] ? h('div', { key: '__self-busy', className: 'pluribus-row' },
                h('span', { className: 'pluribus-dot on' }),
                h('span', null, state.status?.deviceName || t('transport.self')),
                h('span', { className: 'pluribus-tag running' }, t('task.status.running')),
              ) : null,
              state.peers.length === 0 && !(room?.members || []).length ? h('div', { className: 'pluribus-muted' }, t('status.peers') + ': 0') : null,
            ),
            h('div', null,
              h('div', { className: 'pluribus-section-title' }, t('lan.title')),
              lanLabels.length > 0
                ? lanLabels.map(label => h('div', { key: label, className: 'pluribus-row pluribus-lan-addr' },
                  h('code', { className: 'pluribus-code', title: t('lan.hint') }, label)))
                : h('div', { className: 'pluribus-muted' }, state.status?.lanReady ? t('lan.none') : t('lan.notReady')),
              h('div', { className: 'pluribus-row' },
                h('span', { className: `pluribus-dot ${state.status?.lanReady ? 'on' : ''}` }),
                h('span', null, `${t('lan.status')}: ${state.status?.lanReady ? t('lan.ready') : t('lan.notReady')}`),
              ),
              state.status?.lanError ? h('div', { className: 'pluribus-muted pluribus-lan-error', role: 'status' },
                `${t('lan.error')}: ${state.status.lanError.code || ''} ${state.status.lanError.message || ''}`.trim()) : null,
              h('div', { className: 'pluribus-muted' }, t('lan.hint')),
              h(LanPairBox, { ctx, t, status: state.status }),
            ),
            h('div', null,
              h('div', { className: 'pluribus-section-title' }, t('settings.title')),
              h('div', { className: 'pluribus-row' }, t('settings.name')),
              h('input', {
                className: 'pluribus-textarea', style: { minHeight: '28px', padding: '4px 8px' },
                value: state.status?.deviceName || '',
                onChange: e => setState(prev => ({ ...prev, status: { ...prev.status, deviceName: e.target.value } })),
                onBlur: e => act('device.updateCard', { name: e.target.value }),
              }),
              h('div', { className: 'pluribus-row' }, t('settings.policy')),
              h('select', {
                className: 'pluribus-select', style: { maxWidth: '100%' },
                value: state.status?.settings?.dispatchPolicy || 'confirm',
                'aria-label': t('settings.policy'),
                onChange: e => act('settings.set', { dispatchPolicy: e.target.value }),
              },
                ['confirm', 'auto', 'off'].map(v => h('option', { key: v, value: v }, t(`settings.policy.${v}`))),
              ),
              h('div', { className: 'pluribus-muted' }, t('settings.policy.hint')),
              h('div', { className: 'pluribus-row' },
                h('button', {
                  type: 'button', role: 'switch', 'aria-checked': Boolean(state.status?.settings?.passiveMerge),
                  className: 'pluribus-switch' + (state.status?.settings?.passiveMerge ? ' on' : ''),
                  'aria-label': t('settings.passive'),
                  onClick: () => act('settings.set', { passiveMerge: !state.status?.settings?.passiveMerge }),
                }, h('span', { className: 'pluribus-switch-knob' })),
                h('span', null, t('settings.passive')),
              ),
              h('div', { className: 'pluribus-muted' }, t('settings.passive.hint')),
              h('div', { className: 'pluribus-row' }, t('settings.limit')),
              h('input', {
                className: 'pluribus-input', type: 'number', min: 1, max: 200, step: 1,
                value: state.status?.settings?.mergeLimit ?? 20,
                'aria-label': t('settings.limit'),
                onChange: e => {
                  const n = Number(e.target.value)
                  if (Number.isFinite(n) && n >= 1 && n <= 200) act('settings.set', { mergeLimit: n })
                },
              }),
              h('div', { className: 'pluribus-muted' }, t('settings.limit.hint')),
              h('div', { className: 'pluribus-row' },
                h('span', { className: `pluribus-dot ${state.status?.relayReady ? 'on' : ''}` }),
                h('span', null, `${t('settings.relay')}: ${state.status?.relayReady ? t('settings.relayReady') : t('settings.relayDown')}`),
              ),
              h('div', { className: 'pluribus-muted' }, `${state.status?.deviceId || ''}`),
            ),
          ),
        ),
      )
    }

    /** LAN pairing: show a one-time code and dial a peer address + code. */
    function LanPairBox({ ctx, t, status }) {
      const [code, setCode] = useState('')
      const [addr, setAddr] = useState('')
      const [msg, setMsg] = useState('')
      const [busy, setBusy] = useState(false)

      const gen = useCallback(async () => {
        if (busy) return
        setBusy(true)
        try {
          const r = await call(ctx, 'lan.pairCode', {})
          setCode(String(r?.code || ''))
          setMsg('')
        } catch (e) { setMsg(`${t('error')}: ${e?.message || e}`) }
        finally { setBusy(false) }
      }, [busy, ctx, t])

      const connect = useCallback(async () => {
        const raw = addr.trim()
        const i = raw.lastIndexOf(':')
        const host = i > 0 ? raw.slice(0, i) : raw
        const port = i > 0 ? Number(raw.slice(i + 1)) : NaN
        if (!host || !Number.isFinite(port)) { setMsg(t('lan.pair.bad')); return }
        if (busy) return
        setBusy(true)
        try {
          await call(ctx, 'lan.pair', { host, port, code: code.trim() })
          setMsg('')
        } catch (e) { setMsg(`${t('error')}: ${e?.message || e}`) }
        finally { setBusy(false) }
      }, [addr, code, busy, ctx, t])

      if (!status?.lanReady) return null
      return h('div', { className: 'pluribus-pair' },
        h('div', { className: 'pluribus-section-title' }, t('lan.pair.title')),
        h('div', { className: 'pluribus-row' },
          h('button', { type: 'button', className: 'pluribus-btn sm', onClick: gen, disabled: busy }, t('lan.pair.new')),
          code ? h('code', { className: 'pluribus-code pluribus-pair-code', title: t('lan.pair.codeReady') }, code) : null,
        ),
        code ? h('div', { className: 'pluribus-muted' }, t('lan.pair.codeReady')) : null,
        code ? h('div', { className: 'pluribus-muted' }, t('lan.pair.expires', { minutes: Math.max(1, Math.ceil(Number(status?.lanPairExpiresIn || 600) / 60)) })) : null,
        h('div', { className: 'pluribus-row' },
          h('input', {
            className: 'pluribus-input', value: addr, placeholder: t('lan.pair.addr'), 'aria-label': t('lan.pair.addr'),
            onChange: e => setAddr(e.target.value),
            onKeyDown: e => { if (e.key === 'Enter') connect() },
          }),
          h('button', { type: 'button', className: 'pluribus-btn sm', onClick: connect, disabled: busy || !addr.trim() }, t('lan.pair.connect')),
        ),
        h('div', { className: 'pluribus-muted' }, msg || t('lan.pair.hint')),
      )
    }

    function JoinButton(props) {
      const { sessionId, t, ctx } = props
      const [state, setState] = useState('idle') // 'idle' | 'busy'
      const [binding, setBinding] = useState(null)
      const [rooms, setRooms] = useState([])
      const [open, setOpen] = useState(false)
      const [error, setError] = useState('')

      const refresh = useCallback(async (withRooms = true) => {
        try {
          const nextBinding = await call(ctx, 'binding.get', { sessionId })
          setBinding(prev => (sameBinding(prev, nextBinding) ? prev : (nextBinding || null)))
          if (withRooms) {
            const nextRooms = await call(ctx, 'rooms.list', {})
            if (Array.isArray(nextRooms)) setRooms(prev => (JSON.stringify(prev) === JSON.stringify(nextRooms) ? prev : nextRooms))
          }
        } catch { /* header stays usable; the menu retries on open */ }
      }, [sessionId])

      useEffect(() => {
        let alive = true
        const tick = async (withRooms) => { if (alive) await refresh(withRooms) }
        tick(true)
        const timer = setInterval(() => { tick(false) }, 3000)
        return () => { alive = false; clearInterval(timer) }
      }, [refresh])

      const toggleMenu = useCallback(async () => {
        if (state === 'busy') return
        if (open) { setOpen(false); return }
        setOpen(true)
        setError('')
        await refresh(true)
      }, [open, state, refresh])

      const bindTo = useCallback(async (roomId) => {
        if (state === 'busy') return
        setState('busy')
        setError('')
        try {
          await call(ctx, 'room.join', roomId ? { sessionId, roomId } : { sessionId })
          await refresh()
          setOpen(false)
        } catch (e) { setError(`${t('error')}: ${e?.message || e}`) }
        finally { setState('idle') }
      }, [state, sessionId, refresh, t])

      const unbind = useCallback(async () => {
        if (state === 'busy') return
        setState('busy')
        setError('')
        try {
          await call(ctx, 'room.leave', { sessionId })
          await refresh()
          setOpen(false)
        } catch (e) { setError(`${t('error')}: ${e?.message || e}`) }
        finally { setState('idle') }
      }, [state, sessionId, refresh, t])

      const joined = Boolean(binding)
      const currentRoom = binding ? rooms.find(r => r.id === binding.roomId) : null
      const items = joinMenuItems(rooms, binding?.roomId)
      const label = joined
        ? (currentRoom?.title ? `${t('header.joined')} · ${currentRoom.title}` : t('header.joined'))
        : (state === 'busy' ? '…' : t('header.join'))

      return h('div', {
        className: 'pluribus-pop',
        onKeyDown: e => { if (e.key === 'Escape') { setOpen(false); e.stopPropagation?.() } },
      },
        // The session header renders this utility in isolation (no Pluribus tab/page
        // is mounted), so its styles must travel with the component itself.
        h('style', null, css),
        h('button', {
          className: 'pluribus-header-btn', type: 'button', onClick: toggleMenu, title: t('header.join'),
          disabled: state === 'busy', 'aria-haspopup': 'menu', 'aria-expanded': open, 'aria-busy': state === 'busy',
        },
          h('span', { className: 'pluribus-header-btn-label' }, label),
          h('svg', {
            className: 'pluribus-header-caret', width: 10, height: 10, viewBox: '0 0 10 10', fill: 'none',
            xmlns: 'http://www.w3.org/2000/svg', 'aria-hidden': 'true', focusable: 'false',
          }, h('path', { d: 'M2.2 4 5 6.8 7.8 4', stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round' })),
        ),
        open ? h('div', { className: 'pluribus-backdrop', 'aria-hidden': 'true', onClick: () => setOpen(false) }) : null,
        open ? h('div', { className: 'pluribus-menu', role: 'menu', 'aria-label': t('menu.rooms') },
          h('div', { className: 'pluribus-menu-title' }, t('menu.rooms')),
          items.length > 0
            ? items.map(item => h('button', {
              key: item.id, type: 'button', role: 'menuitemradio', 'aria-checked': item.current,
              className: `pluribus-menu-item${item.current ? ' active' : ''}`,
              onClick: () => bindTo(item.id),
            },
              h('span', { className: 'pluribus-menu-item-title' }, item.title),
              item.current ? h('span', { className: 'pluribus-menu-check', 'aria-hidden': 'true' }, '✓') : null,
            ))
            : h('div', { className: 'pluribus-menu-empty pluribus-muted' }, t('menu.noRooms')),
          h('div', { className: 'pluribus-menu-sep' }),
          h('button', { key: '__new', type: 'button', role: 'menuitem', className: 'pluribus-menu-item', onClick: () => bindTo(null) }, t('menu.newRoom')),
          joined ? h('button', { key: '__unbind', type: 'button', role: 'menuitem', className: 'pluribus-menu-item', onClick: unbind }, t('menu.unbind')) : null,
          error ? h('div', { className: 'pluribus-menu-empty pluribus-muted' }, error) : null,
        ) : null,
      )
    }

    // ================================================================ global panel (sidebar.panellist + main)

    /** Sidebar entry glyph: two linked device outlines, drawn inline so no icon package is needed. */
    function PluribusPanelIcon({ size }) {
      const px = typeof size === 'number' && size > 0 ? size : 16
      return h('svg', {
        width: px, height: px, viewBox: '0 0 16 16', fill: 'none', xmlns: 'http://www.w3.org/2000/svg',
        'aria-hidden': 'true',
      },
        h('rect', { x: 1.6, y: 2.6, width: 9.2, height: 6.8, rx: 1.4, stroke: 'currentColor', strokeWidth: 1.25 }),
        h('path', { d: 'M4.2 11.9h4.4M6.4 9.4v2.5', stroke: 'currentColor', strokeWidth: 1.25, strokeLinecap: 'round' }),
        h('rect', { x: 10.1, y: 7.6, width: 4.3, height: 6, rx: 1.2, stroke: 'currentColor', strokeWidth: 1.25 }),
        h('circle', { cx: 5.1, cy: 6, r: 0.9, fill: 'currentColor' }),
      )
    }

    /**
     * Root-scoped overview page (main key `pluribus`, opened from the sidebar row).
     * Read-only except task actions: devices, relay/LAN state, rooms with last
     * message preview + unread, and confirm/deny/cancel on local tasks.
     */
    function PluribusPanel(props) {
      const { t, ctx } = props
      const [state, setState] = useState({ status: null, rooms: [], peers: [], tasks: [], bindings: {}, previews: {} })
      const [error, setError] = useState('')
      const [loading, setLoading] = useState(true)
      const [busy, setBusy] = useState(false)
      const [refreshing, setRefreshing] = useState(false)
      const [, bumpSeen] = useState(0)
      const seenRef = useRef({})          // roomId -> lastSeq the user has seen
      const previewSeqRef = useRef({})    // roomId -> lastSeq whose preview has been fetched
      const previewsRef = useRef({})      // roomId -> { seq, message }

      const load = useCallback(async () => {
        try {
          const snap = await call(ctx, 'events.poll', {})
          const next = applyPanelSnapshot(null, snap)
          seenRef.current = seedSeenFromReads(seenRef.current, next.rooms, snap.reads)
          // Fetch a one-line preview only when a room's lastSeq moved (or it is new).
          const jobs = []
          for (const r of next.rooms) {
            if (!r || !r.id) continue
            const seq = Number(r.lastSeq || 0)
            if (previewSeqRef.current[r.id] === seq) continue
            jobs.push(call(ctx, 'room.messages', { roomId: r.id, limit: 1 }).then((page) => {
              const last = lastMessageOf(page && page.messages)
              previewsRef.current = { ...previewsRef.current, [r.id]: { seq, message: last || null } }
              previewSeqRef.current = { ...previewSeqRef.current, [r.id]: seq }
            }).catch(() => { /* preview is optional; the room row still renders */ }))
          }
          if (jobs.length > 0) await Promise.all(jobs)
          setState(prev => ({ ...applyPanelSnapshot(prev, snap), previews: { ...previewsRef.current } }))
          setError('')
        } catch (e) {
          setError(`${t('error')}: ${e?.message || e}`)
        } finally {
          setLoading(false)
        }
      }, [t])

      useEffect(() => {
        let alive = true
        const tick = async () => {
          if (!alive) return
          await load()
          if (alive) timer = setTimeout(tick, 2000)
        }
        let timer = setTimeout(tick, 0)
        return () => { alive = false; clearTimeout(timer) }
      }, [load])

      const refresh = useCallback(async () => {
        if (refreshing) return
        setRefreshing(true)
        try { await load() } finally { setRefreshing(false) }
      }, [refreshing, load])

      const act = useCallback(async (method, payload) => {
        if (busy) return
        setBusy(true)
        try { await call(ctx, method, payload); await load() }
        catch (e) { setError(`${t('error')}: ${e?.message || e}`) }
        finally { setBusy(false) }
      }, [busy, load, t])

      const markRead = useCallback((room) => {
        if (!room?.id) return
        seenRef.current = { ...seenRef.current, [room.id]: Number(room.lastSeq || 0) }
        bumpSeen(v => v + 1)
        call(ctx, 'room.read', { roomId: room.id, seq: Number(room.lastSeq || 0) }).catch(() => {})
      }, [ctx])

      const status = state.status
      const selfId = status?.deviceId
      const lanLabels = lanEndpointLabels(status)
      const unread = unreadCounts(state.rooms, seenRef.current)
      const groups = panelTaskGroups(state.tasks, 6)
      const open = openSessionAction(ctx)
      const openSession = (sessionId) => {
        if (!open || !sessionId) return
        try { open(sessionId) } catch (e) { setError(`${t('error')}: ${e?.message || e}`) }
      }

      const renderDevices = () => h('div', { className: 'pluribus-global-card' },
        h('div', { className: 'pluribus-global-cardhead' },
          h('div', { className: 'pluribus-global-cardtitle' }, t('global.device')),
        ),
        h('div', { className: 'pluribus-global-kv' },
          h('span', { className: 'pluribus-global-key' }, t('settings.name')),
          h('span', null, status?.deviceName || '—'),
        ),
        h('div', { className: 'pluribus-global-kv' },
          h('span', { className: 'pluribus-global-key' }, t('global.deviceId')),
          h('code', { className: 'pluribus-code' }, status?.deviceId || '—'),
        ),
        h('div', { className: 'pluribus-global-kv' },
          h('span', { className: `pluribus-dot ${status?.relayReady ? 'on' : ''}` }),
          h('span', null, `${t('settings.relay')}: ${status?.relayReady ? t('settings.relayReady') : t('settings.relayDown')}`),
          status?.relayUrl ? h('span', { className: 'pluribus-muted' }, status.relayUrl) : null,
        ),
        h('div', { className: 'pluribus-global-kv' },
          h('span', { className: `pluribus-dot ${status?.lanReady ? 'on' : ''}` }),
          h('span', null, `${t('lan.status')}: ${status?.lanReady ? t('lan.ready') : t('lan.notReady')}`),
        ),
        status?.lanError ? h('div', { className: 'pluribus-global-kv pluribus-muted', role: 'status' },
          `${t('lan.error')}: ${status.lanError.code || ''} ${status.lanError.message || ''}`.trim()) : null,
        h('div', { className: 'pluribus-global-kv' },
          h('span', { className: 'pluribus-global-key' }, t('lan.title')),
          lanLabels.length > 0
            ? h('span', { className: 'pluribus-global-addrs' }, lanLabels.map(label => h('code', { key: label, className: 'pluribus-code', title: t('lan.hint') }, label)))
            : h('span', { className: 'pluribus-muted' }, status?.lanReady ? t('lan.none') : t('lan.notReady')),
        ),
        h('div', { className: 'pluribus-muted pluribus-global-hint' }, t('lan.hint')),
        h('div', { className: 'pluribus-global-subhead' }, `${t('global.devices')} · ${(state.peers || []).length + 1}`),
        h('div', { className: 'pluribus-global-device' },
          h('span', { className: 'pluribus-dot on' }),
          h('span', { className: 'pluribus-global-devicename' }, status?.deviceName || status?.deviceId || '—'),
          h('span', { className: 'pluribus-tag' }, t('transport.self')),
        ),
        (state.peers || []).map(p => h('div', { key: p.deviceId || p.name, className: 'pluribus-global-device' },
          h('span', { className: 'pluribus-dot on' }),
          h('span', { className: 'pluribus-global-devicename' }, p.name || p.deviceId || '?'),
          p.transport === 'lan' ? h('span', { className: 'pluribus-tag lan' }, t('transport.lan')) : null,
          p.transport === 'relay' ? h('span', { className: 'pluribus-tag relay' }, t('transport.relay')) : null,
          p.transport !== 'lan' && p.transport !== 'relay' ? h('span', { className: 'pluribus-tag' }, t('transport.unknown')) : null,
        )),
        (state.peers || []).length === 0 ? h('div', { className: 'pluribus-global-empty' }, t('global.noPeers')) : null,
      )

      const renderRooms = () => h('div', { className: 'pluribus-global-card' },
        h('div', { className: 'pluribus-global-cardhead' },
          h('div', { className: 'pluribus-global-cardtitle' }, t('global.rooms'), h('span', { className: 'pluribus-global-count' }, `· ${(state.rooms || []).length}`)),
        ),
        (state.rooms || []).length === 0
          ? h('div', { className: 'pluribus-global-empty' }, t('global.noRooms'))
          : state.rooms.map(r => {
            const preview = state.previews?.[r.id]?.message || null
            const n = unread[r.id] || 0
            const sessionId = boundSessionForRoom(r, state.bindings, selfId)
            return h('div', { key: r.id, className: 'pluribus-global-room' },
              h('div', { className: 'pluribus-global-roomhead' },
                h('span', { className: 'pluribus-global-roomtitle', title: r.title || r.id }, r.title || r.id),
                n > 0 ? h('span', { className: 'pluribus-tag unread' }, `${n} · ${t('room.unread', { count: n })}`) : null,
                h('span', { className: 'pluribus-muted' }, t('global.members', { count: (r.members || []).length })),
              ),
              r.goal ? h('div', { className: 'pluribus-muted' }, r.goal) : null,
              h('div', { className: 'pluribus-global-last' },
                preview
                  ? h('span', { className: 'pluribus-global-lasttext', title: preview.text || '' }, messagePreview(preview, 72))
                  : h('span', { className: 'pluribus-muted' }, t('message.empty')),
                preview?.time ? h('span', { className: 'pluribus-muted' }, stampLabel(preview.time)) : null,
              ),
              h('div', { className: 'pluribus-global-roommeta' },
                h('span', null, t('global.lastSeq', { seq: r.lastSeq ?? 0 })),
                h('span', null, '·'),
                sessionId
                  ? (open
                    ? h('button', { type: 'button', className: 'pluribus-global-link', onClick: () => openSession(sessionId) }, t('global.open'))
                    : h('span', { className: 'pluribus-muted' }, sessionId))
                  : h('span', { className: 'pluribus-muted' }, t('global.unbound')),
                n > 0 ? h('button', { type: 'button', className: 'pluribus-global-link', onClick: () => markRead(r) }, t('global.markRead')) : null,
              ),
            )
          }),
      )

      const renderTaskGroup = (label, list, mode) => {
        if (!list || list.length === 0) return null
        return h('div', { className: 'pluribus-global-tasks' },
          h('div', { className: 'pluribus-global-subhead' }, `${label} · ${list.length}`),
          list.map(task => {
            const local = taskIsLocal(task, selfId)
            const from = task.fromDeviceId && task.fromDeviceId !== selfId ? t('global.from', { name: task.fromDeviceId }) : ''
            const mine = task.toDeviceId && task.toDeviceId === selfId ? t('global.forMe') : ''
            const showMeta = Boolean(mine || from || !local || task.createdAt)
            return h('div', { key: task.id, className: 'pluribus-global-task' },
              showMeta ? h('div', { className: 'pluribus-global-taskmeta' },
                mine ? h('span', { className: 'pluribus-tag' }, mine) : null,
                from ? h('span', null, from) : null,
                !local ? h('span', null, task.toDeviceId || '') : null,
                task.createdAt ? h('span', null, stampLabel(task.createdAt)) : null,
              ) : null,
              h(TaskCard, {
                task, t, busy,
                canAct: local && mode !== 'recent',
                onConfirm: id => act('task.confirm', { taskId: id }),
                onDeny: id => act('task.deny', { taskId: id }),
                onCancel: id => act('task.cancel', { taskId: id }),
              }),
            )
          }),
        )
      }

      const renderTasks = () => h('div', { className: 'pluribus-global-card' },
        h('div', { className: 'pluribus-global-cardhead' },
          h('div', { className: 'pluribus-global-cardtitle' }, t('global.tasks'), h('span', { className: 'pluribus-global-count' }, `· ${(state.tasks || []).length}`)),
        ),
        renderTaskGroup(t('task.pending'), groups.pending, 'pending'),
        renderTaskGroup(t('global.active'), groups.active, 'active'),
        renderTaskGroup(t('global.recent'), groups.recent, 'recent'),
        (state.tasks || []).length === 0 ? h('div', { className: 'pluribus-global-empty' }, t('global.noTasks')) : null,
      )

      return h('div', { className: 'pluribus-global' },
        h('style', null, css),
        h('div', { className: 'pluribus-global-inner' },
          h('div', { className: 'pluribus-global-head' },
            h('div', null,
              h('h1', { className: 'pluribus-global-title' }, t('view.pluribus')),
              h('p', { className: 'pluribus-global-sub' }, t('global.subtitle')),
            ),
            h('div', { className: 'pluribus-global-actions' },
              h('span', { className: 'pluribus-muted' }, t('global.autoRefresh')),
              h('button', { type: 'button', className: 'pluribus-btn sm', onClick: refresh, disabled: refreshing }, refreshing ? '…' : t('global.refresh')),
            ),
          ),
          error ? h('div', { className: 'pluribus-global-error', role: 'alert' }, error) : null,
          !status && loading
            ? h('div', { className: 'pluribus-global-empty' }, t('loading'))
            : h('div', { className: 'pluribus-global-grid' },
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: '16px', minWidth: 0 } }, renderDevices()),
              h('div', { style: { display: 'flex', flexDirection: 'column', gap: '16px', minWidth: 0 } }, renderRooms(), renderTasks()),
            ),
        ),
      )
    }

    return {
      inject: ['slots', 'connection', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'pluribus: dictionaries')
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view', id: 'pluribus', order: 20, locale: NS,
          label: () => t('view.pluribus'),
          inject: () => ({ ctx }),
        }, PluribusView))
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities', id: 'pluribus-join', order: 50, locale: NS,
          inject: () => ({ ctx }),
        }, JoinButton))
        // Root-scoped overview: the sidebar row (#pluribus) opens the `main` panel whose key is the same id.
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'pluribus', locale: NS,
          inject: () => ({ ctx }),
        }, PluribusPanel))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'pluribus', order: 30,
          label: () => t('view.pluribus'),
        }, PluribusPanelIcon))
      },
      // Pure helpers exposed for tests/client*.test.mjs; the plugin loader ignores unknown exports.
      __test: {
        dicts: { zh, en },
        inviteCandidates, lanEndpointLabels, unreadCounts, pickRoomId, toggleId,
        joinMenuItems, applySnapshot, sameBinding, timeLabel, css,
        applyPanelSnapshot, seedSeen, seedSeenFromReads, lastMessageOf, messagePreview, stampLabel,
        panelTaskGroups, taskIsLocal, boundSessionForRoom, openSessionAction, busyDeviceIds,
      },
    }
  },
})
