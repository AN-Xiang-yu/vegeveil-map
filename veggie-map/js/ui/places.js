/**
 * The screens of the user's saved places (js/places.js): the sheet that adds a marker dropped on the map (a long
 * press, a right click or 添加标记) or saves a venue into a list, the card of a marker (name, note, list, 路线, 编辑,
 * 删除), the 只看：<list> chip on the map, and the pieces 我的 shows (the lists with their counts and places, and the
 * JSON backup in 设置与关于). Everything stays on this device.
 */
import { data, state, set, venueOf, subscribe } from '../store.js';
import { registerOverlay, openOverlay, showVenue, hideVenue, toast, go } from '../shell.js';
import { t, tn } from '../i18n.js';
import { icon } from '../icons.js';
import { html, raw, mount, on, qs } from '../dom.js';
import { straightMeters } from '../nav.js';
import {
  loadPlaces, places, updatePlaces, watchPlaces, addPlace, editPlace, removePlace, addList, removeList, showOnly,
  placeOfVenue, listCounts, placesIn, exportPlaces, importPlaces, BUILTIN_LISTS, NAME_LIMIT, NOTE_LIMIT, LIST_NAME_LIMIT,
} from '../places.js';
import { listIcon } from '../map-places.js';

/**
 * @typedef {import('../places.js').Place} Place
 * @typedef {import('../places.js').PlaceList} PlaceList
 * @typedef {import('../places.js').Places} Places
 * @typedef {import('../store.js').Venue} Venue
 * @typedef {{mode: 'new', lon: number, lat: number} | {mode: 'venue', venueId: string} | {mode: 'edit', id: string}
 *   | {mode: 'view', id: string}} PlaceParams What the place sheet shows.
 */

/** A venue this close to a dropped marker lends it its name, in metres. @type {number} */
export const NEAR_METERS = 30;
/** The value of the list choice that makes a new list. @type {string} */
const NEW_LIST = '__new';

/**
 * Give the shown name of a list: the built-in lists in the interface language, the others as the user named them.
 * @param {PlaceList | undefined} list The list.
 * @returns {string} The name.
 */
export function listName(list) {
  if (!list) return '';
  return BUILTIN_LISTS.some((item) => item.id === list.id) ? t(`places.list.${list.id}`) : list.name;
}

/**
 * Find a list of the live model by id.
 * @param {string} id The list's id.
 * @returns {PlaceList | undefined} The list.
 */
function listOf(id) {
  return places().lists.find((list) => list.id === id);
}

/**
 * Find a place of the live model by id.
 * @param {string} id The place's id.
 * @returns {Place | null} The place.
 */
function placeOf(id) {
  return places().places.find((place) => place.id === id) || null;
}

/**
 * Give the name a place shows: its own, or its venue's.
 * @param {Place} place The place.
 * @returns {string} The name; the generic 我的标记 when it has none.
 */
export function placeName(place) {
  /** @type {Venue | null} */
  const venue = place.venueId ? venueOf(place.venueId) : null;
  return place.name || (venue ? venue.name : '') || t('places.mark');
}

/**
 * Give where a place is: its venue's position when the venue is known (venues can move), else its own.
 * @param {Place} place The place.
 * @returns {{lon: number, lat: number} | null} The position, or null for a gone venue.
 */
function spotOf(place) {
  /** @type {Venue | null} */
  const venue = place.venueId ? venueOf(place.venueId) : null;
  if (venue && Number.isFinite(venue.lon) && Number.isFinite(venue.lat)) return { lon: venue.lon, lat: venue.lat };
  return place.lon !== null && place.lat !== null ? { lon: place.lon, lat: place.lat } : null;
}

/**
 * Find the nearest real venue within NEAR_METERS of a point, whose name a dropped marker takes.
 * @param {{lon: number, lat: number}} spot The point.
 * @returns {Venue | null} The venue, or null when none is that close.
 */
export function nearestVenue(spot) {
  /** @type {Venue | null} */
  let best = null;
  /** @type {number} */
  let bestMeters = NEAR_METERS;
  for (const venue of data.venues) {
    if (!Number.isFinite(venue.lon) || !Number.isFinite(venue.lat) || Math.abs(venue.lat - spot.lat) > 0.001) continue;
    /** @type {number} */
    const meters = straightMeters(spot, { lon: venue.lon, lat: venue.lat });
    if (meters <= bestMeters) {
      bestMeters = meters;
      best = venue;
    }
  }
  return best;
}

