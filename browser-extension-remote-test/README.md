# DSH Edge 扩展（手机 Edge Canary · 本地测试 + 远程模式）

这是一个 MV3 浏览器扩展，用来验证两件事：

1. **手机 Edge Canary 能不能加载 MV3 扩展，并成功调用 `chrome.debugger`**（attach 到标签页 + 发命令）。✅ 已实测可用。
2. **DeepSeek Harness 那套「网页转结构化文本」的能力，能不能在手机扩展里复刻出来。** ✅ 已实测可用。

在原「纯本地测试版」基础上，新增了**远程模式**：扩展可通过公网连到服务器中继，与 DSH 的 dsh-builtin-browser 插件（`remote` 通道）配合，由服务器下发 CDP 命令、扩展返回结果文本。本地测试功能（① 能力探测 / ② 双路径采集 / ③ 交互验证）全部保留不变。

---

## 远程模式连接方法

popup 顶部「⓪ 远程连接」区：

- **服务器地址**：`http://113.44.255.126`（走 80 端口，已配好 `/dsh-remote` 转发）
- **配对码**：`c3ed1ec7acaa504d25eba4769b440aa8`（与服务器 `~/workspace/dsh-remote/relay.json` 一致）
- 点「连接」，徽章显示「已连接」即配对成功；配对码留空则复用上次保存的值。
- 断开后扩展仍会保留配置，Service Worker 重启时自动重连。

服务器侧需要：中继服务 `dsh-remote-relay.service`（已设开机自启，端口 8901）+ nginx 的 `/dsh-remote` 转发。检查：`curl http://113.44.255.126/dsh-remote/healthz`。

> 配对码是明文写在扩展和服务器配置里的，属于演示用的弱鉴权。仅限个人使用，不要在公共网络长期暴露。

---

## 关于「明确报告」的说明

我无法在你的手机上替你运行测试，所以**不会编造实测结论**。本扩展会在 popup 里**自动、明确地**显示：

- ① 区：`chrome.debugger` 是否可用（含 `getTargets` / `attach` / `Runtime.evaluate` 每一步的成功或失败原因）；
- ② 区徽章：实际走了**路径 A（debugger）**还是**路径 B（scripting 降级）**；
- ③④ 区：文本化的完整输出（元素列表 + 正文）。

你按本文末尾的模板把实测结果记录下来，就是本次测试的结论报告。

---

## 文件清单

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | MV3 清单，声明 `debugger`/`tabs`/`storage`/`scripting`/`activeTab`/`alarms` 权限 |
| `service-worker.js` | Service Worker；消息中转，执行路径 B 的脚本注入 |
| `collector.js` | **核心**：`collectPageText()` 文本化采集 + `operateInPage()` 交互操作（两者自包含，可序列化注入） |
| `popup.html` | 手机端亮色 UI，大字号大按钮 |
| `popup.js` | 主控制器：能力探测、A/B 双路径、结果展示、交互验证、一键复制 |
| `test-page.html` | 本地测试网页（含表单、Shadow DOM、同源 iframe） |
| `remote.js` | 远程模式联网层：配对码鉴权连中继、把 CDP 命令转成 `chrome.debugger` 调用并回传结果 |

> 权限说明：`manifest.json` 原有的 `<all_urls>` 已覆盖服务器 WebSocket 连接，无需改动权限。

---

## 原理速览

**不是无障碍 API，而是往页面注入普通 JS 遍历 DOM。**

- 用选择器 `input, textarea, select, button, a[href], [role="button"], [role="searchbox"], [contenteditable="true"]` 抓可交互元素；
- 递归遍历主 `document`、所有 `shadowRoot`、所有**同源** iframe（跨域读不到，直接跳过，这是安全边界）；
- 角色/名字都有兜底推断（不依赖手机端可能缺失的 `computedRole`/`computedName`）；
- 输出编号元素列表（角色、名字、状态、selector、来源、坐标）和 `document.body.innerText` 正文；
- 两条执行路径用的是**同一段**文本化逻辑：
  - **路径 A**：`chrome.debugger.sendCommand(..., 'Runtime.evaluate', { expression: '(' + collectPageText + ')()', returnByValue: true })`
  - **路径 B**：`chrome.scripting.executeScript({ target, func: collectPageText })`，结果经 `chrome.runtime.sendMessage` 回传 popup

---

## 安装方法（手机 Edge Canary）

> 安卓版 Edge 的扩展支持仍是实验性功能，菜单名称和安装方式可能随版本变化，以下按实测调整。

1. 安装 **Edge Canary（建议 ≥ v125）**。
2. 地址栏打开 `edge://flags`，搜索 `AndroidExtensionSearch`（或搜索 "extension" / "扩展"），把相关开关设为 **Enabled**，然后**重启浏览器**。
3. 打开 `edge://extensions`，开启**开发者模式**。
4. 把整个 `edge-local-test-extension` 文件夹拷到手机存储（例如 `Download/edge-local-test-extension`）。
5. 选择**加载解压的扩展 / Load unpacked**，在文件选择器里选中该文件夹。
   - 若此入口不可用，可按实测改用本地 CRX 方式安装（可能需要按扩展 ID 授权）。
6. 安装后把扩展固定/添加到便捷位置，方便点图标打开 popup。

