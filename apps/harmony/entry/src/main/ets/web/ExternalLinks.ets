/**
 * Hands addresses that are not part of the bundled app to the system: phone numbers to the dialer, web sites
 * (for example a venue's own site) to the default browser, e-mail addresses to the mail app.
 */
import { common, Want } from '@kit.AbilityKit';
import { BusinessError } from '@kit.BasicServicesKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { call } from '@kit.TelephonyKit';

/** Log domain for hilog. */
const LOG_DOMAIN: number = 0x0000;

/** Log tag for hilog. */
const LOG_TAG: string = 'ExternalLinks';

/**
 * Give the scheme of an address, in lower case.
 * @param url The address, such as "tel:+33186905092".
 * @returns The scheme without the colon, such as "tel"; '' when there is none.
 */
export function schemeOf(url: string): string {
  /** Position of the first colon. */
  const colon: number = url.indexOf(':');
  return colon > 0 ? url.substring(0, colon).toLowerCase() : '';
}

/**
 * Open the dialer with a number filled in. The user still presses the call button, so no phone permission is needed.
 * @param url A tel: address.
 * @returns Nothing; failures (a device without telephony) are logged.
 */
function dial(url: string): void {
  /** The number: the address without "tel:", decoded, without visual separators. */
  let number: string = url.substring(4);
  try {
    number = decodeURIComponent(number);
  } catch (error) {
    /* keep the raw text */
  }
  number = number.split(' ').join('').split('-').join('').split('.').join('');
  if (number.length === 0) {
    return;
  }
  call.makeCall(number).catch((error: BusinessError): void => {
    hilog.warn(LOG_DOMAIN, LOG_TAG, 'makeCall failed: %{public}d', error.code);
  });
}

/**
 * Start another app with an implicit Want.
 * @param context The ability context that starts it.
 * @param want What to open.
 * @returns Nothing; failures (no app can open it) are logged.
 */
function start(context: common.UIAbilityContext, want: Want): void {
  context.startAbility(want).catch((error: BusinessError): void => {
    hilog.warn(LOG_DOMAIN, LOG_TAG, 'startAbility failed: %{public}d', error.code);
  });
}

/**
 * Open an address outside the app with the system app made for it.
 * @param context The ability context of the page.
 * @param url The address the page tried to open.
 * @returns True when the address was handed to the system; false for a scheme the app does not hand on.
 */
export function openExternal(context: common.UIAbilityContext, url: string): boolean {
  /** The address's scheme. */
  const scheme: string = schemeOf(url);
  if (scheme === 'tel') {
    dial(url);
    return true;
  }
  if (scheme === 'https' || scheme === 'http') {
    /** The default browser: an implicit Want that browsers declare in their skills. */
    const want: Want = {
      action: 'ohos.want.action.viewData',
      entities: ['entity.system.browsable'],
      uri: url,
    };
    start(context, want);
    return true;
  }
  if (scheme === 'mailto') {
    /** The mail app, as in the guide "拉起邮件类应用（mailto方式）". */
    const want: Want = { action: 'ohos.want.action.sendToData', uri: url };
    start(context, want);
    return true;
  }
  hilog.info(LOG_DOMAIN, LOG_TAG, 'blocked scheme %{public}s', scheme);
  return false;
}
