const $ = id => document.getElementById(id);
// Same id after a reload, so you don't take up both places in the room
let cid;
try { cid = sessionStorage.getItem('cid'); } catch {}
cid = cid || Math.random().toString(36).slice(2) + Date.now().toString(36);
try { sessionStorage.setItem('cid', cid); } catch {}

// A normal audio player keeps going when the phone is locked
const audio = new Audio();
audio.setAttribute('playsinline', '');
let room, state, timer, loaded = -1, loading = -1, offset = 0, nudge = 0, seeking = false;
let lastPing = Date.now(), lastFix = 0;

const serverNow = () => performance.now() + offset;
const api = (action, extra = '') => `/api/room/${room}/${action}?cid=${cid}${extra}`;
// ---- End-to-end encryption ----
// The room code is the secret. It stays in the part of the link after "#", which browsers never send to a server.
const ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const utf = new TextEncoder();
let key;
const pretty = code => code.match(/.{1,4}/g).join('-');
async function unlock(secret) {
  const base = await crypto.subtle.importKey('raw', utf.encode(secret), 'HKDF', false, ['deriveBits']);
  const bits = async (info, n) => new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: utf.encode('musubi-v1'), info: utf.encode(info) }, base, n * 8));
  key = await crypto.subtle.importKey('raw', await bits('key', 32), 'AES-GCM', false, ['encrypt', 'decrypt']);
  return [...await bits('room', 8)].map(n => ABC[n % 32]).join(''); // all the server ever learns
}
async function lock(bytes, label) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf.encode(label) }, key, bytes);
  return new Blob([iv, data]);
}
const openBytes = (buf, label) => crypto.subtle.decrypt({ name: 'AES-GCM', iv: buf.slice(0, 12), additionalData: utf.encode(label) }, key, buf.slice(12));
async function seal(value, label) {
  const bytes = new Uint8Array(await (await lock(utf.encode(JSON.stringify(value)), label)).arrayBuffer());
  let s = ''; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const opened = new Map();
async function unseal(box, label) {
  if (!box) return null;
  const id = label + box;
  if (!opened.has(id)) {
    let value = null;
    try {
      const bytes = Uint8Array.from(atob(box.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
      value = JSON.parse(new TextDecoder().decode(await openBytes(bytes, label)));
    } catch {} // wrong key or tampered with: ignore it
    if (opened.size > 500) opened.clear();
    opened.set(id, value);
  }
  return opened.get(id);
}
const MUSIC = ['open.spotify.com', 'spotify.link', 'music.apple.com', 'youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be', 'soundcloud.com', 'on.soundcloud.com', 'www.jiosaavn.com', 'gaana.com'];
function musicLink(value) {
  try { const u = new URL(String(value)); return u.protocol === 'https:' && MUSIC.includes(u.hostname) && u.href.length < 500 ? u.href : ''; }
  catch { return ''; }
}
async function decrypt(next) {
  const song = await unseal(next.song, 'song');
  next.name = song ? song.name : null;
  next.youtube = song && /^[\w-]{11}$/.test(song.youtube) ? song.youtube : '';
  next.link = musicLink(await unseal(next.link, 'link'));
  for (const p of next.people) p.name = String(await unseal(p.name, 'name') || '').slice(0, 20) || 'Friend ' + p.no;
  const chat = [];
  for (const m of next.chat) {
    const body = await unseal(m.box, 'chat');
    if (!body || typeof body.t !== 'string') continue;
    const reply = m.reply && (m.reply.deleted ? null : await unseal(m.reply.box, 'chat'));
    if (m.reply) m.reply = { ...m.reply, name: String(reply?.n || ''), text: m.reply.deleted ? 'Deleted message' : String(reply?.t || '').slice(0, 80) };
    chat.push({ ...m, text: body.t, name: String(body.n || 'Friend ' + m.no).slice(0, 20), k: body.k });
  }
  next.chat = chat;
  return next;
}

const command = body => fetch(api('command'), { method: 'POST', body: JSON.stringify(body) });
const fmt = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// Match this phone's clock to the server's: keep the fastest of several pings
async function syncClock() {
  let best = Infinity;
  for (let i = 0; i < 7; i++) {
    const t0 = performance.now();
    const { now } = await (await fetch('/api/time', { cache: 'no-store' })).json();
    const t1 = performance.now();
    if (t1 - t0 < best) { best = t1 - t0; offset = now - (t0 + t1) / 2; }
  }
}

// A moment of silence, played inside the tap so the phone allows sound later
function silence() {
  const b = new Uint8Array(844), v = new DataView(b.buffer);
  const text = (at, t) => [...t].forEach((ch, i) => { b[at + i] = ch.charCodeAt(0); });
  text(0, 'RIFF'); v.setUint32(4, 836, true); text(8, 'WAVEfmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 8000, true); v.setUint32(28, 8000, true);
  v.setUint16(32, 1, true); v.setUint16(34, 8, true); text(36, 'data'); v.setUint32(40, 800, true);
  b.fill(128, 44);
  return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
}

let yt = null, ytMode = false, ytFrom = 0, ytId = '', ytCued = null;
const unstarted = () => [-1, 5].includes(yt.getPlayerState());
const tube = {
  get duration() { return yt.getDuration() || 0; },
  get currentTime() { return unstarted() ? ytFrom : yt.getCurrentTime(); },
  set currentTime(t) { if (unstarted()) ytFrom = t; else yt.seekTo(t, true); },
  get paused() { return ![1, 3].includes(yt.getPlayerState()); },
  get ended() { return yt.getPlayerState() === 0; },
  get seeking() { return yt.getPlayerState() === 3; },
  set playbackRate(r) {},
  play() { if (unstarted()) yt.loadVideoById(ytId, ytFrom); else yt.playVideo(); return Promise.resolve(); },
  pause() { if (!unstarted() && yt.getPlayerState() !== 2) yt.pauseVideo(); }
};
const media = () => (ytMode ? tube : audio);
const length = () => media().duration || Infinity; // YouTube may not say until it starts
const ready = () => !!state && loaded === state.version && (ytMode || audio.duration > 0);

function youTubeApi() {
  return new Promise((ok, no) => {
    if (window.YT?.Player) return ok();
    window.onYouTubeIframeAPIReady = ok;
    const tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    tag.onerror = () => { tag.remove(); no(); };
    document.head.append(tag);
  });
}

async function loadYouTube(version) {
  const id = state.youtube;
  await youTubeApi();
  if (version !== loading) return;
  ytMode = true; ytId = id; ytFrom = 0;
  $('ytBox').hidden = false; $('art').hidden = true;
  await new Promise((ok, no) => {
    ytCued = ok; setTimeout(no, 15000);
    if (yt) return yt.cueVideoById(id);
    yt = new YT.Player('yt', {
      videoId: id, width: '100%', height: '100%', playerVars: { playsinline: 1, rel: 0, origin: location.origin },
      events: {
        onReady: () => ytCued(),
        onStateChange: e => {
          if (!ytMode) return;
          if (e.data === 5) ytCued();
          // Tapping play on the video itself starts the room
          if (e.data === 1 && state && !state.playing && ready()) command({ type: 'play' });
          if (e.data === 0) audio.onended();
          render();
        },
        onError: () => { $('status').textContent = "This video can't be played here. Pick another one."; }
      }
    });
  });
  if (version !== loading) return;
  loaded = version;
  await command({ type: 'ready', version });
  apply(); render();
}
const target = () => state.position + (serverNow() + nudge - state.startAt) / 1000;

async function enter(secret) {
  if (navigator.audioSession) navigator.audioSession.type = 'playback'; // ignore iPhone silent switch
  audio.src = silence();
  audio.play().catch(() => {});
  room = await unlock(secret);
  history.replaceState(null, '', '#' + pretty(secret));
  $('home').hidden = true; $('room').hidden = false; $('app').classList.add('inroom'); $('code').textContent = pretty(secret);
  await syncClock();
  const es = new EventSource(api('events'));
  es.addEventListener('hello', e => { pid = JSON.parse(e.data).pid; });
  es.addEventListener('signal', e => {
    const m = JSON.parse(e.data);
    queue = queue.then(async () => {
      // Call set-up is encrypted too, so the server can't slip itself into a voice call
      const s = await unseal(m.box, 'signal');
      if (s && s.from === m.from && s.to === pid) await onSignal(m.from, s.data);
    }).catch(() => {});
  });
  es.addEventListener('typing', e => { const m = JSON.parse(e.data); setTyping(m.from, m.on); });
  let inbox = Promise.resolve();
  es.onmessage = e => { inbox = inbox.then(async () => {
    const next = await decrypt(JSON.parse(e.data)), prev = state;
    state = next;
    if (state.name && state.version !== loaded && state.version !== loading) load(state.version);
    if (!prev || prev.playing !== state.playing || prev.startAt !== state.startAt || prev.version !== state.version) apply();
    render();
  }).catch(() => {}); };
  es.addEventListener('full', () => { es.close(); alert('This room already has four listeners.'); location.href = '/'; });
  // After a reconnect the server may have forgotten that we loaded the song
  es.onopen = () => { sendName(); if (loaded >= 0) command({ type: 'ready', version: loaded }); if (mic) command({ type: 'voice', on: true }); };
}

async function load(version) {
  loading = version; loaded = -1; clearTimeout(timer); audio.pause(); if (ytMode) tube.pause(); render();
  try {
    if (state.youtube) return await loadYouTube(version);
    ytMode = false; if (yt) yt.stopVideo?.(); $('ytBox').hidden = true; $('art').hidden = false;
    const name = state.name;
    const res = await fetch(api('track', '&v=' + version));
    if (!res.ok) throw new Error();
    const ext = name.split('.').pop().toLowerCase();
    const type = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav' }[ext] || 'audio/mpeg';
    const blob = new Blob([await openBytes(new Uint8Array(await res.arrayBuffer()), 'file')], { type });
    if (version !== loading) return;
    if (audio.src) URL.revokeObjectURL(audio.src);
    await new Promise((ok, no) => {
      audio.onloadedmetadata = ok; audio.onerror = no;
      audio.src = URL.createObjectURL(blob); audio.load();
    });
    if (version !== loading) return;
    loaded = version;
    if ('mediaSession' in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: name, artist: 'MUSUBI' });
    await command({ type: 'ready', version });
    apply();
  } catch {
    if (version === loading) $('status').textContent = "Couldn't load this song. Try an MP3.";
    return;
  }
  render();
}

// Start every phone at the same moment
function apply() {
  clearTimeout(timer); timer = null;
  if (!ready()) return;
  const m = media();
  m.playbackRate = 1;
  if (!state.playing) {
    m.pause();
    m.currentTime = Math.min(state.position, length());
    return;
  }
  const wait = state.startAt - serverNow() - nudge;
  if (wait > 0) {
    m.pause();
    m.currentTime = state.position;
    timer = setTimeout(() => { timer = null; start(); }, wait);
  } else if (target() < length()) {
    m.currentTime = target();
    start();
  }
}

function start() {
  lastFix = Date.now();
  media().play().catch(() => {}).then(render);
}

// Keep the phones together while the song plays
function correct() {
  if (!state?.playing || !ready() || media().paused || media().seeking || timer) return;
  const m = media(), drift = m.currentTime - target();
  // YouTube has no gentle speed changes, so it only jumps when clearly off
  const limit = ytMode ? 0.6 : 0.3, gap = ytMode ? 5000 : 3000;
  if (Math.abs(drift) > limit && Date.now() - lastFix > gap) { lastFix = Date.now(); m.currentTime = target(); }
  else m.playbackRate = Math.abs(drift) > 0.04 && Math.abs(drift) <= 0.3 ? (drift > 0 ? 0.98 : 1.02) : 1;
}

// Fires even when the screen is locked, unlike ordinary timers
audio.ontimeupdate = () => {
  correct();
  keepAwake();
};
function keepAwake() {
  if (Date.now() - lastPing > 5 * 60e3) { lastPing = Date.now(); fetch('/api/time', { cache: 'no-store' }).catch(() => {}); } // keeps the free server awake
}
setInterval(() => {
  if (!ytMode || !state?.playing) return;
  correct(); keepAwake(); render();
}, 500);
audio.onplay = audio.onpause = () => render();
audio.onended = () => {
  if (state?.playing && ready()) command({ type: 'seek', position: 0 }).then(() => command({ type: 'pause' }));
};

// Lock screen buttons
if ('mediaSession' in navigator) {
  const set = (name, fn) => { try { navigator.mediaSession.setActionHandler(name, fn); } catch {} };
  set('play', () => { if (state?.playing) apply(); else command({ type: 'play' }); });
  set('pause', () => command({ type: 'pause' }));
  set('seekto', d => command({ type: 'seek', position: d.seekTime }));
}

function position() {
  if (!state) return 0;
  const p = state.playing ? state.position + Math.max(0, serverNow() - state.startAt) / 1000 : state.position;
  return Math.min(p, ready() ? length() : 0);
}

// The phone stopped our sound (a call, another app) while the room is still playing
const interrupted = () => state.playing && ready() && media().paused && !timer && !media().ended;

function render() {
  if (!state) return;
  const ok = ready(), stopped = interrupted(), total = ok ? media().duration : 0;
  $('who').textContent = state.members > 1 ? `${state.members} listening` : 'Waiting for others…';
  drawMembers(state.people);
  glow();
  drawChat(state.chat || []);
  syncVoice();
  $('openLink').hidden = !state.link;
  if (state.link) { $('openLink').href = state.link; $('openLink').textContent = 'Open shared song in ' + new URL(state.link).hostname.replace(/^(www|open|m|on)\./, ''); }
  $('song').textContent = state.name || 'No song yet';
  $('status').textContent = stopped ? (ytMode ? 'Tap the video to start it on this phone.' : 'Sound is paused by your phone.') : !state.name ? 'Anyone can pick one.'
    : !ok ? 'Loading song…' : state.ready < state.members ? 'Waiting for everyone to load it…' : 'Ready';
  $('play').textContent = stopped ? 'Tap to turn sound on' : state.playing ? 'Pause' : 'Play';
  $('play').disabled = !stopped && (!ok || state.ready < state.members);
  $('seek').disabled = !total;
  $('seek').max = total || 1;
  $('total').textContent = fmt(total);
}

setInterval(() => {
  if (!state || seeking) return;
  $('seek').value = position();
  $('now').textContent = fmt(position());
}, 250);

const clean = text => String(text).split('#').pop().toUpperCase().replace(/[^A-Z0-9]/g, ''); // a whole invite link works too
let myName = '';
try { myName = localStorage.getItem('name') || ''; } catch {}
$('name').value = myName;
function named() {
  myName = $('name').value.trim().slice(0, 20);
  if (!myName) { $('nameNote').textContent = 'Please enter your name first.'; $('name').focus(); return false; }
  try { localStorage.setItem('name', myName); } catch {}
  return true;
}
const sendName = async () => command({ type: 'name', box: await seal(myName, 'name') });
$('create').onclick = () => { if (named()) enter([...crypto.getRandomValues(new Uint8Array(16))].map(n => ABC[n % 32]).join('')); };
$('join').onclick = () => {
  if (!named()) return;
  const code = clean($('joinCode').value);
  if (code.length === 16) enter(code); else $('nameNote').textContent = 'Enter the 16-character room code, or open the invite link.';
};
$('name').onkeydown = e => { if (e.key === 'Enter') $(clean($('joinCode').value) ? 'join' : 'create').click(); };
$('joinCode').value = location.hash.slice(1);
if (clean($('joinCode').value).length === 16) {
  $('homeTitle').textContent = "You're invited";
  $('join').classList.add('primary'); $('create').classList.remove('primary');
}
$('share').onclick = async () => {
  const url = location.href;
  try {
    if (navigator.share) await navigator.share({ title: 'Listen with me on MUSUBI', url });
    else { await navigator.clipboard.writeText(url); $('share').textContent = 'Link copied ✓'; }
  } catch {}
};
$('play').onclick = () => {
  if (interrupted()) return apply();
  command({ type: state.playing ? 'pause' : 'play' });
};
$('seek').oninput = () => { seeking = true; $('now').textContent = fmt(+$('seek').value); };
$('seek').onchange = () => { seeking = false; command({ type: 'seek', position: +$('seek').value }); };
$('file').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  if (f.size > 25 * 1024 * 1024) return alert('Please pick a file under 25 MB.');
  $('status').textContent = 'Sending song…';
  const meta = await seal({ name: f.name.slice(-120) }, 'song');
  const body = await lock(await f.arrayBuffer(), 'file');
  const res = await fetch(api('track', '&meta=' + meta), { method: 'POST', body }).catch(() => null);
  if (!res?.ok) $('status').textContent = 'Upload failed. Please try again.';
};
$('nudge').oninput = () => { nudge = +$('nudge').value; $('nudgeVal').textContent = nudge; };
$('nudge').onchange = () => apply();
document.addEventListener('visibilitychange', async () => {
  if (document.hidden || !room) return;
  await syncClock();
  if (ready() && media().paused) apply(); else correct(); // don't interrupt music that is already playing
  render();
});


function drawMembers(people) {
  $('count').textContent = `${people.length} of 4 in the room`;
  $('members').replaceChildren(...people.map(p => {
    const d = document.createElement('div'), a = document.createElement('div'), t = document.createElement('span');
    d.className = 'member'; a.className = 'avatar';
    a.textContent = [...p.name][0].toUpperCase();
    t.textContent = p.pid === pid ? 'You' : p.name;
    d.append(a, t); return d;
  }));
}
// Soft light around the player, coloured by the video that is on
let glowing = null;
function glow() {
  const id = state.youtube || '';
  if (id !== glowing) { glowing = id; $('glow').style.backgroundImage = id ? `url(https://i.ytimg.com/vi/${id}/mqdefault.jpg), conic-gradient(#6f7dff, #e0619f, #ffb26b, #5fd3c4, #6f7dff)` : ''; }
  $('screen').classList.toggle('playing', !!state.playing);
  $('app').classList.toggle('video', !!id);
}
const skip = by => { if (ready()) command({ type: 'seek', position: Math.max(0, Math.min(length(), position() + by)) }); };
$('back').onclick = () => skip(-10);
$('forward').onclick = () => skip(10);
$('sendLink').onclick = async () => {
  const found = $('linkInput').value.match(/https:\/\/\S+/);
  const link = found && musicLink(found[0]);
  const res = link && await command({ type: 'link', box: await seal(link, 'link') }).catch(() => null);
  if (res?.ok) $('linkInput').value = ''; else alert('Paste a link from Spotify, Apple Music, YouTube, SoundCloud, JioSaavn or Gaana.');
};

// Sunrise or sunset over the sea
const canvas = $('sky'), g = canvas.getContext('2d');
const skies = {
  roses: {},
  sunrise: { sky: ['#3f5b96', '#9db7df', '#ffd3b0', '#fff0c2'], sun: '#fff3b8', sea: ['#7fb3c8', '#1f5a7a'], sand: '#d9b98c' },
  moon: { sky: ['#050a1f', '#101c44', '#2a3b6e', '#56689b'], sun: '#f4f1dd' },
  sunset: { sky: ['#231c4a', '#6b3a78', '#e96a5c', '#ffb261'], sun: '#ffd27a', sea: ['#a5526a', '#1c2352'], sand: '#8a5f58' }
};
let w, h, mode, last = 0;
mode = 'roses';
try { const saved = localStorage.getItem('look'); if (['sunrise', 'sunset', 'moon', 'roses'].includes(saved)) mode = saved; } catch {}
const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
function resize() {
  const d = Math.min(devicePixelRatio || 1, 1.5);
  w = innerWidth; h = innerHeight; canvas.width = w * d; canvas.height = h * d; g.setTransform(d, 0, 0, d, 0, 0);
  paint(0);
}
const fill = (stops, y0, y1) => {
  const f = g.createLinearGradient(0, y0, 0, y1);
  stops.forEach((c, i) => f.addColorStop(i / (stops.length - 1), c));
  return f;
};
function wave(y, height, length, shift, colour) {
  g.beginPath(); g.moveTo(0, h);
  for (let x = 0; x <= w + 12; x += 12) g.lineTo(x, y + Math.sin(x / length + shift) * height);
  g.lineTo(w + 12, h); g.fillStyle = colour; g.fill();
}
function mountains(t) {
  const c = skies.moon, s = still ? 0 : t / 1000;
  g.fillStyle = fill(c.sky, 0, h); g.fillRect(0, 0, w, h);
  g.fillStyle = '#fff';
  for (let i = 0; i < 70; i++) { // stars stay put and twinkle
    g.globalAlpha = 0.35 + 0.35 * Math.sin(s * 1.3 + i);
    g.fillRect((i * 137.5) % w, (i * 89.3) % (h * 0.55), 1.7, 1.7);
  }
  g.globalAlpha = 1;
  const x = w * 0.72, y = h * 0.3, r = Math.min(w, 460) * 0.1;
  const glow = g.createRadialGradient(x, y, r * 0.8, x, y, r * 4);
  glow.addColorStop(0, '#f4f1dd66'); glow.addColorStop(1, '#f4f1dd00');
  g.fillStyle = glow; g.fillRect(0, 0, w, h);
  g.fillStyle = c.sun; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
  [['#3c4d80', 0.66, 0.11, 0.9], ['#222f57', 0.76, 0.1, 2.7], ['#0d1430', 0.87, 0.08, 5.1]].forEach(([colour, base, height, seed], n) => {
    g.beginPath(); g.moveTo(0, h);
    for (let px = 0; px <= w + 8; px += 8) {
      const u = px / Math.min(w, 700) * 6 + seed;
      const peak = Math.abs((u % 2) - 1) * 0.75 + Math.abs(((u * 2.3) % 2) - 1) * 0.25;
      g.lineTo(px, h * base - h * height * peak);
    }
    g.lineTo(w + 8, h); g.fillStyle = colour; g.fill();
    if (n < 2) { // drifting mist
      g.fillStyle = fill(['#aebbe000', '#aebbe038', '#aebbe000'], h * base - 30, h * base + 40);
      g.fillRect(Math.sin(s / 9 + n) * 20 - 30, h * base - 30, w + 60, 70);
    }
  });
}
// Roses: each shape is drawn once, then reused for every falling one
function sprite(draw) { const c = document.createElement('canvas'); c.width = c.height = 80; const x = c.getContext('2d'); x.translate(40, 40); draw(x); return c; }
const petal = sprite(x => {
  const f = x.createLinearGradient(-20, -26, 16, 30); f.addColorStop(0, '#ff8fa3'); f.addColorStop(0.5, '#d9264c'); f.addColorStop(1, '#7c0f2b');
  x.fillStyle = f; x.beginPath(); x.moveTo(0, 32); x.bezierCurveTo(-34, 10, -28, -30, -4, -24); x.bezierCurveTo(8, -34, 34, -18, 26, 4); x.bezierCurveTo(22, 18, 10, 24, 0, 32); x.fill();
});
const bloom = sprite(x => {
  for (let i = 0; i < 16; i++) {
    const r = 36 - i * 2.1, a = i * 2.4;
    x.fillStyle = ['#8e1232', '#c01f45', '#e0415f', '#a8173a'][i % 4];
    x.beginPath(); x.ellipse(Math.cos(a) * (16 - i), Math.sin(a) * (16 - i), r * 0.62, r * 0.46, a + 1.57, 0, Math.PI * 2); x.fill();
    x.strokeStyle = '#ff9db055'; x.stroke();
  }
});
const fallers = Array.from({ length: 34 }, (_, i) => ({ x: (i * 0.7548777) % 1, y: (i * 0.5698403) % 1, size: i % 6 ? 16 + (i % 5) * 5 : 40 + (i % 4) * 5, speed: 22 + (i % 7) * 7, spin: (i % 2 ? 1 : -1) * (0.3 + (i % 3) * 0.2), bloom: i % 6 === 0 }));
function roses(t) {
  const s = still ? 0 : t / 1000;
  g.fillStyle = fill(['#ffffff', '#fff1f3', '#ffdde3', '#ffc9d2'], 0, h); g.fillRect(0, 0, w, h);
  fallers.forEach((p, i) => {
    g.save();
    g.translate(p.x * w + Math.sin(s * 0.7 + i) * 24, ((p.y * (h + 80) + s * p.speed) % (h + 80)) - 40);
    g.rotate(s * p.spin + i);
    if (!p.bloom) g.scale(1, 0.55 + Math.abs(Math.sin(s + i)) * 0.45); // petals flutter
    g.globalAlpha = 0.9;
    g.drawImage(p.bloom ? bloom : petal, -p.size / 2, -p.size / 2, p.size, p.size);
    g.restore();
  });
}
function paint(t) {
  if (mode === 'roses') return roses(t);
  if (mode === 'moon') return mountains(t);
  const c = skies[mode], horizon = h * 0.68, s = still ? 0 : t / 1000;
  g.fillStyle = fill(c.sky, 0, horizon); g.fillRect(0, 0, w, horizon);
  const sunY = horizon - h * 0.04 + Math.sin(s / 12) * h * 0.02, r = Math.min(w, 460) * 0.14;
  const glow = g.createRadialGradient(w * 0.5, sunY, r * 0.6, w * 0.5, sunY, r * 3.2);
  glow.addColorStop(0, c.sun + 'aa'); glow.addColorStop(1, c.sun + '00');
  g.fillStyle = glow; g.fillRect(0, 0, w, horizon);
  g.fillStyle = c.sun; g.beginPath(); g.arc(w * 0.5, sunY, r, 0, Math.PI * 2); g.fill();
  g.fillStyle = fill(c.sea, horizon, h); g.fillRect(0, horizon, w, h - horizon);
  g.fillStyle = c.sun;
  for (let i = 0; i < 14; i++) { // sunlight on the water
    const y = horizon + 6 + i * i * 0.75 + i * 5, width = r * (1.8 - i * 0.08) * (0.75 + Math.sin(s * 1.6 + i * 2) * 0.25);
    g.globalAlpha = 0.6 - i * 0.035; g.fillRect(w * 0.5 - width / 2 + Math.sin(s + i) * 8, y, width, 2.5);
  }
  g.globalAlpha = 1;
  const tide = Math.sin(s / 2.5) * h * 0.012;
  wave(h * 0.9 + tide - 7, 6, 46, s * 0.9, '#ffffff99');
  wave(h * 0.9 + tide, 6, 46, s * 0.9, c.sand);
}
function animate(t) {
  if (t - last > 40) { last = t; paint(t); } // 25 frames a second is plenty, and saves battery
  requestAnimationFrame(animate);
}
const themes = ['sunrise', 'sunset', 'moon', 'roses'];
const label = () => { document.body.dataset.theme = mode; $('timeOfDay').textContent = { sunrise: 'Sunrise', sunset: 'Sunset', moon: 'Moonlit', roses: 'Roses' }[mode]; };
$('timeOfDay').onclick = () => { mode = themes[(themes.indexOf(mode) + 1) % themes.length]; label(); paint(performance.now()); try { localStorage.setItem('look', mode); } catch {} };
addEventListener('resize', resize); label(); resize(); if (!still) requestAnimationFrame(animate);

// Chat
let replyTo = 0, unread = 0, lastNewest = 0, seenSent = 0;
const pending = [], nodes = new Map(), typers = new Map();
const box = $('messages'), input = $('chatText');
const chatOpen = () => !$('panel-chat').hidden;
const atBottom = () => box.scrollHeight - box.scrollTop - box.clientHeight < 80;
const toBottom = () => { box.scrollTop = box.scrollHeight; };
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
const who = (p, name) => (p === pid ? 'You' : name);

function setReply(m) {
  replyTo = m ? m.id : 0;
  $('replyBar').hidden = !m;
  if (!m) return;
  $('replyText').textContent = `${who(m.pid, m.name)}: ${m.text}`;
  input.focus();
}
$('replyCancel').onclick = () => setReply(null);

// One bubble per message, updated in place so nothing flickers or jumps
function bubble(key) {
  let n = nodes.get(key);
  if (n) return n;
  const wrap = el('div', 'line'), b = el('div', 'msg'), from = el('small', 'from'), quote = el('div', 'quote'), text = el('span', 'text'), meta = el('span', 'stamp');
  const actions = el('div', 'msgActions'), answer = el('button', '', 'Reply'), remove = el('button', '', 'Delete'), status = el('div', 'seen');
  answer.type = remove.type = 'button';
  actions.append(answer, remove); actions.hidden = true;
  b.append(from, quote, text, meta); wrap.append(b, actions, status);
  n = { wrap, b, from, quote, text, meta, actions, answer, remove, status };
  // Tap for options, or swipe right to reply
  let x = null;
  b.onclick = () => { for (const o of nodes.values()) if (o !== n) o.actions.hidden = true; if (n.m.id) actions.hidden = !actions.hidden; else if (n.m.failed) deliver(n.m); };
  b.ontouchstart = e => { x = e.touches[0].clientX; };
  b.ontouchmove = e => { if (x !== null) b.style.transform = `translateX(${Math.max(0, Math.min(70, e.touches[0].clientX - x))}px)`; };
  b.ontouchend = b.ontouchcancel = e => {
    if (x !== null && n.m.id && e.changedTouches[0].clientX - x > 55) setReply(n.m);
    x = null; b.style.transform = '';
  };
  answer.onclick = () => { actions.hidden = true; setReply(n.m); };
  remove.onclick = () => { if (confirm('Delete this message for everyone?')) command({ type: 'delete', id: n.m.id }); };
  nodes.set(key, n);
  return n;
}
function renderChat() {
  const stick = atBottom();
  const list = [...(state?.chat || []), ...pending];
  const lastMine = [...(state?.chat || [])].reverse().find(m => m.pid === pid);
  const keys = new Set();
  list.forEach((m, i) => {
    const mine = !m.id || m.pid === pid, key = mine && m.k ? m.k : 'm' + m.id;
    keys.add(key);
    const n = bubble(key);
    n.m = m;
    n.wrap.className = mine ? 'line mine' : 'line';
    n.from.hidden = mine; n.from.textContent = m.name || '';
    n.quote.hidden = !m.reply;
    if (m.reply) n.quote.textContent = `${who(m.reply.pid, m.reply.name)}: ${m.reply.text}`;
    n.text.textContent = m.text;
    const read = m.id && m.to.length > 0 && m.to.every(p => m.seen.includes(p));
    const time = new Date(m.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    n.meta.textContent = time + (!mine ? '' : m.failed ? ' · Not sent, tap to retry' : !m.id ? ' 🕓' : read ? ' ✓✓' : ' ✓');
    n.meta.classList.toggle('read', !!read);
    n.remove.hidden = !mine;
    let label = '';
    if (m === lastMine && !pending.length && m.seen.length) {
      const names = (state.people || []).filter(p => m.seen.includes(p.pid)).map(p => p.name);
      label = read || !names.length ? 'Seen' : 'Seen by ' + names.join(', ');
    }
    n.status.textContent = label; n.status.hidden = !label;
    if (box.children[i] !== n.wrap) box.insertBefore(n.wrap, box.children[i] || null);
  });
  for (const [key, n] of nodes) if (!keys.has(key)) { n.wrap.remove(); nodes.delete(key); }
  if (stick) toBottom();
}
function drawChat(chat) {
  for (let i = pending.length - 1; i >= 0; i--) if (chat.some(m => m.pid === pid && m.k === pending[i].k)) pending.splice(i, 1);
  if (replyTo && !chat.some(m => m.id === replyTo)) setReply(null);
  const newest = chat.length ? chat[chat.length - 1].id : 0;
  if (!chatOpen()) unread += chat.filter(m => m.id > lastNewest && m.pid !== pid).length;
  lastNewest = Math.max(lastNewest, newest);
  renderChat(); badge(); markSeen();
}
function badge() { $('badge').textContent = unread; $('badge').hidden = !unread; }
// "Seen" is only sent when the messages are really on screen
function markSeen() {
  if (!chatOpen() || document.hidden) return;
  const last = [...(state?.chat || [])].reverse().find(m => m.pid !== pid);
  if (last && last.id > seenSent) { seenSent = last.id; command({ type: 'seen', id: last.id }).catch(() => { seenSent = 0; }); }
}
document.addEventListener('visibilitychange', markSeen);

// "Asha is typing…"
function setTyping(from, on) {
  clearTimeout(typers.get(from));
  if (on) typers.set(from, setTimeout(() => setTyping(from, false), 5000)); else typers.delete(from);
  drawTyping();
}
function drawTyping() {
  const names = (state?.people || []).filter(p => typers.has(p.pid)).map(p => p.name);
  const others = (state?.people || []).filter(p => p.pid !== pid).map(p => p.name);
  const stick = atBottom();
  $('chatSub').textContent = names.length ? `${names.join(', ')} ${names.length > 1 ? 'are' : 'is'} typing…` : others.join(', ') || 'Waiting for others…';
  $('chatSub').classList.toggle('typing', !!names.length);
  $('dots').hidden = !names.length;
  if (stick) toBottom();
}
let typedAt = 0, idle;
const stopTyping = () => { clearTimeout(idle); if (typedAt) { typedAt = 0; command({ type: 'typing', on: false }).catch(() => {}); } };
input.oninput = () => {
  if (!input.value.trim()) return stopTyping();
  if (Date.now() - typedAt > 2000) { typedAt = Date.now(); command({ type: 'typing', on: true }).catch(() => {}); }
  clearTimeout(idle); idle = setTimeout(stopTyping, 3000);
};

// Messages show at once and are sent one after another, in order
let outbox = Promise.resolve();
function deliver(m) {
  m.failed = false; renderChat();
  outbox = outbox.then(async () => {
    const sealedText = await seal({ t: m.text, n: myName, k: m.k }, 'chat');
    for (let i = 0; i < 5; i++) {
      const res = await command({ type: 'chat', box: sealedText, replyTo: m.replyTo }).catch(() => null);
      if (res?.ok) return;
      await new Promise(ok => setTimeout(ok, 400));
    }
    m.failed = true; renderChat();
  });
}
$('send').onpointerdown = e => e.preventDefault(); // keeps the keyboard open
$('chatForm').onsubmit = e => {
  e.preventDefault();
  const text = input.value.trim().slice(0, 300);
  if (!text) return;
  const quoted = (state?.chat || []).find(m => m.id === replyTo);
  const m = { k: Math.random().toString(36).slice(2), pid, text, at: Date.now(), replyTo, reply: quoted && { pid: quoted.pid, name: quoted.name, text: quoted.text.slice(0, 80) } };
  input.value = ''; setReply(null); stopTyping();
  pending.push(m); deliver(m); toBottom();
  input.focus();
};

// YouTube search and links
const videoId = text => text.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:\S*&)?v=|shorts\/|embed\/|live\/))([\w-]{11})/)?.[1];
async function pick(youtube, title) {
  command({ type: 'song', box: await seal({ youtube, name: String(title).slice(0, 120) }, 'song') });
  $('results').replaceChildren(); $('q').value = ''; $('searchNote').textContent = '';
  
}
$('searchForm').onsubmit = async e => {
  e.preventDefault();
  const q = $('q').value.trim();
  if (!q) return;
  if (videoId(q)) return pick(videoId(q), 'YouTube video');
  $('searchNote').textContent = 'Searching…'; $('results').replaceChildren();
  try {
    const res = await fetch(api('search', '&q=' + encodeURIComponent(q)));
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    $('searchNote').textContent = data.items.length ? 'Results from YouTube' : 'No results.';
    $('results').replaceChildren(...data.items.map(v => {
      const row = document.createElement('button'), img = document.createElement('img'), text = document.createElement('span'), by = document.createElement('small');
      row.type = 'button'; row.className = 'result'; img.src = v.thumb; img.alt = '';
      by.textContent = v.channel; text.append(v.title, by); row.append(img, text);
      row.onclick = () => pick(v.id, v.title);
      return row;
    }));
  } catch (err) { $('searchNote').textContent = err.message || 'Search failed.'; }
};

