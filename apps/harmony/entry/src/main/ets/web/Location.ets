/**
 * Location permission for the page: asks the user for approximate and precise location at run time (the reasons are
 * the location_reason strings in module.json5), then answers the Web component's geolocation prompt.
 */
import { abilityAccessCtrl, common, Permissions } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

/** Log domain for hilog. */
const LOG_DOMAIN: number = 0x0000;

/** Log tag for hilog. */
const LOG_TAG: string = 'Location';

/** The permissions asked together; HarmonyOS requires approximate location whenever precise location is asked. */
const LOCATION_PERMISSIONS: Array<Permissions> = ['ohos.permission.APPROXIMATELY_LOCATION', 'ohos.permission.LOCATION'];

/**
 * Ask the user for location access. Shows the system dialog only when the access is not decided yet.
 * @param context The ability context that shows the dialog.
 * @returns True when at least approximate location is granted.
 */
export async function requestLocation(context: common.UIAbilityContext): Promise<boolean> {
  /** The access-control manager. */
  const manager: abilityAccessCtrl.AtManager = abilityAccessCtrl.createAtManager();
  try {
    /** The user's answer for each permission. */
    const result: abilityAccessCtrl.PermissionRequestResult = await manager.requestPermissionsFromUser(context, LOCATION_PERMISSIONS);
    return result.authResults.length > 0 && result.authResults[0] === 0;
  } catch (error) {
    hilog.warn(LOG_DOMAIN, LOG_TAG, 'permission request failed: %{public}d', (error as BusinessError).code);
    return false;
  }
}

/**
 * Answer the Web component's geolocation prompt: only the app's own origin may use location, and only once the user
 * granted it to the app. The answer is not remembered, so a later grant in the system settings takes effect.
 * @param context The ability context that shows the permission dialog.
 * @param origin The origin asking for the position.
 * @param appOrigin The bundled app's origin.
 * @param geolocation The prompt to answer.
 * @returns A promise that resolves once the prompt is answered.
 */
export async function answerGeolocation(context: common.UIAbilityContext, origin: string, appOrigin: string,
  geolocation: JsGeolocation): Promise<void> {
  /** True for the app's own origin; ArkWeb may give it with or without a trailing slash. */
  const own: boolean = origin === appOrigin || origin === appOrigin + '/';
  /** True when the position may be shared. */
  const granted: boolean = own ? await requestLocation(context) : false;
  geolocation.invoke(origin, granted, false);
}
