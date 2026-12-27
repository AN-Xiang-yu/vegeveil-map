# Vegeveil 安卓 / iOS 应用（Capacitor）

把 `veggie-map` 的**发布构建**（`veggie-map/dist`，已压缩、混淆、无 source map）装进 Capacitor 的 WebView 壳，做成安卓和 iOS 两个原生应用。网页代码只有一份，两个平台共用。鸿蒙版在 `apps/harmony/`，与这里无关。

- 应用 ID：`app.vegeveil.map`（**占位**，上架前定下正式 ID 后改 `capacitor.config.json`、`android/app/build.gradle` 的 `applicationId`/`namespace` 和 Java 包路径、Xcode 的 Bundle Identifier；上架后不能再改）
- 应用名：Vegeveil
- Capacitor 9（CLI 需要 **Node.js 24** 以上）

## 目录

| 路径 | 内容 |
| --- | --- |
| `package.json` | 依赖与脚本 |
| `capacitor.config.json` | 应用 ID、名称、`webDir: www`、系统栏设置 |
| `scripts/copy-web.mjs` | `npm run web`：把 `veggie-map/dist` 拷进 `www/`，丢掉 `.map`、删掉 `sourceMappingURL` 注释并检查 |
| `scripts/check-web.mjs` | `npm run check`：检查 `www/` 和两个原生工程里的网页副本没有 source map |
| `scripts/make-assets.mjs` | 画图标和启动图源图（`assets/`），`npm run assets` 再生成各尺寸 |
| `android/` | Android Studio 工程 |
| `ios/` | Xcode 工程（Swift Package Manager，无需 CocoaPods） |

`www/`、`node_modules/`、构建输出、密钥都不进 git。

## 更新网页部分

网页改动后，每次都这样做（两个平台共用）：

```bash
cd apps/mobile
npm install            # 第一次
npm run web -- --build # 先跑 veggie-map/tools/release 的发布构建，再拷进 www/
npx cap sync           # 拷进 android/ 和 ios/
npm run check          # 确认没有 source map 混进应用
```

已经手动构建过 `veggie-map/dist` 时用 `npm run web` 即可。改了 `capacitor.config.json` 也要 `npx cap sync`。

## 安卓（Windows 笔记本 + Android Studio）

1. 装 Node.js 24 LTS、Git、[Android Studio](https://developer.android.com/studio)（自带 JDK 21 和 SDK；在 SDK Manager 里装 Android SDK Platform 37）。
2. 在仓库里：`cd apps\mobile`，`npm install`，`npm run web -- --build`，`npx cap sync android`。
3. `npx cap open android`（或在 Android Studio 里打开 `apps\mobile\android`），等 Gradle 同步完。
4. 调试：手机开 USB 调试，点 Run。调试包允许 Chrome `chrome://inspect` 调试 WebView；正式包不允许。
5. 正式包：菜单 Build > Generate Signed App Bundle / APK，或命令行 `cd android` 后 `gradlew.bat bundleRelease`（上架用 `.aab`）/ `gradlew.bat assembleRelease`（`.apk`）。

正式构建已开 R8（`minifyEnabled` + `shrinkResources`），`debuggable false`，只允许 HTTPS（`network_security_config.xml`、`usesCleartextTraffic=false`），WebView 禁止 `file://` 访问。R8 只保护原生壳，网页的保护靠发布构建（见 `veggie-map/tools/release/PROTECTION.md`）。

返回键：在应用自己的 `#` 地址历史里后退，退到第一页再按就退出应用（`MainActivity.java`）。

### 签名

生成一次上传密钥，**妥善备份，丢了就无法更新应用**：

```bash
keytool -genkeypair -v -keystore vegeveil-upload.jks -alias vegeveil -keyalg RSA -keysize 2048 -validity 10000
```

把密钥放在仓库**外面**，在 `apps/mobile/android/keystore.properties`（已被 git 忽略）里写：

```properties
storeFile=C:/Users/你的用户名/keys/vegeveil-upload.jks
storePassword=……
keyAlias=vegeveil
keyPassword=……
```

有这个文件时 `assembleRelease`/`bundleRelease` 自动签名；没有时产出未签名的 `app-release-unsigned.apk`。`.jks`、`.keystore`、`keystore.properties`、`local.properties` 都在 `.gitignore` 里，**绝不提交**。上架 Google Play 时开启 **Play App Signing**：Google 托管应用签名密钥，你手里的只是上传密钥，丢了可以申请重置。

## iOS（需要 Mac + Xcode）

在 Linux/Windows 上无法构建 iOS。工程已用 `npx cap add ios` 生成好（SPM），在 Mac 上：

1. 装 Xcode（App Store）、Node.js 24。
2. `cd apps/mobile && npm install && npm run web -- --build && npx cap sync ios`
3. `npx cap open ios`，Xcode 打开 `ios/App/App.xcodeproj`，首次会自动拉取 Swift 包。
4. 选 App target > Signing & Capabilities，选你的 Team（需 Apple Developer 账号），确认 Bundle Identifier。
5. 真机或模拟器运行；上架：Product > Archive > Distribute App。

定位说明文字（`NSLocationWhenInUseUsageDescription`）有英文、法文、简体中文（`ios/App/App/*.lproj/InfoPlist.strings`）。应用固定浅色外观（`UIUserInterfaceStyle = Light`），和网页一致。

## 原生行为说明

- **定位**：网页用 `navigator.geolocation`（只在 `js/ui/venue-nav.js`，点按后才问）。安卓声明了 `ACCESS_FINE/COARSE_LOCATION`，Capacitor 在网页请求时弹系统权限框；iOS 用上面的说明文字。没有改网页代码。
- **电话和外部网站**：`tel:` 链接和店家网站（`target="_blank"` 的 https 链接）不在应用内打开，Capacitor 交给系统拨号器 / 浏览器（安卓 `Bridge.launchIntent`，iOS `UIApplication.open`）。不需要插件。
- **刘海和手势条**：网页已有 `viewport-fit=cover` 和 `env(safe-area-inset-*)`；安卓用 Capacitor 的 `SystemBars`（`insetsHandling: native`，深色状态栏图标）。
- **图标和启动图**：浅绿底白色定位针加绿叶，颜色取自 `css/theme.css`。改图：改 `scripts/make-assets.mjs` 后 `npm run assets`。

## 上架注意

- 两个商店都要**隐私政策网址**。数据表/隐私标签：应用只在点按后读取精确位置、只在本机使用；忌口和收藏存在本机（localStorage）。若接入 `veggie-server`（反馈、社区核对），要如实申报。
- 应用内的 OpenStreetMap（ODbL）、Île-de-France Mobilités、字体（OFL）、Phosphor、MapLibre 署名与许可证说明必须保留。
- Google Play：新应用要求 targetSdk 为最新（现为 37）；上传 `.aab`；开启 Play App Signing；可接入 Play Integrity（见 PROTECTION.md）。
- App Store：纯网页壳可能被以“功能过少”（Guideline 4.2）拒审，审核说明里写清楚离线地图、定位导航、忌口卡等原生价值。`ITSAppUsesNonExemptEncryption` 已设为 `false`（只用系统 HTTPS）。
- 每次发版提高版本号：安卓 `android/app/build.gradle` 的 `versionCode`/`versionName`，iOS 在 Xcode 的 Version/Build。
