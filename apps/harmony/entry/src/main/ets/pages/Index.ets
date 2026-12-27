/**
 * The only page: the bundled web app in a full-screen ArkWeb Web component. Requests to the app's private https
 * origin are answered from rawfile/www (see LocalSite), other addresses go to the system (see ExternalLinks),
 * the back gesture walks the page history and leaves the app at its first page.
 */
import { common } from '@kit.AbilityKit';
import { webview } from '@kit.ArkWeb';
import { BusinessError } from '@kit.BasicServicesKit';
import { resourceManager } from '@kit.LocalizationKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import BuildProfile from 'BuildProfile';
import { openExternal } from '../web/ExternalLinks';
import { APP_ORIGIN, START_URL, isAppUrl, serveRequest } from '../web/LocalSite';
import { answerGeolocation } from '../web/Location';

/** Log domain for hilog. */
const LOG_DOMAIN: number = 0x0000;

/** Log tag for hilog. */
const LOG_TAG: string = 'Index';

/** The page background behind the web view: the app's paper white, so no dark flash shows before the first paint. */
const PAPER: string = '#FFFFFF';

@Entry
@Component
struct Index {
  /** Controls the Web component: loading, history, settings. */
  private controller: webview.WebviewController = new webview.WebviewController();

  /** The ability context this page runs in, kept from aboutToAppear for the Web callbacks. */
  private hostContext: common.UIAbilityContext | null = null;

  /** The app's resource manager, which reads the rawfile files the page is served from. */
  private resources: resourceManager.ResourceManager | null = null;

  /**
   * Give the ability context this page runs in.
   * @returns The UIAbility context.
   */
  private abilityContext(): common.UIAbilityContext {
    if (this.hostContext === null) {
      // getContext(this) works from API 12; UIContext.getHostContext() replaces it from API 18.
      this.hostContext = getContext(this) as common.UIAbilityContext;
    }
    return this.hostContext;
  }

  /**
   * Keep the context and the resource manager for the Web callbacks, and switch web debugging (DevTools) on for
   * debug builds only; release builds never allow it.
   * @returns Nothing.
   */
  aboutToAppear(): void {
    this.resources = this.abilityContext().resourceManager;
    try {
      webview.WebviewController.setWebDebuggingAccess(BuildProfile.DEBUG);
    } catch (error) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'setWebDebuggingAccess failed: %{public}d', (error as BusinessError).code);
    }
  }

  /**
   * Handle the system back gesture: go back in the page history, or let the system close the app at the first page.
   * @returns True when the gesture was used for the page history; false to let the system handle it (exit).
   */
  onBackPress(): boolean {
    try {
      if (this.controller.accessBackward()) {
        this.controller.backward();
        return true;
      }
    } catch (error) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'backward failed: %{public}d', (error as BusinessError).code);
    }
    return false;
  }

  /**
   * Decide about a navigation of the page: the app's own addresses load, anything else is handed to the system.
   * @param url The address the page is about to open.
   * @param isMainFrame True for the page itself, false for a frame inside it.
   * @returns True to cancel the navigation in the web view, false to let it load.
   */
  private interceptNavigation(url: string, isMainFrame: boolean): boolean {
    if (isAppUrl(url) || url === 'about:blank') {
      return false;
    }
    if (isMainFrame) {
      openExternal(this.abilityContext(), url);
    }
    return true;
  }

  /**
   * Lay out the page: one Web component over the whole window, under the status bar and the navigation indicator.
   * The page avoids them itself with env(safe-area-inset-*) (it uses viewport-fit=cover).
   * @returns Nothing.
   */
  build() {
    Stack() {
      Web({ src: START_URL, controller: this.controller })
        .width('100%')
        .height('100%')
        .backgroundColor(PAPER)
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .fileAccess(false)
        .geolocationAccess(true)
        .mixedMode(MixedMode.None)
        // No second web view: with multi-window access off, a target="_blank" link (a venue's site, a licence)
        // navigates this view, and onLoadIntercept below hands it to the system browser instead.
        .multiWindowAccess(false)
        .allowWindowOpenMethod(false)
        .zoomAccess(false)
        .darkMode(WebDarkMode.Off)
        .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
        .onInterceptRequest((event: OnInterceptRequestEvent): WebResourceResponse | null => {
          if (!event || this.resources === null) {
            return null;
          }
          return serveRequest(this.resources, event.request.getRequestUrl(),
            event.request.getRequestMethod());
        })
        .onLoadIntercept((event: OnLoadInterceptEvent): boolean => {
          if (!event) {
            return false;
          }
          return this.interceptNavigation(event.data.getRequestUrl(), event.data.isMainFrame());
        })
        .onGeolocationShow((event: OnGeolocationShowEvent): void => {
          if (!event) {
            return;
          }
          answerGeolocation(this.abilityContext(), event.origin, APP_ORIGIN, event.geolocation).catch(
            (error: BusinessError): void => {
              hilog.warn(LOG_DOMAIN, LOG_TAG, 'geolocation answer failed: %{public}d', error.code);
              event.geolocation.invoke(event.origin, false, false);
            });
        })
        .onErrorReceive((event: OnErrorReceiveEvent): void => {
          if (event && event.request.isMainFrame()) {
            hilog.error(LOG_DOMAIN, LOG_TAG, 'page failed to load: %{public}s', event.error.getErrorInfo());
          }
        })
    }
    .width('100%')
    .height('100%')
    .backgroundColor(PAPER)
  }
}
