/*
 * keepalive.js —— 保活心跳（content script，注入所有 http/https 页面，完全不可见）
 *
 * 作用：手机 Edge 会把闲置的扩展后台 worker（service worker）挂起，
 * worker 一挂，WebSocket 连接就断。本脚本每隔 20 秒给 worker 发一条消息，
 * 相当于"有人在"，worker 就不会被杀；worker 被唤醒后发现连接断了也会自动重连。
 */
(function () {
  'use strict';
  setInterval(function () {
    try {
      chrome.runtime.sendMessage({ type: 'remoteKeepalive' }, function () {
        // 吞掉"接收端不存在"之类的错误，不重要
        void chrome.runtime.lastError;
      });
    } catch (e) { /* 扩展刚重载时可能报错，忽略 */ }
  }, 20000);
  // 页面刚打开时也立刻戳一次，让 worker 尽快上线
  try {
    chrome.runtime.sendMessage({ type: 'remoteKeepalive' }, function () {
      void chrome.runtime.lastError;
    });
  } catch (e) {}
})();
