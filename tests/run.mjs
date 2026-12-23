// Tests for the Netlify version: unit tests of the API, then end-to-end runs of the real page
// for a whole team, with fetch wired to the real API handler and an in-memory store.
import { JSDOM, VirtualConsole } from 'jsdom';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHandler, drawLoop, JOIN_LIMIT, MAX_PLAYERS } from '../netlify/lib/core.mjs';

const HTML = readFileSync(fileURLToPath(new URL('../public/index.html', import.meta.url)), 'utf8');
const BASE = 'https://cmc.test/';
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, ms = 15000, what = 'condition'){
  const t0 = Date.now();
  while (Date.now() - t0 < ms){ try { if (await fn()) return; } catch {} await sleep(15); }
  throw new Error('Timed out waiting for ' + what);
}
let pass = 0, fail = 0; const failures = [];
function ok(cond, name){ if (cond){ pass++; console.log('  ✓ ' + name); } else { fail++; failures.push(name); console.log('  ✗ ' + name); } }
// ONLY / SKIP (regular expressions) run part of the suite; with neither, everything runs.
const ONLY = process.env.ONLY && new RegExp(process.env.ONLY), SKIP = process.env.SKIP && new RegExp(process.env.SKIP);
async function section(name, fn){ if ((ONLY && !ONLY.test(name)) || (SKIP && SKIP.test(name))) return; console.log('\n' + name); try { await fn(); } catch (e){ fail++; failures.push(name + ': ' + e.message); console.log('  ✗ ' + name + ' crashed: ' + e.message); } }

function memStore(){
  const m = new Map();
  return { m,
    get: async (k) => m.has(k) ? JSON.parse(m.get(k)) : null,
    setJSON: async (k, v) => { m.set(k, JSON.stringify(v)); },
    delete: async (k) => { m.delete(k); },
    list: async ({ prefix }) => ({ blobs: [...m.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key })) })
  };
}
function client(opts){
  const store = memStore(); const h = createHandler(() => store, opts);
  const call = async (path, { body, token, pin, key, ip = '10.0.0.1' } = {}) => {
    const headers = { 'content-type': 'application/json' };
    if (token) headers['x-token'] = token; if (pin) headers['x-pin'] = pin; if (key) headers['x-key'] = key;
    const r = await h(new Request(BASE + 'api/' + path, body ? { method: 'POST', headers, body: JSON.stringify(body) } : { headers }), { ip });
    return { status: r.status, data: await r.json() };
  };
  return { store, h, call };
}

/* ======================= unit tests ======================= */
await section('Draw algorithm (2,800 random draws)', async () => {
  let bad = 0;
  for (let n = 3; n <= 30; n++) for (let t = 0; t < 100; t++){
    const ids = Array.from({ length: n }, (_, i) => 'p' + i), m = drawLoop(ids);
    const vals = Object.values(m);
    if (Object.keys(m).length !== n || new Set(vals).size !== n || ids.some(i => m[i] === i || !ids.includes(m[i]))) bad++;
    let c = ids[0], k = 0; do { c = m[c]; k++; } while (c !== ids[0] && k <= n); if (k !== n) bad++;
  }
  ok(bad === 0, 'every draw: everyone gives once, receives once, never themselves, one single loop');
  const firstGets = {}; for (let t = 0; t < 3000; t++){ const m = drawLoop(['a','b','c','d']); firstGets[m.a] = (firstGets[m.a] || 0) + 1; }
  ok(Object.keys(firstGets).length === 3 && Object.values(firstGets).every(v => v > 800), 'draw is fair: each possible match happens roughly equally often');
});

await section('API: creating a game', async () => {
  const { call } = client();
  ok((await call('create', { body: { name: 'T', pin: '123' } })).status === 400, 'a PIN shorter than 6 characters is refused');
  const r = await call('create', { body: { name: '  Design team  ', pin: 'secret1' } });
  ok(r.status === 200 && /^[A-Z0-9]{6}$/.test(r.data.g), 'creating a game returns a 6-character code');
  const s = await call('state?g=' + r.data.g);
  ok(s.data.name === 'Design team' && s.data.phase === 'joining' && s.data.players.length === 0, 'new game starts empty, in the joining phase');
  ok((await call('state?g=ZZZZZZ')).status === 404, 'an unknown game code gives a clear "not valid" error');
  ok((await call('state?g=' + r.data.g.toLowerCase())).status === 200, 'game codes work in lower case too');
});

await section('API: joining and privacy', async () => {
  const { call, store } = client();
  const g = (await call('create', { body: { pin: 'secret1' } })).data.g;
  ok((await call('join', { body: { g, name: '   ' } })).status === 400, 'a blank name is refused');
  const a = (await call('join', { body: { g, name: 'Asha\u0000 <b>R</b>', likes: 'tea' } })).data;
  ok(a.token && a.me.name === 'Asha <b>R</b>', 'joining returns a personal code; control characters are stripped');
  const a2 = (await call('join', { body: { g, name: 'Asha R', likes: 'coffee' }, token: a.token })).data;
  const st = await call('state?g=' + g, { token: a.token });
  ok(a2.me.id === a.me.id && st.data.players.length === 1 && st.data.me.likes === 'coffee', 'editing with your code updates you without making a duplicate');
  ok(!JSON.stringify(st.data.players).includes('coffee') && !JSON.stringify(st.data.players).includes('token'), 'the public list shows names only: no hints or codes');
  ok(![...store.m.values()].some(v => v.includes(a.token)), 'personal codes are never stored in plain text');
  const long = (await call('join', { body: { g, name: 'x'.repeat(500), likes: 'y'.repeat(5000) } })).data.me;
  ok(long.name.length === 40 && long.likes.length === 300, 'over-long names and hints are trimmed');
  ok((await call('state?g=' + g, { token: 'WRONGCODE123' })).data.me === null, 'a wrong personal code identifies nobody');
});

await section('API: organiser controls', async () => {
  const { call } = client();
  const g = (await call('create', { body: { pin: 'secret1' } })).data.g;
  const t = [];
  for (const n of ['A', 'B']) t.push((await call('join', { body: { g, name: n } })).data.token);
  ok((await call('admin', { body: { g, pin: 'wrong!!', action: 'draw' } })).status === 403, 'a wrong PIN cannot run organiser actions');
  ok((await call('admin', { body: { g, action: 'draw' }, token: t[0] })).status === 403, 'a player cannot run organiser actions');
  ok((await call('admin', { body: { g, pin: 'secret1', action: 'draw' } })).status === 409, 'draw needs at least 3 people');
  ok((await call('admin', { body: { g, pin: 'secret1', action: 'reveal' } })).status === 409, 'cannot reveal before drawing');
  t.push((await call('join', { body: { g, name: 'C' } })).data.token);
  t.push((await call('join', { body: { g, name: 'D' } })).data.token);
  const dId = (await call('state?g=' + g, { token: t[3] })).data.me.id;
  ok((await call('admin', { body: { g, pin: 'secret1', action: 'remove', id: dId } })).status === 200 && (await call('state?g=' + g)).data.players.length === 3, 'organiser can remove someone before the draw');
  ok((await call('admin', { body: { g, pin: 'secret1', action: 'date', revealOn: '2026-12-24' } })).status === 200 && (await call('state?g=' + g)).data.revealOn === '2026-12-24', 'organiser can set the reveal date');
  ok((await call('admin', { body: { g, pin: 'secret1', action: 'date', revealOn: '<script>' } })).status === 400, 'a malformed date is refused');
  ok((await call('admin', { body: { g, pin: 'secret1', action: 'draw' } })).status === 200, 'draw succeeds with 3 people');
  ok((await call('join', { body: { g, name: 'Late' } })).status === 409, 'joining is closed after the draw');
  ok((await call('admin', { body: { g, pin: 'secret1', action: 'draw' } })).status === 409, 'cannot draw twice without resetting');

  const states = await Promise.all(t.slice(0, 3).map(tk => call('state?g=' + g, { token: tk })));
  ok(states.every(s => s.data.child && s.data.child.name !== s.data.me.name), 'each player gets a Chris Child who is not themselves');
  ok(states.every(s => !s.data.pairs), 'nobody, organiser included, sees the full list before the reveal');
  const org = await call('state?g=' + g, { pin: 'secret1' });
  ok(org.data.isAdmin && !org.data.child && !org.data.pairs, 'the organiser PIN alone does not reveal anyone’s match');

  await call('admin', { body: { g, pin: 'secret1', action: 'reveal' } });
  const rv = await call('state?g=' + g, { token: t[0] });
  ok(rv.data.pairs.length === 3 && rv.data.pairs.filter(p => p.mine).length === 2, 'after reveal everyone sees all pairs, with their own two highlighted');
  const chain = rv.data.pairs; ok(chain.every((p, i) => p.to === chain[(i + 1) % chain.length].from), 'reveal is shown as one continuous chain');
  await call('admin', { body: { g, pin: 'secret1', action: 'reset' } });
  const rs = await call('state?g=' + g, { token: t[0] });
  ok(rs.data.phase === 'joining' && !rs.data.child && rs.data.players.length === 3, 'reset goes back to joining and keeps everyone');
});

