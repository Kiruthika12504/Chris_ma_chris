// Chris Ma Chris game API. Storage-agnostic: give it a store with
// get(key,{type:'json'}), setJSON(key,value), delete(key), list({prefix}) -> {blobs:[{key}]}.
import { createHash, randomInt } from 'node:crypto';

const ALPH = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const MAX_PLAYERS = 200;
// New names accepted from one network in 10 minutes: roomy for an office joining together, slow for a script.
export const JOIN_LIMIT = 60;
const JOIN_MS = 10 * 60 * 1000;
const LOCK_FAILS = 8, LOCK_MS = 10 * 60 * 1000;
// Surprise boxes follow India time: a new box opens at midnight IST.
const IST_MS = 330 * 60 * 1000;
export const dayOf = ms => new Date(ms + IST_MS).toISOString().slice(0, 10);
// The surprise days run from the first surprise day to the reveal date, at most 7 days.
export function trackDays(from, to){
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '') || from > to) return [];
  const out = [];
  for (let t = Date.parse(from + 'T00:00:00Z'); out.length < 8 && t <= Date.parse(to + 'T00:00:00Z'); t += 864e5) out.push(new Date(t).toISOString().slice(0, 10));
  return out.length > 7 ? [] : out;
}

const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const fail = (m, s = 400) => json({ error: m }, s);
const sha = s => createHash('sha256').update(String(s)).digest('hex');
export const randCode = n => Array.from({ length: n }, () => ALPH[randomInt(ALPH.length)]).join('');
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
// Greetings keep their line breaks.
const NOTE_MAX = 500;
const cleanNote = s => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, NOTE_MAX);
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

