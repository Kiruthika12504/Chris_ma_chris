// Chris Ma Chris game API. Storage-agnostic: give it a store with
// get(key,{type:'json'}), setJSON(key,value), delete(key), list({prefix}) -> {blobs:[{key}]}.
import { createHash, randomInt } from 'node:crypto';

const ALPH = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const MAX_PLAYERS = 200;
const LOCK_FAILS = 8, LOCK_MS = 10 * 60 * 1000;

const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const fail = (m, s = 400) => json({ error: m }, s);
const sha = s => createHash('sha256').update(String(s)).digest('hex');
export const randCode = n => Array.from({ length: n }, () => ALPH[randomInt(ALPH.length)]).join('');
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
// Two names count as the same if only capitals, spaces or punctuation differ.
const nameKey = s => { const t = String(s ?? '').normalize('NFKC').toLowerCase(); return t.replace(/[^\p{L}\p{M}\p{N}]/gu, '') || t; };
const normCode = s => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// Shuffle into one loop: each person gives to the next, so nobody gets themselves.
export function drawLoop(ids){
  const a = ids.slice();
  for (let i = a.length - 1; i > 0; i--){ const j = randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  const map = {};
  a.forEach((id, i) => { map[id] = a[(i + 1) % a.length]; });
  return map;
}

export function createHandler(getStore){
  return async function handler(req, context){
    const s = getStore();
    const url = new URL(req.url);
    const route = url.pathname.replace(/^.*\/api\/?/, '').replace(/\/+$/, '');
    let body = {};
    if (req.method === 'POST'){
      try { body = await req.json(); } catch { return fail('Bad request'); }
      if (!body || typeof body !== 'object') return fail('Bad request');
    } else if (req.method !== 'GET') return fail('Method not allowed', 405);

    const K = g => ({ meta: `g/${g}/meta`, assign: `g/${g}/assign`, fails: who => `g/${g}/fails/${who}`, p: id => `g/${g}/p/${id}`, pp: `g/${g}/p/` });
    const loadPlayers = async g => {
      const { blobs } = await s.list({ prefix: K(g).pp });
      const all = await Promise.all(blobs.map(b => s.get(b.key, { type: 'json' })));
      return all.filter(Boolean).sort((a, b) => a.joined - b.joined || (a.id < b.id ? -1 : 1));
    };
    // Organiser's device key: too long to guess, so it keeps working while someone else is locked out for wrong PINs.
    const keyFor = m => sha('organiser:' + m.salt + m.pinHash);
    const publicPlayer = p => ({ id: p.id, name: p.name });

    try {
      /* ---- create a game ---- */
      if (route === 'create'){
        if (req.method !== 'POST') return fail('Method not allowed', 405);
        const name = clean(body.name, 60) || 'Chris Ma Chris';
        const pin = String(body.pin ?? '');
        if (pin.length < 6 || pin.length > 64) return fail('The organiser PIN must be at least 6 characters.');
        let g;
        for (let i = 0; i < 6; i++){ g = randCode(6); if (!(await s.get(K(g).meta, { type: 'json' }))) break; }
        const salt = randCode(16);
        const m = { name, salt, pinHash: sha(salt + pin), phase: 'joining', closed: false, round: 0, revealOn: '', created: Date.now() };
        await s.setJSON(K(g).meta, m);
        return json({ g, key: keyFor(m) });
      }

      const g = normCode(req.method === 'GET' ? url.searchParams.get('g') : body.g).slice(0, 12);
      if (!g) return fail('Missing game code.');
      const meta = await s.get(K(g).meta, { type: 'json' });
      if (!meta) return fail('This game link is not valid. Check the link with your organiser.', 404);

      const token = normCode(req.headers.get('x-token') || body.token || '');
      const pin = String(req.headers.get('x-pin') || body.pin || '');
      const players = await loadPlayers(g);
      const me = token ? players.find(p => p.tokenHash === sha(token)) : null;

      // Wrong PINs are counted per network address, so one person guessing doesn't lock out everyone else.
      const failKey = K(g).fails(sha(meta.salt + (context?.ip || 'unknown')).slice(0, 24));
      const checkPin = async () => {
        if (req.headers.get('x-key') === keyFor(meta)) return true;
        if (!pin) return false;
        const f = (await s.get(failKey, { type: 'json' })) || { n: 0, t: 0 };
        if (f.n >= LOCK_FAILS && Date.now() - f.t < LOCK_MS) return 'locked';
        if (sha(meta.salt + pin) === meta.pinHash){ if (f.n) await s.delete(failKey); return true; }
        await s.setJSON(failKey, { n: (Date.now() - f.t < LOCK_MS ? f.n : 0) + 1, t: Date.now() });
        return false;
      };

      /* ---- read the game ---- */
      if (route === 'state' && req.method === 'GET'){
        const admin = await checkPin();
        const out = { g, name: meta.name, phase: meta.phase, closed: !!meta.closed, round: meta.round, revealOn: meta.revealOn || '', players: players.map(publicPlayer),
          me: me ? { id: me.id, name: me.name, likes: me.likes } : null, isAdmin: admin === true, pinError: pin ? (admin === 'locked' ? 'locked' : admin !== true) : false };
        if (admin === true && pin) out.key = keyFor(meta);
        if (meta.phase !== 'joining'){
          const as = await s.get(K(g).assign, { type: 'json' });
          if (as && me && as.map[me.id]){
            const c = players.find(p => p.id === as.map[me.id]);
            out.child = c ? { name: c.name, likes: c.likes } : { name: 'A former participant', likes: '' };
          }
          if (meta.phase === 'revealed' && as){
            const ids = Object.keys(as.map), byId = Object.fromEntries(players.map(p => [p.id, p.name]));
            const pairs = []; let cur = ids[0];
            for (let i = 0; i < ids.length && cur; i++){ pairs.push({ from: byId[cur] || 'Someone', to: byId[as.map[cur]] || 'Someone', mine: !!me && (cur === me.id || as.map[cur] === me.id) }); cur = as.map[cur]; }
            out.pairs = pairs;
          }
        }
        return json(out);
      }

      /* ---- join or edit ---- */
      if (route === 'join' && req.method === 'POST'){
        const name = clean(body.name, 40), likes = clean(body.likes, 300);
        if (!name) return fail('Please enter your name.');
        if (meta.phase !== 'joining') return fail('Names have already been drawn, so joining is closed.', 409);
        const taken = (list, self) => list.some(p => p.id !== self && nameKey(p.name) === nameKey(name));
        const takenMsg = `There is already a member named "${name}". Please enter your full name or add your initial. If you joined earlier on another device, use your personal code instead.`;
        if (me){
          if (meta.closed && name !== me.name) return fail('Joining is closed, so names can no longer be changed. You can still edit your gift hints.', 409);
          if (nameKey(name) !== nameKey(me.name) && taken(players, me.id)) return fail(takenMsg, 409);
          await s.setJSON(K(g).p(me.id), { ...me, name, likes });
          return json({ token, me: { id: me.id, name, likes } });
        }
        if (meta.closed) return fail('The organiser has closed joining. Ask them to open it if you still need to join.', 409);
        if (taken(players)) return fail(takenMsg, 409);
        if (players.length >= MAX_PLAYERS) return fail('This game is full.', 409);
        const id = randCode(10), tok = randCode(12);
        await s.setJSON(K(g).p(id), { id, name, likes, tokenHash: sha(tok), joined: Date.now() });
        // Two people sending the same name at the same moment: the earlier entry stays.
        const now = await loadPlayers(g), at = now.findIndex(p => p.id === id);
        if (at > 0 && taken(now.slice(0, at))){ await s.delete(K(g).p(id)); return fail(takenMsg, 409); }
        return json({ token: tok, me: { id, name, likes } });
      }

      /* ---- organiser actions ---- */
      if (route === 'admin' && req.method === 'POST'){
        const ok = await checkPin();
        if (ok === 'locked') return fail('Too many wrong PINs from this network. Try again in 10 minutes.', 429);
        if (!ok) return fail('Wrong organiser PIN.', 403);
        const act = body.action;
        if (act === 'verify') return json({ ok: true, key: keyFor(meta) });
        if (act === 'joining'){
          if (meta.phase !== 'joining') return fail('Names are already drawn, so joining is closed.', 409);
          await s.setJSON(K(g).meta, { ...meta, closed: body.open !== true });
          return json({ ok: true });
        }
        if (act === 'date'){
          const d = String(body.revealOn || '');
          if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return fail('Invalid date.');
          await s.setJSON(K(g).meta, { ...meta, revealOn: d });
          return json({ ok: true });
        }
        if (act === 'rename'){
          await s.setJSON(K(g).meta, { ...meta, name: clean(body.name, 60) || meta.name });
          return json({ ok: true });
        }
        if (act === 'remove'){
          if (meta.phase !== 'joining') return fail('Players can only be removed before the draw.', 409);
          const id = normCode(body.id);
          if (!players.some(p => p.id === id)) return fail('No such player.', 404);
          await s.delete(K(g).p(id));
          return json({ ok: true });
        }
        if (act === 'draw'){
          if (meta.phase !== 'joining') return fail('Names are already drawn.', 409);
          if (players.length < 3) return fail('At least 3 participants are needed to draw.', 409);
          const round = (meta.round || 0) + 1;
          await s.setJSON(K(g).assign, { round, map: drawLoop(players.map(p => p.id)), at: Date.now() });
          await s.setJSON(K(g).meta, { ...meta, phase: 'drawn', round });
          return json({ ok: true, count: players.length });
        }
        if (act === 'reveal'){
          if (meta.phase !== 'drawn') return fail('Draw names before revealing.', 409);
          await s.setJSON(K(g).meta, { ...meta, phase: 'revealed', revealedAt: Date.now() });
          return json({ ok: true });
        }
        if (act === 'reset'){
          await s.delete(K(g).assign);
          await s.setJSON(K(g).meta, { ...meta, phase: 'joining', closed: false });
          return json({ ok: true });
        }
        return fail('Unknown action.');
      }

      return fail('Not found', 404);
    } catch (e){
      console.error(e);
      return fail('Something went wrong on the server. Please try again.', 500);
    }
  };
}