**如果用 `test-page.html`（file:// 页面）测试**：需要在扩展详情页打开「允许访问文件 URL」；否则路径 B 对 `file://` 页面的注入会被拒绝（路径 A 的 debugger 不受此限制）。
也可以直接拿任意在线表单页面测试，跳过这个设置。

---

## 测试步骤

1. 在 Edge Canary 里打开 `test-page.html`（或任意一个有表单、按钮、链接的网页）。
2. 点扩展图标打开 popup。
3. 看 **① 能力探测**：
   - 显示 `debugger 可用` → 测试问题 1 通过，采集自动走**路径 A**；
   - 显示 `debugger 不可用` 并给出错误 → 记录错误原文，采集自动走**路径 B**，验证降级是否成功。
4. 看 **③ 可交互元素 / ④ 正文文本**：对照页面，检查角色、名字、状态、selector、坐标是否正确。
5. 做 **⑤ 交互验证**：
   - 在「目标」里填元素序号（如 `3`）、selector（如 `#username`）或 `text:提交表单`；
   - 选「点击」或「填写」，填写时输入内容；点「执行操作」；
   - 操作后会自动重新采集，对照 **④ 正文** 里「操作结果」区的变化，确认操作是否真的生效。
6. 点「复制全部结果」，把内容粘贴到下面的记录模板里。

---

## 结果记录模板

### 基本信息

| 项目 | 填写 |
| --- | --- |
| 设备型号 | |
| 系统版本（如 HarmonyOS 3.0 ≈ Android 10） | |
| Edge Canary 版本 | |
| 启用的 flag 开关（名称 + 值） | |
| 扩展安装方式（加载解压 / CRX / 其他） | |
| 测试页面 | `test-page.html` / 其他： |

### 两个核心结论

| 项目 | 填写 |
| --- | --- |
| **chrome.debugger 是否可用**（getTargets / attach / Runtime.evaluate 各自结果） | |
| **实际走了哪条路径**（A-debugger / B-scripting） | |
| **文本化能力复刻程度**（见下方逐项对照） | |
| **点击是否成功**（目标、方式、结果） | |
| **填写是否成功**（目标、输入、结果） | |
| 遇到的问题（错误信息原文） | |

### 文本化逐项对照（实测后填 ✅ / ⚠️ / ❌）

| 能力 | 预期表现 | 结果 |
| --- | --- | --- |
| 元素发现 | 输入框、按钮、链接、select、checkbox、radio、contenteditable 都被列出 | |
| 角色推断 | `link` / `textbox` / `button` / `checkbox` / `radio` / `combobox` 等正确 | |
| 名字推断 | aria-label / placeholder / label / innerText 能取到名字 | |
| 状态输出 | enabled/disabled、checked/unchecked、required、readonly、expanded/collapsed、selected、pressed | |
| selector 推断 | 每个元素有 `#id` 或 class/nth-child 路径，且能唯一定位 | |
| 坐标输出 | `(x,y)` 为视口坐标，点击位置合理 | |
| 正文文本 | `body.innerText` 与用户看到的内容一致 | |
| Shadow DOM 穿透 | 能列出「Shadow 内部按钮」 | |
| 同源 iframe 穿透 | 能列出 iframe 里的输入框和按钮，来源标注 `/iframe` | |
| 点击操作 | 路径 A 用 `Input.dispatchMouseEvent`，路径 B 用 `element.click()` | |
| 填写操作 | 路径 A 用 `Input.insertText`，路径 B 用脚本赋值 | |

### 可直接复制的纯文本版

```text
设备型号：
系统版本：
Edge Canary 版本：
flag 开关：
安装方式：
测试页面：

问题1 debugger 是否可用：
  getTargets：
  attach：
  Runtime.evaluate(1+1)：
问题2 实际路径：A / B
文本化复刻程度：
点击是否成功：
填写是否成功：
遇到的问题（错误原文）：
```

---

## 如何判定结论

- **问题 1 判定**：① 区徽章为「debugger 可用」且 `Runtime.evaluate("1+1") → 2`，即通过；任一步失败即不通过，需记录错误原文（常见原因：扩展未真正加载、debugger 权限未授予、标签页已被其他调试端 attach）。
- **问题 2 判定**：③④ 区能列出页面上主要可交互元素及正文，且⑤的点击/填写能让「操作结果」区文本发生变化，即复刻成功。
- **复刻程度**：按上表逐项打勾。全部 ✅ 为完整复刻；Shadow DOM / iframe / 个别状态缺失属于部分复刻；元素列表完全为空则失败。

---

## 已知限制与风险（不是本扩展的 bug）

- **最大的不确定性是「手机 Edge Canary 能否装扩展 + 拿到 `chrome.debugger`」**。请先验证这一点，不要先纠结文本化优化。
- **跨域 iframe 读不到**，浏览器安全边界，任何方案都绕不开。
- **纯 canvas 页面**没有 DOM 元素，只能截图，本方案不适用。
- Edge Canary 安卓版扩展支持仍实验性，菜单名/行为可能随版本变化，安装方式按实测调整。
- 路径 A 的点击坐标基于视口；若页面在点击瞬间发生滚动/动画，可能出现偏差，此时扩展会自动回退到页面内 `element.click()`。
- popup 关闭时会尝试 `detach` debugger，避免标签页一直显示「正在被调试」；若手机端 popup 生命周期异常，重启浏览器即可清除。