await section('API: PIN guessing is blocked', async () => {
  const { call } = client();
  const { g, key } = (await call('create', { body: { pin: 'secret1' } })).data;
  for (let i = 0; i < 8; i++) await call('admin', { body: { g, pin: 'guess' + i, action: 'verify' } });
  ok((await call('admin', { body: { g, pin: 'secret1', action: 'verify' } })).status === 429, 'after 8 wrong PINs, even the right PIN is locked out for 10 minutes');
  ok((await call('admin', { body: { g, pin: 'secret1', action: 'verify' }, ip: '10.0.0.2' })).status === 200, 'someone guessing does not lock out the organiser on another network');
  ok((await call('admin', { body: { g, action: 'verify' }, key })).status === 200 && (await call('state?g=' + g, { key })).data.isAdmin, 'the organiser’s own device keeps working, even on the same network as the guesser');
  ok((await call('admin', { body: { g, action: 'verify' }, key: 'f'.repeat(64) })).status === 403, 'a made-up device key is refused');
  const other = (await call('create', { body: { pin: 'secret1' } })).data;
  ok((await call('admin', { body: { g: other.g, action: 'verify' }, key })).status === 403, 'a device key works only for its own game, even with the same PIN');
  const pub = await call('state?g=' + g, { ip: '10.0.0.3' });
  ok(!JSON.stringify(pub.data).includes(key) && !pub.data.isAdmin, 'players are never sent the organiser key');
});

await section('API: duplicate names', async () => {
  const { call, h } = client();
  const g = (await call('create', { body: { pin: 'secret1' } })).data.g;
  const a = (await call('join', { body: { g, name: 'Asha R' } })).data;
  const tries = await Promise.all(['Asha R', 'asha r', ' ASHA  R. ', 'AshaR'].map(name => call('join', { body: { g, name } })));
  ok(tries.every(r => r.status === 409 && r.data.error.includes('already a member named') && r.data.error.includes('add your initial')), 'the same name is refused, whatever the capitals, spaces or dots');
  ok((await call('join', { body: { g, name: 'Asha K' } })).status === 200, 'a different initial is fine');
  ok((await call('join', { body: { g, name: 'ஆஷா' } })).status === 200 && (await call('join', { body: { g, name: 'ஆஷி' } })).status === 200, 'Tamil names that differ only in a vowel sign are different names');
  ok((await call('join', { body: { g, name: 'Asha R', likes: 'tea' }, token: a.token })).status === 200, 'you can still edit your own hints');
  ok((await call('join', { body: { g, name: 'asha k' }, token: a.token })).status === 409, 'you cannot rename yourself to someone else');
  const race = await Promise.all(Array.from({ length: 5 }, () => call('join', { body: { g, name: 'Ravi' } })));
  const listed = (await call('state?g=' + g)).data.players.filter(p => p.name === 'Ravi').length;
  ok(listed === 1 && race.filter(r => r.status === 200).length === 1, 'five identical names sent at the same moment leave exactly one entry');
});

await section('API: closing joining', async () => {
  const { call } = client();
  const g = (await call('create', { body: { pin: 'secret1' } })).data.g, adm = b => call('admin', { body: { g, pin: 'secret1', ...b } });
  const t = []; for (const n of ['A', 'B', 'C', 'Prank']) t.push((await call('join', { body: { g, name: n } })).data);
  ok((await call('admin', { body: { g, action: 'joining', open: false }, token: t[0].token })).status === 403, 'a player cannot close joining');
  await adm({ action: 'joining', open: false }); await adm({ action: 'remove', id: t[3].me.id });
  ok((await call('join', { body: { g, name: 'Prank' }, token: t[3].token })).status === 409 && (await call('join', { body: { g, name: 'Prank 2' } })).status === 409, 'once closed, a removed person cannot come back, under any name');
  ok((await call('join', { body: { g, name: 'A', likes: 'tea' }, token: t[0].token })).status === 200, 'members can still edit gift hints');
  ok((await call('join', { body: { g, name: 'Mickey' }, token: t[0].token })).status === 409, 'members cannot switch to a fake name after closing');
  await adm({ action: 'joining', open: true });
  ok((await call('join', { body: { g, name: 'D' } })).status === 200, 'opening joining lets people in again');
  await adm({ action: 'joining', open: false });
  ok((await adm({ action: 'draw' })).status === 200, 'names can be drawn while joining is closed');
  ok((await adm({ action: 'joining', open: true })).status === 409, 'joining cannot be opened after the draw');
  await adm({ action: 'reset' });
  ok((await call('state?g=' + g)).data.closed === false, 'reset opens joining again');
});

await section('API: flooding with fake names', async () => {
  const { call } = client();
  const g = (await call('create', { body: { pin: 'secret1' } })).data.g, adm = b => call('admin', { body: { g, pin: 'secret1', ...b } });
  const r = await Promise.all(Array.from({ length: MAX_PLAYERS }, (_, i) => call('join', { body: { g, name: 'Bot ' + i } })));
  const inGame = async () => (await call('state?g=' + g)).data.players;
  ok((await inGame()).length === JOIN_LIMIT && r.filter(x => x.status === 429).length === MAX_PLAYERS - JOIN_LIMIT, `a script firing ${MAX_PLAYERS} names at once gets only ${JOIN_LIMIT} in`);
  ok((await call('join', { body: { g, name: 'Real person' }, ip: '10.0.0.9' })).status === 200, 'real people on other networks can still join');
  ok(!JSON.stringify((await call('state?g=' + g)).data).includes('src'), 'the network mark is never sent to the page');
  const bots = (await inGame()).filter(p => p.name.startsWith('Bot')).map(p => p.id);
  ok((await call('admin', { body: { g, action: 'remove', ids: bots } })).status === 403, 'removing many needs the organiser');
  ok((await adm({ action: 'remove', ids: bots })).data.count === JOIN_LIMIT && (await inGame()).map(p => p.name).join() === 'Real person', 'the organiser clears all the fakes in one go and keeps the real person');
});

await section('API: removing someone after the draw', async () => {
  let bad = 0, moved = 0;
  for (let n = 4; n <= 12; n++){
    const { call, store } = client();
    const g = (await call('create', { body: { pin: 'secret1' } })).data.g, adm = b => call('admin', { body: { g, pin: 'secret1', ...b } });
    const ps = []; for (let i = 0; i < n; i++) ps.push((await call('join', { body: { g, name: 'P' + i } })).data);
    await adm({ action: 'draw' });
    const kid = async p => (await call('state?g=' + g, { token: p.token })).data;
    const before = await Promise.all(ps.map(kid)), gone = ps[1], stay = ps.filter(p => p !== gone);
    const r = await adm({ action: 'remove', id: gone.me.id });
    const after = await Promise.all(stay.map(kid)), m = JSON.parse(store.m.get(`g/${g}/assign`)).map;
    const diff = stay.filter((p, i) => after[i].child.name !== before[ps.indexOf(p)].child.name);
    const told = after.filter(a => a.childNew).length;
    if (r.status !== 200 || diff.length !== 1 || told !== 1 || JSON.stringify(r.data).includes('P')) moved++;
    let c = stay[0].me.id, k = 0; do { c = m[c]; k++; } while (c && c !== stay[0].me.id && k <= n);
    if (k !== n - 1 || after.some(a => a.child.name === a.me.name || a.child.name === 'P1')) bad++;
    if ((await kid(gone)).me) bad++;
  }
  ok(bad === 0, 'everyone left still gives once and receives once, in one loop, for teams of 4 to 12');
  ok(moved === 0, 'exactly one person gets a new match and is told; the organiser is not told who');
  const { call } = client();
  const g = (await call('create', { body: { pin: 'secret1' } })).data.g, adm = b => call('admin', { body: { g, pin: 'secret1', ...b } });
  const ps = []; for (const n of ['A', 'B', 'C']) ps.push((await call('join', { body: { g, name: n } })).data);
  ok((await adm({ action: 'draw', ids: [ps[0].me.id, ps[1].me.id] })).status === 409, 'the draw is refused if the list changed after the organiser checked it');
  ok((await adm({ action: 'draw', ids: ps.map(p => p.me.id) })).status === 200, 'the draw goes ahead when the checked list still matches');
  ok((await adm({ action: 'remove', id: ps[0].me.id })).status === 409, 'a drawn game cannot drop below 3 people');
  await adm({ action: 'reveal' });
  ok((await adm({ action: 'remove', id: ps[0].me.id })).status === 409, 'nobody can be removed after the reveal');
  ok(!(await call('state?g=' + g)).data.pairs && !(await call('state?g=' + g, { token: 'WRONGCODE123' })).data.pairs, 'after the reveal, someone with only the link does not see the matches');
  ok((await call('state?g=' + g, { pin: 'secret1' })).data.pairs.length === 3, 'the organiser sees them after the reveal');
});

