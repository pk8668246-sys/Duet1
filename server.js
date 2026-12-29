// MUSUBI: synced listening for up to four people. No dependencies.
const crypto = require('crypto'), http = require('http'), fs = require('fs'), path = require('path');
const PORT = process.env.PORT || 3000;
const MAX_BYTES = 25 * 1024 * 1024, MAX_ROOMS = 10, IDLE_MS = 2 * 3600e3, LEAD_MS = 2000;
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
const rooms = new Map(); // kept in memory only

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/manifest+json', '.png': 'image/png' };
const files = ['index.html', 'app.js', 'manifest.json', 'icon-192.png', 'icon-512.png'];

function getRoom(id) {
  let r = rooms.get(id);
  if (!r && rooms.size < MAX_ROOMS) {
    r = { clients: new Map(), track: null, version: 0, playing: false, position: 0, startAt: 0, touched: Date.now(), chat: [], chatId: 0, images: new Map() };
    rooms.set(id, r);
  }
  if (r) r.touched = Date.now();
  return r;
}
const GRACE_MS = 45000; // phones in the background often reconnect
const snapshot = r => ({
  version: r.version, name: r.track ? r.track.name : null, youtube: (r.track && r.track.youtube) || '',
  playing: r.playing, position: r.position, startAt: r.startAt,
  members: r.clients.size, voices: [...r.clients.values()].filter(c => c.voice).map(c => c.pid), link: r.link || '', chat: r.chat,
  ready: [...r.clients.values()].filter(c => c.ready === r.version && r.track).length
});
function broadcast(r) {
  const msg = `data: ${JSON.stringify(snapshot(r))}\n\n`;
  for (const c of r.clients.values()) if (!c.res.writableEnded && !c.res.destroyed) c.res.write(msg);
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
// Only links to well-known music apps are passed on to the others
function musicLink(value) {
  try {
    const u = new URL(String(value));
    const hosts = ['open.spotify.com', 'spotify.link', 'music.apple.com', 'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be', 'soundcloud.com', 'on.soundcloud.com', 'www.jiosaavn.com', 'gaana.com'];
    return u.protocol === 'https:' && hosts.includes(u.hostname) && u.href.length < 500 ? u.href : '';
  } catch { return ''; }
}
// Where the song is right now, in seconds
const positionNow = r => r.playing ? r.position + Math.max(0, Date.now() - r.startAt) / 1000 : r.position;

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/time') return send(res, 200, { now: Date.now() });

    const m = url.pathname.match(/^\/api\/room\/([A-Z0-9]{8})\/(events|track|command|search|image)$/);
    if (m) {
      const [, id, action] = m, cid = url.searchParams.get('cid') || '';
      const r = getRoom(id);
      if (!r) return send(res, 503, { error: 'Server is busy' });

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
        const client = { res, ready: old ? old.ready : -1, pid: old ? old.pid : crypto.randomBytes(6).toString('hex'), voice: old ? old.voice : false, no: old ? old.no : (r.joined = (r.joined || 0) + 1) };
        res.write(`event: hello\ndata: ${JSON.stringify({ pid: client.pid })}\n\n`);
        r.clients.set(cid, client);
        broadcast(r);
        const beat = setInterval(() => { res.write(': ping\n\n'); r.touched = Date.now(); }, 20000);
        req.on('close', () => {
          clearInterval(beat);
          if (r.clients.get(cid) !== client) return;
          client.leave = setTimeout(() => {
            if (r.clients.get(cid) !== client) return;
            r.clients.delete(cid);
            if (r.playing) { r.position = positionNow(r); r.playing = false; }
            broadcast(r);
          }, GRACE_MS);
        });
        return;
      }

      const me = r.clients.get(cid);
      if (action === 'track' && req.method === 'GET') {
        if (!me || !r.track || !r.track.data) return send(res, 404, {});
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': r.track.data.length, 'Cache-Control': 'no-store' });
        return res.end(r.track.data);
      }
      if (!me) return send(res, 403, { error: 'Join the room first' });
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
      if (action === 'image') {
        if (req.method === 'GET') {
          const picture = r.images.get(Number(url.searchParams.get('n')));
          if (!picture) return send(res, 404, {});
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=3600' });
          return res.end(picture);
        }
        if (req.method !== 'POST') return send(res, 405, {});
        if (Date.now() - (me.said || 0) < 500) return send(res, 429, {});
        const picture = await readBody(req, 1.5 * 1024 * 1024);
        if (picture[0] !== 0xff || picture[1] !== 0xd8) return send(res, 400, {});
        me.said = Date.now();
        const id = ++r.chatId;
        r.images.set(id, picture);
        if (r.images.size > 8) r.images.delete(r.images.keys().next().value);
        r.chat.push({ id, pid: me.pid, name: 'Friend ' + me.no, image: true });
        if (r.chat.length > 50) r.chat.shift();
        broadcast(r);
        return send(res, 200, {});
      }
      if (req.method !== 'POST') return send(res, 405, {});

      if (action === 'track') {
        const data = await readBody(req, MAX_BYTES);
        r.track = { data, name: (url.searchParams.get('name') || 'Song').slice(0, 120) };
        r.version++; r.playing = false; r.position = 0;
        broadcast(r);
        return send(res, 200, { version: r.version });
      }
      const cmd = JSON.parse((await readBody(req, 30000)).toString());
      if (cmd.type === 'ready') me.ready = cmd.version;
      else if (cmd.type === 'youtube') {
        if (!/^[\w-]{11}$/.test(cmd.id)) return send(res, 400, {});
        r.track = { youtube: cmd.id, name: String(cmd.title || 'YouTube video').slice(0, 120) };
        r.version++; r.playing = false; r.position = 0;
      }
      else if (cmd.type === 'voice') me.voice = !!cmd.on;
      else if (cmd.type === 'signal') {
        // Passes the voice call set-up to one other person; audio itself goes phone to phone
        const to = [...r.clients.values()].find(c => c.pid === cmd.to);
        if (to && !to.res.writableEnded) to.res.write(`event: signal\ndata: ${JSON.stringify({ from: me.pid, data: cmd.data })}\n\n`);
        return send(res, 200, {});
      }
      else if (cmd.type === 'chat') {
        const text = String(cmd.text || '').trim().slice(0, 300);
        if (!text) return send(res, 400, {});
        if (Date.now() - (me.said || 0) < 500) return send(res, 429, {});
        me.said = Date.now();
        const to = r.chat.find(m => m.id === cmd.replyTo);
        const reply = to ? { pid: to.pid, name: to.name, text: to.image ? '📷 Picture' : to.text.slice(0, 80) } : undefined;
        r.chat.push({ id: ++r.chatId, pid: me.pid, name: 'Friend ' + me.no, text, reply });
        if (r.chat.length > 50) r.chat.shift();
      }
      else if (cmd.type === 'link') {
        const link = musicLink(cmd.url);
        if (!link) return send(res, 400, { error: 'Unsupported link' });
        r.link = link;
      }
      else if (cmd.type === 'play' && r.track && !r.playing) {
        if (snapshot(r).ready < r.clients.size) return send(res, 409, { error: 'Still loading' });
        r.playing = true; r.startAt = Date.now() + LEAD_MS;
      } else if (cmd.type === 'pause' && r.playing) { r.position = positionNow(r); r.playing = false; }
      else if (cmd.type === 'seek' && Number.isFinite(cmd.position)) {
        r.position = Math.max(0, cmd.position); r.startAt = Date.now() + LEAD_MS;
      }
      broadcast(r);
      return send(res, 200, {});
    }

    const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const proof = /^google[0-9a-f]+\.html$/.test(name) && fs.existsSync(path.join(__dirname, name));
    if (!proof && !files.includes(name)) return send(res, 404, {});
    res.writeHead(200, { 'Content-Type': types[path.extname(name)] });
    fs.createReadStream(path.join(__dirname, name)).pipe(res);
  } catch (e) {
    if (!res.headersSent) send(res, 400, { error: e.message });
  }
}).listen(PORT, () => console.log('MUSUBI running on port ' + PORT));

setInterval(() => {
  for (const [id, r] of rooms) if (!r.clients.size && Date.now() - r.touched > IDLE_MS) rooms.delete(id);
}, 60000);
