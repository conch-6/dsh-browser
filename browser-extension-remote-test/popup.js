/*
 * popup.js —— 远程连接 + 备用截图
 *
 * 远程连接：填服务器地址和配对码，经 service-worker（remote.js）连服务器中继。
 * 备用截图：chrome.tabs.captureVisibleTab 截当前可见视口，存 PNG 到下载目录。
 *   （不走 chrome.debugger / CDP，避开手机 Edge 对大区域 captureScreenshot 挂死的问题）
 * 旧的本地测试 UI（能力探测/文本采集/交互验证）已撤，逻辑保留在 SW 与 collector.js。
 */
(function () {
  'use strict';

  const $ = function (id) { return document.getElementById(id); };

  let toastTimer = null;
  function toast(text) {
    const t = $('toast');
    t.textContent = text;
    t.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.style.display = 'none'; }, 2200);
  }

  function sendMsg(payload) {
    return new Promise(function (resolve, reject) {
      chrome.runtime.sendMessage(payload, function (res) {
        if (chrome.runtime.lastError) { reject(new Error(chrome.runtime.lastError.message)); return; }
        resolve(res);
      });
    });
  }

  // ---------- 远程连接 ----------
  async function refreshRemoteStatus() {
    try {
      var res = await sendMsg({ type: 'remoteStatus' });
      var b = $('remoteBadge');
      if (res && res.connected) {
        b.textContent = '已连接 ' + (res.server || '');
        b.className = 'badge ok';
      } else {
        b.textContent = '未连接';
        b.className = 'badge';
      }
      if (res && res.server) $('remoteServer').value = res.server;
      if (res && res.codeSet) $('remoteCode').placeholder = '已保存配对码（留空则用旧值）';
    } catch (e) {}
  }

  async function remoteConnect() {
    var server = ($('remoteServer').value || '').trim();
    var code = ($('remoteCode').value || '').trim();
    if (!server) { toast('请填服务器地址'); return; }
    $('remoteBadge').textContent = '连接中…';
    $('remoteBadge').className = 'badge';
    try {
      // 留空配对码时用已保存的
      var res = await sendMsg({ type: 'remoteConnect', server: server, code: code });
      if (!res || !res.ok) throw new Error((res && res.error) || '连接失败');
      toast('远程连接成功');
      await refreshRemoteStatus();
    } catch (e) {
      $('remoteBadge').textContent = '连接失败';
      $('remoteBadge').className = 'badge bad';
      toast('连接失败：' + String((e && e.message) || e));
    }
  }

  async function remoteDisconnect() {
    try { await sendMsg({ type: 'remoteDisconnect' }); } catch (e) {}
    await refreshRemoteStatus();
  }

  // ---------- 备用截图：截当前页并发给服务器（给 AI 看） ----------
  async function takeShot() {
    const btn = $('btnShot');
    btn.disabled = true;
    btn.textContent = '截取中…';
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];
      if (!tab || tab.id == null) throw new Error('找不到活动标签页');
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      btn.textContent = '发送中…';
      const res = await sendMsg({ type: 'remoteShot', dataUrl: dataUrl });
      if (!res || !res.ok) throw new Error((res && res.error) || '发送失败');
      toast('已发给服务器：' + (res.path || ''));
    } catch (e) {
      toast('截图失败：' + String((e && e.message) || e));
    } finally {
      btn.disabled = false;
      btn.textContent = '截取当前页面并传给服务器';
    }
  }

  // ---------- 绑定 ----------
  $('btnRemoteConnect').addEventListener('click', remoteConnect);
  $('btnRemoteDisconnect').addEventListener('click', remoteDisconnect);
  $('btnShot').addEventListener('click', takeShot);
  refreshRemoteStatus();
})();
