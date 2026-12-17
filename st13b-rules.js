// ST13B economy rules that need no DB: config defaults/validation and spend pricing.
// Routes live in st13b.js; checked by scripts/st13b-check.js.

// Competitor-matched (spec 2026-12-16 §5.3). Admin edits everything but `packs`
// (Play product ids must match the Play Console, so they change with a deploy).
const DEFAULTS = Object.freeze({
  initialGrant: 100,
  checkinRewards: Object.freeze([20, 30, 40, 50, 60, 80, 2000]),
  watchAdAmount: 100,
  watchAdCap: 10,
  dailyGiftAmount: 10,
  rateUsAmount: 200,
  notifBonusAmount: 100,
  fsiBonusAmount: 100,
  drawAdCap: 3,
  prices: Object.freeze({ wallpaper: 50, icons: 100, widget: 50, widgets: 150, bundle: 250, controlCenter: 100 }),
  packs: Object.freeze([
    Object.freeze({ productId: 'diamonds_pack_4', amount: 5000 }),
    Object.freeze({ productId: 'diamonds_pack_3', amount: 2500 }),
    Object.freeze({ productId: 'diamonds_pack_2', amount: 1500 }),
    Object.freeze({ productId: 'diamonds_pack_1', amount: 700 }),
  ]),
});

const AMOUNT_KEYS = ['initialGrant', 'watchAdAmount', 'dailyGiftAmount', 'rateUsAmount', 'notifBonusAmount', 'fsiBonusAmount'];
const CAP_KEYS = ['watchAdCap', 'drawAdCap'];
const isIntIn = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

/** Merge a (partial) admin config over DEFAULTS. Unknown keys are dropped. */
function validateConfig(input) {
  const src = input && typeof input === 'object' ? input : {};
  const errors = [];
  const config = {};
  for (const k of AMOUNT_KEYS) {
    const v = k in src ? src[k] : DEFAULTS[k];
    if (!isIntIn(v, 0, 100000)) errors.push(`${k} must be an integer 0..100000`);
    config[k] = v;
  }
  for (const k of CAP_KEYS) {
    const v = k in src ? src[k] : DEFAULTS[k];
    if (!isIntIn(v, 0, 100)) errors.push(`${k} must be an integer 0..100`);
    config[k] = v;
  }
  const rewards = 'checkinRewards' in src ? src.checkinRewards : DEFAULTS.checkinRewards;
  if (!Array.isArray(rewards) || rewards.length < 1 || rewards.length > 30 || !rewards.every((v) => isIntIn(v, 0, 100000))) {
    errors.push('checkinRewards must be 1..30 integers 0..100000');
  }
  config.checkinRewards = Array.isArray(rewards) ? [...rewards] : [];
  config.prices = {};
  const prices = src.prices && typeof src.prices === 'object' ? src.prices : {};
  for (const k of Object.keys(DEFAULTS.prices)) {
    const v = k in prices ? prices[k] : DEFAULTS.prices[k];
    if (!isIntIn(v, 0, 100000)) errors.push(`prices.${k} must be an integer 0..100000`);
    config.prices[k] = v;
  }
  config.packs = DEFAULTS.packs.map((p) => ({ ...p }));
  return errors.length ? { errors } : { config };
}

const ID_RE = /^[a-z0-9_]+$/;
const validId = (s) => typeof s === 'string' && s.length > 0 && s.length <= 64 && ID_RE.test(s);

// theme.json `categories` (hub filter chips): strings only, trimmed, deduped, at most 10 of up to 40 chars.
const themeCategories = (v) => (Array.isArray(v)
  ? [...new Set(v.filter((c) => typeof c === 'string').map((c) => c.trim()).filter((c) => c && c.length <= 40))].slice(0, 10)
  : []);

/**
 * What a spend of (themeId, part) buys, mirroring the app's unlock keys:
 *   <id>#wallpaper:bundle, <id>#<widget kind>:widgets, <id>:icons, <id>:widgets,
 *   <id>:bundle (+ :icons + :widgets), <ccId>:control_center.
 * keys[0] is the key that marks it owned; coveredBy = keys that already include it.
 */
function parseTarget(themeId, part) {
  if (typeof themeId !== 'string' || typeof part !== 'string') return null;
  const hash = themeId.indexOf('#');
  if (hash >= 0) {
    const baseId = themeId.slice(0, hash);
    const item = themeId.slice(hash + 1);
    if (!validId(baseId) || !validId(item)) return null;
    if (part === 'bundle' && item === 'wallpaper') {
      return { baseId, priceKey: 'wallpaper', keys: [themeId + ':bundle'], coveredBy: [`${baseId}:bundle`, baseId] };
    }
    if (part === 'widgets') {
      return { baseId, priceKey: 'widget', keys: [themeId + ':widgets'], coveredBy: [`${baseId}:widgets`, `${baseId}:bundle`, baseId] };
    }
    return null;
  }
  if (!validId(themeId)) return null;
  switch (part) {
    case 'icons':
      return { baseId: themeId, priceKey: 'icons', keys: [`${themeId}:icons`], coveredBy: [`${themeId}:bundle`, themeId] };
    case 'widgets':
      return { baseId: themeId, priceKey: 'widgets', keys: [`${themeId}:widgets`], coveredBy: [`${themeId}:bundle`, themeId] };
    case 'bundle':
      return { baseId: themeId, priceKey: 'bundle', keys: [`${themeId}:bundle`, `${themeId}:icons`, `${themeId}:widgets`], coveredBy: [themeId] };
    case 'control_center':
      return { baseId: themeId, priceKey: 'controlCenter', keys: [`${themeId}:control_center`], coveredBy: [] };
    default:
      return null;
  }
}

// st13b_themes price columns; st13b_control_centers has a single `price`.
const PRICE_COLUMN = {
  wallpaper: 'price_wallpaper', icons: 'price_icons', widget: 'price_widget',
  widgets: 'price_widgets', bundle: 'price_bundle', controlCenter: 'price',
};

/** The row's override when set (0 = free), else the config default. Never the client's cost. */
function resolvePrice(row, priceKey, prices) {
  const v = row ? row[PRICE_COLUMN[priceKey]] : null;
  return v === null || v === undefined ? prices[priceKey] : Number(v);
}

module.exports = { DEFAULTS, validateConfig, parseTarget, resolvePrice, PRICE_COLUMN, validId, themeCategories };
