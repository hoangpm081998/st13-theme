// End-to-end checks for /st13b/* against a LOCAL server + LOCAL database (fixtures are written
// with SQL, so this refuses any DATABASE_URL that is not on this machine).
//
//   # server already running on BASE_URL, same DATABASE_URL:
//   DATABASE_URL=postgres://…@127.0.0.1/… node scripts/st13b-smoke.js [legacy|wallet|draw|catalog ...]
//   # or start the server in this process (e.g. with an in-memory DB harness preloaded):
//   SMOKE_START_SERVER=1 node -r <harness> scripts/st13b-smoke.js
//
// Env: BASE_URL (default http://127.0.0.1:$PORT or 8787), SMOKE_ADMIN_EMAIL / SMOKE_ADMIN_PASSWORD
// (default dev@local / devpassword123, the local seed admin).
const assert = require('assert');
const crypto = require('crypto');
const AdmZip = require('adm-zip');

const dbUrl = process.env.DATABASE_URL || '';
const host = (() => { try { return new URL(dbUrl).hostname; } catch { return ''; } })();
if (!['127.0.0.1', 'localhost', '::1', 'pglite.invalid'].includes(host)) {
  console.error(`refusing to run: DATABASE_URL host "${host}" is not local`);
  process.exit(2);
}
if (process.env.SMOKE_START_SERVER) require('../server');
const { query } = require('../db');
const draw = require('../draw');

const BASE = process.env.BASE_URL || `http://127.0.0.1:${process.env.PORT || 8787}`;
const RUN = crypto.randomBytes(3).toString('hex');
const dev = (name) => `smoke_${RUN}_${name}`;
const rid = () => crypto.randomUUID();
let cookie = '';
const fakeIp = () => `10.${crypto.randomInt(256)}.${crypto.randomInt(256)}.${crypto.randomInt(1, 255)}`;

async function call(method, path, body, { raw = false, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
    method,
    redirect: 'manual',
    // A fresh client IP per call (server trusts one proxy hop) so the 120/min limiter doesn't trip the run.
    headers: { ...(body && !(body instanceof FormData) ? { 'content-type': 'application/json' } : {}), cookie, 'x-forwarded-for': fakeIp(), ...headers },
    body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
  });
  if (raw) return res;
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { _text: text }; }
  return { status: res.status, ...json };
}
const state = (d) => call('GET', `/st13b/coin/state?device_id=${d}`);
const post = (p, body) => call('POST', `/st13b/coin/${p}`, body);
const sql = (text, params) => query(text, params);

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(BASE + '/health')).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server not reachable at ' + BASE);
}

async function login() {
  if (cookie) return;
  const res = await fetch(BASE + '/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: process.env.SMOKE_ADMIN_EMAIL || 'dev@local', password: process.env.SMOKE_ADMIN_PASSWORD || 'devpassword123' }),
  });
  assert.strictEqual(res.status, 200, 'admin login');
  cookie = res.headers.get('set-cookie').split(';')[0];
}

async function fixtureTheme(id, prices = {}, status = 'published') {
  await sql(
    `INSERT INTO st13b_themes (id, name, bundle_version, bundle_sha256, bundle_size, bundle_path, status,
       price_wallpaper, price_icons, price_widget, price_widgets, price_bundle)
     VALUES ($1, $2, 1, 'x', 1, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, deleted_at = NULL`,
    [id, id, `st13b/themes/${id}/v1/bundle.zip`, status,
      prices.wallpaper ?? null, prices.icons ?? null, prices.widget ?? null, prices.widgets ?? null, prices.bundle ?? null],
  );
}
const setWallet = (d, setSql, params = []) => sql(`UPDATE st13b_coin_state SET ${setSql} WHERE device_id = $1`, [d, ...params]);

// ------------------------------------------------------------------ groups
const groups = {};