// Live voice chat: each phone connects directly to each of the others
let pid = '', mic = null, queue = Promise.resolve();
const peers = new Map();
const signal = async (to, data) => command({ type: 'signal', to, box: await seal({ from: pid, to, data }, 'signal') });
function drop(id) {
  const p = peers.get(id);
  if (!p) return;
  p.pc.close(); p.out.srcObject = null; peers.delete(id);
}
function peer(id) {
  if (peers.has(id)) return peers.get(id);
  const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
  const out = new Audio(); out.autoplay = true;
  const p = { pc, out, waiting: [] };
  peers.set(id, p);
  mic.getTracks().forEach(t => pc.addTrack(t, mic));
  pc.ontrack = e => { out.srcObject = e.streams[0]; out.play().catch(() => {}); };
  pc.onicecandidate = e => { if (e.candidate) signal(id, { ice: e.candidate }); };
  pc.onconnectionstatechange = () => { drawVoice(); };
  return p;
}
async function onSignal(from, data) {
  if (!mic) return;
  if (data.sdp?.type === 'offer') drop(from);
  const p = peer(from);
  if (data.ice) {
    if (p.pc.remoteDescription) await p.pc.addIceCandidate(data.ice); else p.waiting.push(data.ice);
    return;
  }
  await p.pc.setRemoteDescription(data.sdp);
  for (const ice of p.waiting.splice(0)) await p.pc.addIceCandidate(ice);
  if (data.sdp.type === 'offer') {
    await p.pc.setLocalDescription(await p.pc.createAnswer());
    await signal(from, { sdp: p.pc.localDescription });
  }
}
function syncVoice() {
  const others = (state?.voices || []).filter(id => id !== pid);
  for (const id of [...peers.keys()]) if (!mic || !others.includes(id)) drop(id);
  // One side of each pair starts the call, so both don't try at once
  if (mic && pid) for (const id of others) if (pid < id && !peers.has(id)) {
    const p = peer(id);
    queue = queue.then(async () => {
      await p.pc.setLocalDescription(await p.pc.createOffer());
      await signal(id, { sdp: p.pc.localDescription });
    }).catch(() => {});
  }
  drawVoice();
  drawTyping();
}
function drawVoice() {
  const others = (state?.voices || []).filter(id => id !== pid);
  const states = [...peers.values()].map(p => p.pc.connectionState);
  $('voice').textContent = mic ? 'Leave call' : others.length ? `Join call (${others.length})` : 'Voice call';
  $('voiceNote').hidden = !mic && !$('voiceNote').dataset.error;
  $('mute').hidden = !mic;
  if (!mic) return;
  $('voiceNote').textContent = states.includes('failed') ? "Couldn't connect. Try another network or Wi-Fi, then rejoin."
    : states.includes('connected') ? `Connected with ${states.filter(x => x === 'connected').length} ✓`
    : others.length ? 'Connecting…' : 'Waiting for someone else to join voice…';
}
function leaveVoice() {
  mic?.getTracks().forEach(t => t.stop()); mic = null;
  if (navigator.audioSession) navigator.audioSession.type = 'playback';
  command({ type: 'voice', on: false });
  $('voiceNote').textContent = '';
  syncVoice();
}
$('voice').onclick = async () => {
  if (mic) return leaveVoice();
  $('voice').disabled = true; delete $('voiceNote').dataset.error;
  try {
    // iPhone only allows the microphone in this audio mode
    if (navigator.audioSession) navigator.audioSession.type = 'play-and-record';
    mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    $('mute').textContent = 'Mute';
    await command({ type: 'voice', on: true });
  } catch {
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
    $('voiceNote').textContent = 'Allow the microphone to use voice chat.'; $('voiceNote').dataset.error = '1';
  }
  $('voice').disabled = false;
  syncVoice();
};
$('mute').onclick = () => {
  const track = mic?.getAudioTracks()[0];
  if (!track) return;
  track.enabled = !track.enabled;
  $('mute').textContent = track.enabled ? 'Mute' : 'Unmute';
};

// Tabs
function show(name) {
  for (const other of ['music', 'chat', 'more']) {
    $('panel-' + other).hidden = other !== name;
    $('tab-' + other).setAttribute('aria-selected', String(other === name));
  }
  $('app').classList.toggle('chatting', name === 'chat');
  if (name === 'chat') { unread = 0; badge(); drawTyping(); toBottom(); markSeen(); }
  else input.blur();
}
for (const name of ['music', 'chat', 'more']) $('tab-' + name).onclick = () => show(name);
$('chatBack').onclick = () => show('music');
$('leave').onclick = () => { location.href = '/'; };

// Fit exactly into what is visible, also when the phone keyboard is open
function fit() {
  const stick = atBottom();
  document.documentElement.style.setProperty('--h', (window.visualViewport?.height || innerHeight) + 'px');
  window.scrollTo(0, 0);
  if (stick) toBottom();
}
window.visualViewport?.addEventListener('resize', fit);
window.visualViewport?.addEventListener('scroll', () => window.scrollTo(0, 0));
addEventListener('resize', fit); fit();