await section('API: bad requests', async () => {
  const { h, call } = client();
  ok((await h(new Request(BASE + 'api/join', { method: 'POST', body: 'not json' }))).status === 400, 'broken request body is refused');
  ok((await h(new Request(BASE + 'api/state', { method: 'DELETE' }))).status === 405, 'unsupported methods are refused');
  ok((await call('nope?g=X')).status === 404, 'unknown routes give 404');
});

/* ======================= end-to-end tests ======================= */
function openPage(store, { g, token, pin, now } = {}){
  const handler = createHandler(() => store, now ? { now } : undefined);
  const vc = new VirtualConsole(); const errors = [];
  vc.on('jsdomError', e => { if (!/navigation/i.test(e.message)) errors.push(e.message); });
  const dom = new JSDOM(HTML, {
    url: BASE + (g ? '?g=' + g : ''), runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w){
      w.matchMedia = () => ({ matches: !process.env.MOTION, addEventListener(){} });
      w.ResizeObserver = class { observe(){} };
      w.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, { get: () => () => {}, set: () => true });
      w.fetch = async (u, o = {}) => { const r = await handler(new Request(new URL(u, BASE), o)); return { ok: r.ok, status: r.status, json: () => r.json() }; };
      w.navigator.clipboard = { writeText: async t => { w.copied = t; } };
      if (token) w.localStorage.setItem('cmc:t:' + g, token);
      if (pin) w.localStorage.setItem('cmc:pin:' + g, pin);
      w.addEventListener('error', e => errors.push(String(e.message)));
      w.addEventListener('unhandledrejection', e => errors.push(String(e.reason)));
    }
  });
  const w = dom.window, $ = s => w.document.querySelector(s);
  const visible = s => { let e = $(s); if (!e) return false; for (; e; e = e.parentElement) if (e.hidden) return false; return true; };
  const poke = () => w.document.dispatchEvent(new w.Event('visibilitychange'));
  const submit = f => $(f).dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
  return { w, $, visible, poke, submit, errors, close: () => w.close() };
}