/**
 * Build the list choice of the sheet: one chip per list in its colour, then 新列表… with its name field.
 * @param {string} chosen The id of the chosen list.
 * @returns {string} Markup.
 */
function listChoiceMarkup(chosen) {
  return html`
    <fieldset class="trust-form__group place-lists">
      <legend class="trust-form__label">${t('places.list')}</legend>
      <div class="place-lists__chips">
        ${places().lists.map((list) => html`
          <label class="place-chip" style="--list:${list.color}">
            <input type="radio" name="place-list" value="${list.id}"${list.id === chosen ? raw(' checked') : ''} data-place="list">
            <span class="place-chip__face">${raw(icon(listIcon(list.id), { size: 16 }))}<span>${listName(list)}</span></span>
          </label>`)}
        <label class="place-chip place-chip--new">
          <input type="radio" name="place-list" value="${NEW_LIST}" data-place="list">
          <span class="place-chip__face">${raw(icon('plus', { size: 16 }))}<span>${t('places.list.new')}</span></span>
        </label>
      </div>
      <input class="field trust-form__input place-newlist" type="text" maxlength="${LIST_NAME_LIMIT}" aria-label="${t('places.list.newName')}" placeholder="${t('places.list.newName')}" data-place="newlist" hidden>
    </fieldset>`;
}

/**
 * Build the sheet that adds a marker, saves a venue or edits a saved place.
 * @param {PlaceParams} params What to show.
 * @returns {{markup: string, label: string}} The markup and the dialog's label.
 */
function formMarkup(params) {
  /** @type {Place | null} */
  const place = params.mode === 'edit' ? placeOf(params.id) : params.mode === 'venue' ? placeOfVenue(places(), params.venueId) : null;
  /** @type {Venue | null} */
  const venue = params.mode === 'venue' ? venueOf(params.venueId) : null;
  /** @type {Venue | null} */
  const near = params.mode === 'new' ? nearestVenue(params) : null;
  /** @type {string} */
  const title = params.mode === 'new' ? t('places.new.title') : params.mode === 'venue' ? t('places.venue.title') : t('places.edit.title');
  /** @type {string} */
  const name = place ? placeName(place) : venue ? venue.name : near ? near.name : '';
  /** @type {string} */
  const chosen = place ? place.list : 'want';
  /** @type {boolean} */
  const nameFixed = params.mode === 'venue';
  return {
    label: title,
    markup: html`
      <div class="overlay__head">
        <div class="grow">
          <h2 class="title-l">${title}</h2>
          ${nameFixed ? html`<p class="small muted truncate">${name}</p>` : ''}
        </div>
        <button class="icon-btn icon-btn--soft" type="button" aria-label="${t('a11y.close')}" data-overlay-close>${raw(icon('close'))}</button>
      </div>
      <div class="overlay__body trust-form place-form">
        ${nameFixed ? '' : html`<div class="trust-form__group">
          <label class="trust-form__label" for="place-name">${t('places.name')}</label>
          <input class="field trust-form__input" id="place-name" type="text" maxlength="${NAME_LIMIT}" value="${name}" placeholder="${t('places.name.placeholder')}" autocomplete="off" data-place="name"${near ? raw(` data-near="${near.id}"`) : ''}>
          ${near ? html`<p class="trust-fine place-near">${t('places.near', { name: near.name })}</p>` : ''}
        </div>`}
        <div class="trust-form__group">
          <label class="trust-form__label" for="place-note">${t('places.note')}<span class="trust-form__opt">${t('places.optional')}</span></label>
          <textarea class="field trust-form__input" id="place-note" rows="2" maxlength="${NOTE_LIMIT}" placeholder="${t('places.note.placeholder')}" data-place="note">${place ? place.note : ''}</textarea>
        </div>
        ${raw(listChoiceMarkup(chosen))}
      </div>
      <div class="overlay__foot place-foot">
        <p class="trust-form__error" role="alert" data-part="place-error" hidden></p>
        <div class="place-foot__row">
          <button class="btn btn--primary grow" type="button" data-place="save">${t('places.save')}</button>
          ${params.mode === 'venue' && place ? html`<button class="btn" type="button" data-place="remove">${t('places.remove')}</button>`
    : html`<button class="btn" type="button" data-overlay-close>${t('places.cancel')}</button>`}
        </div>
      </div>`,
  };
}

