// ST13B branch: its own theme / Control Center catalog, diamond wallet, config and Lucky Draw
// under /st13b/* (public) and /admin/st13b/* (admin, behind server.js's /admin auth).
// Only ST13B reads these routes; /manifest, /control-center/manifest and /coin/* stay as the
// other apps know them. Spec: ST13B docs/superpowers/specs/2026-12-16-st13b-diamond-economy-design.md
const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const AdmZip = require('adm-zip');
const draw = require('./draw');
const rules = require('./st13b-rules');

const STATUS = new Set(['draft', 'published', 'unpublished']);
const THEME_PREFIX = 'st13b/themes';
const CC_PREFIX = 'st13b/control-centers';
const REQUEST_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS st13b_themes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    order_index INTEGER NOT NULL DEFAULT 999,
    bundle_version INTEGER NOT NULL, bundle_sha256 TEXT NOT NULL,
    bundle_size BIGINT NOT NULL, bundle_path TEXT NOT NULL,
    preview_path TEXT, wallpaper_preview_path TEXT, icons_preview_path TEXT, widgets_preview_path TEXT,
    price_wallpaper INTEGER, price_icons INTEGER, price_widget INTEGER, price_widgets INTEGER, price_bundle INTEGER,
    min_app_version TEXT NOT NULL DEFAULT '0.0.1',
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','unpublished')),
    deleted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  -- From theme.json at upload, so the app can list a theme it has not downloaded (hub chips, banner).
  ALTER TABLE st13b_themes ADD COLUMN IF NOT EXISTS banner_path TEXT;
  ALTER TABLE st13b_themes ADD COLUMN IF NOT EXISTS categories TEXT[] NOT NULL DEFAULT '{}';
  -- Rendered widget previews from the zip root (preview_widget_<kind>_<s|m|l>.*): { "clock_m": "<R2 key>", ... }
  ALTER TABLE st13b_themes ADD COLUMN IF NOT EXISTS widget_previews JSONB NOT NULL DEFAULT '{}'::jsonb;
  CREATE TABLE IF NOT EXISTS st13b_control_centers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, order_index INTEGER NOT NULL DEFAULT 999,
    bundle_version INTEGER NOT NULL, bundle_sha256 TEXT NOT NULL, bundle_size BIGINT NOT NULL, bundle_path TEXT NOT NULL,
    preview_path TEXT, price INTEGER,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','unpublished')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS st13b_coin_state (
    device_id TEXT PRIMARY KEY,
    balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
    unlocked_keys TEXT[] NOT NULL DEFAULT '{}',
    streak_day INTEGER NOT NULL DEFAULT 0, last_checkin_date DATE,
    watch_ads_today INTEGER NOT NULL DEFAULT 0, watch_ads_date DATE,
    notif_bonus_claimed BOOLEAN NOT NULL DEFAULT false, fsi_bonus_claimed BOOLEAN NOT NULL DEFAULT false,
    daily_gift_date DATE, rate_us_claimed BOOLEAN NOT NULL DEFAULT false,
    draw_free_date DATE, draw_ad_today INTEGER NOT NULL DEFAULT 0, draw_ad_date DATE,
    draw_pity INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE TABLE IF NOT EXISTS st13b_coin_config (
    id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    config JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_by TEXT
  );
  INSERT INTO st13b_coin_config (id, config) VALUES (1, '{}'::jsonb) ON CONFLICT (id) DO NOTHING;
  CREATE TABLE IF NOT EXISTS st13b_draws (
    id BIGSERIAL PRIMARY KEY,
    device_id TEXT NOT NULL, request_id TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('free','ad')),
    slot TEXT NOT NULL, prize JSONB NOT NULL,
    golden BOOLEAN NOT NULL, pity_before INTEGER NOT NULL,
    doubled BOOLEAN NOT NULL DEFAULT false,
    draw_date DATE NOT NULL DEFAULT CURRENT_DATE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (device_id, request_id)
  );
  CREATE TABLE IF NOT EXISTS st13b_purchases (
    purchase_token TEXT PRIMARY KEY, device_id TEXT NOT NULL, package_name TEXT NOT NULL,
    product_id TEXT NOT NULL, order_id TEXT, amount INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_st13b_purchases_device ON st13b_purchases(device_id, created_at DESC);
`;

// Dates come back as 'YYYY-MM-DD' strings and `today` is Postgres's own CURRENT_DATE, so every
// "is it today" check uses the same clock as the UPDATEs that write CURRENT_DATE.
const STATE_COLS = `
  device_id, balance, unlocked_keys, streak_day, draw_pity,
  to_char(last_checkin_date, 'YYYY-MM-DD') AS last_checkin_date,
  watch_ads_today, to_char(watch_ads_date, 'YYYY-MM-DD') AS watch_ads_date,
  notif_bonus_claimed, fsi_bonus_claimed,
  to_char(daily_gift_date, 'YYYY-MM-DD') AS daily_gift_date, rate_us_claimed,
  to_char(draw_free_date, 'YYYY-MM-DD') AS draw_free_date,
  draw_ad_today, to_char(draw_ad_date, 'YYYY-MM-DD') AS draw_ad_date,
  to_char(CURRENT_DATE, 'YYYY-MM-DD') AS today
`;

function isValidDeviceId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 128 && /^[A-Za-z0-9_.:-]+$/.test(id);
}

function isoDaysDiff(a, b) {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
}

class HttpError extends Error {
  constructor(status, body) { super(body.error || 'http error'); this.status = status; this.body = body; }
}

module.exports = function createSt13b({
  query, pool, r2, upload, audit, assertSafeZip, extractPreviewsFromZip, sanitizeName,
}) {
  // ------------------------------------------------------------------ config
  let cfg = rules.validateConfig({}).config;
  let cfgMeta = { updatedAt: null, updatedBy: null };

  async function loadConfig() {
    try {
      const { rows } = await query('SELECT config, updated_at, updated_by FROM st13b_coin_config WHERE id = 1');
      if (!rows[0]) return;
      const v = rules.validateConfig(rows[0].config);
      if (v.errors) console.warn('[st13b config] stored config invalid, keeping defaults:', v.errors.join('; '));
      else cfg = v.config;
      cfgMeta = { updatedAt: rows[0].updated_at, updatedBy: rows[0].updated_by };
    } catch (err) {
      console.warn('[st13b config] load failed, keeping defaults:', err.message);
    }
  }

  async function ensureSchema() {
    await query(SCHEMA_SQL);
    await loadConfig();
  }

  // ------------------------------------------------------------------ wallet
  const rewardForDay = (day) => {
    const r = cfg.checkinRewards;
    return r[((day - 1) % r.length + r.length) % r.length];
  };
  const isGolden = (row) => row.last_checkin_date === row.today && row.streak_day > 0 && row.streak_day % 7 === 0;

  // Keys keep the /coin/state names so the app's CoinStateDto reads both; new keys are additive.
  function statePayload(row) {
    const today = row.today;
    const last = row.last_checkin_date;
    const nextClaimDay = !last ? 1
      : last === today ? row.streak_day
        : isoDaysDiff(last, today) === 1 ? row.streak_day + 1 : 1;
    const canClaimToday = last !== today;
    const watchUsed = row.watch_ads_date === today ? row.watch_ads_today : 0;
    const golden = isGolden(row);
    return {
      balance: row.balance,
      unlockedThemeIds: row.unlocked_keys || [],
      streakDay: row.streak_day,
      lastCheckinDate: last,
      watchAdsToday: watchUsed,
      watchAdsTodayDate: watchUsed > 0 ? row.watch_ads_date : null,
      watchAdsCap: cfg.watchAdCap,
      watchAdAmount: cfg.watchAdAmount,
      notifBonusClaimed: !!row.notif_bonus_claimed,
      notifBonusAmount: cfg.notifBonusAmount,
      fsiBonusClaimed: !!row.fsi_bonus_claimed,
      fsiBonusAmount: cfg.fsiBonusAmount,
      dailyCheckin: {
        canClaimToday,
        nextClaimDay,
        dayInCycle: ((nextClaimDay - 1) % cfg.checkinRewards.length) + 1,
        todayReward: canClaimToday ? rewardForDay(nextClaimDay) : 0,
        allRewards: cfg.checkinRewards,
      },
      dailyGift: { claimedToday: row.daily_gift_date === today, amount: cfg.dailyGiftAmount },
      rateUs: { claimed: !!row.rate_us_claimed, amount: cfg.rateUsAmount },
      prices: cfg.prices,
      draw: {
        freeAvailable: row.draw_free_date !== today,
        adDrawsToday: row.draw_ad_date === today ? row.draw_ad_today : 0,
        adDrawCap: cfg.drawAdCap,
        golden,
        slots: draw.publicSlots(),
        odds: draw.oddsByTier(draw.weightsFor({ golden, pity: 0 })),
        pityLimit: draw.PITY_LIMIT,
      },
      packs: playBillingConfigured() ? cfg.packs : [],
    };
  }

  const readRow = async (db, deviceId, lock = false) =>
    (await db.query(`SELECT ${STATE_COLS} FROM st13b_coin_state WHERE device_id = $1${lock ? ' FOR UPDATE' : ''}`, [deviceId])).rows[0];

  /**
   * One transaction per wallet request: create the wallet if new (initialGrant), lock its row,
   * run fn, then answer with the fresh state. fn returns the extra response fields; it throws
   * HttpError to answer with an error status (the transaction is rolled back, except that a
   * `{commit: true}` error body still commits — used by insufficient balance, which changes nothing).
   */
  async function withWallet(deviceId, fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'INSERT INTO st13b_coin_state (device_id, balance) VALUES ($1, $2) ON CONFLICT (device_id) DO NOTHING',
        [deviceId, cfg.initialGrant],
      );
      const row = await readRow(client, deviceId, true);
      let extra;
      let status = 200;
      try {
        extra = await fn(client, row);
      } catch (err) {
        if (!(err instanceof HttpError) || !err.body.withState) throw err;
        status = err.status;
        const { withState, ...body } = err.body;
        extra = body;
      }
      const fresh = await readRow(client, deviceId);
      await client.query('COMMIT');
      return { status, body: { ok: status === 200 && extra.ok !== false, ...extra, ...statePayload(fresh) } };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  function walletRoute(name, fn) {
    return async (req, res) => {
      try {
        const deviceId = String((req.method === 'GET' ? req.query.device_id : req.body?.device_id) || '');
        if (!isValidDeviceId(deviceId)) return res.status(400).json({ error: 'invalid device_id' });
        const out = await withWallet(deviceId, (client, row) => fn(client, row, req));
        res.status(out.status).json(out.body);
      } catch (err) {
        if (err instanceof HttpError) return res.status(err.status).json(err.body);
        console.error(`[st13b ${name}]`, err);
        res.status(500).json({ error: 'internal error' });
      }
    };
  }

  const credit = (client, deviceId, amount, setSql = '') => client.query(
    `UPDATE st13b_coin_state SET balance = balance + $2${setSql ? ', ' + setSql : ''}, updated_at = NOW() WHERE device_id = $1`,
    [deviceId, amount],
  );

  // ------------------------------------------------------------------ public router
  const publicRouter = express.Router();
  publicRouter.use(rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false }));
  publicRouter.use(express.json({ limit: '100kb' }));

  function themeRow(row) {
    const url = (p) => (p ? r2.publicUrl(p) : null);
    const price = (key) => rules.resolvePrice(row, key, cfg.prices);
    return {
      id: row.id,
      name: row.name,
      previewUrl: url(row.preview_path),
      wallpaperPreviewUrl: url(row.wallpaper_preview_path),
      iconsPreviewUrl: url(row.icons_preview_path),
      widgetsPreviewUrl: url(row.widgets_preview_path),
      bannerUrl: url(row.banner_path),
      categories: row.categories || [],
      widgetPreviews: Object.fromEntries(Object.entries(row.widget_previews || {}).map(([k, p]) => [k, url(p)])),
      priceWallpaperCoins: price('wallpaper'),
      priceIconsCoins: price('icons'),
      priceWidgetCoins: price('widget'),
      priceWidgetsCoins: price('widgets'),
      priceBundleCoins: price('bundle'),
      bundleUrl: r2.publicUrl(row.bundle_path),
      bundleVersion: row.bundle_version,
      bundleSha256: row.bundle_sha256,
      bundleSize: Number(row.bundle_size),
      minAppVersion: row.min_app_version,
    };
  }

  // Short cache: default prices come from the admin config, which can change any time.
  publicRouter.get('/manifest', async (_req, res) => {
    try {
      const { rows } = await query(
        `SELECT * FROM st13b_themes WHERE status = 'published' AND deleted_at IS NULL
         ORDER BY order_index ASC, created_at ASC`,
      );
      res.set('Cache-Control', 'public, max-age=300');
      res.json({ version: Date.now(), themes: rows.map(themeRow) });
    } catch (err) {
      console.error('[st13b manifest]', err);
      res.status(500).json({ error: 'internal error' });
    }
  });

  publicRouter.get('/control-center/manifest', async (_req, res) => {
    try {
      const { rows } = await query(
        `SELECT * FROM st13b_control_centers WHERE status = 'published' ORDER BY order_index ASC, created_at ASC`,
      );
      res.set('Cache-Control', 'public, max-age=300');
      res.json({
        version: Date.now(),
        themes: rows.map((row) => ({
          id: row.id,
          name: row.name,
          previewUrl: row.preview_path ? r2.publicUrl(row.preview_path) : null,
          priceCoins: rules.resolvePrice(row, 'controlCenter', cfg.prices),
          bundleUrl: r2.publicUrl(row.bundle_path),
          bundleVersion: row.bundle_version,
          bundleSha256: row.bundle_sha256,
          bundleSize: Number(row.bundle_size),
        })),
      });
    } catch (err) {
      console.error('[st13b cc manifest]', err);
      res.status(500).json({ error: 'internal error' });
    }
  });

  publicRouter.get('/coin/state', walletRoute('state', async () => ({})));

  publicRouter.post('/coin/spend', walletRoute('spend', async (client, row, req) => {
    const target = rules.parseTarget(String(req.body?.theme_id || ''), String(req.body?.part || ''));
    if (!target) throw new HttpError(400, { error: 'invalid theme_id or part' });
    const owned = new Set(row.unlocked_keys || []);
    if (owned.has(target.keys[0]) || target.coveredBy.some((k) => owned.has(k))) {
      return { alreadyUnlocked: true, chargedCost: 0 };
    }
    // Server price only: the catalog row's override, else the config default (also for
    // themes that ship inside the APK and are not in the catalog). `cost` is display-only.
    const catalog = target.priceKey === 'controlCenter'
      ? await client.query(`SELECT price FROM st13b_control_centers WHERE id = $1 AND status = 'published'`, [target.baseId])
      : await client.query(
        `SELECT price_wallpaper, price_icons, price_widget, price_widgets, price_bundle
         FROM st13b_themes WHERE id = $1 AND status = 'published' AND deleted_at IS NULL`,
        [target.baseId],
      );
    const price = rules.resolvePrice(catalog.rows[0] || null, target.priceKey, cfg.prices);
    if (row.balance < price) {
      throw new HttpError(400, { withState: true, ok: false, error: 'insufficient balance', chargedCost: price });
    }
    await client.query(
      `UPDATE st13b_coin_state
       SET balance = balance - $2,
           unlocked_keys = ARRAY(SELECT DISTINCT UNNEST(unlocked_keys || $3::text[])),
           updated_at = NOW()
       WHERE device_id = $1`,
      [row.device_id, price, target.keys],
    );
    return { chargedCost: price };
  }));

  publicRouter.post('/coin/checkin', walletRoute('checkin', async (client, row) => {
    const last = row.last_checkin_date;
    if (last === row.today) return { ok: false, alreadyClaimed: true, awarded: 0 };
    // Continuous streak; a missed day starts over at 1.
    const day = last && isoDaysDiff(last, row.today) === 1 ? row.streak_day + 1 : 1;
    const reward = rewardForDay(day);
    await client.query(
      `UPDATE st13b_coin_state SET balance = balance + $2, streak_day = $3, last_checkin_date = CURRENT_DATE,
         updated_at = NOW() WHERE device_id = $1`,
      [row.device_id, reward, day],
    );
    return { awarded: reward };
  }));

  publicRouter.post('/coin/watch-ad', walletRoute('watch-ad', async (client, row) => {
    const used = row.watch_ads_date === row.today ? row.watch_ads_today : 0;
    if (used >= cfg.watchAdCap) return { ok: false, full: true, awarded: 0 };
    await credit(client, row.device_id, cfg.watchAdAmount, `watch_ads_today = ${used + 1}, watch_ads_date = CURRENT_DATE`);
    return { awarded: cfg.watchAdAmount };
  }));

  const oneShot = (name, column, amountKey) => walletRoute(name, async (client, row) => {
    if (row[column]) return { ok: false, alreadyClaimed: true, awarded: 0 };
    await credit(client, row.device_id, cfg[amountKey], `${column} = true`);
    return { awarded: cfg[amountKey] };
  });
  publicRouter.post('/coin/notif-bonus', oneShot('notif-bonus', 'notif_bonus_claimed', 'notifBonusAmount'));
  publicRouter.post('/coin/fsi-bonus', oneShot('fsi-bonus', 'fsi_bonus_claimed', 'fsiBonusAmount'));
  // Like the competitor: rewarded on tap (Play gives no way to know a review was left).
  publicRouter.post('/coin/rate-us', oneShot('rate-us', 'rate_us_claimed', 'rateUsAmount'));

  publicRouter.post('/coin/daily-gift', walletRoute('daily-gift', async (client, row) => {
    if (row.daily_gift_date === row.today) return { ok: false, alreadyClaimed: true, awarded: 0 };
    await credit(client, row.device_id, cfg.dailyGiftAmount, 'daily_gift_date = CURRENT_DATE');
    return { awarded: cfg.dailyGiftAmount };
  }));

  // ---- Lucky Draw (spec §5.7) ----
  const PREVIEW_COLUMN = { icons: 'icons_preview_path', widgets: 'widgets_preview_path', theme: 'preview_path' };
  const PRICE_KEY = { icons: 'icons', widgets: 'widgets', theme: 'bundle' };
  // Diamonds were paid (diamond slot, converted item, mystery diamonds) → can be doubled.
  const doubleTarget = (prize) => {
    const t = prize.inner || prize;
    return t.amount > 0 && !t.themeId ? t : null;
  };
  const doubleField = (prize, doubled) => (!doubled && doubleTarget(prize) ? { available: true } : null);

  function sanitizeOwned(list) {
    if (!Array.isArray(list)) return [];
    return list.slice(0, 500).filter((k) => typeof k === 'string' && k.length > 0 && k.length <= 130);
  }

  publicRouter.post('/coin/draw', walletRoute('draw', async (client, row, req) => {
    const mode = String(req.body?.mode || '');
    const requestId = String(req.body?.request_id || '');
    if (mode !== 'free' && mode !== 'ad') throw new HttpError(400, { error: 'invalid mode' });
    if (!REQUEST_ID_RE.test(requestId)) throw new HttpError(400, { error: 'invalid request_id' });

    // Retry of a draw that already happened: same answer, nothing spent twice.
    const prev = await client.query(
      'SELECT id, slot, prize, golden, doubled FROM st13b_draws WHERE device_id = $1 AND request_id = $2',
      [row.device_id, requestId],
    );
    if (prev.rows[0]) {
      const p = prev.rows[0];
      return {
        replayed: true,
        drawId: Number(p.id),
        prizeIndex: draw.SLOTS.findIndex((s) => s.id === p.slot),
        golden: p.golden,
        prize: p.prize,
        double: doubleField(p.prize, p.doubled),
        awarded: p.prize.amount,
      };
    }

    const adUsed = row.draw_ad_date === row.today ? row.draw_ad_today : 0;
    const available = mode === 'free' ? row.draw_free_date !== row.today : adUsed < cfg.drawAdCap;
    if (!available) return { ok: false, full: true, awarded: 0 };

    const golden = isGolden(row);
    const slot = draw.pickSlot(draw.weightsFor({ golden, pity: row.draw_pity }));
    const owned = new Set([...(row.unlocked_keys || []), ...sanitizeOwned(req.body?.owned)]);

    let catalog = null;
    async function awardItem(kind) {
      if (!catalog) {
        catalog = (await client.query(
          `SELECT id, name, preview_path, icons_preview_path, widgets_preview_path,
                  price_icons, price_widgets, price_bundle
           FROM st13b_themes WHERE status = 'published' AND deleted_at IS NULL`,
        )).rows;
      }
      const rows = catalog.map((t) => ({ ...t, price: rules.resolvePrice(t, PRICE_KEY[kind], cfg.prices) }));
      const pool_ = draw.eligibleThemes(kind, rows, owned);
      if (!pool_.length) return null;
      const t = pool_[crypto.randomInt(pool_.length)];
      const preview = t[PREVIEW_COLUMN[kind]] || t.preview_path;
      return {
        prize: { kind, amount: 0, themeId: t.id, name: t.name, previewUrl: preview ? r2.publicUrl(preview) : null },
        keys: draw.unlockKeysFor(kind, t.id),
      };
    }

    let prize;
    let keys = [];
    if (slot.kind === 'diamonds') {
      prize = { slot: slot.id, kind: 'diamonds', tier: slot.tier, amount: slot.amount };
    } else if (slot.kind === 'mystery') {
      const roll = draw.mysteryRoll();
      let inner;
      if (roll.kind === 'diamonds') {
        inner = { kind: 'diamonds', amount: roll.amount };
      } else {
        const won = await awardItem(roll.kind);
        inner = won ? won.prize : { kind: roll.kind, amount: draw.MYSTERY_FALLBACK, converted: true };
        keys = won ? won.keys : [];
      }
      prize = { slot: slot.id, kind: 'mystery', tier: slot.tier, amount: inner.amount, inner };
    } else {
      const won = await awardItem(slot.kind);
      prize = won
        ? { slot: slot.id, tier: slot.tier, ...won.prize }
        : { slot: slot.id, kind: slot.kind, tier: slot.tier, amount: slot.fallback, converted: true };
      keys = won ? won.keys : [];
    }

    await client.query(
      `UPDATE st13b_coin_state
       SET balance = balance + $2,
           unlocked_keys = ARRAY(SELECT DISTINCT UNNEST(unlocked_keys || $3::text[])),
           draw_pity = $4,
           draw_free_date = CASE WHEN $5 = 'free' THEN CURRENT_DATE ELSE draw_free_date END,
           draw_ad_today = CASE WHEN $5 = 'ad' THEN $6::int ELSE draw_ad_today END,
           draw_ad_date = CASE WHEN $5 = 'ad' THEN CURRENT_DATE ELSE draw_ad_date END,
           updated_at = NOW()
       WHERE device_id = $1`,
      [row.device_id, prize.amount, keys, draw.nextPity(row.draw_pity, slot), mode, adUsed + 1],
    );
    const ins = await client.query(
      `INSERT INTO st13b_draws (device_id, request_id, mode, slot, prize, golden, pity_before)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7) RETURNING id`,
      [row.device_id, requestId, mode, slot.id, JSON.stringify(prize), golden, row.draw_pity],
    );
    return {
      drawId: Number(ins.rows[0].id),
      prizeIndex: draw.SLOTS.indexOf(slot),
      golden,
      prize,
      double: doubleField(prize, false),
      awarded: prize.amount,
    };
  }));

  // ---- double by video (spec §5.8) ----
  publicRouter.post('/coin/draw/double', walletRoute('draw-double', async (client, row, req) => {
    const drawId = Number.parseInt(req.body?.draw_id, 10);
    if (!Number.isSafeInteger(drawId) || drawId <= 0) throw new HttpError(400, { error: 'invalid draw_id' });
    const { rows } = await client.query(
      `SELECT prize, doubled, draw_date = CURRENT_DATE AS is_today
       FROM st13b_draws WHERE id = $1 AND device_id = $2 FOR UPDATE`,
      [drawId, row.device_id],
    );
    const d = rows[0];
    if (!d) throw new HttpError(400, { error: 'not doubleable' });
    if (d.doubled) return { ok: false, alreadyClaimed: true, awarded: 0 };
    const target = doubleTarget(d.prize);
    if (!d.is_today || !target) throw new HttpError(400, { error: 'not doubleable' });
    await credit(client, row.device_id, target.amount);
    await client.query('UPDATE st13b_draws SET doubled = true WHERE id = $1', [drawId]);
    return { awarded: target.amount };
  }));

  // ---- Play Billing diamond packs ----
  // Env: PLAY_SERVICE_ACCOUNT_JSON = service account key (raw JSON or a file path) with
  // "View financial data" + "Manage orders"; PLAY_PACKAGE_NAMES = comma-separated allowlist.
  // Without both, packs are hidden ([] in state) and purchase answers 503 so the client keeps
  // the purchase unconsumed and retries later; Play refunds anything unconsumed for 3 days.
  const PLAY_PACKAGES = new Set(
    String(process.env.PLAY_PACKAGE_NAMES || '').split(',').map((p) => p.trim()).filter(Boolean),
  );
  let playServiceAccount = null;
  try {
    const raw = String(process.env.PLAY_SERVICE_ACCOUNT_JSON || '').trim();
    if (raw) playServiceAccount = JSON.parse(raw.startsWith('{') ? raw : require('fs').readFileSync(raw, 'utf8'));
  } catch (err) {
    console.warn('[st13b play-billing] PLAY_SERVICE_ACCOUNT_JSON unreadable:', err.message);
  }
  function playBillingConfigured() {
    return !!(playServiceAccount && playServiceAccount.client_email && playServiceAccount.private_key && PLAY_PACKAGES.size);
  }

  let playToken = { value: null, exp: 0 };
  async function playAccessToken() {
    const now = Math.floor(Date.now() / 1000);
    if (playToken.value && playToken.exp - 60 > now) return playToken.value;
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
      iss: playServiceAccount.client_email,
      scope: 'https://www.googleapis.com/auth/androidpublisher',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })}`;
    const sig = crypto.createSign('RSA-SHA256').update(unsigned).sign(playServiceAccount.private_key).toString('base64url');
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${sig}` }),
    });
    if (!r.ok) throw new Error(`play token http ${r.status}`);
    const j = await r.json();
    playToken = { value: j.access_token, exp: now + (j.expires_in || 3600) };
    return playToken.value;
  }

  // purchases.products.get — null when Google says the token is unknown/invalid.
  async function verifyPlayProduct(packageName, productId, purchaseToken) {
    const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(packageName)}`
      + `/purchases/products/${encodeURIComponent(productId)}/tokens/${encodeURIComponent(purchaseToken)}`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${await playAccessToken()}` } });
    if (r.status === 400 || r.status === 404 || r.status === 410) return null;
    if (!r.ok) throw new Error(`play verify http ${r.status}`);
    return r.json();
  }

  publicRouter.post('/coin/purchase', async (req, res, next) => {
    // Validate and ask Google before opening the wallet transaction (no row lock across the network call).
    try {
      const deviceId = String(req.body?.device_id || '');
      const packageName = String(req.body?.package_name || '');
      const productId = String(req.body?.product_id || '');
      const purchaseToken = String(req.body?.purchase_token || '');
      if (!isValidDeviceId(deviceId)) return res.status(400).json({ error: 'invalid device_id' });
      if (!playBillingConfigured()) return res.status(503).json({ error: 'billing not configured' });
      if (!PLAY_PACKAGES.has(packageName)) return res.status(400).json({ error: 'unknown package' });
      const pack = cfg.packs.find((p) => p.productId === productId);
      if (!pack) return res.status(400).json({ error: 'unknown product' });
      if (!purchaseToken || purchaseToken.length > 1024) return res.status(400).json({ error: 'invalid purchase_token' });
      const seen = await query('SELECT 1 FROM st13b_purchases WHERE purchase_token = $1', [purchaseToken]);
      if (!seen.rowCount) {
        const play = await verifyPlayProduct(packageName, productId, purchaseToken);
        // purchaseState: 0 purchased, 1 canceled, 2 pending.
        if (!play || play.purchaseState !== 0) {
          return res.status(402).json({ error: 'purchase not valid', purchaseState: play?.purchaseState ?? null });
        }
        req.st13bPurchase = { pack, packageName, productId, purchaseToken, orderId: play.orderId || null };
      }
      next();
    } catch (err) {
      console.error('[st13b purchase verify]', err);
      res.status(500).json({ error: 'internal error' });
    }
  }, walletRoute('purchase', async (client, row, req) => {
    const p = req.st13bPurchase;
    if (!p) return { ok: false, alreadyClaimed: true, awarded: 0 };
    const ins = await client.query(
      `INSERT INTO st13b_purchases (purchase_token, device_id, package_name, product_id, order_id, amount)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (purchase_token) DO NOTHING`,
      [p.purchaseToken, row.device_id, p.packageName, p.productId, p.orderId, p.pack.amount],
    );
    if (!ins.rowCount) return { ok: false, alreadyClaimed: true, awarded: 0 };
    await credit(client, row.device_id, p.pack.amount);
    return { awarded: p.pack.amount };
  }));

  // ------------------------------------------------------------------ admin router
  // Mounted at /admin/st13b after server.js's `app.use('/admin', adminLimiter, requireAuth)`.
  const adminRouter = express.Router();

  const PREVIEW_SLOTS = {
    main:      { column: 'preview_path',           file: 'preview' },
    wallpaper: { column: 'wallpaper_preview_path', file: 'wallpaperPreview' },
    icons:     { column: 'icons_preview_path',     file: 'iconsPreview' },
    widgets:   { column: 'widgets_preview_path',   file: 'widgetsPreview' },
    banner:    { column: 'banner_path',            file: 'banner' },
  };
  const THEME_PRICE_FIELDS = {
    priceWallpaper: 'price_wallpaper', priceIcons: 'price_icons', priceWidget: 'price_widget',
    priceWidgets: 'price_widgets', priceBundle: 'price_bundle',
  };
  // Price field from a form/JSON body: '' / null = use the default (NULL), else 0..100000.
  function priceField(v, name) {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 100000) throw new HttpError(400, { error: `${name} must be an integer 0..100000 or empty` });
    return n;
  }
  const sendError = (res, err, tag) => {
    if (err instanceof HttpError) return res.status(err.status).json(err.body);
    console.error(`[st13b admin ${tag}]`, err);
    res.status(500).json({ error: `${tag} failed` });
  };
  const withUrls = (r) => ({
    ...r,
    bundle_size: Number(r.bundle_size),
    preview_url: r.preview_path ? r2.publicUrl(r.preview_path) : null,
    wallpaper_preview_url: r.wallpaper_preview_path ? r2.publicUrl(r.wallpaper_preview_path) : null,
    icons_preview_url: r.icons_preview_path ? r2.publicUrl(r.icons_preview_path) : null,
    widgets_preview_url: r.widgets_preview_path ? r2.publicUrl(r.widgets_preview_path) : null,
    banner_url: r.banner_path ? r2.publicUrl(r.banner_path) : null,
    widget_preview_urls: Object.fromEntries(Object.entries(r.widget_previews || {}).map(([k, p]) => [k, r2.publicUrl(p)])),
    bundle_url: r2.publicUrl(r.bundle_path),
  });

  // theme.json (shallowest one) parsed, with its folder prefix inside the zip.
  function themeJsonOf(buffer) {
    const entries = new AdmZip(buffer).getEntries()
      .filter((e) => !e.isDirectory && !e.entryName.startsWith('__MACOSX/'));
    const found = entries
      .filter((e) => e.entryName === 'theme.json' || e.entryName.endsWith('/theme.json'))
      .sort((a, b) => a.entryName.length - b.entryName.length)[0];
    if (!found) return null;
    try {
      const data = JSON.parse(found.getData().toString('utf8').replace(/^\uFEFF/, ''));
      return { data, root: found.entryName.slice(0, found.entryName.lastIndexOf('/') + 1), entries };
    } catch { return null; }
  }

  // A root-level image that theme.json names under [key] (same rules as the other previews):
  // `wallpaper` stands in for the missing `preview_wallpaper.*`, `banner` is the hub banner art.
  function namedRootImage(buffer, key) {
    const json = themeJsonOf(buffer);
    const name = json?.data?.[key];
    if (typeof name !== 'string' || name.includes('/') || name.includes('\\')) return null;
    const m = name.match(/\.(webp|png|jpe?g)$/i);
    const entry = m && json.entries.find((e) => e.entryName === json.root + name);
    if (!entry) return null;
    const data = entry.getData();
    if (data.length > 2 * 1024 * 1024) return null;
    const ext = m[1].toLowerCase() === 'jpg' ? 'jpeg' : m[1].toLowerCase();
    return { buffer: data, ext, mime: `image/${ext}` };
  }

  // Widget previews the app rendered (`preview_widget_<kind>_<s|m|l>.webp|png` next to theme.json), so the
  // Widgets tab can show a theme's real widgets before it is downloaded. Key = "<kind>_<size>".
  const WIDGET_PREVIEW_RE = /^preview_widget_([a-z]{1,16})_([sml])\.(webp|png)$/;
  function widgetPreviewsOf(buffer) {
    const json = themeJsonOf(buffer);
    if (!json) return {};
    const out = {};
    for (const e of json.entries) {
      if (!e.entryName.startsWith(json.root)) continue;
      const m = e.entryName.slice(json.root.length).match(WIDGET_PREVIEW_RE);
      if (!m) continue;
      const data = e.getData();
      if (data.length > 2 * 1024 * 1024) continue;
      out[`${m[1]}_${m[2]}`] = { buffer: data, ext: m[3], mime: `image/${m[3]}` };
    }
    return out;
  }

  adminRouter.get('/themes', async (req, res) => {
    try {
      const sql = req.query.trash === 'true'
        ? 'SELECT * FROM st13b_themes WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC'
        : 'SELECT * FROM st13b_themes WHERE deleted_at IS NULL ORDER BY order_index ASC, created_at ASC';
      const { rows } = await query(sql);
      res.json(rows.map(withUrls));
    } catch (err) { sendError(res, err, 'list'); }
  });

  // multipart: bundle (zip) + id, name, optional order / status / minAppVersion and the 5 price
  // fields (empty = default). Re-upload = new bundle version; omitted fields keep stored values.
  adminRouter.post('/upload', audit('st13b-upload'), upload.single('bundle'), async (req, res) => {
    try {
      const { id, order, status, minAppVersion } = req.body;
      const bundle = req.file;
      if (!id || !bundle) throw new HttpError(400, { error: 'id and bundle are required' });
      if (!rules.validId(id)) throw new HttpError(400, { error: 'id must match ^[a-z0-9_]+$ (max 64 chars)' });
      if (status && !STATUS.has(status)) throw new HttpError(400, { error: 'invalid status' });
      try { assertSafeZip(bundle.buffer); } catch (e) { throw new HttpError(400, { error: 'bundle rejected: ' + e.message }); }
      const json = themeJsonOf(bundle.buffer);
      if (!json) throw new HttpError(400, { error: 'bundle rejected: theme.json not found or not valid JSON' });
      // Name: the form's, else theme.json's (lets a folder of zips be uploaded in one go).
      let name;
      try { name = sanitizeName(req.body.name || json.data.name); } catch (e) { throw new HttpError(400, { error: e.message }); }
      const orderInt = order === undefined || order === '' ? null : Number(order);
      if (orderInt !== null && (!Number.isInteger(orderInt) || orderInt < 0 || orderInt > 100000)) {
        throw new HttpError(400, { error: 'order must be 0..100000' });
      }
      // Price fields only change when the form sent them (so re-uploading keeps admin edits).
      const priceSet = {};
      for (const [field, col] of Object.entries(THEME_PRICE_FIELDS)) {
        if (field in req.body) priceSet[col] = priceField(req.body[field], field);
      }

      const previews = extractPreviewsFromZip(bundle.buffer);
      if (!previews.wallpaper) previews.wallpaper = namedRootImage(bundle.buffer, 'wallpaper');
      previews.banner = namedRootImage(bundle.buffer, 'banner');
      const widgetPreviewFiles = widgetPreviewsOf(bundle.buffer);
      const categories = rules.themeCategories(json.data.categories);

      const { rows: existing } = await query('SELECT bundle_version FROM st13b_themes WHERE id = $1', [id]);
      const version = existing[0] ? existing[0].bundle_version + 1 : 1;
      const sha256 = crypto.createHash('sha256').update(bundle.buffer).digest('hex');
      const base = `${THEME_PREFIX}/${id}/v${version}`;
      const bundleKey = `${base}/bundle.zip`;
      const previewKeys = {};
      // R2 first, so no row ever points at a missing object.
      await r2.uploadObject(bundleKey, bundle.buffer, 'application/zip');
      for (const [slot, meta] of Object.entries(PREVIEW_SLOTS)) {
        const f = previews[slot];
        if (!f) continue;
        previewKeys[slot] = `${base}/${meta.file}.${f.ext}`;
        await r2.uploadObject(previewKeys[slot], f.buffer, f.mime);
      }

      const widgetPreviews = {};
      for (const [key, f] of Object.entries(widgetPreviewFiles)) {
        widgetPreviews[key] = `${base}/widget_${key}.${f.ext}`;
        await r2.uploadObject(widgetPreviews[key], f.buffer, f.mime);
      }

      const cols = Object.keys(priceSet);
      const params = [
        id, name, orderInt, version, sha256, bundle.buffer.length, bundleKey,
        previewKeys.main || null, previewKeys.wallpaper || null, previewKeys.icons || null, previewKeys.widgets || null,
        minAppVersion || null, status || null, previewKeys.banner || null, categories, JSON.stringify(widgetPreviews), ...cols.map((c) => priceSet[c]),
      ];
      const priceInsertCols = cols.map((c) => `, ${c}`).join('');
      const priceInsertVals = cols.map((_, i) => `, $${17 + i}::int`).join('');
      const priceUpdates = cols.map((c) => `, ${c} = EXCLUDED.${c}`).join('');
      await query(
        `INSERT INTO st13b_themes (
           id, name, order_index, bundle_version, bundle_sha256, bundle_size, bundle_path,
           preview_path, wallpaper_preview_path, icons_preview_path, widgets_preview_path,
           min_app_version, status, banner_path, categories, widget_previews${priceInsertCols}
         ) VALUES ($1, $2, COALESCE($3::int, 999), $4, $5, $6, $7, $8, $9, $10, $11,
                   COALESCE($12, '0.0.1'), COALESCE($13, 'draft'), $14, $15::text[], $16::jsonb${priceInsertVals})
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           order_index = COALESCE($3::int, st13b_themes.order_index),
           bundle_version = EXCLUDED.bundle_version,
           bundle_sha256 = EXCLUDED.bundle_sha256,
           bundle_size = EXCLUDED.bundle_size,
           bundle_path = EXCLUDED.bundle_path,
           preview_path           = COALESCE(EXCLUDED.preview_path,           st13b_themes.preview_path),
           wallpaper_preview_path = COALESCE(EXCLUDED.wallpaper_preview_path, st13b_themes.wallpaper_preview_path),
           icons_preview_path     = COALESCE(EXCLUDED.icons_preview_path,     st13b_themes.icons_preview_path),
           widgets_preview_path   = COALESCE(EXCLUDED.widgets_preview_path,   st13b_themes.widgets_preview_path),
           banner_path            = COALESCE(EXCLUDED.banner_path,            st13b_themes.banner_path),
           categories = EXCLUDED.categories,
           widget_previews = EXCLUDED.widget_previews,
           min_app_version = COALESCE($12, st13b_themes.min_app_version),
           status = COALESCE($13, st13b_themes.status),
           deleted_at = NULL,
           updated_at = NOW()${priceUpdates}`,
        params,
      );
      r2.purgeOldVersions(id, version, 3, THEME_PREFIX).catch((e) => console.warn('[st13b retention]', id, e.message));
      res.json({
        ok: true, id, bundleVersion: version, bundleSha256: sha256, bundleSize: bundle.buffer.length, bundlePath: bundleKey,
        previews: Object.keys(previewKeys),
        widgetPreviews: Object.keys(widgetPreviews),
      });
    } catch (err) { sendError(res, err, 'upload'); }
  });

  adminRouter.post('/themes/:id/preview', audit('st13b-replace-preview'), upload.single('preview'), async (req, res) => {
    try {
      const { id } = req.params;
      if (!rules.validId(id)) throw new HttpError(400, { error: 'invalid id' });
      const slot = String(req.query.slot || 'main');
      const meta = PREVIEW_SLOTS[slot];
      if (!meta) throw new HttpError(400, { error: `invalid slot: ${slot} (main|wallpaper|icons|widgets|banner)` });
      const file = req.file;
      if (!file) throw new HttpError(400, { error: 'preview file required' });
      if (!file.mimetype || !file.mimetype.startsWith('image/')) throw new HttpError(400, { error: 'preview must be an image' });
      if (file.buffer.length > 2 * 1024 * 1024) throw new HttpError(400, { error: 'preview too large (max 2MB)' });
      const { rows } = await query(`SELECT bundle_version, ${meta.column} AS old_path FROM st13b_themes WHERE id = $1`, [id]);
      if (!rows[0]) throw new HttpError(404, { error: 'not found' });
      const rawExt = (file.originalname.split('.').pop() || '').toLowerCase();
      const ext = ['webp', 'png', 'jpg', 'jpeg', 'gif'].includes(rawExt) ? rawExt : 'png';
      const key = `${THEME_PREFIX}/${id}/v${rows[0].bundle_version}/${meta.file}.${ext}`;
      await r2.uploadObject(key, file.buffer, file.mimetype);
      if (rows[0].old_path && rows[0].old_path !== key) r2.deleteObject(rows[0].old_path).catch(() => {});
      await query(`UPDATE st13b_themes SET ${meta.column} = $1, updated_at = NOW() WHERE id = $2`, [key, id]);
      res.json({ ok: true, slot, previewUrl: r2.publicUrl(key), previewPath: key });
    } catch (err) { sendError(res, err, 'preview'); }
  });

  // Whitelist: status, order, name, minAppVersion + the 5 prices (null/'' = back to default).
  adminRouter.patch('/themes/:id', audit('st13b-patch'), async (req, res) => {
    try {
      const { id } = req.params;
      if (!rules.validId(id)) throw new HttpError(400, { error: 'invalid id' });
      const body = req.body || {};
      const updates = [];
      const params = [];
      const set = (col, value) => { params.push(value); updates.push(`${col} = $${params.length}`); };
      if ('status' in body) {
        if (!STATUS.has(body.status)) throw new HttpError(400, { error: 'invalid status' });
        set('status', body.status);
      }
      if ('name' in body) {
        try { set('name', sanitizeName(body.name)); } catch (e) { throw new HttpError(400, { error: e.message }); }
      }
      if ('order' in body) {
        const n = Number(body.order);
        if (!Number.isInteger(n) || n < 0 || n > 100000) throw new HttpError(400, { error: 'order must be 0..100000' });
        set('order_index', n);
      }
      if ('minAppVersion' in body) {
        const v = String(body.minAppVersion || '');
        if (!/^\d+(\.\d+){0,3}$/.test(v)) throw new HttpError(400, { error: 'invalid minAppVersion' });
        set('min_app_version', v);
      }
      for (const [field, col] of Object.entries(THEME_PRICE_FIELDS)) {
        if (field in body) set(col, priceField(body[field], field));
      }
      if (!updates.length) throw new HttpError(400, { error: 'no valid fields' });
      params.push(id);
      const r = await query(
        `UPDATE st13b_themes SET ${updates.join(', ')}, updated_at = NOW() WHERE id = $${params.length} AND deleted_at IS NULL`,
        params,
      );
      if (!r.rowCount) throw new HttpError(404, { error: 'not found' });
      res.json({ ok: true });
    } catch (err) { sendError(res, err, 'patch'); }
  });

  adminRouter.delete('/themes/:id', audit('st13b-delete'), async (req, res) => {
    try {
      const { id } = req.params;
      if (!rules.validId(id)) throw new HttpError(400, { error: 'invalid id' });
      if (req.query.permanent === 'true') {
        const { rows } = await query('SELECT 1 FROM st13b_themes WHERE id = $1', [id]);
        if (!rows.length) throw new HttpError(404, { error: 'not found' });
        const objects = await r2.listObjects(`${THEME_PREFIX}/${id}/`);
        await Promise.all(objects.map((o) => r2.deleteObject(o.key)));
        await query('DELETE FROM st13b_themes WHERE id = $1', [id]);
      } else {
        const r = await query('UPDATE st13b_themes SET deleted_at = NOW(), updated_at = NOW() WHERE id = $1 AND deleted_at IS NULL', [id]);
        if (!r.rowCount) throw new HttpError(404, { error: 'not found' });
      }
      res.json({ ok: true });
    } catch (err) { sendError(res, err, 'delete'); }
  });

  adminRouter.post('/themes/:id/restore', audit('st13b-restore'), async (req, res) => {
    try {
      const { id } = req.params;
      if (!rules.validId(id)) throw new HttpError(400, { error: 'invalid id' });
      const r = await query('UPDATE st13b_themes SET deleted_at = NULL, updated_at = NOW() WHERE id = $1 AND deleted_at IS NOT NULL', [id]);
      if (!r.rowCount) throw new HttpError(404, { error: 'not found' });
      res.json({ ok: true });
    } catch (err) { sendError(res, err, 'restore'); }
  });

  adminRouter.get('/control-centers', async (_req, res) => {
    try {
      const { rows } = await query('SELECT * FROM st13b_control_centers ORDER BY order_index ASC, created_at ASC');
      res.json(rows.map((r) => ({
        ...r,
        bundle_size: Number(r.bundle_size),
        preview_url: r.preview_path ? r2.publicUrl(r.preview_path) : null,
        bundle_url: r2.publicUrl(r.bundle_path),
      })));
    } catch (err) { sendError(res, err, 'cc list'); }
  });

  adminRouter.post('/control-centers/upload', audit('st13b-cc-upload'), upload.single('bundle'), async (req, res) => {
    try {
      const { id, order, status } = req.body;
      const bundle = req.file;
      if (!id || !bundle) throw new HttpError(400, { error: 'id and bundle are required' });
      if (!rules.validId(id)) throw new HttpError(400, { error: 'id must match ^[a-z0-9_]+$ (max 64 chars)' });
      if (status && !STATUS.has(status)) throw new HttpError(400, { error: 'invalid status' });
      try { assertSafeZip(bundle.buffer); } catch (e) { throw new HttpError(400, { error: 'bundle rejected: ' + e.message }); }
      const json = themeJsonOf(bundle.buffer);
      if (!json) throw new HttpError(400, { error: 'bundle rejected: theme.json not found or not valid JSON' });
      // Name: the form's, else theme.json's, same as the theme upload.
      let name;
      try { name = sanitizeName(req.body.name || json.data.name); } catch (e) { throw new HttpError(400, { error: e.message }); }
      const orderInt = order === undefined || order === '' ? null : Number(order);
      if (orderInt !== null && (!Number.isInteger(orderInt) || orderInt < 0 || orderInt > 100000)) {
        throw new HttpError(400, { error: 'order must be 0..100000' });
      }
      const hasPrice = 'price' in req.body;
      const price = hasPrice ? priceField(req.body.price, 'price') : null;
      const preview = extractPreviewsFromZip(bundle.buffer).main;
      const { rows: existing } = await query('SELECT bundle_version FROM st13b_control_centers WHERE id = $1', [id]);
      const version = existing[0] ? existing[0].bundle_version + 1 : 1;
      const sha256 = crypto.createHash('sha256').update(bundle.buffer).digest('hex');
      const bundleKey = `${CC_PREFIX}/${id}/v${version}/bundle.zip`;
      const previewKey = preview ? `${CC_PREFIX}/${id}/v${version}/preview.${preview.ext}` : null;
      await r2.uploadObject(bundleKey, bundle.buffer, 'application/zip');
      if (preview) await r2.uploadObject(previewKey, preview.buffer, preview.mime);
      await query(
        `INSERT INTO st13b_control_centers (
           id, name, order_index, bundle_version, bundle_sha256, bundle_size, bundle_path, preview_path, price, status
         ) VALUES ($1, $2, COALESCE($3::int, 999), $4, $5, $6, $7, $8, $9::int, COALESCE($10, 'draft'))
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           order_index = COALESCE($3::int, st13b_control_centers.order_index),
           bundle_version = EXCLUDED.bundle_version,
           bundle_sha256 = EXCLUDED.bundle_sha256,
           bundle_size = EXCLUDED.bundle_size,
           bundle_path = EXCLUDED.bundle_path,
           preview_path = COALESCE(EXCLUDED.preview_path, st13b_control_centers.preview_path),
           price = CASE WHEN $11 THEN $9::int ELSE st13b_control_centers.price END,
           status = COALESCE($10, st13b_control_centers.status),
           updated_at = NOW()`,
        [id, name, orderInt, version, sha256, bundle.buffer.length, bundleKey, previewKey, price, status || null, hasPrice],
      );
      r2.purgeOldVersions(id, version, 3, CC_PREFIX).catch((e) => console.warn('[st13b cc retention]', id, e.message));
      res.json({ ok: true, id, bundleVersion: version, bundleSha256: sha256, bundleSize: bundle.buffer.length, bundlePath: bundleKey });
    } catch (err) { sendError(res, err, 'cc upload'); }
  });

  adminRouter.patch('/control-centers/:id', audit('st13b-cc-patch'), async (req, res) => {
    try {
      const { id } = req.params;
      if (!rules.validId(id)) throw new HttpError(400, { error: 'invalid id' });
      const body = req.body || {};
      const updates = [];
      const params = [];
      const set = (col, value) => { params.push(value); updates.push(`${col} = $${params.length}`); };
      if ('status' in body) {
        if (!STATUS.has(body.status)) throw new HttpError(400, { error: 'invalid status' });
        set('status', body.status);
      }
      if ('name' in body) {
        try { set('name', sanitizeName(body.name)); } catch (e) { throw new HttpError(400, { error: e.message }); }
      }
      if ('order' in body) {
        const n = Number(body.order);
        if (!Number.isInteger(n) || n < 0 || n > 100000) throw new HttpError(400, { error: 'order must be 0..100000' });
        set('order_index', n);
      }
      if ('price' in body) set('price', priceField(body.price, 'price'));
      if (!updates.length) throw new HttpError(400, { error: 'no valid fields' });
      params.push(id);
      const r = await query(`UPDATE st13b_control_centers SET ${updates.join(', ')}, updated_at = NOW() WHERE id = $${params.length}`, params);
      if (!r.rowCount) throw new HttpError(404, { error: 'not found' });
      res.json({ ok: true });
    } catch (err) { sendError(res, err, 'cc patch'); }
  });

  // Always permanent — hide a skin with status=unpublished instead.
  adminRouter.delete('/control-centers/:id', audit('st13b-cc-delete'), async (req, res) => {
    try {
      const { id } = req.params;
      if (!rules.validId(id)) throw new HttpError(400, { error: 'invalid id' });
      const { rows } = await query('SELECT 1 FROM st13b_control_centers WHERE id = $1', [id]);
      if (!rows.length) throw new HttpError(404, { error: 'not found' });
      const objects = await r2.listObjects(`${CC_PREFIX}/${id}/`);
      await Promise.all(objects.map((o) => r2.deleteObject(o.key)));
      await query('DELETE FROM st13b_control_centers WHERE id = $1', [id]);
      res.json({ ok: true });
    } catch (err) { sendError(res, err, 'cc delete'); }
  });

  adminRouter.get('/coin-config', (_req, res) => {
    res.json({ config: cfg, defaults: rules.DEFAULTS, updatedAt: cfgMeta.updatedAt, updatedBy: cfgMeta.updatedBy });
  });

  adminRouter.put('/coin-config', audit('st13b-coin-config'), async (req, res) => {
    try {
      const v = rules.validateConfig(req.body?.config ?? req.body);
      if (v.errors) throw new HttpError(400, { error: 'invalid config', details: v.errors });
      const { packs, ...stored } = v.config;
      await query(
        `UPDATE st13b_coin_config SET config = $1::jsonb, updated_at = NOW(), updated_by = $2 WHERE id = 1`,
        [JSON.stringify(stored), req.adminEmail || null],
      );
      await loadConfig();
      res.json({ ok: true, config: cfg, updatedAt: cfgMeta.updatedAt, updatedBy: cfgMeta.updatedBy });
    } catch (err) { sendError(res, err, 'coin-config'); }
  });

  return { ensureSchema, publicRouter, adminRouter };
};
