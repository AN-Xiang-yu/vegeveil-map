/**
 * Serves the bundled web app (rawfile/www) to the Web component under a private https origin.
 *
 * Why: pages loaded from resource:// or file:// cannot use cross-origin-checked loads in ArkWeb, so ES modules,
 * module workers and fetch() of the JSON data fail. The ArkWeb guide "解决Web组件本地资源跨域问题" (method one)
 * prescribes a self-made https origin whose requests are answered from local files in onInterceptRequest.
 * Every response gets an explicit MIME type, because module scripts and workers are refused without a JavaScript one.
 */
import { BusinessError } from '@kit.BasicServicesKit';
import { resourceManager } from '@kit.LocalizationKit';
import { hilog } from '@kit.PerformanceAnalysisKit';

/**
 * The origin the app is served from. https makes it a secure context (geolocation, workers, fetch). The .invalid
 * top-level domain (RFC 2606) never resolves, so a request that is not intercepted cannot reach any real server.
 * Keep it stable: the page's saved settings (localStorage) belong to this origin.
 */
export const APP_ORIGIN: string = 'https://app.vegeveil.invalid';

/** The page the Web component opens first. */
export const START_URL: string = APP_ORIGIN + '/index.html';

/** The rawfile folder that scripts/copy-web.mjs fills with veggie-map/dist. */
const RAWFILE_ROOT: string = 'www';

/** Log domain for hilog. */
const LOG_DOMAIN: number = 0x0000;

/** Log tag for hilog. */
const LOG_TAG: string = 'LocalSite';

// MIME-TABLE-START: scripts/copy-web.mjs and scripts/check-web.mjs read this table; one ['ext', 'type'] per line.
/** MIME type of each file extension that may be served; anything else is answered with 404. */
export const MIME_TYPES: Map<string, string> = new Map<string, string>([
  ['html', 'text/html'],
  ['js', 'text/javascript'],
  ['mjs', 'text/javascript'],
  ['css', 'text/css'],
  ['json', 'application/json'],
  ['wasm', 'application/wasm'],
  ['pbf', 'application/x-protobuf'],
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['webp', 'image/webp'],
  ['svg', 'image/svg+xml'],
  ['ico', 'image/x-icon'],
  ['woff2', 'font/woff2'],
  ['woff', 'font/woff'],
  ['ttf', 'font/ttf'],
  ['otf', 'font/otf'],
  ['txt', 'text/plain'],
  ['md', 'text/markdown'],
  ['webmanifest', 'application/manifest+json'],
]);
// MIME-TABLE-END

/** Extensions sent with a utf-8 charset. */
const TEXT_EXTENSIONS: Set<string> = new Set<string>(['html', 'js', 'mjs', 'css', 'json', 'svg', 'txt', 'md', 'webmanifest']);

/**
 * Content-Security-Policy of the page: only this origin, plus the blob: workers and data: images MapLibre makes,
 * and the page's own inline boot script and styles. Mirrored in scripts/check-web.mjs.
 */
// CSP-START
export const PAGE_CSP: string = "default-src 'self'; script-src 'self' 'unsafe-inline'; worker-src 'self' blob:; " +
  "child-src 'self' blob:; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; " +
  "font-src 'self' data:; media-src 'self' data: blob:; object-src 'none'; base-uri 'self'; form-action 'none'";
// CSP-END

/**
 * Tell whether an address belongs to the bundled app.
 * @param url The full address, for example "https://app.vegeveil.invalid/js/main.js".
 * @returns True for this app's origin.
 */
export function isAppUrl(url: string): boolean {
  return url === APP_ORIGIN || url.startsWith(APP_ORIGIN + '/') || url.startsWith(APP_ORIGIN + '?') ||
    url.startsWith(APP_ORIGIN + '#');
}

/**
 * Map an address of the app to its rawfile path, refusing anything that could leave the www folder.
 * @param url The full address of the request.
 * @returns The path under rawfile, for example "www/js/main.js"; null when the address is not a file of the app.
 */
