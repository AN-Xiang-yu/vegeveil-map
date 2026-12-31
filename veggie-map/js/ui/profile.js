/**
 * 忌口档案 (the dietary profile editor), the small first-visit sheet that asks for the diet once, and 忌口卡 (the note
 * shown to restaurant staff, full screen, one language at a time: French, English or Chinese). The editor works on a
 * draft copy of the profile; nothing changes until "保存忌口".
 */
import { state, set } from '../store.js';
import { registerOverlay, openOverlay, toast, guardTaps } from '../shell.js';
import { BASE, AVOID_OPTIONS, coveredByBase } from '../labels.js';
import { cardNote, cardLangName, CARD_LANGS } from '../diet-card-text.js';
import { icon } from '../icons.js';
import { t, tn } from '../i18n.js';
import { html, raw, mount, on, qs, qsa, reducedMotion } from '../dom.js';

/**
 * @typedef {import('../store.js').Profile} Profile
 * @typedef {{code: string, label: string, hint: string}} AvoidOption
 * @typedef {import('../diet-card-text.js').CardLang} CardLang
 */

/**
 * Smallest and largest type size, in pixels, that the enlarged card may use.
 * @type {{min: number, max: number}}
 */
const BIG_TYPE = { min: 22, max: 96 };

/**
 * List the avoid codes the editor offers, in the order of the options on screen.
 * @returns {string[]} Codes such as "allium" and "gluten".
 */
function avoidCodes() {
  return AVOID_OPTIONS.map((option) => option.code);
}

/**
 * Tell whether a value is a usable profile: a known base diet and a list of avoid codes the editor offers, without repeats.
 * @param {unknown} value The value to test, usually state.profile restored from storage.
 * @returns {boolean} True when the value can be used as it is.
 */
function isCleanProfile(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  /** @type {Record<string, unknown>} */
  const profile = /** @type {Record<string, unknown>} */ (value);
  if (typeof profile.base !== 'string' || !Object.keys(BASE).includes(profile.base) || !Array.isArray(profile.avoid)) return false;
  /** @type {unknown[]} */
  const avoid = profile.avoid;
  /** @type {string[]} */
  const known = avoidCodes();
  return avoid.every((code, index) => typeof code === 'string' && known.includes(code) && avoid.indexOf(code) === index);
}

/**
 * Read a profile that may come from broken saved data, keeping what makes sense: a known base diet, and only the
 * avoid codes the editor offers (anything else could be neither shown, nor changed, nor told to the restaurant).
 * A value that is not a profile at all falls back to the plain vegetarian profile (蛋奶素, nothing avoided).
 * @param {unknown} value The profile to read.
 * @returns {Profile} A new profile with a known base diet and known avoid codes, each once, in the order of the options.
 */
function cleanProfile(value) {
  /** @type {unknown} */
  const chosen = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  /** @type {Record<string, unknown>} */
  const source = chosen && typeof chosen === 'object' && !Array.isArray(chosen) ? /** @type {Record<string, unknown>} */ (chosen) : {};
  /** @type {unknown[]} */
  const list = Array.isArray(source.avoid) ? source.avoid : [];
  return {
    base: typeof source.base === 'string' && Object.keys(BASE).includes(source.base) ? source.base : 'ovo-lacto',
    avoid: avoidCodes().filter((code) => list.includes(code)),
  };
}

/**
 * Read the saved profile safely: the state itself when it is usable (so the store's count cache works), a cleaned copy otherwise.
 * @returns {Profile} The saved profile.
 */
function savedProfile() {
  return isCleanProfile(state.profile) ? state.profile : cleanProfile(state.profile);
}

/**
 * Copy a profile into a new object so that it can be edited without touching the saved one.
 * @param {Profile | null | undefined} profile The profile to copy; the saved profile when missing.
 * @returns {Profile} A new profile with its own avoid list.
 */
function copyProfile(profile) {
  return cleanProfile(profile || savedProfile());
}

/**
 * Tell whether two profiles describe the same diet.
 * @param {Profile} a First profile.
 * @param {Profile} b Second profile.
 * @returns {boolean} True when base and avoid list match, whatever the order of the list.
 */
