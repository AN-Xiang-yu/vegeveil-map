/**
 * The photo strip of a real venue's page, right under its head (before the 3D building card):
 *
 *   1. the street-level photo facing the venue (街景), from Panoramax, lazy-loaded; caption
 *      "街景照片 · {date} · {author} · {licence} · Panoramax". A 360-degree picture is cropped to the side facing the
 *      venue. It is always called a street photo, never a photo of the food.
 *   2. the approved dish photos people shared (网友), caption "网友拍摄 · {date} · CC BY-SA 4.0", with 举报 in the viewer.
 *   3. this device's own dish photos, labelled for what they are: only on this phone (no server, or not sent), or
 *      审核中 (sent, only this phone sees it), or not approved.
 *   4. 添加菜品照片: 拍一张 (the camera) or 从相册选 (the gallery). The photo is resized and re-encoded on the device
 *      (js/photos.js preparePhoto: no EXIF), then a short form asks for the dish name, 是素的吗, says no faces, and,
 *      with a server, asks for the consent to publish it under CC BY-SA 4.0.
 *
 * Without any photo the strip is only the add row (no empty box). A tap on a photo opens the full-screen viewer
 * (overlay "photo"): pinch or the wheel to zoom, drag to move a zoomed photo or to turn a 360-degree one, swipe or
 * the arrows to go from photo to photo, Back and Esc to close it.
 */
import { registerOverlay, openOverlay, toast } from '../shell.js';
import { html, raw, mount, qs } from '../dom.js';
import { icon } from '../icons.js';
import { apiBase, venueOf } from '../store.js';
import { t, formatDate } from '../i18n.js';
import {
  loadStreetPhotos, streetPhotoOf, authorText, licenceOf, panoCrop, preparePhoto, localPhotos, fetchShared, syncMine,
  addDishPhoto, deleteLocal, reportPhoto, DISH_MAX, VEG_ANSWERS, PANO_FOV,
} from '../photos.js';

/**
 * @typedef {import('../store.js').Venue} Venue
 * @typedef {import('../photos.js').StreetPhoto} StreetPhoto
 * @typedef {import('../photos.js').SharedPhoto} SharedPhoto
 * @typedef {import('../photos.js').LocalPhoto} LocalPhoto
 * @typedef {import('../photos.js').Prepared} Prepared
 * @typedef {{kind: 'street' | 'shared' | 'local', src: string, thumb: string, pano: boolean, yaw: number, tag: string,
 *   caption: string, note: string, alt: string, id: string, key: string, link: {href: string, text: string} | null}} Item
 *   One photo of the strip: what to draw, its caption and where it comes from.
 * @typedef {{venueId: string, slot: HTMLElement, items: Item[], urls: string[], observer: IntersectionObserver | null}} Strip
 *   The strip on the page now; urls are the object URLs of this device's photos, given back when it goes.
 */

/** The strip on the page now, or null. @type {Strip | null} */
let strip = null;
/** Counts the requests to show a venue's strip, so a late answer is dropped. @type {number} */
let ticket = 0;
/** The street photo tile's size in CSS pixels (wide: it carries a long credit). @type {{width: number, height: number}} */
const STREET_TILE = { width: 208, height: 138 };
/** A dish photo tile's size in CSS pixels. @type {{width: number, height: number}} */
const DISH_TILE = { width: 138, height: 138 };
/** A horizontal move longer than this many pixels, with a photo not zoomed, goes to the next or previous one. @type {number} */
const SWIPE = 56;
/** The most a photo zooms in the viewer. @type {number} */
const MAX_ZOOM = 5;

/**
 * Write a date the way the interface language writes dates.
 * @param {string} day A YYYY-MM-DD date.
 * @returns {string} The date.
 */
function dayText(day) {
  /** @type {RegExpMatchArray | null} */
  const parts = day.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return parts ? formatDate({ year: Number(parts[1]), month: Number(parts[2]), day: Number(parts[3]) }, { year: true }) : day;
}

/**
 * Build the strip's item of the street photo.
 * @param {StreetPhoto} photo The photo.
 * @param {Venue} venue The venue.
 * @returns {Item} The item.
 */