export function rawfilePathOf(url: string): string | null {
  if (!isAppUrl(url)) {
    return null;
  }
  /** The address after the origin, without query or fragment. */
  let rest: string = url.substring(APP_ORIGIN.length);
  /** Where the query starts, or -1. */
  const query: number = rest.indexOf('?');
  /** Where the fragment starts, or -1. */
  const fragment: number = rest.indexOf('#');
  /** Where the path ends: the first of the two, or -1 when there is neither. */
  const cut: number = query < 0 ? fragment : (fragment < 0 ? query : Math.min(query, fragment));
  if (cut >= 0) {
    rest = rest.substring(0, cut);
  }
  /** The decoded path. */
  let path: string = '';
  try {
    path = decodeURIComponent(rest);
  } catch (error) {
    return null;
  }
  if (path === '' || path === '/') {
    path = '/index.html';
  }
  if (path.includes('\\') || path.includes('\u0000')) {
    return null;
  }
  /** The path's segments. */
  const parts: string[] = path.split('/').filter((part: string): boolean => part.length > 0);
  for (const part of parts) {
    if (part === '.' || part === '..') {
      return null;
    }
  }
  return parts.length > 0 ? RAWFILE_ROOT + '/' + parts.join('/') : null;
}

/**
 * Give the extension of a path, in lower case.
 * @param path A file path such as "www/data/map/communes.json".
 * @returns The extension without the dot, for example "json"; '' when there is none.
 */
function extensionOf(path: string): string {
  /** The file name, the last segment. */
  const name: string = path.substring(path.lastIndexOf('/') + 1);
  /** Position of the last dot of the name. */
  const dot: number = name.lastIndexOf('.');
  return dot > 0 ? name.substring(dot + 1).toLowerCase() : '';
}

/**
 * Build the response headers for one file.
 * @param isPage True for the HTML page, which also gets the Content-Security-Policy.
 * @returns The headers.
 */
function headersFor(isPage: boolean): Array<Header> {
  /** The headers sent with every file. */
  const headers: Array<Header> = [
    { headerKey: 'Cache-Control', headerValue: 'no-cache' },
    { headerKey: 'X-Content-Type-Options', headerValue: 'nosniff' },
  ];
  if (isPage) {
    headers.push({ headerKey: 'Content-Security-Policy', headerValue: PAGE_CSP });
  }
  return headers;
}

/**
 * Finish a response with an error status and an empty body.
 * @param response The response to finish.
 * @param code The HTTP status code, such as 404.
 * @param reason The status text, such as "Not Found".
 * @returns Nothing.
 */
function fail(response: WebResourceResponse, code: number, reason: string): void {
  response.setResponseData('');
  response.setResponseMimeType('text/plain');
  response.setResponseEncoding('utf-8');
  response.setResponseCode(code);
  response.setReasonMessage(reason);
  response.setResponseHeader(headersFor(false));
  response.setResponseIsReady(true);
}

/**
 * Answer a request of the Web component from the bundled files. Called from onInterceptRequest; the file is read
 * asynchronously and the response is marked ready once its data is set, so the UI thread is not blocked.
 * @param manager The resource manager of the app's context, which reads rawfile files.
 * @param url The full address of the request.
 * @param method The HTTP method of the request.
 * @returns The response for an address of the app; null for any other address, which then loads as usual.
 */
export function serveRequest(manager: resourceManager.ResourceManager, url: string, method: string): WebResourceResponse | null {
  if (!isAppUrl(url)) {
    return null;
  }
  /** The response handed to the Web component, filled in once the file is read. */
  const response: WebResourceResponse = new WebResourceResponse();
  /** The rawfile path, or null when the address is not a file of the app. */
  const path: string | null = rawfilePathOf(url);
  /** The file's extension. */
  const extension: string = path === null ? '' : extensionOf(path);
  /** The file's MIME type, or undefined when its type is not served. */
  const mime: string | undefined = MIME_TYPES.get(extension);
  if (method !== 'GET' && method !== 'HEAD') {
    fail(response, 405, 'Method Not Allowed');
    return response;
  }
  if (path === null || mime === undefined) {
    fail(response, 404, 'Not Found');
    return response;
  }
  response.setResponseIsReady(false);
  manager.getRawFileContent(path).then((data: Uint8Array): void => {
    /** The file's bytes as an ArrayBuffer of exactly the file's length. */
    const body: ArrayBuffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    response.setResponseData(body);
    response.setResponseMimeType(mime);
    if (TEXT_EXTENSIONS.has(extension)) {
      response.setResponseEncoding('utf-8');
    }
    response.setResponseCode(200);
    response.setReasonMessage('OK');
    response.setResponseHeader(headersFor(extension === 'html'));
    response.setResponseIsReady(true);
  }).catch((error: BusinessError): void => {
    hilog.warn(LOG_DOMAIN, LOG_TAG, 'missing %{public}s (%{public}d)', path, error.code);
    fail(response, 404, 'Not Found');
  });
  return response;
}
