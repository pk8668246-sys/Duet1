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

async function enter(code) {
  if (navigator.audioSession) navigator.audioSession.type = 'playback'; // ignore iPhone silent switch
  audio.src = silence();
  audio.play().catch(() => {});
  room = code;
  history.replaceState(null, '', '#' + room);
  $('home').hidden = true; $('room').hidden = false; $('code').textContent = room;
  await syncClock();
  const es = new EventSource(api('events'));
  es.addEventListener('hello', e => { pid = JSON.parse(e.data).pid; });
  es.addEventListener('signal', e => { const m = JSON.parse(e.data); queue = queue.then(() => onSignal(m.from, m.data)).catch(() => {}); });
  es.onmessage = e => {
    const next = JSON.parse(e.data), prev = state;
    state = next;
    if (state.name && state.version !== loaded && state.version !== loading) load(state.version);
    if (!prev || prev.playing !== state.playing || prev.startAt !== state.startAt || prev.version !== state.version) apply();
    render();
  };
  es.addEventListener('full', () => { es.close(); alert('This room already has four listeners.'); location.href = '/'; });
  // After a reconnect the server may have forgotten that we loaded the song
  es.onopen = () => { if (loaded >= 0) command({ type: 'ready', version: loaded }); if (mic) command({ type: 'voice', on: true }); };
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
    const blob = new Blob([await res.arrayBuffer()], { type });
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
  $('who').textContent = state.members > 1 ? `${state.members} listening ✓` : 'Waiting for others…';
  drawMembers(state.members);
  drawChat(state.chat || []);
  syncVoice();
  $('openLink').hidden = !state.link;
  if (state.link) { $('openLink').href = state.link; $('openLink').textContent = 'Open shared song in ' + new URL(state.link).hostname.replace(/^(www|open|m|on)\./, '') + ' ↗'; }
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

$('create').onclick = () => {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  enter([...crypto.getRandomValues(new Uint8Array(8))].map(n => abc[n % abc.length]).join(''));
};
$('join').onclick = () => {
  const code = $('joinCode').value.trim().toUpperCase();
  if (/^[A-Z0-9]{8}$/.test(code)) enter(code); else alert('Enter the 8-character room code.');
};
$('joinCode').value = location.hash.slice(1);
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
  const res = await fetch(api('track', '&name=' + encodeURIComponent(f.name)), { method: 'POST', body: f }).catch(() => null);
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


function drawMembers(n) {
  $('count').textContent = `${n} / 4`;
  const parts = [];
  for (let i = 0; i < 4; i++) {
    const d = document.createElement('div'), a = document.createElement('div'), t = document.createElement('span');
    d.className = 'member'; a.className = 'avatar';
    a.textContent = i < n ? '★' : '?';
    t.textContent = i >= n ? 'Waiting' : i === 0 ? 'You' : 'Friend';
    d.append(a, t); parts.push(d);
    if (i < 3) { const line = document.createElement('div'); line.className = 'connector'; parts.push(line); }
  }
  $('members').replaceChildren(...parts);
}
const skip = by => { if (ready()) command({ type: 'seek', position: Math.max(0, Math.min(length(), position() + by)) }); };
$('back').onclick = () => skip(-10);
$('forward').onclick = () => skip(10);
$('sendLink').onclick = async () => {
  const found = $('linkInput').value.match(/https:\/\/\S+/);
  const res = found && await command({ type: 'link', url: found[0] }).catch(() => null);
  if (res?.ok) $('linkInput').value = ''; else alert('Paste a link from Spotify, Apple Music, YouTube, SoundCloud, JioSaavn or Gaana.');
};

// Sunrise or sunset over the sea
const canvas = $('sky'), g = canvas.getContext('2d');
const skies = {
  sunrise: { sky: ['#3f5b96', '#9db7df', '#ffd3b0', '#fff0c2'], sun: '#fff3b8', sea: ['#7fb3c8', '#1f5a7a'], sand: '#d9b98c' },
  moon: { sky: ['#050a1f', '#101c44', '#2a3b6e', '#56689b'], sun: '#f4f1dd' },
  sunset: { sky: ['#231c4a', '#6b3a78', '#e96a5c', '#ffb261'], sun: '#ffd27a', sea: ['#a5526a', '#1c2352'], sand: '#8a5f58' }
};
let w, h, mode, last = 0;
const hour = new Date().getHours();
mode = hour >= 4 && hour < 12 ? 'sunrise' : hour >= 12 && hour < 19 ? 'sunset' : 'moon';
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
function paint(t) {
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
const themes = ['sunrise', 'sunset', 'moon'];
const label = () => { $('timeOfDay').textContent = { sunrise: '🌅 Sunrise', sunset: '🌇 Sunset', moon: '🌙 Moonlit' }[mode]; };
$('timeOfDay').onclick = () => { mode = themes[(themes.indexOf(mode) + 1) % themes.length]; label(); paint(performance.now()); };
addEventListener('resize', resize); label(); resize(); if (!still) requestAnimationFrame(animate);

// Chat
let replyTo = 0;
function setReply(m, who) {
  replyTo = m ? m.id : 0;
  $('replyBar').hidden = !m;
  if (!m) return;
  $('replyText').textContent = `Replying to ${who}: ${m.image ? '📷 Picture' : m.text}`;
  $('chatText').focus();
}
$('replyCancel').onclick = () => setReply(null);
let shownChat = '';
function drawChat(chat) {
  const key = chat.map(m => m.id).join();
  if (key === shownChat) return;
  shownChat = key;
  $('messages').replaceChildren(...chat.map(m => {
    const box = document.createElement('div'), who = document.createElement('small');
    box.className = m.pid === pid ? 'msg mine' : 'msg';
    who.textContent = m.pid === pid ? 'You' : m.name;
    box.append(who);
    if (m.reply) {
      const quote = document.createElement('div');
      quote.className = 'quote';
      quote.textContent = `${m.reply.pid === pid ? 'You' : m.reply.name}: ${m.reply.text}`;
      box.append(quote);
    }
    if (!m.image) box.append(m.text);
    else {
      const img = document.createElement('img');
      img.alt = 'Picture from ' + who.textContent;
      img.onload = () => { $('messages').scrollTop = $('messages').scrollHeight; };
      img.src = api('image', '&n=' + m.id);
      box.append(img);
    }
    const answer = document.createElement('button');
    answer.type = 'button'; answer.className = 'replyBtn'; answer.textContent = '↩ Reply';
    answer.onclick = () => setReply(m, m.pid === pid ? 'yourself' : m.name);
    box.append(answer);
    return box;
  }));
  $('messages').scrollTop = $('messages').scrollHeight;
}
$('chatForm').onsubmit = async e => {
  e.preventDefault();
  const text = $('chatText').value.trim();
  if (!text) return;
  $('chatText').value = '';
  const answering = replyTo;
  setReply(null);
  const res = await command({ type: 'chat', text, replyTo: answering }).catch(() => null);
  if (!res?.ok && !$('chatText').value) $('chatText').value = text;
};

// YouTube search and links
const videoId = text => text.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:\S*&)?v=|shorts\/|embed\/|live\/))([\w-]{11})/)?.[1];
function pick(id, title) {
  command({ type: 'youtube', id, title });
  $('results').replaceChildren(); $('q').value = ''; $('searchNote').textContent = '';
  $('song').scrollIntoView({ behavior: 'smooth', block: 'center' });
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

// Pictures are shrunk on the phone before sending
$('photo').onchange = async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  const url = URL.createObjectURL(file), img = new Image();
  try {
    img.src = url; await img.decode();
    const scale = Math.min(1, 1280 / Math.max(img.width, img.height)), c = document.createElement('canvas');
    c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
    const pen = c.getContext('2d'); pen.fillStyle = '#fff'; pen.fillRect(0, 0, c.width, c.height); pen.drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise(ok => c.toBlob(ok, 'image/jpeg', 0.75));
    const res = await fetch(api('image'), { method: 'POST', body: blob });
    if (!res.ok) throw new Error();
  } catch { alert("That picture couldn't be sent. Try another one."); }
  URL.revokeObjectURL(url);
};

// Live voice chat: each phone connects directly to each of the others
let pid = '', mic = null, queue = Promise.resolve();
const peers = new Map();
const signal = (to, data) => command({ type: 'signal', to, data });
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
}
function drawVoice() {
  const others = (state?.voices || []).filter(id => id !== pid);
  const states = [...peers.values()].map(p => p.pc.connectionState);
  $('voice').textContent = mic ? '📞 Leave voice' : others.length ? `🎙️ Join voice chat (${others.length} talking)` : '🎙️ Join voice chat';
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
  $('voiceNote').textContent = 'Talk live with everyone in the room. Headphones stop echo.';
  syncVoice();
}
$('voice').onclick = async () => {
  if (mic) return leaveVoice();
  $('voice').disabled = true;
  try {
    // iPhone only allows the microphone in this audio mode
    if (navigator.audioSession) navigator.audioSession.type = 'play-and-record';
    mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    $('mute').textContent = 'Mute';
    await command({ type: 'voice', on: true });
  } catch {
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
    $('voiceNote').textContent = 'Allow the microphone to use voice chat.';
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
