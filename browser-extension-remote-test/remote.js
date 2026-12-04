/*
 * remote.js —— 远程模式联网层（由 service-worker.js 通过 importScripts 引入）
 *
 * 职责：
 *   1) 用配对码连到服务器中继 ws://<host>:<port>/ws/remote
 *   2) 把中继转发来的 operation 转成 chrome.debugger / chrome.tabs 调用
 *   3) 结果回传 {t:'res', rid, ok, value}
 *
 * 纯本地测试版不动这个文件之外的采集逻辑；popup 只负责填写服务器地址和配对码、点连接。
 * -electron 插件侧：native-host/remote-client.mjs + server relay.py
 */
(function () {
  'use strict';

  var state = {
    ws: null,
    code: '',
    server: '',
    connected: false,
    leases: {}       // lease -> tabId
  };

  function log() {
    try { console.log.apply(console, ['[DSH远程]'].concat([].slice.call(arguments))); } catch (e) {}
  }

  function cfg() {
    return new Promise(function (resolve) {
      try {
        chrome.storage.local.get(['dshRemoteServer', 'dshRemoteCode'], function (v) {
          resolve({ server: v.dshRemoteServer || '', code: v.dshRemoteCode || '' });
        });
      } catch (e) { resolve({ server: '', code: '' }); }
    });
  }

  function newLease() {
    return 'lease-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  // lease 持久化：SW 被杀重启后内存 state.leases 会丢，
  // 存进 chrome.storage.session（SW 重启保留、浏览器重启清空），
  // 用到时按需恢复，避免插件拿着旧 lease 报 unknown lease。
  function leaseKey(lease) { return 'dshLease:' + lease; }
  function saveLease(lease, tabId) {
    state.leases[lease] = tabId;
    try { chrome.storage.session.set({ [leaseKey(lease)]: tabId }); } catch (e) {}
  }
  function dropLease(lease) {
    delete state.leases[lease];
    try { chrome.storage.session.remove(leaseKey(lease)); } catch (e) {}
  }
  async function restoreLease(lease) {
    if (state.leases[lease] != null) return state.leases[lease];
    return new Promise(function (resolve) {
      try {
        chrome.storage.session.get(leaseKey(lease), function (v) {
          var tabId = v && v[leaseKey(lease)];
          if (tabId != null) state.leases[lease] = tabId;
          resolve(tabId == null ? null : tabId);
        });
      } catch (e) { resolve(null); }
    });
  }

  // ---------- CDP / tabs 操作 ----------
  async function listTabs() {
    var tabs = await chrome.tabs.query({});
    return tabs.filter(function (t) { return t.id != null; }).map(function (t) {
      return { tabId: t.id, title: t.title || '', url: t.url || '' };
    });
  }

  async function ensureAttached(tabId) {
    try { await chrome.debugger.attach({ tabId: tabId }, '1.3'); }
    catch (e) {
      // already attached is fine
      if (!/already attached/i.test(String(e && e.message || e))) throw e;
    }
  }

  async function attachTab(tabId) {
    await ensureAttached(tabId);
    var lease = newLease();
    saveLease(lease, tabId);
    return { lease: lease, tabId: tabId };
  }

  async function detachLease(lease) {
    var tabId = await restoreLease(lease);
    dropLease(lease);
    if (tabId == null) return { ok: true };
    try { await chrome.debugger.detach({ tabId: tabId }); } catch (e) {}
    return { ok: true };
  }

  async function createTab() {
    var tab = await chrome.tabs.create({ url: 'about:blank' });
    return await attachTab(tab.id);
  }

  async function closeTab(tabId) {
    try { await chrome.tabs.remove(tabId); } catch (e) {}
    // clean any leases pointing at it
    Object.keys(state.leases).forEach(function (k) {
      if (state.leases[k] === tabId) dropLease(k);
    });
    return { ok: true };
  }

  async function cdp(operation) {
    var tabId = await restoreLease(operation.lease);
    if (tabId == null) throw new Error('unknown lease: ' + operation.lease);
    var target = { tabId: tabId };
    if (operation.sessionId) target.sessionId = operation.sessionId;
    try {
      if (operation.method === 'Page.captureScreenshot') {
        return await captureScreenshotSafe(target, operation.params || {});
      }
      var r = await chrome.debugger.sendCommand(target, operation.method, operation.params || {});
      return r || {};
    } catch (e) {
      // SW 重启后 debugger attach 可能也失效了：重新 attach 再试一次
      if (/not attached|Inspected target|detached/i.test(String(e && e.message || e))) {
        await ensureAttached(tabId);
        var r2 = await chrome.debugger.sendCommand(target, operation.method, operation.params || {});
        return r2 || {};
      }
      throw e;
    }
  }

  // 手机 Edge 的 captureScreenshot 对大输出区域会静默挂死（实测输出 >~500K 物理像素必挂，
  // 且与 clip 位置/格式无关）。绕过：临时把视口缩到输出宽 ~450 的替身尺寸再截，截完必恢复。
  var SHOT_MAX_W = 450;
  async function captureScreenshotSafe(target, params) {
    var p2 = {};
    if (params.format) p2.format = params.format;
    if (params.quality != null) p2.quality = params.quality;
    p2.fromSurface = true;
    var metrics = await chrome.debugger.sendCommand(target, 'Page.getLayoutMetrics', {});
    var vp = (metrics && metrics.cssLayoutViewport) || {};
    var cw = vp.clientWidth || 0, ch = vp.clientHeight || 0;
    if (cw > 0 && ch > 0) {
      var scale = Math.min(1, SHOT_MAX_W / cw);
      var ow = Math.max(1, Math.round(cw * scale));
      var oh = Math.max(1, Math.round(ch * scale));
      try {
        await chrome.debugger.sendCommand(target, 'Emulation.setDeviceMetricsOverride', { width: ow, height: oh, deviceScaleFactor: 1, mobile: true });
        try {
          return (await chrome.debugger.sendCommand(target, 'Page.captureScreenshot', p2)) || {};
        } finally {
          try { await chrome.debugger.sendCommand(target, 'Emulation.clearDeviceMetricsOverride', {}); } catch (e) {}
        }
      } catch (e) {
        // override 路径失败则退回原始请求（小页面本来就能直接截）
        try { await chrome.debugger.sendCommand(target, 'Emulation.clearDeviceMetricsOverride', {}); } catch (e2) {}
      }
    }
    return (await chrome.debugger.sendCommand(target, 'Page.captureScreenshot', p2)) || {};
  }

  async function handleOperation(operation) {
    if (!operation || typeof operation.kind !== 'string') throw new Error('bad operation');
    switch (operation.kind) {
      case 'list':     return await listTabs();
      case 'create':   return await createTab();
      case 'attach':   return await attachTab(operation.tabId);
      case 'detach':   return await detachLease(operation.lease);
      case 'close':    return await closeTab(operation.tabId);
      case 'cdp':      return await cdp(operation);
      case 'ping':     return { ok: true };
      default:         throw new Error('unsupported operation: ' + operation.kind);
    }
  }

  // ---------- WebSocket ----------
  function wsUrl(server) {
    var s = server || '';
    // nginx 把 /dsh-remote/* 去掉前缀后转发给中继的 /ws/remote
    var base;
    if (s.indexOf('ws://') === 0 || s.indexOf('wss://') === 0) base = s.replace(/\/$/, '');
    else if (s.indexOf('http://') === 0 || s.indexOf('https://') === 0) base = s.replace(/^http/, 'ws').replace(/\/$/, '');
    else base = 'ws://' + s.replace(/\/$/, '');
    // 已经带前缀就不重复加
    if (base.indexOf('/dsh-remote') !== -1) return base;
    return base + '/dsh-remote/ws/remote';
  }

  function send(obj) {
    if (state.ws && state.ws.readyState === 1) {
      state.ws.send(JSON.stringify(obj));
    }
  }

  async function onRequest(msg) {
    var op = msg.op || (msg.payload && msg.payload.op);
    var operation = msg.operation || (msg.payload && msg.payload.operation);
    var rid = msg.rid;
    try {
      var value;
      if (op === 'hello') {
        value = { ok: true, device: 'edge-canary', caps: ['cdp', 'tabs'] };
      } else if (op === 'cdp') {
        value = await handleOperation(operation);
      } else {
        throw new Error('unsupported op: ' + op);
      }
      send({ t: 'res', rid: rid, ok: true, value: value });
    } catch (e) {
      send({ t: 'res', rid: rid, ok: false, error: String((e && e.message) || e) });
    }
  }

  async function connect(server, code) {
    disconnect();
    state.server = server;
    state.code = code;
    var url = wsUrl(server) + '?code=' + encodeURIComponent(code);
    log('connecting', url);
    return new Promise(function (resolve, reject) {
      var ws;
      try { ws = new WebSocket(url); }
      catch (e) { reject(e); return; }
      state.ws = ws;
      var settled = false;
      var timer = setTimeout(function () {
        if (!settled) { settled = true; reject(new Error('连接超时')); try { ws.close(); } catch (e) {} }
      }, 10000);

      ws.onopen = function () {
        ws.send(JSON.stringify({ t: 'hello', code: code, device: 'edge-canary', caps: ['cdp', 'tabs'] }));
      };
      ws.onmessage = function (ev) {
        var msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        if (msg.t === 'welcome') {
          state.connected = true;
          settled = true;
          clearTimeout(timer);
          log('配对成功');
          notifyStatus();
          resolve(true);
        } else if (msg.t === 'denied') {
          settled = true;
          clearTimeout(timer);
          state.connected = false;
          reject(new Error(msg.error || '配对码错误'));
        } else if (msg.t === 'req') {
          onRequest(msg);
        } else if (msg.t === 'ping') {
          send({ t: 'pong' });
        }
      };
      ws.onerror = function (e) {
        if (!settled) { settled = true; clearTimeout(timer); reject(new Error('WebSocket 错误')); }
      };
      ws.onclose = function () {
        state.connected = false;
        state.ws = null;
        clearTimeout(timer);
        notifyStatus();
        log('断开');
      };
    });
  }

  function disconnect() {
    state.connected = false;
    if (state.ws) { try { state.ws.close(); } catch (e) {} state.ws = null; }
    notifyStatus();
  }

  function notifyStatus() {
    try {
      chrome.runtime.sendMessage({ type: 'remoteStatus', connected: state.connected, server: state.server });
    } catch (e) {}
  }

  function status() {
    return { connected: state.connected, server: state.server, codeSet: !!state.code };
  }

  // ---------- 消息入口（来自 popup）----------
  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || typeof msg.type !== 'string') return;
    (async function () {
      try {
        if (msg.type === 'remoteConnect') {
          var saved = await cfg();
          var server = msg.server || saved.server;
          var code = msg.code || saved.code;   // 留空则复用已保存的配对码
          if (!server || !code) throw new Error('服务器地址和配对码都不能为空');
          await chrome.storage.local.set({ dshRemoteServer: server, dshRemoteCode: code });
          await connect(server, code);
          sendResponse({ ok: true, connected: true });
          return;
        }
        if (msg.type === 'remoteDisconnect') {
          disconnect();
          sendResponse({ ok: true, connected: false });
          return;
        }
        if (msg.type === 'remoteStatus') {
          var c = await cfg();
          var s = status();
          sendResponse({ ok: true, connected: s.connected, server: s.server || c.server, codeSet: !!(s.codeSet || c.code) });
          return;
        }
        if (msg.type === 'remoteKeepalive') {
          // 保活心跳：worker 被唤醒时检查连接，断了且配置齐全就自动重连
          if (!state.connected) {
            var kc = await cfg();
            if (kc.server && kc.code) {
              try { await connect(kc.server, kc.code); } catch (e) { log('心跳重连失败', String(e)); }
            }
          }
          sendResponse({ ok: true, connected: state.connected });
          return;
        }
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true;
  });

  // SW 启动时尝试自动重连（上次保存的配置）
  (async function () {
    var c = await cfg();
    if (c.server && c.code) {
      try { await connect(c.server, c.code); } catch (e) { log('自动重连失败', String(e)); }
    }
  })();

  // 暴露给 service worker 内的其它脚本 / 调试
  self.DSHRemote = { connect: connect, disconnect: disconnect, status: status };
})();
