# GinsMooc Firefox / Chromium 扩展与油猴脚本

## 可复现构建

需要 **Node.js 22.18+** 和 npm。全部命令在 `extension` 目录执行。

```sh
npm ci --no-audit --no-fund
npm run type-check
npm test
npm run pack:firefox
npm run build:chromium
npm run build:userscript
# 可选：Chromium ZIP
npm run pack:chromium
```

-   `build:firefox` → `dist/firefox/manifest.json`、`background.js`、`content-scripts/main.js`、`content-scripts/main.css` 和图标。
-   `pack:firefox` 先 typecheck/build，再生成 `artifacts/ginsmooc-firefox-2.2.3.zip` 与同字节的 `.xpi`，**两者均未签名**。
-   `build:chromium` / `build` → 独立 `dist/chromium/`。默认 `build` 继续面向 Chromium；与 Firefox 输出互不覆盖。已跟踪的 `release/` 是上游历史包和图标来源，不是本移植新产物。
-   `build:userscript` → 单文件 `dist/userscript/ginsmooc.user.js`。直接复用相同源码与 `brokerProtocol`/`performRequest` 安全校验，使用 `GM_xmlhttpRequest`（`@connect ginnnnnn.top`，`anonymous: true`、`redirect: "error"`）与 `GM_addStyle`，不引入 `unsafeWindow`，且不向 Firefox / Chromium 扩展产物注入任何 `GM_*` 代码。
-   `scripts/manifest.mjs` 生成两种清单；稳定入口无 hash 路径、无 HTML/modulepreload 入口、无动态分块。内容入口和后台均为经典 IIFE。
-   打包按路径排序并固定 ZIP 时间为 1980-01-01；同一锁文件、Node/构建工具及源码环境可复现包字节。不要把 ZIP 重命名为 XPI 当作已签名。
-   `dist/`、`artifacts/`、`.test-build/` 为忽略的生成目录；恢复/交接需重新构建或显式保留包。

现有生产依赖没有大版本升级；仅新增锁定的 LinkeDOM 测试依赖。未做全面依赖安全升级或供应链审计。`dev`/`preview` 是历史 Vite 页面入口，不能代替浏览器扩展加载验收。

## 在 Firefox 中临时加载

1. 打开 `about:debugging#/runtime/this-firefox`。
2. 点击“临时载入附加组件”，选输出目录 `dist/firefox/manifest.json` 或打包的 `.xpi`。
3. 如 Firefox 提示数据传输权限，请阅读数据类别。
4. Firefox 重启后会卸载临时扩展。源码重建后可在调试页重新加载。

永久安装需要 Mozilla 签名。

Firefox MV3 使用 `background.scripts`，Chromium 使用 `background.service_worker`。当前 Gecko ID 为 `ginsmooc-firefox-port@local.invalid`。数据权限声明要求桌面 Firefox 至少 140（早期 PR #95 基线原生合成测试使用 161.0.1）。Android 尚未验证。

Chromium 在 `chrome://extensions` / `edge://extensions` 打开开发者模式，加载 `dist/chromium/`。Chromium 新产物的实际加载/长期运行仍需独立验收。

## 油猴脚本安装与兼容说明

1. 在浏览器官方扩展商店安装 **Tampermonkey（建议 5.5+）** 或 **ScriptCat**。
2. 在 Edge / Chrome 138+ 中，无需打开浏览器全局“开发者模式”：进入脚本管理器的扩展详情页，开启单独的 **“允许用户脚本（Allow user scripts）”** 并重新启用该扩展即可避免开发者模式启动弹窗；Firefox 中可直接永久安装，无需 `about:debugging` 临时加载。
3. 导入 `dist/userscript/ginsmooc.user.js`。**切换到油猴版前，请先停用或移除旧版解压缩扩展及历史非官方转换脚本**，以免出现重复面板。
4. 课程更新进度（SSE）优先使用 `GM_xmlhttpRequest` 的 `responseType: "stream"` 原生字节流，已测试与兼容边界如下：
   - **原生字节流模式**：在 `onloadstart` / `onreadystatechange(2)` 交付 `ReadableStream` 并逐块推送字节（已离线验证 Tampermonkey 5.5.1 与 ScriptCat 1.5.2 页面端回调逻辑，包含请求结束时管理器未主动关闭原生流的收尾处理）；
   - **增量文本模式**：对已确认成功且未交付原生流的响应，按已读位置补收 DONE 或 loadend 才出现的累计正文。若管理器忽略 `responseType: "stream"` 并直接在 `onprogress` 返回累计 `responseText`，或在尚未收到有效响应证据且原页面未变更前通过同步异常、`onerror` 或 Promise 拒绝明确报告不支持 `responseType`，则按 `onprogress` 累计文本增量解析（仅针对明确的不支持 `responseType` 错误重试一次，不对普通网络错误、授权失败、已收到响应证据或导航/取消后的请求重试）；
   - **已知限制与超时边界**：30 秒无数据空闲超时仅在收到有效响应（状态码与响应头）后才开始计时。若管理器在返回响应头后既不提供 `ReadableStream` 也不在 `onprogress` 返回累计正文（仅回报字节数），长耗时课程更新会在 30 秒无数据时超时；若管理器（如 Chrome 某些 fetch 模式下）将响应头与完整正文延迟至 `DONE` / `onload` / `loadend` 才一次性返回，则等待响应头期间受 120 秒 SSE 总时限约束（例如耗时 40 秒并于 `onload` 交付完整响应时仍可完成，但期间无法实时显示增量进度）。

