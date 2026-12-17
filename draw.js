// ST13B Lucky Draw ("Lucky Stage"), modelled on ST18's spin v3 (lucky-spin-logic.md):
// weighted slots summing to 10000, rarity tiers the app colours (0 Thường, 1 Hiếm,
// 2 Sử thi, 3 Huyền thoại, 4 Thần thoại), a pity counter, golden days and a mystery box.
// Item slots unlock a random theme part the device does not own yet; when it owns them
// all the slot pays `fallback` diamonds instead (`converted: true`).
// Pure functions only — routes live in st13b.js.
const crypto = require('crypto');

// Reel order = this order (the app lays the strip out left to right).
const SLOTS = Object.freeze([
  { id: 'gem50',   kind: 'diamonds', amount: 50,   tier: 0, weight: 2600 },
  { id: 'gem80',   kind: 'diamonds', amount: 80,   tier: 0, weight: 2000 },
  { id: 'gem100',  kind: 'diamonds', amount: 100,  tier: 1, weight: 1500 },
  { id: 'gem150',  kind: 'diamonds', amount: 150,  tier: 1, weight: 1200 },
  { id: 'icons',   kind: 'icons',    fallback: 100, tier: 1, weight: 800 },
  { id: 'gem200',  kind: 'diamonds', amount: 200,  tier: 2, weight: 450 },
  { id: 'widgets', kind: 'widgets',  fallback: 150, tier: 2, weight: 500 },
  { id: 'mystery', kind: 'mystery',                 tier: 2, weight: 250 },
  { id: 'gem300',  kind: 'diamonds', amount: 300,  tier: 3, weight: 350 },
  { id: 'theme',   kind: 'theme',    fallback: 250, tier: 3, weight: 250 },
  { id: 'gem1000', kind: 'diamonds', amount: 1000, tier: 4, weight: 100 },
]);

// After this many draws in a row below Huyền thoại, the next one comes from tier >= 3 only.
const PITY_LIMIT = 20;
// Mystery box item branch with nothing left to win.
const MYSTERY_FALLBACK = 300;
const ITEM_KINDS = ['icons', 'widgets', 'theme'];

/** Slots in play: pity wins over golden (ST18 3.3); golden drops tier 0. */
function weightsFor({ golden, pity }) {
  if (pity >= PITY_LIMIT) return SLOTS.filter((s) => s.tier >= 3);
  return golden ? SLOTS.filter((s) => s.tier > 0) : SLOTS;
}

function pickSlot(slots, randomInt = crypto.randomInt) {
  let r = randomInt(slots.reduce((sum, s) => sum + s.weight, 0));
  for (const s of slots) {
    if (r < s.weight) return s;
    r -= s.weight;
  }
  return slots[slots.length - 1];
}

const nextPity = (pity, slot) => (slot.tier >= 3 ? 0 : pity + 1);

/** ST18 mystery: 60% diamonds 150..400 step 50, 40% a random item kind (1/3 each). */
function mysteryRoll(randomInt = crypto.randomInt) {
  const branch = randomInt(10);
  if (branch < 6) return { kind: 'diamonds', amount: 150 + 50 * randomInt(6) };
  return { kind: ITEM_KINDS[randomInt(ITEM_KINDS.length)] };
}

// Unlock keys follow /st13b/coin/spend: `id:bundle` comes with `id:icons` + `id:widgets`;
// a bare id is the legacy full-unlock marker some old local seeds still carry.
const OWNED_BY = {
  icons:   (id) => [id, `${id}:icons`, `${id}:bundle`],
  widgets: (id) => [id, `${id}:widgets`, `${id}:bundle`],
  theme:   (id) => [id, `${id}:bundle`],
};

const ownsPart = (kind, id, ownedKeys) => OWNED_BY[kind](id).some((k) => ownedKeys.has(k));

/** rows = [{id, price, ...}] with the price already resolved; free parts are not prizes. */
const eligibleThemes = (kind, rows, ownedKeys) =>
  rows.filter((row) => row.price > 0 && !ownsPart(kind, row.id, ownedKeys));

function unlockKeysFor(kind, id) {
  if (kind === 'theme') return [`${id}:bundle`, `${id}:icons`, `${id}:widgets`];
  return [`${id}:${kind}`];
}

/** Percent per tier, one decimal, tiers that are in play only. */
function oddsByTier(slots) {
  const total = slots.reduce((sum, s) => sum + s.weight, 0);
  const byTier = new Map();
  for (const s of slots) byTier.set(s.tier, (byTier.get(s.tier) || 0) + s.weight);
  return [...byTier.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([tier, w]) => ({ tier, percent: Math.round((w * 1000) / total) / 10 }));
}

/** What the app needs to lay out the reel. */
const publicSlots = (slots = SLOTS) => slots.map(({ id, kind, amount, fallback, tier, weight }) =>
  ({ id, kind, amount: amount ?? fallback ?? 0, tier, weight }));

module.exports = {
  SLOTS, PITY_LIMIT, MYSTERY_FALLBACK,
  weightsFor, pickSlot, nextPity, mysteryRoll, ownsPart, eligibleThemes, unlockKeysFor, oddsByTier, publicSlots,
};
