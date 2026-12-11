/**
 * Exact search results (Theme settings > Search > Search results).
 *
 * Shopify's own search also matches descriptions, tags and variants, and its semantic search adds "related"
 * products, so "iphone 16" returns iPhone 13s and cases. Search syntax switches that off: this module asks for
 * products whose name, brand or product type contains every word the shopper typed, as
 * `(title:iphone OR vendor:iphone OR product_type:iphone) AND (title:16 OR vendor:16 OR product_type:16)`.
 * Shopify still does the matching, so counts, filters, sorting and paging stay right, and it already treats
 * plurals ("airpod", "airpods") as the same word.
 *
 * Each word's group also accepts:
 * - the word joined with its neighbour, so "mac book" finds "MacBook" and "air fryer" finds "Airfryer";
 * - the other words on its line of Theme settings > Search > Words that mean the same ("ps5, playstation 5");
 * - when a search form is sent, whole words that start with an unfinished last word, so "iph" finds iPhones.
 *
 * Search forms and theme links to the search page send the shopper's words unchanged; this rewrites them on
 * submit and on click. Without JavaScript the store's standard search runs. `snippets/search-words.liquid`
 * reads the shopper's words back out of each group's first `title:`, so each group starts with the word typed.
 */

const FIELDS = ['title', 'vendor', 'product_type'];

/** Words that rarely appear in product names ("case for iphone"), plus Shopify's search operators. */
const FILLER_WORDS = new Set(['and', 'or', 'not', 'the', 'for', 'with', 'of', 'to', 'in', 'on', 'at', 'by', 'from', 'an']);

/** Letters and digits; a dot between them stays, because Shopify keeps sizes such as "13.3" as one word. */
const WORD = /[\p{L}\p{N}]+(?:\.[\p{L}\p{N}]+)*/gu;

