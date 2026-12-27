/**
 * 忌口档案 (the dietary profile editor) and 忌口卡 (the note shown to restaurant staff, in French and English).
 * The editor works on a draft copy of the profile and shows, next to the choices, how many venues may fit the
 * draft compared with the saved profile. Nothing changes until "保存忌口".
 */
import { data, state, set, mineKeeps } from '../store.js';
import { registerOverlay, openOverlay, toast, guardTaps } from '../shell.js';
import { BASE, AVOID_OPTIONS, FR_CLOSE, profileLine, profileFrench, coveredByBase } from '../labels.js';
import { icon } from '../icons.js';
import { t, tn } from '../i18n.js';
import { html, raw, mount, on, qs, qsa, reducedMotion } from '../dom.js';

/**
 * @typedef {import('../store.js').Profile} Profile
 * @typedef {{venues: number, venueTotal: number}} Reach
 * @typedef {{text: string, tone: 'same' | 'less' | 'more'}} Difference
 * @typedef {{code: string, label: string, hint: string}} AvoidOption
 */

/**
 * Smallest and largest type size, in pixels, that the enlarged card may use.
 * @type {{min: number, max: number}}
 */
const BIG_TYPE = { min: 22, max: 96 };

/**
 * The English sentence for each base diet; the counterpart of FR_BASE in labels.js.
 * @type {Record<string, string>}
 */
const EN_BASE = {
  vegan: "I am vegan: I don't eat meat, fish, eggs, dairy products or honey.",
  'ovo-lacto': "I am vegetarian: I don't eat meat or fish. I do eat eggs and dairy products.",
  lacto: "I am vegetarian: I don't eat meat, fish or eggs. I do eat dairy products.",
  ovo: "I am vegetarian: I don't eat meat, fish or dairy products. I do eat eggs.",
};

/**
 * The English sentence for each thing to avoid; the counterpart of FR_AVOID in labels.js.
 * @type {Record<string, string>}
 */
const EN_AVOID = {
  allium: "I don't eat garlic, onions, spring onions, shallots, leeks or chives.",
  alcohol: 'No alcohol, not even in cooking.',
  honey: 'No honey.',
  spicy: 'No chilli.',
  gluten: 'No gluten (wheat, barley, rye).',
  nuts: 'No tree nuts (walnuts, almonds, hazelnuts).',
  peanuts: 'No peanuts.',
  soy: 'No soy.',
  sesame: 'No sesame.',
  mustard: 'No mustard.',
  celery: 'No celery.',
};

/**
 * The request that closes the English side of the ordering card; the counterpart of FR_CLOSE in labels.js.
 * @type {string}
 */
const EN_CLOSE = 'Could you tell me which dishes I can eat? Thank you.';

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
 * Write the English note that explains a dietary profile to restaurant staff, sentence for sentence like profileFrench().
 * @param {Profile} profile The profile to explain.
 * @returns {string} One or more English sentences.
 */