## 数据与操作说明

仅在 `https://www.icourse163.org` 顶层页面运行。学习页范围为 `/learn/*`、`/mooc/learn/*`、`/spoc/*`。独立考试限 `/newExam` 和 `/mooc/main/newExam`，两者均支持 `.html`、查询参数和片段。协议页不会显示独立考试的取答按钮。考试列表只有课程 `tid` 时，需先进入带试卷 `id` 的页面才能检查课程。SPOC 的题库覆盖不保证。

独立考试在唯一可见表单出现后挂载，查询范围仅限选择题。混合试卷会跳过无选项的非选择题。优先按页面选项标识匹配，只有分组和各组选项数一致、已知标识与顺序相符时才按位置匹配。普通 HTML 的 `id` 和 `value` 只有命中试卷选项标识时才参与匹配。显式的 `data-option-id`、`data-oid` 或 `data-id` 无效或冲突时禁用位置匹配。选项尚未就绪时最多再等约 1.5 秒。遇到重复选项标识、无选择题或同站登录 Cookie 存在冲突时会提示核对。

普通测验按完整选项标识或原题换行文本匹配，支持选项输入框放在可见标签内。作业按唯一可见作业纸内的题目下标匹配，优先在题干处显示，缺少编辑器的题目保留原下标。没有作业纸时使用可见学习页容器，找不到容器时使用当前文档。没有题目外框时按可见富文本区顺序匹配。空答案和净化后无内容的字段不生成结果框。部分匹配会显示数量，零命中会提示并保留原有结果。

在匹配的 MOOC 页面挂载面板后，各功能的数据流向如下：

| 功能                | 去向与数据                                                                                                     |
| ------------------- | -------------------------------------------------------------------------------------------------------------- |
| 公告                | `ginnnnnn.top`，扩展版本；服务可见 IP 等请求元数据                                                             |
| 课程检查 / SSE 更新 | 同一第三方，测验 / 课程标识；进度流也只连固定服务路径                                                          |
| 测验 / 作业查询     | 同一第三方，测验标识、选项标识、填空题文本；作业按测验标识查询                                                 |
| 题干与答案中的图片  | 浏览器可向下列允许的图片域名请求图片，图片服务可见 IP 和图片 URL，页面中的图片请求受浏览器设置及站点 CSP 限制 |
| 新考试              | 先在 `www.icourse163.org` 固定同站 RPC 使用考试/表单标识和 Cookie/CSRF 获取选项；之后仅向第三方传测验/选项标识 |
| 互评                | 在原站 DOM 填评分/点评，批量功能另经确认后点击原站提交控件；不是第三方代理请求                                 |

扩展后台发出的第三方请求使用 `credentials: omit`、不带 referrer（`referrerPolicy: no-referrer`）、拒绝重定向；油猴版经 `GM_xmlhttpRequest` 使用 `anonymous: true`、`nocache: true`、`redirect: "error"`（`GM_xmlhttpRequest` 未单独传递 `referrerPolicy`，实际外发请求头取决于脚本管理器实现）。两者均绝不把 Cookie、CSRF 或同站 RPC 转发给第三方。原站 Cookie 仅由用户明确触发的新考试流程访问。服务端的 IP/题目留存及用途没有独立核实，不能称“零外传”或“零日志”。

