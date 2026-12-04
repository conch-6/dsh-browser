/*
 * service-worker.js —— MV3 Service Worker
 *
 * 职责：作为消息中转站，执行"路径 B"的脚本注入，并把结果回传给 popup。
 * 文本化逻辑来自 collector.js（通过 importScripts 引入，因此必须是经典 SW，
 * 不要在 manifest 里声明 "type": "module"）。
 *
 * 注意：本扩展为纯本地测试版，这里没有任何网络/WS/native messaging 代码。
 */

importScripts('collector.js', 'remote.js');

chrome.runtime.onInstalled.addListener(function () {
  console.log('[DSH本地测试] 扩展已安装或更新');
});

chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!msg || typeof msg.type !== 'string') return;
  // 远程连接类消息交给 remote.js 的监听器处理，这里不要抢答。
  // Chrome 只会把第一个 sendResponse 传给发送方，抢答会让 popup 看到"未知消息类型"。
  if (msg.type.indexOf('remote') === 0) return;

  (async function () {
    try {
      if (msg.type === 'collectB') {
        const res = await chrome.scripting.executeScript({
          target: { tabId: msg.tabId },
          func: collectPageText
        });
        sendResponse({ ok: true, path: 'B', data: res && res[0] ? res[0].result : null });
        return;
      }

      if (msg.type === 'operateB') {
        const res = await chrome.scripting.executeScript({
          target: { tabId: msg.tabId },
          func: operateInPage,
          args: [msg.selector, msg.action, msg.value || '']
        });
        sendResponse({ ok: true, path: 'B', data: res && res[0] ? res[0].result : null });
        return;
      }

      if (msg.type === 'ping') {
        sendResponse({ ok: true, pong: true });
        return;
      }

      sendResponse({ ok: false, error: '未知消息类型：' + msg.type });
    } catch (e) {
      sendResponse({ ok: false, path: 'B', error: String((e && e.message) || e) });
    }
  })();

  // 保持消息通道开放，以便异步 sendResponse
  return true;
});