/**
 * Read the list the sheet chose, making the new list when 新列表… is chosen.
 * @param {HTMLElement} card The sheet.
 * @returns {string | null} The list's id, or null when the new list has no name or cannot be made (the sheet then
 *   says so).
 */
function chosenList(card) {
  /** @type {HTMLInputElement | null} */
  const picked = /** @type {HTMLInputElement | null} */ (card.querySelector('[data-place="list"]:checked'));
  /** @type {string} */
  const value = picked ? picked.value : 'want';
  if (value !== NEW_LIST) return value;
  /** @type {HTMLInputElement | null} */
  const field = /** @type {HTMLInputElement | null} */ (qs('[data-place="newlist"]', card));
  /** @type {{model: Places, list: PlaceList | null}} */
  const made = addList(places(), field ? field.value : '', (id) => listName(listOf(id)));
  if (!made.list) {
    showError(card, field && field.value.trim() ? t('places.error.full') : t('places.error.list'), field);
    return null;
  }
  updatePlaces(() => made.model);
  return made.list.id;
}

/**
 * Show a problem of the sheet under its fields and put the focus where it can be fixed.
 * @param {HTMLElement} card The sheet.
 * @param {string} message What is wrong.
 * @param {HTMLElement | null} field The field to focus.
 * @returns {void}
 */
function showError(card, message, field) {
  /** @type {HTMLElement | null} */
  const error = qs('[data-part="place-error"]', card);
  if (error) {
    error.textContent = message;
    error.hidden = false;
  }
  if (field) field.focus();
}

/**
 * Save what the sheet holds: a new marker, a venue into a list, or the changes of a saved place.
 * @param {HTMLElement} card The sheet.
 * @param {PlaceParams} params What the sheet shows.
 * @param {() => void} close Closes the sheet.
 * @returns {void}
 */
function saveForm(card, params, close) {
  /** @type {HTMLInputElement | null} */
  const nameField = /** @type {HTMLInputElement | null} */ (qs('[data-place="name"]', card));
  /** @type {HTMLTextAreaElement | null} */
  const noteField = /** @type {HTMLTextAreaElement | null} */ (qs('[data-place="note"]', card));
  /** @type {string} */
  const name = nameField ? nameField.value.trim() : '';
  if (nameField && !name) {
    showError(card, t('places.error.name'), nameField);
    return;
  }
  /** @type {string | null} */
  const list = chosenList(card);
  if (!list) return;
  /** @type {string} */
  const note = noteField ? noteField.value : '';
  /** @type {Place | null} */
  const existing = params.mode === 'edit' ? placeOf(params.id) : params.mode === 'venue' ? placeOfVenue(places(), params.venueId) : null;
  if (existing) {
    updatePlaces((model) => editPlace(model, existing.id, nameField ? { name, note, list } : { note, list }));
  } else if (params.mode === 'venue') {
    /** @type {Venue | null} */
    const venue = venueOf(params.venueId);
    if (!venue) return;
    /** @type {{model: Places, place: Place | null}} */
    const added = addPlace(places(), { name: venue.name, note, list, lon: venue.lon, lat: venue.lat, venueId: venue.id });
    if (!added.place) {
      showError(card, t('places.error.full'), null);
      return;
    }
    updatePlaces(() => added.model);
  } else if (params.mode === 'new') {
    /** @type {Venue | null} */
    const near = nameField && nameField.dataset.near ? venueOf(nameField.dataset.near) : null;
    /* a marker that keeps the name of the venue it was dropped on is that venue saved */
    /** @type {boolean} */
    const isVenue = Boolean(near && near.name === name && !placeOfVenue(places(), near.id));
    /** @type {{model: Places, place: Place | null}} */
    const added = addPlace(places(), isVenue && near
      ? { name, note, list, lon: near.lon, lat: near.lat, venueId: near.id }
      : { name, note, list, lon: params.lon, lat: params.lat });
    if (!added.place) {
      showError(card, t('places.error.full'), null);
      return;
    }
    updatePlaces(() => added.model);
  }
  close();
  toast(t('places.saved', { list: listName(listOf(list)) }));
}