function streetItem(photo, venue) {
  /** @type {{name: string, url: string}} */
  const licence = licenceOf(photo.licence);
  return {
    kind: 'street',
    src: photo.sd,
    thumb: photo.pano ? photo.sd : photo.thumb,
    pano: Boolean(photo.pano),
    yaw: photo.yaw || 0,
    tag: t('photo.street.tag'),
    caption: t('photo.street.caption', { date: dayText(photo.date), author: authorText(photo.author) || 'Panoramax', licence: licence.name }),
    note: photo.pano ? t('photo.street.pano') : '',
    alt: t('photo.street.alt', { name: venue.name }),
    id: photo.item,
    key: '',
    link: licence.url ? { href: licence.url, text: licence.name } : null,
  };
}

/**
 * Write what a dish photo shows, from its dish name and 是素的吗 answer.
 * @param {string} dish The dish name ('' for none).
 * @param {string} veg The answer.
 * @returns {string} The words.
 */
function dishWords(dish, veg) {
  /** @type {string} */
  const name = dish ? t('photo.dishNamed', { dish }) : t('photo.dish');
  return veg && veg !== 'unsure' ? `${name} · ${t('photo.vegSaid', { answer: t(`photo.veg.${veg}`) })}` : name;
}

/**
 * Build the strip's item of an approved shared photo.
 * @param {SharedPhoto} photo The photo.
 * @returns {Item} The item.
 */
function sharedItem(photo) {
  return {
    kind: 'shared', src: photo.image, thumb: photo.image, pano: false, yaw: 0, tag: t('photo.shared.tag'),
    caption: t('photo.shared.caption', { date: dayText(photo.date) }), note: dishWords(photo.dish, photo.veg),
    alt: dishWords(photo.dish, photo.veg), id: photo.id, key: '',
    link: { href: licenceOf('CC-BY-SA-4.0').url, text: 'CC BY-SA 4.0' },
  };
}

/**
 * Build the strip's item of one of this device's photos.
 * @param {LocalPhoto} photo The photo.
 * @param {string} url Its object URL.
 * @returns {Item} The item.
 */
function localItem(photo, url) {
  /** @type {string} */
  const state = photo.status === 'pending' ? t('photo.local.pending') : photo.status === 'rejected' ? t('photo.local.rejected') : apiBase() === null ? t('photo.local.only') : t('photo.local.notSent');
  return {
    kind: 'local', src: url, thumb: url, pano: false, yaw: 0, tag: t('photo.local.tag'),
    caption: `${t('photo.local.caption', { date: dayText(photo.at.slice(0, 10)) })} · ${state}`, note: dishWords(photo.dish, photo.veg),
    alt: dishWords(photo.dish, photo.veg), id: photo.serverId, key: photo.key, link: null,
  };
}

/**
 * Build the markup of one tile: the picture (drawn once on screen), its small tag and its caption.
 * @param {Item} item The photo.
 * @param {number} index Its place in the strip.
 * @returns {string} The markup.
 */
function tileMarkup(item, index) {
  /** @type {{width: number, height: number}} */
  const size = item.kind === 'street' ? STREET_TILE : DISH_TILE;
  return html`<li class="vphoto vphoto--${item.kind}" style="width:${size.width}px">
    <button class="vphoto__open" type="button" data-photo="${index}" aria-label="${t('photo.open', { caption: item.caption })}">
      <span class="vphoto__pic" data-pic="${index}" style="height:${size.height}px" role="img" aria-label="${item.alt}"></span>
      <span class="vphoto__tag">${item.kind === 'local' ? raw(icon('lock', { size: 11 })) : ''}${item.tag}</span>
    </button>
    <p class="vphoto__cap">${item.caption}</p>
  </li>`;
}

/**
 * Build the add row: 添加菜品照片 with 拍一张 (camera) and 从相册选 (gallery), two file inputs behind labels.
 * @param {boolean} alone True when there is no photo at all (then it is a slim row, not a tile).
 * @returns {string} The markup.
 */
function addMarkup(alone) {
  return html`<li class="vphoto-add${alone ? ' vphoto-add--alone' : ''}">
    <span class="vphoto-add__title">${raw(icon('camera', { size: 18 }))}${t('photo.add')}</span>
    <span class="vphoto-add__ways">
      <label class="vphoto-add__way">${t('photo.add.camera')}<input class="sr-only" type="file" accept="image/*" capture="environment" data-photo-input></label>
      <label class="vphoto-add__way">${t('photo.add.gallery')}<input class="sr-only" type="file" accept="image/*" data-photo-input></label>
    </span>
  </li>`;
}

/**
 * Picture addresses that failed to load in this session: their tiles are left out, so a photo host that cannot be
 * reached never leaves an empty box.
 * @type {Set<string>}
 */
const broken = new Set();