Firefox 数据许可清单按实际可用功能保守声明 `required: [websiteContent, browsingActivity, websiteActivity]`：题目/选项及请求内容、课程/测验访问标识和网页互动。不是 `none`，不是 AMO 已通过。导航或关闭页面会自动取消进行中的请求；对不发出导航事件的 pushState/replaceState，点击查询时会同步更新当前页路由，进行中请求通过响应检查或约每秒一次的路由检查取消（浏览器后台限流可能延迟此检查，不能保证立即物理断流）。只有公告“不再提醒”标识写入原站 localStorage；不在该存储中保存答案或凭据。

「一键评分」只选评分项，「一键点评」只填上游预设的「666」，「一键互评」填写两项。三者均由你核对并手动提交。「自动互评」经确认后最多提交 5 次。所有题目和唯一可见的操作面板必须属于同一个表单或作业容器。两者均无显式容器时，才允许使用共同的学习页容器。每题点评框必须唯一可写，评分行最后一档必须可用。允许可见标签内的单选框由 CSS 隐藏，末档标签无效时不会改选低一档。

原站确认区出现错误或缺项提示时立即停止。没有此类提示且出现成功或完成信息、成功状态或可用的「下一份」按钮时才计数。换题时优先检查同类提交、答卷或作业标识。页面没有这些标识时，仅在本次操作的内存中比对可见答题文字、图片和附件地址、题目标识及评分组名称。只有出现本批次未处理过的新标识或内容才继续。仅清空点评或重建相同节点不会触发再次提交。内容完全相同的作业可能无法区分，5 秒内无法确认换题时会停止。请到原站核对记录，取消无法撤回已提交内容。

## 安全与可靠性实现

-   默认隔离世界，没有 MAIN、页面脚本桥、宽泛 `<all_urls>`、额外 `scripting` / WAR 权限，也不放宽 CSP。第三方 host permission 仅为固定后台请求所需，不能当成内容端绕过 CORS 的保证。
-   `src/brokerProtocol.ts` / `src/broker.ts`（扩展后台）：固定 operation 枚举、sender 扩展 ID + tab/frame/origin/path 校验、参数/大小校验；消息不提供任意 URL / header / Cookie 能力。一个 port 仅一项请求，断开即取消；总连接最多 8、每 tab 最多 2、未开始请求 5 秒超时。
-   `src/userscriptTransport.ts`（油猴脚本）：不经扩展后台 port，直连 `GM_xmlhttpRequest` 并复用同一套 `requestPlan` / `performRequest` 白名单与校验；每页传输实例最多 2 个并发请求。
-   通用时限与体积上限：普通请求 20 秒，SSE 120 秒总时限 / 30 秒无数据时限；响应最多 2 MiB、最多 1000 个更新事件、残留事件缓冲最多 64 KiB，超过上限显式失败。
-   SSE 仅接受媒体类型为 `text/event-stream` 的响应，忽略注释和非 `message` 命名事件。进度帧允许 `status` 为空，两个计数可用非负安全整数或能精确往返转换的十进制整数字符串。正总数下进度恰好完成或收到两个计数均缺省或为 `null` 的独立 200 状态帧才确认成功。0/0、未终止的末帧和提前断流均不能确认更新完成。后台只在更新请求进行中每 20 秒发送一次端口心跳，不延长总时限。断线或超时后请稍后手动点击「检查/更新课程」，会先重新检查试卷状态，未就绪才发起更新。
-   查询、课程检查与 schema 错误向用户显示，不吞成 `{}`；按钮 `finally` 恢复，支持重试/取消（可选公告接口不可用时静默跳过，避免阻塞操作或常驻报错横幅）。后台被浏览器挂起/断开不当作成功；长流不保证后台永久存活。
-   DOM 异步注入使用节流 MutationObserver；URL 兜底检查每秒一次，不再每 50/100ms 无界全页轮询。直接打开 quiz 的 UI 在初始化后主动同步，保留旧/新 UI 容器；同站等待也有超时。

### 答案与公告的显示规则

扩展和油猴共用 `src/plugins/safeHtml.ts`。接口没有提供标记内容格式的字段，按以下规则选择每段的显示方式。