function profileEnglish(profile) {
  /** @type {string[]} */
  const parts = [EN_BASE[profile.base] || EN_BASE['ovo-lacto']];
  for (const code of profile.avoid) {
    if (coveredByBase(profile.base, code)) continue;
    if (EN_AVOID[code]) parts.push(EN_AVOID[code]);
  }
  return parts.join(' ');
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
 * Count the venues whose diet tags may suit a dietary profile.
 * @param {Profile} profile The profile to measure.
 * @returns {Reach} The venues that may suit it, and all venues.
 */
function reachOf(profile) {
  /** @type {Reach} */
  const reach = { venues: 0, venueTotal: data.venues.length };
  for (const venue of data.venues) {
    if (mineKeeps(venue, profile)) reach.venues += 1;
  }
  return reach;
}

/**
 * Say in words how the reach of the draft differs from the reach of the saved profile.
 * @param {Reach} now Reach of the draft.
 * @param {Reach} saved Reach of the saved profile.
 * @returns {Difference} A short sentence such as "比现在少 12 家" and whether the change loses or gains choices.
 */
function differenceOf(now, saved) {
  /** @type {number} */
  const venues = now.venues - saved.venues;
  if (!venues) return { text: t('profile.diff.same'), tone: 'same' };
  /** @type {string} */
  const venueWord = venues > 0 ? 'more' : 'less';
  return { text: tn(`profile.diff.venues.${venueWord}`, Math.abs(venues)), tone: venues > 0 ? 'more' : 'less' };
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
 * Build the fixed parts of the live panel; paintLive() fills in the numbers.
 * @returns {string} Markup of the panel content.
 */
function liveMarkup() {
  return html`
    <p class="profile-live__lead">${t('profile.live.leadReal')}</p>
    <p class="profile-live__nums">
      <span class="profile-live__num"><b class="profile-live__big" data-live-venues></b><span class="profile-live__of"> / <span data-live-venue-total></span> ${t('profile.live.venues')}</span></span>
    </p><p class="profile-live__note small">${t('profile.live.noteReal')}</p>
    <div class="profile-live__bar" aria-hidden="true">
      <span class="profile-live__fill" data-live-fill></span>
      <span class="profile-live__mark" data-live-mark></span>
    </div>
    <p class="profile-live__diff"><span data-live-diff></span><span class="profile-live__legend" aria-hidden="true" data-live-legend></span></p>`;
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
    <div class="profile-live" role="status" aria-live="polite" aria-atomic="true" data-live></div>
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
 * Write a number into the live panel and let it pop when it changed.
 * @param {HTMLElement | null} node The element that shows the number.
 * @param {number} value The number to show.
 * @returns {void}
 */
function setNumber(node, value) {
  if (!node) return;
  /** @type {string} */
  const text = String(value);
  if (node.textContent === text) return;
  /** @type {boolean} */
  const first = node.textContent === '';
  node.textContent = text;
  if (!first) pop(node);
}

/**
 * Show the reach of the draft in the live panel, next to the reach of the saved profile.
 * @param {HTMLElement} panel The live panel element.
 * @param {Reach} now Reach of the draft.
 * @param {Reach} saved Reach of the saved profile.
 * @returns {void}
 */
function paintLive(panel, now, saved) {
  if (!now.venueTotal) {
    mount(panel, html`<p class="profile-live__lead">${t('profile.live.noData')}</p>`);
    return;
  }
  if (!qs('[data-live-venues]', panel)) mount(panel, liveMarkup());
  /** @type {Difference} */
  const difference = differenceOf(now, saved);
  /** @type {Record<string, HTMLElement | null>} */
  const parts = {
    venueTotal: qs('[data-live-venue-total]', panel),
    fill: qs('[data-live-fill]', panel),
    mark: qs('[data-live-mark]', panel),
    diff: qs('[data-live-diff]', panel),
    legend: qs('[data-live-legend]', panel),
  };
  setNumber(qs('[data-live-venues]', panel), now.venues);
  if (parts.venueTotal) parts.venueTotal.textContent = String(now.venueTotal);
  if (parts.fill) parts.fill.style.width = `${((100 * now.venues) / now.venueTotal).toFixed(2)}%`;
  if (parts.mark) parts.mark.style.left = `${((100 * saved.venues) / now.venueTotal).toFixed(2)}%`;
  if (parts.diff) {
    parts.diff.textContent = difference.text;
    parts.diff.dataset.tone = difference.tone;
  }
  if (parts.legend) parts.legend.textContent = now.venues === saved.venues ? '' : t('profile.live.legend');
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
  /** @type {Reach} */
  const saved = reachOf(savedProfile());
  card.classList.add('profile-sheet');
  mount(card, editorMarkup(draft));
  /** @type {HTMLElement | null} */
  const panel = qs('[data-live]', card);
  /** @type {HTMLElement | null} */
  const count = qs('[data-avoid-count]', card);

  /**
   * Bring the live panel and the avoid counter in line with the draft.
   * @returns {void}
   */
  function refresh() {
    /** @type {number} */
    const chosen = AVOID_OPTIONS.filter((option) => draft.avoid.includes(option.code) && !coveredByBase(draft.base, option.code)).length;
    if (panel) paintLive(panel, reachOf(draft), saved);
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
    /** @type {Reach} */
    const reach = reachOf(draft);
    done = true;
    set({ profile: copyProfile(draft) });
    close();
    toast(reach.venueTotal ? t('profile.savedReal', { n: reach.venues, total: reach.venueTotal }) : t('profile.saved'));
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
 * Split a note into sentences and keep each French colon on the line of the word before it.
 * @param {string} note The note written by profileFrench() or profileEnglish().
 * @returns {string[]} One entry per sentence, for display only.
 */
function sentencesOf(note) {
  return note
    .replace(/\.\s+/g, '.\n')
    .split('\n')
    .filter(Boolean)
    .map((sentence) => sentence.replace(/ ([:;!?])/g, '\u00a0$1'));
}

/**
 * Build one language block of the ordering card.
 * @param {'fr' | 'en'} lang Language of the note.
 * @param {string} name Name of the language as staff would read it, such as "Français".
 * @param {string} note The note itself.
 * @returns {string} Markup of the block.
 */
function noteMarkup(lang, name, note) {
  return html`
    <div class="dietcard-note dietcard-note--${lang}" lang="${lang}" data-card-note="${lang}">
      <p class="dietcard-note__lang dietcard-only-small">${name}</p>
      <p class="dietcard-note__text" data-card-text>${sentencesOf(note).map((sentence) => raw(html`<span class="dietcard-note__line">${sentence} </span>`))}</p>
    </div>`;
}

/**
 * Build the ordering card.
 * @param {Profile} profile The profile the card explains.
 * @param {{fr: string, en: string}} notes The French and English notes, exactly as they will be copied.
 * @param {boolean} unsaved Whether the profile is a draft that differs from the saved one.
 * @returns {string} Markup for the overlay card.
 */
function cardMarkup(profile, notes, unsaved) {
  return html`
    <div class="overlay__head dietcard-head">
      <h2 class="title-l dietcard-title">${t('dock.card')}</h2>
      <button class="btn dietcard-only-big" type="button" data-card-small>${raw(icon('back', { size: 16 }))}${t('card.small')}</button>
      <div class="seg dietcard-lang dietcard-only-big" role="group" aria-label="${t('card.bigLang')}">
        <button type="button" lang="fr" aria-pressed="true" data-card-lang="fr">Français</button>
        <button type="button" lang="en" aria-pressed="false" data-card-lang="en">English</button>
      </div>
      <button class="icon-btn icon-btn--soft" type="button" aria-label="${t('a11y.close')}" data-overlay-close>${raw(icon('close'))}</button>
    </div>
    <div class="overlay__body dietcard-body">
      <p class="muted dietcard-only-small dietcard-lead">${t('card.lead')}</p>
      ${unsaved ? raw(html`<p class="dietcard-draft dietcard-only-small">${t('card.draft')}</p>`) : ''}
      ${raw(noteMarkup('fr', 'Français', notes.fr))}
      ${raw(noteMarkup('en', 'English', notes.en))}
      <p class="dietcard-zh dietcard-only-small"><span class="dietcard-zh__label">${t('card.says')}</span>${profileLine(profile)}</p>
    </div>
    <div class="overlay__foot dietcard-foot dietcard-only-small">
      <button class="btn" type="button" data-card-copy>${t('card.copy')}</button>
      <button class="btn btn--primary" type="button" aria-pressed="false" data-card-big>${t('card.big')}</button>
    </div>`;
}

/**
 * Write a text to the clipboard. Call it directly inside a click handler.
 * @param {string} text The text to copy.
 * @returns {Promise<boolean>} Resolves to true when the browser accepted the text, false when it refused.
 */
function copyText(text) {
  try {
    return navigator.clipboard.writeText(text).then(() => true, () => false);
  } catch {
    return Promise.resolve(false);
  }
}

/**
 * Select the text from the start of one element to the end of another so that the user can copy it by hand.
 * @param {HTMLElement | null} first The element where the selection starts.
 * @param {HTMLElement | null} last The element where the selection ends.
 * @returns {void}
 */
function selectText(first, last) {
  /** @type {Selection | null} */
  const selection = window.getSelection();
  if (!first || !last || !selection) return;
  /** @type {Range} */
  const range = document.createRange();
  range.setStartBefore(first);
  range.setEndAfter(last);
  selection.removeAllRanges();
  selection.addRange(range);
}

/**
 * Find the largest type size at which the enlarged note fits its screen without scrolling.
 * @param {HTMLElement} card The overlay card in enlarged mode.
 * @returns {void}
 */
function fitNote(card) {
  /** @type {HTMLElement | null} */
  const body = qs('.dietcard-body', card);
  /** @type {HTMLElement | null} */
  const text = qs('.dietcard-note:not([hidden]) [data-card-text]', card);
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
 * Fill the overlay card with the ordering card.
 * @param {HTMLElement} card The overlay card to fill.
 * @param {Record<string, unknown>} params `profile`: the profile to explain; the saved profile by default.
 * @param {() => void} close Closes the overlay (not used here: the shared close button does it).
 * @returns {{label: string, onClose: () => void}} Dialog label and the cleanup callback.
 */
function cardOverlay(card, params, close) {
  /** @type {Profile} */
  const profile = params.profile ? cleanProfile(params.profile) : copyProfile(null);
  /** @type {{fr: string, en: string}} */
  const notes = { fr: `${profileFrench(profile)} ${FR_CLOSE}`, en: `${profileEnglish(profile)} ${EN_CLOSE}` };
  /** @type {boolean} */
  let big = false;
  /** @type {'fr' | 'en'} */
  let lang = 'fr';
  card.classList.add('dietcard');
  mount(card, cardMarkup(profile, notes, !sameProfile(profile, savedProfile())));
  /** @type {HTMLElement | null} */
  const bigButton = qs('[data-card-big]', card);
  /** @type {HTMLElement | null} */
  const smallButton = qs('[data-card-small]', card);

  /**
   * Show both notes in the normal card, or only the chosen language in the enlarged view.
   * @returns {void}
   */
  function paintNotes() {
    for (const note of qsa('[data-card-note]', card)) note.hidden = big && note.dataset.cardNote !== lang;
    for (const button of qsa('[data-card-lang]', card)) button.setAttribute('aria-pressed', String(button.dataset.cardLang === lang));
    if (big) fitNote(card);
    else card.style.removeProperty('--dietcard-fit');
  }

  /**
   * Switch between the normal card and the full-screen, very large type view.
   * @param {boolean} next True for the enlarged view.
   * @returns {void}
   */
  function setBig(next) {
    big = next;
    card.classList.toggle('dietcard--big', big);
    guardTaps();
    if (bigButton) bigButton.setAttribute('aria-pressed', String(big));
    paintNotes();
    /** @type {HTMLElement | null} */
    const target = big ? smallButton : bigButton;
    if (target) target.focus({ preventScroll: true });
  }

  /** @type {ResizeObserver | null} */
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
    if (big) fitNote(card);
  }) : null;
  if (observer) observer.observe(card);
  on(card, 'click', '[data-card-big]', () => setBig(true));
  on(card, 'click', '[data-card-small]', () => setBig(false));
  on(card, 'click', '[data-card-lang]', (_event, target) => {
    lang = target.dataset.cardLang === 'en' ? 'en' : 'fr';
    paintNotes();
  });
  on(card, 'click', '[data-card-copy]', () => {
    copyText(`${notes.fr}\n\n${notes.en}`).then((copied) => {
      if (copied) {
        toast(t('card.copied'));
        return;
      }
      selectText(qs('[data-card-note="fr"] [data-card-text]', card), qs('[data-card-note="en"] [data-card-text]', card));
      toast(t('card.copyFailed'));
    });
  });
  /**
   * Stop watching the card's size when it closes.
   * @type {() => void}
   */
  const onClose = () => {
    if (observer) observer.disconnect();
  };
  return { label: t('dock.card'), onClose };
}

/**
 * Register the profile editor and the ordering card, and clean a profile restored from broken storage.
 * @returns {void}
 */
export function init() {
  if (!isCleanProfile(state.profile)) set({ profile: cleanProfile(state.profile) });
  registerOverlay('profile', profileOverlay);
  registerOverlay('card', cardOverlay);
}
