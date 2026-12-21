/**
 * DSH Go native panel registration.
 *
 * The `dshGo` manifest in package.json declares the capsule/strip/panel slots.
 * When the host has a dsh-go bridge (ctx.dshGo), this registers a *dynamic*
 * panel for id `xdev` that wins over the static views/xdev.json fallback.
 * On hosts without the bridge nothing happens (ctx.inject only runs the
 * callback with `dshGo` present).
 */
export function registerDshGo(ctx, core) {
  try {
    ctx.inject(['dshGo'], (sub) => {
      const dshGo = sub.dshGo
      if (!dshGo || typeof dshGo.panel !== 'function') return

      const snapshot = () => {
        const status = core.status()
        const rooms = core.rooms()
        const tasks = Object.values(core.state.tasks || {})
          .filter(t => t && (t.status === 'awaiting-confirm' || t.status === 'running' || t.status === 'queued'))
          .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        const pending = tasks.filter(t => t.toDeviceId === core.deviceId || !t.toDeviceId)
        return {
          deviceName: status.deviceName || '',
          relay: status.relayReady ? 'on' : 'off',
          lan: status.lanReady ? 'on' : 'off',
          lanAddrs: status.lanReady && status.lanPort ? (status.lanAddrs || []).map(a => `${a}:${status.lanPort}`).join(', ') : '',
          peers: status.peers || 0,
          rooms: rooms.map(r => ({
            title: r.title || r.id,
            subtitle: `${(r.members || []).length} members · seq ${r.lastSeq || 0}`,
            trailing: `${r.lastSeq || 0}`,
          })),
          tasks: pending.slice(0, 8).map(t => ({
            title: t.instruction ? String(t.instruction).slice(0, 60) : 'task',
            subtitle: `${t.status}${t.roomId ? ' · ' + t.roomId : ''}`,
            trailing: t.id,
            action: t.status === 'awaiting-confirm' ? { id: 'confirm', args: { taskId: t.id } } : null,
          })),
          pendingCount: pending.filter(t => t.status === 'awaiting-confirm').length,
        }
      }

      const view = (scope, caps) => {
        const en = typeof caps?.locale === 'string' && caps.locale.toLowerCase().startsWith('en')
        const L = (zh, enText) => (en ? enText : zh)
        return {
          v: 1,
          type: 'stack',
          children: [
            { type: 'text', text: L('跨设备协作 · XDev', 'Cross-device collaboration · XDev') },
            {
              type: 'keyValue',
              items: [
                [L('设备', 'Device'), { $: 'data.deviceName' }],
                [L('中继', 'Relay'), { $: 'data.relay' }],
                [L('局域网直连', 'LAN direct'), { $: 'data.lan' }],
                [L('局域网地址', 'LAN address'), { $: 'data.lanAddrs' }],
                [L('在线设备', 'Peers'), { $: 'data.peers' }],
              ],
            },
            { type: 'text', text: L('房间', 'Rooms'), tone: 'muted' },
            { type: 'list', items: { $: 'data.rooms' } },
            { type: 'text', text: L('待处理任务', 'Pending tasks'), tone: 'muted' },
            { type: 'list', items: { $: 'data.tasks' } },
            {
              type: 'actions',
              items: [
                { label: L('刷新', 'Refresh'), action: 'refresh', icon: 'refresh' },
              ],
            },
          ],
        }
      }

      dshGo.panel('xdev', {
        view,
        data: (scope, emit) => {
          let stopped = false
          const push = () => { if (!stopped) { try { emit(snapshot()) } catch { /* ignore */ } } }
          push()
          const off = core.onEvent(push)
          const timer = setInterval(push, 2000)
          timer.unref?.()
          return () => { stopped = true; try { off() } catch { /* ignore */ } clearInterval(timer) }
        },
        actions: {
          refresh: () => ({ refresh: true }),
          confirm: (scope, event) => {
            const taskId = event?.value?.taskId
            if (taskId) {
              try { core.confirmTask(taskId) } catch { /* ignore */ }
            }
            return { refresh: true }
          },
          deny: (scope, event) => {
            const taskId = event?.value?.taskId
            if (taskId) {
              try { core.denyTask(taskId) } catch { /* ignore */ }
            }
            return { refresh: true }
          },
        },
      })
    })
  } catch (error) {
    (ctx.logger || console).warn?.(`[xdev] dshGo panel unavailable: ${error?.message || error}`)
  }
}
