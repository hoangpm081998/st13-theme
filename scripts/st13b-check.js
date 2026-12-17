// Self-check for the ST13B pure rules (draw.js + st13b-rules.js). No DB:
//   node scripts/st13b-check.js
const assert = require('assert');
const crypto = require('crypto');
const d = require('../draw');
const r = require('../st13b-rules');

// ---- draw table ----
assert.strictEqual(d.SLOTS.reduce((s, x) => s + x.weight, 0), 10000);
assert.deepStrictEqual(d.oddsByTier(d.SLOTS), [
  { tier: 0, percent: 46 }, { tier: 1, percent: 35 }, { tier: 2, percent: 12 },
  { tier: 3, percent: 6 }, { tier: 4, percent: 1 },
]);
const golden = d.weightsFor({ golden: true, pity: 0 });
assert.ok(golden.every((s) => s.tier > 0));
const gOdds = d.oddsByTier(golden);
assert.strictEqual(gOdds.find((o) => o.tier === 1).percent, 64.8);   // 3500 / 5400
assert.strictEqual(gOdds.find((o) => o.tier === 4).percent, 1.9);    // 100 / 5400
const pity = d.weightsFor({ golden: true, pity: 20 });
assert.ok(pity.every((s) => s.tier >= 3) && pity.some((s) => s.id === 'gem1000'), 'pity beats golden');
assert.strictEqual(d.weightsFor({ golden: false, pity: 19 }), d.SLOTS);
assert.strictEqual(d.pickSlot(d.SLOTS, () => 0).id, 'gem50');
assert.strictEqual(d.pickSlot(d.SLOTS, () => 9999).id, 'gem1000');
assert.strictEqual(d.pickSlot(d.SLOTS, () => 4600).id, 'gem100');
assert.strictEqual(d.nextPity(5, { tier: 3 }), 0);
assert.strictEqual(d.nextPity(5, { tier: 2 }), 6);

// Distribution sanity over the real RNG.
const N = 200000;
const hits = new Map();
for (let i = 0; i < N; i++) {
  const s = d.pickSlot(d.SLOTS);
  hits.set(s.tier, (hits.get(s.tier) || 0) + 1);
}
for (const { tier, percent } of d.oddsByTier(d.SLOTS)) {
  assert.ok(Math.abs((hits.get(tier) / N) * 100 - percent) < 0.5, `tier ${tier} off`);
}

// Mystery: 60% diamonds 150..400, 40% items 1/3 each.
const m = { diamonds: 0, icons: 0, widgets: 0, theme: 0 };
const amounts = new Set();
for (let i = 0; i < 100000; i++) {
  const x = d.mysteryRoll(crypto.randomInt);
  m[x.kind]++;
  if (x.kind === 'diamonds') amounts.add(x.amount);
}
assert.ok(m.diamonds / 1e5 > 0.58 && m.diamonds / 1e5 < 0.62, 'mystery diamonds share');
for (const k of ['icons', 'widgets', 'theme']) assert.ok(m[k] / 1e5 > 0.12 && m[k] / 1e5 < 0.147, `mystery ${k} share`);
assert.deepStrictEqual([...amounts].sort((a, b) => a - b), [150, 200, 250, 300, 350, 400]);

// Item pool.
const rows = [{ id: 'a', price: 100 }, { id: 'b', price: 0 }, { id: 'c', price: 100 }];
assert.deepStrictEqual(d.eligibleThemes('icons', rows, new Set(['c:bundle'])).map((x) => x.id), ['a']);
assert.deepStrictEqual(d.eligibleThemes('theme', rows, new Set(['a:icons'])).map((x) => x.id), ['a', 'c']);
assert.deepStrictEqual(d.eligibleThemes('widgets', rows, new Set(['a'])).map((x) => x.id), ['c']);
assert.deepStrictEqual(d.unlockKeysFor('theme', 'a'), ['a:bundle', 'a:icons', 'a:widgets']);
assert.deepStrictEqual(d.unlockKeysFor('icons', 'a'), ['a:icons']);
assert.strictEqual(d.publicSlots().find((s) => s.id === 'theme').amount, 250);
assert.strictEqual(d.publicSlots().find((s) => s.id === 'mystery').amount, 0);

// ---- spend targets ----
const t = r.parseTarget;
assert.deepStrictEqual(t('a#wallpaper', 'bundle'), { baseId: 'a', priceKey: 'wallpaper', keys: ['a#wallpaper:bundle'], coveredBy: ['a:bundle', 'a'] });
assert.deepStrictEqual(t('a#clock', 'widgets'), { baseId: 'a', priceKey: 'widget', keys: ['a#clock:widgets'], coveredBy: ['a:widgets', 'a:bundle', 'a'] });
assert.deepStrictEqual(t('a', 'icons').keys, ['a:icons']);
assert.deepStrictEqual(t('a', 'widgets').keys, ['a:widgets']);
assert.deepStrictEqual(t('a', 'bundle').keys, ['a:bundle', 'a:icons', 'a:widgets']);
assert.deepStrictEqual(t('cc', 'control_center'), { baseId: 'cc', priceKey: 'controlCenter', keys: ['cc:control_center'], coveredBy: [] });
for (const [id, part] of [['A B', 'icons'], ['a', 'foo'], ['a#clock', 'icons'], ['a#', 'widgets'], ['#x', 'widgets'], ['a#b#c', 'widgets'], ['x'.repeat(65), 'icons']]) {
  assert.strictEqual(t(id, part), null, `${id}/${part} must be rejected`);
}

// ---- prices + config ----
const P = r.DEFAULTS.prices;
assert.strictEqual(r.resolvePrice(null, 'icons', P), 100);
assert.strictEqual(r.resolvePrice({ price_icons: 0 }, 'icons', P), 0);
assert.strictEqual(r.resolvePrice({ price_icons: null }, 'icons', P), 100);
assert.strictEqual(r.resolvePrice({ price_bundle: 300 }, 'bundle', P), 300);
assert.strictEqual(r.resolvePrice({ price: null }, 'controlCenter', P), 100);
assert.strictEqual(r.validateConfig({ watchAdCap: 101 }).errors.length, 1);
assert.strictEqual(r.validateConfig({ prices: { icons: -1 } }).errors.length, 1);
assert.strictEqual(r.validateConfig({ checkinRewards: [] }).errors.length, 1);
const def = r.validateConfig({}).config;
assert.strictEqual(def.checkinRewards[6], 2000);
assert.strictEqual(def.prices.bundle, 250);
assert.strictEqual(r.validateConfig({ packs: [{ productId: 'x', amount: 1 }] }).config.packs[0].amount, 5000, 'packs are not admin-editable');
assert.strictEqual(r.validateConfig({ prices: { icons: 120 } }).config.prices.widgets, 150, 'partial prices keep defaults');

console.log('st13b ok');
