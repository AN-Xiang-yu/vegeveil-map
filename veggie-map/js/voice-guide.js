/**
 * Spoken walking guidance along a route: follows the positions the app feeds it, says the next step about FAR and
 * NEAR metres before it, and reports when the walker has left the route so the app can work out a new one.
 *
 * The module never asks for the position itself (no geolocation call): the app passes each fix to update(). Speech
 * goes through a speaker; createSpeaker() wraps the browser's speechSynthesis and speaks in the language of the
 * interface (fr-FR, en-GB or zh-CN), with a voice of that language when the device has one. For Chinese with no
 * Chinese voice, a French or English voice reads the Chinese text (which may sound poor or be skipped by that voice);
 * for French and English the browser's own voice for the language is used when the device names none. Without speechSynthesis (Node, old browsers) the speaker says nothing and the guide still tracks progress,
 * so the app can show the same cues on screen.
 */

import { toLine, sayMeters } from './walk-steps.js';
import { t, currentLang, LANG_TAGS } from './i18n.js';

/** Metres per degree of latitude (mean Earth radius 6371008.8 m). @type {number} */
const METRES_PER_DEGREE = (6371008.8 * Math.PI) / 180;
/** The first announcement of a step, this far before it (metres). @type {number} */
export const FAR = 50;
/** The last announcement of a step, this far before it (metres). @type {number} */
export const NEAR = 10;
/** Farther than this from the route counts as off the route (metres). @type {number} */
export const OFF_ROUTE = 40;
/** This many fixes in a row off the route make the walker off the route. @type {number} */
export const OFF_ROUTE_FIXES = 3;
/** Slack on the announcement distances, for positions that land a hair short of them (metres). @type {number} */
const SLACK = 0.5;
/** A step counts as passed once the walker is this far beyond it (metres). @type {number} */
const PASSED = 5;
/** Around the last progress, the part of the route searched first: this far back... (metres). @type {number} */
const WINDOW_BACK = 60;
/** ...and this far ahead (metres). @type {number} */
const WINDOW_AHEAD = 200;

/**
 * @typedef {import('./walk-steps.js').WalkStep} WalkStep
 * @typedef {import('./walk-steps.js').RouteInput} RouteInput
 * @typedef {import('./walk-steps.js').Line} Line
 * @typedef {{lon: number, lat: number, accuracy?: number}} Fix A position; accuracy in metres, when known.
 * @typedef {{speak: (text: string, urgent?: boolean) => boolean, cancel: () => void, available: boolean}} Speaker
 *   speak() says a sentence (urgent: drop what is queued first) and tells whether it was handed to a voice.
 * @typedef {{lang: string, name?: string, default?: boolean}} VoiceLike The part of a SpeechSynthesisVoice used here.
 * @typedef {{
 *   along: number,
 *   offset: number,
 *   next: number,
 *   toNext: number,
 *   offRoute: boolean,
 *   arrived: boolean,
 *   said: string[],
 * }} GuideState After a fix: along, metres walked along the route; offset, metres from the route; next, index in the
 *   steps of the next step to do; toNext, metres to it; said, what this fix made the guide say.
 * @typedef {{
 *   speaker?: Speaker,
 *   onOffRoute?: (info: {lon: number, lat: number, offset: number, along: number}) => void,
 *   onArrive?: () => void,
 *   onSay?: (text: string) => void,
 *   far?: number,
 *   near?: number,
 *   offRoute?: number,
 *   offRouteFixes?: number,
 * }} GuideOptions
 */

/**
 * Choose the voice to speak a language with. Chinese: Mandarin of mainland China first, then any Chinese, French,
 * English. French: fr-FR, then any French. English: en-GB, then any English. A French or English text never goes to a
 * voice of another language.
 * @param {VoiceLike[]} voices The voices of the device.
 * @param {'zh' | 'fr' | 'en'} [lang] The language of the text; the interface language by default.
 * @returns {VoiceLike | null} The chosen voice, or null when none fits.
 */
export function pickVoice(voices, lang = currentLang()) {
  /** @type {VoiceLike[]} */
  const list = Array.isArray(voices) ? voices : [];
  /**
   * Give the lower-case language tag of a voice with "-" as separator.
   * @param {VoiceLike} voice The voice.
   * @returns {string} For example "zh-cn".
   */
  /** @type {(voice: VoiceLike) => string} */
  const tag = (voice) => String((voice && voice.lang) || '').toLowerCase().replace('_', '-');
  /** @type {Array<(code: string) => boolean>} */
  const wishes = lang === 'fr'
    ? [(code) => code === 'fr-fr', (code) => code.startsWith('fr')]
    : lang === 'en'
      ? [(code) => code === 'en-gb', (code) => code.startsWith('en')]
      : [
        (code) => code === 'zh-cn' || code.startsWith('zh-hans') || code.startsWith('cmn'),
        (code) => code.startsWith('zh'),
        (code) => code.startsWith('fr'),
        (code) => code.startsWith('en'),
      ];
  for (const wish of wishes) {
    /** @type {VoiceLike[]} */
    const fits = list.filter((voice) => wish(tag(voice)));
    if (fits.length) return fits.find((voice) => voice.default) || fits[0];
  }
  return null;
}