/**
 * Draw one tile's picture: a flat photo as an <img> loaded lazily, a 360-degree one as a background cropped towards
 * the venue (loaded first, so a failure is seen too).
 * @param {HTMLElement} pic The tile's picture box.
 * @param {Item} item The photo.
 * @param {() => void} onBroken Called once when the picture cannot be loaded.
 * @returns {void}
 */
function drawPic(pic, item, onBroken) {
  if (pic.dataset.drawn) return;
  pic.dataset.drawn = '1';
  /**
   * Remember a failed picture and tell the strip.
   * @returns {void}
   */
  const fail = () => {
    broken.add(item.thumb);
    onBroken();
  };
  if (item.pano) {
    /** @type {HTMLImageElement} */
    const probe = new Image();
    probe.referrerPolicy = 'no-referrer';
    probe.addEventListener('load', () => pic.classList.add('is-loaded'));
    probe.addEventListener('error', fail);
    probe.src = item.thumb;
    /** @type {import('../photos.js').Crop} */
    const crop = panoCrop(item.yaw, pic.clientWidth || STREET_TILE.width, pic.clientHeight || STREET_TILE.height);
    pic.style.backgroundImage = `url("${item.thumb}")`;
    pic.style.backgroundSize = crop.size;
    pic.style.backgroundPosition = `${crop.x}px ${crop.y}px`;
    pic.classList.add('vphoto__pic--pano');
    return;
  }
  /** @type {HTMLImageElement} */
  const image = document.createElement('img');
  image.alt = '';
  image.loading = 'lazy';
  image.decoding = 'async';
  image.referrerPolicy = 'no-referrer';
  image.addEventListener('load', () => pic.classList.add('is-loaded'));
  image.addEventListener('error', fail);
  image.src = item.thumb;
  pic.appendChild(image);
}

/**
 * Take the strip away and give this device's object URLs back.
 * @returns {void}
 */
export function hidePhotos() {
  ticket += 1;
  if (!strip) return;
  if (strip.observer) strip.observer.disconnect();
  for (const url of strip.urls) URL.revokeObjectURL(url);
  strip = null;
}

/**
 * Draw the strip with its items, and load each picture when it comes near the screen.
 * @param {Strip} entry The strip.
 * @returns {void}
 */
function drawStrip(entry) {
  entry.items = entry.items.filter((item) => !broken.has(item.thumb));
  /**
   * Draw the strip again without the pictures that failed (only while it is still the strip on screen).
   * @returns {void}
   */
  const redraw = () => {
    if (strip === entry && entry.slot.isConnected) drawStrip(entry);
  };
  mount(entry.slot, html`<section class="vphotos" aria-label="${t('photo.strip')}">
    <ul class="vphotos__row${entry.items.length ? '' : ' vphotos__row--alone'}">${raw(entry.items.map(tileMarkup).join(''))}${raw(addMarkup(!entry.items.length))}</ul>
  </section>`);
  entry.slot.hidden = false;
  if (entry.observer) entry.observer.disconnect();
  entry.observer = null;
  /** @type {HTMLElement[]} */
  const pics = /** @type {HTMLElement[]} */ ([...entry.slot.querySelectorAll('[data-pic]')]);
  if (typeof IntersectionObserver !== 'function') {
    pics.forEach((pic) => drawPic(pic, entry.items[Number(pic.dataset.pic)], redraw));
    return;
  }
  entry.observer = new IntersectionObserver((records) => {
    for (const record of records) {
      if (!record.isIntersecting) continue;
      /** @type {HTMLElement} */
      const pic = /** @type {HTMLElement} */ (record.target);
      drawPic(pic, entry.items[Number(pic.dataset.pic)], redraw);
      entry.observer?.unobserve(pic);
    }
  }, { rootMargin: '120px 240px' });
  pics.forEach((pic) => entry.observer?.observe(pic));
}

/**
 * Show the photo strip of a real venue under the head of its page: the street photo and this device's photos as soon
 * as they are read, the shared photos when the server answers. Calling it again for the venue already shown does
 * nothing.
 * @param {HTMLElement} root The venue view.
 * @param {Venue} venue The venue on the page.
 * @param {boolean} [again] Draw it again even for the same venue (after a photo was added or deleted).
 * @returns {Promise<void>} Resolves when the strip is drawn.
 */
