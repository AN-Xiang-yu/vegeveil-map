/**
 * The words of the diet card shown to restaurant staff (忌口卡), in French, English and Chinese. They are written for
 * the staff, not translated from the interface, so they live here as data and not in the string tables: the card is
 * read in the language the staff reads, whatever the language of the app.
 *
 * Rules the texts follow:
 * - 五辛 is the full list everywhere: 葱、蒜、韭菜、洋葱、薤（藠头）、兴渠 (in French: ail, oignon, oignon vert,
 *   échalote, poireau, ciboulette, asa-fœtida).
 * - For a strict diet (every base but 有素就行) the card adds the hidden animal products a kitchen may not think of:
 *   no meat or fish broth, no animal fat, no gelatine, no fish sauce.
 * - French uses the polite vous (the card speaks to a stranger) and French typography: a no-break space before
 *   : ; ? ! and inside « ».
 */

/**
 * @typedef {'fr' | 'en' | 'zh'} CardLang
 * @typedef {{base: Record<string, string>, avoid: Record<string, string>, strict: string, close: string, name: string}} CardWords
 */

/** @type {Record<CardLang, CardWords>} */
const WORDS = {
  fr: {
    name: 'Français',
    base: {
      vegan: 'Je suis végane\u00a0: je ne mange ni viande, ni poisson, ni œufs, ni produits laitiers, ni miel.',
      'ovo-lacto': 'Je suis végétarien(ne)\u00a0: je ne mange ni viande ni poisson. Je mange des œufs et des produits laitiers.',
      lacto: 'Je suis végétarien(ne)\u00a0: je ne mange ni viande, ni poisson, ni œufs. Je mange des produits laitiers.',
      ovo: 'Je suis végétarien(ne)\u00a0: je ne mange ni viande, ni poisson, ni produits laitiers. Je mange des œufs.',
      flex: 'Je ne mange ni viande ni poisson.',
    },
    avoid: {
      allium: "Je ne mange pas d'ail, d'oignon, d'oignon vert, d'échalote, de poireau, de ciboulette ni d'asa-fœtida.",
      alcohol: "Pas d'alcool, y compris dans la cuisson.",
      honey: 'Pas de miel.',
      spicy: 'Pas de piment.',
      gluten: 'Pas de gluten (blé, orge, seigle).',
      nuts: 'Pas de fruits à coque (noix, amandes, noisettes).',
      peanuts: "Pas d'arachides.",
      soy: 'Pas de soja.',
      sesame: 'Pas de sésame.',
      mustard: 'Pas de moutarde.',
      celery: 'Pas de céleri.',
    },
    strict: 'Pas de bouillon de viande ou de poisson, pas de graisse animale, pas de gélatine, pas de sauce de poisson.',
    close: "Pourriez-vous m'indiquer les plats qui me conviennent\u00a0? Merci beaucoup.",
  },
  en: {
    name: 'English',
    base: {
      vegan: "I am vegan: I don't eat meat, fish, eggs, dairy products or honey.",
      'ovo-lacto': "I am vegetarian: I don't eat meat or fish. I do eat eggs and dairy products.",
      lacto: "I am vegetarian: I don't eat meat, fish or eggs. I do eat dairy products.",
      ovo: "I am vegetarian: I don't eat meat, fish or dairy products. I do eat eggs.",
      flex: "I don't eat meat or fish.",
    },
    avoid: {
      allium: "I don't eat garlic, onions, spring onions, shallots, leeks, chives or asafoetida.",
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
    },
    strict: 'No meat or fish stock, no animal fat, no gelatine, no fish sauce.',
    close: 'Could you tell me which dishes I can eat? Thank you.',
  },
  zh: {
    name: '中文',
    base: {
      vegan: '我吃纯素：不吃肉、鱼、蛋、奶制品和蜂蜜。',
      'ovo-lacto': '我吃蛋奶素：不吃肉和鱼，吃蛋和奶制品。',
      lacto: '我吃奶素：不吃肉、鱼和蛋，吃奶制品。',
      ovo: '我吃蛋素：不吃肉、鱼和奶制品，吃蛋。',
      flex: '我不吃肉和鱼。',
    },
    avoid: {
      allium: '不吃五辛：葱、蒜、韭菜、洋葱、薤（藠头）、兴渠。',
      alcohol: '不喝酒，菜里也不放酒。',
      honey: '不吃蜂蜜。',
      spicy: '不吃辣。',
      gluten: '不吃麸质（小麦、大麦、黑麦）。',
      nuts: '不吃坚果（核桃、杏仁、榛子）。',
      peanuts: '不吃花生。',
      soy: '不吃大豆。',
      sesame: '不吃芝麻。',
      mustard: '不吃芥末。',
      celery: '不吃芹菜。',
    },
    strict: '不用肉汤或鱼汤，不用动物油，不用明胶，不用鱼露。',
    close: '请告诉我哪些菜可以吃，谢谢。',
  },
};

/** The languages the card can show, in the order of its switch. @type {CardLang[]} */
export const CARD_LANGS = ['fr', 'en', 'zh'];

/**
 * Tell whether the base diet already rules out a thing to avoid (honey for a vegan), so the card does not say it twice.
 * @param {string} base The base diet code.
 * @param {string} code The avoid code.
 * @returns {boolean} True when the base covers it.
 */
function covered(base, code) {
  return base === 'vegan' && code === 'honey';
}

/**
 * Write the card's note for a profile in one language: the base diet, the things avoided, the hidden animal products
 * for a strict diet, and the request.
 * @param {{base: string, avoid: string[]}} profile The profile.
 * @param {CardLang} lang The language.
 * @param {boolean} [withClose] False to leave out the closing request (default true).
 * @returns {string} The sentences, joined by a space ('' between Chinese sentences).
 */
export function cardNote(profile, lang, withClose = true) {
  /** @type {CardWords} */
  const words = WORDS[lang] || WORDS.fr;
  /** @type {string[]} */
  const parts = [words.base[profile.base] || words.base['ovo-lacto']];
  for (const code of Array.isArray(profile.avoid) ? profile.avoid : []) {
    if (!covered(profile.base, code) && words.avoid[code]) parts.push(words.avoid[code]);
  }
  if (profile.base !== 'flex') parts.push(words.strict);
  if (withClose) parts.push(words.close);
  return parts.join(lang === 'zh' ? '' : ' ');
}

/**
 * Give the name of a card language as its readers write it.
 * @param {CardLang} lang The language.
 * @returns {string} "Français", "English" or "中文".
 */
export function cardLangName(lang) {
  return (WORDS[lang] || WORDS.fr).name;
}
