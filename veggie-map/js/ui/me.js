/**
 * 我的: the dietary profile, saved venues, the user's own checks and notes, the language, the look, a plain statement
 * of what the app shows, sources and licences, and clearing what this device keeps.
 * Each part is its own block and is drawn again when the state keys it shows change.
 */
import { data, state, set, subscribe, dietFit, venueOf, clearSaved, distanceOf, openState, minutesLeft, FAR_WALK, hereIsReal } from '../store.js';
import { registerScreen, openOverlay, showVenue, toast, LOOKS, setLook, guardTaps, setLanguage } from '../shell.js';
import { t, tn, currentLang, LANGS, LANG_NAMES, LANG_TAGS } from '../i18n.js';
import { KIND, BASE, AVOID_OPTIONS, profileLine, wayWords } from '../labels.js';
import { icon } from '../icons.js';
import { avatar } from '../avatars.js';
import { html, raw, mount, on, qs, qsa, reducedMotion } from '../dom.js';
import { checkTally, CONFIRMS_NEEDED } from '../trust.js';

/**
 * @typedef {import('../store.js').Venue} Venue
 * @typedef {import('../store.js').Profile} Profile
 * @typedef {{name: string, by: string, date: string, url: string}} Dataset
 * @typedef {{name: string, keys: string[], draw: () => string, page: 'main' | 'settings'}} Block
 * @typedef {{root: HTMLElement | null, visible: boolean, clearing: boolean, mapOpen: boolean,
 *   lookState: 'idle' | 'loading' | 'ready' | 'failed', lookTokens: Record<string, Record<string, string>>,
 *   datasets: Dataset[], datasetsRead: boolean, page: 'main' | 'settings'}} Ui
 */

/**
 * The stylesheet every look starts from; a look's own sheet (LOOKS[].href) only overrides some of its variables.
 * @type {string}
 */
const BASE_SHEET = 'css/theme.css';
/**
 * The notes that ship with the map data; their "Full form" credit lines are read at view time (datasetsOf),
 * so the list on screen follows the data files when a layer is added.
 * @type {string}
 */
const MAP_SOURCES = 'data/map/SOURCES.md';
/**
 * The Paris Data datasets the base map is drawn from, credited the way the portal asks:
 * name, producer, date of last change, licence (copied from data/map/SOURCES.md). Shown until, or instead of,
 * the list read from that file.
 * @type {Dataset[]}
 */
const DATASETS = [
  { name: 'Arrondissements', by: "Direction de l'Urbanisme - Ville de Paris", date: '04/03/2016', url: 'https://opendata.paris.fr/explore/dataset/arrondissements/' },
  { name: 'Quartiers administratifs', by: "Direction de l'Urbanisme - Ville de Paris", date: '17/02/2017', url: 'https://opendata.paris.fr/explore/dataset/quartier_paris/' },
  { name: "Plan de voirie - Voies d'eau", by: 'Direction de la Voirie et des Déplacements - Ville de Paris', date: '10/12/2026', url: 'https://opendata.paris.fr/explore/dataset/plan-de-voirie-voies-deau/' },
  { name: 'Espaces verts et assimilés', by: "Direction des Espaces Verts et de l'Environnement - Ville de Paris", date: '24/12/2026', url: 'https://opendata.paris.fr/explore/dataset/espaces_verts/' },
  { name: 'PLU bioclimatique - Plan de zonage', by: "Direction de l'Urbanisme - Ville de Paris", date: '19/11/2025', url: 'https://opendata.paris.fr/explore/dataset/plub_zonage/' },
  { name: 'Tronçons de Voies', by: "Direction de l'Urbanisme - Ville de Paris", date: '21/12/2026', url: 'https://opendata.paris.fr/explore/dataset/troncon_voie/' },
  { name: 'Filaire de voies', by: "Direction de l'Urbanisme - Ville de Paris", date: '21/12/2026', url: 'https://opendata.paris.fr/explore/dataset/voie/' },
  { name: 'Dénominations des emprises des voies actuelles', by: "Direction de l'Urbanisme - Ville de Paris", date: '24/12/2026', url: 'https://opendata.paris.fr/explore/dataset/denominations-emprises-voies-actuelles/' },
  { name: 'Volumes bâtis', by: "Direction de l'Urbanisme - Ville de Paris", date: '24/12/2026', url: 'https://opendata.paris.fr/explore/dataset/volumesbatisparis/' },
];
/**
 * Full text of the licence of the map data, and the portal's page that explains how to credit it.
 * @type {{odbl: string, portal: string}}
 */
const MAP_LICENCE = { odbl: 'https://opendatacommons.org/licenses/odbl/1-0/', portal: 'https://opendata.paris.fr/page/lalicence/' };
/**
 * The actions (data-me-act) after which something else lies under the finger: a confirm step, the next row moving up,
 * or another view.
 * @type {string[]}
 */
const SHIFTING = ['venue', 'unsave', 'clear', 'clear-no'];

/** The figure of the user's own head block (a vegetable, never a person). @type {{kind: string, bg: number}} */
const SELF_FACE = { kind: 'radish', bg: 0 };