/** Possessive endings ("men's" becomes "men"), so no stray "s" has to match. */
const POSSESSIVE = /['’]\p{L}*/gu;

/** Links and forms with this attribute keep Shopify's standard search, such as "See similar products". */
const STANDARD_ATTRIBUTE = 'data-search-standard';

/** How long a search form waits for Shopify's suggestions to finish an unfinished word before searching anyway. */
const COMPLETION_TIMEOUT = 1500;

/** The most whole words an unfinished last word stands for. */
const MAX_COMPLETIONS = 3;

/** Limits that keep a query well within what Shopify accepts. */
const MAX_EXTRA_WORDS = 8;
const MAX_PHRASES = 4;

/**
 * Whether exact results are on. `snippets/scripts.liquid` sets it from the theme setting.
 * @returns {boolean}
 */
export function isExactSearchOn() {
  return Theme.search?.exact === true;
}

/**
 * The words of a text, without possessives, filler words or repeats.
 * @param {string} text
 * @returns {{ word: string, key: string }[]} Each word as typed, with its lowercase form as the key.
 */
function contentWords(text) {
  /** @type {{ word: string, key: string }[]} */
  const words = [];
  const seen = new Set();

  for (const [word] of text.replace(POSSESSIVE, '').matchAll(WORD)) {
    const key = word.toLowerCase();
    if (FILLER_WORDS.has(key) || seen.has(key)) continue;
    seen.add(key);
    words.push({ word, key });
  }

  return words;
}

/**
 * Theme settings > Search > Words that mean the same: one line per group, terms separated by commas (or "=").
 * @returns {string[][][]} Each group's terms, each term as its lowercase words.
 */
function wordListGroups() {
  const text = Theme.search?.wordList;
  if (typeof text !== 'string' || text.trim() === '') return [];

  return text
    .split(/\r?\n/)
    .map((line) =>
      line
        .split(/[,=]/)
        .map((term) => contentWords(term).map(({ key }) => key))
        .filter((term) => term.length > 0)
    )
    .filter((group) => group.length > 1);
}

/**
 * Where a term's words appear in a row among the shopper's words.
 * @param {string[]} keys - The shopper's words.
 * @param {string[]} term
 * @returns {number[]} The index of each match's first word.
 */
function findTerm(keys, term) {
  /** @type {number[]} */
  const starts = [];
  for (let start = 0; start + term.length <= keys.length; start++) {
    if (term.every((word, offset) => keys[start + offset] === word)) starts.push(start);
  }
  return starts;
}

/**
 * @param {string} word
 * @returns {string} The word in every searched field: `title:word OR vendor:word OR product_type:word`.
 */
function fieldTerms(word) {
  return FIELDS.map((field) => `${field}:${word}`).join(' OR ');
}

/**
 * Turns a shopper's words into an exact search query.
 * @param {string} text - What the shopper typed.
 * @param {string[]} [completions] - Whole words the last word may be the start of.
 * @returns {string | null} The query, or null when there is nothing to rewrite: an empty search, only filler
 *   words, or a query that already uses search syntax (such as `id:` lookups).
 */
export function toExactQuery(text, completions = []) {
  if (!text || text.includes(':')) return null;

  const words = contentWords(text);
  if (words.length === 0) return null;

  const keys = words.map(({ key }) => key);
  const extras = keys.map(() => ({ words: new Set(), phrases: new Map() }));

  // A word joined with its neighbour: both groups accept it, so the pair or the joined word matches
  for (let index = 0; index + 1 < keys.length; index++) {
    const joined = keys[index] + keys[index + 1];
    extras[index].words.add(joined);
    extras[index + 1].words.add(joined);
  }

  // Words that mean the same. A term of several words is accepted by each of its words' groups, which together
  // match either those words or the other term.
  for (const group of wordListGroups()) {
    for (const term of group) {
      for (const start of findTerm(keys, term)) {
        for (const other of group) {
          if (other === term) continue;
          for (let index = start; index < start + term.length; index++) {
            if (other.length === 1) extras[index].words.add(other[0]);
            else extras[index].phrases.set(other.join(' '), other);
          }
        }
      }
    }
  }

  const last = extras[extras.length - 1];
  for (const completion of completions) last.words.add(completion);

  return words
    .map(({ word, key }, index) => {
      const extra = extras[index];
      extra.words.delete(key);
      const parts = [word, ...[...extra.words].slice(0, MAX_EXTRA_WORDS)].map(fieldTerms);
      // A phrase's words are joined by a space, which Shopify reads as AND
      for (const phrase of [...extra.phrases.values()].slice(0, MAX_PHRASES)) {
        parts.push(`(${phrase.map((phraseWord) => `(${fieldTerms(phraseWord)})`).join(' ')})`);
      }
      return `(${parts.join(' OR ')})`;
    })
    .join(' AND ');
}

/**
 * The exact version of a search page address.
 * @param {string | URL} address - A search page address with the shopper's words in `q`.
 * @param {string[]} [completions] - Whole words the last word may be the start of.
 * @returns {URL | null} The rewritten address, or null when exact results are off or there is nothing to rewrite.
 */
export function exactSearchUrl(address, completions = []) {
  if (!isExactSearchOn()) return null;

  const url = new URL(address, location.origin);
  if (url.origin !== location.origin || url.pathname !== searchPath()) return null;

  const query = toExactQuery(url.searchParams.get('q') ?? '', completions);
  if (!query) return null;

  url.searchParams.set('q', query);
  return url;
}

/**
 * The exact version of a search page address for words just typed into a search box. Shopify can't match the
 * start of a word in search syntax, so this asks its suggestions which whole words an unfinished last word could
 * be ("iph" becomes "iphone"). A last word that is already whole, a slow answer or a failed request leaves it as
 * typed.
 * @param {string | URL} address - A search page address with the shopper's words in `q`.
 * @returns {Promise<URL | null>} The rewritten address, or null when exact results are off or there is nothing
 *   to rewrite.
 */
export async function exactSearchUrlForTypedWords(address) {
  const exactUrl = exactSearchUrl(address);
  if (!exactUrl) return null;

  const url = new URL(address, location.origin);
  try {
    const completions = await findCompletions(
      url.searchParams.get('q') ?? '',
      url.searchParams.get('options[unavailable_products]')
    );
    return completions.length > 0 ? exactSearchUrl(address, completions) ?? exactUrl : exactUrl;
  } catch {
    return exactUrl;
  }
}

/**
 * Whole words in Shopify's suggestions that start with the last word typed, most common first.
 * @param {string} text - What the shopper typed.
 * @param {string | null} unavailableProducts - Shopify's option for sold out products, when the form sends one.
 * @returns {Promise<string[]>} None when the last word is already a whole word in the suggestions.
 */
async function findCompletions(text, unavailableProducts) {
  const words = contentWords(text);
  const last = words[words.length - 1]?.key;
  if (!last || last.length < 2) return [];

  const url = new URL(`${Theme.routes.predictive_search_url}.json`, location.origin);
  url.searchParams.set('q', text);
  url.searchParams.set('resources[type]', 'product,query');
  url.searchParams.set('resources[limit]', '10');
  url.searchParams.set('resources[limit_scope]', 'each');
  if (unavailableProducts) url.searchParams.set('resources[options][unavailable_products]', unavailableProducts);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), COMPLETION_TIMEOUT);

  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) return [];

    const results = (await response.json())?.resources?.results ?? {};
    /** @type {string[]} */
    const texts = [
      ...(results.products ?? []).map(
        /** @param {{ title?: string, vendor?: string, type?: string }} product */
        (product) => `${product.title ?? ''} ${product.vendor ?? ''} ${product.type ?? ''}`
      ),
      ...(results.queries ?? []).map(/** @param {{ text?: string }} query */ (query) => query.text ?? ''),
    ];

    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const suggestion of texts) {
      for (const [token] of suggestion.replace(POSSESSIVE, '').matchAll(WORD)) {
        const key = token.toLowerCase();
        if (key === last) return [];
        if (key.startsWith(last)) counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }

    return [...counts]
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_COMPLETIONS)
      .map(([word]) => word);
  } finally {
    clearTimeout(timer);
  }
}

