# GinsMooc Firefox / Chromium 扩展

## 可复现构建

需要 **Node.js 22.18+** 和 npm。全部命令在 `extension` 目录执行。

```sh
npm ci --no-audit --no-fund
npm run type-check
npm test
npm run pack:firefox
npm run build:chromium
# 可选：Chromium ZIP
npm run pack:chromium
```

-   `build:firefox` → `dist/firefox/manifest.json`、`background.js`、`content-scripts/main.js`、`content-scripts/main.css` 和图标。
-   `pack:firefox` 先 typecheck/build，再生成 `artifacts/ginsmooc-firefox-2.2.3.zip` 与同字节的 `.xpi`，**两者均未签名**。
-   `build:chromium` / `build` → 独立 `dist/chromium/`。默认 `build` 继续面向 Chromium；与 Firefox 输出互不覆盖。已跟踪的 `release/` 是上游历史包和图标来源，不是本移植新产物。
-   `scripts/manifest.mjs` 生成两种清单；稳定入口无 hash 路径、无 HTML/modulepreload 入口、无动态分块。内容入口和后台均为经典 IIFE。
-   打包按路径排序并固定 ZIP 时间为 1980-01-01；同一锁文件、Node/构建工具及源码环境可复现包字节。不要把 ZIP 重命名为 XPI 当作已签名。
-   `dist/`、`artifacts/`、`.test-build/` 为忽略的生成目录；恢复/交接需重新构建或显式保留包。

现有生产依赖没有大版本升级；仅新增锁定的 LinkeDOM 测试依赖。未做全面依赖安全升级或供应链审计。`dev`/`preview` 是历史 Vite 页面入口，不能代替浏览器扩展加载验收。

## 在 Firefox 中临时加载

1. 打开 `about:debugging#/runtime/this-firefox`。
2. 点击“临时载入附加组件”，选输出目录 `dist/firefox/manifest.json` 或打包的 `.xpi`。
3. 如 Firefox 提示数据传输权限，请阅读数据类别。首次在页面中使用查询功能时还须单独同意。
4. Firefox 重启后会卸载临时扩展。源码重建后可在调试页重新加载。

永久安装需要 Mozilla 签名。

Firefox MV3 使用 `background.scripts`，Chromium 使用 `background.service_worker`。当前 Gecko ID 为 `ginsmooc-firefox-port@local.invalid`。数据权限声明要求桌面 Firefox 至少 140，原生合成测试使用 161.0.1。Android 尚未验证。

Chromium 在 `chrome://extensions` / `edge://extensions` 打开开发者模式，加载 `dist/chromium/`。Chromium 新产物的实际加载/长期运行仍需独立验收。

## 数据与操作说明

匹配 `https://www.icourse163.org/learn/*`、`/mooc/learn/*`、`/spoc/*`、`/newExam*`；运行时进一步检查确切 HTTPS origin 与支持路径，仅顶层 frame。SPOC 的题库覆盖不保证。

默认无第三方请求。每页点击 **“同意本页第三方请求”**（稳定 ID `GinsMooc-consent`）后：

| 功能                | 去向与数据                                                                                                     |
| ------------------- | -------------------------------------------------------------------------------------------------------------- |
| 公告                | `ginnnnnn.top`，扩展版本；服务可见 IP 等请求元数据                                                             |
| 课程检查 / SSE 更新 | 同一第三方，测验 / 课程标识；进度流也只连固定服务路径                                                          |
| 测验 / 作业查询     | 同一第三方，测验标识、选项标识、填空题文本；作业按测验标识查询                                                 |
| 新考试              | 先在 `www.icourse163.org` 固定同站 RPC 使用考试/表单标识和 Cookie/CSRF 获取选项；之后仅向第三方传测验/选项标识 |
| 互评                | 在原站 DOM 填评分/点评，批量功能另经确认后点击原站提交控件；不是第三方代理请求                                 |

