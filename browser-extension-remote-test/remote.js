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

  // 新建标签：插件会把"马上要导航到的地址"一起传过来（operation.url）。
  // 直接在该地址上建标签，避免先开 about:blank 再导航——用户会看到一个空白页
  // 干等着，而导航失败时那个空白页还会留在手机里。
  async function createTab(url) {
    var target = (typeof url === 'string' && /^https?:\/\//i.test(url)) ? url : 'about:blank';
    var tab = await chrome.tabs.create({ url: target });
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

  async function handleOperation(operation) {
    if (!operation || typeof operation.kind !== 'string') throw new Error('bad operation');
    switch (operation.kind) {
      case 'list':     return await listTabs();
      case 'create':   return await createTab(operation.url);
      case 'attach':   return await attachTab(operation.tabId);
      case 'detach':   return await detachLease(operation.lease);
      case 'close':    return await closeTab(operation.tabId);
      case 'cdp':      return await cdp(operation);
      case 'shot': {
        var sid = 'diag-' + Date.now().toString(36);
        shotProgress(sid, 'start:tabId=' + operation.tabId);
        var tab;
        if (operation.tabId != null) {
          shotProgress(sid, 'get');
          tab = await chrome.tabs.get(operation.tabId);
        } else {
          shotProgress(sid, 'query');
          var tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
          if (!tabs || !tabs[0]) tabs = await chrome.tabs.query({ active: true });
          tab = tabs && tabs[0];
        }
        if (!tab || tab.id == null) throw new Error('找不到可截的标签页');
        // captureVisibleTab 只截"窗口里可见的那个 tab"，确保目标 tab 处于激活
        if (!tab.active) {
          shotProgress(sid, 'activate');
          await chrome.tabs.update(tab.id, { active: true });
          // 给渲染留一点时间
          await new Promise(function (r) { setTimeout(r, 300); });
        }
        shotProgress(sid, 'capture:tab=' + tab.id + ':win=' + tab.windowId);
        var dataUrl;
        try {
          dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
        } catch (e) {
          shotProgress(sid, 'capture-error:' + String(e));
          throw new Error('截图被拒绝：' + String((e && e.message) || e));
        }
        shotProgress(sid, 'captured:len=' + (dataUrl ? dataUrl.length : 0));
        // 移动 Edge 的 SW 对 WS 大 payload 会静默丢弃（实测 >~150KB 即丢），
        // 改为分块发送：begin/chunk*/end，中继拼好后落盘并回 shot-res。
        if (operation.lightReturn) return { len: dataUrl ? dataUrl.length : 0, head: (dataUrl||'').slice(0, 40) };
        var CHUNK = 48 * 1024;
        var total = Math.ceil(dataUrl.length / CHUNK);
        send({ t: 'shot-begin', sid: sid, total: total, size: dataUrl.length });
        for (var ci = 0; ci < total; ci++) {
          send({ t: 'shot-chunk', sid: sid, i: ci, data: dataUrl.slice(ci * CHUNK, (ci + 1) * CHUNK) });
        }
        send({ t: 'shot-end', sid: sid });
        // 等中继落盘回执（复用 sendShot 的 waiter 表）
        return await new Promise(function (resolve, reject) {
          shotWaiters[sid] = {
            resolve: function (p) { resolve({ ok: true, path: p, chunks: total }); },
            reject: reject,
            timer: setTimeout(function () {
              delete shotWaiters[sid];
              reject(new Error('分块上传后服务器没回话（超时）'));
            }, 15000)
          };
        });
      }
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

  // ---------- 备用截图上传 ----------
  var shotWaiters = {};   // sid -> {resolve, reject, timer}
  // 截可见区域（不走 CDP，避开手机 Edge captureScreenshot 挂死 bug）。
  // 优先截指定 tab；没有就截当前活动窗口的活动 tab。返回 dataUrl。
  // 进度以 {t:'shot-progress', sid, step} 上报，服务器日志能看到卡在哪一步。
  function shotProgress(sid, step) {
    try { send({ t: 'shot-progress', sid: sid, step: step }); } catch (e) {}
  }

  function sendShot(dataUrl) {
    return new Promise(function (resolve, reject) {
      if (!state.connected || !state.ws) { reject(new Error('未连接服务器')); return; }
      var sid = 'shot-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      shotWaiters[sid] = {
        resolve: resolve, reject: reject,
        timer: setTimeout(function () {
          delete shotWaiters[sid];
          reject(new Error('服务器没回话（超时）'));
        }, 15000)
      };
      // PNG 视口截图一般 <2MB，整包走一条 JSON 消息
      send({ t: 'shot', sid: sid, data: dataUrl });
    });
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

  // 单飞锁：SW 启动自动重连和 keepalive 心跳可能同时调 connect()，
  // 各自 disconnect() 会互相掐断刚建立的连接，造成"连上→秒断"死循环。
  var connecting = null;
  function connectOnce(server, code) {
    if (connecting) return connecting;
    connecting = connect(server, code).then(
      function (r) { connecting = null; return r; },
      function (e) { connecting = null; throw e; }
    );
    return connecting;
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
        } else if (msg.t === 'shot-res') {
          var w = shotWaiters[msg.sid];
          if (w) {
            clearTimeout(w.timer);
            delete shotWaiters[msg.sid];
            if (msg.ok) w.resolve(msg.path);
            else w.reject(new Error(msg.error || '服务器保存失败'));
          }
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
        if (msg.type === 'remoteShot') {
          var path = await sendShot(msg.dataUrl);
          sendResponse({ ok: true, path: path });
          return;
        }
        if (msg.type === 'remoteKeepalive') {
          // 保活心跳：worker 被唤醒时检查连接，断了且配置齐全就自动重连
          if (!state.connected) {
            var kc = await cfg();
            if (kc.server && kc.code) {
              try { await connectOnce(kc.server, kc.code); } catch (e) { log('心跳重连失败', String(e)); }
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
      if (!state.connected && !connecting) {
        try { await connectOnce(c.server, c.code); } catch (e) { log('自动重连失败', String(e)); }
      }
    }
  })();

  // 暴露给 service worker 内的其它脚本 / 调试
  self.DSHRemote = { connect: connect, disconnect: disconnect, status: status };
})();
