// MUSUBI: synced listening for up to four people. No dependencies.
const crypto = require('crypto'), http = require('http'), fs = require('fs'), path = require('path'), zlib = require('zlib');
const PORT = process.env.PORT || 3000;
const MAX_BYTES = 25 * 1024 * 1024, MAX_ROOMS = 10, LEAD_MS = 700;
const MAX_QUEUE = 30, ROOM_BYTES = 75 * 1024 * 1024, ALL_BYTES = 200 * 1024 * 1024; // songs live in memory, so they are capped
// ---- Gemini in the chat: only what someone types after @ai is sent, never the rest of the chat ----
const AI_PER_PERSON = 20, AI_PER_DAY = 200;
let aiDay = '', aiUsed = 0;
async function askGemini(question) {
  const today = new Date().toISOString().slice(0, 10);
  if (aiDay !== today) { aiDay = today; aiUsed = 0; }
  if (aiUsed >= AI_PER_DAY) throw new Error('quota');
  aiUsed++;
  let status = 0;
  for (const model of [process.env.GEMINI_MODEL || 'gemini-flash-latest', 'gemini-3.5-flash-lite']) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST', signal: AbortSignal.timeout(25000),
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: 'You are a helper inside a small group chat in a music listening app. Answer in under 80 words, in plain text without markdown, in the language of the question. Do not quote song lyrics.' }] },
        contents: [{ role: 'user', parts: [{ text: question }] }]
      })
    });
    status = r.status;
    if (!r.ok) continue;
    const data = await r.json();
    const text = (data.candidates?.[0]?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('').trim();
    return text.slice(0, 900) || "I can't answer that one.";
  }
  throw new Error(status === 429 ? 'quota' : 'Gemini ' + status);
}
const searchCache = new Map(); // saves the daily search allowance
const unescape = t => String(t).replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
async function searchYouTube(q) {
  const key = q.toLowerCase(), hit = searchCache.get(key);
  if (hit && Date.now() - hit.at < 6 * 3600e3) return hit.items;
  const params = new URLSearchParams({ part: 'snippet', type: 'video', videoEmbeddable: 'true', maxResults: '8', q, key: process.env.YOUTUBE_API_KEY });
  const res = await fetch('https://www.googleapis.com/youtube/v3/search?' + params, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('YouTube ' + res.status + ' ' + (await res.text()).slice(0, 300));
  const items = (await res.json()).items.map(i => ({ id: i.id.videoId, title: unescape(i.snippet.title), channel: unescape(i.snippet.channelTitle), thumb: i.snippet.thumbnails.default.url }));
  if (searchCache.size > 200) searchCache.clear();
  searchCache.set(key, { at: Date.now(), items });
  return items;
}
// "Play something else after this": YouTube no longer offers related videos to apps,
// so we take other videos from the same channel (cheap on the daily allowance)
const channelCache = new Map();
async function yt(path, params) {
  const res = await fetch(`https://www.googleapis.com/youtube/v3/${path}?` + new URLSearchParams({ ...params, key: process.env.YOUTUBE_API_KEY }), { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error('YouTube ' + res.status);
  return (await res.json()).items || [];
}
const seconds = d => { const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(d || ''); return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0; };
// Only song-length videos that may be played here; no Shorts or hour-long streams
const songsOnly = list => list.filter(v => v.status.embeddable && seconds(v.contentDetails.duration) >= 90 && seconds(v.contentDetails.duration) <= 900)
  .map(v => ({ id: v.id, title: unescape(v.snippet.title), channel: unescape(v.snippet.channelTitle) }));
// Popular music, so autoplay has something to play without anyone searching
let chart = { at: 0, items: [] };
async function popular() {
  if (Date.now() - chart.at < 3600e3) return chart.items;
  const list = await yt('videos', { part: 'snippet,contentDetails,status', chart: 'mostPopular', videoCategoryId: '10', regionCode: process.env.REGION || 'IN', maxResults: '50' });
  chart = { at: Date.now(), items: songsOnly(list) };
  return chart.items;
}
async function moreLike(id) {
  const [video] = await yt('videos', { part: 'snippet', id });
  const channel = video?.snippet?.channelId;
  if (!channel) return [];
  const hit = channelCache.get(channel);
  if (hit && Date.now() - hit.at < 6 * 3600e3) return hit.items;
  const uploads = await yt('playlistItems', { part: 'snippet', playlistId: 'UU' + channel.slice(2), maxResults: '40' });
  const ids = uploads.map(i => i.snippet.resourceId.videoId);
  const details = ids.length ? await yt('videos', { part: 'snippet,contentDetails,status', id: ids.join(',') }) : [];
  const items = songsOnly(details);
  if (channelCache.size > 200) channelCache.clear();
  channelCache.set(channel, { at: Date.now(), items });
  return items;
}
const rooms = new Map(); // kept in memory only

// ---- Color Clash: a colour-and-number matching card game for the room ----
// Cards are colour + face: r y g b with 0-9, S skip, R turn around, D draw two; wW wild, wF wild draw four
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function newDeck() {
  const d = [];
  for (const c of 'rygb') { d.push(c + '0'); for (const f of '123456789SRD') d.push(c + f, c + f); }
  for (let i = 0; i < 4; i++) d.push('wW', 'wF');
  return shuffle(d);
}
function take(g, pid, n) {
  while (n--) {
    if (!g.deck.length) g.deck = shuffle(g.pile.splice(0, g.pile.length - 1)); // reuse what was played
    if (!g.deck.length) return;
    g.hands[pid].push(g.deck.pop());
  }
}
const after = (g, steps) => g.players[(((g.players.indexOf(g.turn) + steps * g.dir) % g.players.length) + g.players.length) % g.players.length];
const fits = (g, card) => card[0] === 'w' || card[0] === g.colour || card[1] === g.pile[g.pile.length - 1][1];
function deal(r) {
  const players = [...r.clients.values()].sort((a, b) => a.no - b.no).map(c => c.pid);
  if (players.length < 2) return false;
  const g = { players, hands: {}, deck: newDeck(), pile: [], dir: 1, turn: players[crypto.randomInt(players.length)], drawn: '', winner: '' };
  for (const p of players) { g.hands[p] = []; take(g, p, 7); }
  g.pile.push(g.deck.splice(g.deck.findIndex(c => /^[rygb]\d/.test(c)), 1)[0]);
  g.colour = g.pile[0][0];
  r.game = g;
  return true;
}
function playCard(g, pid, card, colour) {
  const hand = g.hands[pid];
  if (g.winner || g.turn !== pid || !hand || !hand.includes(card) || !fits(g, card)) return false;
  if (g.drawn && card !== g.drawn) return false; // after drawing, only that card may be played
  if (card[0] === 'w' && !['r', 'y', 'g', 'b'].includes(colour)) return false;
  hand.splice(hand.indexOf(card), 1);
  g.pile.push(card);
  g.colour = card[0] === 'w' ? colour : card[0];
  g.drawn = '';
  if (card[1] === 'R') g.dir = -g.dir;
  const penalty = card[1] === 'D' ? 2 : card[1] === 'F' ? 4 : 0;
  if (penalty) take(g, after(g, 1), penalty);
  if (!hand.length) { g.winner = pid; return true; }
  const skip = penalty || card[1] === 'S' || (card[1] === 'R' && g.players.length === 2);
  g.turn = after(g, skip ? 2 : 1);
  return true;
}
function drawCard(g, pid) {
  if (g.winner || g.turn !== pid || g.drawn) return false;
  const before = g.hands[pid].length;
  take(g, pid, 1);
  const card = g.hands[pid].length > before ? g.hands[pid][before] : '';
  if (card && fits(g, card)) g.drawn = card; else g.turn = after(g, 1);
  return true;
}
function passTurn(g, pid) {
  if (g.winner || g.turn !== pid || !g.drawn) return false;
  g.drawn = ''; g.turn = after(g, 1);
  return true;
}
// Someone left the room: their cards go back and the others carry on
function quitGame(r, pid) {
  const g = r.game;
  if (!g || !g.players.includes(pid)) return;
  if (g.turn === pid) { g.turn = after(g, 1); g.drawn = ''; }
  g.deck.unshift(...g.hands[pid]);
  delete g.hands[pid];
  g.players = g.players.filter(p => p !== pid);
  if (g.players.length < 2) r.game = null;
}
const table = g => g && { players: g.players.map(pid => ({ pid, cards: g.hands[pid].length })), turn: g.turn, top: g.pile[g.pile.length - 1], colour: g.colour, winner: g.winner };

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/manifest+json', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8' };
const files = ['index.html', 'app.js', 'manifest.json', 'icon-192.png', 'icon-512.png', 'robots.txt', 'sitemap.xml'];

// Each page file is read once, shrunk with gzip, and only sent again when it has changed
const cached = new Map();
function page(req, res, name) {
  let f = cached.get(name);
  if (!f) {
    const raw = fs.readFileSync(path.join(__dirname, name)), ext = path.extname(name);
    f = { raw, zip: ext === '.png' ? null : zlib.gzipSync(raw, { level: 9 }), tag: 'W/"' + crypto.createHash('sha1').update(raw).digest('base64url') + '"', type: types[ext] };
    cached.set(name, f);
  }
  const head = { 'Content-Type': f.type, ETag: f.tag, 'Cache-Control': 'no-cache', Vary: 'Accept-Encoding' };
  if (req.headers['if-none-match'] === f.tag) { res.writeHead(304, head); return res.end(); }
  const zip = f.zip && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const body = zip ? f.zip : f.raw;
  if (zip) head['Content-Encoding'] = 'gzip';
  head['Content-Length'] = body.length;
  res.writeHead(200, head);
  res.end(body);
}

// The free server falls asleep after 15 quiet minutes, and friends then get an error page while it wakes.
// So it visits itself every 10 minutes, day and night.
function keepAwake() {
  fetch(process.env.RENDER_EXTERNAL_URL + '/api/time', { signal: AbortSignal.timeout(20000) }).catch(e => console.error('keep-awake:', e.message));
}
if (process.env.RENDER_EXTERNAL_URL) setInterval(keepAwake, 10 * 60000);

function getRoom(id) {
  let r = rooms.get(id);
  if (!r && rooms.size < MAX_ROOMS) {
    r = { clients: new Map(), items: [], cur: -1, qid: 0, autoplay: true, version: 0, playing: false, position: 0, startAt: 0, touched: Date.now(), chat: [], chatId: 0 };
    rooms.set(id, r);
  }
  if (r) r.touched = Date.now();
  return r;
}
const GRACE_MS = 45000; // phones in the background often reconnect
const LAST_MS = 120000; // when everyone has dropped out, this long to come back before the room ends
const ended = new Set(); // room ids that are over for good
function end(id) {
  const r = rooms.get(id);
  if (!r) return;
  clearTimeout(r.over);
  rooms.delete(id);
  ended.add(id);
  if (ended.size > 20000) ended.delete(ended.values().next().value);
}

// ---- The shared queue ----
const current = r => r.items[r.cur];
const bytes = r => r.items.reduce((n, i) => n + (i.data ? i.data.length : 0), 0);
function switchTo(r, i, playing) {
  r.cur = i; r.version = r.items[i].qid; r.position = 0; r.playing = playing;
  // Uploaded songs are fetched ahead of time, so they can start sooner than a video
  r.startAt = Date.now() + (r.items[i].data ? 350 : 1200);
}
function drop(r, i) { r.items.splice(i, 1); if (i < r.cur) r.cur--; }
function addSong(r, item, queueOnly) {
  const size = item.data ? item.data.length : 0;
  const total = () => [...rooms.values()].reduce((n, x) => n + bytes(x), 0);
  if (size && total() + size > ALL_BYTES) for (const x of rooms.values()) if (x !== r && !x.clients.size) { x.items = []; x.cur = -1; }
  // Songs already played make way first
  while (r.cur > 0 && (r.items.length >= MAX_QUEUE || bytes(r) + size > ROOM_BYTES || total() + size > ALL_BYTES)) drop(r, 0);
  if (r.items.length >= MAX_QUEUE || bytes(r) + size > ROOM_BYTES || total() + size > ALL_BYTES) return false;
  item.qid = ++r.qid;
  if (queueOnly && r.cur >= 0) r.items.push(item);
  else {
    r.items.splice(r.cur + 1, 0, item);
    switchTo(r, r.cur + 1, r.playing);
  }
  return true;
}
// Several phones report the same ending; only the first one that names the current song counts
function go(r, cmd) {
  if (!current(r) || cmd.from !== current(r).qid) return false;
  if (cmd.to === 'next') {
    const over = cmd.why === 'ended' || cmd.why === 'failed';
    if (over && !r.playing && cmd.why === 'ended') return false;
    if (r.cur + 1 < r.items.length && (cmd.why !== 'ended' || r.autoplay)) switchTo(r, r.cur + 1, over ? r.playing || cmd.why === 'ended' : r.playing);
    else if (over) { r.playing = false; r.position = 0; r.startAt = Date.now(); }
    else return false;
  } else if (cmd.to === 'prev') {
    if (r.cur > 0) switchTo(r, r.cur - 1, r.playing);
    else { r.position = 0; r.startAt = Date.now() + 300; }
  } else {
    const i = r.items.findIndex(x => x.qid === cmd.to);
    if (i < 0 || i === r.cur) return false;
    switchTo(r, i, true);
  }
  return true;
}
const snapshot = r => ({
  version: r.version, song: current(r)?.box || '', autoplay: r.autoplay,
  queue: r.items.map(i => ({ qid: i.qid, box: i.box, file: !!i.data })),
  playing: r.playing, position: r.position, startAt: r.startAt,
  members: r.clients.size, people: [...r.clients.values()].map(c => ({ pid: c.pid, no: c.no, name: c.name || '' })), voices: [...r.clients.values()].filter(c => c.voice).map(c => c.pid), link: r.link || '', chat: r.chat,
  ready: [...r.clients.values()].filter(c => c.ready === r.version && current(r)).length,
  game: table(r.game) || null
});
function broadcast(r) {
  const msg = `data: ${JSON.stringify(snapshot(r))}\n\n`;
  // Each phone is told only its own cards
  for (const c of r.clients.values()) if (!c.res.writableEnded && !c.res.destroyed) {
    const g = r.game;
    c.res.write(`event: hand\ndata: ${JSON.stringify({ cards: (g && g.hands[c.pid]) || [], drawn: g && g.turn === c.pid ? g.drawn : '' })}\n\n`);
    c.res.write(msg);
  }
}
const send = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
function readBody(req, limit) {
  return new Promise((ok, fail) => {
    const chunks = []; let n = 0;
    req.on('data', d => { n += d.length; if (n > limit) { fail(new Error('too big')); req.destroy(); } else chunks.push(d); });
    req.on('end', () => ok(Buffer.concat(chunks)));
    req.on('error', fail);
  });
}
// Everything personal arrives already encrypted on the phone. The server can't read it.
const sealed = (v, max) => (typeof v === 'string' && v.length <= max && /^[\w-]{24,}$/.test(v) ? v : '');
// Where the song is right now, in seconds
const positionNow = r => r.playing ? r.position + Math.max(0, Date.now() - r.startAt) / 1000 : r.position;

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/time') return send(res, 200, { now: Date.now() });

    const m = url.pathname.match(/^\/api\/room\/([A-Z0-9]{8})\/(create|events|track|command|search|related)$/);
    if (m) {
      const [, id, action] = m, cid = url.searchParams.get('cid') || '';
      // Only "Create a room" makes a room. Joining one that is over gets turned away.
      if (action === 'create') {
        if (req.method !== 'POST') return send(res, 405, {});
        if (ended.has(id)) return send(res, 410, { error: 'That room has ended' });
        return getRoom(id) ? send(res, 200, {}) : send(res, 503, { error: 'Server is busy' });
      }
      const r = rooms.get(id);
      if (!r) {
        if (action !== 'events') return send(res, 404, { error: 'This room has ended' });
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        return res.end('event: ended\ndata: {}\n\n');
      }
      r.touched = Date.now();

      if (action === 'events') {
        if (!cid) return send(res, 400, {});
        const old = r.clients.get(cid);
        if (!old && r.clients.size >= 4) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          return res.end('event: full\ndata: {}\n\n');
        }
        if (old) { clearTimeout(old.leave); old.res.end(); }
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
        // pid is what the others see; cid stays private to this phone
        const client = { res, ready: old ? old.ready : -1, pid: crypto.createHash('sha256').update(cid).digest('hex').slice(0, 12), voice: old ? old.voice : false, name: old ? old.name : '', no: old ? old.no : (r.joined = (r.joined || 0) + 1) };
        res.write(`event: hello\ndata: ${JSON.stringify({ pid: client.pid })}\n\n`);
        r.clients.set(cid, client);
        clearTimeout(r.over); r.over = null;
        broadcast(r);
        const beat = setInterval(() => { res.write(': ping\n\n'); r.touched = Date.now(); }, 20000);
        req.on('close', () => {
          clearInterval(beat);
          if (r.clients.get(cid) !== client) return;
          client.leave = setTimeout(() => {
            if (r.clients.get(cid) !== client) return;
            r.clients.delete(cid);
            quitGame(r, client.pid);
            if (!r.clients.size && r.playing) { r.position = positionNow(r); r.playing = false; }
            if (!r.clients.size && rooms.get(id) === r) r.over = setTimeout(() => end(id), LAST_MS - GRACE_MS);
            broadcast(r);
          }, GRACE_MS);
        });
        return;
      }

      const me = r.clients.get(cid);
      if (action === 'track' && req.method === 'GET') {
        const item = r.items.find(i => i.qid === +url.searchParams.get('id'));
        if (!me || !item || !item.data) return send(res, 404, {});
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': item.data.length, 'Cache-Control': 'no-store' });
        return res.end(item.data);
      }
      if (!me) return send(res, 403, { error: 'Join the room first' });
      if (action === 'related') {
        const v = url.searchParams.get('v') || '';
        if (!process.env.YOUTUBE_API_KEY) return send(res, 200, { items: [], popular: [] });
        const log = e => { console.error('related:', e.message); return []; };
        const [items, top] = await Promise.all([/^[\w-]{11}$/.test(v) ? moreLike(v).catch(log) : [], popular().catch(log)]);
        return send(res, 200, { items, popular: top });
      }
      if (action === 'search') {
        if (!process.env.YOUTUBE_API_KEY) return send(res, 501, { error: 'Search is not set up yet. Paste a YouTube link instead.' });
        const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
        if (!q) return send(res, 400, {});
        try { return send(res, 200, { items: await searchYouTube(q) }); }
        catch (e) {
          console.error(e.message);
          return send(res, 502, { error: e.message.includes('quota') ? "Today's searches are used up. Paste a YouTube link instead." : 'Search failed. Paste a YouTube link instead.' });
        }
      }
      if (req.method !== 'POST') return send(res, 405, {});

      if (action === 'track') {
        const box = sealed(url.searchParams.get('meta'), 1200);
        if (!box) return send(res, 400, {});
        const data = await readBody(req, MAX_BYTES + 100);
        if (!addSong(r, { box, data }, url.searchParams.get('queue') === '1')) return send(res, 413, { error: 'The queue is full' });
        broadcast(r);
        return send(res, 200, {});
      }
      const cmd = JSON.parse((await readBody(req, 30000)).toString());
      if (cmd.type === 'ready') me.ready = cmd.version;
      else if (cmd.type === 'song') {
        if (!sealed(cmd.box, 1200)) return send(res, 400, {});
        if (!addSong(r, { box: cmd.box }, !!cmd.queue)) return send(res, 413, { error: 'The queue is full' });
      }
      else if (cmd.type === 'go') { if (!go(r, cmd)) return send(res, 200, {}); }
      else if (cmd.type === 'remove') {
        const i = r.items.findIndex(x => x.qid === cmd.qid);
        if (i < 0 || i === r.cur) return send(res, 200, {});
        drop(r, i);
      }
      else if (cmd.type === 'autoplay') r.autoplay = !!cmd.on;
      else if (cmd.type === 'voice') me.voice = !!cmd.on;
      else if (cmd.type === 'name') me.name = sealed(cmd.box, 400);
      else if (cmd.type === 'typing') {
        for (const c of r.clients.values()) if (c !== me && !c.res.writableEnded) c.res.write(`event: typing\ndata: ${JSON.stringify({ from: me.pid, on: !!cmd.on })}\n\n`);
        return send(res, 200, {});
      }
      else if (cmd.type === 'seen') {
        let changed = false;
        for (const m of r.chat) if (m.id <= cmd.id && m.pid !== me.pid && !m.seen.includes(me.pid)) { m.seen.push(me.pid); changed = true; }
        if (!changed) return send(res, 200, {});
      }
      else if (cmd.type === 'signal') {
        // Passes the voice call set-up to one other person; audio itself goes phone to phone
        const to = [...r.clients.values()].find(c => c.pid === cmd.to);
        if (to && !to.res.writableEnded) to.res.write(`event: signal\ndata: ${JSON.stringify({ from: me.pid, box: sealed(cmd.box, 28000) })}\n\n`);
        return send(res, 200, {});
      }
      else if (cmd.type === 'leave') {
        clearTimeout(me.leave);
        r.clients.delete(cid);
        quitGame(r, me.pid);
        me.res.end();
        if (!r.clients.size) end(id); // the last one out ends the room at once
        else broadcast(r);
        return send(res, 200, {});
      }
      else if (cmd.type === 'delete') {
        const i = r.chat.findIndex(m => m.id === cmd.id); // anyone in the room, like Telegram
        if (i < 0) return send(res, 200, {});
        r.chat.splice(i, 1);
        for (const m of r.chat) if (m.reply && m.reply.id === cmd.id) { m.reply.box = ''; m.reply.deleted = true; }
      }
      else if (cmd.type === 'ai') {
        const q = String(cmd.q || '').trim().slice(0, 500);
        if (!process.env.GEMINI_API_KEY) return send(res, 501, { error: "Gemini isn't set up yet." });
        if (!q) return send(res, 400, {});
        if (me.asking) return send(res, 429, { error: 'Wait for the last answer first.' });
        if ((me.asked || 0) >= AI_PER_PERSON) return send(res, 429, { error: `You've used your ${AI_PER_PERSON} questions for this room.` });
        me.asking = true; me.asked = (me.asked || 0) + 1;
        try { return send(res, 200, { text: await askGemini(q) }); }
        catch (e) {
          console.error('ai:', e.message);
          return send(res, 502, { error: e.message === 'quota' ? "Gemini's free limit is used up for now. Try again later." : "Gemini couldn't answer. Try again." });
        } finally { me.asking = false; }
      }
      else if (cmd.type === 'deal') {
        if (r.game && !r.game.winner) return send(res, 409, { error: 'A game is already on' });
        if (!deal(r)) return send(res, 409, { error: 'You need two players' });
      }
      else if (cmd.type === 'playcard') { if (!r.game || !playCard(r.game, me.pid, cmd.card, cmd.colour)) return send(res, 409, {}); }
      else if (cmd.type === 'drawcard') { if (!r.game || !drawCard(r.game, me.pid)) return send(res, 409, {}); }
      else if (cmd.type === 'passturn') { if (!r.game || !passTurn(r.game, me.pid)) return send(res, 409, {}); }
      else if (cmd.type === 'endgame') { if (r.game && r.game.players.includes(me.pid)) r.game = null; }
      else if (cmd.type === 'clearchat') r.chat = []; // anyone in the room, for everyone
      else if (cmd.type === 'chat') {
        const box = sealed(cmd.box, 6000);
        if (!box) return send(res, 400, {});
        if (Date.now() - (me.said || 0) < 150) return send(res, 429, {});
        me.said = Date.now();
        const to = r.chat.find(m => m.id === cmd.replyTo);
        const reply = to ? { id: to.id, pid: to.pid, box: to.box } : undefined;
        r.chat.push({ id: ++r.chatId, pid: me.pid, no: me.no, box, reply, at: Date.now(), to: [...r.clients.values()].filter(c => c !== me).map(c => c.pid), seen: [] });
        if (r.chat.length > 50) r.chat.shift();
      }
      else if (cmd.type === 'link') {
        if (!sealed(cmd.box, 1200)) return send(res, 400, {});
        r.link = cmd.box;
      }
      else if (cmd.type === 'play' && current(r) && !r.playing) {
        if (snapshot(r).ready < r.clients.size) return send(res, 409, { error: 'Still loading' });
        r.playing = true; r.startAt = Date.now() + LEAD_MS;
      } else if (cmd.type === 'pause' && r.playing) { r.position = positionNow(r); r.playing = false; }
      else if (cmd.type === 'seek' && Number.isFinite(cmd.position)) {
        r.position = Math.max(0, cmd.position); r.startAt = Date.now() + (r.playing ? 300 : LEAD_MS);
      }
      broadcast(r);
      return send(res, 200, {});
    }

    // Android looks here to check that the app and the website belong together
    if (url.pathname === '/.well-known/assetlinks.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return fs.createReadStream(path.join(__dirname, 'assetlinks.json')).pipe(res);
    }

    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const proof = /^google[0-9a-f]+\.html$/.test(name) && fs.existsSync(path.join(__dirname, name));
    if (!proof && !files.includes(name)) return send(res, 404, {});
    page(req, res, name);
  } catch (e) {
    if (!res.headersSent) send(res, 400, { error: e.message });
  }
});
// Hold connections open longer than Render's front door does, which avoids stray 502 errors
server.keepAliveTimeout = 120000;
server.headersTimeout = 125000;
server.listen(PORT, () => console.log('MUSUBI running on port ' + PORT));

setInterval(() => {
  for (const [id, r] of rooms) if (!r.clients.size && !r.over && Date.now() - r.touched > LAST_MS) end(id); // made but never entered
}, 30000);
