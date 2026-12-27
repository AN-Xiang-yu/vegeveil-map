# Vegeveil 鸿蒙版（HarmonyOS NEXT）

把大巴黎素食地图（`veggie-map/` 的发布构建）装进一个 ArkTS 壳：Stage 模型，API 12 起，一个全屏 ArkWeb `Web` 组件。网页文件作为 rawfile 资源随应用打包，离线可用。

## 工作方式

- 网页放在 `entry/src/main/resources/rawfile/www`（由脚本从 `veggie-map/dist` 复制，已 gitignore，不含 source map）。
- 页面地址是自造的 `https://app.vegeveil.invalid/`。`Web` 组件的 `onInterceptRequest` 把这个源下的每个请求从 rawfile 读出来返回，并带上正确的 MIME 类型（js 为 `text/javascript`，json、css、wasm、pbf 等见 `LocalSite.ets` 的表）和 CSP。这样 ES 模块、module worker 和 `fetch()` 本地 JSON 都能用；直接用 `resource://` / `$rawfile()` 加载时，这些请求会因跨域被拦。`.invalid` 域名永远解析不了，漏网的请求也到不了任何真实服务器。
- 原生部分：
  - 定位：运行时申请 `APPROXIMATELY_LOCATION` 和 `LOCATION`（理由文字有中、英、法三种），在 `onGeolocationShow` 里只给本应用的源授权。
  - `tel:` 链接调起拨号盘（`call.makeCall`）；其他网站（比如店家官网）用隐式 Want 交给系统浏览器；`mailto:` 交给邮件应用。
  - 返回手势：网页能后退就后退，退到第一页再按就退出。
  - 窗口全屏，网页用 `env(safe-area-inset-*)` 避开状态栏和导航条（页面已设 `viewport-fit=cover`）。状态栏用白底、深绿图标。
  - 只有 debug 构建能用网页调试；禁止混合内容；`fileAccess` 关闭；不开第二个 Web 窗口。
- 包名 `app.vegeveil.map` 是占位，上架前要换成在 AppGallery Connect 注册的正式包名（`AppScope/app.json5`）。

主要代码在 `entry/src/main/ets/`：`pages/Index.ets`（页面）、`web/LocalSite.ets`（本地站点）、`web/ExternalLinks.ets`（外部链接）、`web/Location.ets`（定位权限）、`entryability/EntryAbility.ets`（窗口）。

## 在 Windows 笔记本上构建和签名

1. 安装 DevEco Studio（5.0 或更新，带 HarmonyOS SDK API 12 或更新）和 Node.js 18 或更新。
2. 先生成网页（PowerShell，仓库根目录下）：
   ```
   cd veggie-map\tools\release; npm install; npm run build
   cd ..\..\..\apps\harmony; node scripts\copy-web.mjs
   ```
   也可以直接 `node scripts\copy-web.mjs --build`，它会先跑上面的发布构建。
3. DevEco Studio 里 File > Open，打开 `apps/harmony`，等它同步完（会生成 `oh_modules`、`local.properties` 等，都已 gitignore）。
4. 调试签名：登录华为账号，File > Project Structure > Signing Configs，勾选 Automatically generate signature，连上真机（开发者模式、USB 调试）后点 Run。
5. 发布签名：在 AppGallery Connect 建应用（填正式包名），用 Build > Generate Key and CSR 生成 `.p12` 和 `.csr`，在 AGC 申请发布证书（`.cer`）和发布 Profile（`.p7b`），回到 Signing Configs 取消自动签名、手动填这四样。然后 Build > Build Hap(s)/APP(s) > Build APP(s)，构建模式选 release，得到要上传的 `.app`。证书、密钥和密码不要提交（`.gitignore` 已排除常见文件）。

## 更新网页部分

