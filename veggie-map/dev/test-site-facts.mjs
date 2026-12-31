/**
 * Checks of the facts from the venues' own websites (js/site-facts.js) and of how a real venue's page shows them: the
 * cleaning of data/site-facts.json, the site's hours and phone only where OpenStreetMap has none (or where the site is
 * the newer of two that disagree), the one notice line in the three languages, and the small 来自官网 notes. Entries
 * here are made up; the bundled file is not read.
 * Run from the project folder: node dev/test-site-facts.mjs
 */

/** @type {Map<string, string>} */
const storage = new Map();
globalThis.window = /** @type {any} */ ({ location: { search: '' } });
globalThis.localStorage = /** @type {any} */ ({
  /**
   * Read a value from the stand-in storage.
   * @param {string} key The storage key.
   * @returns {string | null} The value, or null when nothing is stored.
   */
  getItem(key) {
    return storage.has(key) ? /** @type {string} */ (storage.get(key)) : null;
  },
  /**
   * Keep a value in the stand-in storage.
   * @param {string} key The storage key.
   * @param {string} value The value.
   * @returns {void}
   */
  setItem(key, value) {
    storage.set(key, value);
  },
  /**
   * Remove a value from the stand-in storage.
   * @param {string} key The storage key.
   * @returns {void}
   */
  removeItem(key) {
    storage.delete(key);
  },
});

/** @type {typeof import('../js/store.js')} */
const store = await import('../js/store.js');
/** @type {typeof import('../js/site-facts.js')} */
const site = await import('../js/site-facts.js');
/** @type {typeof import('../js/i18n.js')} */
const i18n = await import('../js/i18n.js');
/** @type {typeof import('../js/ui/venue-real.js')} */
const page = await import('../js/ui/venue-real.js');

/** @type {{passed: number, failed: string[]}} */
const tally = { passed: 0, failed: [] };

/**
 * Record one check.
 * @param {string} name What is being checked.
 * @param {unknown} actual The value the code produced.
 * @param {unknown} expected The value it should produce.
 * @returns {void}
 */
function check(name, actual, expected) {
  /** @type {string} */
  const a = JSON.stringify(actual);
  /** @type {string} */
  const e = JSON.stringify(expected);
  if (a === e) tally.passed += 1;
  else tally.failed.push(`${name}: got ${a}, expected ${e}`);
}

/**
 * Make a real venue as the venue list has it.
 * @param {string} id Its id.
 * @param {Record<string, unknown>} extra More fields (hours, phone ...).
 * @returns {import('../js/store.js').Venue} The venue.
 */
function venue(id, extra) {
  /** @type {import('../js/store.js').Venue | null} */
  const made = store.cleanOsmVenue({ id, name: `Test ${id}`, lat: 48.86, lon: 2.35, kind: 'vegetarian', cat: 'restaurant', addr: '1 Rue de Test', dep: '75', arr: 11, website: 'https://test.example/', ...extra });
  if (!made) throw new Error(`bad venue ${id}`);
  return made;
}

/** @type {string} */
const SRC = 'https://test.example/infos';
/** @type {Record<string, unknown>} */
const file = {
  meta: { built: '2026-12-31' },
  venues: {
    n1: { url: 'https://test.example/', d: '2026-12-31', kind: 'site', nameAgree: true, hours: 'Tu-Sa 12:00-14:30,19:00-22:30', hoursUrl: SRC, phone: '+33 1 43 55 26 18', phoneUrl: SRC,
      notices: [{ type: 'closed', from: '2026-12-24', to: '2027-01-02', url: SRC, d: '2026-12-20' }, { type: 'hours', from: '2027-01-03', to: '2027-01-03', hours: '11:00-16:00', url: SRC, d: '2026-12-20' }] },
    n2: { url: 'https://test.example/', d: '2026-12-31', kind: 'site', nameAgree: true, hours: 'Mo-Su 10:00-20:00', hoursAgree: false, phone: '+33 1 43 55 26 18', phoneAgree: false, prefer: { phone: 'site', hours: 'site' } },
    n3: { url: 'https://test.example/', d: '2026-12-31', kind: 'site', nameAgree: false, hours: 'Mo-Su 10:00-20:00', phone: '+33 1 43 55 26 18' },
    n4: { url: 'https://test.example/', d: '2026-12-31', kind: 'site', parked: 'for sale', phone: '+33 1 43 55 26 18' },
    n5: { url: 'https://test.example/', d: '2026-12-31', kind: 'site', notices: [{ type: 'closed', to: '2027-01-05', reopen: '2027-01-06', url: 'javascript:alert(1)' }, { type: 'closed', to: '2027-01-05', url: SRC }] },
    n6: { url: 'https://test.example/', d: '2026-12-31', kind: 'site', unreachable: true, notices: [{ type: 'closed', from: '2027-01-01', to: '2027-01-01', url: SRC }] },
  },
};
/** @type {Map<string, import('../js/site-facts.js').SiteFact>} */
const facts = site.cleanSiteFacts(file);
check('cleaning: another site, a parked domain and an unreachable site give nothing usable', [...facts.keys()], ['n1', 'n2', 'n5']);
check('cleaning: a notice with a link that is not http(s) is dropped', facts.get('n5')?.notices.length, 1);
check('cleaning: a broken file gives nothing', [site.cleanSiteFacts(null).size, site.cleanSiteFacts({ venues: [] }).size, site.cleanSiteFacts('x').size], [0, 0, 0]);