export async function showPhotos(root, venue, again = false) {
  /** @type {HTMLElement | null} */
  const slot = qs('[data-part="photos"]', root);
  if (!again && strip && strip.venueId === venue.id && strip.slot === slot && slot && slot.isConnected) return;
  hidePhotos();
  if (!slot || venue.source !== 'osm') return;
  /** @type {number} */
  const mine = ticket;
  /** @type {() => boolean} */
  const stale = () => mine !== ticket || !slot.isConnected;
  /** @type {[Map<string, StreetPhoto>, LocalPhoto[]]} */
  const [, own] = await Promise.all([loadStreetPhotos(), localPhotos(venue.id)]);
  if (stale()) return;
  /** @type {StreetPhoto | null} */
  const street = streetPhotoOf(venue.id);
  /** @type {Strip} */
  const entry = { venueId: venue.id, slot, items: [], urls: [], observer: null };
  strip = entry;
  /**
   * Build the items from what is known: street photo, shared photos, then this device's own (those approved show
   * from the shared list instead).
   * @param {SharedPhoto[]} shared The approved photos.
   * @param {LocalPhoto[]} local This device's photos.
   * @returns {Item[]} The items.
   */
  const itemsOf = (shared, local) => {
    /** @type {Set<string>} */
    const sharedIds = new Set(shared.map((photo) => photo.id));
    for (const url of entry.urls) URL.revokeObjectURL(url);
    entry.urls = [];
    /** @type {Item[]} */
    const items = street ? [streetItem(street, venue)] : [];
    items.push(...shared.map(sharedItem));
    for (const photo of local) {
      if (photo.serverId && (sharedIds.has(photo.serverId) || photo.status === 'approved')) continue;
      /** @type {string} */
      const url = URL.createObjectURL(photo.blob);
      entry.urls.push(url);
      items.push(localItem(photo, url));
    }
    return items;
  };
  entry.items = itemsOf([], own);
  drawStrip(entry);
  if (apiBase() === null) return;
  /** @type {[SharedPhoto[], LocalPhoto[]]} */
  const [shared, synced] = await Promise.all([fetchShared(venue.id), syncMine(own)]);
  if (stale() || strip !== entry || (!shared.length && synced.every((photo) => photo.status !== 'approved'))) return;
  entry.items = itemsOf(shared, synced);
  drawStrip(entry);
}

/* ---------- adding a photo ---------- */

/**
 * Read the photo a file input got, resize and clean it on the device, then open the short form.
 * @param {HTMLInputElement} input The file input.
 * @returns {Promise<void>} Resolves once the form is open (or the photo could not be read).
 */
async function onFileChosen(input) {
  /** @type {File | null} */
  const file = input.files && input.files[0] ? input.files[0] : null;
  input.value = '';
  if (!file || !strip) return;
  /** @type {string} */
  const venueId = strip.venueId;
  toast(t('photo.add.reading'));
  try {
    /** @type {Prepared} */
    const prepared = await preparePhoto(file);
    openOverlay('photo-add', { venueId, prepared });
  } catch (error) {
    toast(t('photo.add.unreadable'));
  }
}

/**
 * Fill the form of a new dish photo: the cleaned photo, its new size, the dish name, 是素的吗, no faces, and with a
 * server the consent to publish under CC BY-SA 4.0 (without one, it says the photo stays on this phone).
 * @param {HTMLElement} host The overlay card to fill.
 * @param {Record<string, any>} params `venueId` and `prepared` (the cleaned photo).
 * @param {() => void} close Closes the overlay.
 * @returns {{label: string, variant: string, onClose: () => void}} Overlay settings for the shell.
 */
