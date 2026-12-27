/**
 * The app's only ability: opens the window full screen (the page draws under the status bar and the navigation
 * indicator and keeps clear of them with env(safe-area-inset-*)), colours the system bars like the app (white,
 * with the app's dark green ink for the icons), and shows pages/Index.
 */
import { AbilityConstant, ConfigurationConstant, UIAbility, Want } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { window } from '@kit.ArkUI';

/** Log domain for hilog. */
const LOG_DOMAIN: number = 0x0000;

/** Log tag for hilog. */
const LOG_TAG: string = 'EntryAbility';

/** System bar colours: the app's paper white behind, its ink green (#10231A, css/theme.css --ink) for the icons. */
const SYSTEM_BARS: window.SystemBarProperties = {
  statusBarColor: '#FFFFFF',
  statusBarContentColor: '#10231A',
  navigationBarColor: '#FFFFFF',
  navigationBarContentColor: '#10231A',
};

export default class EntryAbility extends UIAbility {
  /**
   * Keep the app in light mode: the web app has a single light look.
   * @param want The Want that started the ability.
   * @param launchParam Why and how it was started.
   * @returns Nothing.
   */
  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    try {
      this.context.getApplicationContext().setColorMode(ConfigurationConstant.ColorMode.COLOR_MODE_LIGHT);
    } catch (error) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'setColorMode failed: %{public}d', (error as BusinessError).code);
    }
  }

  /**
   * Set up the main window and load the page.
   * @param windowStage The window stage of the ability.
   * @returns Nothing.
   */
  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.getMainWindow().then((main: window.Window): Promise<void> => {
      return main.setWindowLayoutFullScreen(true).then((): Promise<void> => main.setWindowSystemBarProperties(SYSTEM_BARS));
    }).catch((error: BusinessError): void => {
      hilog.warn(LOG_DOMAIN, LOG_TAG, 'window setup failed: %{public}d', error.code);
    });
    windowStage.loadContent('pages/Index', (error: BusinessError): void => {
      if (error && error.code) {
        hilog.error(LOG_DOMAIN, LOG_TAG, 'loadContent failed: %{public}d', error.code);
      }
    });
  }
}