/**
 * Make a speaker on the browser's speech synthesis, or a silent one where there is none.
 * @param {{synth?: unknown, Utterance?: unknown}} [env] Stand-ins for window.speechSynthesis and
 *   window.SpeechSynthesisUtterance (tests); by default the global ones.
 * @returns {Speaker} The speaker.
 */
export function createSpeaker(env = {}) {
  /** @type {{speak: (u: unknown) => void, cancel: () => void, getVoices?: () => VoiceLike[]} | null} */
  const synth = /** @type {any} */ (env.synth !== undefined ? env.synth : globalThis.speechSynthesis) || null;
  /** @type {(new (text: string) => {lang: string, voice: unknown, rate: number}) | null} */
  const Utterance = /** @type {any} */ (env.Utterance !== undefined ? env.Utterance : globalThis.SpeechSynthesisUtterance) || null;
  if (!synth || typeof synth.speak !== 'function' || typeof Utterance !== 'function') {
    return { available: false, speak: () => false, cancel: () => {} };
  }
  return {
    available: true,
    /**
     * Say a sentence.
     * @param {string} text The sentence, in the language of the interface.
     * @param {boolean} [urgent] Drop what is still queued first.
     * @returns {boolean} True when it was handed to the speech synthesis.
     */
    speak(text, urgent = false) {
      try {
        if (urgent) synth.cancel();
        /** @type {{lang: string, voice: unknown, rate: number}} */
        const utterance = new Utterance(text);
        /* voices can load late, so the choice is made at each sentence */
        /** @type {VoiceLike | null} */
        const voice = pickVoice(typeof synth.getVoices === 'function' ? synth.getVoices() : []);
        utterance.lang = voice ? voice.lang : LANG_TAGS[currentLang()];
        if (voice) utterance.voice = voice;
        utterance.rate = 1;
        synth.speak(utterance);
        return true;
      } catch {
        return false;
      }
    },
    /**
     * Stop speaking and drop the queue.
     * @returns {void}
     */
    cancel() {
      try {
        synth.cancel();
      } catch {
        /* nothing to stop */
      }
    },
  };
}

/**
 * Find where a position lies along a line: the nearest point of the line, searched among legs within a range.
 * @param {Line} line The route in local metres.
 * @param {{x: number, y: number}} p The position in the same metres.
 * @param {number} from Search legs that end at or after this distance along the line...
 * @param {number} to ...and start at or before this one.
 * @returns {{along: number, offset: number}} Metres along the line and metres from it (Infinity when no leg is in range).
 */
export function project(line, p, from = -Infinity, to = Infinity) {
  /** @type {{along: number, offset: number}} */
  let best = { along: 0, offset: Infinity };
  for (/** @type {number} */ let i = 0; i < line.points.length - 1; i += 1) {
    if (line.cum[i + 1] < from || line.cum[i] > to) continue;
    /** @type {{x: number, y: number}} */
    const a = line.points[i];
    /** @type {{x: number, y: number}} */
    const b = line.points[i + 1];
    /** @type {number} */
    const dx = b.x - a.x;
    /** @type {number} */
    const dy = b.y - a.y;
    /** @type {number} */
    const span = dx * dx + dy * dy;
    /** @type {number} */
    const t = span > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / span)) : 0;
    /** @type {number} */
    const offset = Math.hypot(p.x - (a.x + dx * t), p.y - (a.y + dy * t));
    if (offset < best.offset) best = { along: line.cum[i] + t * (line.cum[i + 1] - line.cum[i]), offset };
  }
  if (line.points.length === 1) best = { along: 0, offset: Math.hypot(p.x - line.points[0].x, p.y - line.points[0].y) };
  return best;
}

/**
 * Make a guide for one route. Create a new one after re-routing.
 * @param {RouteInput} route The route the steps were made from (walkRouteDetail() of js/walk-route.js).
 * @param {WalkStep[]} steps Its steps (walkSteps() of js/walk-steps.js).
 * @param {GuideOptions} [options] Speaker, callbacks and distances.
 * @returns {{update: (fix: Fix) => GuideState, state: () => GuideState, stop: () => void}} The guide: update() takes
 *   each new position; stop() silences it for good.
 */