function addOverlay(host, params, close) {
  /** @type {Venue | null} */
  const venue = venueOf(String(params.venueId || ''));
  /** @type {Prepared} */
  const prepared = params.prepared;
  /** @type {boolean} */
  const online = apiBase() !== null;
  /** @type {string} */
  const preview = URL.createObjectURL(prepared.blob);
  mount(host, html`
    <div class="overlay__head">
      <div class="grow">
        <h2 class="title-l">${t('photo.add')}</h2>
        <p class="small muted truncate">${venue ? venue.name : ''}</p>
      </div>
      <button class="icon-btn icon-btn--soft" type="button" aria-label="${t('a11y.close')}" data-overlay-close>${raw(icon('close'))}</button>
    </div>
    <form class="overlay__body trust-form photo-form" data-photo-form novalidate>
      <img class="photo-form__preview" src="${preview}" alt="${t('photo.dish')}" width="${prepared.width}" height="${prepared.height}">
      <p class="trust-fine">${t('photo.add.stripped', { width: prepared.width, height: prepared.height })}</p>
      <p class="note photo-form__faces">${raw(icon('warning', { size: 16 }))}<span>${t('photo.add.faces')}</span></p>
      <div class="trust-form__group">
        <label class="trust-form__label" for="photo-dish">${t('photo.add.dish')}</label>
        <input class="field trust-form__input" id="photo-dish" name="dish" type="text" autocomplete="off" maxlength="${DISH_MAX}">
      </div>
      <fieldset class="trust-form__group">
        <legend class="trust-form__label">${t('photo.add.veg')}</legend>
        <div class="cluster">${VEG_ANSWERS.map((answer) => html`<label class="trust-topic"><input type="radio" name="veg" value="${answer}"${answer === 'unsure' ? raw(' checked') : ''}><span>${t(`photo.veg.${answer}`)}</span></label>`)}</div>
      </fieldset>
      ${online ? html`
        <label class="trust-topic photo-form__consent"><input type="checkbox" name="consent"><span>${t('photo.add.consent')}</span></label>
        <p class="trust-fine">${t('photo.add.review')}</p>` : html`<p class="note note--sample photo-form__local">${raw(icon('lock', { size: 16 }))}<span>${t('photo.local.only')}</span></p>`}
    </form>
    <div class="overlay__foot photo-form__foot">
      <p class="trust-form__error" role="alert" data-part="photo-error" hidden></p>
      <button class="btn btn--primary btn--block" type="button" data-photo-send>${online ? t('photo.add.send') : t('photo.add.keep')}</button>
    </div>`);
  /** @type {HTMLFormElement} */
  const form = /** @type {HTMLFormElement} */ (qs('[data-photo-form]', host));
  /** @type {HTMLButtonElement} */
  const send = /** @type {HTMLButtonElement} */ (qs('[data-photo-send]', host));
  /** @type {HTMLElement} */
  const error = /** @type {HTMLElement} */ (qs('[data-part="photo-error"]', host));
  /** @type {{busy: boolean}} */
  const flow = { busy: false };
  send.addEventListener('click', async () => {
    if (flow.busy || !venue) return;
    /** @type {FormData} */
    const fields = new FormData(form);
    if (online && !fields.get('consent')) {
      error.textContent = t('photo.add.needConsent');
      error.hidden = false;
      return;
    }
    error.hidden = true;
    flow.busy = true;
    send.disabled = true;
    send.textContent = online ? t('photo.add.sending') : t('photo.add.keep');
    /** @type {{photo: LocalPhoto, sent: 'none' | 'sent' | 'failed', status: number}} */
    const result = await addDishPhoto(venue.id, prepared, String(fields.get('dish') || ''), /** @type {import('../photos.js').VegAnswer} */ (String(fields.get('veg') || 'unsure')))
      .catch(() => ({ photo: /** @type {any} */ (null), sent: /** @type {'failed'} */ ('failed'), status: 0 }));
    flow.busy = false;
    if (!result.photo) {
      send.disabled = false;
      send.textContent = online ? t('photo.add.send') : t('photo.add.keep');
      error.textContent = t('photo.add.unreadable');
      error.hidden = false;
      return;
    }
    toast(result.sent === 'sent' ? t('photo.add.sent') : result.sent === 'none' ? t('photo.add.kept') : result.status === 429 ? t('photo.add.limited') : t('photo.add.failed'));
    close();
    refresh(venue.id);
  });
  return {
    label: t('photo.add'),
    variant: 'sheet',
    /**
     * Give the preview's object URL back.
     * @returns {void}
     */
    onClose() {
      URL.revokeObjectURL(preview);
    },
  };
}

/**
 * Draw the strip of a venue again, when its page is still open.
 * @param {string} venueId The venue.
 * @returns {void}
 */
function refresh(venueId) {
  /** @type {Venue | null} */
  const venue = venueOf(venueId);
  /** @type {HTMLElement | null} */
  const root = strip && strip.venueId === venueId ? strip.slot.closest('.venue-view') : null;
  if (venue && root instanceof HTMLElement) void showPhotos(root, venue, true);
}

/* ---------- the full-screen viewer ---------- */

/**
 * Fill the full-screen viewer: one photo at a time with its caption and source, the arrows, 举报 for a shared photo
 * and 从这台手机删除 for one of this device's.
 * @param {HTMLElement} host The overlay card to fill.
 * @param {Record<string, any>} params `index` names the photo to start with.
 * @param {() => void} close Closes the overlay.
 * @returns {{label: string, variant: string, onClose: () => void}} Overlay settings for the shell.
 */