groups.legacy = async () => {
  const s = await call('GET', `/coin/state?device_id=${dev('legacy')}`);
  assert.deepStrictEqual(Object.keys(s).filter((k) => k !== 'status').sort(), [
    'balance', 'dailyCheckin', 'fsiBonusClaimed', 'lastCheckinDate', 'notifBonusClaimed', 'streakDay',
    'unlockedThemeIds', 'watchAdsCap', 'watchAdsToday', 'watchAdsTodayDate',
  ], 'legacy /coin/state keys unchanged');
  assert.deepStrictEqual(Object.keys(s.dailyCheckin).sort(), ['canClaimToday', 'dayInCycle', 'nextClaimDay', 'todayReward']);
  const m = await call('GET', '/manifest');
  assert.strictEqual(m.status, 200);
  const st13bIds = new Set((await call('GET', '/st13b/manifest')).themes.map((t) => t.id));
  assert.ok(!m.themes.some((t) => st13bIds.has(t.id) || t.id.startsWith('st13b_fixture_')), 'ST13B themes stay out of /manifest');
  assert.strictEqual((await call('GET', '/control-center/manifest')).status, 200);
  assert.strictEqual((await call('GET', '/st13b/coin/init')).status, 404, 'no /st13b/coin/init');
};

groups.wallet = async () => {
  const d = dev('w1');
  let s = await state(d);
  assert.strictEqual(s.balance, 100, 'new wallet = initialGrant');
  assert.strictEqual(s.prices.bundle, 250);
  assert.strictEqual(s.dailyCheckin.allRewards[6], 2000);
  assert.strictEqual(s.draw.slots.length, draw.SLOTS.length);

  let r = await post('checkin', { device_id: d });
  assert.ok(r.ok && r.awarded === 20 && r.balance === 120, 'checkin day 1');
  r = await post('checkin', { device_id: d });
  assert.ok(!r.ok && r.alreadyClaimed && r.balance === 120, 'checkin twice');

  // spend kinds — fixture with an icons override, the rest default
  await fixtureTheme('st13b_fixture_a', { icons: 120 });
  await setWallet(d, 'balance = 2000');
  const spends = [
    ['st13b_fixture_a#wallpaper', 'bundle', 50],
    ['st13b_fixture_a#clock', 'widgets', 50],
    ['st13b_fixture_a', 'icons', 120],
    ['st13b_fixture_a', 'widgets', 150],
  ];
  for (const [id, part, cost] of spends) {
    r = await post('spend', { device_id: d, theme_id: id, part, cost: 1 });
    assert.ok(r.ok && r.chargedCost === cost, `spend ${id}/${part} = ${cost}, got ${r.chargedCost}`);
  }
  assert.strictEqual(r.balance, 2000 - 370);
  for (const k of ['st13b_fixture_a#wallpaper:bundle', 'st13b_fixture_a#clock:widgets', 'st13b_fixture_a:icons', 'st13b_fixture_a:widgets']) {
    assert.ok(r.unlockedThemeIds.includes(k), 'has ' + k);
  }
  r = await post('spend', { device_id: d, theme_id: 'st13b_fixture_a', part: 'icons', cost: 120 });
  assert.ok(r.ok && r.alreadyUnlocked && r.chargedCost === 0 && r.balance === 1630, 'no double charge');

  // bundle covers parts
  const d2 = dev('w2');
  await state(d2);
  await setWallet(d2, 'balance = 300');
  r = await post('spend', { device_id: d2, theme_id: 'st13b_fixture_a', part: 'bundle', cost: 250 });
  assert.ok(r.ok && r.chargedCost === 250 && r.balance === 50, 'bundle 250');
  for (const [id, part] of [['st13b_fixture_a', 'icons'], ['st13b_fixture_a', 'widgets'], ['st13b_fixture_a#wallpaper', 'bundle'], ['st13b_fixture_a#photo', 'widgets']]) {
    r = await post('spend', { device_id: d2, theme_id: id, part, cost: 50 });
    assert.ok(r.alreadyUnlocked && r.chargedCost === 0 && r.balance === 50, `bundle covers ${id}/${part}`);
  }

  // client cost is display-only, also for themes not in the catalog
  const d3 = dev('w3');
  r = await post('spend', { device_id: d3, theme_id: 'nothere_x#wallpaper', part: 'bundle', cost: 999999 });
  assert.ok(r.ok && r.chargedCost === 50 && r.balance === 50, 'spend ignores client cost');
  r = await post('spend', { device_id: d3, theme_id: 'nothere_x', part: 'bundle', cost: 0 });
  assert.ok(r.status === 400 && r.ok === false && r.error === 'insufficient balance' && r.chargedCost === 250 && r.balance === 50,
    'insufficient balance keeps state');

  // two spends at once with money for one
  const d4 = dev('w4');
  await state(d4);
  await setWallet(d4, 'balance = 150');
  const both = await Promise.all([
    post('spend', { device_id: d4, theme_id: 'race_one', part: 'widgets', cost: 150 }),
    post('spend', { device_id: d4, theme_id: 'race_two', part: 'widgets', cost: 150 }),
  ]);
  assert.strictEqual(both.filter((x) => x.ok).length, 1, 'concurrent spend: exactly one wins');
  assert.strictEqual((await state(d4)).balance, 0);

  // watch-ad cap
  const d5 = dev('w5');
  for (let i = 0; i < 10; i++) {
    r = await post('watch-ad', { device_id: d5 });
    assert.ok(r.ok && r.awarded === 100, 'watch-ad ' + i);
  }
  r = await post('watch-ad', { device_id: d5 });
  assert.ok(!r.ok && r.full && r.balance === 1100 && r.watchAdsToday === 10, 'watch-ad cap');

  // one-shots
  for (const [p, amount] of [['daily-gift', 10], ['rate-us', 200], ['notif-bonus', 100], ['fsi-bonus', 100]]) {
    const d6 = dev('w6');
    r = await post(p, { device_id: d6 });
    assert.ok(r.ok && r.awarded === amount, `${p} pays ${amount}`);
    r = await post(p, { device_id: d6 });
    assert.ok(!r.ok && r.alreadyClaimed, `${p} once`);
  }
  r = await state(dev('w6'));
  assert.ok(r.dailyGift.claimedToday && r.rateUs.claimed && r.notifBonusClaimed && r.fsiBonusClaimed);
  assert.strictEqual(r.balance, 100 + 10 + 200 + 100 + 100);

  // bad input
  assert.strictEqual((await post('spend', { device_id: d, theme_id: 'A B', part: 'icons' })).status, 400);
  assert.strictEqual((await post('spend', { device_id: d, theme_id: 'a', part: 'foo' })).status, 400);
  assert.strictEqual((await post('checkin', { device_id: 'bad id!' })).status, 400);
  assert.strictEqual((await call('GET', '/st13b/coin/state?device_id=')).status, 400);
  assert.strictEqual((await post('purchase', { device_id: d, package_name: 'x', product_id: 'diamonds_pack_1', purchase_token: 't' })).status, 503,
    'purchase without Play config');
  assert.deepStrictEqual((await state(d)).packs, [], 'packs hidden without Play config');
};