export function createVoiceGuide(route, steps, options = {}) {
  /** @type {Line} */
  const line = toLine(route);
  /** @type {Speaker} */
  const speaker = options.speaker || createSpeaker();
  /** @type {number} */
  const far = options.far ?? FAR;
  /** @type {number} */
  const near = options.near ?? NEAR;
  /** @type {number} */
  const offLimit = options.offRoute ?? OFF_ROUTE;
  /** @type {number} */
  const offFixes = options.offRouteFixes ?? OFF_ROUTE_FIXES;
  /** @type {Set<string>} */
  const done = new Set();
  /** @type {GuideState} */
  let current = { along: 0, offset: NaN, next: steps.length > 1 ? 1 : 0, toNext: steps.length > 1 ? steps[1].along : 0, offRoute: false, arrived: false, said: [] };
  /** @type {boolean} */
  let started = false;
  /** @type {boolean} */
  let stopped = false;
  /** @type {number} */
  let badFixes = 0;

  /**
   * Say a sentence once per key, and keep it in the state of this fix.
   * @param {string} key What the sentence is about, so it is never said twice.
   * @param {string} text The sentence.
   * @param {string[]} said The sentences of this fix.
   * @param {boolean} urgent Drop what is still queued first.
   * @returns {void}
   */
  function say(key, text, said, urgent) {
    if (done.has(key) || !text) return;
    done.add(key);
    said.push(text);
    speaker.speak(text, urgent);
    if (options.onSay) options.onSay(text);
  }

  /**
   * Take a new position and say what is due.
   * @param {Fix} fix The position.
   * @returns {GuideState} Progress after this position.
   */
  function update(fix) {
    /** @type {string[]} */
    const said = [];
    if (stopped || current.arrived || !steps.length || line.points.length < 2) {
      current = { ...current, said };
      return current;
    }
    /** @type {{x: number, y: number}} */
    const p = { x: (fix.lon - line.lon0) * line.kx, y: (fix.lat - line.lat0) * METRES_PER_DEGREE };
    /** @type {{along: number, offset: number}} */
    let spot = started ? project(line, p, current.along - WINDOW_BACK, current.along + WINDOW_AHEAD) : { along: 0, offset: Infinity };
    if (spot.offset > offLimit) {
      /** @type {{along: number, offset: number}} */
      const anywhere = project(line, p);
      if (anywhere.offset < spot.offset) spot = anywhere;
    }
    /** @type {boolean} */
    const vague = Number.isFinite(fix.accuracy) && /** @type {number} */ (fix.accuracy) > 1.5 * offLimit;
    if (spot.offset > offLimit) {
      if (!vague) badFixes += 1;
      if (badFixes >= offFixes && !current.offRoute) {
        current = { ...current, offRoute: true, offset: spot.offset };
        say(`off:${spot.along.toFixed(0)}`, t('voice.off'), said, true);
        if (options.onOffRoute) options.onOffRoute({ lon: fix.lon, lat: fix.lat, offset: spot.offset, along: current.along });
      }
      current = { ...current, offset: spot.offset, said };
      return current;
    }
    badFixes = 0;
    if (!started) {
      started = true;
      say('step:0', steps[0].text, said, false);
    }
    /** @type {number} */
    let next = current.next;
    while (next < steps.length - 1 && spot.along >= steps[next].along + PASSED) {
      /* a step just passed: say how far the walk goes now, unless the next step is about to be announced anyway */
      /** @type {WalkStep} */
      const passed = steps[next];
      next += 1;
      /** @type {number} */
      const left = steps[next].along - spot.along;
      if (left > far + 20 && passed.meters > 0) {
        say(`go:${next - 1}`, passed.street ? t('voice.along', { street: passed.street, distance: sayMeters(left) }) : t('voice.ahead', { distance: sayMeters(left) }), said, false);
      }
    }
    /** @type {WalkStep} */
    const target = steps[next];
    /** @type {number} */
    const toNext = Math.max(0, target.along - spot.along);
    /** @type {boolean} */
    let arrived = false;
    if (next > 0) {
      if (toNext <= near + SLACK) {
        done.add(`far:${next}`);
        say(`near:${next}`, target.cue, said, true);
        if (target.kind === 'arrive') arrived = true;
      } else if (toNext <= far + SLACK) {
        say(`far:${next}`, t('voice.soon', { distance: sayMeters(toNext), cue: currentLang() === 'zh' ? target.cue : target.cue.charAt(0).toLowerCase() + target.cue.slice(1) }), said, false);
      }
    }
    current = { along: spot.along, offset: spot.offset, next, toNext, offRoute: false, arrived, said };
    if (arrived && options.onArrive) options.onArrive();
    return current;
  }

  return {
    update,
    /**
     * Give the progress after the last position.
     * @returns {GuideState} The state.
     */
    state: () => current,
    /**
     * Silence the guide for good.
     * @returns {void}
     */
    stop: () => {
      stopped = true;
      speaker.cancel();
    },
  };
}