function viewerOverlay(host, params, close) {
  /** @type {Item[]} */
  const items = strip ? strip.items.slice() : [];
  /** @type {string} */
  const venueId = strip ? strip.venueId : '';
  /** @type {Venue | null} */
  const venue = venueOf(venueId);
  /** @type {{index: number, scale: number, x: number, y: number, yaw: number, fov: number}} */
  const view = { index: Math.max(0, Math.min(items.length - 1, Number(params.index) || 0)), scale: 1, x: 0, y: 0, yaw: 0, fov: PANO_FOV };
  /** @type {boolean} */
  const touch = window.matchMedia('(pointer: coarse)').matches;
  mount(host, html`
    <div class="overlay__head pv__head">
      <p class="pv__count" data-part="count" aria-live="polite"></p>
      <button class="icon-btn icon-btn--soft" type="button" aria-label="${t('a11y.close')}" data-overlay-close>${raw(icon('close'))}</button>
    </div>
    <div class="pv__stage" data-stage tabindex="0">
      <div class="pv__pic" data-pic></div>
      <button class="pv__nav pv__nav--prev" type="button" data-step="-1" aria-label="${t('photo.viewer.prev')}">${raw(icon('back', { size: 20 }))}</button>
      <button class="pv__nav pv__nav--next" type="button" data-step="1" aria-label="${t('photo.viewer.next')}">${raw(icon('next', { size: 20 }))}</button>
    </div>
    <div class="pv__foot">
      <p class="pv__cap" data-part="cap"></p>
      <p class="pv__note" data-part="note"></p>
      <p class="pv__hint" data-part="hint"></p>
      <div class="pv__acts" data-part="acts"></div>
    </div>`);
  /** @type {HTMLElement} */
  const stage = /** @type {HTMLElement} */ (qs('[data-stage]', host));
  /** @type {HTMLElement} */
  const pic = /** @type {HTMLElement} */ (qs('[data-pic]', host));

  /**
   * Put the photo where the view says: a flat one scaled and moved, a 360-degree one turned and zoomed.
   * @returns {void}
   */
  function place() {
    /** @type {Item | undefined} */
    const item = items[view.index];
    if (!item) return;
    if (item.pano) {
      /** @type {import('../photos.js').Crop} */
      const crop = panoCrop(item.yaw + view.yaw, stage.clientWidth, stage.clientHeight, view.fov);
      pic.style.backgroundSize = crop.size;
      pic.style.backgroundPosition = `${crop.x}px ${crop.y + view.y}px`;
      return;
    }
    /** @type {HTMLImageElement | null} */
    const image = /** @type {HTMLImageElement | null} */ (qs('img', pic));
    if (image) image.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.scale})`;
  }

  /**
   * Keep a zoomed flat photo from being moved out of the stage.
   * @returns {void}
   */
  function clampPan() {
    /** @type {number} */
    const limitX = (stage.clientWidth * (view.scale - 1)) / 2;
    /** @type {number} */
    const limitY = (stage.clientHeight * (view.scale - 1)) / 2;
    view.x = Math.max(-limitX, Math.min(limitX, view.x));
    view.y = Math.max(-limitY, Math.min(limitY, view.y));
  }

  /**
   * Show the photo at the view's index, with its caption, source and actions.
   * @returns {void}
   */
  function show() {
    /** @type {Item | undefined} */
    const item = items[view.index];
    if (!item) {
      close();
      return;
    }
    view.scale = 1;
    view.x = 0;
    view.y = 0;
    view.yaw = 0;
    view.fov = PANO_FOV;
    pic.className = `pv__pic${item.pano ? ' pv__pic--pano' : ''}`;
    pic.style.backgroundImage = item.pano ? `url("${item.src}")` : '';
    pic.setAttribute('role', 'img');
    pic.setAttribute('aria-label', item.alt);
    mount(pic, item.pano ? '' : html`<img src="${item.src}" alt="" decoding="async" referrerpolicy="no-referrer" draggable="false">`);
    /** @type {HTMLImageElement | null} */
    const image = /** @type {HTMLImageElement | null} */ (qs('img', pic));
    if (image && item.thumb !== item.src) {
      /* the small picture first, already in the browser's cache, then the larger one */
      image.src = item.thumb;
      /** @type {HTMLImageElement} */
      const big = new Image();
      big.referrerPolicy = 'no-referrer';
      big.onload = () => { if (items[view.index] === item) image.src = item.src; };
      big.src = item.src;
    }
    /** @type {HTMLElement | null} */
    const count = qs('[data-part="count"]', host);
    if (count) count.textContent = items.length > 1 ? t('photo.viewer.count', { n: view.index + 1, total: items.length }) : '';
    /** @type {HTMLElement} */
    const cap = /** @type {HTMLElement} */ (qs('[data-part="cap"]', host));
    /** @type {number} */
    const at = item.link ? item.caption.indexOf(item.link.text) : -1;
    mount(cap, item.link && at >= 0
      ? html`${item.caption.slice(0, at)}<a href="${item.link.href}" target="_blank" rel="noopener">${item.link.text}</a>${item.caption.slice(at + item.link.text.length)}`
      : item.caption);
    /** @type {HTMLElement} */
    const note = /** @type {HTMLElement} */ (qs('[data-part="note"]', host));
    note.textContent = item.note;
    note.hidden = !item.note;
    /** @type {HTMLElement} */
    const hint = /** @type {HTMLElement} */ (qs('[data-part="hint"]', host));
    hint.textContent = touch ? t(item.pano ? 'photo.viewer.hintPano' : 'photo.viewer.hint') : '';
    hint.hidden = !touch;
    /** @type {HTMLElement} */
    const acts = /** @type {HTMLElement} */ (qs('[data-part="acts"]', host));
    mount(acts, item.kind === 'shared'
      ? html`<button class="btn btn--line pv__act" type="button" data-act-photo="report">${raw(icon('flag', { size: 16 }))}${t('photo.report')}</button>`
      : item.kind === 'local' ? html`<button class="btn btn--line pv__act" type="button" data-act-photo="delete">${t('photo.delete')}</button>` : '');
    host.querySelectorAll('[data-step]').forEach((node) => { /** @type {HTMLElement} */ (node).hidden = items.length < 2; });
    place();
  }

  /**
   * Go to the next or previous photo (round the strip).
   * @param {number} step 1 or -1.
   * @returns {void}
   */
  function go(step) {
    if (items.length < 2) return;
    view.index = (view.index + step + items.length) % items.length;
    show();
  }

  /**
   * Zoom the photo by a factor around the stage's centre.
   * @param {number} factor Above 1 zooms in.
   * @returns {void}
   */
  function zoom(factor) {
    /** @type {Item | undefined} */
    const item = items[view.index];
    if (!item) return;
    if (item.pano) view.fov = Math.max(24, Math.min(110, view.fov / factor));
    else {
      view.scale = Math.max(1, Math.min(MAX_ZOOM, view.scale * factor));
      clampPan();
    }
    place();
  }

  /** @type {Map<number, {x: number, y: number}>} */
  const pointers = new Map();
  /** @type {{spread: number, startX: number, startY: number, moved: number, lastTap: number}} */
  const gesture = { spread: 0, startX: 0, startY: 0, moved: 0, lastTap: 0 };
  /**
   * Measure how far apart the first two pointers are.
   * @returns {number} Pixels (0 with fewer than two).
   */
  const spread = () => {
    /** @type {Array<{x: number, y: number}>} */
    const two = [...pointers.values()].slice(0, 2);
    return two.length < 2 ? 0 : Math.hypot(two[0].x - two[1].x, two[0].y - two[1].y);
  };
  pic.addEventListener('pointerdown', (event) => {
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    pic.setPointerCapture(event.pointerId);
    gesture.spread = spread();
    if (pointers.size === 1) {
      gesture.startX = event.clientX;
      gesture.startY = event.clientY;
      gesture.moved = 0;
    }
  });
  pic.addEventListener('pointermove', (event) => {
    /** @type {{x: number, y: number} | undefined} */
    const last = pointers.get(event.pointerId);
    /** @type {Item | undefined} */
    const item = items[view.index];
    if (!last || !item) return;
    /** @type {number} */
    const dx = event.clientX - last.x;
    /** @type {number} */
    const dy = event.clientY - last.y;
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    gesture.moved += Math.abs(dx) + Math.abs(dy);
    if (pointers.size >= 2) {
      /** @type {number} */
      const now = spread();
      if (gesture.spread > 0 && now > 0) zoom(now / gesture.spread);
      gesture.spread = now;
      return;
    }
    if (item.pano) {
      view.yaw -= dx * view.fov / Math.max(1, stage.clientWidth);
      view.y = Math.max(-stage.clientHeight * 0.6, Math.min(stage.clientHeight * 0.6, view.y + dy));
      place();
    } else if (view.scale > 1) {
      view.x += dx;
      view.y += dy;
      clampPan();
      place();
    }
  });
  /**
   * End a pointer: a swipe on a flat photo that is not zoomed changes the photo; a double tap zooms in or back out.
   * @param {PointerEvent} event The pointer event.
   * @returns {void}
   */
  const end = (event) => {
    /** @type {boolean} */
    const single = pointers.size === 1;
    pointers.delete(event.pointerId);
    gesture.spread = spread();
    /** @type {Item | undefined} */
    const item = items[view.index];
    if (!single || !item) return;
    /** @type {number} */
    const dx = event.clientX - gesture.startX;
    /** @type {number} */
    const dy = event.clientY - gesture.startY;
    if (!item.pano && view.scale === 1 && Math.abs(dx) > SWIPE && Math.abs(dx) > Math.abs(dy) * 1.4) {
      go(dx < 0 ? 1 : -1);
      return;
    }
    if (gesture.moved < 8 && event.type === 'pointerup') {
      /** @type {number} */
      const now = performance.now();
      if (now - gesture.lastTap < 320) {
        if (item.pano) view.fov = view.fov < PANO_FOV ? PANO_FOV : PANO_FOV / 2.2;
        else {
          view.scale = view.scale > 1 ? 1 : 2.5;
          view.x = 0;
          view.y = 0;
        }
        place();
        gesture.lastTap = 0;
      } else gesture.lastTap = now;
    }
  };
  pic.addEventListener('pointerup', end);
  pic.addEventListener('pointercancel', end);
  stage.addEventListener('wheel', (event) => {
    event.preventDefault();
    zoom(Math.exp(-event.deltaY * 0.0015));
  }, { passive: false });
  stage.addEventListener('keydown', (event) => {
    /** @type {Record<string, () => void>} */
    const keys = { ArrowLeft: () => go(-1), ArrowRight: () => go(1), '+': () => zoom(1.25), '=': () => zoom(1.25), '-': () => zoom(0.8) };
    /** @type {(() => void) | undefined} */
    const act = keys[event.key];
    if (!act) return;
    event.preventDefault();
    act();
  });
  host.addEventListener('click', async (event) => {
    /** @type {HTMLElement | null} */
    const target = event.target instanceof Element ? /** @type {HTMLElement | null} */ (event.target.closest('[data-step], [data-act-photo]')) : null;
    if (!target) return;
    if (target.dataset.step) {
      go(Number(target.dataset.step));
      return;
    }
    /** @type {Item | undefined} */
    const item = items[view.index];
    if (!item) return;
    if (target.dataset.actPhoto === 'report') {
      /** @type {HTMLButtonElement} */ (target).disabled = true;
      toast((await reportPhoto(item.id)) ? t('photo.report.done') : t('photo.report.failed'));
    } else if (target.dataset.actPhoto === 'delete') {
      await deleteLocal(item.key);
      toast(t('photo.deleted'));
      items.splice(view.index, 1);
      refresh(venueId);
      if (!items.length) close();
      else {
        view.index = Math.min(view.index, items.length - 1);
        show();
      }
    }
  });
  /**
   * Keep the photo placed when the window changes size.
   * @returns {void}
   */
  const onResize = () => place();
  window.addEventListener('resize', onResize);
  requestAnimationFrame(show);
  return {
    label: t('photo.viewer', { name: venue ? venue.name : '' }),
    variant: 'full',
    /**
     * Stop following the window.
     * @returns {void}
     */
    onClose() {
      window.removeEventListener('resize', onResize);
    },
  };
}

/**
 * Follow the clicks and file choices of the strip: a photo opens the viewer, a file input starts the add form.
 * @param {HTMLElement} root The venue view.
 * @returns {void}
 */
function wire(root) {
  root.addEventListener('click', (event) => {
    /** @type {HTMLElement | null} */
    const button = event.target instanceof Element ? /** @type {HTMLElement | null} */ (event.target.closest('[data-photo]')) : null;
    if (!button || !strip || !root.contains(button)) return;
    openOverlay('photo', { index: Number(button.dataset.photo) || 0 });
  });
  root.addEventListener('change', (event) => {
    if (event.target instanceof HTMLInputElement && event.target.hasAttribute('data-photo-input')) void onFileChosen(event.target);
  });
}

/**
 * Follow the strip's controls in the venue view (called once, when the view is built).
 * @param {HTMLElement} root The venue view.
 * @returns {void}
 */
export function attachPhotos(root) {
  wire(root);
}

/**
 * Start the module: register the viewer and the add form.
 * @returns {void}
 */
export function init() {
  registerOverlay('photo', viewerOverlay);
  registerOverlay('photo-add', addOverlay);
}