/**
 * Build the address that opens the way to a marker in the phone's maps app (geo: in the Android app) or on
 * OpenStreetMap in a browser. Nothing is sent until the user taps it.
 * @param {{lon: number, lat: number}} spot The place.
 * @param {string} name Its name.
 * @returns {string} The address.
 */
export function routeLink(spot, name) {
  /** @type {string} */
  const lat = spot.lat.toFixed(6);
  /** @type {string} */
  const lon = spot.lon.toFixed(6);
  /** @type {{Capacitor?: {isNativePlatform?: () => boolean}}} */
  const host = /** @type {any} */ (globalThis);
  if (host.Capacitor && host.Capacitor.isNativePlatform && host.Capacitor.isNativePlatform()) return `geo:${lat},${lon}?q=${lat},${lon}(${encodeURIComponent(name)})`;
  return `https://www.openstreetmap.org/directions?engine=fossgis_osrm_foot&route=%3B${lat}%2C${lon}`;
}

/**
 * Build the card of a saved place: its name, list and note, and 路线, 编辑, 删除 (with an inline confirm step).
 * @param {Place} place The place.
 * @param {boolean} confirming Whether the delete step is asking to confirm.
 * @returns {string} Markup.
 */
function cardMarkup(place, confirming) {
  /** @type {PlaceList | undefined} */
  const list = listOf(place.list);
  /** @type {string} */
  const name = placeName(place);
  /** @type {{lon: number, lat: number} | null} */
  const spot = spotOf(place);
  /** @type {Venue | null} */
  const venue = place.venueId ? venueOf(place.venueId) : null;
  return html`
    <div class="overlay__head">
      <div class="grow">
        <h2 class="title-l place-card__name">${name}</h2>
        <p class="place-card__list" style="--list:${list ? list.color : '#56657a'}">${raw(icon(listIcon(place.list), { size: 14 }))}<span>${t('places.inList', { list: listName(list) })}</span></p>
      </div>
      <button class="icon-btn icon-btn--soft" type="button" aria-label="${t('a11y.close')}" data-overlay-close>${raw(icon('close'))}</button>
    </div>
    <div class="overlay__body place-card">
      ${place.note ? html`<p class="place-card__note">${place.note}</p>` : ''}
      ${place.venueId && !venue ? html`<p class="trust-fine">${t('me.goneReal')}</p>` : ''}
      ${confirming ? html`
        <div class="me-confirm" role="group" aria-label="${t('places.delete.q')}">
          <p class="strong">${t('places.delete.q')}</p>
          <div class="me-acts">
            <button class="btn btn--ink" type="button" data-place="delete-yes">${t('places.delete.confirm')}</button>
            <button class="btn" type="button" data-place="delete-no">${t('places.cancel')}</button>
          </div>
        </div>` : html`
        <div class="place-card__acts">
          ${venue ? html`<button class="btn btn--primary" type="button" data-place="venue">${raw(icon('store', { size: 18 }))}<span>${t('places.openVenue')}</span></button>`
    : spot ? html`<a class="btn btn--primary" href="${routeLink(spot, name)}" target="_blank" rel="noopener" data-place="route" title="${t('places.route.out', { name })}">${raw(icon('route', { size: 18 }))}<span>${t('places.route')}</span><span class="sr-only">${t('places.route.out', { name })}</span></a>` : ''}
          <button class="btn" type="button" data-place="edit">${raw(icon('edit', { size: 18 }))}<span>${t('places.edit')}</span></button>
          <button class="btn" type="button" data-place="delete">${raw(icon('close', { size: 18 }))}<span>${t('places.delete')}</span></button>
        </div>`}
    </div>`;
}

/**
 * Fill the place sheet: the card of a saved place, or the form that adds or edits one.
 * @param {HTMLElement} card The dialog card.
 * @param {Record<string, any>} given The overlay's parameters (PlaceParams).
 * @param {() => void} close Closes the dialog.
 * @returns {import('../shell.js').OverlayInfo | void} The dialog's label and variant.
 */