/**
 * What the screen remembers between drawings; none of it is saved.
 * @type {Ui}
 */
const ui = {
  root: null,
  visible: false,
  clearing: false,
  mapOpen: false,
  lookState: 'idle',
  lookTokens: {},
  datasets: DATASETS,
  datasetsRead: false,
  page: 'main',
};

/**
 * The blocks of the screen in reading order, with the state keys that make each one draw again.
 * Blocks without keys are drawn once; the head and the look list are then updated in place (paintProfile,
 * paintChoices), so their controls stay the same elements.
 * @type {Block[]}
 */
const BLOCKS = [
  { name: 'id', keys: [], draw: idMarkup, page: 'main' },
  { name: 'saved', keys: ['saved', 'profile', 'here'], draw: savedMarkup, page: 'main' },
  /* 语言 stays on the first page: someone who cannot read the page needs it most */
  { name: 'lang', keys: [], draw: langMarkup, page: 'main' },
  { name: 'more', keys: [], draw: moreMarkup, page: 'main' },
  { name: 'look', keys: [], draw: lookMarkup, page: 'settings' },
  { name: 'help', keys: ['myChecks', 'myFeedback'], draw: helpMarkup, page: 'settings' },
  { name: 'about', keys: [], draw: aboutMarkup, page: 'settings' },
  { name: 'privacy', keys: [], draw: privacyMarkup, page: 'settings' },
  { name: 'sources', keys: [], draw: sourcesMarkup, page: 'settings' },
  { name: 'reset', keys: [], draw: resetMarkup, page: 'settings' },
];

/**
 * Read the saved venue ids, whatever was restored from storage: text ids only, each once.
 * @returns {string[]} The ids in the order they were added.
 */
