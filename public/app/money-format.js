// Prices as the pages write them (D-060, D-061): the products table, the
// preview of a mass operation and the operation's details on every page. Kept
// apart from products.js so that a page without the table does not load it.

// A DECIMAL from the mirror ("80.0000") as a plain number: at least two
// decimals, none of the trailing zeros past them, no currency sign - what a
// price shows while the shop has no currency (D-060). Done on the string,
// never through a float.
export function formatMoney(value) {
  if (value === null || value === undefined || value === '') return '';
  const text = String(value).trim();
  if (!/^-?\d+(\.\d+)?$/.test(text)) return text;
  const [whole, fraction = ''] = text.split('.');
  return `${whole}.${fraction.replace(/0+$/, '').padEnd(2, '0')}`;
}

// The language the staff member chose for the Shopify admin (D-061): App
// Bridge's shopify.config.locale, a BCP 47 tag such as 'fr-FR', there as soon
// as the page runs (S-50). Without App Bridge, or with anything Intl does not
// take for a tag, it is undefined - the browser's language. A bad tag must not
// reach Intl: it throws RangeError there, and the whole table stays undrawn.
export function adminLocale(config = globalThis.shopify?.config) {
  const tag = config?.locale;
  if (typeof tag !== 'string' || tag === '') return undefined;
  try {
    return Intl.getCanonicalLocales(tag)[0];
  } catch {
    return undefined;
  }
}

// A price in the shop's currency (D-060), written in the admin's language
// (D-061): the currency's own number of decimals at least, and up to four, so
// a price from DECIMAL(18,4) is never rounded for show. Without a currency -
// the list did not bring one, or it is not a code Intl knows - the plain
// number of formatMoney.
const priceFormats = new Map();

function priceFormat(currency, locale) {
  const key = `${locale ?? ''}|${currency}`;
  if (!priceFormats.has(key)) {
    let format = null;
    try {
      const standard = new Intl.NumberFormat(locale, {style: 'currency', currency});
      const least = standard.resolvedOptions().minimumFractionDigits;
      format = new Intl.NumberFormat(locale, {
        style: 'currency',
        currency,
        minimumFractionDigits: least,
        maximumFractionDigits: Math.max(least, 4),
      });
    } catch {
      format = null;
    }
    priceFormats.set(key, format);
  }
  return priceFormats.get(key);
}

export function formatPrice(value, currency = null, {locale = undefined} = {}) {
  const plain = formatMoney(value);
  if (plain === '' || !currency) return plain;
  const format = priceFormat(currency, locale);
  const amount = Number(plain);
  return format && Number.isFinite(amount) ? format.format(amount) : plain;
}
