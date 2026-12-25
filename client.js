/**
 * pluribus Client half — the @ dispatch layer inside the native DSH conversation:
 *  - conversation.input.left      id "pluribus-at"        @ button (opens the member overlay)
 *  - conversation.input.overlay   id "pluribus-members"   independent member picker (全体成员 / 分组 / 设备)
 *  - conversation.chat.user.before chain                   source header above pluribus rows
 *  - conversation.input.placeholder chain                  "@ 派发 · 指令写在 @ 之后" (+ bound room)
 *  - conversation.composer.dock   id "pluribus-tasks"      pending tasks + undelivered hints
 *  - shell.overlay                id "pluribus.pair-request" global pairing request dialog
 *  - main "pluribus" + sidebar.panellist "pluribus"        the ONLY management page
 * The old conversation tab and header capsule are gone (v3 1.8).
 * RPC goes through ctx.connection.rpc.call('/api', 'pluribus', {method,payload}, signal).
 */
window.__ModuleLoader__.load({
  id: '@local/pluribus',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React

    /* ---- QR encoder (inlined; no deps, no DOM) -------------------------------
     * qrEncode(text) -> { version, size, modules:boolean[][] }  (dark = true)
     * modules[y][x], size === 17 + 4 * version. Byte mode with hand-rolled UTF-8,
     * error correction level M, smallest version that fits (1..40), mask chosen by
     * the standard penalty rules. Only ECMAScript built-ins are used (no
     * TextEncoder, Buffer, DOM, Node APIs), so it also runs in a bare sandbox.
     *
     * Verified before inlining: byte-for-byte read back by jsQR, ZXing
     * (PURE_BARCODE) and Apple Vision, and module-identical to node-qrcode for
     * every tested input. The golden vectors are frozen in tests/client.test.mjs.
     */
    var qrEncode = (function () {
      'use strict';

      // ISO/IEC 18004 Table 9, error correction level M, versions 1..40:
      // [total codewords, EC codewords per block, number of blocks].
      var SPEC = [
        [26, 10, 1], [44, 16, 1], [70, 26, 1], [100, 18, 2], [134, 24, 2], [172, 16, 4], [196, 18, 4], [242, 22, 4],
        [292, 22, 5], [346, 26, 5], [404, 30, 5], [466, 22, 8], [532, 22, 9], [581, 24, 9], [655, 24, 10], [733, 28, 10],
        [815, 28, 11], [901, 26, 13], [991, 26, 14], [1085, 26, 16], [1156, 26, 17], [1258, 28, 17], [1364, 28, 18], [1474, 28, 20],
        [1588, 28, 21], [1706, 28, 23], [1828, 28, 25], [1921, 28, 26], [2051, 28, 28], [2185, 28, 29], [2323, 28, 31], [2465, 28, 33],
        [2611, 28, 35], [2761, 28, 37], [2876, 28, 38], [3034, 28, 40], [3196, 28, 43], [3362, 28, 45], [3532, 28, 47], [3706, 28, 49]
      ];

      // ---- GF(256), primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D) ----
      var EXP = new Array(512), LOG = new Array(256);
      for (var i = 0, x = 1; i < 255; i++) {
        EXP[i] = x; LOG[x] = i;
        x <<= 1; if (x & 0x100) x ^= 0x11d;
      }
      for (i = 255; i < 512; i++) EXP[i] = EXP[i - 255]; // doubles the table so EXP[LOG[a] + LOG[b]] needs no modulo
      function gfMul(a, b) { return a && b ? EXP[LOG[a] + LOG[b]] : 0; }

      // Reed-Solomon generator polynomial g(x) = prod_{i<deg} (x - alpha^i), g[0] is the x^deg coefficient.
      // Multiplying by (x + alpha^i): each coefficient keeps its index, and the next one gets ^ coeff * alpha^i.
      var GEN = {};
      function generator(deg) {
        if (GEN[deg]) return GEN[deg];
        var g = [1];
        for (var i = 0; i < deg; i++) {
          var next = new Array(g.length + 1).fill(0);
          for (var j = 0; j < g.length; j++) { next[j] ^= g[j]; next[j + 1] ^= gfMul(g[j], EXP[i]); }
          g = next;
        }
        return (GEN[deg] = g);
      }

      // EC codewords of one block = remainder of data(x) * x^deg divided by g(x) (synthetic division).
      function rsRemainder(data, deg) {
        var g = generator(deg), rem = new Array(deg).fill(0);
        for (var k = 0; k < data.length; k++) {
          var factor = data[k] ^ rem[0];
          rem.shift(); rem.push(0);
          for (var j = 0; j < deg; j++) rem[j] ^= gfMul(g[j + 1], factor);
        }
        return rem;
      }

      // ---- data codewords: mode + count + payload + terminator + pad ----
      function dataCodewords(bytes, version) {
        var spec = SPEC[version - 1], capacity = (spec[0] - spec[1] * spec[2]) * 8;
        var bits = [];
        function put(value, len) { for (var b = len - 1; b >= 0; b--) bits.push((value >>> b) & 1); }
        put(4, 4);                                     // byte mode
        put(bytes.length, version < 10 ? 8 : 16);      // character count indicator: 8 bits up to v9, 16 from v10
        for (var k = 0; k < bytes.length; k++) put(bytes[k], 8);
        for (var t = 0; t < 4 && bits.length < capacity; t++) bits.push(0); // terminator: up to four 0 bits
        while (bits.length % 8) bits.push(0);          // pad to a whole codeword
        var out = [];
        for (var p = 0; p < bits.length; p += 8) {
          var v = 0;
          for (var q = 0; q < 8; q++) v = (v << 1) | bits[p + q];
          out.push(v);
        }
        for (var pad = 0; out.length * 8 < capacity; pad++) out.push(pad % 2 ? 0x11 : 0xec); // 0xEC, 0x11 alternating
        return out;
      }

      // ---- split into blocks, add EC, interleave ----
      function interleave(data, version) {
        var spec = SPEC[version - 1], ec = spec[1], blocks = spec[2];
        var dataCount = spec[0] - ec * blocks;
        var shortLen = Math.floor(dataCount / blocks), longs = dataCount % blocks; // `longs` blocks hold one extra data codeword
        var dataBlocks = [], ecBlocks = [];
        for (var b = 0, off = 0; b < blocks; b++) {
          var len = shortLen + (b >= blocks - longs ? 1 : 0);
          var block = data.slice(off, off + len);
          dataBlocks.push(block);
          ecBlocks.push(rsRemainder(block, ec));
          off += len;
        }
        // Interleaving: take codeword i of every block in turn, data first, then the same for EC codewords.
        var out = [];
        for (var i = 0; i <= shortLen; i++) for (var r = 0; r < blocks; r++) if (i < dataBlocks[r].length) out.push(dataBlocks[r][i]);
        for (i = 0; i < ec; i++) for (r = 0; r < blocks; r++) out.push(ecBlocks[r][i]);
        return out;
      }

      // ---- BCH remainder, used for format (gen 0x537, 10 bits) and version (gen 0x1F25, 12 bits) information ----
      function bch(data, gen, deg) {
        var genBits = 32 - Math.clz32(gen), d = data << deg;
        while (d >= 1 << deg) d ^= gen << (32 - Math.clz32(d) - genBits);
        return (data << deg) | d;
      }

      // Centres of the alignment patterns: 6, size-7 and evenly spaced points in between.
      function alignCenters(version) {
        if (version === 1) return [];
        var n = 17 + 4 * version, count = ((version / 7) | 0) + 2;
        var step = version === 32 ? 26 : Math.ceil((n - 13) / (2 * count - 2)) * 2; // v32 is the one exception in the standard
        var pos = [n - 7];
        for (var i = 1; i < count - 1; i++) pos.push(n - 7 - i * step);
        pos.push(6);
        return pos;
      }

      // ---- function patterns; `fn` marks every module that is not data ----
      function drawFunctionPatterns(m, fn, version) {
        var n = m.length, i, y, x;
        function set(y, x, dark) { m[y][x] = dark; fn[y][x] = true; }
        // Finder patterns (7x7) with their light separators, in three corners.
        var corners = [[0, 0], [0, n - 7], [n - 7, 0]];
        for (var c = 0; c < 3; c++) {
          for (y = -1; y <= 7; y++) for (x = -1; x <= 7; x++) {
            var cy = corners[c][0] + y, cx = corners[c][1] + x;
            if (cy < 0 || cx < 0 || cy >= n || cx >= n) continue;
            var inside = y >= 0 && y <= 6 && x >= 0 && x <= 6;
            var dark = inside && (y === 0 || y === 6 || x === 0 || x === 6 || (y >= 2 && y <= 4 && x >= 2 && x <= 4));
            set(cy, cx, dark);
          }
        }
        // Timing patterns: alternating modules on row 6 and column 6.
        for (i = 8; i < n - 8; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
        // Alignment patterns (5x5): dark ring, light ring, dark centre. They overwrite the timing pattern where they meet.
        var pos = alignCenters(version);
        for (y = 0; y < pos.length; y++) for (x = 0; x < pos.length; x++) {
          if ((pos[y] === 6 && pos[x] === 6) || (pos[y] === 6 && pos[x] === n - 7) || (pos[y] === n - 7 && pos[x] === 6)) continue; // finder corners
          for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) {
            set(pos[y] + dy, pos[x] + dx, Math.max(Math.abs(dy), Math.abs(dx)) !== 1);
          }
        }
        // Reserve both format information strips (values are written after the mask is chosen).
        // Strip 1 wraps the top-left finder (row 8 / column 8, up to and including module (8,8));
        // strip 2 sits next to the other two finders, and its last module is the dark module.
        for (i = 0; i < 9; i++) { fn[8][i] = true; fn[i][8] = true; }
        for (i = 0; i < 8; i++) { fn[8][n - 1 - i] = true; fn[n - 1 - i][8] = true; }
        // Version information (v7+): 18 bits, two 6x3 blocks, LSB first.
        if (version >= 7) {
          var bits = bch(version, 0x1f25, 12);
          for (i = 0; i < 18; i++) {
            var a = (i / 3) | 0, b = n - 11 + (i % 3), bit = ((bits >>> i) & 1) === 1;
            set(a, b, bit); set(b, a, bit);
          }
        }
      }

      // ---- codeword placement: two-column zigzag, right to left, up then down ----
      function placeData(m, fn, codewords) {
        var n = m.length, bit = 0, up = true, total = codewords.length * 8;
        for (var right = n - 1; right > 0; right -= 2) {
          if (right === 6) right = 5;                       // skip the vertical timing column
          for (var v = 0; v < n; v++) {
            var y = up ? n - 1 - v : v;
            for (var x = right; x >= right - 1; x--) {      // right column of the pair first
              if (fn[y][x]) continue;
              // Bits are consumed MSB first; the leftover "remainder" modules stay light.
              m[y][x] = bit < total && ((codewords[bit >> 3] >>> (7 - (bit & 7))) & 1) === 1;
              bit++;
            }
          }
          up = !up;
        }
      }

      // ---- format information: EC level M (bits 00) + mask, BCH(15,5), XOR 0x5412 ----
      function writeFormat(m, mask) {
        var n = m.length, bits = bch(mask, 0x537, 10) ^ 0x5412;
        for (var i = 0; i < 15; i++) {
          var dark = ((bits >>> i) & 1) === 1;
          m[i < 6 ? i : i < 8 ? i + 1 : n - 15 + i][8] = dark;  // copy 1: down column 8, then up from the bottom-left
          m[8][i < 8 ? n - 1 - i : i < 9 ? 7 : 14 - i] = dark;  // copy 2: left along row 8 from the top-right
        }
        m[n - 8][8] = true;                                  // dark module
      }

      // ---- mask penalty (ISO/IEC 18004): N1 runs, N2 blocks, N3 finder-like, N4 dark balance ----
      function penalty(m) {
        var n = m.length, score = 0, dark = 0, d, i, j, run, bits;
        for (d = 0; d < 2; d++) {                            // d = 0 scans rows, d = 1 scans columns
          for (i = 0; i < n; i++) {
            run = 1;
            bits = 0;
            for (j = 0; j < n; j++) {
              var cur = d ? m[j][i] : m[i][j];
              if (j > 0) {
                // N1: 3 points for a run of 5 same-coloured modules, +1 for each extra module.
                if (cur === (d ? m[j - 1][i] : m[i][j - 1])) { run++; if (run === 5) score += 3; else if (run > 5) score++; } else run = 1;
              }
              // N3: 40 points per 1:1:3:1:1 pattern with four light modules on one side (an 11-module window).
              bits = ((bits << 1) & 0x7ff) | cur;
              if (j >= 10 && (bits === 0x5d0 || bits === 0x05d)) score += 40;
            }
          }
        }
        for (i = 0; i < n - 1; i++) for (j = 0; j < n - 1; j++) {
          // N2: 3 points per 2x2 block of one colour.
          if (m[i][j] === m[i][j + 1] && m[i][j] === m[i + 1][j] && m[i][j] === m[i + 1][j + 1]) score += 3;
        }
        for (i = 0; i < n; i++) for (j = 0; j < n; j++) if (m[i][j]) dark++;
        // N4: 10 points per 5% the dark share deviates from 50%.
        return score + Math.abs(Math.ceil((dark * 100 / (n * n)) / 5) - 10) * 10;
      }

      var MASKS = [
        function (y, x) { return (y + x) % 2 === 0; },
        function (y, x) { return y % 2 === 0; },
        function (y, x) { return x % 3 === 0; },
        function (y, x) { return (y + x) % 3 === 0; },
        function (y, x) { return (((y / 2) | 0) + ((x / 3) | 0)) % 2 === 0; },
        function (y, x) { return (y * x) % 2 + (y * x) % 3 === 0; },
        function (y, x) { return ((y * x) % 2 + (y * x) % 3) % 2 === 0; },
        function (y, x) { return ((y * x) % 3 + (y + x) % 2) % 2 === 0; }
      ];

      // Try all eight masks on the data modules only; keep the lowest penalty (lowest id on ties).
      function pickMask(base, fn) {
        var n = base.length, best = null, bestScore = Infinity;
        for (var mask = 0; mask < 8; mask++) {
          var m = base.map(function (row) { return row.slice(); });
          for (var y = 0; y < n; y++) for (var x = 0; x < n; x++) {
            if (!fn[y][x] && MASKS[mask](y, x)) m[y][x] = !m[y][x];
          }
          writeFormat(m, mask);                             // the penalty is measured on the complete symbol
          var score = penalty(m);
          if (score < bestScore) { bestScore = score; best = m; }
        }
        return best;
      }

      // UTF-8 bytes of a JS string; a lone surrogate becomes U+FFFD, as TextEncoder would do.
      function utf8(text) {
        var out = [];
        for (var k = 0; k < text.length; k++) {
          var c = text.charCodeAt(k), cp = c;
          if (c >= 0xd800 && c < 0xdc00 && k + 1 < text.length) {
            var lo = text.charCodeAt(k + 1);
            if (lo >= 0xdc00 && lo < 0xe000) { cp = 0x10000 + ((c & 0x3ff) << 10) + (lo & 0x3ff); k++; }
          }
          if (cp >= 0xd800 && cp < 0xe000) cp = 0xfffd;      // lone surrogate -> replacement character
          if (cp < 0x80) out.push(cp);
          else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
          else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
          else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
        }
        return out;
      }

      return function qrEncode(text) {
        if (typeof text !== 'string') throw new TypeError('qrEncode: text must be a string');
        var bytes = utf8(text), version = 0, v, spec, limit = 0;
        // Smallest version whose data capacity holds 4 mode bits + the count indicator + the payload.
        for (v = 1; v <= 40; v++) {
          spec = SPEC[v - 1];
          if (4 + (v < 10 ? 8 : 16) + bytes.length * 8 <= (spec[0] - spec[1] * spec[2]) * 8) { version = v; break; }
        }
        if (!version) {
          spec = SPEC[39];
          limit = Math.floor(((spec[0] - spec[1] * spec[2]) * 8 - 20) / 8);
          throw new RangeError('qrEncode: text is too long (' + bytes.length + ' UTF-8 bytes, level M holds ' + limit + ')');
        }
        var n = 17 + 4 * version;
        var base = [], fn = [];
        for (v = 0; v < n; v++) { base.push(new Array(n).fill(false)); fn.push(new Array(n).fill(false)); }
        drawFunctionPatterns(base, fn, version);
        placeData(base, fn, interleave(dataCodewords(bytes, version), version));
        return { version: version, size: n, modules: pickMask(base, fn) };
      };
    })();

    /**
     * The pairing URI as a QR code (inline SVG, crisp at any size). Quiet zone is
     * 4 modules per ISO; one path holds every dark module so the SVG stays small.
     * Returns null when the text cannot be encoded — the address + code text next
     * to it is always enough to pair by hand.
     */
    function qrMatrixSvg(text, { quiet = 4, pixels = 168 } = {}) {
      let qr
      try { qr = qrEncode(String(text ?? '')) } catch { return null }
      const total = qr.size + quiet * 2
      let d = ''
      for (let y = 0; y < qr.size; y++) {
        let run = 0
        for (let x = 0; x <= qr.size; x++) {
          const dark = x < qr.size && qr.modules[y][x]
          if (dark) { run++; continue }
          if (run) { d += `M${x - run + quiet} ${y + quiet}h${run}v1h-${run}z`; run = 0 }
        }
      }
      return h('svg', {
        className: 'pluribus-pair-qrcode', role: 'img', 'aria-label': String(text ?? ''),
        width: pixels, height: pixels, viewBox: `0 0 ${total} ${total}`, shapeRendering: 'crispEdges',
      },
        h('rect', { x: 0, y: 0, width: total, height: total, fill: '#fff' }),
        h('path', { d, fill: '#000' }),
      )
    }

    const NS = 'pluribus'
    const zh = {
      'view.pluribus': '同乐者',
      'error': '出错了',
      'loading': '加载中…',
      'transport.lan': '局域网直连',
      'transport.relay': '经中继',
      'transport.self': '本机',
      'transport.offline': '离线',
      'transport.unknown': '连接中',
      'transport.title': '传输路径',
      'task.pending': '等待本机确认',
      'task.confirm': '允许',
      'task.deny': '拒绝',
      'task.cancel': '取消',
      'task.unnamed': '任务',
      'task.status.queued': '排队中',
      'task.status.sent': '已发送',
      'task.status.awaiting-confirm': '等待确认',
      'task.status.running': '执行中',
      'task.status.done': '已完成',
      'task.status.failed': '失败',
      'task.status.cancelled': '已取消',
      'task.status.rejected': '已拒绝',
      'task.waiting': '等待上线',
      'task.from': '来自 {name}',
      'task.forMe': '发往本机',
      'task.active': '进行中',
      'task.recent': '最近完成',
      'task.none': '还没有同乐者任务',
      'settings.title': '设备设置',
      'settings.name': '设备名称',
      'settings.namePlaceholder': '其他设备看到的名字',
      'settings.save': '保存',
      'settings.saved': '已保存',
      'settings.relay': '中继状态',
      'settings.relayReady': '已连接',
      'settings.relayDown': '未连接',
      'settings.policy': '远程指令策略',
      'settings.policy.confirm': '需确认',
      'settings.policy.auto': '自动执行',
      'settings.policy.off': '拒绝',
      'settings.policy.hint': '其他设备 @ 本机时如何处理：需确认=每次由你批准；自动=直接执行；拒绝=不接受远程指令。',
      'settings.mode': '指令执行方式',
      'settings.mode.silent': '静默执行',
      'settings.mode.logged': '记录执行',
      'settings.mode.hint': '白名单内的 /指令 在目标设备上的执行方式：静默=不留命令行，只追加审计提示；记录=走原生命令流程。',
      'settings.syncReplies': '同步本机 Agent 回复到房间',
      'settings.syncReplies.hint': '开启后，本机最终回复会写回房间，其他设备的会话里能看到。',
      'settings.passive': '把群聊消息并入本会话',
      'settings.passive.hint': '开启后，其他设备在房间里的消息会作为上下文写进本会话（不唤醒 Agent）。',
      'settings.limit': '上下文条数上限',
      'settings.limit.hint': '每次交给模型参考的最近房间消息条数（1–200）。',
      'settings.limit.save': '保存上限',
      'settings.whitelist': '指令白名单',
      'settings.whitelist.hint': '允许远程静默执行的 /指令 名称，逗号分隔（默认 goal, plan）。',
      'settings.whitelist.save': '保存白名单',
      'lan.title': '本机局域网地址',
      'lan.status': '局域网监听',
      'lan.ready': '已就绪',
      'lan.error': 'LAN 监听失败',
      'lan.notReady': '未就绪',
      'lan.none': '没有可用的局域网地址',
      'lan.hint': '把「地址:端口」告诉同一局域网的对方设备，可直接配对连接（需在防火墙放行该端口）。',
      'lan.pair.title': '局域网配对',
      'lan.pair.addr': '对方地址（ip:端口）',
      'lan.pair.connect': '连接',
      'lan.pair.hint': '或在「同乐者」管理页输入对方地址 + 对方配对码。',
      'lan.pair.bad': '请输入 ip:端口',
      'lan.pair.failed': '配对失败：配对码不对或地址不可达',
      'lan.pair.ok': '配对成功',
      'lan.pair.expires': '配对码 {minutes} 分钟内有效',
      'at.button': '@ 派发',
      'at.title': '派发给谁？',
      'at.hint': '选中后插入 @名字；指令写在 @ 之后',
      'at.search': '搜索成员、分组…',
      'at.all': '全体成员',
      'at.all.sub': '含本机 · 每台设备各执行一次',
      'at.groups': '分组',
      'at.devices': '设备',
      'at.group.builtin': '内置',
      'at.group.members': '{count} 台设备',
      'at.manage': '管理分组…',
      'at.manage.hint': '请在侧栏打开「同乐者」管理页管理分组',
      'at.empty': '没有匹配的成员',
      'at.manual': '无法插入，请手动输入 @{name} ',
      'placeholder.hint': '@ 派发 · 指令写在 @ 之后',
      'placeholder.room': '已加入房间「{room}」',
      'source.unknown': '未知来源',
      'source.type.room': '房间消息',
      'source.type.task': '任务',
      'source.type.notice': '提示',
      'dock.title': '同乐者任务',
      'pair.discovered': '发现附近设备',
      'pair.discovered.empty': '还没有发现局域网内的同乐者设备（每 5 秒广播一次）',
      'pair.lastSeen': '最后发现 {time}',
      'pair.invite': '邀请配对',
      'pair.invite.sent': '已向 {name} 发送配对邀请，等待对方同意',
      'pair.invite.undelivered': '邀请未送达',
      'pair.invite.legacy': '对方版本较旧，请改用二维码/手动方式',
      'pair.invite.failed': '发送配对邀请失败',
      'pair.invite.notDiscovered': '没有发现该设备，请刷新后重试',
      'pair.myCode': '我的配对码',
      'pair.myCode.generate': '生成配对码',
      'pair.myCode.hint': '把配对码或二维码给对方；一次性，重新生成会替换旧的。',
      'pair.qr.hint': '让对方用相机扫这个二维码，或在它的「同乐者 → 配对」里扫；也可以直接念下面的地址 + 配对码。',
      'pair.manual': '输入信息卡 · join us',
      'pair.manual.code': '对方配对码',
      'pair.input.ip': '对方 IP',
      'pair.input.ipPlaceholder': '192.168.1.114',
      'pair.input.port': '端口',
      'pair.input.portPlaceholder': '8080',
      'pair.input.uri': '配对 URI',
      'pair.input.uriHint': '粘贴对方屏幕或二维码里的 http://…/pair?... 链接（也支持 pluribus://pair?...）。',
      'pair.input.hint': '三种填法任选其一：① IP + 端口 + 6 位配对码；② 粘贴完整配对 URI；③ 在 IP 框里粘贴 ip:端口。',
      'pair.input.needIp': '请填写对方 IP',
      'pair.input.badPort': '请填写有效端口（1-65535）',
      'pair.input.needCode': '请填写 6 位配对码',
      'pair.input.uriNoCode': '链接里没有配对码，请在设备上生成新的二维码',
      'pair.input.codeLabel': '6 位配对码',
      'pair.input.codeDigit': '配对码第 {n} 位',
      'pair.paste.label': '粘贴配对链接',
      'pair.paste.placeholder': 'http://…/pair?... 或 pluribus://pair?...',
      'pair.paste.connect': '连接',
      'pair.paste.invalid': '无效的配对链接',
      'pair.paste.hint': '粘贴对方页面或二维码里的 http://…/pair?... 链接（也支持 pluribus://pair?...），点「连接」即可配对。',
      'pair.card.refresh': '刷新',
      'pair.card.pin': '固定',
      'pair.card.pinned': '已固定',
      'pair.card.name': '设备名',
      'pair.card.id': '设备 ID',
      'pair.card.ip': 'IP 地址',
      'pair.card.code': '当前配对码',
      'pair.card.expired': '已过期，请点「刷新」生成新配对码',
      'pair.card.burned': '已失效，请重新生成',
      'pair.card.none': '未生成',
      'pair.card.incomingHold': '有进行中的配对邀请，暂时保留当前配对码',
      'pair.card.autoHint': '进入本页会自动生成新配对码，并每 10 分钟轮换。',
      'pair.card.pinnedHint': '已固定：进入本页不会重新生成配对码；停留本页时每 10 分钟仍会轮换，也可点「刷新」立即生成。',
      'pair.card.expires': '有效期至 {time}',
      'pair.card.uri': '配对链接',
      'pair.card.copy': '复制',
      'pair.outgoing.title': '已发出的邀请',
      'pair.outgoing.pair': '配对',
      'pair.outgoing.cancel': '取消',
      'pair.outgoing.ok': '配对成功',
      'pair.outgoing.code': '配对码',
      'pair.outgoing.codePlaceholder': '6 位配对码',
      'pair.outgoing.expires': '{time} 前有效',
      'pair.outgoing.empty': '没有已发出的邀请',
      'pair.pending': '待处理的配对邀请',
      'pair.pending.empty': '没有待处理的配对邀请',
      'pair.pending.code': '对方配对码',
      'pair.pending.codeShown': '已同意，等待对方输入配对码',
      'pair.pending.waiting': '等待你同意',
      'pair.pending.accept': '同意',
      'pair.pending.reject': '拒绝',
      'pair.pending.expires': '{time} 前有效',
      'pair.pending.codeRequired': '请输入对方的配对码',
      'pair.pending.failed': '配对失败，可重试',
      'pair.request.title': '同乐者配对请求',
      'pair.request.from': '来自 {name}',
      'pair.request.localCode': '我的配对码（发给对方）',
      'pair.request.localCode.hint': '让对方在它的弹窗里填这个码；同时把对方的配对码填在下面',
      'pair.request.newCode': '重新生成',
      'pair.request.otherCode': '对方配对码',
      'pair.request.otherCode.placeholder': '6 位配对码',
      'pair.request.codeRequired': '请输入对方的配对码',
      'pair.request.accept': '同意',
      'pair.request.reject': '拒绝',
      'pair.request.dial': '配对',
      'pair.request.cancel': '取消',
      'pair.request.close': '关闭',
      'pair.request.code': '配对码',
      'pair.request.waiting': '等待对方同意…',
      'pair.request.acceptedWaiting': '已同意，等待对方输入配对码',
      'pair.request.acceptedHint': '对方已同意，请输入配对码',
      'pair.request.legacy': '对方版本较旧，请改用二维码/手动方式',
      'pair.request.expired': '邀请已过期',
      'pair.request.peerRejected': '对方拒绝了配对邀请',
      'pair.request.failed': '配对失败，可重试',
      'pair.request.expires': '{time} 前有效',
      'pair.request.more': '还有 {count} 个配对请求',
      'pair.fail.no-code-open': '对方尚未生成配对码，请让对方点「同意」',
      'pair.fail.code-mismatch': '配对码不正确',
      'pair.fail.code-expired': '配对码已过期，请让对方刷新配对码',
      'pair.fail.code-burned': '配对码已失效，请让对方重新生成',
      'pair.fail.blocked': '已被对方拉黑',
      'pair.fail.timeout': '连接超时',
      'pair.fail.unreachable': '无法连接到对方设备（地址不可达）',
      'pair.fail.not-accepted': '对方尚未同意，请等待对方同意后再输入配对码',
      'pair.fail.invite-missing': '邀请不存在或已过期',
      'pair.fail.code-required': '请输入配对码',
      'pair.fail.undelivered': '邀请未送达，请重试',
      'pair.fail.no-endpoint': '邀请里没有可用的局域网地址',
      'pair.fail.lan-off': '本机局域网未就绪，请检查局域网监听',
      'pair.fail.outgoing': '不能回应自己发出的邀请',
      'pair.fail.missing-signature': '身份校验失败',
      'pair.fail.bad-signature': '身份校验失败',
      'pair.fail.unknown': '配对失败，请重试',
      'pair.fail.invalid-host-port': '请输入有效的 IP 和端口',
      'pair.fail.lan-off': '本机局域网未监听',
      'pair.fail.refused': '连接被拒绝（端口未开放）',
      'pair.fail.bad-probe': '对方设备不支持搜索配对（可能版本较旧），请直接输入配对码',
      'pair.fail.self': '不能连接本机设备',
      'pair.probe.found': '已发现设备 {name}',
      'pair.probe.title': '搜索设备',
      'pair.probe.hint': '填 IP 和端口（不填码），点「搜索」看看是不是同乐者设备。',
      'pair.probe.search': '搜索',
      'pair.probe.searching': '搜索中…',
      'pair.probe.foundLabel': '已发现设备',
      'pair.probe.clickToPair': '点击配对',
      'pair.probe.codePrompt': '请输入对方屏幕上显示的 6 位配对码',
      'pair.probe.code': '对方屏幕上的配对码',
      'pair.probe.pair': '配对',
      'pair.probe.cancel': '取消',
      'pair.probe.endpoints': '地址',
      'pair.personal.title': '个人信息',
      'pair.personal.unset': '未设置',
      'pair.personal.userId': '用户 ID',
      'pair.personal.scan': '扫描添加',
      'pair.personal.save': '保存',
      'pair.personal.saving': '保存中…',
      'pair.personal.saved': '已保存个人资料',
      'pair.personal.saveFailed': '保存失败',
      'pair.personal.loadFailed': '读取个人资料失败',
      'pair.personal.name': '昵称',
      'pair.personal.namePlaceholder': '给本机起个名字（不含 @）',
      'pair.personal.hint': '本机自定义资料，用来区分不同设备和 agent；只保存在本机，并随设备名片共享给已配对设备。',
      'pair.personal.err.empty': '昵称不能为空',
      'pair.personal.err.at': '昵称不能包含 @',
      'pair.personal.err.long': '昵称不能超过 32 个字符',
      'confirm.again': '再点一次确认',
      'confirm.cancel': '取消',
      'global.refresh': '刷新',
      'global.autoRefresh': '每 2 秒自动刷新',
      'global.deviceId': '设备 ID',
      'global.devices': '设备',
      'global.noPeers': '还没有其他设备，先配对一台',
      'global.rooms': '房间',
      'global.noRooms': '还没有房间，可在下面新建',
      'global.members': '{count} 名成员',
      'global.open': '打开会话',
      'global.markRead': '标为已读',
      'global.unbound': '未绑定本机会话',
      'global.tasks': '任务',
      'global.noTasks': '还没有同乐者任务',
      'global.from': '来自 {name}',
      'global.active': '进行中',
      'global.recent': '最近完成',
      'room.members': '成员',
      'room.unread': '{count} 条新消息',
      'room.manage.new': '新建房间',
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
      'room.delete': '删除房间',
      'room.delete.confirm': '再点一次：删除房间',
      'room.kick': '移除成员',
      'room.kick.confirm': '再点一次：移除成员',
      'room.owner': '房主',
      'devices.remove': '解除配对',
      'devices.remove.confirm': '再点一次：解除配对',
      'devices.block': '拉黑',
      'devices.block.confirm': '再点一次：拉黑',
      'devices.blocked': '已拉黑 {count} 台',
      'devices.unblock': '解除拉黑',
      'devices.unblock.hint': '解除后该设备可重新配对；之前的房间成员关系不会恢复。',
      'devices.offline': '离线',
      'devices.ip': 'IP',
      'devices.port': '端口',
      'devices.discovered': '发现设备',
      'devices.paired': '已配对设备',
      'devices.connected': '已连接',
      'devices.discoveredCount': '已发现 {count} 台',
      'group.title': '分组',
      'group.builtin': '内置',
      'group.builtin.local': '本地',
      'group.builtin.hint': '内置「本地」= 只派给本机，只读；@本地 可选中。',
      'group.new': '新建分组',
      'group.name': '分组名',
      'group.namePlaceholder': '例如：前端组',
      'group.members': '成员设备',
      'group.create': '新建分组',
      'group.save': '保存分组',
      'group.delete': '删除分组',
      'group.delete.confirm': '再点一次：删除分组',
      'group.empty': '还没有共享分组',
      'admin.subtitle': '@ 派发 · 原生会话承载 · 自动发现配对',
      'admin.section.local': '本机',
      'admin.section.personal': '个人信息',
      'admin.section.pair': '配对',
      'admin.section.devices': '设备',
      'admin.section.groups': '分组',
      'admin.section.rooms': '房间',
      'admin.section.tasks': '任务',
      'admin.saveName': '保存名称',
      'admin.saved': '已保存',
      'admin.nameInvalid': '名称不能为空、不能包含 @，最多 32 个字符',
    }
    const en = {
      'view.pluribus': 'Pluribus',
      'error': 'Error',
      'loading': 'Loading…',
      'transport.lan': 'LAN direct',
      'transport.relay': 'Via relay',
      'transport.self': 'This device',
      'transport.offline': 'Offline',
      'transport.unknown': 'Connecting',
      'transport.title': 'Transport',
      'task.pending': 'Waiting for local confirmation',
      'task.confirm': 'Allow',
      'task.deny': 'Deny',
      'task.cancel': 'Cancel',
      'task.unnamed': 'Task',
      'task.status.queued': 'Queued',
      'task.status.sent': 'Sent',
      'task.status.awaiting-confirm': 'Awaiting confirmation',
      'task.status.running': 'Running',
      'task.status.done': 'Done',
      'task.status.failed': 'Failed',
      'task.status.cancelled': 'Cancelled',
      'task.status.rejected': 'Rejected',
      'task.waiting': 'Waiting for peer to come online',
      'task.from': 'from {name}',
      'task.forMe': 'For this device',
      'task.active': 'In progress',
      'task.recent': 'Recently finished',
      'task.none': 'No Pluribus tasks yet',
      'settings.title': 'Device settings',
      'settings.name': 'Device name',
      'settings.namePlaceholder': 'The name other devices see',
      'settings.save': 'Save',
      'settings.saved': 'Saved',
      'settings.relay': 'Relay',
      'settings.relayReady': 'connected',
      'settings.relayDown': 'disconnected',
      'settings.policy': 'Remote instruction policy',
      'settings.policy.confirm': 'Ask me',
      'settings.policy.auto': 'Auto run',
      'settings.policy.off': 'Reject',
      'settings.policy.hint': 'What happens when another device @mentions this one: Ask me = you approve each task; Auto run = execute directly; Reject = refuse remote instructions.',
      'settings.mode': 'Command execution mode',
      'settings.mode.silent': 'Silent',
      'settings.mode.logged': 'Logged',
      'settings.mode.hint': 'How whitelisted /commands run on the target device: Silent = no command line, only an audit notice; Logged = the native command flow.',
      'settings.syncReplies': 'Sync this agent\'s replies into the room',
      'settings.syncReplies.hint': 'When on, this device\'s final reply is posted to the room so other devices see it in their sessions.',
      'settings.passive': 'Merge room chat into this session',
      'settings.passive.hint': 'When on, other devices\' room messages are written into this session as context (without waking the agent).',
      'settings.limit': 'Context message limit',
      'settings.limit.hint': 'How many recent room messages are handed to the model as context (1–200).',
      'settings.limit.save': 'Save limit',
      'settings.whitelist': 'Command whitelist',
      'settings.whitelist.hint': 'Names of /commands allowed to run remotely and silently, comma separated (default goal, plan).',
      'settings.whitelist.save': 'Save whitelist',
      'lan.title': 'This device on the LAN',
      'lan.status': 'LAN listener',
      'lan.ready': 'listening',
      'lan.error': 'LAN listener error',
      'lan.notReady': 'not ready',
      'lan.none': 'No LAN address available',
      'lan.hint': 'Share address:port with a device on the same LAN to pair directly (allow the port in the firewall).',
      'lan.pair.title': 'LAN pairing',
      'lan.pair.addr': 'Other device (ip:port)',
      'lan.pair.connect': 'Connect',
      'lan.pair.hint': 'Or enter the other address + their pairing code on the Pluribus management page.',
      'lan.pair.bad': 'Enter ip:port',
      'lan.pair.failed': 'Pairing failed: wrong code or unreachable address',
      'lan.pair.ok': 'Paired',
      'lan.pair.expires': 'Pairing code valid for {minutes} min',
      'at.button': '@ dispatch',
      'at.title': 'Dispatch to whom?',
      'at.hint': 'Pick one to insert @name; commands go after the @',
      'at.search': 'Search members, groups…',
      'at.all': 'Everyone',
      'at.all.sub': 'Includes this device · each device runs once',
      'at.groups': 'Groups',
      'at.devices': 'Devices',
      'at.group.builtin': 'built-in',
      'at.group.members': '{count} devices',
      'at.manage': 'Manage groups…',
      'at.manage.hint': 'Open the Pluribus management page from the sidebar to manage groups',
      'at.empty': 'No matching members',
      'at.manual': 'Could not insert; type @{name} manually',
      'placeholder.hint': '@ dispatch · commands go after the @',
      'placeholder.room': 'In room "{room}"',
      'source.unknown': 'Unknown source',
      'source.type.room': 'Room message',
      'source.type.task': 'Task',
      'source.type.notice': 'Notice',
      'dock.title': 'Pluribus tasks',
      'pair.discovered': 'Nearby devices',
      'pair.discovered.empty': 'No Pluribus devices discovered on the LAN yet (broadcast every 5 s)',
      'pair.lastSeen': 'last seen {time}',
      'pair.invite': 'Invite to pair',
      'pair.invite.sent': 'Pairing invite sent to {name}; waiting for them to accept',
      'pair.invite.undelivered': 'The invite was not delivered',
      'pair.invite.legacy': 'The other device is on an older version; use QR or manual pairing instead',
      'pair.invite.failed': 'Could not send the pairing invite',
      'pair.invite.notDiscovered': 'Device not discovered; refresh and try again',
      'pair.myCode': 'My pairing code',
      'pair.myCode.generate': 'Generate code',
      'pair.myCode.hint': 'Give this code or QR to the other device (one-time; generating again replaces it).',
      'pair.qr.hint': 'Have the other device scan this QR code with its camera (or in its Pluribus → Pairing); you can also just read out the address + code below.',
      'pair.manual': 'Enter pairing info · join us',
      'pair.manual.code': 'Their pairing code',
      'pair.input.ip': 'Their IP',
      'pair.input.ipPlaceholder': '192.168.1.114',
      'pair.input.port': 'Port',
      'pair.input.portPlaceholder': '8080',
      'pair.input.uri': 'Pairing URI',
      'pair.input.uriHint': 'Paste the http://…/pair?... link from the other screen or QR (pluribus://pair?... also works).',
      'pair.input.hint': 'Pick any one of the three: ① IP + port + 6-digit code; ② paste a full pairing URI; ③ paste ip:port into the IP field.',
      'pair.input.needIp': 'Enter the other device\'s IP',
      'pair.input.badPort': 'Enter a valid port (1-65535)',
      'pair.input.needCode': 'Enter the 6-digit pairing code',
      'pair.input.uriNoCode': 'The link carries no pairing code; generate a new QR on the device',
      'pair.input.codeLabel': '6-digit pairing code',
      'pair.input.codeDigit': 'Pairing code digit {n}',
      'pair.paste.label': 'Paste pairing link',
      'pair.paste.placeholder': 'http://…/pair?... or pluribus://pair?...',
      'pair.paste.connect': 'Connect',
      'pair.paste.invalid': 'Invalid pairing link',
      'pair.paste.hint': 'Paste the http://…/pair?... link from the other device\'s page or QR (pluribus://pair?... also works) and click Connect.',
      'pair.card.refresh': 'Refresh',
      'pair.card.pin': 'Pin',
      'pair.card.pinned': 'Pinned',
      'pair.card.name': 'Device name',
      'pair.card.id': 'Device ID',
      'pair.card.ip': 'IP address',
      'pair.card.code': 'Current pairing code',
      'pair.card.expired': 'Expired — click Refresh to generate a new code',
      'pair.card.burned': 'Invalidated — generate a new code',
      'pair.card.none': 'Not generated',
      'pair.card.incomingHold': 'An incoming pairing invite is in progress; keeping the current code',
      'pair.card.autoHint': 'Entering this page generates a new code; it rotates every 10 minutes.',
      'pair.card.pinnedHint': 'Pinned: entering this page does not regenerate the code; while you stay here it still rotates every 10 minutes, or click Refresh now.',
      'pair.card.expires': 'Valid until {time}',
      'pair.card.uri': 'Pairing link',
      'pair.card.copy': 'Copy',
      'pair.outgoing.title': 'Sent invites',
      'pair.outgoing.pair': 'Pair',
      'pair.outgoing.cancel': 'Cancel',
      'pair.outgoing.ok': 'Paired',
      'pair.outgoing.code': 'Pairing code',
      'pair.outgoing.codePlaceholder': '6-digit pairing code',
      'pair.outgoing.expires': 'valid until {time}',
      'pair.outgoing.empty': 'No sent invites',
      'pair.pending': 'Pending pairing invites',
      'pair.pending.empty': 'No pending pairing invites',
      'pair.pending.code': 'Their pairing code',
      'pair.pending.codeShown': 'Agreed — waiting for the other device to enter the code',
      'pair.pending.waiting': 'Waiting for your agreement',
      'pair.pending.accept': 'Agree',
      'pair.pending.reject': 'Reject',
      'pair.pending.expires': 'valid until {time}',
      'pair.pending.codeRequired': 'Enter their pairing code',
      'pair.pending.failed': 'Pairing failed; you can retry',
      'pair.request.title': 'Pluribus pairing request',
      'pair.request.from': 'from {name}',
      'pair.request.localCode': 'My pairing code (send to them)',
      'pair.request.localCode.hint': 'They enter this code in their dialog; you enter their code below',
      'pair.request.newCode': 'New code',
      'pair.request.otherCode': 'Their pairing code',
      'pair.request.otherCode.placeholder': '6-digit pairing code',
      'pair.request.codeRequired': 'Enter their pairing code',
      'pair.request.accept': 'Agree',
      'pair.request.reject': 'Reject',
      'pair.request.dial': 'Pair',
      'pair.request.cancel': 'Cancel',
      'pair.request.close': 'Close',
      'pair.request.code': 'Pairing code',
      'pair.request.waiting': 'Waiting for the other device to agree…',
      'pair.request.acceptedWaiting': 'Agreed — waiting for the other device to enter the pairing code',
      'pair.request.acceptedHint': 'The other device agreed — enter its pairing code',
      'pair.request.legacy': 'The other device is on an older version; use QR or manual pairing instead',
      'pair.request.expired': 'The invite has expired',
      'pair.request.peerRejected': 'The other device rejected the pairing invite',
      'pair.request.failed': 'Pairing failed; you can retry',
      'pair.request.expires': 'valid until {time}',
      'pair.request.more': '{count} more pairing requests',
      'pair.fail.no-code-open': 'The other device has no open pairing code yet; ask them to tap Agree',
      'pair.fail.code-mismatch': 'The pairing code is incorrect',
      'pair.fail.code-expired': 'The pairing code expired; ask the other device to refresh it',
      'pair.fail.code-burned': 'The pairing code was invalidated; ask the other device to generate a new one',
      'pair.fail.blocked': 'This device has been blocked by the other device',
      'pair.fail.timeout': 'Connection timed out',
      'pair.fail.unreachable': 'Could not reach the other device',
      'pair.fail.not-accepted': 'The other device has not agreed yet; wait for it to accept before entering the code',
      'pair.fail.invite-missing': 'The invite is missing or expired',
      'pair.fail.code-required': 'Enter the pairing code',
      'pair.fail.undelivered': 'The invite could not be delivered; try again',
      'pair.fail.no-endpoint': 'The invite has no reachable LAN address',
      'pair.fail.lan-off': 'The LAN listener on this device is not running',
      'pair.fail.outgoing': 'You cannot respond to your own outgoing invite',
      'pair.fail.missing-signature': 'Identity verification failed',
      'pair.fail.bad-signature': 'Identity verification failed',
      'pair.fail.unknown': 'Pairing failed; please try again',
      'pair.fail.invalid-host-port': 'Enter a valid IP and port',
      'pair.fail.lan-off': 'The LAN listener on this device is not running',
      'pair.fail.refused': 'Connection refused (port closed)',
      'pair.fail.bad-probe': 'This device does not support pairing search (older version); enter the code directly',
      'pair.fail.self': 'You cannot connect to this device itself',
      'pair.probe.found': 'Device found: {name}',
      'pair.probe.title': 'Find a device',
      'pair.probe.hint': 'Fill in IP and port (no code yet) and tap Search to see if it is a Pluribus device.',
      'pair.probe.search': 'Search',
      'pair.probe.searching': 'Searching…',
      'pair.probe.foundLabel': 'Device found',
      'pair.probe.clickToPair': 'Click to pair',
      'pair.probe.codePrompt': 'Enter the 6-digit code shown on the other device',
      'pair.probe.code': 'Code on their screen',
      'pair.probe.pair': 'Pair',
      'pair.probe.cancel': 'Cancel',
      'pair.probe.endpoints': 'Address',
      'pair.personal.title': 'Personal info',
      'pair.personal.unset': 'Not set',
      'pair.personal.userId': 'User ID',
      'pair.personal.scan': 'Scan to add',
      'pair.personal.save': 'Save',
      'pair.personal.saving': 'Saving…',
      'pair.personal.saved': 'Profile saved',
      'pair.personal.saveFailed': 'Save failed',
      'pair.personal.loadFailed': 'Could not load the local profile',
      'pair.personal.name': 'Name',
      'pair.personal.namePlaceholder': 'A name for this device (no @)',
      'pair.personal.hint': 'A local profile to tell devices/agents apart; stored on this device and shared with paired devices in its card.',
      'pair.personal.err.empty': 'Name must not be empty',
      'pair.personal.err.at': 'Name must not contain @',
      'pair.personal.err.long': 'Name must be at most 32 characters',
      'confirm.again': 'Click again to confirm',
      'confirm.cancel': 'Cancel',
      'global.refresh': 'Refresh',
      'global.autoRefresh': 'Refreshes every 2s',
      'global.deviceId': 'Device ID',
      'global.devices': 'Devices',
      'global.noPeers': 'No other devices yet — pair one first',
      'global.rooms': 'Rooms',
      'global.noRooms': 'No rooms yet — create one below',
      'global.members': '{count} members',
      'global.open': 'Open session',
      'global.markRead': 'Mark read',
      'global.unbound': 'Not bound to a local session',
      'global.tasks': 'Tasks',
      'global.noTasks': 'No Pluribus tasks yet',
      'global.from': 'from {name}',
      'global.active': 'In progress',
      'global.recent': 'Recently finished',
      'room.members': 'Members',
      'room.unread': '{count} new',
      'room.manage.new': 'New room',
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
      'room.delete': 'Delete room',
      'room.delete.confirm': 'Click again: delete room',
      'room.kick': 'Remove member',
      'room.kick.confirm': 'Click again: remove member',
      'room.owner': 'owner',
      'devices.remove': 'Unpair',
      'devices.remove.confirm': 'Click again: unpair',
      'devices.block': 'Block',
      'devices.block.confirm': 'Click again: block',
      'devices.blocked': '{count} blocked',
      'devices.unblock': 'Unblock',
      'devices.unblock.hint': 'The device can pair again; its old room memberships are not restored.',
      'devices.offline': 'offline',
      'devices.ip': 'IP',
      'devices.port': 'Port',
      'devices.discovered': 'Discovered devices',
      'devices.paired': 'Paired devices',
      'devices.connected': 'Connected',
      'devices.discoveredCount': '{count} discovered',
      'group.title': 'Groups',
      'group.builtin': 'built-in',
      'group.builtin.local': 'Local',
      'group.builtin.hint': 'Built-in "本地" (Local) dispatches to this device only; read-only; @本地 selects it.',
      'group.new': 'New group',
      'group.name': 'Group name',
      'group.namePlaceholder': 'e.g. Frontend',
      'group.members': 'Member devices',
      'group.create': 'Create group',
      'group.save': 'Save group',
      'group.delete': 'Delete group',
      'group.delete.confirm': 'Click again: delete group',
      'group.empty': 'No shared groups yet',
      'admin.subtitle': '@ dispatch · native conversation · auto-discovery pairing',
      'admin.section.local': 'This device',
      'admin.section.personal': 'Personal info',
      'admin.section.pair': 'Pairing',
      'admin.section.devices': 'Devices',
      'admin.section.groups': 'Groups',
      'admin.section.rooms': 'Rooms',
      'admin.section.tasks': 'Tasks',
      'admin.saveName': 'Save name',
      'admin.saved': 'Saved',
      'admin.nameInvalid': 'Name must be non-empty, contain no @ and be at most 32 characters',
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
.pluribus-btn.danger { color:var(--dsw-alias-state-error-primary); box-shadow:inset 0 0 0 0.5px var(--dsw-alias-state-error-primary); }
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
.pluribus-panel-actions { display:flex; gap:6px; align-items:center; flex-wrap:wrap; }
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
.pluribus-global-device { display:flex; align-items:center; gap:6px; padding:4px 0; font-size:12px; flex-wrap:wrap; }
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
/* ---- @ button + member overlay ---- */
.pluribus-at-btn { box-sizing:border-box; display:inline-flex; align-items:center; justify-content:center; width:28px; height:28px; padding:0; border:none; border-radius:var(--dsw-radius-sm); background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:16px; line-height:1; cursor:pointer; }
.pluribus-at-btn:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.pluribus-at-btn.on { background:var(--dsw-alias-interactive-bg-active); color:var(--dsw-alias-label-primary); }
.pluribus-at-btn:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:1px; }
.pluribus-members { position:fixed; left:50%; bottom:120px; transform:translateX(-50%); z-index:1200; box-sizing:border-box; width:min(360px, calc(100vw - 24px)); max-height:min(460px, 60vh); overflow:auto; display:flex; flex-direction:column; gap:2px; padding:6px; border-radius:var(--dsw-radius-lg); background:var(--dsw-menu-surface-fill); -webkit-backdrop-filter:var(--dsw-menu-backdrop-filter); backdrop-filter:var(--dsw-menu-backdrop-filter); box-shadow:var(--dsw-elevation-prominent); }
.pluribus-members-head { padding:4px 6px; }
.pluribus-members-title { font-size:12px; font-weight:600; }
.pluribus-members-search { margin:4px 2px 6px; }
.pluribus-members-section { display:flex; flex-direction:column; gap:1px; padding:2px 0; border-top:0.5px solid var(--dsw-alias-border-l1); }
.pluribus-members-section-title { padding:4px 6px 2px; font-size:11px; color:var(--dsw-alias-label-secondary); }
.pluribus-members-item { display:flex; align-items:center; gap:6px; width:100%; box-sizing:border-box; min-height:30px; padding:4px 8px; border:none; border-radius:var(--dsw-radius-md); background:transparent; color:var(--dsw-alias-label-primary); font:inherit; font-size:13px; text-align:left; cursor:pointer; }
.pluribus-members-item:hover, .pluribus-members-item.active { background:var(--dsw-alias-interactive-bg-hover); }
.pluribus-members-item:focus-visible { outline:2px solid var(--dsw-alias-state-business-primary); outline-offset:-1px; }
.pluribus-members-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.pluribus-members-ep { flex:none; }
/* ---- source header above a pluribus user bubble ---- */
.pluribus-source { display:flex; align-items:center; gap:8px; margin:2px 0 4px; padding:0 2px; font-size:12px; line-height:18px; color:var(--dsw-alias-label-secondary); }
.pluribus-source-avatar { flex:none; display:inline-flex; align-items:center; justify-content:center; width:22px; height:22px; border-radius:50%; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); font-size:11px; font-weight:600; }
.pluribus-source-body { min-width:0; display:flex; flex-direction:column; gap:1px; }
.pluribus-source-line { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.pluribus-source-name { color:var(--dsw-alias-label-primary); font-weight:600; }
.pluribus-source-ep, .pluribus-source-time { color:var(--dsw-alias-label-secondary); }
.pluribus-source-meta { display:flex; gap:6px; flex-wrap:wrap; }
.pluribus-placeholder { color:var(--dsw-alias-label-tertiary); }
/* ---- composer dock: pending tasks + undelivered hints ---- */
.pluribus-dock { display:flex; flex-direction:column; gap:4px; padding:4px 2px; font-size:12px; }
.pluribus-dock-row { display:flex; align-items:center; gap:6px; flex-wrap:wrap; padding:4px 8px; border:0.5px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-md); background:var(--dsw-alias-bg-layer-1); }
.pluribus-dock-text { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.pluribus-dock-error { color:var(--dsw-alias-state-error-primary); }
/* ---- global pairing request dialog ---- */
.pluribus-pair-backdrop { position:fixed; inset:0; z-index:1300; display:flex; align-items:center; justify-content:center; background:rgba(0,0,0,0.28); }
.pluribus-pair-dialog { box-sizing:border-box; width:min(380px, calc(100vw - 24px)); display:flex; flex-direction:column; gap:8px; padding:14px 16px; border-radius:var(--dsw-radius-lg); background:var(--dsw-alias-bg-layer-1); box-shadow:var(--dsw-elevation-prominent); }
.pluribus-pair-title { font-size:14px; font-weight:600; }
.pluribus-pair-from { display:flex; flex-direction:column; gap:2px; }
.pluribus-pair-name { font-size:13px; font-weight:600; }
.pluribus-pair-localcode { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.pluribus-pair-actions { display:flex; gap:6px; justify-content:flex-end; }
.pluribus-pair-error { color:var(--dsw-alias-state-error-primary); font-size:12px; }
/* ---- management page ---- */
.pluribus-confirm { display:inline-flex; align-items:center; gap:4px; }
.pluribus-admin-grid2 { display:grid; grid-template-columns:minmax(0, 1fr) minmax(0, 1fr); gap:10px; }
.pluribus-admin-inline { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.pluribus-admin-inline > .pluribus-input { flex:1; min-width:120px; }
.pluribus-admin-item { display:flex; flex-direction:column; gap:4px; padding:8px 10px; border:0.5px solid var(--dsw-alias-border-l1); border-radius:var(--dsw-radius-md); background:var(--dsw-alias-bg-base); }
.pluribus-admin-itemhead { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.pluribus-admin-sections { display:flex; flex-direction:column; gap:16px; }
.pluribus-name-input { max-width:280px; }
/* ---- personal info card + pairing card extras ---- */
.pluribus-personal { display:flex; align-items:center; gap:10px; }
.pluribus-personal-avatar { width:36px; height:36px; font-size:15px; object-fit:cover; }
.pluribus-personal-text { min-width:0; display:flex; flex-direction:column; gap:2px; }
.pluribus-personal-name { font-size:13px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.pluribus-pair-cardcode { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.pluribus-pair-waiting { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.pluribus-pair-shown-code { font-size:20px; letter-spacing:0.18em; padding:4px 10px; }
.pluribus-paste-input { min-width:220px; }
.pluribus-pair-inputrow { display:flex; gap:8px; flex-wrap:wrap; }
.pluribus-pair-ipfield { flex:1 1 200px; }
.pluribus-pair-portfield { flex:0 0 110px; }
.pluribus-pair-codecells { display:flex; gap:6px; flex-wrap:wrap; }
.pluribus-pair-code-cell { width:36px; height:44px; text-align:center; font-size:20px; font-weight:600; padding:0; }
.pluribus-pair-code-cell.filled { border-color:var(--dsw-alias-border-l3); }
.pluribus-pair-uriline { align-items:center; }
.pluribus-pair-uri-row { word-break:break-all; font-size:11px; flex:1; min-width:160px; }
/* ---- pairing QR code ---- */
.pluribus-pair-qr { display:flex; align-items:flex-start; gap:12px; flex-wrap:wrap; margin-top:6px; }
.pluribus-pair-qrcode { flex:none; border-radius:var(--dsw-radius-md); border:0.5px solid var(--dsw-alias-border-l1); background:#fff; }
.pluribus-pair-qrtext { flex:1; min-width:180px; display:flex; flex-direction:column; gap:4px; }
.pluribus-pair-uri { word-break:break-all; font-size:11px; }
@media (max-width: 760px) { .pluribus-admin-grid2 { grid-template-columns:minmax(0, 1fr); } }
`

    function call(ctx, method, payload, signal) {
      const conn = ctx.connection || ctx.get?.('connection')
      if (!conn?.rpc?.call) return Promise.reject(new Error('connection rpc unavailable'))
      return conn.rpc.call('/api', 'pluribus', { method, payload }, signal).then((result) => {
        if (result && result.ok === true) {
          if (method === 'events.poll') {
            noteBoundSessions(result.value)
            noteMentionCache(result.value)
          }
          return result.value
        }
        const message = result?.error?.message || 'pluribus call failed'
        const err = new Error(message)
        err.code = result?.error?.code
        throw err
      })
    }

    /**
     * Session ids currently bound to a room, as of the last events.poll any
     * component received. The placeholder chain's owner props carry nothing but
     * `sessionId` (and its selector must stay a pure function of them), so this
     * module-level mirror is how the selector tells a bound session from an
     * unbound one — otherwise the @ hint replaced the native placeholder of
     * every composer, including home and unbound sessions.
     */
    const boundSessions = new Set()

    function noteBoundSessions(snapshot) {
      const bindings = snapshot && typeof snapshot === 'object' ? snapshot.bindings : null
      if (!bindings || typeof bindings !== 'object') return
      boundSessions.clear()
      for (const [sessionId, binding] of Object.entries(bindings)) {
        if (sessionId && binding && binding.roomId) boundSessions.add(sessionId)
      }
    }

    // ---------------------------------------------------------------- @ trigger source cache
    // Mirror of the last events.poll roster for the native @ trigger source
    // (ctx.inputTriggers). Like boundSessions this is module-level state fed
    // from call('events.poll'); malformed snapshots NEVER clear a good cache.
    let mentionCache = { status: null, peers: [], groups: [] }
    let mentionCacheSig = ''
    let mentionLexiconNames = Object.freeze([])
    let mentionWarmInflight = false
    let mentionWarmDone = false
    let mentionCtx = null
    const mentionLexiconListeners = new Set()

    /** Pure ASCII mention-safe names only: scanTextRefs matches /[\w-]+/ (ASCII). */
    const MENTION_ASCII_RE = /^[A-Za-z0-9_-]+$/

    function mentionLexiconOf(status, peers, groups) {
      const out = []
      const seen = new Set()
      const add = (value) => {
        if (typeof value !== 'string') return
        const name = value.trim()
        if (!name || seen.has(name) || !MENTION_ASCII_RE.test(name)) return
        seen.add(name)
        out.push(name)
      }
      const st = status && typeof status === 'object' ? status : {}
      add(st.deviceName)
      add(st.deviceId)
      for (const p of Array.isArray(peers) ? peers : []) {
        if (!p || typeof p !== 'object') continue
        add(p.name)
        add(p.deviceId)
      }
      for (const g of Array.isArray(groups) ? groups : []) {
        if (!g || typeof g !== 'object') continue
        add(g.name)
      }
      return Object.freeze(out)
    }

    function mentionLexicon() {
      return mentionLexiconNames
    }

    function subscribeMentionLexicon(_session, listener) {
      if (typeof listener !== 'function') return () => {}
      mentionLexiconListeners.add(listener)
      return () => { mentionLexiconListeners.delete(listener) }
    }

    function notifyMentionLexicon() {
      for (const fn of [...mentionLexiconListeners]) {
        try { fn() } catch { /* a listener must never break the cache update */ }
      }
    }

    /**
     * Feed one events.poll snapshot into the module-level mention cache.
     * Per-field tolerance: a missing/non-array peers/groups or non-object
     * status keeps the previous value; malformed entries are dropped/sanitized.
     * Returns true when the cache actually changed (and listeners were notified).
     */
    function noteMentionCache(snapshot) {
      const s = snapshot && typeof snapshot === 'object' ? snapshot : null
      if (!s) return false
      const hasPeers = Array.isArray(s.peers)
      const hasGroups = Array.isArray(s.groups)
      const hasStatus = Boolean(s.status && typeof s.status === 'object')
      if (!hasPeers && !hasGroups && !hasStatus) return false
      let status = mentionCache.status
      if (hasStatus) {
        const raw = s.status
        const rawId = typeof raw.deviceId === 'string' ? raw.deviceId : ''
        const rawName = typeof raw.deviceName === 'string' ? raw.deviceName : ''
        // A status object whose identity fields are all malformed is treated as a
        // malformed snapshot: keep the previous good status rather than wiping it.
        if (rawId || rawName) status = { ...raw, deviceId: rawId, deviceName: rawName }
      }
      let peers = mentionCache.peers
      if (hasPeers) {
        const cleanPeers = s.peers
          .filter(p => p && typeof p === 'object' && typeof p.deviceId === 'string' && p.deviceId.length > 0)
          .map(p => ({ ...p, deviceId: p.deviceId, name: typeof p.name === 'string' && p.name ? p.name : p.deviceId }))
        // A NON-EMPTY array with zero usable entries is a malformed snapshot (keep
        // the good cache); a genuinely empty array means "no peers".
        if (cleanPeers.length > 0 || s.peers.length === 0) peers = cleanPeers
      }
      let groups = mentionCache.groups
      if (hasGroups) {
        const cleanGroups = s.groups
          .filter(g => g && typeof g === 'object' && typeof g.id === 'string' && g.id.length > 0 && typeof g.name === 'string' && g.name.length > 0)
          .map(g => ({
            ...g,
            id: g.id,
            name: g.name,
            memberDeviceIds: Array.isArray(g.memberDeviceIds) ? g.memberDeviceIds.filter(id => typeof id === 'string') : [],
          }))
        if (cleanGroups.length > 0 || s.groups.length === 0) groups = cleanGroups
      }
      const nextLex = mentionLexiconOf(status, peers, groups)
      const nextSig = JSON.stringify([status, peers, groups, nextLex])
      if (nextSig === mentionCacheSig) return false
      mentionCache = { status, peers, groups }
      mentionCacheSig = nextSig
      mentionLexiconNames = nextLex
      notifyMentionLexicon()
      return true
    }

    function __resetMentionCache() {
      mentionCache = { status: null, peers: [], groups: [] }
      mentionCacheSig = ''
      mentionLexiconNames = Object.freeze([])
      mentionWarmInflight = false
      mentionWarmDone = false
      mentionLexiconListeners.clear()
    }

    /** One @ menu row from a memberSections/flattenMembers item (token has no leading @). */
    function mentionCandidate(item) {
      const token = String(item?.token ?? item?.name ?? '')
      let description = ''
      if (item?.kind === 'all') description = '全体成员'
      else if (item?.kind === 'group') description = `${Array.isArray(item.memberDeviceIds) ? item.memberDeviceIds.length : 0} 台设备`
      else if (item?.kind === 'device') description = item.isSelf ? '本机' : (item.endpoint || (item.online === false ? '离线' : '在线'))
      const value = JSON.stringify({
        kind: item?.kind || '', token, label: token,
        deviceId: item?.deviceId || '', id: item?.id || '',
      })
      return { name: token, label: token, description, value }
    }

    /**
     * Native "@" InputTriggerSource: the same members/groups as the @ button,
     * but as a real DSH reference chip (trigger source) + ASCII lexicon for
     * plain-text decoration. Teams/mentions stay one vocabulary:
     * memberSections tokens have no leading @; the chip's clipboardText/ref are
     * the full "@name" mention token pluribus parseMentions reads.
     */
    const mentionSource = {
      trigger: '@',
      name: 'pluribus',
      showGroupTitle: false,
      async candidates(session, req) {
        const query = typeof req?.query === 'string' ? req.query : ''
        const signal = req?.signal
        const aborted = () => Boolean(signal && signal.aborted)
        if (aborted()) return []
        if (!mentionCache.status) {
          try {
            const snap = await call(mentionCtx, 'events.poll', {})
            if (aborted()) return []
            noteMentionCache(snap)
          } catch { return [] }
        }
        if (aborted()) return []
        const sections = memberSections({ status: mentionCache.status, peers: mentionCache.peers, groups: mentionCache.groups, query })
        return flattenMembers(sections).map(mentionCandidate)
      },
      onPick(pick) {
        const candidate = pick?.candidate
        let parsed = null
        try {
          parsed = typeof candidate?.value === 'string' && candidate.value ? JSON.parse(candidate.value) : null
        } catch { parsed = null }
        const rawToken = parsed && typeof parsed.token === 'string' && parsed.token
          ? parsed.token
          : (typeof candidate?.name === 'string' ? candidate.name : '')
        const token = rawToken.replace(/^@+/, '')
        if (!token) return undefined
        const mention = `@${token}`
        // No `appearance`: an undefined glyph makes ReferenceChip render the @ marker.
        return { insert: { source: 'pluribus', ref: mention, label: token, clipboardText: mention } }
      },
      lexicon() {
        return mentionLexiconNames
      },
      subscribeLexicon(_session, listener) {
        return subscribeMentionLexicon(_session, listener)
      },
      warm() {
        // Prewarm once per cache lifetime; fire-and-forget with a concurrency guard.
        if (mentionCache.status || mentionWarmInflight || mentionWarmDone) return
        mentionWarmInflight = true
        mentionWarmDone = true
        try {
          Promise.resolve(call(mentionCtx, 'events.poll', {})).then((snap) => {
            noteMentionCache(snap)
          }).catch(() => {}).then(() => { mentionWarmInflight = false })
        } catch { mentionWarmInflight = false }
      },
      codec: {
        clipboardText: ref => String(ref ?? ''),
        serialize: ref => Promise.resolve(String(ref ?? '')),
      },
    }

    // ------------------------------------------------------------ pure helpers
    // Kept React-free so tests/client.test.mjs can exercise them in a VM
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

    /** Best-effort "ip:port" for one device card (self status / peer / discovery record). */
    function deviceEndpoint(device) {
      if (!device || typeof device !== 'object') return ''
      const eps = Array.isArray(device.lanEndpoints) ? device.lanEndpoints : []
      for (const ep of eps) {
        if (ep && ep.host && ep.port) return `${ep.host}:${ep.port}`
      }
      const port = Number(device.lanPort || 0)
      const addrs = Array.isArray(device.lanAddrs) ? device.lanAddrs : []
      if (port && addrs.length) return `${addrs[0]}:${port}`
      return device.address ? String(device.address) : ''
    }

    /** Every "ip:port" endpoint advertised by a pairing invite's sender. */
    function inviteEndpoints(invite) {
      const from = invite?.from || {}
      const port = Number(from.lanPort || 0)
      const addrs = Array.isArray(from.lanAddrs) ? from.lanAddrs : []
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

    /** Immutable add/remove for the checkbox selection arrays. */
    function toggleId(ids, id) {
      const list = Array.isArray(ids) ? ids : []
      return list.includes(id) ? list.filter(x => x !== id) : [...list, id]
    }

    /** Snapshot fields shared by the management page and the composer dock. */
    function pickSnapshotFields(snapshot, base) {
      const s = snapshot && typeof snapshot === 'object' ? snapshot : {}
      const b = base && typeof base === 'object' ? base : {}
      const arr = (key) => (Array.isArray(s[key]) ? s[key] : (Array.isArray(b[key]) ? b[key] : []))
      return {
        status: s.status || b.status || null,
        rooms: arr('rooms'),
        peers: arr('peers'),
        tasks: arr('tasks'),
        groups: arr('groups'),
        discovered: arr('discovered'),
        pendingInvites: arr('pendingInvites'),
        outgoingInvites: arr('outgoingInvites'),
        pairFailure: s.pairFailure !== undefined ? s.pairFailure : (b.pairFailure !== undefined ? b.pairFailure : null),
        lastPairRejection: s.lastPairRejection !== undefined ? s.lastPairRejection : (b.lastPairRejection !== undefined ? b.lastPairRejection : null),
        blocked: arr('blocked'),
        reads: s.reads && typeof s.reads === 'object' ? s.reads : (b.reads && typeof b.reads === 'object' ? b.reads : {}),
      }
    }

    /**
     * Merge one events.poll snapshot into the session view state WITHOUT dropping
     * fields another fetch owns. Kept for backward compatibility; the native
     * conversation now renders the rows itself (the old tab is gone).
     */
    function applySnapshot(prev, snap, sessionId) {
      const base = prev && typeof prev === 'object' ? prev : {}
      const snapshot = snap && typeof snap === 'object' ? snap : {}
      const bindings = snapshot.bindings && typeof snapshot.bindings === 'object' ? snapshot.bindings : null
      return {
        ...base,
        ...pickSnapshotFields(snapshot, base),
        binding: bindings ? (bindings[sessionId] || null) : (base.binding || null),
        messages: Array.isArray(base.messages) ? base.messages : [],
      }
    }

    function sameBinding(a, b) {
      if (!a && !b) return true
      if (!a || !b) return false
      return a.roomId === b.roomId
    }

    /**
     * Merge an events.poll snapshot for the root-scoped management page. Never
     * drops bindings; never owns any edit draft (name/group/room drafts live in
     * separate React state so a poll can never overwrite them).
     */
    function applyPanelSnapshot(prev, snap) {
      const base = prev && typeof prev === 'object' ? prev : {}
      const snapshot = snap && typeof snap === 'object' ? snap : {}
      const bindings = snapshot.bindings && typeof snapshot.bindings === 'object'
        ? snapshot.bindings
        : (base.bindings && typeof base.bindings === 'object' ? base.bindings : {})
      return { ...base, ...pickSnapshotFields(snapshot, base), bindings }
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

    /** Switch the main column to the Pluribus management page (sidebar entry id "pluribus"). */
    function openManagePage(ctx) {
      try {
        const serviceName = 'layout'
        const layout = (typeof ctx?.get === 'function' ? ctx.get(serviceName) : null) ?? ctx?.[serviceName]
        if (typeof layout?.selectPanel === 'function') { layout.selectPanel('pluribus'); return true }
      } catch { /* fall through */ }
      return false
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

    // ----- @ member overlay helpers

    /**
     * Rows for the @ member overlay: 全体成员 / 分组 / 设备, filtered by `query`.
     * `token` is the plain text inserted after "@" (no markup, no chips).
     */
    function memberSections({ status, peers, groups, query } = {}) {
      const q = String(query || '').trim().toLowerCase()
      const selfId = status?.deviceId || ''
      const selfName = status?.deviceName || selfId || ''
      const selfEndpoint = lanEndpointLabels(status)[0] || ''
      const devices = (selfId || selfName)
        ? [{ kind: 'device', deviceId: selfId, name: selfName, token: selfName, transport: 'self', online: true, endpoint: selfEndpoint, isSelf: true }]
        : []
      for (const p of Array.isArray(peers) ? peers : []) {
        if (!p || !p.deviceId || p.deviceId === selfId) continue
        const name = p.name || p.deviceId
        devices.push({
          kind: 'device', deviceId: p.deviceId, name, token: name,
          transport: p.transport || '', online: p.online !== false,
          endpoint: deviceEndpoint(p), isSelf: false,
        })
      }
      const groupRows = [{ kind: 'group', id: 'local', name: '本地', token: '本地', memberDeviceIds: selfId ? [selfId] : [], builtin: true }]
      for (const g of Array.isArray(groups) ? groups : []) {
        if (!g || !g.id || !g.name) continue
        groupRows.push({
          kind: 'group', id: g.id, name: g.name, token: g.name,
          memberDeviceIds: Array.isArray(g.memberDeviceIds) ? g.memberDeviceIds : [], builtin: false,
        })
      }
      const hit = (row, extra) => !q || `${row.name} ${extra || ''}`.toLowerCase().includes(q)
      const allRow = { kind: 'all', id: 'all', name: '全体成员', token: '全体成员' }
      return {
        query: q,
        all: hit(allRow) ? allRow : null,
        groups: groupRows.filter(g => hit(g, String(g.memberDeviceIds.length))),
        devices: devices.filter(d => hit(d, d.endpoint || '')),
      }
    }

    /** Flatten memberSections into the keyboard order (all → groups → devices). */
    function flattenMembers(sections) {
      const out = []
      if (sections?.all) out.push(sections.all)
      for (const g of sections?.groups || []) out.push(g)
      for (const d of sections?.devices || []) out.push(d)
      return out
    }

    /**
     * Insert "@name " as PLAIN TEXT into the native composer.
     * 1) inputActions.insertText(text, inputActions.captureInsertion()) — revision guarded
     * 2) inputActions.setDraft(text) — replace the whole draft (documented DSH InputActions API)
     * 3) give up → the caller shows the "type it manually" hint
     * Returns { ok, via: 'insertText'|'setDraft'|'manual', text }.
     */
    function insertPlainMention(inputActions, name) {
      const text = `@${name} `
      try {
        if (inputActions && typeof inputActions.insertText === 'function' && typeof inputActions.captureInsertion === 'function') {
          const span = inputActions.captureInsertion()
          const ok = inputActions.insertText(text, span)
          if (ok !== false) return { ok: true, via: 'insertText', text }
        }
      } catch { /* fall through to setDraft */ }
      try {
        if (inputActions && typeof inputActions.setDraft === 'function') {
          inputActions.setDraft(text)
          return { ok: true, via: 'setDraft', text }
        }
      } catch { /* fall through to manual */ }
      return { ok: false, via: 'manual', text }
    }

    // ---------------------------------------------------------------- pairing card state / pin / refresh

    /** Auto-rotation period of the per-device pairing code (matches PAIR_CODE_TTL_MS on the Host). */
    const PAIR_REFRESH_MS = 10 * 60 * 1000

    /**
     * ONE global pin flag for the whole app: the pairing code is a single
     * per-device identity (one Host code shared by every session/page), so
     * "pinned" is intentionally cross-session / cross-page and survives
     * navigation — it is never persisted to state.json and never cleared by
     * unmounting the management page. Not pinned: entering the page asks the
     * Host for a fresh code (`lan.pairCode {}`); pinned: entering does not.
     * While the page stays mounted the 10-minute rotation interval runs in
     * both modes (the Host still keeps a code held by a live incoming invite).
     */
    const pairCardStore = {
      pinned: false,
      // Last `lan.pairCode` result seen anywhere. Kept module-level so a pinned
      // page re-entry can show the same code the Host kept without calling
      // lan.pairCode again; never persisted to state.json.
      lastInfo: null,
      listeners: new Set(),
      infoListeners: new Set(),
      isPinned() { return this.pinned },
      info() { return this.lastInfo },
      setInfo(value) {
        this.lastInfo = value && typeof value === 'object' ? value : null
        return this.lastInfo
      },
      /** Subscribe to `lastInfo` changes (the pinned page-less rotator publishes here). */
      subscribeInfo(fn) {
        if (typeof fn !== 'function') return () => {}
        this.infoListeners.add(fn)
        return () => { this.infoListeners.delete(fn) }
      },
      emitInfo() {
        for (const fn of [...this.infoListeners]) { try { fn(this.lastInfo) } catch { /* ignore */ } }
      },
      set(value) {
        const next = Boolean(value)
        if (next === this.pinned) return this.pinned
        this.pinned = next
        for (const fn of [...this.listeners]) { try { fn(next) } catch { /* ignore */ } }
        return this.pinned
      },
      toggle() { return this.set(!this.pinned) },
      subscribe(fn) {
        if (typeof fn !== 'function') return () => {}
        this.listeners.add(fn)
        return () => { this.listeners.delete(fn) }
      },
      reset() { this.lastInfo = null; try { pairPinnedRotator.stop() } catch { /* ignore */ } return this.set(false) },
    }

    /**
     * Pinned-only rotator that keeps running while the user is on OTHER pages
     * (spec 11.1: a pinned card stays available elsewhere but still refreshes by
     * time). The management page's own refresher owns the interval while it is
     * mounted; on unmount of a pinned page this module-level timer takes over and
     * calls `lan.pairCode {}` (no force → the Host still keeps a code held by a
     * live incoming invite). Unpinning stops it.
     */
    const pairPinnedRotator = {
      timer: null,
      ctx: null,
      startedAt: 0,
      start(ctx, opts = {}) {
        this.ctx = ctx || this.ctx
        if (this.timer !== null || !this.ctx) return false
        const setI = typeof opts.setIntervalFn === 'function' ? opts.setIntervalFn : setInterval
        this.timer = setI(() => {
          try {
            Promise.resolve(call(this.ctx, 'lan.pairCode', {})).then((r) => {
              if (r && typeof r === 'object') {
                pairCardStore.setInfo(r)
                pairCardStore.emitInfo()
              }
            }).catch(() => {})
          } catch { /* ignore */ }
        }, PAIR_REFRESH_MS)
        // Node test runner only: never keep the process alive for the page-less
        // rotator (browser timer ids are numbers and have no unref).
        try { this.timer?.unref?.() } catch { /* ignore */ }
        return true
      },
      stop() {
        if (this.timer !== null) { try { clearInterval(this.timer) } catch { /* ignore */ } this.timer = null }
      },
      running() { return this.timer !== null },
    }

    /** Incoming invites that are still live (pending OR accepted-but-not-yet-paired). */
    function liveIncomingInvites(list, nowMs) {
      const now = Number.isFinite(nowMs) ? nowMs : Date.now()
      return (Array.isArray(list) ? list : []).filter(i => i && i.inviteId
        && (i.status === 'pending' || i.status === 'accepted')
        && (!i.expiresAt || Number(i.expiresAt) > now))
    }

    function hasLiveIncoming(list, nowMs) {
      return liveIncomingInvites(list, nowMs).length > 0
    }

    /**
     * Pure view model for the "my pairing info" card, driven by the poll
     * `status.lanPairState` + the `lan.pairCode` result `pairInfo`.
     * States are deliberately distinct: open / expired / burned / none.
     */
    function pairCardView({ status, pairInfo, hasIncoming, pinned, nowMs } = {}) {
      const info = pairInfo && typeof pairInfo === 'object' ? pairInfo : null
      const now = Number.isFinite(nowMs) ? nowMs : Date.now()
      let state = status?.lanPairState || info?.state || 'none'
      if (!['open', 'expired', 'burned', 'none'].includes(state)) state = 'none'
      let code = state === 'open' ? String(info?.code || '') : ''
      // Clock check: a code past its expiresAt is expired even before the poll catches up.
      if (state === 'open' && info?.expiresAt && Number(info.expiresAt) <= now) {
        state = 'expired'
        code = ''
      }
      return {
        state,
        code,
        showCode: state === 'open' && Boolean(code),
        showExpired: state === 'expired',
        showBurned: state === 'burned',
        showNone: state === 'none',
        showGenerate: state === 'none' || state === 'expired' || state === 'burned',
        uri: state === 'open' ? String(info?.uri || '') : '',
        pluribusUri: state === 'open' ? String(info?.pluribusUri || '') : '',
        endpoints: state === 'open' && Array.isArray(info?.endpoints) ? info.endpoints : [],
        expiresAt: state === 'open' ? Number(info?.expiresAt) || 0 : 0,
        pinned: Boolean(pinned),
        hasIncoming: Boolean(hasIncoming),
        canRotate: !hasIncoming,
      }
    }

    /**
     * Deterministic pairing-card refresher used by PluribusPanel (exported so
     * tests drive it without waiting 10 real minutes):
     *   start(): not pinned and no live incoming invite → ONE `lan.pairCode {}`;
     *            then a PAIR_REFRESH_MS interval (runs pinned or not).
     *   tick():  skip while a live incoming invite exists, else `lan.pairCode {}`.
     *   refresh(): manual 「刷新」 → always `lan.pairCode {force:true}`.
     *   stop(): clears the interval (unmount).
     */
    function createPairRefresher({ call: invoke, getState, setIntervalFn, clearIntervalFn, getPinned, onInfo, onError } = {}) {
      let timer = null
      let started = false
      let running = false
      const incomingNow = () => hasLiveIncoming(getState?.()?.pendingInvites)
      const rotate = async (force) => {
        if (running) return undefined
        running = true
        try {
          const r = await invoke('lan.pairCode', force ? { force: true } : {})
          if (typeof onInfo === 'function') onInfo(r)
          return r
        } catch (e) {
          if (typeof onError === 'function') onError(e)
          return undefined
        } finally { running = false }
      }
      const tick = async () => {
        if (incomingNow()) return undefined
        return rotate(false)
      }
      const start = async () => {
        if (started) return
        started = true
        if (!getPinned?.() && !incomingNow()) await rotate(false)
        const setI = setIntervalFn || setInterval
        timer = setI(() => { tick() }, PAIR_REFRESH_MS)
      }
      const stop = () => {
        started = false
        if (timer !== null && timer !== undefined) {
          (clearIntervalFn || clearInterval)(timer)
          timer = null
        }
      }
      return { start, stop, tick, rotate, refresh: () => rotate(true), incomingNow }
    }

    // ---------------------------------------------------------------- pairing URI parser (inlined)

    /**
     * Inline equivalent of src/shared/protocol.js parsePairUri (client.js cannot
     * import ESM): accepts `pluribus://pair?host=…&port=…&code=…&deviceId=…`,
     * bare `?host=…&port=…`, loose `…?host=…&port=…`, and absolute
     * `http(s)://host:port/pair?…` links. No URL/URLSearchParams (vm-safe).
     */
    function decodePairParam(value) {
      const raw = String(value ?? '').replace(/\+/g, ' ')
      try { return decodeURIComponent(raw) } catch { return raw }
    }

    function parsePairQuery(query) {
      const params = {}
      const sep = String.fromCharCode(38)
      for (const part of String(query || '').replace(/^\?/, '').split(sep)) {
        if (!part) continue
        const eq = part.indexOf('=')
        const key = decodePairParam(eq >= 0 ? part.slice(0, eq) : part)
        const value = decodePairParam(eq >= 0 ? part.slice(eq + 1) : '')
        if (key && !(key in params)) params[key] = value
      }
      return params
    }

    function pairParamsResult(params, hostFallback, portFallback) {
      const host = String(params.host ?? '').trim() || String(hostFallback ?? '').trim()
      const portText = params.port !== undefined ? String(params.port).trim() : String(portFallback ?? '').trim()
      if (!host || !/^\d+$/.test(portText)) return null
      const port = Number(portText)
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null
      return {
        host,
        port,
        code: String(params.code ?? '').trim(),
        deviceId: String(params.deviceId ?? '').trim(),
      }
    }

    function parsePairUri(uri) {
      const raw = String(uri ?? '').trim()
      if (!raw) return null
      if (/^https?:\/\//i.test(raw)) {
        // scheme://authority/path?query
        const m = /^https?:\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?/i.exec(raw)
        if (!m) return null
        const pathname = m[2] || '/'
        if (pathname !== '/pair' && pathname !== '/pair/') return null
        const authority = m[1] || ''
        if (!authority || authority.includes('@')) return null
        let host = authority
        let port = ''
        if (authority.startsWith('[')) {
          const close = authority.indexOf(']')
          if (close < 0) return null
          host = authority.slice(0, close + 1)
          port = authority.slice(close + 1).replace(/^:/, '')
        } else {
          const colon = authority.lastIndexOf(':')
          if (colon >= 0) { host = authority.slice(0, colon); port = authority.slice(colon + 1) }
        }
        return pairParamsResult(parsePairQuery(m[3] || ''), host, port)
      }
      let query = ''
      if (raw.startsWith('pluribus://pair')) query = raw.slice('pluribus://pair'.length).replace(/^\?/, '')
      else if (raw.startsWith('?')) query = raw.slice(1)
      else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return null
      else if (raw.includes('host=') && raw.includes('port=')) query = raw.replace(/^.*?\?/, '')
      else return null
      return pairParamsResult(parsePairQuery(query))
    }

    // ---------------------------------------------------------------- local profile helpers

    /** First character of the local profile name (or '?' when unset), upper-cased. */
    function profileInitial(userName) {
      const name = String(userName ?? '').trim()
      return name ? name.slice(0, 1).toUpperCase() : '?'
    }

    /** Stable avatar palette index from the userId hash (no image upload; initial + colour). */
    const PROFILE_AVATAR_COLORS = ['#4f7cff', '#0e9f6e', '#d97706', '#9333ea', '#dc2626', '#0e7490', '#be185d', '#4d7c0f']
    function profileAvatarColor(userId) {
      const id = String(userId ?? '')
      let hash = 0
      for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) >>> 0
      return PROFILE_AVATAR_COLORS[hash % PROFILE_AVATAR_COLORS.length]
    }

    /** Pure validation mirroring core.setProfile (returns an error key or '' when valid). */
    function profileNameError(name) {
      const next = String(name ?? '').trim()
      if (!next) return 'pair.personal.err.empty'
      if (next.includes('@')) return 'pair.personal.err.at'
      if (next.length > 32) return 'pair.personal.err.long'
      return ''
    }

    // ----- source header helper (conversation.chat.user.before)

    /** Which label the source header shows for a pluribus source object. */
    function sourceType(source) {
      if (!source || typeof source !== 'object') return 'room'
      if (source.taskId) return 'task'
      if (source.form === 'notice') return 'notice'
      return 'room'
    }

    /** Pure model for the header above a pluribus user bubble. */
    function sourceHeaderModel(source) {
      const s = source && typeof source === 'object' ? source : {}
      const name = String(s.senderName || s.senderDeviceId || '')
      return {
        name,
        initial: name ? name.slice(0, 1).toUpperCase() : '·',
        endpoint: String(s.senderEndpoint || s.endpoint || ''),
        transport: String(s.senderTransport || s.transport || ''),
        time: s.time ?? s.at ?? null,
        kind: sourceType(s),
        roomName: String(s.roomName || ''),
        seq: s.seq,
        taskId: s.taskId || '',
        summary: String(s.summary || ''),
      }
    }

    // ----- composer dock helper

    /**
     * Tasks the composer dock shows for one session:
     *  - pending: awaiting-confirm tasks addressed to this device (always visible)
     *  - active:  queued/running tasks of this device in the bound room (cancel)
     *  - waiting: outbound placeholders that could not be delivered yet (waiting flag)
     */
    function dockTasks(tasks, opts = {}) {
      const selfId = opts.selfId
      const roomId = opts.roomId || null
      const list = (Array.isArray(tasks) ? tasks : []).filter(t => t && t.id)
      const inRoom = t => !roomId || !t.roomId || t.roomId === roomId
      return {
        pending: list.filter(t => t.status === 'awaiting-confirm' && taskIsLocal(t, selfId)),
        active: list.filter(t => (t.status === 'queued' || t.status === 'running') && taskIsLocal(t, selfId) && inRoom(t)),
        waiting: list.filter(t => t.waiting === true && inRoom(t)),
      }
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

    // ================================================================ native conversation pieces

    // The @ button (conversation.input.left) and the member overlay
    // (conversation.input.overlay) live in two different slot entries, so they
    // share a tiny module-level open-state store keyed by sessionId.
    const atMenu = {
      open: new Map(),
      listeners: new Set(),
      isOpen(sessionId) { return Boolean(this.open.get(sessionId)) },
      set(sessionId, value) {
        const prev = this.isOpen(sessionId)
        if (prev === Boolean(value)) return
        if (value) this.open.set(sessionId, true); else this.open.delete(sessionId)
        for (const fn of [...this.listeners]) { try { fn(sessionId) } catch { /* ignore */ } }
      },
      toggle(sessionId) { this.set(sessionId, !this.isOpen(sessionId)) },
      subscribe(fn) { this.listeners.add(fn); return () => { this.listeners.delete(fn) } },
    }

    function useAtMenu(sessionId) {
      const [open, setOpen] = useState(() => atMenu.isOpen(sessionId))
      useEffect(() => {
        const sync = () => setOpen(atMenu.isOpen(sessionId))
        const off = atMenu.subscribe(sync)
        sync()
        return () => { if (typeof off === 'function') off() }
      }, [sessionId])
      return open
    }

    /** conversation.input.left — the independent @ button. */
    function AtButton(props) {
      const { t, sessionId } = props
      const open = useAtMenu(sessionId)
      return [
        h('style', { key: 'pluribus-at-css' }, css),
        h('button', {
          key: 'pluribus-at-btn', type: 'button',
          className: 'pluribus-at-btn' + (open ? ' on' : ''),
          title: t('at.button'), 'aria-label': t('at.button'),
          'aria-haspopup': 'dialog', 'aria-expanded': open,
          onClick: () => atMenu.toggle(sessionId),
        }, '@'),
      ]
    }

    /**
     * conversation.input.overlay — independent member picker.
     * Only while open: window keydown (↑↓ / Enter / Esc), never touches the
     * native slash-menu (order 0) or command-popup (order 1).
     */
    function MembersOverlay(props) {
      const { t, ctx, sessionId, inputActions } = props
      const open = useAtMenu(sessionId)
      const [state, setState] = useState({ status: null, peers: [], groups: [] })
      const [query, setQuery] = useState('')
      const [active, setActive] = useState(0)
      const [manual, setManual] = useState('')
      const activeRef = useRef(0)
      const itemsRef = useRef([])
      const Portal = typeof props.useDocumentPortal === 'function' ? props.useDocumentPortal() : null

      useEffect(() => {
        if (!open) return
        let alive = true
        let timer = null
        const load = async () => {
          try {
            const snap = await call(ctx, 'events.poll', {})
            if (alive) setState(prev => applyPanelSnapshot(prev, snap))
          } catch { /* keep previous */ }
        }
        load()
        timer = setInterval(load, 4000)
        return () => { alive = false; clearInterval(timer) }
      }, [open, ctx])

      useEffect(() => {
        if (!open) { setQuery(''); setActive(0); setManual('') }
      }, [open])

      const close = useCallback(() => atMenu.set(sessionId, false), [sessionId])

      const sections = memberSections({ status: state.status, peers: state.peers, groups: state.groups, query })
      const items = flattenMembers(sections)
      itemsRef.current = items
      const current = items.length ? Math.min(Math.max(0, active), items.length - 1) : -1

      useEffect(() => { activeRef.current = current }, [current])

      const choose = useCallback((item) => {
        if (!item) return
        if (item.kind === 'manage') {
          if (openManagePage(ctx)) close()
          else setManual(t('at.manage.hint'))
          return
        }
        const res = insertPlainMention(inputActions, item.token || item.name)
        if (res.ok) { setManual(''); close() }
        else setManual(t('at.manual', { name: item.token || item.name }))
      }, [close, ctx, inputActions, t])

      // Keyboard is ours ONLY while the overlay is open; listener is removed on close/unmount.
      useEffect(() => {
        if (!open) return
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
        const onKeyDown = (e) => {
          const key = e?.key
          if (!key) return
          const swallow = () => { if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation() }
          if (key === 'Escape') { swallow(); close(); return }
          if (key === 'ArrowDown' || key === 'ArrowUp') {
            swallow()
            const list = itemsRef.current
            if (!list.length) return
            const cur = activeRef.current
            const next = key === 'ArrowDown' ? (cur + 1) % list.length : (cur - 1 + list.length) % list.length
            activeRef.current = next
            setActive(next)
            return
          }
          if (key === 'Enter') {
            if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return
            swallow()
            const list = itemsRef.current
            if (!list.length) return
            choose(list[Math.min(activeRef.current, list.length - 1)])
          }
        }
        // Capture phase: while open, these keys belong to the member overlay
        // and never reach the native composer (or the native slash menus).
        window.addEventListener('keydown', onKeyDown, true)
        return () => { if (typeof window.removeEventListener === 'function') window.removeEventListener('keydown', onKeyDown, true) }
      }, [open, close, choose])

      if (!open) return null

      const transportTag = (tr) => {
        if (!tr) return null
        const known = tr === 'lan' || tr === 'relay' || tr === 'self'
        const cls = tr === 'lan' ? ' lan' : tr === 'relay' ? ' relay' : ''
        return h('span', { className: `pluribus-tag${cls}` }, t(`transport.${known ? tr : 'unknown'}`))
      }

      const row = (item, index) => {
        const activeRow = index === current
        const label = item.kind === 'all' ? t('at.all') : item.kind === 'manage' ? t('at.manage') : item.name
        const children = []
        if (item.kind === 'device') children.push(h('span', { key: 'dot', className: 'pluribus-dot' + (item.online ? ' on' : '') }))
        children.push(h('span', { key: 'name', className: 'pluribus-members-name' }, label))
        if (item.kind === 'all') children.push(h('span', { key: 'sub', className: 'pluribus-menu-item-meta' }, t('at.all.sub')))
        if (item.kind === 'group' && item.builtin) children.push(h('span', { key: 'bi', className: 'pluribus-tag' }, t('at.group.builtin')))
        if (item.kind === 'group' && !item.builtin) children.push(h('span', { key: 'cnt', className: 'pluribus-menu-item-meta' }, t('at.group.members', { count: item.memberDeviceIds.length })))
        if (item.kind === 'device') {
          if (item.isSelf) children.push(h('span', { key: 'self', className: 'pluribus-tag' }, t('transport.self')))
          else children.push(transportTag(item.transport))
          if (item.endpoint) children.push(h('span', { key: 'ep', className: 'pluribus-members-ep pluribus-muted' }, item.endpoint))
        }
        return h('button', {
          key: `${item.kind}:${item.id || item.deviceId || item.name || 'x'}`,
          type: 'button', role: 'menuitem',
          className: 'pluribus-members-item' + (activeRow ? ' active' : ''),
          onMouseEnter: () => { activeRef.current = index; setActive(index) },
          onClick: () => choose(item),
        }, children)
      }

      const children = [
        h('div', { key: 'head', className: 'pluribus-members-head' },
          h('div', { className: 'pluribus-members-title' }, t('at.title')),
          h('div', { className: 'pluribus-muted' }, t('at.hint')),
        ),
        h('input', {
          key: 'search', className: 'pluribus-input pluribus-members-search', value: query,
          placeholder: t('at.search'), 'aria-label': t('at.search'), autoFocus: true,
          onChange: e => { setQuery(e.target.value); setActive(0) },
        }),
      ]
      if (sections.all) {
        children.push(h('div', { key: 'all', className: 'pluribus-members-section' }, row(sections.all, 0)))
      }
      if (sections.groups.length) {
        const offset = items.indexOf(sections.groups[0])
        children.push(h('div', { key: 'groups', className: 'pluribus-members-section' },
          h('div', { className: 'pluribus-members-section-title' }, t('at.groups')),
          sections.groups.map((g, i) => row(g, offset + i)),
        ))
      }
      if (sections.devices.length) {
        const offset = items.indexOf(sections.devices[0])
        children.push(h('div', { key: 'devices', className: 'pluribus-members-section' },
          h('div', { className: 'pluribus-members-section-title' }, t('at.devices')),
          sections.devices.map((d, i) => row(d, offset + i)),
        ))
      }
      if (!items.length) children.push(h('div', { key: 'empty', className: 'pluribus-members-item pluribus-muted' }, t('at.empty')))
      children.push(h('div', { key: 'manage', className: 'pluribus-members-section' },
        row({ kind: 'manage', id: 'manage', name: t('at.manage') }, items.length),
      ))
      if (manual) children.push(h('div', { key: 'manual', className: 'pluribus-muted', role: 'status' }, manual))

      const panel = h('div', { className: 'pluribus-members', role: 'dialog', 'aria-label': t('at.title') }, children)
      const style = h('style', { key: 'pluribus-members-css' }, css)
      if (Portal) return [style, h(Portal, { key: 'pluribus-members-portal' }, panel)]
      return [style, panel]
    }

    // Durable `pluribus` sources only carry sender ids/names (see Host
    // createPluribusMessage); the endpoint/transport are resolved lazily from
    // events.poll once per short TTL and shared by all headers.
    const sourceInfoByCtx = new WeakMap()

    function sourceInfoFor(ctx) {
      if (!ctx || typeof ctx !== 'object') return { at: 0, status: null, peers: [], inflight: null }
      let info = sourceInfoByCtx.get(ctx)
      if (!info) { info = { at: 0, status: null, peers: [], inflight: null }; sourceInfoByCtx.set(ctx, info) }
      return info
    }

    function refreshSourceInfo(ctx) {
      const info = sourceInfoFor(ctx)
      if (Date.now() - info.at < 5000) return Promise.resolve(info)
      if (info.inflight) return info.inflight
      info.inflight = call(ctx, 'events.poll', {}).then((snap) => {
        info.at = Date.now()
        info.status = snap?.status || null
        info.peers = Array.isArray(snap?.peers) ? snap.peers : []
        return info
      }).catch(() => info).then((value) => { info.inflight = null; return value })
      return info.inflight
    }

    /** Message-time cache for durable pluribus sources: key `${roomId}:${seq}` → ms. */
    const messageTimeByCtx = new WeakMap()

    /** conversation.chat.user.before — the source header above a pluribus user bubble. */
    function SourceHeader(props) {
      const { t, ctx } = props
      const source = props.matched
      const [, bump] = useState(0)
      useEffect(() => {
        if (!ctx) return
        let alive = true
        refreshSourceInfo(ctx).then(() => { if (alive) bump(v => v + 1) })
        return () => { alive = false }
      }, [ctx, source?.senderDeviceId, source?.senderName])
      // The durable source carries no time; resolve it from the room log by seq.
      useEffect(() => {
        if (!ctx || !source?.roomId || source?.seq === undefined || source?.seq === null) return
        if (source.time !== undefined && source.time !== null) return
        let alive = true
        call(ctx, 'room.messages', { roomId: source.roomId, sinceSeq: Number(source.seq) - 1, limit: 1 }).then((page) => {
          const msg = (page && Array.isArray(page.messages) && page.messages[0]) || null
          if (!alive || !msg || !msg.time) return
          const cache = messageTimeByCtx.get(ctx) || new Map()
          cache.set(`${source.roomId}:${source.seq}`, msg.time)
          messageTimeByCtx.set(ctx, cache)
          bump(v => v + 1)
        }).catch(() => { /* time stays unknown */ })
        return () => { alive = false }
      }, [ctx, source?.roomId, source?.seq, source?.time])

      const info = sourceInfoFor(ctx)
      const m = sourceHeaderModel(source)
      let endpoint = m.endpoint
      let transport = m.transport
      let time = m.time
      if (time === null && source?.roomId && source?.seq !== undefined && source?.seq !== null) {
        const cache = messageTimeByCtx.get(ctx)
        const hit = cache && cache.get(`${source.roomId}:${source.seq}`)
        if (hit) time = hit
      }
      const senderId = source?.senderDeviceId
      if (senderId && info.status) {
        if (senderId === info.status.deviceId) {
          if (!endpoint) endpoint = lanEndpointLabels(info.status)[0] || ''
          if (!transport) transport = 'self'
        } else {
          const peer = info.peers.find(p => p && p.deviceId === senderId)
          if (peer) {
            if (!endpoint) endpoint = deviceEndpoint(peer)
            if (!transport) transport = peer.transport || ''
          }
        }
      }
      if (!m.name && senderId) m.name = senderId
      const transportKey = transport === 'lan' ? 'transport.lan' : transport === 'relay' ? 'transport.relay' : transport === 'self' ? 'transport.self' : ''
      return h('div', { className: 'pluribus-source', 'data-pluribus-source': 'true' },
        h('style', null, css),
        h('span', { className: 'pluribus-source-avatar', 'aria-hidden': 'true' }, m.initial),
        h('div', { className: 'pluribus-source-body' },
          h('div', { className: 'pluribus-source-line' },
            h('span', { className: 'pluribus-source-name' }, m.name || t('source.unknown')),
            endpoint ? h('span', { className: 'pluribus-source-ep' }, endpoint) : null,
            transportKey ? h('span', { className: `pluribus-tag ${transport}` }, t(transportKey)) : null,
            h('span', { className: 'pluribus-tag' }, t(`source.type.${m.kind}`)),
            time ? h('span', { className: 'pluribus-source-time' }, stampLabel(time)) : null,
          ),
          (m.roomName || m.seq !== undefined || m.taskId) ? h('div', { className: 'pluribus-source-meta pluribus-muted' },
            m.roomName ? h('span', null, m.roomName) : null,
            m.seq !== undefined && m.seq !== null ? h('span', null, `#${m.seq}`) : null,
            m.taskId ? h('span', null, m.taskId) : null,
          ) : null,
        ),
      )
    }

    const PLACEHOLDER_HINT = Object.freeze({ hint: 'placeholder.hint' })

    /**
     * conversation.input.placeholder chain selector. Still a pure function of
     * the owner (`sessionId` only), but it declines for every session that is
     * not bound to a room — otherwise the @ hint replaced the native
     * placeholder of every composer, including home and unbound sessions.
     */
    function selectPlaceholder(owner) {
      return owner?.sessionId && boundSessions.has(owner.sessionId) ? PLACEHOLDER_HINT : null
    }

    /** conversation.chat.user.before chain selector (pure; legacy xdev rows still render). */
    function selectPluribusSource(owner) {
      const kind = owner?.source?.kind
      return kind === 'pluribus' || kind === 'xdev' ? owner.source : null
    }

    /** conversation.input.placeholder — "@ 派发 · 指令写在 @ 之后" (+ the bound room name). */
    function PlaceholderHint(props) {
      const { t, ctx, sessionId, matched } = props
      const [room, setRoom] = useState('')
      useEffect(() => {
        if (!ctx || !sessionId) return
        let alive = true
        let timer = null
        const load = async () => {
          try {
            const snap = await call(ctx, 'events.poll', {})
            const b = snap?.bindings?.[sessionId]
            const r = (snap?.rooms || []).find(x => x && x.id === b?.roomId)
            if (alive) setRoom(r?.title || '')
          } catch { /* keep previous */ }
        }
        load()
        timer = setInterval(load, 5000)
        return () => { alive = false; clearInterval(timer) }
      }, [ctx, sessionId])
      const hint = t(matched?.hint || 'placeholder.hint')
      return h('span', { className: 'pluribus-placeholder' }, room ? `${t('placeholder.room', { room })} · ${hint}` : hint)
    }

    /** conversation.composer.dock — pending tasks + undelivered hints for this session. */
    function TaskDock(props) {
      const { t, ctx, sessionId } = props
      const [state, setState] = useState({ status: null, tasks: [], bindings: {} })
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')

      const load = useCallback(async () => {
        try {
          const snap = await call(ctx, 'events.poll', {})
          setState(prev => applyPanelSnapshot(prev, snap))
        } catch { /* keep previous */ }
      }, [ctx])

      useEffect(() => {
        let alive = true
        let timer = null
        const tick = async () => {
          if (!alive) return
          await load()
          if (alive) timer = setTimeout(tick, 2000)
        }
        tick()
        return () => { alive = false; clearTimeout(timer) }
      }, [load])

      const act = useCallback(async (method, taskId) => {
        if (busy) return
        setBusy(taskId)
        try { await call(ctx, method, { taskId }); await load(); setError('') }
        catch (e) { setError(e?.message || String(e)) }
        finally { setBusy('') }
      }, [busy, ctx, load])

      const selfId = state.status?.deviceId
      const binding = state.bindings?.[sessionId] || null
      const model = dockTasks(state.tasks, { selfId, roomId: binding?.roomId || null })
      const total = model.pending.length + model.active.length + model.waiting.length
      if (!total) return null

      const rows = []
      for (const task of model.pending) {
        rows.push(h('div', { key: 'p:' + task.id, className: 'pluribus-dock-row' },
          h('span', { className: 'pluribus-tag awaiting-confirm' }, t('task.status.awaiting-confirm')),
          h('span', { className: 'pluribus-dock-text' }, task.instruction || t('task.unnamed')),
          task.fromDeviceId ? h('span', { className: 'pluribus-muted' }, t('task.from', { name: task.fromDeviceId })) : null,
          h('button', { type: 'button', className: 'pluribus-btn sm primary', disabled: busy === task.id, onClick: () => act('task.confirm', task.id) }, t('task.confirm')),
          h('button', { type: 'button', className: 'pluribus-btn sm', disabled: busy === task.id, onClick: () => act('task.deny', task.id) }, t('task.deny')),
        ))
      }
      for (const task of model.active) {
        rows.push(h('div', { key: 'a:' + task.id, className: 'pluribus-dock-row' },
          h('span', { className: `pluribus-tag ${task.status}` }, statusLabel(t, task.status)),
          h('span', { className: 'pluribus-dock-text' }, task.instruction || t('task.unnamed')),
          h('button', { type: 'button', className: 'pluribus-btn sm', disabled: busy === task.id, onClick: () => act('task.cancel', task.id) }, t('task.cancel')),
        ))
      }
      for (const task of model.waiting) {
        rows.push(h('div', { key: 'w:' + task.id, className: 'pluribus-dock-row' },
          h('span', { className: 'pluribus-tag awaiting-confirm' }, t('task.waiting')),
          h('span', { className: 'pluribus-dock-text' }, task.instruction || t('task.unnamed')),
          task.toDeviceId ? h('span', { className: 'pluribus-muted' }, task.toDeviceId) : null,
        ))
      }

      return h('div', { className: 'pluribus-dock', role: 'region', 'aria-label': t('dock.title') },
        h('style', null, css),
        rows,
        error ? h('div', { className: 'pluribus-dock-error', role: 'alert' }, error) : null,
      )
    }

    // ---------------------------------------------------------------- pairing helpers

    /**
     * Map a pair failure reason to a localized message (zh + en dictionaries).
     * `fallback` is the backend `error` string; a non-generic backend message is
     * preferred, else the mapped text, else `pair.fail.unknown`.
     */
    function pairFailureText(t, reason, fallback) {
      const r = String(reason || '')
      const mapped = r ? t(`pair.fail.${r}`) : ''
      const key = `pair.fail.${r}`
      const known = r && mapped && mapped !== key
      const fb = typeof fallback === 'string' ? fallback.trim() : ''
      // A non-generic backend message (core.pairFailureMessage returns Chinese
      // text, or a specific English detail) wins; a bare reason / generic English
      // transport text ("pairing failed", "pair accept not delivered") loses to
      // the localized mapping.
      const hasCjk = /[\u3400-\u9fff]/.test(fb)
      // The Host's own known-reason text is the zh dictionary copy of the same key;
      // in an English UI that must not override the mapped en text.
      const isDictionaryEcho = known && fb === zh[key]
      const generic = !fb || fb === r || fb === 'pluribus call failed' || /^pairing failed/i.test(fb) || !hasCjk || isDictionaryEcho
      if (known && generic) return mapped
      if (fb) return fb
      return known ? mapped : t('pair.fail.unknown')
    }

    /** Backend `{ok:false, reason, error}` → localized message. */
    function pairFailureTextOf(t, res) {
      return pairFailureText(t, res?.reason, res?.error)
    }

    /** The outgoing invite currently shown by the overlay (or the panel): newest first. */
    function outgoingInviteOf(state, dismissed) {
      const list = Array.isArray(state?.outgoingInvites) ? state.outgoingInvites : []
      const skip = Array.isArray(dismissed) ? dismissed : []
      return list.find(i => i && i.inviteId && !skip.includes(i.inviteId)) || null
    }

    /** The incoming invite currently shown by the overlay (or the panel). */
    function incomingInviteOf(state, dismissed) {
      const list = Array.isArray(state?.pendingInvites) ? state.pendingInvites : []
      const skip = Array.isArray(dismissed) ? dismissed : []
      return list.find(i => i && i.inviteId && !skip.includes(i.inviteId)) || null
    }

    /**
     * Pure view model for one invite in the overlay:
     *   mode: 'incoming' (invitee) | 'outgoing' (inviter)
     *   status: 'pending' | 'accepted'
     *   showCode: invitee side shows the code ONLY after accept (or when the
     *             poll snapshot already says accepted)
     *   canTypeCode: inviter side types the code; only once accepted
     *   canSubmit: accepted && !legacy && has a non-empty code
     */
    function pairCardState(invite, opts = {}) {
      const kind = opts.kind === 'outgoing' ? 'outgoing' : 'incoming'
      const i = invite && typeof invite === 'object' ? invite : {}
      const accepted = i.status === 'accepted'
      const legacy = i.legacy === true
      const code = typeof i.code === 'string' ? i.code : ''
      const typed = typeof opts.code === 'string' ? opts.code.trim() : ''
      const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
      const expiresAt = Number(i.expiresAt) || 0
      const expired = Boolean(expiresAt && expiresAt <= nowMs)
      const name = kind === 'outgoing'
        ? (i.to?.name || i.to?.deviceId || '')
        : (i.from?.name || i.from?.deviceId || '')
      return {
        kind, accepted, legacy, expired, code, typed,
        name,
        showCode: kind === 'incoming' && accepted && Boolean(code),
        canTypeCode: kind === 'outgoing' && accepted,
        canSubmit: kind === 'outgoing' && accepted && typed.length > 0,
        waitingText: kind === 'incoming' ? 'pair.request.acceptedWaiting' : 'pair.request.waiting',
      }
    }

    /** shell.overlay — global pairing request dialog (root scope, any page). Two modes:
     *  - INCOMING invite (we are invited): show inviter, 同意 / 拒绝 only. 同意 →
     *    pair.respond {inviteId, accept:true} → show the returned code and wait for
     *    the inviter to type it (never dismiss on success).
     *  - OUTGOING invite (we invited): open immediately after pair.invite, wait for
     *    accept (code input disabled), then type the peer's code → pair.dial.
     *  If both exist, incoming wins. */
    function PairRequestOverlay(props) {
      const { t, ctx } = props
      const [state, setState] = useState({ pendingInvites: [], outgoingInvites: [], lastPairRejection: null })
      const [dismissed, setDismissed] = useState([])
      const [dismissedOut, setDismissedOut] = useState([])
      const [code, setCode] = useState('')
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState('')
      const [nowMs, setNowMs] = useState(() => Date.now())
      const currentRef = useRef(null)
      const modeRef = useRef('incoming')
      const rejectionSeenRef = useRef('')
      const prevOutRef = useRef([])

      const load = useCallback(async () => {
        try {
          const snap = await call(ctx, 'events.poll', {})
          setState(prev => applyPanelSnapshot(prev, snap))
        } catch { /* keep previous */ }
      }, [ctx])

      useEffect(() => {
        let alive = true
        let timer = null
        const tick = async () => {
          if (!alive) return
          await load()
          if (alive) timer = setTimeout(tick, 2000)
        }
        tick()
        return () => { alive = false; clearTimeout(timer) }
      }, [load])

      // 1s local clock for expiry checks (no network).
      useEffect(() => {
        const timer = setInterval(() => setNowMs(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [])

      const invites = Array.isArray(state.pendingInvites) ? state.pendingInvites : []
      const outgoing = Array.isArray(state.outgoingInvites) ? state.outgoingInvites : []
      const liveIncoming = incomingInviteOf(state, dismissed)
      const liveOutgoing = outgoingInviteOf(state, dismissedOut)
      // Incoming first (spec: both → prefer incoming).
      const mode = liveIncoming ? 'incoming' : (liveOutgoing ? 'outgoing' : '')
      const invite = mode === 'incoming' ? liveIncoming : liveOutgoing
      const inviteId = invite?.inviteId || ''
      currentRef.current = invite
      modeRef.current = mode || 'incoming'

      // New invite shown → reset the typed code and any error.
      useEffect(() => {
        if (!inviteId) return
        setCode('')
        setError('')
      }, [inviteId])

      // Expiry: an invite shown past expiresAt gets a notice and is dismissed.
      const expiredNow = Boolean(invite && invite.expiresAt && Number(invite.expiresAt) <= nowMs)
      useEffect(() => {
        if (!invite || !inviteId || !expiredNow) return
        const id = inviteId
        if (mode === 'incoming') {
          setDismissed(prev => (prev.includes(id) ? prev : [...prev, id]))
          setState(prev => ({ ...prev, pendingInvites: (prev.pendingInvites || []).filter(x => x && x.inviteId !== id) }))
        } else {
          setDismissedOut(prev => (prev.includes(id) ? prev : [...prev, id]))
          setState(prev => ({ ...prev, outgoingInvites: (prev.outgoingInvites || []).filter(x => x && x.inviteId !== id) }))
        }
        setNotice(t('pair.request.expired'))
      }, [expiredNow, inviteId, invite, mode, t])

      // Peer rejected our outgoing invite: it disappears from outgoingInvites and
      // lastPairRejection names it → close with a notice. Only when we had actually
      // seen that outgoing invite (a stale rejection from an old session must not
      // pop a notice on every mount).
      useEffect(() => {
        const rej = state.lastPairRejection
        if (!rej || !rej.inviteId || rejectionSeenRef.current === rej.inviteId) return
        if (!prevOutRef.current.includes(rej.inviteId)) return
        rejectionSeenRef.current = rej.inviteId
        setDismissedOut(prev => (prev.includes(rej.inviteId) ? prev : [...prev, rej.inviteId]))
        setNotice(t('pair.request.peerRejected'))
        setError('')
      }, [state.lastPairRejection, t])

      // An outgoing invite that vanished while we were showing it (and was not
      // rejected — e.g. paired elsewhere / cancelled) closes quietly.
      useEffect(() => {
        const ids = new Set(outgoing.map(i => i && i.inviteId).filter(Boolean))
        const prevIds = prevOutRef.current
        prevOutRef.current = [...ids]
        if (!prevIds.length) return
        const rej = state.lastPairRejection
        if (rej && rej.inviteId && prevIds.includes(rej.inviteId) && !ids.has(rej.inviteId)) return
        for (const id of prevIds) {
          if (!ids.has(id)) setDismissedOut(prev => (prev.includes(id) ? prev : [...prev, id]))
        }
      }, [outgoing, state.lastPairRejection])

      const dismissIncoming = useCallback((id) => {
        setDismissed(prev => (prev.includes(id) ? prev : [...prev, id]))
        setState(prev => ({ ...prev, pendingInvites: (prev.pendingInvites || []).filter(x => x && x.inviteId !== id) }))
      }, [])
      const dismissOutgoing = useCallback((id) => {
        setDismissedOut(prev => (prev.includes(id) ? prev : [...prev, id]))
        setState(prev => ({ ...prev, outgoingInvites: (prev.outgoingInvites || []).filter(x => x && x.inviteId !== id) }))
      }, [])

      /** INVITED side: 同意 → pair.respond {inviteId, accept:true}; never sends a code,
       *  never dismisses on success — the dialog switches to the waiting view showing
       *  the code the Host returned (also merged into state so a poll can't hide it). */
      const accept = useCallback(async () => {
        const inv = currentRef.current
        if (!inv || busy || modeRef.current !== 'incoming') return
        setBusy(true)
        setError('')
        setNotice('')
        try {
          const res = await call(ctx, 'pair.respond', { inviteId: inv.inviteId, accept: true })
          if (res && res.ok === false) {
            setError(pairFailureText(t, res.reason, res.error))
            return
          }
          const codeShown = typeof res?.code === 'string' ? res.code : ''
          setState(prev => ({
            ...prev,
            pendingInvites: (prev.pendingInvites || []).map(x => x && x.inviteId === inv.inviteId
              ? { ...x, status: 'accepted', code: codeShown || x.code || '' }
              : x),
          }))
          await load()
        } catch (e) {
          setError(e?.message || t('pair.request.failed'))
        } finally { setBusy(false) }
      }, [busy, ctx, load, t])

      /** INVITED side: 拒绝 → pair.respond {inviteId, accept:false} then close; a newer
       *  pending incoming invite behind it shows next. */
      const reject = useCallback(async () => {
        const inv = currentRef.current
        if (!inv || busy || modeRef.current !== 'incoming') return
        setBusy(true)
        setError('')
        try {
          await call(ctx, 'pair.respond', { inviteId: inv.inviteId, accept: false })
        } catch { /* local dismiss either way */ }
        setBusy(false)
        dismissIncoming(inv.inviteId)
        setNotice('')
      }, [busy, ctx, dismissIncoming])

      /** INVITER side: 配对 → pair.dial {inviteId, code}; success closes, failure stays
       *  open with the mapped reason. */
      const dial = useCallback(async () => {
        const inv = currentRef.current
        if (!inv || busy || modeRef.current !== 'outgoing') return
        const typed = String(code || '').trim()
        if (!typed) { setError(t('pair.fail.code-required')); return }
        setBusy(true)
        setError('')
        try {
          const res = await call(ctx, 'pair.dial', { inviteId: inv.inviteId, code: typed })
          if (res && res.ok === false) {
            setError(pairFailureText(t, res.reason, res.error))
            return
          }
          dismissOutgoing(inv.inviteId)
          setNotice('')
          await load()
        } catch (e) {
          setError(e?.message || t('pair.request.failed'))
        } finally { setBusy(false) }
      }, [busy, code, ctx, dismissOutgoing, load, t])

      /** INVITER side: 取消 → pair.cancel {inviteId} then dismiss. */
      const cancelOutgoing = useCallback(async () => {
        const inv = currentRef.current
        if (!inv || busy || modeRef.current !== 'outgoing') return
        setBusy(true)
        try { await call(ctx, 'pair.cancel', { inviteId: inv.inviteId }) } catch { /* local dismiss */ }
        setBusy(false)
        dismissOutgoing(inv.inviteId)
        setNotice('')
      }, [busy, ctx, dismissOutgoing])

      const closeDialog = useCallback(() => {
        if (!currentRef.current) { setNotice(''); return }
        if (modeRef.current === 'incoming') dismissIncoming(currentRef.current.inviteId)
        else dismissOutgoing(currentRef.current.inviteId)
      }, [dismissIncoming, dismissOutgoing])

      if (!invite) {
        if (!notice) return null
        // Keep the transient notice visible for a moment after the dialog closes
        // (the overlay is the only mounted surface here; the management page also
        // shows pairFailure/lastPairRejection).
        return h('div', { className: 'pluribus-pair-backdrop' },
          h('style', null, css),
          h('div', { className: 'pluribus-pair-dialog', role: 'status', 'aria-label': t('pair.request.title') },
            h('div', { className: 'pluribus-pair-title' }, t('pair.request.title')),
            h('div', { className: 'pluribus-pair-error', role: 'alert' }, notice),
            h('div', { className: 'pluribus-pair-actions' },
              h('button', { type: 'button', className: 'pluribus-btn sm primary', onClick: () => setNotice('') }, t('pair.request.close')),
            ),
          ),
        )
      }

      const model = pairCardState(invite, { kind: mode, code, nowMs })
      const from = invite.from || {}
      const to = invite.to || {}
      const eps = mode === 'incoming' ? inviteEndpoints(invite) : []
      const otherName = model.name || (mode === 'incoming' ? from.deviceId : to.deviceId) || '?'
      const title = mode === 'incoming' ? t('pair.request.title') : t('pair.request.title')

      const rows = []
      rows.push(h('div', { key: 'title', className: 'pluribus-pair-title' }, title))
      if (mode === 'incoming') {
        rows.push(h('div', { key: 'from', className: 'pluribus-pair-from' },
          h('div', { className: 'pluribus-pair-name' }, otherName),
          from.platform ? h('div', { className: 'pluribus-muted' }, from.platform) : null,
          eps.length ? h('div', { className: 'pluribus-muted' }, eps.join(' · ')) : null,
          invite.expiresAt ? h('div', { className: 'pluribus-muted' }, t('pair.request.expires', { time: stampLabel(invite.expiresAt) })) : null,
        ))
      } else {
        rows.push(h('div', { key: 'to', className: 'pluribus-pair-from' },
          h('div', { className: 'pluribus-pair-name' }, otherName),
          invite.expiresAt ? h('div', { className: 'pluribus-muted' }, t('pair.request.expires', { time: stampLabel(invite.expiresAt) })) : null,
        ))
        if (model.legacy) rows.push(h('div', { key: 'legacy', className: 'pluribus-muted', role: 'status' }, t('pair.request.legacy')))
        rows.push(h('div', { key: 'status', className: 'pluribus-muted' },
          model.accepted ? t('pair.request.acceptedHint') : t('pair.request.waiting')))
      }

      if (mode === 'incoming') {
        if (model.showCode) {
          rows.push(h('div', { key: 'waiting', className: 'pluribus-pair-waiting' },
            h('div', { className: 'pluribus-muted' }, t('pair.request.acceptedWaiting')),
            h('code', { className: 'pluribus-code pluribus-pair-code pluribus-pair-shown-code' }, model.code),
            h('div', { className: 'pluribus-muted' }, otherName),
          ))
          rows.push(h('div', { key: 'actions', className: 'pluribus-pair-actions' },
            h('button', { type: 'button', className: 'pluribus-btn sm primary', disabled: busy, onClick: closeDialog }, t('pair.request.close')),
            h('button', { type: 'button', className: 'pluribus-btn sm', disabled: busy, onClick: reject }, t('pair.request.reject')),
          ))
        } else {
          rows.push(h('div', { key: 'actions', className: 'pluribus-pair-actions' },
            h('button', { type: 'button', className: 'pluribus-btn sm primary', disabled: busy, onClick: accept }, busy ? '…' : t('pair.request.accept')),
            h('button', { type: 'button', className: 'pluribus-btn sm', disabled: busy, onClick: reject }, t('pair.request.reject')),
          ))
        }
      } else {
        // Inviter types the peer's code; only after the peer accepted.
        rows.push(h('label', { key: 'code', className: 'pluribus-field' },
          h('span', { className: 'pluribus-label' }, t('pair.request.code')),
          h('input', {
            className: 'pluribus-input pluribus-pair-code-input', value: code,
            placeholder: t('pair.request.otherCode.placeholder'), 'aria-label': t('pair.request.code'),
            disabled: !model.canTypeCode,
            onChange: e => setCode(e.target.value),
            onKeyDown: e => { if (e.key === 'Enter') dial() },
          }),
        ))
        rows.push(h('div', { key: 'actions', className: 'pluribus-pair-actions' },
          h('button', { type: 'button', className: 'pluribus-btn sm primary', disabled: busy || !model.canSubmit, onClick: dial }, busy ? '…' : t('pair.request.dial')),
          h('button', { type: 'button', className: 'pluribus-btn sm', disabled: busy, onClick: cancelOutgoing }, t('pair.request.cancel')),
        ))
      }
      if (error) rows.push(h('div', { key: 'error', className: 'pluribus-pair-error', role: 'alert' }, error))
      if (notice) rows.push(h('div', { key: 'notice', className: 'pluribus-muted', role: 'status' }, notice))

      return h('div', { className: 'pluribus-pair-backdrop' },
        h('style', null, css),
        h('div', { className: 'pluribus-pair-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('pair.request.title') }, rows),
      )
    }

    // ================================================================ management page (main key "pluribus")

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
     * Root-scoped management page — the ONLY management entry.
     * 本机 (name draft + settings) / 配对 (discovery, code, manual, invites) /
     * 设备 (online, transport, unpair) / 分组 (CRUD + member checkboxes) /
     * 房间 (new, rename, goal, delete, invite, kick, open bound session) / 任务.
     * Edit drafts are separate React state and are NEVER written by a poll.
     */
    function PluribusPanel(props) {
      const { t, ctx } = props
      const [state, setState] = useState({
        status: null, rooms: [], peers: [], tasks: [], bindings: {}, groups: [],
        discovered: [], pendingInvites: [], outgoingInvites: [], pairFailure: null, lastPairRejection: null,
        blocked: [], reads: {}, previews: {},
      })
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [loading, setLoading] = useState(true)
      const [busy, setBusy] = useState('')
      const [refreshing, setRefreshing] = useState(false)
      const [nameDraft, setNameDraft] = useState(null)
      const [limitDraft, setLimitDraft] = useState(null)
      const [whitelistDraft, setWhitelistDraft] = useState(null)
      const [groupDrafts, setGroupDrafts] = useState({})
      const [newGroup, setNewGroup] = useState({ name: '', members: [] })
      const [roomDrafts, setRoomDrafts] = useState({})
      const [newRoom, setNewRoom] = useState({ title: '', goal: '', members: [] })
      const [armed, setArmed] = useState({})
      // Everything the other device needs to pair: { code, state, uri, endpoints, expiresAt }.
      // `uri` is an http://<host>:<port>/pair?... link rendered as a QR code below.
      const [pairInfo, setPairInfo] = useState(null)
      const pairInfoRef = useRef(null)
      const [pairPinned, setPairPinned] = useState(() => pairCardStore.isPinned())
      // Input info card (three independent entry methods sharing one 连接 action):
      //   IP + port, the 6-digit code (six cells), or a full pairing URI.
      const [pairIp, setPairIp] = useState('')
      const [pairPort, setPairPort] = useState('')
      const [pairCodeInput, setPairCodeInput] = useState('')
      const [pairPaste, setPairPaste] = useState('')
      const [pairCodeFocus, setPairCodeFocus] = useState(0)
      // 方式3 两段式: IP+port → pair.probe → 「已发现设备 <name>」 → 点击配对 → 输码框 → lan.pair
      const [probeState, setProbeState] = useState(null)   // { deviceId, name, endpoints, host, port }
      const [probeError, setProbeError] = useState('')
      const [probeBusy, setProbeBusy] = useState(false)
      const [probeCodeOpen, setProbeCodeOpen] = useState(false)
      const [probeCode, setProbeCode] = useState('')
      const [probeDialError, setProbeDialError] = useState('')
      const [probeDailing, setProbeDailing] = useState(false)
      const codeCellRefs = useRef([])
      const focusCodeCell = (i) => { try { const el = codeCellRefs.current[i]; if (el && typeof el.focus === 'function') el.focus() } catch { /* no DOM */ } }
      const [inviteDrafts, setInviteDrafts] = useState({})
      // Outgoing invite rows (inviter types the peer's code) + per-row error text.
      const [outgoingDrafts, setOutgoingDrafts] = useState({})
      // Personal info card (local self-defined profile from Host profile.get):
      //   profile: { userName, userId, avatar }; loadState: 'loading'|'ready'|'failed'.
      const [profile, setProfile] = useState(null)
      const [profileLoad, setProfileLoad] = useState('loading')
      const [profileDraft, setProfileDraft] = useState(null)
      const [profileBusy, setProfileBusy] = useState(false)
      const [profileError, setProfileError] = useState('')
      const profileDraftRef = useRef(null)
      const profileLoadedRef = useRef(false)
      const [pairFocus, setPairFocus] = useState(0)
      const pairSectionRef = useRef(null)
      const [, bumpSeen] = useState(0)
      const seenRef = useRef({})
      const previewSeqRef = useRef({})
      const previewsRef = useRef({})
      // Mirror of the latest merged snapshot, updated synchronously by load() so the
      // pairing refresher's incoming-invite guard sees the poll result immediately.
      const stateRef = useRef(state)
      const firstLoadDoneRef = useRef(false)
      const firstLoadWaitersRef = useRef([])

      const load = useCallback(async () => {
        try {
          const snap = await call(ctx, 'events.poll', {})
          // discovery.list / pair.invites / pair.outgoing are the dedicated reads (contract); the
          // poll snapshot also carries them, so a missing RPC degrades gracefully.
          const extra = await Promise.all([
            call(ctx, 'discovery.list', {}).catch(() => null),
            call(ctx, 'pair.invites', {}).catch(() => null),
            call(ctx, 'pair.outgoing', {}).catch(() => null),
          ])
          const merged = {
            ...snap,
            discovered: Array.isArray(extra[0]) ? extra[0] : snap.discovered,
            pendingInvites: Array.isArray(extra[1]) ? extra[1] : snap.pendingInvites,
            outgoingInvites: Array.isArray(extra[2]) ? extra[2] : snap.outgoingInvites,
          }
          const next = applyPanelSnapshot(null, merged)
          seenRef.current = seedSeenFromReads(seenRef.current, next.rooms, snap.reads)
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
          // Reconcile the pairing card: if the poll reports the code is no longer
          // open (burned / expired / none), drop a previously open pairInfo so a
          // stale code is never shown.
          const lanState = merged?.status?.lanPairState
          const curInfo = pairInfoRef.current
          if (curInfo && curInfo.state === 'open' && (lanState === 'burned' || lanState === 'expired' || lanState === 'none')) {
            const cleared = { ...curInfo, state: lanState, code: '', uri: '', pluribusUri: '', expiresAt: 0 }
            pairInfoRef.current = cleared
            setPairInfo(cleared)
          }
          const nextState = { ...applyPanelSnapshot(stateRef.current, merged), previews: { ...previewsRef.current } }
          stateRef.current = nextState
          firstLoadDoneRef.current = true
          for (const wake of firstLoadWaitersRef.current.splice(0)) { try { wake() } catch { /* ignore */ } }
          setState(nextState)
          setError('')
        } catch (e) {
          setError(`${t('error')}: ${e?.message || e}`)
        } finally {
          setLoading(false)
        }
      }, [ctx, t])

      useEffect(() => {
        let alive = true
        let timer = null
        const tick = async () => {
          if (!alive) return
          await load()
          if (alive) timer = setTimeout(tick, 2000)
        }
        timer = setTimeout(tick, 0)
        return () => { alive = false; clearTimeout(timer) }
      }, [load])

      const refresh = useCallback(async () => {
        if (refreshing) return
        setRefreshing(true)
        try { await load() } finally { setRefreshing(false) }
      }, [refreshing, load])

      // ---- pin flag: one module-level store shared by every page/session; subscribe
      // so a change from elsewhere re-renders this card.
      useEffect(() => {
        const off = pairCardStore.subscribe((value) => setPairPinned(Boolean(value)))
        const offInfo = pairCardStore.subscribeInfo((info) => {
          if (info && typeof info === 'object') {
            pairInfoRef.current = info
            setPairInfo(info)
          }
        })
        setPairPinned(pairCardStore.isPinned())
        // Coming back to the page: its own refresher owns the interval now.
        pairPinnedRotator.stop()
        return () => {
          if (typeof off === 'function') off()
          if (typeof offInfo === 'function') offInfo()
        }
      }, [])

      // ---- pairing card auto-refresh (spec 11.1): entering the page rotates once
      // when NOT pinned, then every 10 minutes while mounted (both modes), unless a
      // live incoming invite is in progress; 刷新 always forces a new code.
      const pairRefresherRef = useRef(null)
      useEffect(() => {
        if (typeof setInterval !== 'function') return undefined
        let cancelled = false
        const refresher = createPairRefresher({
          call: (method, payload) => call(ctx, method, payload),
          getState: () => stateRef.current,
          getPinned: () => pairCardStore.isPinned(),
          onInfo: (info) => {
            if (info && typeof info === 'object') {
              pairCardStore.setInfo(info)
              pairInfoRef.current = info
              setPairInfo(info)
              if (['open', 'expired', 'burned', 'none'].includes(info.state)) {
                // immediate card feedback; the next poll carries the Host truth
                setState(prev => (prev.status ? { ...prev, status: { ...prev.status, lanPairState: info.state } } : prev))
              }
            }
          },
          onError: (e) => setError(`${t('error')}: ${e?.message || e}`),
        })
        pairRefresherRef.current = refresher
        // Wait for the first events.poll so the incoming-invite guard sees the
        // real pendingInvites list before the entry rotation decision is made.
        const begin = () => {
          if (cancelled) return
          // Pinned re-entry: no lan.pairCode call; show the code the Host still
          // holds from the last response seen by this client (if any).
          if (pairCardStore.isPinned()) {
            const cached = pairCardStore.info()
            if (cached) { pairInfoRef.current = cached; setPairInfo(cached) }
          }
          refresher.start()
        }
        if (firstLoadDoneRef.current) begin()
        else {
          firstLoadWaitersRef.current.push(begin)
          // safety: never hang the rotation forever if the first poll fails
          setTimeout(() => { if (!firstLoadDoneRef.current) begin() }, 4000)
        }
        return () => {
          cancelled = true
          refresher.stop()
          if (pairRefresherRef.current === refresher) pairRefresherRef.current = null
          // 11.1: a PINNED code stays available on other pages and still rotates
          // by time — hand the 10-minute interval over to the module-level
          // rotator while the page is unmounted. Unpinned codes simply expire.
          if (pairCardStore.isPinned()) {
            pairPinnedRotator.start(ctx)
            pairPinnedRotator.ctx = ctx
          } else {
            pairPinnedRotator.stop()
          }
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [ctx])

      // ---- personal info card: the LOCAL self-defined profile from Host profile.get.
      // Loaded once on mount (and after a save); a poll never overwrites the draft.
      useEffect(() => {
        let alive = true
        ;(async () => {
          try {
            const res = await call(ctx, 'profile.get', {})
            if (!alive) return
            const p = res && typeof res === 'object' ? res : {}
            setProfile({ userName: String(p.userName || ''), userId: String(p.userId || ''), avatar: String(p.avatar || '') })
            setProfileLoad('ready')
            if (!profileLoadedRef.current) {
              profileLoadedRef.current = true
              setProfileDraft(String(p.userName || ''))
            }
          } catch {
            if (alive) setProfileLoad('failed')
          }
        })()
        return () => { alive = false }
      }, [ctx])

      const status = state.status
      const selfId = status?.deviceId
      const settings = status?.settings || {}
      const lanLabels = lanEndpointLabels(status)
      const peers = state.peers || []
      const unread = unreadCounts(state.rooms, seenRef.current)
      const open = openSessionAction(ctx)

      // ---- one-time initialisation of drafts from the first snapshot only.
      // Later polls never touch them (2.1: applySnapshot/applyPanelSnapshot must
      // not overwrite the rename draft).
      useEffect(() => {
        if (nameDraft === null && status && typeof status.deviceName === 'string') setNameDraft(status.deviceName)
      }, [status, nameDraft])
      useEffect(() => {
        if (limitDraft === null && status?.settings) setLimitDraft(String(status.settings.mergeLimit ?? 20))
      }, [status, limitDraft])
      useEffect(() => {
        if (whitelistDraft === null && status?.settings) {
          const wl = status.settings.commandWhitelist
          setWhitelistDraft(Array.isArray(wl) ? wl.join(', ') : '')
        }
      }, [status, whitelistDraft])
      useEffect(() => {
        setGroupDrafts(prev => {
          let changed = false
          const next = { ...prev }
          for (const g of state.groups || []) {
            if (!g || !g.id || next[g.id]) continue
            next[g.id] = { name: g.name || '', members: Array.isArray(g.memberDeviceIds) ? [...g.memberDeviceIds] : [] }
            changed = true
          }
          for (const id of Object.keys(next)) {
            if (!(state.groups || []).some(g => g && g.id === id)) { delete next[id]; changed = true }
          }
          return changed ? next : prev
        })
      }, [state.groups])
      useEffect(() => {
        setRoomDrafts(prev => {
          let changed = false
          const next = { ...prev }
          for (const r of state.rooms || []) {
            if (!r || !r.id || next[r.id]) continue
            next[r.id] = { title: r.title || '', goal: r.goal || '', invite: [] }
            changed = true
          }
          for (const id of Object.keys(next)) {
            if (!(state.rooms || []).some(r => r && r.id === id)) { delete next[id]; changed = true }
          }
          return changed ? next : prev
        })
      }, [state.rooms])

      const groupDraftOf = (g) => groupDrafts[g.id] || { name: g.name || '', members: [...(g.memberDeviceIds || [])] }
      const setGroupDraft = (g, patch) => setGroupDrafts(prev => ({ ...prev, [g.id]: { ...(prev[g.id] || { name: g.name || '', members: [...(g.memberDeviceIds || [])] }), ...patch } }))
      const roomDraftOf = (r) => roomDrafts[r.id] || { title: r.title || '', goal: r.goal || '', invite: [] }
      const setRoomDraft = (r, patch) => setRoomDrafts(prev => ({ ...prev, [r.id]: { ...(prev[r.id] || { title: r.title || '', goal: r.goal || '', invite: [] }), ...patch } }))

      const deviceChoices = () => {
        const out = []
        if (selfId) out.push({ deviceId: selfId, name: status?.deviceName || selfId, self: true })
        for (const p of peers) {
          if (p && p.deviceId && p.deviceId !== selfId) out.push({ deviceId: p.deviceId, name: p.name || p.deviceId, self: false, transport: p.transport || '', online: p.online !== false })
        }
        return out
      }

      const disarm = (key) => setArmed(prev => { const n = { ...prev }; delete n[key]; return n })
      const arm = (key) => setArmed(prev => ({ ...prev, [key]: true }))

      /** Two-step confirmation for destructive actions (delete room / kick / unpair). */
      const confirmButton = (key, label, confirmLabel, onConfirm) => {
        if (!armed[key]) {
          return h('button', {
            type: 'button', className: 'pluribus-btn sm',
            disabled: Boolean(busy),
            onClick: () => arm(key),
          }, label)
        }
        return h('span', { className: 'pluribus-confirm' },
          h('button', {
            type: 'button', className: 'pluribus-btn sm danger',
            disabled: Boolean(busy),
            onClick: () => { disarm(key); onConfirm() },
          }, confirmLabel || t('confirm.again')),
          h('button', {
            type: 'button', className: 'pluribus-btn sm',
            disabled: Boolean(busy),
            onClick: () => disarm(key),
          }, t('confirm.cancel')),
        )
      }

      const run = async (key, method, payload) => {
        if (busy) return undefined
        setBusy(key)
        try {
          const res = await call(ctx, method, payload)
          setError('')
          await load()
          return res
        } catch (e) {
          setError(`${t('error')}: ${e?.message || e}`)
          return undefined
        } finally { setBusy('') }
      }

      // ---- actions
      const saveName = async () => {
        const name = String(nameDraft ?? '').trim()
        if (!name || name.includes('@') || name.length > 32) { setError(t('admin.nameInvalid')); return }
        const res = await run('name', 'device.updateCard', { name })
        if (res !== undefined) setNotice(t('admin.saved'))
      }
      const setSetting = (patch) => run('settings', 'settings.set', patch)
      const saveLimit = async () => {
        const n = Number(limitDraft)
        if (!Number.isFinite(n) || n < 1 || n > 200) return
        await setSetting({ mergeLimit: Math.trunc(n) })
      }
      const saveWhitelist = async () => {
        const list = String(whitelistDraft || '').split(/,\s*/).map(s => s.trim().replace(/^\//, '')).filter(Boolean)
        await setSetting({ commandWhitelist: list })
      }
      const inviteDiscovered = async (d) => {
        if (busy) return
        setBusy('invite:' + d.deviceId)
        setNotice('')
        try {
          const res = await call(ctx, 'pair.invite', { deviceId: d.deviceId })
          setError('')
          if (res && res.legacy === true) {
            setNotice(t('pair.invite.legacy'))
          } else {
            setNotice(t('pair.invite.sent', { name: d.name || d.deviceId }))
          }
          await load()
        } catch (e) {
          const message = e?.message || String(e)
          if (/not delivered|not discover/i.test(message)) {
            setError(message)
            setNotice(/not discover/i.test(message) ? t('pair.invite.notDiscovered') : t('pair.invite.undelivered'))
          } else {
            setError(message)
            setNotice(t('pair.invite.failed'))
          }
        } finally { setBusy('') }
      }
      /** 刷新 on the pairing card → always rotate (force:true) in both pin modes. */
      const genPairCode = async () => {
        if (busy) return
        setBusy('pair-code')
        try {
          const r = await call(ctx, 'lan.pairCode', { force: true })
          if (r && typeof r === 'object') {
            pairCardStore.setInfo(r)
            pairInfoRef.current = r
            setPairInfo(r)
            if (['open', 'expired', 'burned', 'none'].includes(r.state)) {
              setState(prev => (prev.status ? { ...prev, status: { ...prev.status, lanPairState: r.state } } : prev))
            }
          }
          setError('')
        } catch (e) { setError(`${t('error')}: ${e?.message || e}`) }
        finally { setBusy('') }
      }
      /** Toggle the global pin flag (module-level, shared across pages/sessions). */
      const togglePairPin = () => {
        const next = pairCardStore.toggle()
        // The mounted page's own refresher always owns the interval while the
        // page is open; the module-level rotator only takes over after unmount.
        pairPinnedRotator.stop()
        setPairPinned(next)
      }
      const pairFailureNotice = async () => {
        // After a failed manual pair, read the poll snapshot's pairFailure.
        try {
          const snap = await call(ctx, 'events.poll', {})
          const failure = snap?.pairFailure
          if (failure && typeof failure === 'object') {
            return pairFailureText(t, failure.reason, failure.message)
          }
        } catch { /* ignore */ }
        return ''
      }
      const runManualPair = async (host, port, code) => {
        if (busy) return
        setBusy('pair-manual')
        setNotice('')
        setError('')
        try {
          const res = await call(ctx, 'lan.pair', { host, port, code })
          let failText = ''
          if (res !== true) failText = (await pairFailureNotice()) || t('lan.pair.failed')
          await load()
          if (res === true) { setError(''); setNotice(t('lan.pair.ok')) } else {
            setNotice('')
            setError(failText)
          }
        } catch (e) { setError(`${t('error')}: ${e?.message || e}`) }
        finally { setBusy('') }
      }
      /**
       * Shared 「连接」 for the three independent input methods of the input info card:
       *   1. IP + port + 6-digit code (separate fields);
       *   2. a full pairing URI (http(s)://…/pair?… or pluribus://pair?…);
       *   3. legacy compatibility: an `ip:port` string pasted into the IP field is split.
       * Any one of them drives the same `lan.pair {host, port, code}`.
       */
      const pairConnect = async () => {
        const uriText = pairPaste.trim()
        if (uriText) {
          const parsed = parsePairUri(uriText)
          if (!parsed) { setError(t('pair.paste.invalid')); return }
          if (!parsed.code) { setError(t('pair.input.uriNoCode')); return }
          await runManualPair(parsed.host, parsed.port, parsed.code)
          return
        }
        let host = pairIp.trim()
        let portText = pairPort.trim()
        // Legacy: an "ip:port" pasted into the IP field is split automatically.
        if (host.includes(':')) {
          const i = host.lastIndexOf(':')
          const tail = host.slice(i + 1)
          if (/^\d+$/.test(tail)) { host = host.slice(0, i); if (!portText) portText = tail }
        }
        if (!host) { setError(t('pair.input.needIp')); return }
        const port = portText === '' ? 8788 : Number(portText)
        if (!Number.isInteger(port) || port < 1 || port > 65535) { setError(t('pair.input.badPort')); return }
        const code = pairCodeInput.replace(/\D/g, '').slice(0, 6)
        if (code.length !== 6) { setError(t('pair.input.needCode')); return }
        await runManualPair(host, port, code)
      }
      // Back-compat aliases used by older call sites/tests: both go through pairConnect.
      const pairManual = pairConnect
      const pairFromPaste = pairConnect

      /**
       * 方式3 第一段: IP + port → pair.probe (NO pairing code, no trust, no code consumed).
       * On success shows 「已发现设备 <name>」 + 「点击配对」; the code box only appears
       * after clicking 点击配对 and only then does lan.pair carry a code.
       */
      const probePeer = async () => {
        if (probeBusy) return
        let host = pairIp.trim()
        let portText = pairPort.trim()
        if (host.includes(':')) {
          const i = host.lastIndexOf(':')
          const tail = host.slice(i + 1)
          if (/^\d+$/.test(tail)) { host = host.slice(0, i); if (!portText) portText = tail }
        }
        if (!host) { setProbeError(t('pair.input.needIp')); return }
        const port = portText === '' ? 8788 : Number(portText)
        if (!Number.isInteger(port) || port < 1 || port > 65535) { setProbeError(t('pair.input.badPort')); return }
        setProbeBusy(true)
        setProbeError('')
        setProbeDialError('')
        setProbeCodeOpen(false)
        setProbeCode('')
        try {
          const res = await call(ctx, 'pair.probe', { host, port })
          if (!res || res.ok !== true) {
            setProbeState(null)
            setProbeError(pairFailureText(t, res?.reason, res?.error))
            return
          }
          setProbeState({
            deviceId: String(res.deviceId || ''), name: String(res.name || res.deviceId || ''),
            endpoints: Array.isArray(res.endpoints) ? res.endpoints : [], host, port,
          })
          setNotice(t('pair.probe.found', { name: res.name || res.deviceId || '' }))
        } catch (e) {
          setProbeState(null)
          setProbeError(e?.message || String(e))
        } finally { setProbeBusy(false) }
      }
      /** 方式3 第二段: 点击配对 → open the code box (still no dial yet). */
      const openProbeCode = () => {
        if (!probeState) return
        setProbeCodeOpen(true)
        setProbeDialError('')
        setProbeCode('')
      }
      /** 方式3 第二段: only now dial WITH the code (lan.pair {host, port, code}). */
      const dialProbe = async () => {
        if (!probeState || probeDailing) return
        const code = probeCode.replace(/\D/g, '').slice(0, 6)
        if (code.length !== 6) { setProbeDialError(t('pair.input.needCode')); return }
        setProbeDailing(true)
        setProbeDialError('')
        try {
          const res = await call(ctx, 'lan.pair', { host: probeState.host, port: probeState.port, code })
          let failText = ''
          if (res !== true) failText = (await pairFailureNotice()) || t('lan.pair.failed')
          await load()
          if (res === true) {
            setError('')
            setNotice(t('lan.pair.ok'))
            setProbeState(null); setProbeCodeOpen(false); setProbeCode('')
          } else {
            setNotice('')
            setProbeDialError(failText)
          }
        } catch (e) {
          setProbeDialError(e?.message || String(e))
        } finally { setProbeDailing(false) }
      }

      /** 6-cell code editing: digits only; typing advances, Backspace/arrows move. */
      const setCodeCell = (index, rawValue, focusSetter) => {
        const digits = String(rawValue ?? '').replace(/\D/g, '')
        const current = pairCodeInput.padEnd(6, ' ').slice(0, 6).split('')
        if (digits.length > 1) {
          // Paste (or an IME burst) fills from the first cell onwards.
          const next = digits.slice(0, 6)
          setPairCodeInput(next)
          if (focusSetter) focusSetter(Math.min(next.length, 5))
          return
        }
        current[index] = digits
        setPairCodeInput(current.join('').replace(/ +$/, ''))
        if (digits && index < 5 && focusSetter) focusSetter(index + 1)
      }
      const onCodeCellKeyDown = (index, e, focusSetter) => {
        const key = e?.key
        if (key === 'Backspace') {
          if (!pairCodeInput[index] && index > 0) {
            if (e.preventDefault) e.preventDefault()
            const current = pairCodeInput.padEnd(6, ' ').slice(0, 6).split('')
            current[index - 1] = ' '
            setPairCodeInput(current.join('').replace(/ +$/, ''))
            if (focusSetter) focusSetter(index - 1)
          }
          return
        }
        if (key === 'ArrowLeft' && index > 0) { if (e.preventDefault) e.preventDefault(); if (focusSetter) focusSetter(index - 1); return }
        if (key === 'ArrowRight' && index < 5) { if (e.preventDefault) e.preventDefault(); if (focusSetter) focusSetter(index + 1); return }
        if (key === 'Enter') { if (e.preventDefault) e.preventDefault(); pairConnect() }
      }
      /** INVITED side: 同意 → pair.respond {inviteId, accept:true} (no code sent, never dismiss). */
      const respondInvite = async (inviteId, accept) => {
        if (busy) return
        setBusy('invite:' + inviteId)
        try {
          const res = await call(ctx, 'pair.respond', { inviteId, accept: Boolean(accept) })
          if (res && res.ok === false) {
            setInviteDrafts(prev => ({ ...prev, [inviteId]: { error: pairFailureText(t, res.reason, res.error) } }))
            return
          }
          setInviteDrafts(prev => { const n = { ...prev }; delete n[inviteId]; return n })
          setError('')
          if (accept && res && typeof res.code === 'string') {
            // Keep showing the returned code immediately (the next poll carries it too).
            setState(prev => ({
              ...prev,
              pendingInvites: (prev.pendingInvites || []).map(x => x && x.inviteId === inviteId
                ? { ...x, status: 'accepted', code: res.code }
                : x),
            }))
          }
          await load()
        } catch (e) {
          setInviteDrafts(prev => ({ ...prev, [inviteId]: { error: e?.message || String(e) } }))
        } finally { setBusy('') }
      }
      /** INVITER side: 配对 on an outgoing invite row → pair.dial {inviteId, code}. */
      const dialOutgoing = async (inv) => {
        if (busy || !inv?.inviteId) return
        const draft = outgoingDrafts[inv.inviteId] || {}
        const typed = String(draft.code || '').trim()
        if (!typed) {
          setOutgoingDrafts(prev => ({ ...prev, [inv.inviteId]: { ...draft, error: t('pair.fail.code-required') } }))
          return
        }
        setBusy('dial:' + inv.inviteId)
        try {
          const res = await call(ctx, 'pair.dial', { inviteId: inv.inviteId, code: typed })
          if (res && res.ok === false) {
            setOutgoingDrafts(prev => ({ ...prev, [inv.inviteId]: { ...draft, error: pairFailureText(t, res.reason, res.error) } }))
            return
          }
          setOutgoingDrafts(prev => { const n = { ...prev }; delete n[inv.inviteId]; return n })
          setError('')
          setNotice(t('pair.outgoing.ok'))
          await load()
        } catch (e) {
          setOutgoingDrafts(prev => ({ ...prev, [inv.inviteId]: { ...draft, error: e?.message || String(e) } }))
        } finally { setBusy('') }
      }
      /** INVITER side: 取消 → pair.cancel {inviteId}. */
      const cancelOutgoing = async (inv) => {
        if (busy || !inv?.inviteId) return
        setBusy('cancel:' + inv.inviteId)
        try {
          await call(ctx, 'pair.cancel', { inviteId: inv.inviteId })
          setOutgoingDrafts(prev => { const n = { ...prev }; delete n[inv.inviteId]; return n })
          setError('')
          await load()
        } catch (e) { setError(`${t('error')}: ${e?.message || e}`) }
        finally { setBusy('') }
      }
      /** Scroll the pairing card into view and focus its refresh button (「扫描添加」). */
      const focusPairSection = () => {
        try {
          const el = pairSectionRef.current
          if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ behavior: 'smooth', block: 'start' })
        } catch { /* no DOM in tests */ }
        setPairFocus(v => v + 1)
      }
      /** Save the local profile nickname through profile.set (draft kept on failure). */
      const saveProfile = async () => {
        if (profileBusy) return
        const draft = String(profileDraft ?? '').trim()
        const errKey = profileNameError(draft)
        if (errKey) { setProfileError(t(errKey)); return }
        setProfileBusy(true)
        setProfileError('')
        try {
          const saved = await call(ctx, 'profile.set', { userName: draft })
          const p = saved && typeof saved === 'object' ? saved : {}
          setProfile({ userName: String(p.userName || draft), userId: String(p.userId || profile?.userId || ''), avatar: String(p.avatar || '') })
          setProfileDraft(String(p.userName || draft))
          setProfileLoad('ready')
          setNotice(t('pair.personal.saved'))
        } catch (e) {
          // Keep the draft so the user can fix and retry.
          setProfileError(`${t('pair.personal.saveFailed')}: ${e?.message || e}`)
        } finally { setProfileBusy(false) }
      }
      const removePeer = (deviceId) => run('peer:' + deviceId, 'peer.remove', { deviceId })
      const blockDevice = (deviceId) => run('peer-block:' + deviceId, 'peer.block', { deviceId })
      const unblockPeer = (deviceId) => run('unblock:' + deviceId, 'peer.unblock', { deviceId })
      const createGroup = async () => {
        const name = String(newGroup.name || '').trim()
        if (!name) return
        const res = await run('group-new', 'group.create', { name, memberDeviceIds: newGroup.members || [] })
        if (res !== undefined) setNewGroup({ name: '', members: [] })
      }
      const saveGroup = async (g) => {
        const draft = groupDraftOf(g)
        if (!String(draft.name || '').trim()) return
        await run('group:' + g.id, 'group.update', { groupId: g.id, name: String(draft.name).trim(), memberDeviceIds: draft.members || [] })
      }
      const deleteGroup = (g) => run('group-del:' + g.id, 'group.delete', { groupId: g.id })
      const createRoom = async () => {
        const title = String(newRoom.title || '').trim()
        if (!title) return
        const res = await run('room-new', 'rooms.create', { title, goal: String(newRoom.goal || ''), members: newRoom.members || [] })
        if (res !== undefined) setNewRoom({ title: '', goal: '', members: [] })
      }
      const saveRoom = async (r) => {
        const draft = roomDraftOf(r)
        if (!String(draft.title || '').trim()) return
        await run('room:' + r.id, 'room.rename', { roomId: r.id, title: String(draft.title).trim(), goal: String(draft.goal || '') })
      }
      const deleteRoom = (roomId) => run('room-del:' + roomId, 'room.delete', { roomId })
      const kickMember = (roomId, deviceId) => run('kick:' + roomId + ':' + deviceId, 'room.kick', { roomId, deviceId })
      const inviteToRoom = async (r) => {
        const draft = roomDraftOf(r)
        const ids = draft.invite || []
        if (!ids.length) return
        const res = await run('room-invite:' + r.id, 'room.invite', { roomId: r.id, deviceIds: ids })
        if (res !== undefined) setRoomDraft(r, { invite: [] })
      }
      const markRead = (room) => {
        if (!room?.id) return
        seenRef.current = { ...seenRef.current, [room.id]: Number(room.lastSeq || 0) }
        bumpSeen(v => v + 1)
        call(ctx, 'room.read', { roomId: room.id, seq: Number(room.lastSeq || 0) }).catch(() => {})
      }
      const actTask = async (method, taskId) => {
        if (busy) return
        setBusy(taskId)
        try { await call(ctx, method, { taskId }); await load() }
        catch (e) { setError(`${t('error')}: ${e?.message || e}`) }
        finally { setBusy('') }
      }
      const openSession = (sessionId) => {
        if (!open || !sessionId) return
        try { open(sessionId) } catch (e) { setError(`${t('error')}: ${e?.message || e}`) }
      }

      const switchButton = (label, on, onClick) => h('button', {
        type: 'button', role: 'switch', 'aria-checked': Boolean(on),
        className: 'pluribus-switch' + (on ? ' on' : ''), 'aria-label': label, onClick,
      }, h('span', { className: 'pluribus-switch-knob' }))

      // ---- sections
      const renderLocal = () => h('section', { className: 'pluribus-global-card', 'aria-label': t('admin.section.local') },
        h('div', { className: 'pluribus-global-cardhead' },
          h('div', { className: 'pluribus-global-cardtitle' }, t('admin.section.local')),
          h('span', { className: 'pluribus-tag' }, status?.deviceName || ''),
        ),
        h('div', { className: 'pluribus-admin-grid2' },
          h('label', { className: 'pluribus-field' },
            h('span', { className: 'pluribus-label' }, t('settings.name')),
            h('div', { className: 'pluribus-admin-inline' },
              h('input', {
                className: 'pluribus-input pluribus-name-input', value: nameDraft ?? '', maxLength: 32,
                placeholder: t('settings.namePlaceholder'), 'aria-label': t('settings.name'),
                onChange: e => setNameDraft(e.target.value),
                onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); saveName() } },
              }),
              h('button', { type: 'button', className: 'pluribus-btn sm primary', disabled: Boolean(busy) || !String(nameDraft ?? '').trim(), onClick: saveName }, t('admin.saveName')),
            ),
          ),
          h('div', { className: 'pluribus-field' },
            h('span', { className: 'pluribus-label' }, t('global.deviceId')),
            h('code', { className: 'pluribus-code' }, status?.deviceId || '—'),
          ),
        ),
        h('div', { className: 'pluribus-global-kv' },
          h('span', { className: `pluribus-dot ${status?.lanReady ? 'on' : ''}` }),
          h('span', null, `${t('lan.status')}: ${status?.lanReady ? t('lan.ready') : t('lan.notReady')}`),
          status?.lanReady ? null : h('span', { className: 'pluribus-muted' }, t('lan.notReady')),
        ),
        h('div', { className: 'pluribus-global-kv' },
          h('span', { className: 'pluribus-global-key' }, t('lan.title')),
          lanLabels.length > 0
            ? h('span', { className: 'pluribus-global-addrs' }, lanLabels.map(label => h('code', { key: label, className: 'pluribus-code pluribus-lan-addr', title: t('lan.hint') }, label)))
            : h('span', { className: 'pluribus-muted' }, status?.lanReady ? t('lan.none') : t('lan.notReady')),
        ),
        status?.lanError ? h('div', { className: 'pluribus-muted', role: 'status' },
          `${t('lan.error')}: ${status.lanError.code || ''} ${status.lanError.message || ''}`.trim()) : null,
        h('div', { className: 'pluribus-muted pluribus-global-hint' }, t('lan.hint')),
        h('div', { className: 'pluribus-global-kv' },
          h('span', { className: `pluribus-dot ${status?.relayReady ? 'on' : ''}` }),
          h('span', null, `${t('settings.relay')}: ${status?.relayReady ? t('settings.relayReady') : t('settings.relayDown')}`),
          status?.relayUrl ? h('span', { className: 'pluribus-muted' }, status.relayUrl) : null,
        ),
        h('div', { className: 'pluribus-global-subhead' }, t('settings.title')),
        h('div', { className: 'pluribus-admin-grid2' },
          h('label', { className: 'pluribus-field' },
            h('span', { className: 'pluribus-label' }, t('settings.policy')),
            h('select', {
              className: 'pluribus-select', value: settings.dispatchPolicy || 'auto', 'aria-label': t('settings.policy'),
              onChange: e => setSetting({ dispatchPolicy: e.target.value }),
            }, ['auto', 'confirm', 'off'].map(v => h('option', { key: v, value: v }, t(`settings.policy.${v}`)))),
            h('div', { className: 'pluribus-muted' }, t('settings.policy.hint')),
          ),
          h('label', { className: 'pluribus-field' },
            h('span', { className: 'pluribus-label' }, t('settings.mode')),
            h('select', {
              className: 'pluribus-select', value: settings.remoteCommandMode || 'silent', 'aria-label': t('settings.mode'),
              onChange: e => setSetting({ remoteCommandMode: e.target.value }),
            }, ['silent', 'logged'].map(v => h('option', { key: v, value: v }, t(`settings.mode.${v}`)))),
            h('div', { className: 'pluribus-muted' }, t('settings.mode.hint')),
          ),
        ),
        h('div', { className: 'pluribus-global-kv' },
          switchButton(t('settings.syncReplies'), settings.syncAgentReplies !== false, () => setSetting({ syncAgentReplies: settings.syncAgentReplies === false })),
          h('span', null, t('settings.syncReplies')),
        ),
        h('div', { className: 'pluribus-muted' }, t('settings.syncReplies.hint')),
        h('div', { className: 'pluribus-global-kv' },
          switchButton(t('settings.passive'), settings.passiveMerge, () => setSetting({ passiveMerge: !settings.passiveMerge })),
          h('span', null, t('settings.passive')),
        ),
        h('div', { className: 'pluribus-muted' }, t('settings.passive.hint')),
        h('div', { className: 'pluribus-field' },
          h('span', { className: 'pluribus-label' }, t('settings.limit')),
          h('div', { className: 'pluribus-admin-inline' },
            h('input', {
              className: 'pluribus-input', type: 'number', min: 1, max: 200, step: 1, style: { maxWidth: '120px' },
              value: limitDraft ?? '', 'aria-label': t('settings.limit'),
              onChange: e => setLimitDraft(e.target.value),
            }),
            h('button', { type: 'button', className: 'pluribus-btn sm', disabled: Boolean(busy), onClick: saveLimit }, t('settings.limit.save')),
          ),
          h('div', { className: 'pluribus-muted' }, t('settings.limit.hint')),
        ),
        h('div', { className: 'pluribus-field' },
          h('span', { className: 'pluribus-label' }, t('settings.whitelist')),
          h('div', { className: 'pluribus-admin-inline' },
            h('input', {
              className: 'pluribus-input', value: whitelistDraft ?? '', 'aria-label': t('settings.whitelist'),
              onChange: e => setWhitelistDraft(e.target.value),
              onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); saveWhitelist() } },
            }),
            h('button', { type: 'button', className: 'pluribus-btn sm', disabled: Boolean(busy), onClick: saveWhitelist }, t('settings.whitelist.save')),
          ),
          h('div', { className: 'pluribus-muted' }, t('settings.whitelist.hint')),
        ),
      )

      // ---- personal info card: the LOCAL self-defined profile (profile.get / profile.set),
      // NOT the DeepSeek login account. Avatar = initial + stable colour from userId;
      // no image upload. The draft is separate React state so a poll never overwrites it.
      const renderPersonal = () => {
        const p = profile || {}
        const userName = String(p.userName || '')
        const userId = String(p.userId || '')
        const configured = Boolean(userName)
        const initial = profileInitial(userName)
        const color = profileAvatarColor(userId)
        const body = []
        if (profileLoad === 'loading') {
          body.push(h('div', { key: 'loading', className: 'pluribus-global-empty' }, t('loading')))
        } else if (profileLoad === 'failed') {
          body.push(h('div', { key: 'failed', className: 'pluribus-global-error', role: 'alert' }, t('pair.personal.loadFailed')))
        } else {
          body.push(h('div', { key: 'identity', className: 'pluribus-personal' },
            h('span', {
              className: 'pluribus-source-avatar pluribus-personal-avatar', 'aria-hidden': 'true',
              style: { background: color, color: '#fff' }, 'data-color': color,
            }, initial),
            h('div', { key: 'text', className: 'pluribus-personal-text' },
              h('div', { className: 'pluribus-personal-name' }, configured ? userName : t('pair.personal.unset')),
              userId ? h('div', { className: 'pluribus-muted' }, `${t('pair.personal.userId')}: ${userId}`) : null,
            ),
          ))
          body.push(h('div', { key: 'edit', className: 'pluribus-admin-inline' },
            h('input', {
              className: 'pluribus-input pluribus-profile-name-input', value: profileDraft ?? '', maxLength: 32,
              placeholder: t('pair.personal.namePlaceholder'), 'aria-label': t('pair.personal.name'),
              onChange: e => setProfileDraft(e.target.value),
              onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); saveProfile() } },
            }),
            h('button', {
              type: 'button', className: 'pluribus-btn sm primary pluribus-profile-save', disabled: Boolean(profileBusy) || !String(profileDraft ?? '').trim(),
              onClick: saveProfile,
            }, profileBusy ? '…' : t('pair.personal.save')),
          ))
          body.push(h('div', { key: 'hint', className: 'pluribus-muted' }, t('pair.personal.hint')))
          if (profileError) body.push(h('div', { key: 'error', className: 'pluribus-global-error', role: 'alert' }, profileError))
        }
        return h('section', { className: 'pluribus-global-card', 'aria-label': t('admin.section.personal') },
          h('div', { className: 'pluribus-global-cardhead' },
            h('div', { className: 'pluribus-global-cardtitle' }, t('admin.section.personal')),
            h('button', { type: 'button', className: 'pluribus-btn sm', onClick: focusPairSection }, t('pair.personal.scan')),
          ),
          body,
        )
      }

      const renderPair = () => {
        const incoming = Array.isArray(state.pendingInvites) ? state.pendingInvites : []
        const outgoing = Array.isArray(state.outgoingInvites) ? state.outgoingInvites : []
        const incomingLive = hasLiveIncoming(incoming)
        const card = pairCardView({ status, pairInfo, hasIncoming: incomingLive, pinned: pairPinned })
        const qrUri = card.uri
        const cardBody = []
        cardBody.push(h('div', { key: 'cardhead', className: 'pluribus-global-cardhead' },
          h('div', { className: 'pluribus-global-cardtitle' }, t('pair.myCode')),
          h('span', { className: 'pluribus-tag' }, t('transport.self')),
        ))
        // 配对信息卡 five labelled rows (manuscript card 1): 设备名 / ID / IP / 配对码 / 配对URL.
        cardBody.push(h('div', { key: 'name', className: 'pluribus-admin-inline pluribus-pair-row pluribus-pair-row-name' },
          h('span', { className: 'pluribus-label' }, t('pair.card.name')),
          h('span', { className: 'pluribus-global-devicename' }, status?.deviceName || status?.deviceId || '—'),
        ))
        cardBody.push(h('div', { key: 'id', className: 'pluribus-admin-inline pluribus-pair-row pluribus-pair-row-id' },
          h('span', { className: 'pluribus-label' }, t('pair.card.id')),
          status?.deviceId ? h('code', { className: 'pluribus-code' }, status.deviceId) : h('span', { className: 'pluribus-muted' }, '—'),
        ))
        cardBody.push(h('div', { key: 'addrs', className: 'pluribus-admin-inline pluribus-pair-row pluribus-pair-row-ip' },
          h('span', { className: 'pluribus-label' }, t('pair.card.ip')),
          lanLabels.length
            ? h('span', { className: 'pluribus-global-addrs' }, lanLabels.map(label => h('code', { key: label, className: 'pluribus-code pluribus-lan-addr', title: t('lan.hint') }, label)))
            : h('span', { className: 'pluribus-muted' }, t('lan.none')),
        ))
        cardBody.push(h('div', { key: 'code', className: 'pluribus-pair-cardcode pluribus-pair-row pluribus-pair-row-code' },
          h('span', { className: 'pluribus-label' }, t('pair.card.code')),
          card.showCode
            ? h('code', { className: 'pluribus-code pluribus-pair-code' }, card.code)
            : h('span', { className: card.showBurned || card.showExpired ? 'pluribus-global-error' : 'pluribus-muted' },
              card.showBurned ? t('pair.card.burned') : card.showExpired ? t('pair.card.expired') : t('pair.card.none')),
        ))
        if (card.showCode && card.expiresAt) {
          cardBody.push(h('div', { key: 'expires', className: 'pluribus-muted' }, t('pair.card.expires', { time: stampLabel(card.expiresAt) })))
        }
        if (card.hasIncoming) cardBody.push(h('div', { key: 'hold', className: 'pluribus-muted' }, t('pair.card.incomingHold')))
        cardBody.push(h('div', { key: 'actions', className: 'pluribus-admin-inline' },
          h('button', { type: 'button', className: 'pluribus-btn sm pluribus-pair-refresh', disabled: Boolean(busy), onClick: genPairCode }, t('pair.card.refresh')),
          h('button', {
            type: 'button', role: 'switch', 'aria-checked': card.pinned, 'aria-label': t('pair.card.pin'),
            className: 'pluribus-btn sm pluribus-pair-pin' + (card.pinned ? ' primary' : ''),
            onClick: togglePairPin,
          }, card.pinned ? t('pair.card.pinned') : t('pair.card.pin')),
        ))
        cardBody.push(h('div', { key: 'hint', className: 'pluribus-muted pluribus-global-hint' }, card.pinned ? t('pair.card.pinnedHint') : t('pair.card.autoHint')))
        // 配对URL 行 (five rows: 设备名 / ID / IP / 配对码 / 配对URL); only while a code is open —
        // a stale URI is never shown for expired/burned/none.
        if (qrUri) {
          cardBody.push(h('div', { key: 'uriline', className: 'pluribus-admin-inline pluribus-pair-uriline pluribus-pair-row pluribus-pair-row-uri' },
            h('span', { className: 'pluribus-label' }, t('pair.card.uri')),
            h('code', { className: 'pluribus-code pluribus-pair-uri-row' }, qrUri),
            h('button', {
              type: 'button', className: 'pluribus-btn sm pluribus-pair-uri-copy',
              onClick: () => { try { if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) navigator.clipboard.writeText(qrUri).catch(() => {}) } catch { /* ignore */ } },
            }, t('pair.card.copy')),
          ))
        }
        if (qrUri) {
          cardBody.push(h('div', { key: 'qr', className: 'pluribus-pair-qr' },
            qrMatrixSvg(qrUri),
            h('div', { className: 'pluribus-pair-qrtext' },
              h('div', { className: 'pluribus-muted' }, t('pair.qr.hint')),
              h('code', { className: 'pluribus-code pluribus-pair-uri' }, qrUri),
              card.endpoints.length ? h('div', { className: 'pluribus-muted' }, card.endpoints.join(' · ')) : null,
            ),
          ))
        }
        cardBody.push(h('div', { key: 'myhint', className: 'pluribus-muted' }, t('pair.myCode.hint')))

        // ---- incoming invites: invited side only shows a code AFTER agreeing.
        const incomingRows = incoming.map(inv => {
          const from = inv?.from || {}
          const accepted = inv?.status === 'accepted'
          const draft = inviteDrafts[inv?.inviteId] || {}
          const rowEps = inviteEndpoints(inv)
          const shownCode = accepted ? String(inv?.code || '') : ''
          return h('div', { key: inv?.inviteId || from.deviceId, className: 'pluribus-admin-item pluribus-incoming-item' },
            h('div', { className: 'pluribus-admin-itemhead' },
              h('span', { className: 'pluribus-global-devicename' }, from.name || from.deviceId || '?'),
              from.platform ? h('span', { className: 'pluribus-tag' }, from.platform) : null,
              h('span', { className: 'pluribus-tag' + (accepted ? ' done' : ' awaiting-confirm') }, accepted ? t('pair.pending.codeShown') : t('pair.pending.waiting')),
              inv?.expiresAt ? h('span', { className: 'pluribus-muted' }, t('pair.pending.expires', { time: stampLabel(inv.expiresAt) })) : null,
            ),
            rowEps.length ? h('div', { className: 'pluribus-muted' }, rowEps.join(' · ')) : null,
            accepted
              ? h('div', { className: 'pluribus-pair-waiting' },
                h('code', { className: 'pluribus-code pluribus-pair-code pluribus-pair-shown-code' }, shownCode || '—'),
                h('span', { className: 'pluribus-muted' }, t('pair.pending.codeShown')),
                h('button', { type: 'button', className: 'pluribus-btn sm', disabled: Boolean(busy), onClick: () => respondInvite(inv.inviteId, false) }, t('pair.pending.reject')),
              )
              : h('div', { className: 'pluribus-admin-inline' },
                h('button', { type: 'button', className: 'pluribus-btn sm primary', disabled: Boolean(busy), onClick: () => respondInvite(inv.inviteId, true) }, t('pair.pending.accept')),
                h('button', { type: 'button', className: 'pluribus-btn sm', disabled: Boolean(busy), onClick: () => respondInvite(inv.inviteId, false) }, t('pair.pending.reject')),
              ),
            draft.error ? h('div', { className: 'pluribus-global-error', role: 'alert' }, draft.error) : null,
          )
        })

        // ---- outgoing invites: inviter side types the peer's code once accepted.
        const outgoingRows = outgoing.map(inv => {
          const to = inv?.to || {}
          const accepted = inv?.status === 'accepted'
          const draft = outgoingDrafts[inv?.inviteId] || {}
          return h('div', { key: inv?.inviteId || to.deviceId, className: 'pluribus-admin-item pluribus-outgoing-item' },
            h('div', { className: 'pluribus-admin-itemhead' },
              h('span', { className: 'pluribus-global-devicename' }, to.name || to.deviceId || '?'),
              h('span', { className: 'pluribus-tag' + (accepted ? ' done' : ' awaiting-confirm') },
                accepted ? t('pair.request.acceptedHint') : t('pair.request.waiting')),
              inv?.expiresAt ? h('span', { className: 'pluribus-muted' }, t('pair.outgoing.expires', { time: stampLabel(inv.expiresAt) })) : null,
            ),
            inv?.legacy === true ? h('div', { className: 'pluribus-muted', role: 'status' }, t('pair.invite.legacy')) : null,
            accepted
              ? h('div', { className: 'pluribus-admin-inline' },
                h('input', {
                  className: 'pluribus-input pluribus-outgoing-code-input', value: draft.code || '',
                  placeholder: t('pair.outgoing.codePlaceholder'), 'aria-label': t('pair.outgoing.code'),
                  onChange: e => setOutgoingDrafts(prev => ({ ...prev, [inv.inviteId]: { ...(prev[inv.inviteId] || {}), code: e.target.value } })),
                  onKeyDown: e => { if (e.key === 'Enter') dialOutgoing(inv) },
                }),
                h('button', { type: 'button', className: 'pluribus-btn sm primary', disabled: Boolean(busy), onClick: () => dialOutgoing(inv) }, t('pair.outgoing.pair')),
                h('button', { type: 'button', className: 'pluribus-btn sm', disabled: Boolean(busy), onClick: () => cancelOutgoing(inv) }, t('pair.outgoing.cancel')),
              )
              : h('div', { className: 'pluribus-admin-inline' },
                h('button', { type: 'button', className: 'pluribus-btn sm', disabled: Boolean(busy), onClick: () => cancelOutgoing(inv) }, t('pair.outgoing.cancel')),
              ),
            draft.error ? h('div', { className: 'pluribus-global-error', role: 'alert' }, draft.error) : null,
          )
        })

        // ---- 输入信息卡 (join us): three independent entry methods, one 连接 action.
        const codeDigits = pairCodeInput.padEnd(6, ' ').slice(0, 6).split('')
        const codeComplete = pairCodeInput.replace(/\D/g, '').length === 6
        const inputCard = h('div', { key: 'manual', className: 'pluribus-admin-item pluribus-input-card' },
          h('div', { className: 'pluribus-global-subhead' }, t('pair.manual')),
          h('div', { className: 'pluribus-muted' }, t('pair.input.hint')),

          // ① IP + port + 6-digit code
          h('div', { className: 'pluribus-pair-inputrow pluribus-pair-inputrow-ipport' },
            h('label', { className: 'pluribus-field pluribus-pair-ipfield' },
              h('span', { className: 'pluribus-label' }, t('pair.input.ip')),
              h('input', {
                className: 'pluribus-input pluribus-pair-ip-input', value: pairIp, placeholder: t('pair.input.ipPlaceholder'),
                'aria-label': t('pair.input.ip'), inputMode: 'numeric', autoComplete: 'off',
                onChange: e => setPairIp(e.target.value),
                onKeyDown: e => { if (e.key === 'Enter') pairConnect() },
              }),
            ),
            h('label', { className: 'pluribus-field pluribus-pair-portfield' },
              h('span', { className: 'pluribus-label' }, t('pair.input.port')),
              h('input', {
                className: 'pluribus-input pluribus-pair-port-input', value: pairPort, placeholder: t('pair.input.portPlaceholder'),
                'aria-label': t('pair.input.port'), inputMode: 'numeric', autoComplete: 'off',
                onChange: e => setPairPort(e.target.value),
                onKeyDown: e => { if (e.key === 'Enter') pairConnect() },
              }),
            ),
          ),
          h('div', { className: 'pluribus-field pluribus-pair-codefield' },
            h('span', { className: 'pluribus-label' }, t('pair.input.codeLabel')),
            h('div', { className: 'pluribus-pair-codecells', role: 'group', 'aria-label': t('pair.input.codeLabel') },
              codeDigits.map((digit, index) => h('input', {
                key: 'codecell-' + index, ref: (el) => { codeCellRefs.current[index] = el },
                className: 'pluribus-input pluribus-pair-code-cell' + (digit.trim() ? ' filled' : ''),
                value: digit.trim(),
                maxLength: 1, inputMode: 'numeric', autoComplete: 'one-time-code', type: 'text',
                'aria-label': t('pair.input.codeDigit', { n: index + 1 }),
                'data-code-index': index,
                onChange: e => setCodeCell(index, e.target.value, (i) => { setPairCodeFocus(i); focusCodeCell(i) }),
                onKeyDown: e => onCodeCellKeyDown(index, e, (i) => { setPairCodeFocus(i); focusCodeCell(i) }),
                onPaste: e => {
                  try {
                    const text = String(e?.clipboardData?.getData?.('text') ?? '')
                    const digits = text.replace(/\D/g, '').slice(0, 6)
                    if (digits) { if (e.preventDefault) e.preventDefault(); setPairCodeInput(digits); setPairCodeFocus(Math.min(digits.length, 5)); focusCodeCell(Math.min(digits.length, 5)) }
                  } catch { /* no clipboard in tests */ }
                },
              })),
            ),
          ),

          // ② full pairing URI
          h('label', { className: 'pluribus-field' },
            h('span', { className: 'pluribus-label' }, t('pair.input.uri')),
            h('input', {
              className: 'pluribus-input pluribus-paste-input', value: pairPaste, placeholder: t('pair.paste.placeholder'),
              'aria-label': t('pair.input.uri'), onChange: e => setPairPaste(e.target.value),
              onKeyDown: e => { if (e.key === 'Enter') pairConnect() },
            }),
            h('div', { className: 'pluribus-muted' }, t('pair.input.uriHint')),
          ),

          h('div', { className: 'pluribus-admin-inline' },
            h('button', {
              type: 'button', className: 'pluribus-btn sm primary pluribus-manual-connect',
              disabled: Boolean(busy), onClick: pairConnect,
            }, t('lan.pair.connect')),
          ),
          h('div', { className: 'pluribus-muted' }, t('lan.pair.hint')),

          // ---- 方式3 两段式 (搜索 → 点击配对 → 输码): IP + port only, NO code yet.
          h('div', { className: 'pluribus-global-subhead' }, t('pair.probe.title')),
          h('div', { className: 'pluribus-muted' }, t('pair.probe.hint')),
          h('div', { className: 'pluribus-admin-inline pluribus-probe-row' },
            h('button', {
              type: 'button', className: 'pluribus-btn sm pluribus-probe-search',
              disabled: Boolean(busy) || probeBusy, onClick: probePeer,
            }, probeBusy ? t('pair.probe.searching') : t('pair.probe.search')),
          ),
          probeError ? h('div', { className: 'pluribus-global-error pluribus-probe-error', role: 'alert' }, probeError) : null,
          probeState
            ? h('div', { className: 'pluribus-admin-item pluribus-probe-result' },
              h('div', { className: 'pluribus-admin-itemhead' },
                h('span', { className: 'pluribus-dot on' }),
                h('span', { className: 'pluribus-global-devicename' }, `${t('pair.probe.foundLabel')}: ${probeState.name || probeState.deviceId}`),
                probeState.endpoints.length ? h('span', { className: 'pluribus-muted' }, probeState.endpoints.join(' · ')) : h('span', { className: 'pluribus-muted' }, `${probeState.host}:${probeState.port}`),
              ),
              !probeCodeOpen
                ? h('div', { className: 'pluribus-admin-inline' },
                  h('button', {
                    type: 'button', className: 'pluribus-btn sm primary pluribus-probe-pair',
                    disabled: Boolean(busy), onClick: openProbeCode,
                  }, t('pair.probe.clickToPair')),
                )
                : h('div', { className: 'pluribus-probe-codebox' },
                  h('div', { className: 'pluribus-muted' }, t('pair.probe.codePrompt')),
                  h('div', { className: 'pluribus-admin-inline' },
                    h('input', {
                      className: 'pluribus-input pluribus-probe-code-input', value: probeCode,
                      placeholder: '123456', 'aria-label': t('pair.probe.code'), inputMode: 'numeric', maxLength: 6,
                      onChange: e => setProbeCode(String(e.target.value || '').replace(/\D/g, '').slice(0, 6)),
                      onKeyDown: e => { if (e.key === 'Enter') dialProbe() },
                    }),
                    h('button', {
                      type: 'button', className: 'pluribus-btn sm primary pluribus-probe-dial',
                      disabled: Boolean(busy) || probeDailing, onClick: dialProbe,
                    }, probeDailing ? '…' : t('pair.probe.pair')),
                    h('button', {
                      type: 'button', className: 'pluribus-btn sm pluribus-probe-cancel',
                      disabled: Boolean(busy), onClick: () => { setProbeCodeOpen(false); setProbeCode(''); setProbeDialError('') },
                    }, t('pair.probe.cancel')),
                  ),
                  probeDialError ? h('div', { className: 'pluribus-global-error pluribus-probe-dial-error', role: 'alert' }, probeDialError) : null,
                ),
            )
            : null,
        )

        return h('section', { className: 'pluribus-global-card', 'aria-label': t('admin.section.pair'), ref: pairSectionRef },
          h('div', { className: 'pluribus-global-cardhead' }, h('div', { className: 'pluribus-global-cardtitle' }, t('admin.section.pair'))),
          h('div', { key: 'card', className: 'pluribus-admin-item' }, cardBody),

          h('div', { className: 'pluribus-global-subhead' }, t('pair.discovered')),
          (state.discovered || []).length === 0
            ? h('div', { className: 'pluribus-global-empty' }, t('pair.discovered.empty'))
            : (state.discovered || []).map(d => h('div', { key: d.deviceId, className: 'pluribus-admin-item' },
              h('div', { className: 'pluribus-admin-itemhead' },
                h('span', { className: 'pluribus-dot on' }),
                h('span', { className: 'pluribus-global-devicename' }, d.name || d.deviceId),
                d.platform ? h('span', { className: 'pluribus-tag' }, d.platform) : null,
                h('span', { className: 'pluribus-muted' }, t('pair.lastSeen', { time: d.lastSeen ? stampLabel(d.lastSeen) : '—' })),
                h('button', { type: 'button', className: 'pluribus-btn sm primary', disabled: Boolean(busy), onClick: () => inviteDiscovered(d) }, t('pair.invite')),
              ),
              h('div', { className: 'pluribus-muted' }, inviteEndpoints(d).join(' · ')),
            )),

          h('div', { className: 'pluribus-global-subhead' }, t('pair.pending')),
          incoming.length === 0
            ? h('div', { className: 'pluribus-global-empty' }, t('pair.pending.empty'))
            : incomingRows,

          h('div', { className: 'pluribus-global-subhead' }, t('pair.outgoing.title')),
          outgoing.length === 0
            ? h('div', { className: 'pluribus-global-empty' }, t('pair.outgoing.empty'))
            : outgoingRows,

          inputCard,
        )
      }

      const renderDevices = () => {
        const discovered = Array.isArray(state.discovered) ? state.discovered : []
        const blocked = Array.isArray(state.blocked) ? state.blocked : []
        const discoveredRow = (d) => {
          const ip = Array.isArray(d.lanAddrs) && d.lanAddrs.length ? d.lanAddrs[0] : (d.host || '')
          const port = Number(d.lanPort || d.port) || 0
          return h('div', { key: 'disc:' + d.deviceId, className: 'pluribus-global-device pluribus-discovered-row' },
            h('span', { className: 'pluribus-dot on' }),
            h('span', { className: 'pluribus-global-devicename' }, d.name || d.deviceId),
            d.platform ? h('span', { className: 'pluribus-tag' }, d.platform) : null,
            h('span', { className: 'pluribus-muted pluribus-device-ip' }, `${t('devices.ip')} ${ip || '—'}`),
            h('span', { className: 'pluribus-muted pluribus-device-port' }, `${t('devices.port')} ${port || '—'}`),
            h('button', {
              type: 'button', className: 'pluribus-btn sm primary pluribus-device-pair',
              disabled: Boolean(busy), onClick: () => inviteDiscovered(d),
            }, t('pair.invite')),
          )
        }
        return h('section', { className: 'pluribus-global-card', 'aria-label': t('admin.section.devices') },
          h('div', { className: 'pluribus-global-cardhead' },
            h('div', { className: 'pluribus-global-cardtitle' }, t('admin.section.devices'), h('span', { className: 'pluribus-global-count' }, `· ${peers.length + 1}`)),
          ),
          h('div', { className: 'pluribus-global-device' },
            h('span', { className: 'pluribus-dot on' }),
            h('span', { className: 'pluribus-global-devicename' }, status?.deviceName || selfId || '—'),
            h('span', { className: 'pluribus-tag' }, t('transport.self')),
            lanLabels.length ? h('span', { className: 'pluribus-muted' }, lanLabels[0]) : null,
          ),

          // ---- discovered (not paired yet): 「配对」 → pair.invite
          h('div', { className: 'pluribus-global-subhead' }, t('devices.discovered')),
          discovered.length === 0
            ? h('div', { className: 'pluribus-global-empty pluribus-discovered-empty' }, t('pair.discovered.empty'))
            : discovered.map(discoveredRow),
          h('div', { className: 'pluribus-muted pluribus-discovered-count' }, t('devices.discoveredCount', { count: discovered.length })),

          // ---- paired devices (已连接 / 离线): unpair / block keep their 2-step confirm
          h('div', { className: 'pluribus-global-subhead' }, t('devices.paired')),
          peers.length === 0 ? h('div', { className: 'pluribus-global-empty' }, t('global.noPeers')) : peers.map(p => {
            const connected = p.online !== false && (p.transport === 'lan' || p.transport === 'relay')
            return h('div', { key: p.deviceId || p.name, className: 'pluribus-global-device', 'data-paired': '1' },
              h('span', { className: 'pluribus-dot' + (connected ? ' on' : '') }),
              h('span', { className: 'pluribus-global-devicename' }, p.name || p.deviceId || '?'),
              connected ? h('span', { className: 'pluribus-tag done pluribus-device-connected' }, t('devices.connected')) : null,
              p.transport === 'lan' ? h('span', { className: 'pluribus-tag lan' }, t('transport.lan')) : null,
              p.transport === 'relay' ? h('span', { className: 'pluribus-tag relay' }, t('transport.relay')) : null,
              p.online === false ? h('span', { className: 'pluribus-tag' }, t('devices.offline')) : null,
              p.dispatchPolicy ? h('span', { className: 'pluribus-tag' }, t(`settings.policy.${p.dispatchPolicy}`)) : null,
              deviceEndpoint(p) ? h('span', { className: 'pluribus-muted' }, deviceEndpoint(p)) : null,
              p.lastSeen ? h('span', { className: 'pluribus-muted' }, stampLabel(p.lastSeen)) : null,
              confirmButton('peer-remove:' + p.deviceId, t('devices.remove'), t('devices.remove.confirm'), () => removePeer(p.deviceId)),
              confirmButton('peer-block:' + p.deviceId, t('devices.block'), t('devices.block.confirm'), () => blockDevice(p.deviceId)),
            )
          }),
          // Blocked devices are gone from `peers`, so they get their own rows: this
          // is the only way back (拉黑 = remove + block, 解除拉黑 = may pair again).
          blocked.length ? h('div', { className: 'pluribus-global-subhead' }, t('devices.blocked', { count: blocked.length })) : null,
          blocked.map(id => h('div', { key: 'blocked:' + id, className: 'pluribus-global-device' },
            h('span', { className: 'pluribus-dot' }),
            h('code', { className: 'pluribus-code' }, id),
            h('button', {
              type: 'button', className: 'pluribus-btn sm', disabled: Boolean(busy),
              onClick: () => unblockPeer(id),
            }, t('devices.unblock')),
          )),
          blocked.length ? h('div', { className: 'pluribus-muted' }, t('devices.unblock.hint')) : null,
        )
      }

      const renderGroups = () => h('section', { className: 'pluribus-global-card', 'aria-label': t('admin.section.groups') },
        h('div', { className: 'pluribus-global-cardhead' },
          h('div', { className: 'pluribus-global-cardtitle' }, t('admin.section.groups'), h('span', { className: 'pluribus-global-count' }, `· ${(state.groups || []).length}`)),
        ),
        h('div', { className: 'pluribus-admin-item' },
          h('div', { className: 'pluribus-admin-itemhead' },
            h('span', { className: 'pluribus-global-devicename' }, t('group.builtin.local')),
            h('span', { className: 'pluribus-tag' }, t('group.builtin')),
          ),
          h('div', { className: 'pluribus-muted' }, t('group.builtin.hint')),
        ),
        (state.groups || []).length === 0 ? h('div', { className: 'pluribus-global-empty' }, t('group.empty')) : null,
        (state.groups || []).map(g => {
          const draft = groupDraftOf(g)
          return h('div', { key: g.id, className: 'pluribus-admin-item' },
            h('div', { className: 'pluribus-admin-inline' },
              h('input', {
                key: 'name:' + g.id, className: 'pluribus-input', value: draft.name, 'aria-label': t('group.name'), placeholder: t('group.namePlaceholder'),
                onChange: e => setGroupDraft(g, { name: e.target.value }),
              }),
              h('button', { key: 'save:' + g.id, type: 'button', className: 'pluribus-btn sm primary', disabled: Boolean(busy) || !String(draft.name || '').trim(), onClick: () => saveGroup(g) }, t('group.save')),
              h('span', { key: 'delwrap:' + g.id }, confirmButton('group-delete:' + g.id, t('group.delete'), t('group.delete.confirm'), () => deleteGroup(g))),
            ),
            h('div', { className: 'pluribus-global-subhead' }, t('group.members')),
            h('div', { className: 'pluribus-checks' }, deviceChoices().map(d => h('label', { key: g.id + ':' + d.deviceId, className: 'pluribus-check' },
              h('input', {
                type: 'checkbox', checked: (draft.members || []).includes(d.deviceId),
                onChange: () => setGroupDraft(g, { members: toggleId(draft.members || [], d.deviceId) }),
              }),
              h('span', null, d.name || d.deviceId),
              d.self ? h('span', { className: 'pluribus-tag' }, t('transport.self')) : null,
            ))),
          )
        }),
        h('div', { className: 'pluribus-admin-item' },
          h('div', { className: 'pluribus-global-subhead' }, t('group.new')),
          h('div', { className: 'pluribus-admin-inline' },
            h('input', {
              className: 'pluribus-input', value: newGroup.name, placeholder: t('group.namePlaceholder'), 'aria-label': t('group.new'),
              onChange: e => setNewGroup(prev => ({ ...prev, name: e.target.value })),
            }),
            h('button', { type: 'button', className: 'pluribus-btn sm primary', disabled: Boolean(busy) || !String(newGroup.name || '').trim(), onClick: createGroup }, t('group.create')),
          ),
          h('div', { className: 'pluribus-checks' }, deviceChoices().map(d => h('label', { key: d.deviceId, className: 'pluribus-check' },
            h('input', {
              type: 'checkbox', checked: (newGroup.members || []).includes(d.deviceId),
              onChange: () => setNewGroup(prev => ({ ...prev, members: toggleId(prev.members || [], d.deviceId) })),
            }),
            h('span', null, d.name || d.deviceId),
          ))),
        ),
      )

      const renderRooms = () => h('section', { className: 'pluribus-global-card', 'aria-label': t('admin.section.rooms') },
        h('div', { className: 'pluribus-global-cardhead' },
          h('div', { className: 'pluribus-global-cardtitle' }, t('admin.section.rooms'), h('span', { className: 'pluribus-global-count' }, `· ${(state.rooms || []).length}`)),
        ),
        (state.rooms || []).length === 0 ? h('div', { className: 'pluribus-global-empty' }, t('global.noRooms')) : (state.rooms || []).map(r => {
          const draft = roomDraftOf(r)
          const preview = state.previews?.[r.id]?.message || null
          const n = unread[r.id] || 0
          const bound = boundSessionForRoom(r, state.bindings, selfId)
          const candidates = inviteCandidates(peers, r, selfId)
          return h('div', { key: r.id, className: 'pluribus-global-room' },
            h('div', { className: 'pluribus-global-roomhead' },
              h('span', { className: 'pluribus-global-roomtitle', title: r.title || r.id }, r.title || r.id),
              n > 0 ? h('span', { className: 'pluribus-tag unread' }, `${n} · ${t('room.unread', { count: n })}`) : null,
              h('span', { className: 'pluribus-muted' }, t('global.members', { count: (r.members || []).length })),
            ),
            preview ? h('div', { className: 'pluribus-global-last' },
              h('span', { className: 'pluribus-global-lasttext', title: preview.text || '' }, messagePreview(preview, 72)),
              preview.time ? h('span', { className: 'pluribus-muted' }, stampLabel(preview.time)) : null,
            ) : null,
            h('div', { className: 'pluribus-admin-inline' },
              h('input', {
                className: 'pluribus-input', value: draft.title, 'aria-label': t('room.new.title'), placeholder: t('room.new.titlePlaceholder'),
                onChange: e => setRoomDraft(r, { title: e.target.value }),
              }),
              h('input', {
                className: 'pluribus-input', value: draft.goal, 'aria-label': t('room.new.goal'), placeholder: t('room.new.goalPlaceholder'),
                onChange: e => setRoomDraft(r, { goal: e.target.value }),
              }),
              h('button', { type: 'button', className: 'pluribus-btn sm pluribus-room-save', disabled: Boolean(busy) || !String(draft.title || '').trim(), onClick: () => saveRoom(r) }, t('room.rename.submit')),
              confirmButton('room-delete:' + r.id, t('room.delete'), t('room.delete.confirm'), () => deleteRoom(r.id)),
            ),
            h('div', { className: 'pluribus-global-subhead' }, `${t('room.members')} · ${(r.members || []).length}`),
            (r.members || []).map(m => h('div', { key: m.deviceId, className: 'pluribus-global-device' },
              h('span', { className: 'pluribus-global-devicename' }, m.name || m.deviceId || '?'),
              m.deviceId === selfId ? h('span', { className: 'pluribus-tag' }, t('transport.self')) : null,
              m.role === 'owner' ? h('span', { className: 'pluribus-tag' }, t('room.owner')) : null,
              m.deviceId !== selfId
                ? confirmButton('room-kick:' + r.id + ':' + m.deviceId, t('room.kick'), t('room.kick.confirm'), () => kickMember(r.id, m.deviceId))
                : null,
            )),
            h('div', { className: 'pluribus-global-subhead' }, t('room.invite.title')),
            candidates.length === 0
              ? h('div', { className: 'pluribus-muted' }, t('room.invite.empty'))
              : h('div', { className: 'pluribus-checks' }, candidates.map(p => h('label', { key: p.deviceId, className: 'pluribus-check' },
                h('input', {
                  type: 'checkbox', checked: (draft.invite || []).includes(p.deviceId),
                  onChange: () => setRoomDraft(r, { invite: toggleId(draft.invite || [], p.deviceId) }),
                }),
                h('span', null, p.name || p.deviceId),
                p.transport === 'lan' ? h('span', { className: 'pluribus-tag lan' }, t('transport.lan')) : null,
                p.transport === 'relay' ? h('span', { className: 'pluribus-tag relay' }, t('transport.relay')) : null,
              ))),
            h('div', { className: 'pluribus-panel-actions' },
              h('button', { type: 'button', className: 'pluribus-btn sm', disabled: Boolean(busy) || !(draft.invite || []).length, onClick: () => inviteToRoom(r) }, t('room.invite.submit')),
              bound
                ? (open
                  ? h('button', { type: 'button', className: 'pluribus-global-link', onClick: () => openSession(bound) }, t('global.open'))
                  : h('span', { className: 'pluribus-muted' }, bound))
                : h('span', { className: 'pluribus-muted' }, t('global.unbound')),
              n > 0 ? h('button', { type: 'button', className: 'pluribus-global-link', onClick: () => markRead(r) }, t('global.markRead')) : null,
            ),
          )
        }),
        h('div', { className: 'pluribus-admin-item' },
          h('div', { className: 'pluribus-global-subhead' }, t('room.manage.new')),
          h('div', { className: 'pluribus-admin-inline' },
            h('input', {
              className: 'pluribus-input', value: newRoom.title, placeholder: t('room.new.titlePlaceholder'), 'aria-label': t('room.new.title'),
              onChange: e => setNewRoom(prev => ({ ...prev, title: e.target.value })),
            }),
            h('input', {
              className: 'pluribus-input', value: newRoom.goal, placeholder: t('room.new.goalPlaceholder'), 'aria-label': t('room.new.goal'),
              onChange: e => setNewRoom(prev => ({ ...prev, goal: e.target.value })),
            }),
            h('button', { type: 'button', className: 'pluribus-btn sm primary', disabled: Boolean(busy) || !String(newRoom.title || '').trim(), onClick: createRoom }, t('room.new.submit')),
          ),
          h('div', { className: 'pluribus-global-subhead' }, t('room.new.members')),
          h('div', { className: 'pluribus-checks' }, inviteCandidates(peers, null, selfId).map(p => h('label', { key: p.deviceId, className: 'pluribus-check' },
            h('input', {
              type: 'checkbox', checked: (newRoom.members || []).includes(p.deviceId),
              onChange: () => setNewRoom(prev => ({ ...prev, members: toggleId(prev.members || [], p.deviceId) })),
            }),
            h('span', null, p.name || p.deviceId),
            p.transport === 'lan' ? h('span', { className: 'pluribus-tag lan' }, t('transport.lan')) : null,
            p.transport === 'relay' ? h('span', { className: 'pluribus-tag relay' }, t('transport.relay')) : null,
          ))),
        ),
      )

      const renderTaskGroup = (label, list, mode) => {
        if (!list || list.length === 0) return null
        return h('div', { className: 'pluribus-global-tasks' },
          h('div', { className: 'pluribus-global-subhead' }, `${label} · ${list.length}`),
          list.map(task => {
            const local = taskIsLocal(task, selfId)
            const from = task.fromDeviceId && task.fromDeviceId !== selfId ? t('global.from', { name: task.fromDeviceId }) : ''
            const mine = task.toDeviceId && task.toDeviceId === selfId ? t('task.forMe') : ''
            const showMeta = Boolean(mine || from || !local || task.createdAt)
            return h('div', { key: task.id, className: 'pluribus-global-task' },
              showMeta ? h('div', { className: 'pluribus-global-taskmeta' },
                mine ? h('span', { className: 'pluribus-tag' }, mine) : null,
                from ? h('span', null, from) : null,
                !local ? h('span', null, task.toDeviceId || '') : null,
                task.createdAt ? h('span', null, stampLabel(task.createdAt)) : null,
              ) : null,
              h(TaskCard, {
                task, t, busy: Boolean(busy),
                canAct: local && mode !== 'recent',
                onConfirm: id => actTask('task.confirm', id),
                onDeny: id => actTask('task.deny', id),
                onCancel: id => actTask('task.cancel', id),
              }),
            )
          }),
        )
      }

      const renderTasks = () => {
        const groups = panelTaskGroups(state.tasks, 6)
        return h('section', { className: 'pluribus-global-card', 'aria-label': t('admin.section.tasks') },
          h('div', { className: 'pluribus-global-cardhead' },
            h('div', { className: 'pluribus-global-cardtitle' }, t('admin.section.tasks'), h('span', { className: 'pluribus-global-count' }, `· ${(state.tasks || []).length}`)),
          ),
          renderTaskGroup(t('task.pending'), groups.pending, 'pending'),
          renderTaskGroup(t('task.active'), groups.active, 'active'),
          renderTaskGroup(t('task.recent'), groups.recent, 'recent'),
          (state.tasks || []).length === 0 ? h('div', { className: 'pluribus-global-empty' }, t('global.noTasks')) : null,
        )
      }

      return h('div', { className: 'pluribus-global' },
        h('style', null, css),
        h('div', { className: 'pluribus-global-inner' },
          h('div', { className: 'pluribus-global-head' },
            h('div', null,
              h('h1', { className: 'pluribus-global-title' }, t('view.pluribus')),
              h('p', { className: 'pluribus-global-sub' }, t('admin.subtitle')),
            ),
            h('div', { className: 'pluribus-global-actions' },
              h('span', { className: 'pluribus-muted' }, t('global.autoRefresh')),
              h('button', { type: 'button', className: 'pluribus-btn sm', onClick: refresh, disabled: refreshing }, refreshing ? '…' : t('global.refresh')),
            ),
          ),
          error ? h('div', { className: 'pluribus-global-error', role: 'alert' }, error) : null,
          notice ? h('div', { className: 'pluribus-muted', role: 'status' }, notice) : null,
          !status && loading
            ? h('div', { className: 'pluribus-global-empty' }, t('loading'))
            : h('div', { className: 'pluribus-admin-sections' },
              renderLocal(),
              renderPersonal(),
              renderPair(),
              renderDevices(),
              renderGroups(),
              renderRooms(),
              renderTasks(),
            ),
        ),
      )
    }

    return {
      inject: ['slots', 'connection', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'pluribus: dictionaries')
        const t = ctx.locale.bind(NS)
        // Native conversation: independent @ button + member overlay.
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left', id: 'pluribus-at', order: 60, locale: NS,
          inject: () => ({ ctx }),
        }, AtButton))
        ctx.slots.inject('conversation.input.overlay', () => ctx.slots.register({
          name: 'conversation.input.overlay', id: 'pluribus-members', order: 10, locale: NS,
          inject: () => ({ ctx }),
        }, MembersOverlay))
        ctx.slots.inject('conversation.chat.user.before', () => ctx.slots.register({
          name: 'conversation.chat.user.before', locale: NS,
          select: selectPluribusSource,
          inject: () => ({ ctx }),
        }, SourceHeader))
        ctx.slots.inject('conversation.input.placeholder', () => ctx.slots.register({
          name: 'conversation.input.placeholder', locale: NS,
          select: selectPlaceholder,
          inject: () => ({ ctx }),
        }, PlaceholderHint))
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'pluribus-tasks', order: 20, locale: NS,
          inject: () => ({ ctx }),
        }, TaskDock))
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'pluribus.pair-request', order: 80, locale: NS,
          inject: () => ({ ctx }),
        }, PairRequestOverlay))
        // Root-scoped management page: the sidebar row (#pluribus) opens the `main` panel whose key is the same id.
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'pluribus', locale: NS,
          inject: () => ({ ctx }),
        }, PluribusPanel))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'pluribus', order: 30, locale: NS,
          label: () => t('view.pluribus'),
        }, PluribusPanelIcon))
        // The old conversation tab and header capsule slots are intentionally NOT registered (v3 1.8).
        // Native @ trigger source (chip + ASCII lexicon) — registered through a NESTED
        // inject so the module-level `inject` stays ['slots','connection','locale'] and a
        // missing inputTriggers service never blocks the rest of the plugin.
        mentionCtx = ctx
        try {
          if (typeof ctx.inject === 'function') {
            ctx.inject(['inputTriggers'], (scope) => {
              const svcName = 'inputTriggers'
              const svc = scope?.inputTriggers ?? (typeof scope?.get === 'function' ? scope.get(svcName) : undefined)
              if (!svc || typeof svc.registerSource !== 'function') return
              const effect = typeof scope?.effect === 'function' ? (fn) => scope.effect(fn) : (fn) => ctx.effect(fn)
              effect(() => svc.registerSource(mentionSource))
            })
          } else {
            const triggerName = 'inputTriggers'
            const svc = typeof ctx.get === 'function' ? ctx.get(triggerName) : undefined
            if (svc && typeof svc.registerSource === 'function') ctx.effect(() => svc.registerSource(mentionSource))
          }
        } catch { /* the trigger source is additive: never break activation */ }
      },
      // Pure helpers exposed for tests/client.test.mjs; the plugin loader ignores unknown exports.
      __test: {
        dicts: { zh, en },
        css, timeLabel,
        inviteCandidates, lanEndpointLabels, deviceEndpoint, inviteEndpoints, unreadCounts, toggleId,
        applySnapshot, sameBinding, applyPanelSnapshot, pickSnapshotFields,
        seedSeen, seedSeenFromReads, lastMessageOf, messagePreview, stampLabel,
        panelTaskGroups, taskIsLocal, boundSessionForRoom, openSessionAction, openManagePage, busyDeviceIds,
        memberSections, flattenMembers, insertPlainMention, atMenu,
        sourceType, sourceHeaderModel, selectPluribusSource, selectPlaceholder, PLACEHOLDER_HINT, noteBoundSessions,
        dockTasks,
        pairFailureText, pairFailureTextOf, outgoingInviteOf, incomingInviteOf, pairCardState,
        PAIR_REFRESH_MS, pairCardStore, pairPinnedRotator, liveIncomingInvites, hasLiveIncoming, pairCardView, createPairRefresher,
        parsePairUri, profileInitial, profileAvatarColor, profileNameError,
        mentionSource, noteMentionCache, mentionLexicon, subscribeMentionLexicon, __resetMentionCache,
        qrEncode, qrMatrixSvg,
      },
    }
  },
})