function placeOverlay(card, given, close) {
  /** @type {PlaceParams} */
  const params = /** @type {PlaceParams} */ (given);
  card.classList.add('trust-card', 'place-sheet');
  if (params.mode === 'view') {
    /** @type {Place | null} */
    const place = placeOf(params.id);
    if (!place) {
      close();
      return;
    }
    /**
     * Draw the card, with or without the delete step asking to confirm.
     * @type {(confirming: boolean) => void}
     */
    const draw = (confirming) => mount(card, cardMarkup(place, confirming));
    draw(false);
    on(card, 'click', '[data-place]', (_event, target) => {
      /** @type {string} */
      const act = target.dataset.place || '';
      if (act === 'venue') {
        close();
        showVenue(place.venueId);
      } else if (act === 'edit') {
        close();
        openOverlay('place', { mode: 'edit', id: place.id });
      } else if (act === 'delete') {
        draw(true);
        /** @type {HTMLElement | null} */
        const yes = qs('[data-place="delete-yes"]', card);
        if (yes) yes.focus();
      } else if (act === 'delete-no') {
        draw(false);
        /** @type {HTMLElement | null} */
        const back = qs('[data-place="delete"]', card);
        if (back) back.focus();
      } else if (act === 'delete-yes') {
        updatePlaces((model) => removePlace(model, place.id));
        close();
        toast(t('places.deleted'));
      }
    });
    return { label: placeName(place), variant: 'sheet' };
  }
  /** @type {{markup: string, label: string}} */
  const form = formMarkup(params);
  mount(card, form.markup);
  if (params.mode === 'new') document.dispatchEvent(new CustomEvent('vm:place-draft', { detail: { lon: params.lon, lat: params.lat, name: '' } }));
  on(card, 'change', '[data-place="list"]', () => {
    /** @type {HTMLInputElement | null} */
    const field = /** @type {HTMLInputElement | null} */ (qs('[data-place="newlist"]', card));
    /** @type {HTMLInputElement | null} */
    const picked = /** @type {HTMLInputElement | null} */ (card.querySelector('[data-place="list"]:checked'));
    if (!field) return;
    field.hidden = !picked || picked.value !== NEW_LIST;
    if (!field.hidden) field.focus();
  });
  on(card, 'click', '[data-place="save"]', () => saveForm(card, params, close));
  on(card, 'click', '[data-place="remove"]', () => {
    /** @type {Place | null} */
    const place = params.mode === 'venue' ? placeOfVenue(places(), params.venueId) : null;
    if (place) updatePlaces((model) => removePlace(model, place.id));
    close();
    toast(t('places.removed'));
  });
  on(card, 'keydown', 'input[type="text"]', (event) => {
    if (/** @type {KeyboardEvent} */ (event).key === 'Enter') {
      event.preventDefault();
      saveForm(card, params, close);
    }
  });
  return {
    label: form.label,
    variant: 'sheet',
    onClose: () => document.dispatchEvent(new CustomEvent('vm:place-draft', { detail: null })),
  };
}

/**
 * Open the sheet that saves a venue into a list (the 保存 button of a venue page).
 * @param {string} venueId The venue's id.
 * @returns {void}
 */
export function saveVenue(venueId) {
  openOverlay('place', { mode: 'venue', venueId });
}

/**
 * Say whether a venue is saved and in which list, for its 保存 button.
 * @param {string} venueId The venue's id.
 * @returns {{saved: boolean, label: string}} Whether it is saved, and the button's words.
 */
export function venueSaveState(venueId) {
  /** @type {Place | null} */
  const place = placeOfVenue(places(), venueId);
  if (!place) return { saved: false, label: t('venue.save') };
  return { saved: true, label: t('venue.savedIn', { list: listName(listOf(place.list)) }) };
}

/* ---------- 我的 ---------- */

/**
 * Build the 我的列表 block of 我的: one row per list with its colour, name and count; the open list shows its places
 * (each opens the venue, or the marker on the map), 在地图上只看这个列表, and for a list the user named, 删除这个列表.
 * @param {string} openList The id of the open list, or ''.
 * @param {(text: string) => string} title Builds the block's heading (the heading 我的 uses everywhere).
 * @returns {string} Markup of the block.
 */