-   作业答案 `homeworkAns[i].answer` 和填空题干 `completionAns[k].title` 按富文本编辑器的 HTML 处理。支持段落、换行、上下标、列表、表格、代码、实体和公式图片。填空结果插在原题干之后，重复查询只读取页面中原题干的 `innerText`，保留换行。
-   填空标准答案 `stdAnswer` 先按 `##%_YZPRLFH_%##` 拆分，每段独立判断，再用 ` / ` 分隔。公告 `notice.content` 整条判断。没有 `<` 时支持 HTML 实体。有 `<` 时，若去掉开头空白后以 `<` 起始，或含 `</`、`<!`、行内 `img`、`br`、`hr` 或禁用容器的起始标签，就把整段交给 HTML 解析器。其余按原文显示，例如 `1<x<2` 和 `0<a AND status='ok' AND c>1`。因此 `x<sup>2</sup>` 可以显示上标，单独的裸网址不会自动变成链接。
-   **HTML 中的比较符需要转义。** 例如 `<p>0&lt;a AND b='x' AND c&gt;1</p>` 会保留条件。若直接在段落中写 `0<a AND b='x' AND c>1`，HTML 解析器可能把中间部分当成链接标签，只剩 `01`。同一段混用公式标签和未转义的代码也有此限制。实现不猜测属性究竟是 SQL 还是 HTML。

HTML 经 `DOMParser` 解析后只用新建节点输出。按解析后的树丢弃脚本、样式、嵌入页面、表单控件、媒体、元数据、SVG、MathML 等子树，其他未允许的容器只保留可显示的子内容。浏览器可能对无效 HTML 自动闭合或移动节点。输出节点不会继承事件、样式、标识、类名、`data-*` 或 `srcset`。链接只接受不带用户凭据的绝对 HTTP(S) 地址，并强制 `target="_blank" rel="noopener noreferrer"`。公告禁图，净化后没有非空白文字时连同关闭按钮一起清空。

题干和答案的远程图片初始地址限于 `*.127.net`、`*.126.net`、`nos.netease.com` 和 `latex.codecogs.com`，拒绝显式端口、凭据、同站及相对路径。HTTP 和 `//` 地址升级为 HTTPS。也接受总长不超过 204,800 个字符的 Base64 位图数据地址（PNG、JPEG/JPG、GIF、WebP）。图片先设 `referrerpolicy="no-referrer"` 再设 `src`，仅保留纯文本替代说明和 1–4096 的整数宽高，显示宽度不超过容器。

每个字段最多 262,144 个 UTF-16 码元，超过时直接显示前 4,096 个码元的纯文本和截断标记，跳过拆分和解析。每个字段最多遍历 8,000 个节点、深入 32 层、输出 2,000 个内容节点（含分隔符和截断提示）。多空答案最多处理 200 段，共享上述限额。

## 验证边界与后续验收

`npm test` 会依次构建 Firefox、Chromium 与油猴产物并执行 Node 离线合成测试。覆盖三端清单与入口、扩展包注入边界、独立考试同站请求与凭据隔离、题目匹配与富文本净化、公告和路由切换、课程检查与 SSE 终态、超时与断连、油猴原生流与累计文本、互评单次和批量操作。页面测试分别运行 Firefox 内容脚本与油猴产物，网络、后台端口和提交点击均由本地夹具模拟。测试数量以命令输出为准。

历史基线记录（PR #95 合入时、Issue #104 移除每页同意门禁之前）：早期 2.2.3 未签名 Firefox XPI/ZIP 的 SHA256 为 `8578ccd6e8158bed6539936a28e0b06cbacbc032b24bb99a847e0106505e25e5`（18993 字节），隔离 Firefox 161.0.1 当时通过 7 项互评检查和 23 项原生检查（含独立表单注入、单独评分和点评、合并填写、拒绝确认后零提交、换题和提前结束）。Issue #104 移除每页同意后，挂载面板即会自动拉取可选公告，而点击互评按钮本身不发第三方请求，且新版 Firefox 打包产物需重新在真实浏览器中验收。

尚未在 Firefox 140、Android、Chromium 或真实脚本管理器（Edge/Chrome Tampermonkey、ScriptCat）中对新版扩展或油猴产物完成实机端到端运行验收。真实课程、考试和互评尚未测试。

相关文档见 [background](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/background)、[Content scripts](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Content_scripts)、[Firefox 数据权限](https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/)、[临时安装](https://extensionworkshop.com/documentation/develop/temporary-installation-in-firefox/)与[签名分发](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/)。