groups.draw = async () => {
  const d = dev('d1');
  let s = await state(d);
  assert.ok(s.draw.freeAvailable && s.draw.adDrawCap === 3 && !s.draw.golden);
  assert.deepStrictEqual(s.draw.odds.map((o) => o.percent), [46, 35, 12, 6, 1]);

  let r = await post('draw', { device_id: d, mode: 'free', request_id: rid() });
  assert.ok(r.ok && r.drawId > 0, 'free draw');
  assert.strictEqual(draw.SLOTS[r.prizeIndex].id, r.prize.slot, 'prizeIndex points at the slot');
  assert.strictEqual(r.balance, 100 + r.awarded, 'awarded is credited');
  assert.strictEqual(r.draw.freeAvailable, false);
  r = await post('draw', { device_id: d, mode: 'free', request_id: rid() });
  assert.ok(!r.ok && r.full, 'free once a day');

  // retry with the same request_id: same answer, one draw used
  const R = rid();
  const a = await post('draw', { device_id: d, mode: 'ad', request_id: R });
  const b = await post('draw', { device_id: d, mode: 'ad', request_id: R });
  assert.ok(a.ok && b.ok && b.replayed);
  assert.strictEqual(a.drawId, b.drawId);
  assert.deepStrictEqual(a.prize, b.prize);
  assert.strictEqual(b.balance, a.balance, 'retry credits nothing');
  assert.strictEqual(b.draw.adDrawsToday, 1);
  await post('draw', { device_id: d, mode: 'ad', request_id: rid() });
  await post('draw', { device_id: d, mode: 'ad', request_id: rid() });
  r = await post('draw', { device_id: d, mode: 'ad', request_id: rid() });
  assert.ok(!r.ok && r.full && r.draw.adDrawsToday === 3, 'ad cap 3');

  // bad input
  assert.strictEqual((await post('draw', { device_id: d, mode: 'ad', request_id: 'x' })).status, 400);
  assert.strictEqual((await post('draw', { device_id: d, mode: 'gold', request_id: rid() })).status, 400);

  // item prize: pity forces tier 3-4 (gem300 / theme / gem1000)
  await fixtureTheme('st13b_fixture_b');
  const published = (await sql(`SELECT id FROM st13b_themes WHERE status = 'published' AND deleted_at IS NULL`)).rows.map((x) => x.id);
  const d2 = dev('d2');
  await state(d2);
  let themeWin = null;
  for (let i = 0; i < 80 && !themeWin; i++) {
    await setWallet(d2, 'draw_pity = 20, draw_ad_today = 0');
    r = await post('draw', { device_id: d2, mode: 'ad', request_id: rid() });
    assert.ok(r.ok && r.prize.tier >= 3, 'pity draws tier >= 3 only');
    const pity = (await sql('SELECT draw_pity FROM st13b_coin_state WHERE device_id = $1', [d2])).rows[0].draw_pity;
    assert.strictEqual(pity, 0, 'tier >= 3 resets pity');
    if (r.prize.slot === 'theme' && !r.prize.converted) themeWin = r;
  }
  assert.ok(themeWin, 'won a theme within 80 pity draws');
  assert.ok(published.includes(themeWin.prize.themeId));
  assert.strictEqual(themeWin.awarded, 0);
  assert.strictEqual(themeWin.double, null, 'items are not doubleable');
  for (const k of ['bundle', 'icons', 'widgets']) assert.ok(themeWin.unlockedThemeIds.includes(`${themeWin.prize.themeId}:${k}`));

  // everything owned (server keys + client's ad unlocks) → converted to diamonds
  const owned = published.map((id) => `${id}:bundle`);
  let conv = null;
  for (let i = 0; i < 80 && !conv; i++) {
    await setWallet(d2, 'draw_pity = 20, draw_ad_today = 0');
    r = await post('draw', { device_id: d2, mode: 'ad', request_id: rid(), owned });
    if (r.prize.slot === 'theme') conv = r;
  }
  assert.ok(conv && conv.prize.converted && conv.prize.amount === 250 && conv.awarded === 250, 'theme converts to 250');
  assert.deepStrictEqual(conv.double, { available: true });

  // pity counts up below tier 3
  const d3 = dev('d3');
  await state(d3);
  for (let i = 0; i < 30; i++) {
    await setWallet(d3, 'draw_ad_today = 0, draw_pity = 0');
    r = await post('draw', { device_id: d3, mode: 'ad', request_id: rid() });
    const pity = (await sql('SELECT draw_pity FROM st13b_coin_state WHERE device_id = $1', [d3])).rows[0].draw_pity;
    assert.strictEqual(pity, r.prize.tier >= 3 ? 0 : 1);
  }

  // golden day: checked in today on a multiple of 7
  await setWallet(d3, `last_checkin_date = CURRENT_DATE, streak_day = 7`);
  s = await state(d3);
  assert.ok(s.draw.golden, 'golden');
  assert.ok(!s.draw.odds.some((o) => o.tier === 0));
  for (let i = 0; i < 25; i++) {
    await setWallet(d3, 'draw_ad_today = 0, draw_pity = 0');
    r = await post('draw', { device_id: d3, mode: 'ad', request_id: rid() });
    assert.ok(r.golden && r.prize.tier > 0, 'golden draws skip tier 0');
  }

  // double by video
  const d4 = dev('d4');
  await state(d4);
  const fresh = async (prize, dateSql = 'CURRENT_DATE') => {
    await setWallet(d4, 'draw_ad_today = 0');
    const x = await post('draw', { device_id: d4, mode: 'ad', request_id: rid() });
    await sql(`UPDATE st13b_draws SET prize = $2::jsonb, draw_date = ${dateSql} WHERE id = $1`, [x.drawId, JSON.stringify(prize)]);
    return x.drawId;
  };
  let id = await fresh({ slot: 'gem80', kind: 'diamonds', tier: 0, amount: 80 });
  let before = (await state(d4)).balance;
  r = await post('draw/double', { device_id: d4, draw_id: id });
  assert.ok(r.ok && r.awarded === 80 && r.balance === before + 80, 'double diamonds');
  r = await post('draw/double', { device_id: d4, draw_id: id });
  assert.ok(!r.ok && r.alreadyClaimed && r.balance === before + 80, 'double once');
  r = await post('draw/double', { device_id: dev('other'), draw_id: id });
  assert.strictEqual(r.status, 400, 'other device cannot double');
  id = await fresh({ slot: 'gem80', kind: 'diamonds', tier: 0, amount: 80 }, 'CURRENT_DATE - 1');
  assert.strictEqual((await post('draw/double', { device_id: d4, draw_id: id })).status, 400, 'yesterday is not doubleable');
  id = await fresh({ slot: 'theme', kind: 'theme', tier: 3, amount: 0, themeId: 'st13b_fixture_b' });
  assert.strictEqual((await post('draw/double', { device_id: d4, draw_id: id })).status, 400, 'item not doubleable');
  id = await fresh({ slot: 'mystery', kind: 'mystery', tier: 2, amount: 200, inner: { kind: 'diamonds', amount: 200 } });
  before = (await state(d4)).balance;
  r = await post('draw/double', { device_id: d4, draw_id: id });
  assert.ok(r.ok && r.awarded === 200 && r.balance === before + 200, 'mystery diamonds double');
  id = await fresh({ slot: 'mystery', kind: 'mystery', tier: 2, amount: 0, inner: { kind: 'icons', amount: 0, themeId: 'st13b_fixture_b' } });
  assert.strictEqual((await post('draw/double', { device_id: d4, draw_id: id })).status, 400, 'mystery item not doubleable');
  assert.strictEqual((await post('draw/double', { device_id: d4, draw_id: 'abc' })).status, 400);

  // mystery comes back as {kind:'mystery', inner}; force the slot through many tier-2 draws
  const d5 = dev('d5');
  await state(d5);
  let mystery = null;
  for (let i = 0; i < 400 && !mystery; i++) {
    await setWallet(d5, 'draw_ad_today = 0, draw_pity = 0');
    r = await post('draw', { device_id: d5, mode: 'ad', request_id: rid() });
    if (r.prize.slot === 'mystery') mystery = r;
  }
  if (mystery) {
    assert.strictEqual(mystery.prize.kind, 'mystery');
    assert.ok(mystery.prize.inner && mystery.prize.amount === mystery.prize.inner.amount);
  } else {
    console.warn('  (no mystery in 400 draws — 2.5% slot, skipped its shape check)');
  }
};