function sameProfile(a, b) {
  if (a.base !== b.base || a.avoid.length !== b.avoid.length) return false;
  return a.avoid.every((code) => b.avoid.includes(code));
}

/**
 * Add a code to an avoid list, or remove it when present, keeping the order of the options on screen.
 * @param {string[]} avoid The current avoid list.
 * @param {string} code The code to toggle; a code the editor does not offer is ignored.
 * @returns {string[]} A new list in the order of the options on screen.
 */
function toggleAvoid(avoid, code) {
  /** @type {string[]} */
  const next = avoid.includes(code) ? avoid.filter((item) => item !== code) : [...avoid, code];
  return avoidCodes().filter((item) => next.includes(item));
}

/**
 * Build one row of the base diet radio group.
 * @param {string} code Base diet code, a key of BASE.
 * @param {{label: string, hint: string}} info Label and hint of the option.
 * @param {boolean} checked Whether this option is the chosen one.
 * @returns {string} Markup of the row.
 */
function baseMarkup(code, info, checked) {
  return html`
    <label class="profile-row">
      <input class="profile-row__input" type="radio" name="profile-base" value="${code}"${checked ? raw(' checked') : ''}>
      <span class="profile-row__face">
        <span class="profile-row__dot" aria-hidden="true">${raw(icon('check', { size: 14 }))}</span>
        <span class="profile-row__label">${info.label}</span>
        <span class="profile-row__hint">${info.hint}</span>
      </span>
    </label>`;
}

/**
 * Build one toggle pill of the avoid list. A thing the base diet already rules out (honey under 纯素) shows as
 * included and cannot be toggled; paintPills() keeps that in step when the base diet changes.
 * @param {AvoidOption} option Code, label and hint of the thing to avoid.
 * @param {boolean} pressed Whether the draft avoids it.
 * @param {string} base The draft's base diet.
 * @returns {string} Markup of the pill.
 */
function avoidMarkup(option, pressed, base) {
  /** @type {boolean} */
  const covered = coveredByBase(base, option.code);
  return html`
    <button class="profile-pill" type="button" aria-pressed="${String(pressed || covered)}" aria-disabled="${String(covered)}" data-code="${option.code}">
      <span class="profile-pill__check" aria-hidden="true">${raw(icon('check', { size: 14 }))}</span>
      <span class="profile-pill__label">${option.label}</span>
      <span class="profile-pill__hint" data-hint="${option.hint}">${covered ? t('profile.covered', { base: BASE[base].label }) : option.hint}</span>
    </button>`;
}

/**
 * Bring every avoid pill in line with a draft: pressed when avoided or ruled out by the base diet, and a ruled-out one
 * marked as included and not toggleable.
 * @param {HTMLElement} card The editor.
 * @param {Profile} draft The profile being edited.
 * @returns {void}
 */
function paintPills(card, draft) {
  for (const pill of qsa('.profile-pill', card)) {
    /** @type {string} */
    const code = pill.dataset.code || '';
    /** @type {boolean} */
    const covered = coveredByBase(draft.base, code);
    pill.setAttribute('aria-pressed', String(covered || draft.avoid.includes(code)));
    pill.setAttribute('aria-disabled', String(covered));
    /** @type {HTMLElement | null} */
    const hint = qs('.profile-pill__hint', pill);
    if (hint) hint.textContent = covered ? t('profile.covered', { base: BASE[draft.base].label }) : hint.dataset.hint || '';
  }
}

/**
 * Build the whole editor.
 * @param {Profile} draft The draft the controls start from.
 * @returns {string} Markup for the overlay card.
 */