export function createHandler(getStore, { now = () => Date.now() } = {}){
  return async function handler(req, context){
    const s = getStore();
    const url = new URL(req.url);
    const route = url.pathname.replace(/^.*\/api\/?/, '').replace(/\/+$/, '');
    let body = {};
    if (req.method === 'POST'){
      try { body = await req.json(); } catch { return fail('Bad request'); }
      if (!body || typeof body !== 'object') return fail('Bad request');
    } else if (req.method !== 'GET') return fail('Method not allowed', 405);

    const K = g => ({ meta: `g/${g}/meta`, assign: `g/${g}/assign`, fails: who => `g/${g}/fails/${who}`, p: id => `g/${g}/p/${id}`, pp: `g/${g}/p/`, t: id => `g/${g}/t/${id}`, tp: `g/${g}/t/`, n: id => `g/${g}/n/${id}`, np: `g/${g}/n/`, live: `g/${g}/live` });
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
      const src = sha(meta.salt + (context?.ip || 'unknown')).slice(0, 24);
      const failKey = K(g).fails(src);
      const checkPin = async () => {
        if (req.headers.get('x-key') === keyFor(meta)) return true;
        if (!pin) return false;
        const f = (await s.get(failKey, { type: 'json' })) || { n: 0, t: 0 };
        if (f.n >= LOCK_FAILS && Date.now() - f.t < LOCK_MS) return 'locked';
        if (sha(meta.salt + pin) === meta.pinHash){ if (f.n) await s.delete(failKey); return true; }
        await s.setJSON(failKey, { n: (Date.now() - f.t < LOCK_MS ? f.n : 0) + 1, t: Date.now() });
        return false;
      };

      // Greetings can be written from the reveal date on (India time), and after the reveal.
      const notesOpen = meta.phase === 'revealed' || (meta.phase === 'drawn' && !!meta.revealOn && dayOf(now()) >= meta.revealOn);
      const giverOf = (as, id) => Object.keys(as.map).find(k => as.map[k] === id) || '';
      // Each greeting remembers who it was written to, so a changed match never delivers it to someone else.
      const noteFor = (n, side, id) => n?.[side]?.to === id ? n[side].text : '';

      // One-by-one reveal: only the starting person and how many are revealed is stored, in its own record.
      // The names come from the draw, and only those already revealed ever leave the server.
      const liveView = (as, lv) => {
        if (!as || !lv || lv.round !== as.round || !as.map[lv.first]) return null;
        const total = Object.keys(as.map).length, n = Math.min(lv.n, total), names = [];
        for (let i = 0, cur = lv.first; i <= n; i++, cur = as.map[cur]) names.push(players.find(p => p.id === cur)?.name || 'Someone');
        return { n, total, names };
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
            out.childNew = as.changed?.[me.id] || 0;
            out.child = c ? { name: c.name, likes: c.likes } : { name: 'A former participant', likes: '' };
          }
          if (as && me && as.map[me.id] && notesOpen){
            const childId = as.map[me.id], maId = giverOf(as, me.id), read = id => s.get(K(g).n(id), { type: 'json' });
            const own = await read(me.id);
            out.notes = { mine: { child: noteFor(own, 'child', childId), ma: noteFor(own, 'ma', maId) } };
            // Nothing about who wrote, or whether anyone wrote, leaves the server before the reveal.
            if (meta.phase === 'revealed'){
              const [fromMa, fromChild] = await Promise.all([read(maId), read(childId)]), nm = id => players.find(p => p.id === id)?.name || 'Someone';
              out.notes.got = { ma: noteFor(fromMa, 'child', me.id), child: noteFor(fromChild, 'ma', me.id) };
              out.notes.names = { ma: nm(maId), child: nm(childId) };
            }
          }
          // Only people in the game, and the organiser, see the full list.
          if (meta.phase === 'revealed' && as && (me || admin === true)){
            const ids = Object.keys(as.map), byId = Object.fromEntries(players.map(p => [p.id, p.name]));
            const pairs = []; let cur = ids[0];
            for (let i = 0; i < ids.length && cur; i++){ pairs.push({ from: byId[cur] || 'Someone', to: byId[as.map[cur]] || 'Someone', mine: !!me && (cur === me.id || as.map[cur] === me.id) }); cur = as.map[cur]; }
            out.pairs = pairs;
          }
        }
        // Surprise boxes: each player sees only their own; the organiser sees everyone's.
        const days = trackDays(meta.trackFrom, meta.revealOn), today = dayOf(now());
        if (days.length && meta.phase !== 'joining' && me){
          const t = await s.get(K(g).t(me.id), { type: 'json' });
          out.track = { days, today, mine: t?.days || [] };
        }
        if (admin === true){
          out.trackFrom = meta.trackFrom || '';
          if (meta.phase !== 'joining') out.live = liveView(await s.get(K(g).assign, { type: 'json' }), await s.get(K(g).live, { type: 'json' }));
          if (days.length && meta.phase !== 'joining'){
            const { blobs } = await s.list({ prefix: K(g).tp });
            const all = await Promise.all(blobs.map(b => s.get(b.key, { type: 'json' })));
            const rows = {};
            blobs.forEach((b, i) => { if (all[i]) rows[b.key.slice(K(g).tp.length)] = all[i].days || []; });
            out.tracker = { days, today, rows };
          }
        }
        return json(out);
      }

      /* ---- greetings to my Chris Child and my Chris Ma ---- */
      if (route === 'note' && req.method === 'POST'){
        if (!me) return fail('Open your card with your personal code first.', 403);
        if (!notesOpen) return fail('Greetings open on the reveal day.', 409);
        const as = await s.get(K(g).assign, { type: 'json' });
        if (!as || !as.map[me.id]) return fail("You're not part of this draw.", 409);
        const child = { to: as.map[me.id], text: cleanNote(body.child) }, ma = { to: giverOf(as, me.id), text: cleanNote(body.ma) };
        if (child.text || ma.text) await s.setJSON(K(g).n(me.id), { child, ma, at: now() }); else await s.delete(K(g).n(me.id));
        return json({ ok: true, mine: { child: child.text, ma: ma.text } });
      }

      /* ---- tick today's surprise box ---- */
      if (route === 'tick' && req.method === 'POST'){
        if (!me) return fail('Open your card with your personal code first.', 403);
        if (meta.phase !== 'drawn') return fail(meta.phase === 'joining' ? 'Names are not drawn yet.' : 'The game is over, so the boxes are closed.', 409);
        const days = trackDays(meta.trackFrom, meta.revealOn), today = dayOf(now());
        if (!days.includes(today)) return fail("Today isn't one of the surprise days.", 409);
        const cur = (await s.get(K(g).t(me.id), { type: 'json' }))?.days || [];
        const next = body.on === false ? cur.filter(d => d !== today) : [...new Set([...cur, today])].sort();
        if (next.length) await s.setJSON(K(g).t(me.id), { days: next }); else await s.delete(K(g).t(me.id));
        return json({ ok: true, mine: next, today });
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
        const busyMsg = 'Too many people have joined from this network in the last few minutes. Please try again in 10 minutes, or tell the organiser.';
        const recent = list => list.filter(p => p.src === src && Date.now() - p.joined < JOIN_MS).length;
        if (recent(players) >= JOIN_LIMIT) return fail(busyMsg, 429);
        const id = randCode(10), tok = randCode(12);
        await s.setJSON(K(g).p(id), { id, name, likes, tokenHash: sha(tok), src, joined: Date.now() });
        // Check again after saving, so requests sent at the same moment can't slip past: the earlier entry stays.
        const now = await loadPlayers(g), at = now.findIndex(p => p.id === id);
        if (at > 0 && recent(now.slice(0, at)) >= JOIN_LIMIT){ await s.delete(K(g).p(id)); return fail(busyMsg, 429); }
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
        if (act === 'track'){
          const d = String(body.from || '');
          if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) return fail('Invalid date.');
          await s.setJSON(K(g).meta, { ...meta, trackFrom: d });
          return json({ ok: true });
        }
        if (act === 'rename'){
          await s.setJSON(K(g).meta, { ...meta, name: clean(body.name, 60) || meta.name });
          return json({ ok: true });
        }
        if (act === 'newcode'){
          // A fresh personal code for someone who lost theirs. Only their code changes: names, hints and the draw stay.
          const pl = players.find(p => p.id === normCode(body.id));
          if (!pl) return fail('No such player.', 404);
          const tok = randCode(12);
          await s.setJSON(K(g).p(pl.id), { ...pl, tokenHash: sha(tok) });
          return json({ ok: true, code: tok });
        }
        if (act === 'remove'){
          const ids = [...new Set((Array.isArray(body.ids) ? body.ids : [body.id]).map(normCode))].filter(id => players.some(p => p.id === id));
          if (!ids.length) return fail('No such player.', 404);
          if (meta.phase === 'revealed') return fail('The matches are already revealed, so nobody can be removed.', 409);
          if (meta.phase === 'drawn'){
            // Close the gap in the loop: whoever drew the removed person now gives to that person's match. Nobody else changes.
            if (players.length - ids.length < 3) return fail('At least 3 participants must stay after the draw. Reset the game instead.', 409);
            const as = await s.get(K(g).assign, { type: 'json' });
            if (as){
              as.changed = as.changed || {};
              for (const id of ids){
                const giver = Object.keys(as.map).find(k => as.map[k] === id);
                if (!giver) continue;
                as.map[giver] = as.map[id]; as.changed[giver] = Date.now();
                delete as.map[id]; delete as.changed[id];
              }
              await s.setJSON(K(g).assign, as);
            }
          }
          await Promise.all(ids.flatMap(id => [s.delete(K(g).p(id)), s.delete(K(g).t(id)), s.delete(K(g).n(id))]));
          return json({ ok: true, count: ids.length });
        }
        if (act === 'draw'){
          if (meta.phase !== 'joining') return fail('Names are already drawn.', 409);
          if (players.length < 3) return fail('At least 3 participants are needed to draw.', 409);
          // The organiser confirmed a list of names: if it changed since, make them look again.
          if (Array.isArray(body.ids) && body.ids.map(normCode).sort().join() !== players.map(p => p.id).sort().join()) return fail('Someone joined or left since you checked the names. Please check the list and draw again.', 409);
          const round = (meta.round || 0) + 1;
          await s.setJSON(K(g).assign, { round, map: drawLoop(players.map(p => p.id)), at: Date.now() });
          await s.setJSON(K(g).meta, { ...meta, phase: 'drawn', round });
          return json({ ok: true, count: players.length });
        }
        if (act === 'live'){
          if (meta.phase === 'joining') return fail('Draw names before revealing.', 409);
          if (body.clear === true){ await s.delete(K(g).live); return json({ ok: true, live: null }); }
          const as = await s.get(K(g).assign, { type: 'json' });
          let lv = await s.get(K(g).live, { type: 'json' });
          if (!liveView(as, lv)){
            const first = normCode(body.first);
            if (!as?.map[first]) return fail('Choose who goes first.');
            lv = { round: as.round, first, n: 0 };
            await s.setJSON(K(g).live, lv);
          } else if (body.n === lv.n && lv.n < Object.keys(as.map).length){
            // The page says which step it is on, so a double click never reveals two people.
            lv = { ...lv, n: lv.n + 1 };
            await s.setJSON(K(g).live, lv);
          }
          return json({ ok: true, live: liveView(as, lv) });
        }
        if (act === 'reveal'){
          if (meta.phase !== 'drawn') return fail('Draw names before revealing.', 409);
          await s.setJSON(K(g).meta, { ...meta, phase: 'revealed', revealedAt: Date.now() });
          return json({ ok: true });
        }
        if (act === 'reset'){
          await s.delete(K(g).assign);
          await s.delete(K(g).live);
          // New matches next round, so the old surprise ticks and greetings go too.
          const old = (await Promise.all([K(g).tp, K(g).np].map(prefix => s.list({ prefix })))).flatMap(r => r.blobs);
          await Promise.all(old.map(b => s.delete(b.key)));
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