async function teamGame(n){
  const store = memStore();
  // organiser uses the landing page
  const land = openPage(store);
  await waitFor(() => land.visible('#create'), 12000, 'create form');
  ok(!land.w.document.documentElement.classList.contains('game'), 'the start page keeps the full banner');
  land.$('#gname').value = 'Team ' + n; land.$('#gpin').value = 'secret9'; land.$('#gpin2').value = 'secret8';
  land.submit('#create'); await sleep(20);
  ok(land.$('#createErr').textContent.includes("don't match"), 'create form catches mismatched PINs');
  land.$('#gpin2').value = 'secret9'; land.submit('#create');
  await waitFor(() => [...store.m.keys()].some(k => k.endsWith('/meta')), 12000, 'game created');
  const g = [...store.m.keys()].find(k => k.endsWith('/meta')).split('/')[1];
  ok(/^[0-9a-f]{64}$/.test(land.w.localStorage.getItem('cmc:key:' + g)) && !JSON.stringify({ ...land.w.localStorage }).includes('secret9'), 'creating a game remembers the organiser on that device, without storing the PIN');
  land.close();

  const org = openPage(store, { g, pin: 'secret9' });
  await waitFor(() => org.visible('#org'), 12000, 'organiser tools');
  ok(org.w.localStorage.getItem('cmc:key:' + g) && !org.w.localStorage.getItem('cmc:pin:' + g), 'a device that saved the PIN earlier switches to the key by itself');
  ok(org.$('#invite').value === BASE + '?g=' + g, 'organiser sees the invite link to share');
  org.$('#copyInvite').click(); await sleep(10);
  ok(org.w.copied === BASE + '?g=' + g, 'Copy puts the invite link on the clipboard');

  const names = Array.from({ length: n }, (_, i) => i === 2 ? '<img src=x onerror=alert(1)> Ravi' : 'Colleague ' + (i + 1));
  const ps = [];
  for (let i = 0; i < n; i++){
    const p = openPage(store, { g });
    await waitFor(() => p.visible('#joinWrap'), 12000, 'join form');
    if (!i) ok(p.w.document.documentElement.classList.contains('intro'), 'newcomers see what the game is about');
    p.$('#nm').value = names[i]; p.$('#lk').value = 'hint ' + (i + 1);
    p.submit('#join');
    await waitFor(() => p.visible('#wait'), 12000, 'waiting view');
    ps.push(p);
  }
  ok(ps.every(p => p.w.document.documentElement.classList.contains('game') && !p.w.document.documentElement.classList.contains('intro')), 'inside a game the banner is slim, and the intro text goes once you have joined');
  ok(ps.every(p => p.visible('#codeBox') && !/[A-Z0-9]/.test(p.$('#myCode').textContent)), 'personal codes are hidden until you press Show');
  ps.forEach(p => p.$('#showCode').click());
  ok(ps.every(p => p.visible('#codeBox') && /^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(p.$('#myCode').textContent)), `all ${n} joined and each sees a personal code`);
  ps.forEach(p => p.poke()); org.poke();
  await waitFor(() => [...ps, org].every(p => p.$('#count').textContent === String(n)), 12000, 'roster sync');
  ok(true, `every screen shows ${n} participants`);
  ok(ps.every(p => !p.visible('#org') && p.visible('#orgLogin')), 'players see only the "Organiser? Enter PIN" option');
  ok(!ps[0].$('#roster').innerHTML.includes('<img') && ps[0].$('#roster').textContent.includes('<img src=x onerror=alert(1)> Ravi'), 'a name containing code is shown as plain text');

  // a player guessing the PIN
  ps[1].$('#orgLogin details').open = true; ps[1].$('#pinIn').value = 'guess12'; ps[1].submit('#pinForm');
  await waitFor(() => ps[1].$('#pinErr').textContent, 12000, 'pin error');
  ok(ps[1].$('#pinErr').textContent.includes('Wrong') && !ps[1].visible('#org'), 'a wrong organiser PIN is rejected on screen');

  // a prank entry: only the organiser can bin it, after confirming in the row
  const prank = openPage(store, { g });
  await waitFor(() => prank.visible('#joinWrap'), 12000, 'prank join form');
  prank.$('#nm').value = 'colleague 1'; prank.submit('#join');
  await waitFor(() => prank.$('#joinErr').textContent, 12000, 'same-name message');
  ok(prank.$('#joinErr').textContent.includes('full name') && prank.visible('#joinWrap'), 'a name already taken asks for the full name or an initial');
  prank.$('#nm').value = 'Mickey "Mouse"'; prank.submit('#join');
  await waitFor(() => prank.visible('#wait'), 12000, 'prank joined');
  org.poke(); ps[0].poke();
  await waitFor(() => [org, ps[0]].every(p => p.$('#count').textContent === String(n + 1)), 12000, 'prank entry listed');
  ok(org.w.document.querySelectorAll('#roster [data-rm]').length === n + 1 && !ps[0].$('#roster .bin') && !prank.$('#roster .bin'), 'only the organiser sees a remove icon beside each name');
  ok(org.w.document.querySelectorAll('#roster [data-nc]').length === n + 1, 'the organiser also sees a new-code key beside each name');
  const bin = () => [...org.w.document.querySelectorAll('#roster [data-rm]')].find(b => b.getAttribute('aria-label') === 'Remove Mickey "Mouse"');
  bin().click();
  ok(org.w.document.querySelectorAll('#roster [data-rmyes]').length === 1, 'the icon asks for confirmation in that row');
  org.$('#roster [data-rmno]').click(); await sleep(20);
  ok(!!bin() && org.$('#count').textContent === String(n + 1), 'Cancel keeps the participant');
  org.$('#joinToggle').click();
  await waitFor(() => org.$('#joinState').textContent === 'Joining is closed', 12000, 'joining closed');
  bin().click(); org.$('#roster [data-rmyes]').click();
  await waitFor(() => org.$('#count').textContent === String(n), 12000, 'prank entry removed');
  ps[0].poke(); prank.poke();
  await waitFor(() => ps[0].$('#count').textContent === String(n) && prank.visible('#late'), 12000, 'removal synced');
  ok(prank.$('#lateTitle').textContent === 'Joining is closed' && !prank.visible('#joinWrap'), 'the removed person sees that joining is closed, with no join form');
  ok(ps[0].visible('#wait'), 'closing joining leaves everyone else registered');
  ok(!ps[0].$('#roster').textContent.includes('Mickey') && names.every(nm => org.$('#roster').textContent.includes(nm)), 'only that entry is removed, on every screen');
  ok(prank.errors.length === 0, 'no script errors on the removed person’s screen');
  prank.close();

  org.$('#revealDate').value = '2026-12-24'; org.$('#revealDate').dispatchEvent(new org.w.Event('change'));
  await waitFor(() => store.m.get(`g/${g}/meta`).includes('2026-12-24'), 12000, 'date saved');
  // clear two fakes together
  org.$('#joinToggle').click(); await waitFor(() => org.$('#joinState').textContent === 'Joining is open', 12000, 'joining reopened');
  const bots = createHandler(() => store);
  for (const name of ['Fake 1', 'Fake 2']) await bots(new Request(BASE + 'api/join', { method: 'POST', body: JSON.stringify({ g, name }) }));
  org.poke(); await waitFor(() => org.$('#count').textContent === String(n + 2), 12000, 'fakes listed');
  org.$('#pickStart').click();
  const tick = [...org.w.document.querySelectorAll('#roster [data-pick]')].filter(c => c.getAttribute('aria-label').startsWith('Select Fake'));
  tick.forEach(c => { c.checked = true; c.dispatchEvent(new org.w.Event('change', { bubbles: true })); });
  org.$('#pickGo').click();
  ok(org.$('#pickGo').textContent === 'Yes, remove 2' && org.$('#count').textContent === String(n + 2), 'removing several asks once more first');
  org.$('#pickGo').click();
  await waitFor(() => org.$('#count').textContent === String(n) && org.visible('#pickStart'), 12000, 'fakes removed');
  ok(names.every(nm => org.$('#roster').textContent.includes(nm)), 'only the ticked names are removed');
  ok(!ps[0].visible('#picks'), 'players do not see the select tools');

  org.$('#drawBtn').click();
  ok(org.$('#confirmNames').children.length === n && !org.$('#confirmNames').innerHTML.includes('<img'), 'the organiser checks every name before the draw');
  org.$('#confirmYes').click();
  await waitFor(() => JSON.parse(store.m.get(`g/${g}/meta`)).phase === 'drawn', 12000, 'drawn');
  ps.forEach(p => p.poke());
  await waitFor(() => ps.every(p => p.visible('#slipBox') && p.$('#childName').textContent), 15000, 'cards ready');
  const kids = ps.map(p => p.$('#childName').textContent);
  ok(kids.every((k, i) => k !== names[i]), 'nobody drew themselves');
  ok(!ps[0].$('#roster .bin') && !org.visible('#picks'), 'after the draw players still have no remove icon');
  ok(new Set(kids).size === n && kids.every(k => names.includes(k)), 'every name was drawn exactly once');
  ok(ps[0].$('#childLikes').textContent.startsWith('Gift hints: hint'), 'the card shows the Chris Child’s hints');
  ok(ps[0].$('#revealOn1').textContent.includes('Reveal on'), 'players see the reveal date');
  ok(!org.visible('#slipBox') && !org.$('#pairs').children.length, 'the organiser’s screen shows no matches');

  ps[0].$('#toggleSlip').click();
  ok(ps[0].$('#flip').classList.contains('open'), 'Open card flips the card');
  ok(!ps[0].visible('#childNew'), 'no "changed" notice when nothing changed');

  // second device with personal code
  const code = ps[4 % n].$('#myCode').textContent;
  const dev2 = openPage(store, { g });
  await waitFor(() => dev2.visible('#late'), 12000, 'late view on new device');
  dev2.$('#rc2').value = code.toLowerCase(); dev2.submit('#recover2');
  await waitFor(() => dev2.visible('#slipBox'), 12000, 'card on second device');
  ok(dev2.$('#childName').textContent === kids[4 % n], 'the personal code opens the same card on another device');
  const dev3 = openPage(store, { g });
  await waitFor(() => dev3.visible('#late'), 12000, 'late view');
  dev3.$('#rc2').value = 'AAAA-BBBB-CCCC'; dev3.submit('#recover2');
  await waitFor(() => dev3.$('#rc2Err').textContent, 12000, 'code error');
  ok(dev3.$('#rc2Err').textContent.includes("doesn't match") && dev3.visible('#late'), 'a wrong personal code is rejected');

  org.$('#revealBtn').click(); org.$('#confirmYes').click();
  await waitFor(() => JSON.parse(store.m.get(`g/${g}/meta`)).phase === 'revealed', 12000, 'revealed');
  [...ps, dev3].forEach(p => p.poke());
  await waitFor(() => ps.every(p => p.$('#pairs').children.length === n), 15000, 'reveal list');
  ok(ps.every(p => p.visible('#revealBox')), 'everyone sees the reveal');
  await waitFor(() => dev3.$('#lateTitle').textContent === 'The matches are out', 12000, 'outsider view');
  ok(!dev3.visible('#revealBox') && !dev3.$('#pairs').children.length, 'someone who is not in the game does not see the matches');
  org.poke(); await waitFor(() => org.visible('#revealBox'), 12000, 'organiser reveal');
  ok(!org.$('#roster [data-rm]'), 'remove icons disappear after the reveal');
  ok(!!org.$('#roster [data-nc]'), 'the new-code key stays after the reveal, so a lost code can still open the full list');
  ok(ps.every(p => p.$('#pairs').querySelectorAll('li.me').length === 2), 'each person’s own two pairs are highlighted');
  const text = [...ps[0].$('#pairs').children].map(li => li.textContent);
  ok(names.every((nm, i) => text.some(t => t.startsWith(String(text.findIndex(x => x === t) + 1).padStart(2, '0') + nm) && t.endsWith(kids[i]))), 'revealed pairs match what each person drew');

  org.$('#resetBtn').click(); org.$('#confirmYes').click();
  await waitFor(() => JSON.parse(store.m.get(`g/${g}/meta`)).phase === 'joining', 12000, 'reset');
  ps.forEach(p => p.poke());
  await waitFor(() => ps.every(p => p.visible('#wait')), 15000, 'back to waiting');
  ok(true, 'reset puts everyone back to waiting, still registered');

  org.$('#lockBtn').click();
  await waitFor(() => !org.visible('#org') && org.visible('#orgLogin'), 12000, 'locked');
  ok(true, 'organiser can lock the tools on a shared computer');

  const errs = [...ps, org, dev2, dev3].flatMap(p => p.errors);
  ok(errs.length === 0, 'no script errors on any screen' + (errs.length ? ': ' + errs.slice(0, 2).join(' | ') : ''));
  [...ps, org, dev2, dev3].forEach(p => p.close());
}

await section('End to end: team of 3', () => teamGame(3));
await section('End to end: team of 10', () => teamGame(10));
await section('End to end: team of 30', () => teamGame(30));
await section('Page: hidden means hidden, and quiet pages rest', async () => {
  const css = HTML.slice(HTML.indexOf('<style>'), HTML.indexOf('</style>'));
  const forced = (css.match(/[^{}]*\{[^{}]*display:(?!none)[a-z-]+\s*!important[^{}]*\}/g) || []);
  ok(forced.length === 0, 'no style forces a hidden part of the page to show');
  const land = openPage(memStore());
  await waitFor(() => land.visible('#create'), 12000, 'start page');
  ok(!land.visible('#codeBox'), 'the personal code box is not on the start page');
  land.close();
  ok(!/<footer|class="top"/.test(HTML), 'there is no separate header or footer');
  const opens = (css.match(/[^{}]*\{[^{}]*animation:(?:up|drop|row|in) [^{}]*\}/g) || []).map(r => r.split('{')[0].trim()).filter(r => !/^(\.pairs li|\.confirm)$/.test(r));
  ok(opens.length === 0, 'nothing slides into place when the page opens' + (opens.length ? ': ' + opens : ''));
  const st = openPage(memStore());
  await waitFor(() => !st.w.document.documentElement.classList.contains('boot'), 2500, 'cover lifted');
  ok(st.visible('#create') && !st.visible('#loading'), 'the start page appears once, with the form ready');
  st.close();
  const delay = new Function('return ' + HTML.match(/const pollDelay = (.*?);\n/)[1])();
  ok(delay(0) === 5000 && delay(2 * 6e4) === 15000 && delay(10 * 6e4) === 60000 && delay(36e5) === 300000, 'checks slow from every 5 seconds to every 5 minutes when nothing happens');
  let t = 0, n = 0; while (t < 8 * 36e5){ t += delay(t); n++; }
  ok(n < 200, `a page left open for 8 hours checks ${n} times instead of 5,760`);
});