function savedIds() {
  /** @type {unknown} */
  const value = state.saved;
  /** @type {string[]} */
  const ids = [];
  for (const id of Array.isArray(value) ? value : []) {
    if (typeof id === 'string' && id !== '' && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * Tell whether a stored list item is a record (a plain object) rather than text, a number, a list or nothing.
 * @param {unknown} item The item to test.
 * @returns {item is Record<string, unknown>} True for a plain object.
 */
function isRecord(item) {
  return item !== null && typeof item === 'object' && !Array.isArray(item);
}

/**
 * Tell whether a value is a usable dietary profile: a known base diet and avoid codes the profile editor offers, each once.
 * @param {unknown} value The value to test.
 * @returns {value is Profile} True when the value can be used as it is.
 */
function isProfile(value) {
  if (!isRecord(value) || typeof value.base !== 'string' || !Object.keys(BASE).includes(value.base) || !Array.isArray(value.avoid)) return false;
  /** @type {unknown[]} */
  const avoid = value.avoid;
  /** @type {string[]} */
  const known = AVOID_OPTIONS.map((option) => option.code);
  return avoid.every((code, index) => typeof code === 'string' && known.includes(code) && avoid.indexOf(code) === index);
}

/**
 * Read the saved dietary profile; when storage held something that is not a usable profile, keep its known base diet
 * and known avoid codes, or else use the plain vegetarian profile.
 * @returns {Profile} The saved profile itself when it is usable (so the store can reuse its counts), a clean copy otherwise.
 */
function profileOf() {
  if (isProfile(state.profile)) return state.profile;
  /** @type {Record<string, unknown>} */
  const source = isRecord(state.profile) ? state.profile : {};
  /** @type {unknown[]} */
  const avoid = Array.isArray(source.avoid) ? source.avoid : [];
  return {
    base: typeof source.base === 'string' && Object.keys(BASE).includes(source.base) ? source.base : 'ovo-lacto',
    avoid: AVOID_OPTIONS.map((option) => option.code).filter((code) => avoid.includes(code)),
  };
}

/**
 * Let an element pop once, as feedback for something that was just chosen or changed.
 * The stylesheet animates elements that carry data-pop; under reduced motion nothing moves.
 * @param {Element | null} node The element to mark.
 * @returns {void}
 */
function pop(node) {
  if (!(node instanceof HTMLElement) || reducedMotion()) return;
  node.removeAttribute('data-pop');
  void node.offsetWidth;
  node.setAttribute('data-pop', '');
}

/**
 * Build a section heading that can take focus after its block was drawn again.
 * @param {string} text The heading text.
 * @param {string} [id] Element id, when a group of controls is labelled by the heading.
 * @returns {string} Markup of the heading.
 */
function titleMarkup(text, id) {
  return html`<h2 class="section-title me-title" tabindex="-1"${id ? raw(` id="${id}"`) : ''}>${text}</h2>`;
}

/**
 * Build the head block: the user (a vegetable figure, no account), the dietary profile and the two ways to use it.
 * The block is drawn once; paintProfile() keeps its profile line up to date.
 * @returns {string} Markup of the block.
 */
function idMarkup() {
  return html`
    <div class="me-id">
      <span class="avatar me-id__avatar">${raw(avatar(SELF_FACE.kind, SELF_FACE.bg, 76))}</span>
      <div class="grow">
        <p class="title-l truncate">${t('me.self')}</p>
      </div>
    </div>
    ${titleMarkup(t('me.diet'))}
    <p class="me-diet" data-me-diet>${profileLine(profileOf())}</p>
    <div class="me-acts">
      <button class="btn" type="button" data-me-act="profile" data-focus="profile">${t('list.editDiet')}</button>
      <button class="btn" type="button" data-me-act="card" data-focus="card">${t('dock.card')}</button>
    </div>`;
}

/**
 * Build one compact row of a saved venue with a control that takes it off the list.
 * @param {string} id Venue id.
 * @returns {string} Markup of the row.
 */
function venueMarkup(id) {
  /** @type {Venue | null} */
  const venue = venueOf(id);
  /** @type {string} */
  const verb = t('me.unsave');
  if (!venue) {
    return html`
      <li class="me-row">
        <div class="me-row__main"><p class="me-gone">${t('me.goneReal')}</p></div>
        <button class="icon-btn me-remove" type="button" aria-label="${verb}" data-me-act="unsave" data-id="${id}">${raw(icon('close', { size: 18 }))}</button>
      </li>`;
  }
  /** @type {{label: string, mark: string} | undefined} */
  const kind = KIND[venue.kind];
  /** @type {import('../store.js').DietFit} */
  const fit = dietFit(venue, profileOf());
  return html`
    <li class="me-row">
      <button class="me-row__main me-venue" type="button" data-me-act="venue" data-id="${venue.id}" data-focus="saved-${venue.id}">
        <span class="me-venue__name">${venue.name}</span>
        <span class="me-venue__facts">
          ${kind ? html`<span class="tag tag--${kind.mark}">${kind.label}</span>` : ''}
          ${fit.short && (!kind || fit.short !== kind.label) ? html`<span class="me-venue__fit" data-ok="${String(fit.level === 'fits')}">${fit.short}</span>` : ''}
        </span>
        <span class="me-venue__more">${raw(venueFacts(venue))}</span>
      </button>
      <button class="icon-btn me-remove" type="button" aria-label="${t('me.removeLabel', { verb, name: venue.name })}" data-me-act="unsave" data-id="${venue.id}">${raw(icon('close', { size: 18 }))}</button>
    </li>`;
}

/**
 * Build the facts line of a saved venue, the same facts a list row gives, so two places can be compared one above
 * the other: walking time (or distance when far), price level and the open state at the Paris time now.
 * @param {Venue} venue The venue.
 * @returns {string} Markup of the facts, separated by middle dots.
 */
function venueFacts(venue) {
  /** @type {{meters: number, minutes: number, street?: boolean}} */
  const distance = distanceOf(venue);
  /** @type {number} */
  const price = Math.max(0, Math.min(3, Math.round(Number(venue.price) || 0)));
  /** @type {{open: boolean, label: string, unknown?: boolean}} */
  const open = openState(venue);
  /** @type {number} */
  const left = minutesLeft(venue);
  /** @type {string[]} */
  const parts = [];
  /** @type {string} */
  const way = wayWords(distance, hereIsReal(), FAR_WALK);
  if (way) parts.push(html`${way}`);
  if (price) parts.push(html`<span aria-hidden="true">${'€'.repeat(price)}</span><span class="sr-only">${t('list.price', { price })}</span>`);
  parts.push(left ? html`${tn('list.closesIn', left)}` : html`${open.label}`);
  return html`${parts.map((part, index) => html`${index ? ' · ' : ''}${part}`)}`;
}

/**
 * Build the block of saved venues.
 * @returns {string} Markup of the block.
 */
function savedMarkup() {
  /** @type {string[]} */
  const ids = savedIds();
  return html`
    ${titleMarkup(ids.length ? `${t('me.saved')} · ${ids.length}` : t('me.saved'))}
    ${ids.length
    ? html`<ul class="me-list">${ids.map((id) => venueMarkup(id))}</ul>`
    : html`<p class="me-empty">${t('me.saved.none')}</p>`}`;
}

/**
 * Build the 帮忙核对 block: the user's own answers to 还开着吗？还是素的吗？ and feedback notes on this device, and the
 * 给我们提意见 dialog. No other user and no invented number: the counts are the user's own answers and notes only.
 * @returns {string} Markup of the block.
 */
function helpMarkup() {
  /** @type {{answers: number, venues: number, ids: string[]}} */
  const tally = checkTally(state.myChecks || {});
  return html`
    ${titleMarkup(t('me.help'))}
    <p>${t('me.help.text', { n: CONFIRMS_NEEDED })}</p>
    <p class="me-amb">${tally.answers ? html`${raw(t('me.amb.tally', { answers: html`<b>${tally.answers}</b>`, venues: html`<b>${tally.venues}</b>` }))}` : t('me.amb.none')}${(state.myFeedback || []).length ? html`${raw(t('me.amb.feedback', { n: html`<b>${state.myFeedback.length}</b>` }))}` : ''}</p>
    <p class="me-foot">${t('me.amb.footReal')}</p>
    <div class="me-acts">
      <button class="btn" type="button" data-me-act="feedback" data-focus="feedback" aria-haspopup="dialog">${t('feedback.open')}</button>
    </div>`;
}

/**
 * Build the block that says plainly what the app shows and where its limits are.
 * @returns {string} Markup of the block.
 */
function aboutMarkup() {
  return html`
    ${titleMarkup(t('me.about'))}
    <p>${t('me.about.lead')}</p>
    <ul class="me-points">
      <li>${t('me.about.real1')}</li>
      <li>${t('me.about.real2')}</li>
    </ul>`;
}

/**
 * Build the privacy block: what stays on this device and how the position is used.
 * @returns {string} Markup of the block.
 */
function privacyMarkup() {
  return html`
    ${titleMarkup(t('me.privacy'))}
    <ul class="me-points">
      <li>${t('me.about.local')}</li>
      <li>${t('me.about.real3')}</li>
    </ul>`;
}

/**
 * Build the one row that opens the 设置与关于 page (looks, help, about, privacy, sources and licences, clearing the
 * data of this device).
 * @returns {string} Markup of the row.
 */
function moreMarkup() {
  return html`
    <button class="me-more" type="button" data-me-act="settings" data-focus="settings" aria-controls="me-settings" aria-expanded="false">
      <span class="me-more__text">${t('me.settings')}</span>
      <span class="me-more__go" aria-hidden="true">${raw(icon('next', { size: 18 }))}</span>
    </button>`;
}

/**
 * Name the look that is active: the one in the state, or the first when the state names none of them.
 * @returns {string} A look id; empty when the shell offers no looks.
 */
function currentLook() {
  if (LOOKS.some((look) => look.id === state.look)) return state.look;
  return LOOKS.length ? LOOKS[0].id : '';
}

/**
 * Build the look block: one radio row per look the shell offers, with its one-line note and a small preview.
 * Each preview is drawn with that look's own theme variables (paintLooks), so all three can be compared side by side.
 * @returns {string} Markup of the block; empty when the shell offers no looks.
 */
function lookMarkup() {
  /** @type {string} */
  const current = currentLook();
  if (!LOOKS.length) return '';
  return html`
    ${titleMarkup(t('me.look'), 'me-look-title')}
    <div class="me-list" role="radiogroup" aria-labelledby="me-look-title">
      ${LOOKS.map((look) => html`
        <label class="me-pick">
          <input class="me-pick__input" type="radio" name="me-look" value="${look.id}"${look.id === current ? raw(' checked') : ''}>
          <span class="me-pick__face">
            <span class="me-pick__dot" aria-hidden="true">${raw(icon('check', { size: 14 }))}</span>
            <span class="me-row__main">
              <span class="me-pick__label">${look.label}</span>
              <span class="me-row__meta">${look.note}</span>
            </span>
            <span class="me-look" data-look-preview="${look.id}" data-ready="false" aria-hidden="true">
              <span class="me-look__pin">${raw(icon('leaf', { size: 12, fill: true }))}</span>
              <span class="me-look__key">${t('filter.openNow')}</span>
              <span class="me-look__chip">${t('kind.vegan')}</span>
            </span>
          </span>
        </label>`)}
    </div>
    <p class="me-foot">${t('me.look.note')}</p>`;
}

/**
 * Build the language block: a segmented switch 中文 / Français / English, each label written in its own language.
 * Picking another language saves it and reloads the page (setLanguage in js/shell.js). Names in the data (places,
 * streets, lines) are never translated, and the block says so.
 * @returns {string} Markup of the block.
 */
function langMarkup() {
  /** @type {string} */
  const now = currentLang();
  return html`
    ${titleMarkup(t('lang.title'), 'me-lang-title')}
    <div class="seg me-data me-lang" role="group" aria-labelledby="me-lang-title">
      ${LANGS.map((code) => html`<button type="button" lang="${LANG_TAGS[code]}" aria-pressed="${String(code === now)}" data-me-act="lang" data-id="${code}" data-focus="lang-${code}">${LANG_NAMES[code]}</button>`)}
    </div>
    <p class="me-foot">${t('lang.note')}</p>`;
}

/**
 * Read the custom properties declared in the text of a stylesheet.
 * Values that would load something (url() values and import rules) are left out; nothing in the text is ever run.
 * @param {string} sheet Text of the stylesheet.
 * @returns {Record<string, string>} Variable names such as "--accent" with their values.
 */
function tokensOf(sheet) {
  /** @type {Record<string, string>} */
  const tokens = {};
  /** @type {string} */
  const plain = sheet.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const match of plain.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;{}]+);/gi)) {
    /** @type {string} */
    const value = match[2].trim();
    if (value && !/url\(|@import/i.test(value)) tokens[match[1]] = value;
  }
  return tokens;
}