function zipOf(files) {
  const z = new AdmZip();
  for (const [name, data] of Object.entries(files)) z.addFile(name, Buffer.from(data));
  return z.toBuffer();
}

groups.catalog = async () => {
  await login();
  const noAuth = await fetch(BASE + '/admin/st13b/themes');
  assert.strictEqual(noAuth.status, 401, 'admin API needs login');
  const page = await fetch(BASE + '/st13b/admin', { redirect: 'manual' });
  assert.strictEqual(page.status, 302);
  assert.strictEqual(page.headers.get('location'), '/login.html?next=%2Fst13b%2Fadmin');

  const wallpaper = crypto.randomBytes(2048);
  const zip = zipOf({
    'theme.json': JSON.stringify({
      name: 'Fixture C', wallpaper: 'wallpaper.webp', preview: 'preview.webp', banner: 'banner.webp',
      categories: ['Cute', ' Cute ', 7, 'New Year'],
    }),
    'wallpaper.webp': wallpaper,
    'banner.webp': 'b',
    'preview_widget_clock_m.webp': 'cm',
    'preview_widget_nope.webp': 'x',
    'preview.webp': 'p',
    'preview_icons.webp': 'i',
    'icons/a.webp': 'x',
  });
  const up = (id, status, extra = {}) => {
    const f = new FormData();
    f.set('id', id); f.set('name', id); f.set('status', status);
    for (const [k, v] of Object.entries(extra)) f.set(k, v);
    f.set('bundle', new Blob([zip], { type: 'application/zip' }), `${id}.zip`);
    return call('POST', '/admin/st13b/upload', f);
  };
  let r = await up('st13b_fixture_c', 'published', { priceBundle: '300', priceIcons: '' });
  assert.ok(r.ok && r.bundleVersion >= 1, 'upload ' + JSON.stringify(r));
  assert.deepStrictEqual(r.previews.sort(), ['banner', 'icons', 'main', 'wallpaper'], 'wallpaper preview falls back to wallpaper.webp');
  r = await up('st13b_fixture_d', 'draft');
  assert.ok(r.ok);

  let m = await call('GET', '/st13b/manifest');
  const c = m.themes.find((t) => t.id === 'st13b_fixture_c');
  assert.ok(c, 'published theme listed');
  assert.ok(!m.themes.some((t) => t.id === 'st13b_fixture_d'), 'draft hidden');
  assert.strictEqual(c.priceBundleCoins, 300);
  assert.strictEqual(c.priceIconsCoins, 100);
  assert.strictEqual(c.priceWidgetCoins, 50);
  assert.ok(!('priceCoins' in c));
  assert.deepStrictEqual(c.categories, ['Cute', 'New Year'], 'categories from theme.json');
  assert.strictEqual(await (await fetch(c.bannerUrl)).text(), 'b', 'banner from theme.json served');
  assert.deepStrictEqual(Object.keys(c.widgetPreviews), ['clock_m'], 'rendered widget previews from the zip root');
  assert.strictEqual(await (await fetch(c.widgetPreviews.clock_m)).text(), 'cm');
  const wp = Buffer.from(await (await fetch(c.wallpaperPreviewUrl)).arrayBuffer());
  assert.ok(wp.equals(wallpaper), 'wallpaper preview served');
  const bundle = Buffer.from(await (await fetch(c.bundleUrl)).arrayBuffer());
  assert.strictEqual(crypto.createHash('sha256').update(bundle).digest('hex'), c.bundleSha256, 'bundle sha matches');
  assert.ok(!(await call('GET', '/manifest')).themes.some((t) => t.id === 'st13b_fixture_c'), 'not in old /manifest');

  // re-upload keeps the admin's prices
  r = await up('st13b_fixture_c', 'published');
  assert.ok(r.ok && r.bundleVersion >= 2);
  m = await call('GET', '/st13b/manifest');
  assert.strictEqual(m.themes.find((t) => t.id === 'st13b_fixture_c').priceBundleCoins, 300, 're-upload keeps prices');

  r = await call('PATCH', '/admin/st13b/themes/st13b_fixture_c', { priceIcons: 0 });
  assert.ok(r.ok);
  m = await call('GET', '/st13b/manifest');
  assert.strictEqual(m.themes.find((t) => t.id === 'st13b_fixture_c').priceIconsCoins, 0, 'override 0 = free');
  await call('PATCH', '/admin/st13b/themes/st13b_fixture_c', { priceIcons: null });
  m = await call('GET', '/st13b/manifest');
  assert.strictEqual(m.themes.find((t) => t.id === 'st13b_fixture_c').priceIconsCoins, 100, 'null = default');
  assert.strictEqual((await call('PATCH', '/admin/st13b/themes/st13b_fixture_c', { priceIcons: -5 })).status, 400);

  // spend uses the catalog override
  const d = dev('c1');
  await state(d);
  await setWallet(d, 'balance = 1000');
  r = await post('spend', { device_id: d, theme_id: 'st13b_fixture_c', part: 'bundle', cost: 1 });
  assert.strictEqual(r.chargedCost, 300);

  // soft delete / restore
  await call('DELETE', '/admin/st13b/themes/st13b_fixture_c');
  assert.ok(!(await call('GET', '/st13b/manifest')).themes.some((t) => t.id === 'st13b_fixture_c'));
  await call('POST', '/admin/st13b/themes/st13b_fixture_c/restore');
  assert.ok((await call('GET', '/st13b/manifest')).themes.some((t) => t.id === 'st13b_fixture_c'));

  // coin config
  const base = (await call('GET', '/admin/st13b/coin-config')).config;
  r = await call('PUT', '/admin/st13b/coin-config', { ...base, watchAdAmount: 120 });
  assert.ok(r.ok);
  assert.strictEqual((await state(d)).watchAdAmount, 120);
  r = await call('PUT', '/admin/st13b/coin-config', { ...base, watchAdCap: 101 });
  assert.strictEqual(r.status, 400);
  await call('PUT', '/admin/st13b/coin-config', base);
  assert.strictEqual((await state(d)).watchAdAmount, base.watchAdAmount);

  // control centers
  const f = new FormData();
  f.set('id', 'st13b_fixture_cc'); f.set('name', 'CC'); f.set('status', 'published'); f.set('price', '30');
  f.set('bundle', new Blob([zipOf({ 'theme.json': '{}', 'preview.png': 'p' })]), 'cc.zip');
  r = await call('POST', '/admin/st13b/control-centers/upload', f);
  assert.ok(r.ok, 'cc upload ' + JSON.stringify(r));
  // no name in the form: taken from theme.json, like the theme upload
  const g = new FormData();
  g.set('id', 'st13b_fixture_cc2'); g.set('status', 'draft');
  g.set('bundle', new Blob([zipOf({ 'theme.json': '{"name":"Named In Json"}' })]), 'cc2.zip');
  r = await call('POST', '/admin/st13b/control-centers/upload', g);
  assert.ok(r.ok, 'cc upload without name ' + JSON.stringify(r));
  assert.strictEqual((await (await call('GET', '/admin/st13b/control-centers', null, { raw: true })).json()).find((t) => t.id === 'st13b_fixture_cc2').name, 'Named In Json');
  await call('DELETE', '/admin/st13b/control-centers/st13b_fixture_cc2');
  let cc = (await call('GET', '/st13b/control-center/manifest')).themes.find((t) => t.id === 'st13b_fixture_cc');
  assert.strictEqual(cc.priceCoins, 30);
  r = await post('spend', { device_id: d, theme_id: 'st13b_fixture_cc', part: 'control_center', cost: 0 });
  assert.strictEqual(r.chargedCost, 30);
  await call('PATCH', '/admin/st13b/control-centers/st13b_fixture_cc', { price: null });
  cc = (await call('GET', '/st13b/control-center/manifest')).themes.find((t) => t.id === 'st13b_fixture_cc');
  assert.strictEqual(cc.priceCoins, 100, 'cc default price');
  assert.strictEqual((await call('DELETE', '/admin/st13b/control-centers/st13b_fixture_cc')).ok, true);

  const pageIn = await fetch(BASE + '/st13b/admin', { headers: { cookie } });
  assert.strictEqual(pageIn.status, 200, 'admin page with session');
  assert.ok((await pageIn.text()).includes('/admin/st13b/'), 'admin page talks to /admin/st13b');
};

(async () => {
  await waitForServer();
  const wanted = process.argv.slice(2).length ? process.argv.slice(2) : ['legacy', 'wallet', 'draw', 'catalog'];
  let failed = 0;
  for (const g of wanted) {
    try {
      await groups[g]();
      console.log(`ok   ${g}`);
    } catch (err) {
      failed++;
      console.error(`FAIL ${g}:`, err.message);
      if (process.env.SMOKE_VERBOSE) console.error(err);
    }
  }
  try { await groups.legacy(); } catch (err) { failed++; console.error('FAIL legacy (re-check):', err.message); }
  console.log(failed ? `${failed} group(s) failed` : 'st13b smoke ok');
  process.exit(failed ? 1 : 0);
})();
