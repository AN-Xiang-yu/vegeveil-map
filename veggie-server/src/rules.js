/**
 * The validation rules the API shares with the app. FEEDBACK_ISSUES, FEEDBACK_LIMITS and CONFIRMS_NEEDED are copies
 * of the same names in veggie-map/js/store.js and veggie-map/js/trust.js (test/rules.test.js fails when they drift).
 * The server is stricter than the app on one point: the app quietly drops unknown codes and cuts long text, while
 * the API refuses them with 400, so a broken or forged client is noticed.
 */

/**
 * @typedef {{venue: string, issues: string[], note: string, appVersion: string}} FeedbackInput A valid feedback note.
 * @typedef {'yes' | 'no' | null} CheckAnswer An answer, or null to take a previous answer back.
 * @typedef {{venue: string, device: string, open?: CheckAnswer, veg?: CheckAnswer}} CheckInput A valid check; a
 *   question left out keeps the device's previous answer.
 * @typedef {{ok: true, value: FeedbackInput} | {ok: false, error: string}} FeedbackResult
 * @typedef {{ok: true, value: CheckInput} | {ok: false, error: string}} CheckResult
 */

/**
 * What a feedback note may say is wrong, as in the app: 店名或地址, 营业时间, 关门了, 素食标注, 其他.
 * @type {string[]}
 */
export const FEEDBACK_ISSUES = ['place', 'hours', 'closed', 'veg', 'other'];
/**
 * The limits of the app's feedback notes, in characters (kept is the app's on-device count, unused here).
 * @type {{name: number, note: number, kept: number}}
 */
export const FEEDBACK_LIMITS = { name: 120, note: 500, kept: 100 };
/**
 * How many different devices must give the same answer before a fact counts as confirmed.
 * @type {number}
 */
export const CONFIRMS_NEEDED = 2;
/**
 * The two questions of the community check: 还开着吗？ and 还是素的吗？.
 * @type {string[]}
 */
export const CHECK_QUESTIONS = ['open', 'veg'];
/**
 * The id of a real OpenStreetMap venue: n, w or r and the element number.
 * @type {RegExp}
 */
export const OSM_ID = /^[nwr]\d{1,12}$/;
/**
 * The id of a new place from Overture Maps, as in veggie-map/js/trust.js NEW_PLACE_ID.
 * @type {RegExp}
 */
export const NEW_PLACE_ID = /^ovt:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/**
 * The shape of a device id the client makes up: 16 to 64 letters, digits, dashes or underscores.
 * @type {RegExp}
 */
export const DEVICE_ID = /^[A-Za-z0-9_-]{16,64}$/;
/**
 * The shape of the app version a client may send.
 * @type {RegExp}
 */
const APP_VERSION = /^[0-9A-Za-z.+-]{1,32}$/;

/**
 * Tell whether a value is a plain object (not null, not an array).
 * @param {unknown} value Any value.
 * @returns {boolean} True for a plain object.
 */
export function isPlain(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Tell whether a text is the id of a real place the app can show (OSM or Overture).
 * @param {unknown} id Any value.
 * @returns {boolean} True for a real venue id.
 */
export function isVenueId(id) {
  return typeof id === 'string' && (OSM_ID.test(id) || NEW_PLACE_ID.test(id));
}

/**
 * Check one feedback note as sent by the app.
 * @param {unknown} body The decoded JSON body.
 * @returns {FeedbackResult} The clean note, or the code of the first problem.
 */
export function validateFeedback(body) {
  if (!isPlain(body)) return { ok: false, error: 'body_not_object' };
  /** @type {Record<string, unknown>} */
  const given = /** @type {Record<string, unknown>} */ (body);
  /** @type {unknown} */
  const venue = given.venueId === undefined ? '' : given.venueId;
  if (venue !== '' && !isVenueId(venue)) return { ok: false, error: 'bad_venue' };
  /** @type {unknown} */
  const issues = given.issues === undefined ? [] : given.issues;
  if (!Array.isArray(issues) || issues.length > FEEDBACK_ISSUES.length) return { ok: false, error: 'bad_issues' };
  if (issues.some((code) => typeof code !== 'string' || !FEEDBACK_ISSUES.includes(code))) return { ok: false, error: 'unknown_issue' };
  if (new Set(issues).size !== issues.length) return { ok: false, error: 'repeated_issue' };
  if (venue === '' && issues.length) return { ok: false, error: 'issues_need_venue' };
  /** @type {unknown} */
  const rawNote = given.note === undefined ? '' : given.note;
  if (typeof rawNote !== 'string') return { ok: false, error: 'bad_note' };
  /** @type {string} */
  const note = rawNote.trim();
  if (note.length > FEEDBACK_LIMITS.note) return { ok: false, error: 'note_too_long' };
  if (!issues.length && !note) return { ok: false, error: 'empty' };
  /** @type {unknown} */
  const version = given.appVersion === undefined ? '' : given.appVersion;
  if (typeof version !== 'string' || (version !== '' && !APP_VERSION.test(version))) return { ok: false, error: 'bad_app_version' };
  return {
    ok: true,
    value: { venue: /** @type {string} */ (venue), issues: FEEDBACK_ISSUES.filter((code) => issues.includes(code)), note, appVersion: version },
  };
}

/**
 * Check one community-check answer as sent by the app.
 * @param {unknown} body The decoded JSON body.
 * @returns {CheckResult} The clean answer, or the code of the first problem.
 */
export function validateCheck(body) {
  if (!isPlain(body)) return { ok: false, error: 'body_not_object' };
  /** @type {Record<string, unknown>} */
  const given = /** @type {Record<string, unknown>} */ (body);
  if (!isVenueId(given.venue)) return { ok: false, error: 'bad_venue' };
  if (typeof given.device !== 'string' || !DEVICE_ID.test(given.device)) return { ok: false, error: 'bad_device' };
  /** @type {CheckInput} */
  const value = { venue: /** @type {string} */ (given.venue), device: given.device };
  /** @type {number} */
  let asked = 0;
  for (const question of CHECK_QUESTIONS) {
    if (!(question in given)) continue;
    /** @type {unknown} */
    const answer = given[question];
    if (answer !== 'yes' && answer !== 'no' && answer !== null) return { ok: false, error: `bad_${question}` };
    value[/** @type {'open' | 'veg'} */ (question)] = answer;
    asked += 1;
  }
  if (!asked) return { ok: false, error: 'no_answer' };
  return { ok: true, value };
}