/**
 * Fetch the text of one of this site's stylesheets; an address that points to another site is refused.
 * @param {string} href Relative address of the stylesheet, such as "css/themes/clean.css".
 * @returns {Promise<string>} The text; rejects when the address is not local or the file cannot be read.
 */
function sheetText(href) {
  if (!href || /^[a-z][a-z0-9+.-]*:|^\/\//i.test(href)) return Promise.reject(new Error(`not a local stylesheet: ${href}`));
  return fetch(href).then((response) => {
    if (!response.ok) throw new Error(`${href}: ${response.status}`);
    return response.text();
  });
}

/**
 * Read the theme variables of every look once (the base sheet plus each look's own sheet), then paint the previews.
 * When a sheet cannot be read, the previews stay hidden and the look list works as before.
 * @returns {void}
 */
function loadLooks() {
  if (ui.lookState !== 'idle' || !LOOKS.length) return;
  ui.lookState = 'loading';
  /** @type {string[]} */
  const own = LOOKS.map((look) => String(look.href || ''));
  Promise.all([sheetText(BASE_SHEET), ...own.map((href) => (href ? sheetText(href) : Promise.resolve('')))])
    .then((sheets) => {
      /** @type {Record<string, string>} */
      const base = tokensOf(sheets[0]);
      if (!Object.keys(base).length) throw new Error('the base theme declares no variables');
      LOOKS.forEach((look, index) => {
        ui.lookTokens[look.id] = { ...base, ...tokensOf(sheets[index + 1]) };
      });
      ui.lookState = 'ready';
      paintLooks();
    })
    .catch(() => {
      ui.lookState = 'failed';
      paintLooks();
    });
}

/**
 * Give each look preview the variables of its own look, or hide the previews when they could not be read.
 * @returns {void}
 */
function paintLooks() {
  if (!ui.root) return;
  for (const node of qsa('[data-look-preview]', ui.root)) {
    /** @type {Record<string, string> | undefined} */
    const tokens = ui.lookTokens[node.dataset.lookPreview || ''];
    node.hidden = ui.lookState === 'failed';
    if (!tokens || node.dataset.ready === 'true') continue;
    for (const [name, value] of Object.entries(tokens)) node.style.setProperty(name, value);
    node.dataset.ready = 'true';
  }
}

/**
 * Build a link that opens another site in a new tab; an address that is not http(s) becomes plain text.
 * @param {string} href Address of the page.
 * @param {string} text Visible link text.
 * @param {string} about Extra words for screen readers that say what the link is about.
 * @returns {string} Markup of the link or of the plain text.
 */
function outLink(href, text, about) {
  if (!/^https?:\/\//i.test(String(href || ''))) return html`<span class="me-out me-out--plain">${text}</span>`;
  return html`<a class="me-out" href="${href}" target="_blank" rel="noopener">${text}<span class="sr-only">${t('a11y.newTabAbout', { about })}</span></a>`;
}

/**
 * Build a link to a licence file that ships with the prototype, opened in a new tab.
 * @param {string} href Relative address of the file, such as "css/OFL.txt".
 * @param {string} label Visible link text, such as "Figtree 许可全文".
 * @returns {string} Markup of the link.
 */
function fileLink(href, label) {
  return html`<a class="me-out" href="${href}" target="_blank" rel="noopener">${label}<span class="sr-only">${t('a11y.newTab')}</span></a>`;
}

/**
 * Read the dataset credits out of the map data notes: each "- Name, Producer, DD/MM/YYYY, sous licence ODbL" line,
 * with the page given by the "- URL:" line under the "### Name" heading. Only pages on opendata.paris.fr are linked.
 * @param {string} notes Text of data/map/SOURCES.md.
 * @returns {Dataset[]} The datasets in the order of the notes, each once; empty when none can be read.
 */
function datasetsOf(notes) {
  /** @type {string[]} */
  const lines = notes.split(/\r?\n/);
  /** @type {Map<string, string>} */
  const pages = new Map();
  /** @type {string} */
  let heading = '';
  for (const line of lines) {
    /** @type {RegExpMatchArray | null} */
    const title = line.match(/^###\s+(.+?)\s*$/);
    /** @type {RegExpMatchArray | null} */
    const page = line.match(/^- URL:\s*(https:\/\/opendata\.paris\.fr\/[^\s)]+)\s*$/);
    if (title) heading = title[1];
    else if (page && heading && !pages.has(heading)) pages.set(heading, page[1]);
  }
  /** @type {Dataset[]} */
  const list = [];
  for (const line of lines) {
    /** @type {RegExpMatchArray | null} */
    const credit = line.match(/^- (.+?), (.+), (\d\d\/\d\d\/\d{4}), sous licence ODbL\s*$/);
    if (credit && !list.some((dataset) => dataset.name === credit[1])) {
      list.push({ name: credit[1], by: credit[2], date: credit[3], url: pages.get(credit[1]) || '' });
    }
  }
  return list;
}

/**
 * Read the dataset credits from the map data notes once; when they differ from the list on screen, draw the sources again.
 * When the notes cannot be read, the built-in list stays.
 * @returns {void}
 */
function loadDatasets() {
  if (ui.datasetsRead) return;
  ui.datasetsRead = true;
  fetch(MAP_SOURCES)
    .then((response) => (response.ok ? response.text() : ''))
    .then((notes) => {
      /** @type {Dataset[]} */
      const list = datasetsOf(notes);
      /** @type {boolean} */
      const same = list.length === ui.datasets.length && list.every((dataset, index) => JSON.stringify(dataset) === JSON.stringify(ui.datasets[index]));
      if (!list.length || same) return;
      ui.datasets = list;
      redraw('sources');
    })
    .catch(() => {
      /* the built-in list stays */
    });
}

/**
 * Build one map dataset, credited the way the portal asks; its name links to the dataset's page.
 * @param {Dataset} dataset Name, producer, date and page of the dataset.
 * @returns {string} Markup of the list item.
 */
function datasetMarkup(dataset) {
  return html`<li class="me-dataset" lang="fr">${outLink(dataset.url, dataset.name, t('me.dataset', { name: dataset.name }))}, ${dataset.by}, ${dataset.date}, sous licence ODbL</li>`;
}

/**
 * Build a button that folds a list open and shut.
 * @param {string} act Action name in data-me-act, also the focus key.
 * @param {string} controls Id of the list it folds.
 * @param {boolean} open Whether the list is open.
 * @param {string} label Text of the button while the list is shut.
 * @param {string} closeLabel Text of the button while the list is open.
 * @returns {string} Markup of the button.
 */
function foldMarkup(act, controls, open, label, closeLabel) {
  return html`<button class="btn me-small" type="button" aria-expanded="${String(open)}" aria-controls="${controls}" data-me-act="${act}" data-focus="${act}">${open ? closeLabel : label}</button>`;
}

/**
 * Build the sources and licences block: where the places and the map come from, and under which licence.
 * The dataset list stays folded until asked for.
 * @returns {string} Markup of the block.
 */
function sourcesMarkup() {
  /** @type {string} */
  const day = data.meta.osm && data.meta.osm.base ? data.meta.osm.base.slice(0, 10) : '';
  return html`
    ${titleMarkup(t('me.sources'))}
    <p>${t('me.sources.real')}</p>
    <dl class="me-sources">
      <div class="me-source me-source--wrap">
        <dt>${t('me.sources.places')}</dt>
        <dd>© OpenStreetMap contributors${t('me.sources.odbl')}${day ? t('list.foot.day', { day }) : ''}.</dd>
        <dd class="me-source__wide"><p class="me-credit__links">${outLink('https://www.openstreetmap.org/copyright', t('me.sources.copyright'), t('me.sources.placesLicence'))}${outLink(MAP_LICENCE.odbl, t('me.sources.odblText'), t('me.sources.placesLicence'))}</p></dd>
      </div>
      <div class="me-source me-source--wrap">
        <dt>${t('tab.map')}</dt>
        <dd>${t('me.sources.mapParisLead')}© Ville de Paris, Paris Data (opendata.paris.fr)${t('me.sources.mapParisTail')}</dd>
        <dd class="me-source__wide">${t('me.sources.mapRingLead')}© OpenStreetMap contributors${t('me.sources.mapRingTail')}</dd>
        <dd class="me-source__wide">${foldMarkup('datasets', 'me-datasets', ui.mapOpen, tn('me.sources.datasetsOpen', ui.datasets.length), t('me.sources.datasetsClose'))}</dd>
        <dd class="me-source__wide" id="me-datasets"${ui.mapOpen ? '' : raw(' hidden')}>
          <ul class="me-datasets">${ui.datasets.map((dataset) => datasetMarkup(dataset))}</ul>
          <p class="me-credit__links">${outLink(MAP_LICENCE.odbl, t('me.sources.odblText'), t('me.sources.mapLicence'))}${outLink(MAP_LICENCE.portal, t('me.sources.parisData'), t('me.sources.mapCredit'))}${outLink('https://www.openstreetmap.org/copyright', t('me.sources.ringCopyright'), t('me.sources.ringLicence'))}</p>
        </dd>
      </div>
      <div class="me-source">
        <dt>${t('me.sources.fonts')}</dt>
        <dd>Figtree, Noto Sans (SIL Open Font License)<p class="me-credit__links">${fileLink('css/OFL.txt', t('me.sources.licenceText', { name: 'Figtree' }))}${fileLink('vendor/glyphs/OFL.txt', t('me.sources.licenceText', { name: 'Noto Sans' }))}</p></dd>
      </div>
      <div class="me-source">
        <dt>${t('me.sources.icons')}</dt>
        <dd>Phosphor (MIT)<p class="me-credit__links">${fileLink('vendor/phosphor-LICENSE.txt', t('me.sources.licenceText', { name: 'Phosphor' }))}</p></dd>
      </div>
      <div class="me-source">
        <dt>${t('me.sources.mapLib')}</dt>
        <dd>MapLibre GL JS 4.7.1 (BSD 3-Clause)<p class="me-credit__links">${fileLink('vendor/maplibre-LICENSE.txt', t('me.sources.licenceText', { name: 'MapLibre' }))}</p></dd>
      </div>
    </dl>`;
}

/**
 * Build the block that clears what this device keeps, with its inline confirm step.
 * @returns {string} Markup of the block.
 */
function resetMarkup() {
  return html`
    ${titleMarkup(t('me.reset'))}
    <p>${t('me.reset.text')}</p>
    ${ui.clearing ? html`
      <div class="me-confirm" role="group" aria-label="${t('me.reset.label')}">
        <p class="strong">${t('me.reset.q')}</p>
        <p class="small muted">${t('me.reset.note')}</p>
        <div class="me-acts">
          <button class="btn btn--ink" type="button" data-me-act="clear-yes" data-focus="clear-yes">${t('me.reset.yes')}</button>
          <button class="btn" type="button" data-me-act="clear-no" data-focus="clear-no">${t('me.reset.no')}</button>
        </div>
      </div>` : html`
      <div class="me-acts">
        <button class="btn" type="button" data-me-act="clear" data-focus="clear">${t('me.reset.button')}</button>
      </div>`}`;
}

/**
 * Draw one block again and keep keyboard focus where the user left it.
 * @param {string} name Block name.
 * @param {string} [focusKey] Key of the control that should get focus afterwards; by default the control that had it.
 * @returns {void}
 */
function redraw(name, focusKey) {
  /** @type {Block | undefined} */
  const block = BLOCKS.find((item) => item.name === name);
  /** @type {HTMLElement | null} */
  const node = ui.root ? qs(`[data-block="${name}"]`, ui.root) : null;
  if (!block || !node) return;
  /** @type {Element | null} */
  const active = document.activeElement;
  /** @type {boolean} */
  const inside = active instanceof HTMLElement && node.contains(active);
  /** @type {string} */
  const key = focusKey || (inside && active instanceof HTMLElement ? active.dataset.focus || '' : '');
  mount(node, block.draw());
  if (!inside && !focusKey) return;
  /** @type {HTMLElement | null} */
  const target = (key ? qs(`[data-focus="${CSS.escape(key)}"]`, node) : null) || qs('.me-title', node);
  if (target) target.focus({ preventScroll: true });
}

/**
 * Bring the look choice in line with the state without drawing it again, so that a choice that is popping is not cut
 * short.
 * @returns {void}
 */
function paintChoices() {
  if (!ui.root) return;
  /** @type {string} */
  const look = currentLook();
  for (const input of qsa('.me-pick__input', ui.root)) {
    /** @type {HTMLInputElement} */ (input).checked = /** @type {HTMLInputElement} */ (input).value === look;
  }
}

/**
 * Bring the dietary line in line with the saved profile without drawing the block again: the two buttons under it
 * stay the same elements, so focus can return to the one that opened the editor. The line pops once when it changed.
 * @returns {void}
 */
function paintProfile() {
  /** @type {HTMLElement | null} */
  const diet = ui.root ? qs('[data-me-diet]', ui.root) : null;
  if (!diet) return;
  /** @type {string} */
  const line = profileLine(profileOf());
  if (diet.textContent === line) return;
  diet.textContent = line;
  pop(diet);
}

/**
 * React to state changes: update the parts in place that must keep their elements, draw the other affected blocks again.
 * @param {Set<string>} keys Names of the state keys that changed.
 * @returns {void}
 */
function onState(keys) {
  if (!ui.root) return;
  if (keys.has('look')) paintChoices();
  if (keys.has('profile')) paintProfile();
  for (const block of BLOCKS) {
    if (block.keys.some((key) => keys.has(key))) redraw(block.name);
  }
}

/**
 * Remove the saved state of the app from this device and load the page again. The store does the removing
 * (clearSaved), which also stops it saving until the page has loaded again and tells the page host to hand
 * nothing over across the reload.
 * @returns {void}
 */
function clearData() {
  clearSaved();
  window.location.reload();
}

/**
 * Take a venue off the saved list.
 * @param {string} id Venue id.
 * @returns {void}
 */
function dropVenue(id) {
  set({ saved: savedIds().filter((item) => item !== id) });
  toast(t('me.unsaved'));
}

/**
 * Handle a click on any control of the screen. After an action that puts something else under the finger (a confirm
 * step, the next row moving up, another view), the second tap of a double tap is ignored; folds stay where they are,
 * so they need no guard (and the dialogs guard themselves).
 * @param {Event} _event The click event (not used).
 * @param {HTMLElement} target The control, which names its action in data-me-act and its subject in data-id.
 * @returns {void}
 */
function onAct(_event, target) {
  /** @type {string} */
  const id = target.dataset.id || '';
  /** @type {string} */
  const act = target.dataset.meAct || '';
  if (SHIFTING.includes(act)) guardTaps();
  if (act === 'profile') openOverlay('profile');
  else if (act === 'card') openOverlay('card');
  else if (act === 'feedback') openOverlay('feedback');
  else if (act === 'venue') showVenue(id);
  else if (act === 'unsave') dropVenue(id);
  else if (act === 'lang') setLanguage(id);
  else if (act === 'settings') showPage('settings');
  else if (act === 'back') showPage('main');
  else if (act === 'datasets') {
    ui.mapOpen = !ui.mapOpen;
    redraw('sources', 'datasets');
  } else if (act === 'clear') {
    ui.clearing = true;
    redraw('reset', 'clear-no');
    bringConfirmUp();
  } else if (act === 'clear-no') {
    ui.clearing = false;
    redraw('reset', 'clear');
  } else if (act === 'clear-yes') clearData();
}

/**
 * Handle a choice in the look list: switch the look and let the chosen row pop once.
 * @param {Event} _event The change event (not used).
 * @param {HTMLElement} target The radio input that was chosen.
 * @returns {void}
 */
function onLook(_event, target) {
  setLook(/** @type {HTMLInputElement} */ (target).value);
  pop(target.nextElementSibling);
}

/**
 * Show the first page of 我的 or the 设置与关于 page, and move focus to its heading (back on the first page: to the
 * row that opened the settings). Leaving the settings drops an open confirm step.
 * @param {'main' | 'settings'} page The page to show.
 * @returns {void}
 */
function showPage(page) {
  if (!ui.root) return;
  ui.page = page;
  for (const node of qsa('[data-me-page]', ui.root)) node.hidden = node.dataset.mePage !== page;
  /** @type {HTMLElement | null} */
  const row = qs('[data-me-act="settings"]', ui.root);
  if (row) row.setAttribute('aria-expanded', String(page === 'settings'));
  if (page === 'main' && ui.clearing) {
    ui.clearing = false;
    redraw('reset');
  }
  /** @type {Element | null} */
  const scroller = ui.root.closest('.panel__body');
  if (scroller) scroller.scrollTop = 0;
  /** @type {HTMLElement | null} */
  const target = page === 'settings' ? qs('[data-me-sub-top]', ui.root) : row;
  if (target) target.focus({ preventScroll: page === 'settings' });
}

/**
 * Let Esc leave the 设置与关于 page, as a dialog would close.
 * @param {KeyboardEvent} event The key event.
 * @returns {void}
 */
function onKey(event) {
  if (event.key !== 'Escape' || ui.page !== 'settings' || event.defaultPrevented) return;
  event.preventDefault();
  showPage('main');
}

/**
 * Scroll the confirm step of 清除本机数据 into view, clear of the dock that floats over the bottom of the screen (its
 * scroll-margin in css/me.css keeps it above the dock).
 * @returns {void}
 */
function bringConfirmUp() {
  /** @type {HTMLElement | null} */
  const box = ui.root ? qs('.me-confirm', ui.root) : null;
  if (!box) return;
  requestAnimationFrame(() => box.scrollIntoView({ block: 'end', behavior: reducedMotion() ? 'auto' : 'smooth' }));
}

/**
 * Draw the screen once.
 * @param {HTMLElement} root The view element, #view-me.
 * @returns {void}
 */
function mountScreen(root) {
  ui.root = root;
  root.classList.add('me');
  mount(root, html`
    <div class="me-page" data-me-page="main">
      <div class="page-head"><h1 class="title-xl" tabindex="-1" data-me-top>${t('tab.me')}</h1></div>
      ${BLOCKS.filter((block) => block.page === 'main').map((block) => html`<div class="me-block" data-block="${block.name}">${block.draw()}</div>`)}
    </div>
    <div class="me-page" id="me-settings" data-me-page="settings" hidden>
      <div class="page-head me-sub-head">
        <button class="icon-btn icon-btn--soft" type="button" aria-label="${t('me.back')}" data-me-act="back" data-focus="back">${raw(icon('back'))}</button>
        <h1 class="title-xl" tabindex="-1" data-me-sub-top>${t('me.settings')}</h1>
      </div>
      ${BLOCKS.filter((block) => block.page === 'settings').map((block) => html`<div class="me-block" data-block="${block.name}">${block.draw()}</div>`)}
    </div>`);
  on(root, 'click', '[data-me-act]', onAct);
  root.addEventListener('keydown', onKey);
  on(root, 'change', '.me-pick__input', onLook);
  loadLooks();
  loadDatasets();
}

/**
 * Called when the screen comes into view: move focus to the heading. Nothing takes focus while the app is still
 * starting.
 * @returns {void}
 */
function showScreen() {
  ui.visible = true;
  if (!ui.root || document.documentElement.dataset.ready !== 'true') return;
  /** @type {HTMLElement | null} */
  const top = qs('[data-me-top]', ui.root);
  if (top) top.focus({ preventScroll: true });
}

/**
 * Called when the screen leaves the view: go back to the first page and drop the confirm step when it was left open.
 * @returns {void}
 */
function hideScreen() {
  ui.visible = false;
  if (ui.page === 'settings') showPage('main');
  if (ui.clearing) {
    ui.clearing = false;
    redraw('reset');
  }
}

/**
 * Register the 我的 screen and start following the state.
 * @returns {void}
 */
export function init() {
  subscribe(onState);
  registerScreen('me', { mount: mountScreen, show: showScreen, hide: hideScreen });
}