export function listsMarkup(openList, title) {
  /** @type {Places} */
  const model = places();
  /** @type {Record<string, number>} */
  const counts = listCounts(model);
  return html`
    ${raw(title(model.places.length ? `${t('me.places')} · ${model.places.length}` : t('me.places')))}
    <ul class="me-list place-lists-me">
      ${model.lists.map((list) => {
    /** @type {boolean} */
    const open = list.id === openList;
    return html`
        <li class="place-list" style="--list:${list.color}">
          <button class="me-row__main place-list__head" type="button" aria-expanded="${String(open)}" aria-controls="place-list-${list.id}" data-me-act="list" data-id="${list.id}" data-focus="list-${list.id}">
            <span class="place-list__mark" aria-hidden="true">${raw(icon(listIcon(list.id), { size: 16 }))}</span>
            <span class="place-list__name">${listName(list)}</span>
            <span class="place-list__count">${tn('me.places.count', counts[list.id] || 0)}</span>
            <span class="place-list__go" aria-hidden="true">${raw(icon(open ? 'up' : 'down', { size: 16 }))}</span>
          </button>
          <div class="place-list__body" id="place-list-${list.id}"${open ? '' : raw(' hidden')}>
            ${open ? raw(listBodyMarkup(model, list)) : ''}
          </div>
        </li>`;
  })}
    </ul>
    <p class="me-foot">${t('me.places.hint')}</p>`;
}

/**
 * Build the inside of an open list: its places, the switch that shows it alone on the map, and its delete button.
 * @param {Places} model The saved places.
 * @param {PlaceList} list The list.
 * @returns {string} Markup.
 */
function listBodyMarkup(model, list) {
  /** @type {Place[]} */
  const items = placesIn(model, list.id);
  /** @type {boolean} */
  const custom = !BUILTIN_LISTS.some((item) => item.id === list.id);
  return html`
    ${items.length ? html`<ul class="place-items">${items.map((place) => html`
      <li><button class="place-item" type="button" data-me-act="place" data-id="${place.id}" data-focus="place-${place.id}">
        <span class="place-item__name">${placeName(place)}</span>
        ${place.note ? html`<span class="place-item__note">${place.note}</span>` : ''}
      </button></li>`)}</ul>` : html`<p class="me-empty">${t('me.places.empty')}</p>`}
    <label class="place-only">
      <input type="checkbox" data-me-only="${list.id}"${model.only === list.id ? raw(' checked') : ''}${items.length ? '' : raw(' disabled')}>
      <span>${t('me.places.only')}</span>
    </label>
    ${custom ? html`<button class="btn me-small" type="button" data-me-act="list-delete" data-id="${list.id}">${t('me.places.deleteList')}</button>` : ''}`;
}

/**
 * Open a saved place from 我的: a venue opens its page; a marker opens the map there and its card.
 * @param {string} id The place's id.
 * @returns {void}
 */
export function openPlace(id) {
  /** @type {Place | null} */
  const place = placeOf(id);
  if (!place) return;
  if (place.venueId && venueOf(place.venueId)) {
    showVenue(place.venueId);
    return;
  }
  /** @type {{lon: number, lat: number} | null} */
  const spot = spotOf(place);
  go('map');
  if (spot) document.dispatchEvent(new CustomEvent('vm:place-show', { detail: spot }));
  openOverlay('place', { mode: 'view', id });
}

/**
 * Show one list alone on the map, or all again; showing one opens the map, closes the venue page and frames the
 * list's places.
 * @param {string} listId The list's id.
 * @param {boolean} alone True to show it alone.
 * @returns {void}
 */
export function setOnly(listId, alone) {
  updatePlaces((model) => showOnly(model, alone ? listId : ''));
  if (!alone) return;
  go('map');
  hideVenue();
  /** @type {Array<{lon: number, lat: number}>} */
  const spots = placesIn(places(), listId).map((place) => spotOf(place)).filter((spot) => spot !== null);
  /* after the tab change has laid the map out again */
  window.setTimeout(() => document.dispatchEvent(new CustomEvent('vm:place-fit', { detail: { spots } })), 80);
}

/**
 * Delete a list the user named; its places move to 想去.
 * @param {string} listId The list's id.
 * @returns {void}
 */
export function dropList(listId) {
  updatePlaces((model) => removeList(model, listId));
  toast(t('me.places.listDeleted'));
}

/**
 * Build the backup block of 设置与关于: export and import of the lists as JSON.
 * @param {(text: string) => string} title Builds the block's heading.
 * @returns {string} Markup of the block.
 */