await section('End to end: invalid link', async () => {
  const p = openPage(memStore(), { g: 'NOPE99' });
  await waitFor(() => p.visible('#notfound'), 12000, 'not found view');
  await waitFor(() => !p.w.document.documentElement.classList.contains('boot'), 2500, 'cover lifted');
  ok(!p.visible('#create'), 'a broken link does not show the create form');
  ok(p.$('#nfMsg').textContent.includes('not valid'), 'a broken invite link shows a clear message');
  p.close();
});

await section('New personal code for someone who lost theirs (after the draw)', async () => {
  const c = client(), { g, key } = (await c.call('create', { body: { name: 'T', pin: 'secret1' } })).data;
  const toks = {};
  for (const n of ['Asha', 'Bala', 'Chitra', 'Devi', 'Esha']) toks[n] = (await c.call('join', { body: { g, name: n } })).data.token;
  await c.call('admin', { key, body: { g, action: 'draw' } });
  const before = {}; for (const n in toks) before[n] = (await c.call('state?g=' + g, { token: toks[n] })).data.child.name;
  const drawBefore = c.store.m.get(`g/${g}/assign`);
  const devi = (await c.call('state?g=' + g, { token: toks.Devi })).data.me.id;
  ok((await c.call('admin', { body: { g, action: 'newcode', id: devi } })).status === 403, 'only the organiser can make a new code');
  ok((await c.call('admin', { key, body: { g, action: 'newcode', id: 'NOSUCHID' } })).status === 404, 'an unknown person is refused');
  const r = await c.call('admin', { key, body: { g, action: 'newcode', id: devi } });
  ok(r.status === 200 && /^[A-Z0-9]{12}$/.test(r.data.code) && !('child' in r.data), 'the organiser gets a new code, and nothing about the match');
  ok((await c.call('state?g=' + g, { token: toks.Devi })).data.me === null, 'her old code no longer works');
  const now = (await c.call('state?g=' + g, { token: r.data.code })).data;
  ok(now.me && now.me.name === 'Devi' && now.child.name === before.Devi, 'her new code opens her own card, with the same Chris Child');
  let same = true; for (const n of ['Asha', 'Bala', 'Chitra', 'Esha']) same = same && (await c.call('state?g=' + g, { token: toks[n] })).data.child.name === before[n];
  ok(same, "everyone else's code still works and shows the same Chris Child");
  ok(c.store.m.get(`g/${g}/assign`) === drawBefore, 'the draw itself is untouched');
  const org = openPage(c.store, { g, pin: 'secret1' });
  await waitFor(() => org.visible('#org') && org.$(`[data-nc="${devi}"]`), 12000, 'organiser rows');
  org.$(`[data-nc="${devi}"]`).click();
  await waitFor(() => org.$(`[data-ncyes="${devi}"]`), 5000, 'confirm');
  ok(/old code stops working/.test(org.$('#roster').textContent), 'it asks first, in the same row');
  org.$(`[data-ncyes="${devi}"]`).click();
  await waitFor(() => org.$('code.nc'), 8000, 'new code shown');
  const shown = org.$('code.nc').textContent.replace(/-/g, '');
  org.$(`[data-nccopy="${devi}"]`).click(); await sleep(30);
  ok(org.w.copied === org.$('code.nc').textContent, 'the new code shows in her row and can be copied');
  ok(!(await c.call('state?g=' + g, { token: r.data.code })).data.me, 'making another code retires the one before it');
  const her = openPage(c.store, { g });
  await waitFor(() => her.visible('#late'), 12000, 'her page');
  her.$('#rc2').value = shown.toLowerCase(); her.submit('#recover2');
  await waitFor(() => her.visible('#slipBox'), 12000, 'her card');
  ok(her.$('#childName').textContent === before.Devi, 'she types the new code on another phone and sees her Chris Child');
  org.$(`[data-ncdone="${devi}"]`).click(); await sleep(30);
  ok(!org.$('code.nc'), 'Done hides the code again');
  ok(!org.errors.length && !her.errors.length, 'no page errors' + (org.errors.length || her.errors.length ? ': ' + org.errors.concat(her.errors) : ''));
  org.close(); her.close();
});

await section('Surprise boxes: API, on a game that is already drawn', async () => {
  let clock = Date.parse('2026-12-21T05:00:00Z');            // Monday 10:30 in India
  const c = client({ now: () => clock }), { g, key } = (await c.call('create', { body: { name: 'T', pin: 'secret1' } })).data;
  const tok = {};
  for (const n of ['Asha', 'Bala', 'Chitra', 'Devi', 'Esha']) tok[n] = (await c.call('join', { body: { g, name: n } })).data.token;
  await c.call('admin', { key, body: { g, action: 'date', revealOn: '2026-12-23' } });
  await c.call('admin', { key, body: { g, action: 'track', from: '2026-12-21' } });
  ok((await c.call('tick', { body: { g }, token: tok.Asha })).status === 409, 'no ticking before the names are drawn');
  await c.call('admin', { key, body: { g, action: 'draw' } });
  const st = async n => (await c.call('state?g=' + g, { token: tok[n] })).data;
  const before = {}; for (const n in tok) before[n] = (await st(n)).child.name;
  const snap = () => JSON.stringify([...c.store.m].filter(([k]) => !k.includes('/t/')).sort());
  const s0 = snap();
  const a = await st('Asha');
  ok(JSON.stringify(a.track) === JSON.stringify({ days: ['2026-12-21', '2026-12-22', '2026-12-23'], today: '2026-12-21', mine: [] }) && !a.tracker, 'each player gets 3 boxes, Monday to Wednesday, and no tracker');
  ok((await c.call('tick', { body: { g } })).status === 403, 'nobody can tick without a personal code');
  ok(JSON.stringify((await c.call('tick', { body: { g, on: true }, token: tok.Asha })).data.mine) === '["2026-12-21"]', "ticking fills today's box");
  ok((await c.call('tick', { body: { g, on: false }, token: tok.Asha })).data.mine.length === 0, 'a tap by mistake can be undone the same day');
  await c.call('tick', { body: { g, on: true }, token: tok.Asha });
  await c.call('tick', { body: { g, on: true }, token: tok.Bala });
  ok((await st('Chitra')).track.mine.length === 0 && !JSON.stringify(await st('Chitra')).includes('"rows"'), "players don't see anyone else's ticks");
  clock = Date.parse('2026-12-21T18:29:00Z');
  ok((await st('Asha')).track.today === '2026-12-21', 'Monday 23:59 in India is still Monday');
  clock = Date.parse('2026-12-21T18:31:00Z');
  ok((await st('Asha')).track.today === '2026-12-22', 'a new box opens at midnight India time');
  await c.call('tick', { body: { g, on: true }, token: tok.Asha });
  ok(JSON.stringify((await c.call('tick', { body: { g, on: false }, token: tok.Asha })).data.mine) === '["2026-12-21"]', "undoing today never touches yesterday's tick");
  await c.call('tick', { body: { g, on: true }, token: tok.Asha });
  ok((await c.call('state?g=' + g)).data.tracker === undefined, 'without the PIN there is no tracker');
  const o = (await c.call('state?g=' + g, { key })).data.tracker;
  const ids = Object.fromEntries((await c.call('state?g=' + g, { key })).data.players.map(p => [p.name, p.id]));
  ok(o && o.today === '2026-12-22' && JSON.stringify(o.rows[ids.Asha]) === '["2026-12-21","2026-12-22"]' && JSON.stringify(o.rows[ids.Bala]) === '["2026-12-21"]' && !o.rows[ids.Chitra], "the organiser sees everyone's boxes");
  ok(!JSON.stringify(o).match(/child|map|Bala.*Asha/), 'the tracker says nothing about who has whom');
  clock = Date.parse('2026-12-24T05:00:00Z');
  ok((await c.call('tick', { body: { g, on: true }, token: tok.Devi })).status === 409, 'no ticking after the last surprise day');
  ok(snap() === s0, 'names, codes, hints, the draw and the settings are exactly as before');
  let same = true; for (const n in tok) same = same && (await st(n)).child.name === before[n];
  ok(same, 'everyone still has the same Chris Child');
  clock = Date.parse('2026-12-23T05:00:00Z');
  await c.call('admin', { key, body: { g, action: 'reveal' } });
  ok((await c.call('tick', { body: { g, on: true }, token: tok.Devi })).status === 409, 'the boxes close once everyone is revealed');
  ok(!!(await c.call('state?g=' + g, { key })).data.tracker, 'the organiser can still see the tracker after the reveal');
});

