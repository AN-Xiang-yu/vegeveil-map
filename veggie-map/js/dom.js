/**
 * Small DOM helpers shared by every screen: safe HTML templates, mounting and delegated events.
 */

/** @typedef {{__raw: string}} RawHtml */

/**
 * Markup produced by html``. It behaves like a string everywhere (it is a String object),
 * and html`` recognises it, so a template nested inside another one is not escaped a second time.
 */
export class SafeHtml extends String {}

/**
 * The wrappers made by raw(). Only these are put into markup unescaped: any other object, such as one read back from
 * a save that happens to have a __raw field, is escaped like text.
 * @type {WeakSet<object>}
 */
const RAW = new WeakSet();

/** @type {Record<string, string>} */
const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/**
 * Escape a value so it can be placed in HTML text or an attribute.
 * @param {unknown} value Any value; null and undefined become an empty string.
 * @returns {string} The escaped text.
 */
export function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (ch) => ESCAPES[ch]);
}

/**
 * Mark a string as trusted markup so html`` does not escape it.
 * @param {string} markup Markup produced by this app (never user or data text).
 * @returns {RawHtml} A wrapper recognised by html``.
 */
export function raw(markup) {
  /** @type {RawHtml} */
  const wrapped = { __raw: String(markup) };
  RAW.add(wrapped);
  return wrapped;
}

/**
 * Tagged template that escapes every interpolated value, joins arrays, and passes raw() and nested html`` through.
 * Note: joining nested templates with .join('') makes a plain string again; wrap that in raw().
 * @param {TemplateStringsArray} strings Literal parts of the template.
 * @param {...unknown} values Interpolated values.
 * @returns {string} The finished markup (a SafeHtml string object).
 */
export function html(strings, ...values) {
  /** @type {string} */
  let out = '';
  strings.forEach((part, index) => {
    out += part;
    if (index < values.length) out += render(values[index]);
  });
  return /** @type {string} */ (/** @type {unknown} */ (new SafeHtml(out)));
}

/**
 * Turn one interpolated value into markup.
 * @param {unknown} value A string, number, raw() wrapper, array of those, or a falsy value.
 * @returns {string} The markup for that value.
 */
function render(value) {
  if (value === null || value === undefined || value === false) return '';
  if (value instanceof SafeHtml) return value.toString();
  if (Array.isArray(value)) return value.map(render).join('');
  if (typeof value === 'object' && RAW.has(/** @type {object} */ (value))) return /** @type {RawHtml} */ (value).__raw;
  return esc(value);
}

/**
 * Replace the content of an element with markup.
 * @param {Element} root Element to fill.
 * @param {string} markup Markup built with html``.
 * @returns {void}
 */
export function mount(root, markup) {
  root.innerHTML = String(markup);
}

/**
 * Listen for an event on descendants that match a selector.
 * @param {Element | Document} root Element that owns the listener.
 * @param {string} type Event name, for example "click".
 * @param {string} selector CSS selector of the elements to react to.
 * @param {(event: Event, target: HTMLElement) => void} handler Called with the event and the matching element.
 * @returns {() => void} Call it to remove the listener.
 */
export function on(root, type, selector, handler) {
  /**
   * Pass the event on when it started inside an element that matches the selector.
   * @type {(event: Event) => void}
   */
  const listener = (event) => {
    /** @type {Element | null} */
    const start = event.target instanceof Element ? event.target : null;
    /** @type {HTMLElement | null} */
    const target = start ? /** @type {HTMLElement | null} */ (start.closest(selector)) : null;
    if (target && root.contains(target)) handler(event, target);
  };
  root.addEventListener(type, listener);
  /**
   * Stop listening.
   * @type {() => void}
   */
  const off = () => root.removeEventListener(type, listener);
  return off;
}

/**
 * Find the first element that matches a selector.
 * @param {string} selector CSS selector.
 * @param {ParentNode} [root] Where to search; the document by default.
 * @returns {HTMLElement | null} The element, or null.
 */
export function qs(selector, root = document) {
  return /** @type {HTMLElement | null} */ (root.querySelector(selector));
}

/**
 * Find every element that matches a selector.
 * @param {string} selector CSS selector.
 * @param {ParentNode} [root] Where to search; the document by default.
 * @returns {HTMLElement[]} The elements, possibly none.
 */
export function qsa(selector, root = document) {
  return /** @type {HTMLElement[]} */ (Array.from(root.querySelectorAll(selector)));
}

/**
 * Tell whether the user asked the system to reduce motion.
 * @returns {boolean} True when animations should be skipped.
 */
export function reducedMotion() {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}