export function backupMarkup(title) {
  return html`
    ${raw(title(t('places.data')))}
    <p>${t('places.data.text')}</p>
    <div class="me-acts">
      <button class="btn" type="button" data-me-act="places-export" data-focus="places-export">${t('places.export')}</button>
      <label class="btn place-import">
        <input class="sr-only" type="file" accept="application/json,.json" data-me-import>
        <span>${t('places.import')}</span>
      </label>
    </div>`;
}

/**
 * Save the lists as a JSON file on the device (a download).
 * @returns {void}
 */
export function exportFile() {
  /** @type {string} */
  const file = `veggie-map-lists-${new Date().toISOString().slice(0, 10)}.json`;
  /** @type {Blob} */
  const blob = new Blob([exportPlaces(places())], { type: 'application/json' });
  /** @type {string} */
  const url = URL.createObjectURL(blob);
  /** @type {HTMLAnchorElement} */
  const link = document.createElement('a');
  link.href = url;
  link.download = file;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(t('places.exported', { file }));
}

/**
 * Read a JSON file the user picked and add its places.
 * @param {File} file The file.
 * @returns {Promise<void>} Resolves once it is read and the user was told.
 */
export async function importFile(file) {
  /** @type {string} */
  let text = '';
  try {
    text = await file.text();
  } catch (error) {
    toast(t('places.import.bad'));
    return;
  }
  /** @type {{model: Places, added: number, error: string}} */
  const result = importPlaces(places(), text);
  if (result.error) {
    toast(t('places.import.bad'));
    return;
  }
  updatePlaces(() => result.model);
  toast(result.added ? tn('places.imported', result.added) : t('places.import.none'));
}

/* ---------- the 只看 chip of the map ---------- */

/**
 * Show or hide the 只看：<list> chip on the map, with its button that shows everything again.
 * @returns {void}
 */
function syncOnlyChip() {
  /** @type {HTMLElement | null} */
  const map = qs('#map');
  if (!map || !map.parentElement) return;
  /** @type {HTMLElement | null} */
  let chip = qs('#places-only');
  /** @type {PlaceList | undefined} */
  const list = places().only ? listOf(places().only) : undefined;
  if (!list) {
    if (chip) chip.remove();
    return;
  }
  if (!chip) {
    chip = document.createElement('div');
    chip.id = 'places-only';
    chip.className = 'places-only';
    map.parentElement.appendChild(chip);
    on(chip, 'click', '[data-only-off]', () => setOnly('', false));
  }
  chip.style.setProperty('--list', list.color);
  mount(chip, html`<span class="places-only__mark" aria-hidden="true">${raw(icon(listIcon(list.id), { size: 14 }))}</span><span class="places-only__text" role="status">${t('map.only', { list: listName(list) })}</span><button class="places-only__off" type="button" data-only-off>${t('map.only.off')}</button>`);
}

/**
 * Load the saved places (the old saved venues move into 喜欢 once), tell the screens about each change through the
 * store's `places` counter, register the place sheet and follow the map's requests.
 * @returns {void}
 */
export function init() {
  loadPlaces(state.saved, (id) => venueOf(id));
  watchPlaces(() => set({ places: state.places + 1 }));
  registerOverlay('place', placeOverlay);
  document.addEventListener('vm:drop', (event) => {
    /** @type {{lon?: number, lat?: number} | null} */
    const detail = /** @type {CustomEvent} */ (event).detail;
    if (!detail || !Number.isFinite(detail.lon) || !Number.isFinite(detail.lat)) return;
    /** @type {{lon: number, lat: number}} */
    const spot = { lon: Number(detail.lon), lat: Number(detail.lat) };
    /** @type {Venue | null} */
    const near = nearestVenue(spot);
    /** @type {Place | null} */
    const saved = near ? placeOfVenue(places(), near.id) : null;
    if (saved) openOverlay('place', { mode: 'edit', id: saved.id });
    else openOverlay('place', { mode: 'new', lon: spot.lon, lat: spot.lat });
  });
  document.addEventListener('vm:place', (event) => {
    /** @type {{id?: string} | null} */
    const detail = /** @type {CustomEvent} */ (event).detail;
    if (detail && detail.id) openOverlay('place', { mode: 'view', id: String(detail.id) });
  });
  subscribe((keys) => {
    if (keys.has('places')) syncOnlyChip();
  });
  syncOnlyChip();
}