await section('Surprise boxes: settings, removing and resetting', async () => {
  const c = client({ now: () => Date.parse('2026-12-21T05:00:00Z') }), { g, key } = (await c.call('create', { body: { name: 'T', pin: 'secret1' } })).data;
  const tok = []; for (const n of ['A1', 'B2', 'C3', 'D4']) tok.push((await c.call('join', { body: { g, name: n } })).data.token);
  await c.call('admin', { key, body: { g, action: 'draw' } });
  ok(!(await c.call('state?g=' + g, { token: tok[0] })).data.track, 'no boxes until the organiser sets the days');
  ok((await c.call('admin', { key, body: { g, action: 'track', from: '21-12-2026' } })).status === 400, 'a badly written date is refused');
  ok((await c.call('admin', { body: { g, action: 'track', from: '2026-12-21' } })).status === 403, 'only the organiser can set the days');
  await c.call('admin', { key, body: { g, action: 'track', from: '2026-12-21' } });
  await c.call('admin', { key, body: { g, action: 'date', revealOn: '2026-12-31' } });
  ok(!(await c.call('state?g=' + g, { token: tok[0] })).data.track, 'more than 7 days gives no boxes (the organiser is told why)');
  await c.call('admin', { key, body: { g, action: 'date', revealOn: '2026-12-23' } });
  for (const t of tok) await c.call('tick', { body: { g, on: true }, token: t });
  const me0 = (await c.call('state?g=' + g, { token: tok[0] })).data.me.id;
  await c.call('admin', { key, body: { g, action: 'remove', id: me0 } });
  ok(![...c.store.m.keys()].includes(`g/${g}/t/${me0}`) && [...c.store.m.keys()].filter(k => k.includes('/t/')).length === 3, "removing someone removes only their ticks");
  await c.call('admin', { key, body: { g, action: 'reset' } });
  ok(![...c.store.m.keys()].some(k => k.includes('/t/')), 'resetting the game clears the ticks for the next round');
});

await section('Surprise boxes: on the page', async () => {
  const clock = () => Date.parse('2026-12-22T06:00:00Z');   // Tuesday
  const c = client({ now: clock }), { g, key } = (await c.call('create', { body: { name: 'T', pin: 'secret1' } })).data;
  const tok = {}; for (const n of ['Asha', 'Bala', 'Chitra']) tok[n] = (await c.call('join', { body: { g, name: n } })).data.token;
  await c.call('admin', { key, body: { g, action: 'date', revealOn: '2026-12-23' } });
  await c.call('admin', { key, body: { g, action: 'draw' } });
  const org = openPage(c.store, { g, pin: 'secret1', now: clock });
  await waitFor(() => org.visible('#trackNote'), 12000, 'organiser hint');
  ok(/first surprise day/.test(org.$('#trackNote').textContent) && !org.visible('#tracker'), 'the organiser is told to set the first surprise day');
  org.$('#trackFrom').value = '2026-12-21'; org.$('#trackFrom').dispatchEvent(new org.w.Event('change'));
  await waitFor(() => org.visible('#tracker'), 12000, 'tracker');
  ok(!org.visible('#trackNote') && org.$('#trkSum').children.length === 3, 'once set, the tracker shows the 3 days');
  const p = openPage(c.store, { g, token: tok.Asha, now: clock });
  await waitFor(() => p.visible('#track'), 12000, 'boxes');
  const boxes = [...p.w.document.querySelectorAll('#trackDays .day')];
  ok(boxes.length === 3 && boxes[0].classList.contains('no') && boxes[1].matches('button.today') && /Big day/.test(boxes[2].textContent), 'the player sees Monday missed, Tuesday to tick and Wednesday as the big day');
  p.$('#trackDays [data-tick]').click();
  await waitFor(() => /Yes!/.test(p.$('#trackDays').textContent), 12000, 'ticked');
  await waitFor(() => [...c.store.m.keys()].some(k => k.includes('/t/')), 12000, 'tick saved');
  ok(/"2026-12-22"/.test([...c.store.m].find(([k]) => k.includes('/t/'))[1]), "tapping today's box saves it, for Tuesday");
  org.poke();
  await waitFor(() => org.$('#trkList .dot.y'), 12000, 'organiser sees tick');
  ok(org.w.document.querySelectorAll('#trkList .trow').length === 4 && /1\s*of 3 surprised/.test(org.$('#trkSum .now').textContent), "the organiser sees today's count and everyone's row");
  ok(!org.$('#trkList').textContent.includes(p.$('#childName').textContent + '✓') && !p.visible('#tracker'), 'players never see the tracker');
  p.$('#trackDays [data-tick]').click();
  await waitFor(() => /Tap if yes/.test(p.$('#trackDays').textContent) && ![...c.store.m.keys()].some(k => k.includes('/t/')), 12000, 'unticked');
  await sleep(150);
  ok(true, 'tapping again undoes it');
  ok(!org.errors.length && !p.errors.length, 'no page errors' + (org.errors.length || p.errors.length ? ': ' + org.errors.concat(p.errors) : ''));
  org.close(); p.close();
});

await section('Countdown runs to 6 PM on the reveal day', async () => {
  const c = client(), { g, key } = (await c.call('create', { body: { name: 'T', pin: 'secret1' } })).data;
  const tok = []; for (const n of ['A1', 'B2', 'C3']) tok.push((await c.call('join', { body: { g, name: n } })).data.token);
  await c.call('admin', { key, body: { g, action: 'date', revealOn: '2026-12-23' } });
  await c.call('admin', { key, body: { g, action: 'draw' } });
  const before = JSON.stringify([...c.store.m].sort());
  const p = openPage(c.store, { g, token: tok[0] });
  await waitFor(() => p.visible('#slipBox'), 12000, 'card');
  const at = async iso => { p.w.Date.now = () => Date.parse(iso); p.poke(); await sleep(60); return p.visible('#countdown') ? [...p.w.document.querySelectorAll('#countdown b')].map(b => b.textContent).join(' ') : 'hidden'; };
  ok(await at('2026-12-21T13:26:00Z') === '1 23 4', 'Monday 6:56 PM shows 1 day 23 hours 4 minutes to Wednesday 6 PM');
  ok(await at('2026-12-23T05:00:00Z') === '0 7 30', 'Wednesday 10:30 AM still counts down: 7 hours 30 minutes');
  ok(await at('2026-12-23T12:31:00Z') === 'hidden', 'it disappears once it is 6 PM');
  ok(p.$('#revealOn1').textContent === 'Reveal on Wednesday, 23 December at 6 PM.' || /Reveal on Wednesday,? .*23.* at 6 PM\.$/.test(p.$('#revealOn1').textContent), 'the line under it says 6 PM');
  ok(p.$('#phase') ? true : (await c.call('state?g=' + g)).data.phase === 'drawn', 'nothing is revealed when the countdown ends');
  ok(JSON.stringify([...c.store.m].sort()) === before, 'the game data is untouched');
  ok(!p.errors.length, 'no page errors' + (p.errors.length ? ': ' + p.errors : ''));
  p.close();
});

