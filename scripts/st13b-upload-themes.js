// Upload a folder of theme zips to the ST13B catalog (/admin/st13b/upload), one request per zip.
// Theme id = zip file name (must equal the app's asset folder name), name = theme.json "name",
// order = position in name order (h01 → 1 …), prices = defaults (edit them in /st13b/admin).
//
//   ST13B_ADMIN_EMAIL=… ST13B_ADMIN_PASSWORD=… \
//   node scripts/st13b-upload-themes.js <base url> <zip dir> [--status published|draft]
//
// Re-running uploads a new bundle version of each theme (prices and order the admin set are kept
// unless this script sends them: it only sends order for themes it creates).
const fs = require('fs');
const path = require('path');

const [base, dir] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const statusArg = process.argv.indexOf('--status');
const status = statusArg > 0 ? process.argv[statusArg + 1] : 'draft';
if (!base || !dir || !['published', 'draft'].includes(status)) {
  console.error('usage: node scripts/st13b-upload-themes.js <base url> <zip dir> [--status published|draft]');
  process.exit(2);
}
const email = process.env.ST13B_ADMIN_EMAIL;
const password = process.env.ST13B_ADMIN_PASSWORD;
if (!email || !password) {
  console.error('set ST13B_ADMIN_EMAIL and ST13B_ADMIN_PASSWORD');
  process.exit(2);
}

(async () => {
  const login = await fetch(new URL('/auth/login', base), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!login.ok) throw new Error(`login failed: HTTP ${login.status} ${await login.text()}`);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const existing = new Set((await (await fetch(new URL('/admin/st13b/themes', base), { headers: { cookie } })).json()).map((t) => t.id));

  const zips = fs.readdirSync(dir).filter((f) => f.endsWith('.zip')).sort();
  let failed = 0;
  for (const [i, file] of zips.entries()) {
    const id = file.replace(/\.zip$/, '');
    const form = new FormData();
    form.set('id', id);
    form.set('status', status);
    if (!existing.has(id)) form.set('order', String(i + 1));
    form.set('bundle', new Blob([fs.readFileSync(path.join(dir, file))], { type: 'application/zip' }), file);
    const res = await fetch(new URL('/admin/st13b/upload', base), { method: 'POST', headers: { cookie }, body: form });
    const body = await res.json().catch(() => ({}));
    if (res.ok) console.log(`ok   ${id} v${body.bundleVersion} ${(body.bundleSize / 1024).toFixed(0)}KB previews=${body.previews.join(',')}`);
    else { failed++; console.log(`FAIL ${id}: HTTP ${res.status} ${body.error || ''}`); }
  }
  console.log(`${zips.length - failed}/${zips.length} uploaded as ${status}`);
  process.exit(failed ? 1 : 0);
})().catch((err) => { console.error(err.message); process.exit(1); });