function editorMarkup(draft) {
  return html`
    <div class="overlay__head">
      <h2 class="title-l">${t('profile.title')}</h2>
      <button class="icon-btn icon-btn--soft" type="button" aria-label="${t('profile.closeNoSave')}" data-overlay-close>${raw(icon('close'))}</button>
    </div>
    <div class="overlay__body profile-body">
      <h3 class="profile-title" id="profile-base-title">${t('profile.base')}</h3>
      <div class="profile-rows" role="radiogroup" aria-labelledby="profile-base-title">
        ${Object.entries(BASE).map((entry) => raw(baseMarkup(entry[0], entry[1], draft.base === entry[0])))}
      </div>
      <div class="profile-title-row">
        <h3 class="profile-title" id="profile-avoid-title">${t('profile.avoid')}</h3>
        <p class="profile-count" data-avoid-count></p>
      </div>
      <div class="profile-pills" role="group" aria-labelledby="profile-avoid-title">
        ${AVOID_OPTIONS.map((option) => raw(avoidMarkup(option, draft.avoid.includes(option.code), draft.base)))}
      </div>
    </div>
    <div class="overlay__foot profile-foot">
      <button class="btn" type="button" data-profile-card>${t('profile.seeCard')}</button>
      <button class="btn btn--primary" type="button" data-profile-save>${t('profile.save')}</button>
    </div>`;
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
 * Fill the overlay card with the profile editor.
 * @param {HTMLElement} card The overlay card to fill.
 * @param {Record<string, unknown>} params Not used: the editor always starts from the saved profile.
 * @param {() => void} close Closes the overlay.
 * @returns {{label: string, onClose: () => void}} Dialog label and the callback that reports an unsaved draft and
 *   protects the page behind from the second tap of a double tap on the control that closed the editor.
 */
function profileOverlay(card, params, close) {
  /** @type {Profile} */
  let draft = copyProfile(savedProfile());
  /** @type {boolean} */
  let done = false;
  card.classList.add('profile-sheet');
  mount(card, editorMarkup(draft));
  /** @type {HTMLElement | null} */
  const count = qs('[data-avoid-count]', card);

  /**
   * Bring the avoid counter in line with the draft.
   * @returns {void}
   */
  function refresh() {
    /** @type {number} */
    const chosen = AVOID_OPTIONS.filter((option) => draft.avoid.includes(option.code) && !coveredByBase(draft.base, option.code)).length;
    if (count) count.textContent = chosen ? tn('profile.chosen', chosen) : t('profile.chosenNone');
  }

  on(card, 'change', '.profile-row__input', (_event, target) => {
    draft = { base: /** @type {HTMLInputElement} */ (target).value, avoid: draft.avoid };
    pop(target.nextElementSibling);
    paintPills(card, draft);
    refresh();
  });
  on(card, 'click', '.profile-pill', (_event, target) => {
    if (target.getAttribute('aria-disabled') === 'true') return;
    draft = { base: draft.base, avoid: toggleAvoid(draft.avoid, target.dataset.code || '') };
    paintPills(card, draft);
    if (draft.avoid.includes(target.dataset.code || '')) pop(target);
    else target.removeAttribute('data-pop');
    refresh();
  });
  on(card, 'click', '[data-profile-card]', () => openOverlay('card', { profile: copyProfile(draft) }));
  on(card, 'click', '[data-profile-save]', () => {
    done = true;
    set({ profile: copyProfile(draft), dietAsked: true });
    close();
    toast(t('profile.saved'));
  });
  refresh();
  /**
   * Say so when the editor closes with changes that were not saved.
   * @type {() => void}
   */
  const onClose = () => {
    if (!done && !sameProfile(draft, savedProfile())) toast(t('profile.notSaved'));
  };
  return { label: t('profile.title'), onClose };
}

/**
 * Split a note into sentences, for display only; French keeps a no-break space before : ; ? !.
 * @param {string} note The note written by cardNote().
 * @returns {string[]} One entry per sentence.
 */
function sentencesOf(note) {
  return note
    .replace(/([.\u3002])\s*/g, '$1\n')
    .split('\n')
    .filter(Boolean)
    .map((sentence) => sentence.replace(/ ([:;!?])/g, '\u00a0$1'));
}

/**
 * Build the diet card: full screen, the note in one language at a time with a FR / EN / 中文 switch.
 * @param {boolean} unsaved Whether the profile is a draft that differs from the saved one.
 * @returns {string} Markup for the overlay card; the note itself is filled by paintCard().
 */
function cardMarkup(unsaved) {
  return html`
    <div class="overlay__head dietcard-head">
      <h2 class="sr-only">${t('dock.card')}</h2>
      <div class="seg dietcard-lang" role="group" aria-label="${t('card.bigLang')}">
        ${CARD_LANGS.map((lang) => html`<button type="button" lang="${lang}" aria-pressed="false" data-card-lang="${lang}">${CARD_TABS[lang]}</button>`)}
      </div>
      <button class="icon-btn icon-btn--soft" type="button" aria-label="${t('a11y.close')}" data-overlay-close>${raw(icon('close'))}</button>
    </div>
    <div class="overlay__body dietcard-body">
      <div class="dietcard-note" data-card-note><p class="dietcard-note__text" data-card-text></p></div>
      ${unsaved ? html`<p class="dietcard-draft">${t('card.draft')}</p>` : ''}
    </div>`;
}

/** The short names on the language switch of the card. @type {Record<CardLang, string>} */
const CARD_TABS = { fr: 'FR', en: 'EN', zh: '中文' };

/**
 * Find the largest type size at which the note fits its screen without scrolling.
 * @param {HTMLElement} card The overlay card.
 * @returns {void}
 */
function fitNote(card) {
  /** @type {HTMLElement | null} */
  const body = qs('.dietcard-body', card);
  /** @type {HTMLElement | null} */
  const text = qs('[data-card-text]', card);
  if (!body || !text) return;
  /** @type {number} */
  let low = BIG_TYPE.min;
  /** @type {number} */
  let high = BIG_TYPE.max;
  for (/** @type {number} */ let round = 0; round < 8; round += 1) {
    /** @type {number} */
    const middle = (low + high) / 2;
    card.style.setProperty('--dietcard-fit', `${middle}px`);
    if (body.scrollHeight <= body.clientHeight && text.scrollWidth <= text.clientWidth) low = middle;
    else high = middle;
  }
  card.style.setProperty('--dietcard-fit', `${Math.floor(low)}px`);
}

/**
 * Ask the screen to stay on while the card is shown (the staff may read it for a while); nothing happens where the
 * browser has no screen wake lock.
 * @returns {Promise<{release: () => Promise<void>} | null>} The lock, or null.
 */
async function holdScreen() {
  /** @type {{request?: (type: string) => Promise<{release: () => Promise<void>}>} | undefined} */
  const wake = typeof navigator !== 'undefined' ? /** @type {any} */ (navigator).wakeLock : undefined;
  if (!wake || typeof wake.request !== 'function') return null;
  try {
    return await wake.request('screen');
  } catch (error) {
    return null;
  }
}

/**
 * Fill the overlay card with the diet card: full screen at once, in French first (the language of the staff in
 * Paris), switchable to English or Chinese. The screen is kept on while it is open.
 * @param {HTMLElement} card The overlay card to fill.
 * @param {Record<string, unknown>} params `profile`: the profile to explain; the saved profile by default.
 * @param {() => void} close Closes the overlay (not used here: the shared close button does it).
 * @returns {{label: string, variant: 'full', onClose: () => void}} Dialog label, shape and the cleanup callback.
 */
function cardOverlay(card, params, close) {
  /** @type {Profile} */
  const profile = params.profile ? cleanProfile(params.profile) : copyProfile(null);
  /** @type {CardLang} */
  let lang = 'fr';
  /** @type {boolean} */
  let open = true;
  /** @type {{release: () => Promise<void>} | null} */
  let lock = null;
  card.classList.add('dietcard', 'dietcard--big');
  mount(card, cardMarkup(!sameProfile(profile, savedProfile())));

  /**
   * Show the note in the chosen language and fit its type to the screen.
   * @returns {void}
   */
  function paintCard() {
    /** @type {HTMLElement | null} */
    const note = qs('[data-card-note]', card);
    /** @type {HTMLElement | null} */
    const text = qs('[data-card-text]', card);
    if (note) {
      note.setAttribute('lang', lang);
      note.setAttribute('aria-label', cardLangName(lang));
    }
    if (text) mount(text, html`${sentencesOf(cardNote(profile, lang)).map((sentence) => html`<span class="dietcard-note__line">${sentence} </span>`)}`);
    for (const button of qsa('[data-card-lang]', card)) button.setAttribute('aria-pressed', String(button.dataset.cardLang === lang));
    fitNote(card);
  }

  /** @type {ResizeObserver | null} */
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => fitNote(card)) : null;
  if (observer) observer.observe(card);
  on(card, 'click', '[data-card-lang]', (_event, target) => {
    lang = /** @type {CardLang} */ (CARD_LANGS.includes(/** @type {CardLang} */ (target.dataset.cardLang)) ? target.dataset.cardLang : 'fr');
    paintCard();
  });
  holdScreen().then((got) => {
    if (open) lock = got;
    else if (got) got.release().catch(() => {});
  });
  guardTaps();
  requestAnimationFrame(paintCard);
  paintCard();
  /**
   * Stop watching the card's size and let the screen sleep again when the card closes.
   * @type {() => void}
   */
  const onClose = () => {
    open = false;
    if (observer) observer.disconnect();
    if (lock) lock.release().catch(() => {});
    lock = null;
  };
  return { label: t('dock.card'), variant: 'full', onClose };
}