await section('Greetings: API, 37 people on a drawn game', async () => {
  let clock = Date.parse('2026-12-22T18:29:00Z');            // Tuesday 23:59 in India
  const c = client({ now: () => clock }), { g, key } = (await c.call('create', { body: { name: 'T', pin: 'secret1' } })).data;
  const tok = {}, id = {}; let ip = 0;
  for (let i = 1; i <= 37; i++){ const r = (await c.call('join', { body: { g, name: 'P' + i }, ip: '10.0.1.' + (ip++) })).data; tok['P' + i] = r.token; id['P' + i] = r.me.id; }
  await c.call('admin', { key, body: { g, action: 'date', revealOn: '2026-12-23' } });
  await c.call('admin', { key, body: { g, action: 'draw' } });
  const st = async n => (await c.call('state?g=' + g, { token: tok[n] })).data;
  const note = (n, child, ma) => c.call('note', { token: tok[n], body: { g, child, ma } });
  const snap = () => JSON.stringify([...c.store.m].filter(([k]) => !k.includes('/n/')).sort()), s0 = snap();
  ok(!(await st('P1')).notes && (await note('P1', 'x', 'y')).status === 409, 'no greetings before the reveal day');
  clock = Date.parse('2026-12-22T18:31:00Z');
  ok(JSON.stringify((await st('P1')).notes) === '{"mine":{"child":"","ma":""}}', 'the two boxes open at midnight on the reveal day, with no names given away');
  ok((await c.call('note', { body: { g, child: 'x' } })).status === 403, 'nobody can write without a personal code');
  const saved = await Promise.all(Object.keys(tok).map(n => note(n, `KID from ${n}!`, `MA from ${n}!`)));
  ok(saved.every(r => r.status === 200), 'all 37 can save at the same moment');
  const pre = await Promise.all(Object.keys(tok).map(async n => { const t = JSON.stringify(await st(n)); return t.includes(`KID from ${n}!`) && t.match(/(KID|MA) from/g).length === 2 && !t.includes('"got"'); }));
  ok(pre.every(Boolean), 'before the reveal, each person sees only what they wrote themselves');
  ok(!/(KID|MA) from/.test(JSON.stringify((await c.call('state?g=' + g, { key })).data)), 'the organiser sees no greetings');
  ok(snap() === s0, 'names, codes, hints, the draw and the settings are exactly as before');
  await c.call('admin', { key, body: { g, action: 'reveal' } });
  const map = JSON.parse(c.store.m.get(`g/${g}/assign`)).map, nameOf = Object.fromEntries(Object.entries(id).map(([n, i]) => [i, n]));
  let right = 0;
  for (const n in tok){
    const maN = nameOf[Object.keys(map).find(k => map[k] === id[n])], kidN = nameOf[map[id[n]]], d = await st(n), t = JSON.stringify(d.notes);
    if (d.notes.got.ma === `KID from ${maN}!` && d.notes.got.child === `MA from ${kidN}!` && d.notes.names.ma === maN && d.notes.names.child === kidN && t.match(/(KID|MA) from/g).length === 4) right++;
  }
  ok(right === 37, 'after the reveal all 37 get exactly the two greetings meant for them (' + right + ' of 37)');
  const pub = JSON.stringify((await c.call('state?g=' + g)).data) + JSON.stringify((await c.call('state?g=' + g, { key })).data);
  ok(!/(KID|MA) from/.test(pub), 'after the reveal, visitors and the organiser still see no greetings');
  const kid = nameOf[map[id.P1]];
  await note('P1', '  Line one\r\n\r\n\r\n\r\nLine two \u0007 ', '');
  ok((await st(kid)).notes.got.ma === 'Line one\n\nLine two', 'greetings can be changed after the reveal, and keep their line breaks');
  ok((await note('P1', 'z'.repeat(900), '')).data.mine.child.length === 500, 'over-long greetings are trimmed to 500');
  await note('P1', '', '');
  ok(!c.store.m.has(`g/${g}/n/${id.P1}`), 'clearing both boxes removes the greeting');
  await c.call('admin', { key, body: { g, action: 'reset' } });
  ok(![...c.store.m.keys()].some(k => k.includes('/n/')), 'only resetting the game clears the greetings');
});

await section('Greetings: a changed match never delivers to the wrong person', async () => {
  const c = client({ now: () => Date.parse('2026-12-23T05:00:00Z') }), { g, key } = (await c.call('create', { body: { name: 'T', pin: 'secret1' } })).data;
  const tok = {}; for (const n of ['A1', 'B2', 'C3', 'D4', 'E5']){ const r = (await c.call('join', { body: { g, name: n } })).data; tok[r.me.id] = r.token; }
  await c.call('admin', { key, body: { g, action: 'date', revealOn: '2026-12-23' } });
  await c.call('admin', { key, body: { g, action: 'draw' } });
  const map = JSON.parse(c.store.m.get(`g/${g}/assign`)).map, giver = Object.keys(map)[0], gone = map[giver], next = map[gone];
  for (const i in tok) await c.call('note', { token: tok[i], body: { g, child: 'for my child', ma: 'for my ma' } });
  await c.call('admin', { key, body: { g, action: 'remove', id: gone } });
  ok(!c.store.m.has(`g/${g}/n/${gone}`), "removing someone removes only their own greetings");
  ok((await c.call('state?g=' + g, { token: tok[giver] })).data.notes.mine.child === '', 'their Chris Ma gets an empty box for the new match');
  await c.call('admin', { key, body: { g, action: 'reveal' } });
  ok((await c.call('state?g=' + g, { token: tok[next] })).data.notes.got.ma === '', "a greeting written to someone else is not passed on");
});

await section('Greetings and names popup: on the page', async () => {
  const clock = () => Date.parse('2026-12-23T06:00:00Z');
  const c = client({ now: clock }), { g, key } = (await c.call('create', { body: { name: 'T', pin: 'secret1' } })).data;
  const tok = {}; for (const n of ['Asha', 'Bala', '<img src=x onerror=alert(1)>']) tok[n] = (await c.call('join', { body: { g, name: n } })).data.token;
  await c.call('admin', { key, body: { g, action: 'date', revealOn: '2026-12-24' } });
  await c.call('admin', { key, body: { g, action: 'track', from: '2026-12-22' } });
  await c.call('admin', { key, body: { g, action: 'draw' } });
  await c.call('tick', { token: tok.Asha, body: { g, on: true } });
  const org = openPage(c.store, { g, pin: 'secret1', now: clock });
  await waitFor(() => org.visible('#tracker'), 12000, 'tracker');
  const tiles = () => [...org.$('#trkSum').children];
  ok(!org.visible('#pop') && tiles()[1].matches('[data-day="2026-12-23"]') && !tiles()[2].hasAttribute('data-day'), 'days that have started can be clicked, later ones cannot');
  tiles()[1].click();
  const lists = () => [...org.w.document.querySelectorAll('#popB .poplist')].map(u => [...u.children].map(l => l.textContent));
  ok(org.visible('#pop') && lists()[0].join() === 'Asha' && lists()[1].length === 2 && /1 of 3 surprised/.test(org.$('#popS').textContent), 'clicking the number lists who got a surprise, and who has not ticked');
  ok(!org.$('#popB img'), 'names are shown as plain text');
  await c.call('tick', { token: tok.Bala, body: { g, on: true } }); org.poke();
  await waitFor(() => lists()[0].length === 2, 12000, 'live popup');
  ok(true, 'the open popup updates when someone ticks');
  org.w.document.dispatchEvent(new org.w.KeyboardEvent('keydown', { key: 'Escape' }));
  ok(!org.visible('#pop'), 'Escape closes it');
  tiles()[0].click(); ok(/No one has ticked/.test(org.$('#popB').textContent), 'a day with no ticks says so');
  org.$('#popX').click(); ok(!org.visible('#pop'), 'the close button closes it');
  const p = openPage(c.store, { g, token: tok.Asha, now: clock });
  await waitFor(() => p.visible('#slipBox'), 12000, 'card');
  ok(!p.visible('#grForm') && !p.visible('#grGot') && !p.visible('#pop'), 'before the reveal day players see no greeting boxes');
  await c.call('admin', { key, body: { g, action: 'date', revealOn: '2026-12-23' } }); p.poke();
  await waitFor(() => p.visible('#grForm'), 12000, 'greeting boxes');
  ok(p.$('#grChildL').textContent === 'To my Chris Child' && p.$('#grMaL').textContent === 'To my Chris Ma' && !p.visible('#grGot'), 'on the reveal day two boxes appear, without names');
  const type = (q, v) => { p.$(q).value = v; p.$(q).dispatchEvent(new p.w.Event('input')); };
  type('#grChild', 'Merry <b>Christmas</b>'); type('#grMa', 'Thank you!');
  await c.call('tick', { token: tok.Asha, body: { g, on: false } }); p.poke(); await sleep(120);
  ok(p.$('#grChild').value === 'Merry <b>Christmas</b>' && /Not saved/.test(p.$('#grState').textContent), 'typing is not lost when the page updates');
  p.submit('#grForm');
  await waitFor(() => p.$('#grState').textContent === 'Saved' && !p.$('#grSave').disabled, 12000, 'saved');
  ok([...c.store.m.keys()].filter(k => k.includes('/n/')).length === 1, 'saving stores the greeting');
  type('#grMa', 'Thank you so much!');
  await c.call('admin', { key, body: { g, action: 'reveal' } }); p.poke();
  await waitFor(() => p.visible('#grGot'), 12000, 'received greetings');
  ok(p.visible('#revealBox') && p.$('#grMa').value === 'Thank you so much!' && /No greeting yet/.test(p.$('#grList').textContent) && /^To .+, my Chris Ma$/.test(p.$('#grMaL').textContent), 'after the reveal the list still shows, an unsaved greeting is kept, and the boxes now name people');
  const asha = JSON.parse(c.store.m.get(`g/${g}/assign`)).map, me = (await c.call('state?g=' + g, { token: tok.Asha })).data.me.id;
  let kidTok; for (const n in tok){ if ((await c.call('state?g=' + g, { token: tok[n] })).data.me.id === asha[me]) kidTok = tok[n]; }
  const k = openPage(c.store, { g, token: kidTok, now: clock });
  await waitFor(() => k.visible('#grGot'), 12000, 'child page');
  ok(k.$('#grList').textContent.includes('Merry <b>Christmas</b>') && k.$('#grList').textContent.includes('From Asha, your Chris Ma') && !k.$('#grList p b'), 'the Chris Child reads the greeting, as plain text');
  org.poke(); await waitFor(() => org.visible('#revealBox'), 12000, 'organiser reveal');
  ok(!org.visible('#grForm') && !org.visible('#grGot'), 'an organiser who is not playing sees no greetings');
  const errs = [org, p, k].flatMap(x => x.errors); ok(!errs.length, 'no page errors' + (errs.length ? ': ' + errs : ''));
  await sleep(150); org.close(); p.close(); k.close();
});