网页改了以后：重新跑发布构建，`node scripts/copy-web.mjs`，再在 DevEco 里重新构建。上线前可以跑 `node scripts/check-web.mjs`：它用和应用相同的 MIME 表和 CSP（直接从 `LocalSite.ets` 读），在手机尺寸的无头 Chromium（Playwright）里以 `https://app.vegeveil.invalid` 打开页面，打开一家店的公共交通路线，任何控制台错误、请求失败或 404 都算失败。`--serve 8080` 则只起一个本地服务器，方便用浏览器看。需要 Playwright（`npm i -D playwright` 或全局安装）。

## AppGallery 上架注意

- 每次上架把 `AppScope/app.json5` 的 `versionCode` 加一、`versionName` 跟着改。
- 要准备隐私声明：应用申请位置权限，但位置只在设备上用来排路线，不保存也不上传；网页数据全部随包，不联网取店铺数据。
- 权限理由（`location_reason`）会在审核和系统弹窗里出现，已写中、英、法三种。
- 地图和店铺数据来自 OpenStreetMap（ODbL）等开放数据，应用内已显示署名，审核问到数据来源时可以引用。
- 包大约 45 MB（网页约 40 MB，主要是 JSON 数据）。

## 还没验证的

这个容器里没有 DevEco Studio、hvigor 和 HarmonyOS SDK，所以**没有编译过，也没在真机或模拟器上跑过**。已检查：所有 JSON5 能解析；`.ets` 粗略转成 TS 后没有语法错误；网页在模拟本拦截器的 Chromium 里能正常运行（Pixel 7 尺寸，零控制台错误，CSP 生效，worker 和它的 JSON 请求都由拦截器回答）。真机上需要确认：

- `onInterceptRequest` 能否拦到 module worker 内部发出的 `fetch()`（文档没写明 worker；拦不到时可以改用 `WebSchemeHandler`，见下面的文档链接）。
- `target="_blank"` 的链接在 `multiWindowAccess(false)` 下是否走 `onLoadIntercept`，从而交给系统浏览器。
- 大 JSON（最大的几 MB）用 ArrayBuffer 返回的速度。
- ArkTS 严格模式下的编译告警（如 `getContext` 在新 API 里已弃用）、release 混淆规则、`BuildProfile.DEBUG`。
- 网页里的语音导航（`speechSynthesis`）和复制到剪贴板在 ArkWeb 里是否可用。
- 图标在桌面上的实际效果。

## 已知问题

当前 `veggie-map` 的发布构建里，公共交通 worker 的地址算错了：调用它的代码被打进 `chunks/` 下的 chunk，`new URL('./transit-worker.js', import.meta.url)` 就指向 `chunks/transit-worker.js`，而文件实际在 `js/transit-worker.js`。所以 `check-web.mjs` 现在会报这个 404。功能不受影响（网页会退回主线程排路线），但 worker 没用上。这要在 `veggie-map/tools/release/build.mjs` 里修，修好后检查应当零问题。

## 参考的官方文档

页面内容按 OpenHarmony 文档仓库（与华为开发者文档同源）核对。

- 解决Web组件本地资源跨域问题：https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/web-cross-origin
- 自定义页面请求响应（onInterceptRequest）：https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/web-resource-interception-request-mgmt
- 拦截Web组件发起的网络请求（WebSchemeHandler、customizeSchemes）：https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/web-scheme-handler
- 管理位置权限：https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/web-geolocation-permission
- 网页中安全区域计算和避让适配：https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/web-safe-area-insets
- 在新窗口中打开页面：https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/web-open-in-new-window
- Web 组件事件 / 属性 / WebResourceResponse：https://developer.huawei.com/consumer/cn/doc/harmonyos-references/arkts-basic-components-web-events ，https://developer.huawei.com/consumer/cn/doc/harmonyos-references/arkts-basic-components-web-attributes ，https://developer.huawei.com/consumer/cn/doc/harmonyos-references/arkts-basic-components-web-webresourceresponse
- 拉起系统应用（拨号 makeCall）：https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/system-app-startup
- 拉起邮件类应用（mailto 方式）：https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/start-email-apps-by-mailto