/** @type {import('../js/store.js').Venue[]} */
const venues = [venue('n1', {}), venue('n2', { hours: 'Mo-Fr 12:00-22:00', phone: '+33 1 40 00 00 01' }), venue('n5', { hours: 'Mo-Sa 12:00-22:00', phone: '+33 1 40 00 00 02' })];
check('applying: three venues took something', site.applySiteFacts(venues, facts), 3);
check('no OSM hours: the site\'s hours are used and marked', [venues[0].osm?.hoursRaw, Boolean(venues[0].parsed), venues[0].site?.hours, venues[0].site?.hoursUrl], ['Tu-Sa 12:00-14:30,19:00-22:30', true, true, SRC]);
check('no OSM phone: the site\'s phone is used and marked', [venues[0].osm?.phone, venues[0].site?.phone], ['+33 1 43 55 26 18', true]);
check('conflict: the newer phone wins, one value only; OSM hours are never replaced', [venues[1].osm?.phone, venues[1].osm?.hoursRaw, venues[1].site?.phone, venues[1].site?.hours], ['+33 1 43 55 26 18', 'Mo-Fr 12:00-22:00', true, false]);
check('OSM values stay when the site gives nothing better', [venues[2].osm?.phone, venues[2].osm?.hoursRaw], ['+33 1 40 00 00 02', 'Mo-Sa 12:00-22:00']);

/** @type {import('../js/store.js').Venue} */
const owned = venue('n2', { hours: '', phone: '+33 1 40 00 00 03' });
owned.owner = /** @type {any} */ ({ phone: '+33 1 40 00 00 03', hours: '' });
site.applySiteFacts([owned], facts);
check('an approved owner correction wins over the site (phone kept, site prefer ignored)', [owned.osm?.phone, owned.site?.phone], ['+33 1 40 00 00 03', false]);
check('notice: the current closure is picked', site.siteNotice(venues[0], '2026-12-31')?.to, '2027-01-02');
check('notice: after it, the next special day', site.siteNotice(venues[0], '2027-01-03')?.hours, '11:00-16:00');
check('notice: past notices and those more than 30 days ahead are not shown', [site.siteNotice(venues[0], '2027-01-04'), site.siteNotice(venues[0], '2026-11-01')], [null, null]);
check('notice: a venue with none', site.siteNotice(venue('n9', {}), '2026-12-31'), null);

/**
 * Write the notice line of each kind in one language.
 * @param {string} code The language.
 * @returns {string[]} The lines.
 */
function lines(code) {
  i18n.useLang(/** @type {any} */ (code));
  /** @type {string[]} */
  const out = [
    site.noticeText({ type: 'closed', from: '2026-12-24', to: '2027-01-02', hours: '', opens: '', closes: '', reopen: '', url: SRC }),
    site.noticeText({ type: 'closed', from: '', to: '2027-01-05', hours: '', opens: '', closes: '', reopen: '', url: SRC }),
    site.noticeText({ type: 'closed', from: '', to: '2027-01-04', hours: '', opens: '', closes: '', reopen: '2027-01-05', url: SRC }),
    site.noticeText({ type: 'hours', from: '2026-12-31', to: '2026-12-31', hours: '10:00-16:00', opens: '', closes: '', reopen: '', url: SRC }),
    site.noticeText({ type: 'hours', from: '2026-12-31', to: '2026-12-31', hours: '', opens: '', closes: '17:00', reopen: '', url: SRC }),
    site.noticeText({ type: 'hours', from: '2027-01-01', to: '2027-01-01', hours: '', opens: '', closes: '', reopen: '', url: SRC }),
  ];
  return out;
}
check('lines in Chinese', lines('zh'), ['官网：12/24–1/2 休息', '官网：休息至 1/5', '官网：1/5 恢复营业', '官网：12/31 10:00–16:00', '官网：12/31 17:00 关门', '官网：1/1 营业']);
check('lines in French', lines('fr'), ['Site du lieu\u00a0: fermé 24/12–2/1', 'Site du lieu\u00a0: fermé jusqu’au 5/1', 'Site du lieu\u00a0: réouverture le 5/1', 'Site du lieu\u00a0: le 31/12, 10:00–16:00', 'Site du lieu\u00a0: le 31/12, fermeture à 17:00', 'Site du lieu\u00a0: ouvert le 1/1']);
check('lines in English', lines('en'), ['Website: closed 24/12–2/1', 'Website: closed until 5/1', 'Website: reopens 5/1', 'Website: 31/12, 10:00–16:00', 'Website: 31/12, closes at 17:00', 'Website: open 1/1']);
i18n.useLang('zh');

/** @type {string} */
const markup = String(page.realPageMarkup(venues[0], false));
/** @type {string} */
const notice = String(page.siteNoticeMarkup(venues[0]));
check('the page has at most one notice line, linked to the page that says so', [(markup.match(/data-part="site-notice"/g) || []).length <= 1, notice === '' || notice.includes(`href="${SRC}"`)], [true, true]);
check('the hours and the phone from the site are marked 来自官网, linked to their page', [markup.includes('来自官网'), markup.includes(`href="${SRC}"`), (markup.match(/来自官网/g) || []).length], [true, true, 2]);
check('a page with OSM values only has no 来自官网 note', String(page.realPageMarkup(venues[2], false)).includes('来自官网'), false);
check('a page shows nothing from a site whose notices are past', String(page.siteNoticeMarkup(venue('n9', {}))), '');

if (tally.failed.length) {
  for (const line of tally.failed) console.log(`  FAILED ${line}`);
  console.log(`${tally.passed} passed, ${tally.failed.length} failed`);
  process.exit(1);
}
console.log(`${tally.passed} passed, 0 failed`);