await section('One by one: API, 37 people on a drawn game', async () => {
  const { call, store } = client();
  const { g, key } = (await call('create', { body: { name: 'T', pin: 'secret1' } })).data;
  const toks = []; for (let i = 0; i < 37; i++) toks.push((await call('join', { body: { g, name: 'P' + i }, ip: 'i' + i })).data.token);
  const live = b => call('admin', { key, body: { g, action: 'live', ...b } }), org = async () => (await call('state?g=' + g, { key })).data;
  const ps = (await org()).players;
  ok((await live({ first: ps[0].id })).status === 409, 'not possible before the draw');
  await call('admin', { key, body: { g, action: 'draw' } });
  const rest = () => JSON.stringify([...store.m].filter(([k]) => !k.endsWith('/live')).sort()), before = rest();
  const map = JSON.parse(store.m.get(`g/${g}/assign`)).map, nm = id => ps.find(p => p.id === id).name;
  ok((await call('admin', { token: toks[0], body: { g, action: 'live', first: ps[0].id } })).status === 403, 'players cannot run it');
  ok((await org()).live === null && (await live({ first: 'NOPE' })).status === 400, 'nothing shown until a real first person is chosen');
  const first = ps[5].id; let r = await live({ first });
  ok(r.data.live.n === 0 && r.data.live.names.join() === nm(first), 'starting shows only the first person');
  ok((await live({ first: ps[6].id })).data.live.names[0] === nm(first), 'starting twice keeps the first person');
  const [x, y] = [await live({ n: 0 }), await live({ n: 0 })];
  ok(x.data.live.n === 1 && y.data.live.n === 1, 'a double click reveals only one');
  let cur = first, right = true, sealed = true;
  for (let n = 1; n < 37; n++){
    r = await live({ n });
    if (n === 20) for (const t of toks){ const d = (await call('state?g=' + g, { token: t })).data; if ('live' in d || d.pairs) sealed = false; }
    if (r.data.live.names.length !== n + 2) right = false;
  }
  for (const n of r.data.live.names){ if (n !== nm(cur)) right = false; cur = map[cur]; }
  ok(right, 'each step adds exactly one name, and every name matches the real draw');
  ok(sealed, 'players see none of it on their phones');
  ok(new Set(r.data.live.names).size === 37 && r.data.live.names[37] === nm(first), 'everyone gets a turn once, and the last one leads back to the first');
  ok((await live({ n: 37 })).data.live.n === 37, 'it stops at the end');
  ok(rest() === before, 'names, codes, draw, ticks and settings are byte-for-byte the same');
  await live({ clear: true }); ok((await org()).live === null && rest() === before, 'start again clears only the progress');
  await live({ first }); await call('admin', { key, body: { g, action: 'reveal' } });
  ok((await live({ n: 0 })).data.live.n === 1, 'it also works after Reveal all');
  await call('admin', { key, body: { g, action: 'reset' } }); ok(!store.m.has(`g/${g}/live`), 'reset clears it');
});

await section('One by one: on the page', async () => {
  const c = client(), { g, key } = (await c.call('create', { body: { name: 'T', pin: 'secret1' } })).data;
  const tok = {}; for (const n of ['Asha', 'Bala', '<img src=x onerror=alert(1)>']) tok[n] = (await c.call('join', { body: { g, name: n } })).data.token;
  const o = openPage(c.store, { g, pin: 'secret1' });
  await waitFor(() => o.visible('#org'), 12000, 'organiser'); ok(!o.visible('#stageRow') && !o.visible('#stage'), 'no button before the draw');
  await c.call('admin', { key, body: { g, action: 'draw' } }); o.poke();
  await waitFor(() => o.visible('#stageRow'), 12000, 'button');
  const p = openPage(c.store, { g, token: tok.Asha }); await waitFor(() => p.visible('#slipBox'), 12000, 'card');
  ok(!p.visible('#stageRow') && !p.visible('#stage'), 'players do not get the button');
  o.$('#stageBtn').click(); ok(o.visible('#stage') && o.$('#stFirst').options.length === 3, 'it opens and asks who goes first');
  const map = JSON.parse(c.store.m.get(`g/${g}/assign`)).map, id = o.$('#stFirst').options[0].value;
  const names = Object.fromEntries([...o.$('#stFirst').options].map(x => [x.value, x.textContent]));
  const big = () => o.$('.stname')?.textContent, btn = () => o.$('#stMain [data-st]');
  ok(o.w.document.querySelectorAll('#wheel path').length === 3 && !o.$('#wheel img'), 'the wheel has one slice for each person');
  const seen = new Set(); o.w.spinMs = 60;
  for (let i = 0; i < 12; i++){
    o.$('#stSpin').click(); if (!i) ok(o.$('#stSpin').disabled && o.$('[data-st=start]').disabled && !o.visible('#stWin'), 'buttons wait while it spins');
    await waitFor(() => o.visible('#stWin'), 12000, 'wheel');
    const rot = +o.$('#wheel').style.transform.match(/rotate\(([-\d.]+)deg/)[1], under = Math.floor(((((-90 - rot) % 360) + 360) % 360) / 120);
    const won = o.$('#stTitle').textContent.replace(' goes first!', ''); seen.add(won);
    if (won !== o.$('#stFirst').options[under].textContent) throw new Error('pointer shows a different name');
  }
  ok(seen.size > 1, 'the name under the pointer is always the name shown, and it varies');
  const won = o.$('#stTitle').textContent.replace(' goes first!', ''); ok(!c.store.m.has(`g/${g}/live`), 'spinning saves nothing');
  o.$('#stWin').click(); await waitFor(() => big() === won, 12000, 'start from the winner'); ok(true, 'the reveal starts from the name the wheel stopped on');
  await sleep(900); o.$('#stAgain').click(); o.$('#stAgain').click(); await waitFor(() => o.$('#stFirst'), 12000, 'restart'); await sleep(900);
  o.$('[data-st=start]').click(); await waitFor(() => big() === names[id], 12000, 'first up'); ok(/0 of 3/.test(o.$('#stCount').textContent), 'the first person is on screen, nothing revealed');
  let cur = id;
  for (let i = 1; i <= 3; i++){ cur = map[cur]; const b = btn(); b.click(); b.click(); await waitFor(() => o.$('#stCount').textContent.startsWith(i + ' of') && !btn()?.disabled, 12000, 'step ' + i); ok(big() === names[cur] && (i === 3 || btn().textContent.includes(names[cur])), `step ${i}: right name, and that person goes next`); }
  ok(!o.$('#stage img'), 'names are shown as plain text');
  o.$('#stX').click(); ok(!o.visible('#stage'), 'it can be closed'); o.$('#stageBtn').click(); ok(/3 of 3/.test(o.$('#stCount').textContent), 'and opened again at the same place');
  ok(!p.visible('#revealBox'), 'phones still show nothing'); btn().click(); p.poke();
  await waitFor(() => p.visible('#revealBox'), 12000, 'phones'); ok(true, 'the last button reveals on every phone');
  await sleep(900); o.$('#stAgain').click(); ok(/Yes/.test(o.$('#stAgain').textContent) && /3 of 3/.test(o.$('#stCount').textContent), 'start again asks first');
  o.$('#stAgain').click(); await waitFor(() => o.$('#stFirst'), 12000, 'restart'); ok(true, 'then starts over');
  await sleep(900); const errs = [o, p].flatMap(x => x.errors); ok(!errs.length, 'no page errors' + (errs.length ? ': ' + errs : '')); o.close(); p.close();
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail){ console.log('Failed: ' + failures.join('\n  ')); process.exit(1); }
process.exit(0);