/** @returns {string} The search page path, including any language prefix such as `/fr/search`. */
function searchPath() {
  return new URL(Theme.routes.search_url, location.origin).pathname;
}

/**
 * Sends search forms to the exact results. Runs after the form's own handlers, which can still cancel it.
 * @param {SubmitEvent} event
 */
function handleSubmit(event) {
  const form = event.target;
  if (event.defaultPrevented || !(form instanceof HTMLFormElement)) return;
  if (form.method !== 'get' || form.hasAttribute(STANDARD_ATTRIBUTE)) return;

  const url = new URL(form.action, location.origin);
  for (const [name, value] of new FormData(form)) {
    if (typeof value === 'string') url.searchParams.append(name, value);
  }

  const exactUrl = exactSearchUrl(url);
  if (!exactUrl) return;

  event.preventDefault();
  exactSearchUrlForTypedWords(url).then(
    (typedUrl) => location.assign(typedUrl ?? exactUrl),
    () => location.assign(exactUrl)
  );
}

/**
 * Points links to the search page at the exact results just before the browser follows them, so a new tab or
 * window gets them too. Links carry whole words, such as suggested searches, so they aren't completed.
 * @param {MouseEvent} event
 */
function handleLinkActivation(event) {
  const target = event.target;
  if (!(target instanceof Element)) return;

  const link = target.closest('a[href]');
  if (!(link instanceof HTMLAnchorElement) || link.hasAttribute(STANDARD_ATTRIBUTE)) return;

  const exactUrl = exactSearchUrl(link.href);
  if (exactUrl) link.href = exactUrl.toString();
}

// A module runs once per page, so the script tag and predictive-search.js's import share these listeners.
if (isExactSearchOn()) {
  document.addEventListener('submit', handleSubmit);
  document.addEventListener('click', handleLinkActivation);
  document.addEventListener('auxclick', handleLinkActivation);
}