第三方请求 `credentials: omit`、不带 referrer、拒绝重定向；绝不把 Cookie、CSRF 或同站 RPC 转发给第三方后台代理。原站 Cookie 仅由用户明确触发的新考试流程访问。服务端的 IP/题目留存及用途没有独立核实，不能称“零外传”或“零日志”。

Firefox 数据许可清单按实际可用功能保守声明 `required: [websiteContent, browsingActivity, websiteActivity]`：题目/选项及请求内容、课程/测验访问标识和网页互动。不是 `none`，不是 AMO 已通过。页面同意仅存于隔离世界内存，并绑定同意时的完整 URL；每次查询在发出请求前同步核对 URL，新考试的同站 RPC 也经过此门禁。导航/关闭会撤销同意并取消请求；对不发出导航事件的 pushState/replaceState，进行中请求通过响应检查或约每秒一次的路由检查取消，浏览器后台限流可能延迟此检查，不能保证立即物理断流。只有公告“不再提醒”标识写入原站 localStorage；不在该存储中保存答案、凭据或同意。

「一键评分」只选评分项，「一键点评」只填上游预设的「666」，「一键互评」填写两项。三者均由你核对并手动提交。批量互评经确认后最多提交 5 次，通过原站的下一份按钮换题，没有更多作业时显示实际提交次数。取消无法撤回已提交内容。

## 安全与可靠性实现

-   默认隔离世界，没有 MAIN、页面脚本桥、宽泛 `<all_urls>`、额外 `scripting` / WAR 权限，也不放宽 CSP。第三方 host permission 仅为固定后台请求所需，不能当成内容端绕过 CORS 的保证。
-   `src/brokerProtocol.ts` / `src/broker.ts`：固定 operation 枚举、sender 扩展 ID + tab/frame/origin/path 校验、参数/大小校验；消息不提供任意 URL / header / Cookie 能力。
-   一个 port 仅一项请求；断开即取消。总连接最多 8、每 tab 最多 2、未开始请求 5 秒超时。普通请求 20 秒，SSE 120 秒总时限 / 30 秒无数据时限；响应最多 2 MiB、最多 1000 个更新事件、残留事件缓冲最多 64 KiB，超过上限显式失败。
-   请求、服务状态及 schema 错误向用户显示，不吞成 `{}`；按钮 `finally` 恢复，支持重试/取消。后台被浏览器挂起/断开不当作成功；长流不保证后台永久存活。
-   公告/题目/答案只经 `textContent` 插入：上游 HTML 格式显示为文本，避免不可信图片、脚本、事件属性与 URL 执行。
-   DOM 异步注入使用节流 MutationObserver；URL 兜底检查每秒一次，不再每 50/100ms 无界全页轮询。直接打开 quiz 的 UI 在初始化后主动同步，保留旧/新 UI 容器；同站等待也有超时。

## 验证边界与后续验收

`npm test` 共 32 项 Node 合成测试，覆盖请求范围、同意与撤销、SSE、旧版与新版 DOM、互评分开填写、换题等待、导航停止、清单与构建入口。

2.2.3 未签名 Firefox XPI/ZIP 的 SHA256 为 `8578ccd6e8158bed6539936a28e0b06cbacbc032b24bb99a847e0106505e25e5`（18993 字节）。隔离 Firefox 161.0.1 通过 7 项新增互评检查和 23 项原有原生检查。互评检查覆盖独立表单注入、单独评分和点评、合并填写、拒绝确认后零提交、换题和提前结束，以及互评不发第三方请求。验证使用回环 HTTPS 和合成表单。

尚未在 Firefox 140、Android 或 Chromium 中运行新版扩展。真实课程、考试和互评尚未测试。

相关文档见 [background](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/background)、[Content scripts](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Content_scripts)、[Firefox 数据权限](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/)、[临时安装](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/)与[签名分发](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/)。