/**
 * Fill the overlay card with the first-visit sheet: four base diets and two toggles (不吃五辛, 不喝酒), a save button
 * and 跳过. Either way the sheet is not shown again; the diet stays editable in 我的.
 * @param {HTMLElement} card The overlay card to fill.
 * @param {Record<string, unknown>} _params Not used.
 * @param {() => void} close Closes the overlay.
 * @returns {{label: string, variant: 'sheet', onClose: () => void}} Dialog label, shape and the callback that marks the
 *   question as asked.
 */
function askOverlay(card, _params, close) {
  /** @type {Profile} */
  const draft = copyProfile(savedProfile());
  card.classList.add('profile-sheet', 'profile-ask');
  mount(card, html`
    <div class="overlay__head">
      <h2 class="title-l">${t('ask.title')}</h2>
    </div>
    <div class="overlay__body profile-body">
      <div class="profile-rows" role="radiogroup" aria-label="${t('profile.base')}">
        ${ASK_BASES.map((code) => raw(baseMarkup(code, BASE[code], draft.base === code)))}
      </div>
      <div class="profile-pills" role="group" aria-label="${t('profile.avoid')}">
        ${ASK_AVOIDS.map((code) => html`<button class="profile-pill" type="button" aria-pressed="${String(draft.avoid.includes(code))}" data-code="${code}"><span class="profile-pill__check" aria-hidden="true">${raw(icon('check', { size: 14 }))}</span><span class="profile-pill__label">${t(`ask.${code}`)}</span></button>`)}
      </div>
    </div>
    <div class="overlay__foot profile-foot">
      <button class="btn" type="button" data-ask-skip>${t('ask.skip')}</button>
      <button class="btn btn--primary" type="button" data-ask-save>${t('profile.save')}</button>
    </div>`);
  on(card, 'change', '.profile-row__input', (_event, target) => {
    draft.base = /** @type {HTMLInputElement} */ (target).value;
  });
  on(card, 'click', '.profile-pill', (_event, target) => {
    draft.avoid = toggleAvoid(draft.avoid, target.dataset.code || '');
    target.setAttribute('aria-pressed', String(draft.avoid.includes(target.dataset.code || '')));
  });
  on(card, 'click', '[data-ask-skip]', () => close());
  on(card, 'click', '[data-ask-save]', () => {
    set({ profile: copyProfile(draft) });
    close();
    toast(t('profile.saved'));
  });
  /**
   * Mark the question as asked, whichever way the sheet closes (save, 跳过, Esc, Back).
   * @type {() => void}
   */
  const onClose = () => {
    if (!state.dietAsked) set({ dietAsked: true });
  };
  return { label: t('ask.title'), variant: 'sheet', onClose };
}

/** The base diets the first-visit sheet offers. @type {string[]} */
const ASK_BASES = ['vegan', 'lacto', 'ovo-lacto', 'flex'];

/** The two things to avoid the first-visit sheet offers. @type {string[]} */
const ASK_AVOIDS = ['allium', 'alcohol'];

/**
 * Register the profile editor and the ordering card, and clean a profile restored from broken storage.
 * @returns {void}
 */
export function init() {
  if (!isCleanProfile(state.profile)) set({ profile: cleanProfile(state.profile) });
  registerOverlay('profile', profileOverlay);
  registerOverlay('card', cardOverlay);
  registerOverlay('ask-diet', askOverlay);
  if (!state.dietAsked) openOverlay('ask-diet');
}
