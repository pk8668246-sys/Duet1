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
let lastPing = Date.now(), lastFix = 0, es = null;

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
const describe = song => ({
  name: song ? String(song.name).replace(/\.(mp3|m4a|aac|wav)$/i, '') : null,
  youtube: song && /^[\w-]{11}$/.test(song.youtube) ? song.youtube : '',
  by: String(song?.by || '').slice(0, 80)
});
async function decrypt(next) {
  const song = await unseal(next.song, 'song');
  Object.assign(next, describe(song));
  for (const item of next.queue) Object.assign(item, describe(await unseal(item.box, 'song')));
  next.link = musicLink(await unseal(next.link, 'link'));
  for (const p of next.people) p.name = String(await unseal(p.name, 'name') || '').slice(0, 20) || 'Friend ' + p.no;
  const chat = [];
  for (const m of next.chat) {
    const body = await unseal(m.box, 'chat');
    if (!body || typeof body.t !== 'string') continue;
    const reply = m.reply && (m.reply.deleted ? null : await unseal(m.reply.box, 'chat'));
    if (m.reply) m.reply = { ...m.reply, name: String(reply?.n || ''), text: m.reply.deleted ? 'Deleted message' : String(reply?.t || '').slice(0, 80) };
    chat.push({ ...m, text: body.t, ai: !!body.ai, name: body.ai ? '\u2726 Gemini' : String(body.n || 'Friend ' + m.no).slice(0, 20), k: body.k });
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

let ytReady = false, yt = null, ytMode = false, ytFrom = 0, ytId = '', ytCued = null;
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
  return youTubeApi.loading ||= new Promise((ok, no) => {
    if (window.YT?.Player) return ok();
    window.onYouTubeIframeAPIReady = ok;
    const tag = document.createElement('script');
    tag.src = 'https://www.youtube.com/iframe_api';
    tag.onerror = () => { tag.remove(); youTubeApi.loading = null; no(); };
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
    if (yt) { if (ytReady) yt.cueVideoById(id); return; }
    yt = new YT.Player('yt', {
      videoId: id, width: '100%', height: '100%', playerVars: { playsinline: 1, rel: 0, origin: location.origin },
      events: {
        onReady: () => { ytReady = true; if (yt.getVideoData?.().video_id && yt.getVideoData().video_id !== ytId) yt.cueVideoById(ytId); else ytCued(); },
        onStateChange: e => {
          if (!ytMode) return;
          if (e.data === 5) ytCued();
          // Tapping play on the video itself starts the room
          if (e.data === 1 && state && !state.playing && ready()) command({ type: 'play' });
          if (e.data === 0 && ready() && state.playing) advance('ended');
          // If this phone started late, catch up at once, while the song has barely begun
          if (e.data === 1 && state?.playing && aligned !== state.version) {
            aligned = state.version;
            if (state.members > 1 && target() < 5 && target() - yt.getCurrentTime() > 0.8) { lastFix = Date.now(); yt.seekTo(target() + 0.5, true); }
          }
          render();
        },
        onError: () => { if (ytMode && loading === state.version) advance('failed'); }
      }
    });
  });
  if (version !== loading) return;
  loaded = version;
  command({ type: 'ready', version });
  apply(); setMeta(); render();
}
const buffering = () => (ytMode ? 0.3 : 0); // YouTube needs a moment after a jump
const target = () => state.position + (serverNow() + nudge - state.startAt) / 1000;

async function enter(secret, creating) {
  if (navigator.audioSession) navigator.audioSession.type = 'playback'; // ignore iPhone silent switch
  audio.src = silence();
  audio.play().catch(() => {});
  room = await unlock(secret);
  youTubeApi().catch(() => {}); // fetched early, so the first video starts sooner
  if (creating) {
    const made = await fetch(api('create'), { method: 'POST' }).catch(() => null);
    if (!made?.ok) { alert("Couldn't create a room just now. Please try again in a minute."); return; }
  }
  history.replaceState(null, '', '#' + pretty(secret));
  $('home').hidden = true; $('room').hidden = false; $('app').classList.add('inroom'); $('code').textContent = pretty(secret);
  await syncClock();
  es = new EventSource(api('events'));
  es.addEventListener('ended', () => { es.close(); alert('This room has ended. Create a new one.'); location.href = '/'; });
  es.addEventListener('hello', e => { pid = JSON.parse(e.data).pid; });
  es.addEventListener('signal', e => {
    const m = JSON.parse(e.data);
    queue = queue.then(async () => {
      // Call set-up is encrypted too, so the server can't slip itself into a voice call
      const s = await unseal(m.box, 'signal');
      if (s && s.from === m.from && s.to === pid) await onSignal(m.from, s.data);
    }).catch(() => {});
  });
  es.addEventListener('hand', e => { myHand = JSON.parse(e.data); });
  es.addEventListener('typing', e => { const m = JSON.parse(e.data); setTyping(m.from, m.on); });
  let inbox = Promise.resolve();
  es.onmessage = e => { inbox = inbox.then(async () => {
    const next = await decrypt(JSON.parse(e.data)), prev = state;
    next.chat = (next.chat || []).filter(m => !gone().has(m.id)); // messages deleted just for me
    // Ignore news sent before the server heard that we moved to the next song
    if (switching && next.version === switching.from && Date.now() < switching.until) {
      for (const k of ['version', 'name', 'youtube', 'by', 'position', 'startAt', 'playing']) next[k] = prev[k];
    } else switching = null;
    state = next;
    if (prev && prev.playing !== state.playing && !state.playing) ended = 0;
    if (state.name && state.version !== loaded && state.version !== loading) load(state.version);
    if (!prev || prev.playing !== state.playing || prev.startAt !== state.startAt || prev.version !== state.version) apply();
    render(); drawQueue(); sessionState(); keepGoing();
    if (ready()) preload();
  }).catch(() => {}); };
  es.addEventListener('full', () => { es.close(); alert('This room already has four listeners.'); location.href = '/'; });
  // After a reconnect the server may have forgotten that we loaded the song
  es.onopen = () => { switching = null; sendName(); if (loaded >= 0) command({ type: 'ready', version: loaded }); if (mic) command({ type: 'voice', on: true }); };
}

// Uploaded songs: fetched and unlocked once, and the next one ahead of time
const songs = new Map();
function fetchSong(qid, name) {
  let song = songs.get(qid);
  if (song) return song.promise;
  song = {};
  song.promise = (async () => {
    let res;
    for (let i = 0; i < 3; i++) {
      res = await fetch(api('track', '&id=' + qid)).catch(() => null);
      if (res?.ok) break;
      await new Promise(ok => setTimeout(ok, 700 * (i + 1)));
    }
    if (!res?.ok) throw new Error('network');
    const bytes = await openBytes(new Uint8Array(await res.arrayBuffer()), 'file');
    const tags = readTags(bytes);
    const type = { m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav' }[tags.ext] || (new Uint8Array(bytes, 4, 4).join() === '102,116,121,112' ? 'audio/mp4' : 'audio/mpeg');
    Object.assign(song, tags, { url: URL.createObjectURL(new Blob([bytes], { type })) });
    return song;
  })();
  song.promise.catch(() => songs.delete(qid));
  songs.set(qid, song);
  return song.promise;
}
function preload() {
  const i = state.queue.findIndex(x => x.qid === state.version), next = state.queue[i + 1];
  const keep = new Set([state.version, next?.qid, state.queue[i - 1]?.qid]);
  for (const [qid, song] of songs) if (!keep.has(qid) && song.url && song.url !== audio.src) {
    URL.revokeObjectURL(song.url); if (song.art) URL.revokeObjectURL(song.art); songs.delete(qid);
  }
  if (next?.file) fetchSong(next.qid).catch(() => {});
}
// Title, artist and cover from an MP3's own labels, when it has them
function readTags(buffer) {
  const b = new Uint8Array(buffer), out = {};
  try {
    if (b[0] !== 73 || b[1] !== 68 || b[2] !== 51 || b[3] < 3) return out;
    const safe = i => (b[i] << 21) | (b[i + 1] << 14) | (b[i + 2] << 7) | b[i + 3];
    const plain = i => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
    const decode = (enc, part) => new TextDecoder(['iso-8859-1', 'utf-16', 'utf-16be', 'utf-8'][enc] || 'utf-8').decode(part).replace(/\0+$/, '');
    const end = Math.min(b.length, 10 + safe(6));
    for (let at = 10; at + 10 < end;) {
      const id = String.fromCharCode(...b.subarray(at, at + 4)), size = b[3] === 4 ? safe(at + 4) : plain(at + 4);
      if (!size || at + 10 + size > end) break;
      const part = b.subarray(at + 10, at + 10 + size);
      if (id === 'TIT2') out.title = decode(part[0], part.subarray(1)).slice(0, 120);
      if (id === 'TPE1') out.artist = decode(part[0], part.subarray(1)).slice(0, 80);
      if (id === 'APIC') {
        let i = part.indexOf(0, 1);
        const mime = decode(0, part.subarray(1, i));
        i += 2; // picture type
        if (part[0] === 1 || part[0] === 2) { while (part[i] || part[i + 1]) i += 2; i += 2; } else i = part.indexOf(0, i) + 1;
        if (/^image\/(jpe?g|png)$/.test(mime)) out.art = URL.createObjectURL(new Blob([part.slice(i)], { type: mime }));
      }
      at += 10 + size;
    }
  } catch {}
  return out;
}

async function load(version) {
  loading = version; loaded = -1; clearTimeout(timer); timer = null;
  const { youtube, name } = state;
  try {
    if (youtube) { audio.pause(); render(); return await loadYouTube(version); }
    ytMode = false; if (ytReady) yt.stopVideo(); $('ytBox').hidden = true; $('art').hidden = false;
    if (!songs.get(version)?.url) { audio.pause(); render(); } // not fetched yet: don't let the old song run on
    const song = await fetchSong(version, name);
    if (version !== loading) return;
    await attach(song, version);
    if (version !== loading) return;
    loaded = version;
    command({ type: 'ready', version });
    apply(); setMeta();
  } catch (e) {
    if (version !== loading) return;
    if (!youtube && e?.message !== 'network') advance('failed'); // the file itself is broken
    else failed = version;
  }
  render();
}
// One player for every song, so two can never sound at once
function attach(song) {
  return new Promise((ok, no) => {
    audio.onloadedmetadata = ok; audio.onerror = no;
    audio.src = song.url; audio.load();
  });
}

// What the lock screen and notification show
function setMeta() {
  const song = songs.get(state.version), art = state.youtube ? `https://i.ytimg.com/vi/${state.youtube}/hqdefault.jpg` : song?.art;
  const split = !state.youtube && state.name?.match(/^(.{2,60}?) - (.+)$/);
  $('art').style.backgroundImage = !state.youtube && song?.art ? `url(${song.art})` : '';
  $('art').textContent = !state.youtube && song?.art ? '' : '\u266B';
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: song?.title || (split ? split[2] : state.name), artist: song?.artist || state.by || (split ? split[1] : 'MUSUBI'), album: 'MUSUBI',
    artwork: [art ? { src: art, sizes: '512x512' } : { src: location.origin + '/icon-512.png', sizes: '512x512', type: 'image/png' }]
  });
}
function sessionState() {
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.playbackState = state.playing ? 'playing' : 'paused';
  const duration = ready() ? media().duration : 0;
  if (duration > 0 && isFinite(duration)) try { navigator.mediaSession.setPositionState({ duration, position: Math.min(position(), duration), playbackRate: 1 }); } catch {}
}

// The song is over (or can't be played): move on, once
let ended = 0, switching = null, failed = 0, aligned = 0;

// Like YouTube: when the last song is on, line up another. From the same channel if there is one,
// otherwise from popular music, so nobody has to search.
const heard = new Set();
let askedFor = 0, tries = 0, mixing = false, wantPlay = false;
async function suggest(video) {
  const { items = [], popular = [] } = await (await fetch(api('related', video ? '&v=' + video : ''))).json();
  const fresh = list => list.filter(v => !heard.has(v.id));
  let pool = fresh(items).slice(0, 5);
  if (!pool.length) pool = fresh(popular);
  if (!pool.length) pool = popular.filter(v => v.id !== video); // heard them all: go round again
  return pool[Math.floor(Math.random() * pool.length)];
}
async function addSuggestion(v, queue) {
  heard.add(v.id);
  return command({ type: 'song', box: await seal({ youtube: v.id, name: v.title.slice(0, 120), by: v.channel.slice(0, 80) }, 'song'), queue });
}
const onLast = () => state.autoplay && state.playing && state.queue.length && state.queue[state.queue.length - 1].qid === state.version;
async function keepGoing() {
  for (const item of state.queue) if (item.youtube) heard.add(item.youtube);
  if (!onLast() || askedFor === state.version) return;
  if (pid !== state.people.map(p => p.pid).sort()[0]) return; // one phone does the asking
  const from = state.version;
  if (askedFor !== -from) tries = 0;
  askedFor = from;
  try {
    const v = await suggest(state.youtube);
    if (!onLast() || state.version !== from) { askedFor = 0; return; }
    if (!v || !(await addSuggestion(v, true))?.ok) throw new Error('nothing to add');
  } catch { // try again shortly, a few times
    if (++tries < 4) setTimeout(() => { if (askedFor === from) { askedFor = -from; keepGoing(); } }, 4000);
  }
}
// Play with an empty room: start some music without searching
async function startMix() {
  mixing = true; render();
  try {
    const v = await suggest('');
    if (!v) throw new Error('nothing');
    if (!state.queue.length) { wantPlay = true; await addSuggestion(v, false); }
  } catch { wantPlay = false; $('searchNote').textContent = "Couldn't find music just now. Search for a song instead."; }
  mixing = false; render();
}
function advance(why) {
  const from = why === 'failed' ? loading : state.version;
  if (ended === from && why === 'ended') return;
  ended = from;
  const next = state.queue[state.queue.findIndex(x => x.qid === from) + 1];
  const song = next?.file && songs.get(next.qid);
  // If the next file is already here, start it at once. This also keeps music going with the screen locked.
  if (why === 'ended' && state.autoplay && !ytMode && song?.url) {
    switching = { from, until: Date.now() + 4000 };
    loading = loaded = next.qid;
    Object.assign(state, { version: next.qid, name: next.name, youtube: '', by: next.by, position: 0, startAt: serverNow(), playing: true });
    audio.src = song.url; audio.play().catch(() => {});
    command({ type: 'ready', version: next.qid });
    setMeta(); render();
  }
  command({ type: 'go', from, to: 'next', why });
}
const step = to => { if (state?.queue.length) command({ type: 'go', from: state.version, to }); };
const previous = () => { if (position() > 3) command({ type: 'seek', position: 0 }); else step('prev'); };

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
  if (wait < 500 && !m.paused) { // a skip: jump straight there without stopping
    lastFix = Date.now();
    const to = Math.min(Math.max(0, target() + buffering()), length());
    if (Math.abs(m.currentTime - to) > 0.45) m.currentTime = to;
    return;
  }
  if (wait > 30) {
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
  // Jumping a video makes it reload and stall, so only do it when phones are far apart, never when alone
  if (ytMode && state.members < 2) return;
  const limit = ytMode ? 2 : 0.3, gap = ytMode ? 15000 : 3000;
  if (Math.abs(drift) > limit && Date.now() - lastFix > gap) { lastFix = Date.now(); m.currentTime = target() + buffering(); }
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
// If the video stops by itself while the room is playing, start it again (twice at most per song,
// so someone who really means to pause their own video still can)
let stuck = 0, revived = 0, revivedFor = 0;
function revive() {
  if (document.hidden || !interrupted() || yt.getPlayerState() !== 2) return void (stuck = 0);
  if (revivedFor !== state.version) { revivedFor = state.version; revived = 0; }
  if (++stuck >= 2 && revived < 2) { stuck = 0; revived++; lastFix = Date.now(); yt.playVideo(); }
}
setInterval(() => {
  if (!ytMode || !state?.playing) return;
  revive(); correct(); keepAwake(); render();
}, 500);
audio.onplay = audio.onpause = audio.onplaying = audio.onwaiting = () => render();
audio.onended = () => { if (state?.playing && !ytMode && ready()) advance('ended'); };

// Lock screen buttons
if ('mediaSession' in navigator) {
  const set = (name, fn) => { try { navigator.mediaSession.setActionHandler(name, fn); } catch {} };
  set('play', () => { if (state?.playing) apply(); else command({ type: 'play' }); });
  set('nexttrack', () => step('next'));
  set('previoustrack', previous);
  set('seekbackward', () => skip(-10));
  set('seekforward', () => skip(10));
  set('stop', () => command({ type: 'pause' }));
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
  drawGame();
  syncVoice();
  $('openLink').hidden = !state.link;
  if (state.link) { $('openLink').href = state.link; $('openLink').textContent = 'Open shared song in ' + new URL(state.link).hostname.replace(/^(www|open|m|on)\./, ''); }
  $('song').textContent = state.name || 'No song yet';
  if (wantPlay && ok && !state.playing && state.ready >= state.members) { wantPlay = false; command({ type: 'play' }); }
  const canMix = !state.queue.length && state.autoplay;
  $('status').textContent = canMix ? 'Press Play for music, or search for a song.' : stopped ? (ytMode ? 'Tap the video to start it on this phone.' : 'Sound is paused by your phone.') : !state.name ? 'Anyone can pick one.'
    : failed === state.version ? "Couldn't load this song. Press Play to try again." : !ok ? 'Loading song…'
    : state.playing ? (media().seeking || (!ytMode && audio.readyState < 3) ? 'Buffering…' : media().paused ? 'Starting…' : 'Playing')
    : state.ready < state.members ? 'Waiting for everyone to load it…' : 'Ready';
  const retry = failed === state.version;
  $('play').textContent = canMix ? (mixing ? 'Finding music…' : 'Play music') : retry ? 'Play' : stopped ? 'Tap to turn sound on' : state.name && !ok ? 'Loading…' : state.playing ? 'Pause' : 'Play';
  $('play').disabled = canMix ? mixing : !retry && !stopped && (!ok || (!state.playing && state.ready < state.members));
  const at = state.queue.findIndex(x => x.qid === state.version);
  $('prev').disabled = !state.name;
  $('next').disabled = at < 0 || at >= state.queue.length - 1;
  $('seek').disabled = !total;
  $('seek').max = total || 1;
  $('total').textContent = fmt(total);
}

setInterval(() => {
  if (!state || seeking || skipTo !== null) return;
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
$('create').onclick = () => { if (named()) enter([...crypto.getRandomValues(new Uint8Array(16))].map(n => ABC[n % 32]).join(''), true); };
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
  if (!state.queue.length && state.autoplay) return mixing || startMix();
  if (failed === state.version) { failed = 0; return load(state.version); }
  if (interrupted()) return apply();
  if (!state.playing) $('status').textContent = 'Starting…';
  command({ type: state.playing ? 'pause' : 'play' });
};
$('seek').oninput = () => { seeking = true; $('now').textContent = fmt(+$('seek').value); };
$('seek').onchange = () => { seeking = false; command({ type: 'seek', position: +$('seek').value }); };
async function upload(f, queue) {
  if (f.size > 25 * 1024 * 1024) { alert(f.name + ' is over 25 MB.'); return false; }
  const meta = await seal({ name: f.name.slice(-120) }, 'song');
  const body = await lock(await f.arrayBuffer(), 'file');
  const res = await fetch(api('track', '&meta=' + meta + (queue ? '&queue=1' : '')), { method: 'POST', body }).catch(() => null);
  if (!res?.ok) $('searchNote').textContent = res?.status === 413 ? 'The queue is full. Remove a song first.' : 'Upload failed. Please try again.';
  return !!res?.ok;
}
async function uploadAll(e, queue) {
  const list = [...e.target.files]; e.target.value = '';
  for (const [n, f] of list.entries()) {
    $('searchNote').textContent = `Sending song ${n + 1} of ${list.length}…`;
    if (!await upload(f, queue)) return;
  }
  $('searchNote').textContent = '';
}
$('file').onchange = e => uploadAll(e, false);
$('fileQueue').onchange = e => uploadAll(e, true);
$('prev').onclick = previous;
$('next').onclick = () => step('next');
$('autoplay').onchange = e => command({ type: 'autoplay', on: e.target.checked });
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
  if (id !== glowing) { glowing = id; $('glow').style.backgroundImage = id ? `url(https://i.ytimg.com/vi/${id}/mqdefault.jpg), conic-gradient(var(--accent), var(--accent2), var(--accent))` : ''; }
  $('screen').classList.toggle('playing', !!state.playing);
  $('app').classList.toggle('video', !!id);
}
let skipTo = null, skipTimer;
const skip = by => {
  if (!ready()) return;
  skipTo = Math.max(0, Math.min(length(), (skipTo ?? position()) + by));
  $('seek').value = skipTo; $('now').textContent = fmt(skipTo);
  clearTimeout(skipTimer);
  skipTimer = setTimeout(async () => {
    const to = skipTo;
    await command({ type: 'seek', position: to }).catch(() => {});
    setTimeout(() => { if (skipTo === to) skipTo = null; }, 400);
  }, 250);
};
$('back').onclick = () => skip(-10);
$('forward').onclick = () => skip(10);
$('sendLink').onclick = async () => {
  const found = $('linkInput').value.match(/https:\/\/\S+/);
  const link = found && musicLink(found[0]);
  const res = link && await command({ type: 'link', box: await seal(link, 'link') }).catch(() => null);
  if (res?.ok) $('linkInput').value = ''; else alert('Paste a link from Spotify, Apple Music, YouTube, SoundCloud, JioSaavn or Gaana.');
};

// Background scenes: Mount Fuji, roses, mountains, and the sun over the sea
const canvas = $('sky'), g = canvas.getContext('2d');
const skies = {
  fuji: {},
  roses: {},
  sunrise: { sky: ['#3f5b96', '#9db7df', '#ffd3b0', '#fff0c2'], sun: '#fff3b8', sea: ['#7fb3c8', '#1f5a7a'], sand: '#d9b98c' },
  moon: { sky: ['#050a1f', '#101c44', '#2a3b6e', '#56689b'], sun: '#f4f1dd' },
  sunset: { sky: ['#231c4a', '#6b3a78', '#e96a5c', '#ffb261'], sun: '#ffd27a', sea: ['#a5526a', '#1c2352'], sand: '#8a5f58' }
};
let w, h, mode, last = 0, fujiView = null;
const touch = matchMedia('(pointer: coarse)').matches;
mode = 'roses';
try { const saved = localStorage.getItem('look'); if (Object.keys(skies).includes(saved)) mode = saved; } catch {}
const still = matchMedia('(prefers-reduced-motion: reduce)').matches;
function resize() {
  // Phones draw fewer pixels: easier on the battery and hard to tell apart behind the panels
  const d = Math.min(devicePixelRatio || 1, touch ? 1 : 1.5);
  const nw = innerWidth, nh = innerHeight, cw = Math.round(nw * d), ch = Math.round(nh * d);
  if (cw === canvas.width && ch === canvas.height) return;
  w = nw; h = nh; canvas.width = cw; canvas.height = ch; g.setTransform(d, 0, 0, d, 0, 0);
  fujiView = null;
  paint(performance.now());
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
// White, Blue and Red colour the whole app, including the falling roses
const looks = {
  white: { sky: ['#fffdfa', '#f8f5f0', '#f0ebe4', '#e6e0d8'], petal: ['#f7f3ee', '#d5cbc0', '#a99d91'], bloom: ['#b4a89c', '#cbc1b6', '#ded6cc', '#beb3a7'], bar: '#f8f5f0' },
  blue: { sky: ['#050b1d', '#0a1634', '#132650', '#1d3669'], petal: ['#d3e4ff', '#7ea6ea', '#35549a'], bloom: ['#2f4f95', '#4d74c4', '#8fb3f0', '#3d62ad'], bar: '#0a1634' },
  red: { sky: ['#1c0509', '#2f0a12', '#47101c', '#5c1a26'], petal: ['#e4a0a4', '#b4434f', '#641020'], bloom: ['#6d1422', '#97283a', '#bc5761', '#811b2c'], bar: '#2f0a12' }
};
let ui = 'red', petal, bloom;
try { const saved = localStorage.getItem('ui'); if (looks[saved]) ui = saved; } catch {}
function paintSprites() {
  const c = looks[ui];
  petal = sprite(x => {
  const f = x.createLinearGradient(-20, -26, 16, 30); c.petal.forEach((colour, i) => f.addColorStop(i / 2, colour));
  x.fillStyle = f; x.beginPath(); x.moveTo(0, 32); x.bezierCurveTo(-34, 10, -28, -30, -4, -24); x.bezierCurveTo(8, -34, 34, -18, 26, 4); x.bezierCurveTo(22, 18, 10, 24, 0, 32); x.fill();
});
bloom = sprite(x => {
  for (let i = 0; i < 16; i++) {
    const r = 36 - i * 2.1, a = i * 2.4;
    x.fillStyle = c.bloom[i % 4];
    x.beginPath(); x.ellipse(Math.cos(a) * (16 - i), Math.sin(a) * (16 - i), r * 0.62, r * 0.46, a + 1.57, 0, Math.PI * 2); x.fill();
    x.strokeStyle = c.petal[0] + '55'; x.stroke();
  }
});
}
paintSprites();
const fallers = Array.from({ length: 34 }, (_, i) => ({ x: (i * 0.7548777) % 1, y: (i * 0.5698403) % 1, size: i % 6 ? 16 + (i % 5) * 5 : 40 + (i % 4) * 5, speed: 22 + (i % 7) * 7, spin: (i % 2 ? 1 : -1) * (0.3 + (i % 3) * 0.2), bloom: i % 6 === 0 }));
function roses(t) {
  const s = still ? 0 : t / 1000;
  g.fillStyle = fill(looks[ui].sky, 0, h); g.fillRect(0, 0, w, h);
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
// Mount Fuji over a lake, with cherry blossom. The still parts are drawn once and reused, so it stays light.
const sakura = sprite(x => {
  x.fillStyle = '#ffc4d6'; x.beginPath(); x.moveTo(0, 26); x.bezierCurveTo(-30, 8, -24, -28, -7, -26); x.lineTo(0, -15); x.lineTo(7, -26); x.bezierCurveTo(24, -28, 30, 8, 0, 26); x.fill();
});
function blossom(c, x, y, r) {
  c.fillStyle = '#ffb7cd';
  for (let i = 0; i < 5; i++) { const a = i * Math.PI * 0.4 - 1.57; c.beginPath(); c.ellipse(x + Math.cos(a) * r * 0.62, y + Math.sin(a) * r * 0.62, r * 0.58, r * 0.4, a, 0, Math.PI * 2); c.fill(); }
  c.fillStyle = '#c94f77'; c.beginPath(); c.arc(x, y, r * 0.24, 0, Math.PI * 2); c.fill();
}
function buildFuji() {
  const view = document.createElement('canvas'); view.width = canvas.width; view.height = canvas.height;
  const c = view.getContext('2d'); c.scale(canvas.width / w, canvas.height / h);
  const grad = (stops, y0, y1) => { const f = c.createLinearGradient(0, y0, 0, y1); stops.forEach((s, i) => f.addColorStop(i / (stops.length - 1), s)); return f; };
  const shore = h * 0.66, cx = w * 0.5, half = Math.max(w * 0.62, h * 0.34), peak = h * 0.24, tall = shore - peak, top = half * 0.13;
  c.fillStyle = grad(['#27306a', '#6a5a9c', '#d98aa6', '#ffd2b8'], 0, shore); c.fillRect(0, 0, w, shore);
  const sx = w * 0.78, sy = h * 0.2, sr = Math.min(w, 460) * 0.085;
  const glow = c.createRadialGradient(sx, sy, sr * 0.7, sx, sy, sr * 3.5); glow.addColorStop(0, '#ffe3c899'); glow.addColorStop(1, '#ffe3c800');
  c.fillStyle = glow; c.fillRect(0, 0, w, shore);
  c.fillStyle = '#ffe9d2'; c.beginPath(); c.arc(sx, sy, sr, 0, Math.PI * 2); c.fill();
  const cone = () => {
    c.beginPath(); c.moveTo(cx - half, shore);
    c.bezierCurveTo(cx - half * 0.55, shore - tall * 0.22, cx - top * 2, peak + tall * 0.3, cx - top, peak);
    c.lineTo(cx - top * 0.45, peak + tall * 0.018); c.lineTo(cx, peak + tall * 0.004); c.lineTo(cx + top * 0.5, peak + tall * 0.022); c.lineTo(cx + top, peak + tall * 0.006);
    c.bezierCurveTo(cx + top * 2, peak + tall * 0.3, cx + half * 0.55, shore - tall * 0.22, cx + half, shore);
    c.closePath();
  };
  cone(); c.fillStyle = grad(['#3b3f7c', '#4d4c86', '#8a6d97'], peak, shore); c.fill();
  c.save(); cone(); c.clip(); // the snow cap, with its long ragged fingers
  c.beginPath(); c.moveTo(cx - half, peak - 10); c.lineTo(cx + half, peak - 10);
  const edge = [0.3, 0.46, 0.27, 0.4, 0.23, 0.5, 0.29, 0.38, 0.25, 0.43, 0.28];
  for (let i = edge.length - 1; i >= 0; i--) c.lineTo(cx + (i / (edge.length - 1) - 0.5) * top * 7, peak + tall * edge[i]);
  c.closePath(); c.fillStyle = grad(['#ffffff', '#f3e6f2'], peak, peak + tall * 0.5); c.fill();
  c.fillStyle = '#2a2a6022'; c.fillRect(cx, peak - 10, half, tall + 10); c.restore();
  c.fillStyle = grad(['#b98aae', '#55518c', '#1b214b'], shore, h); c.fillRect(0, shore, w, h - shore);
  c.save(); c.translate(0, shore * 1.6); c.scale(1, -0.6); c.globalAlpha = 0.28; cone(); c.fillStyle = '#2b2f66'; c.fill(); c.restore(); // reflection
  c.fillStyle = '#242a55'; c.beginPath(); c.moveTo(0, shore); // far tree line
  for (let x = 0; x <= w + 10; x += 10) c.lineTo(x, shore - 5 - Math.abs(Math.sin(x / 23)) * 9 - Math.sin(x / 91) * 4);
  c.lineTo(w, shore + 3); c.lineTo(0, shore + 3); c.fill();
  const reach = Math.min(w * 0.55, 380); // a blossom branch from the top left
  c.strokeStyle = '#33203a'; c.lineCap = 'round';
  [[7, 0, h * 0.08, 0.4, 0.1, 0.8, 0.155], [4, 0.33, 0.102, 0.45, 0.16, 0.56, 0.2], [3, 0.55, 0.128, 0.7, 0.09, 0.92, 0.085]].forEach(([width, ax, ay, mx, my, bx, by], n) => {
    const y0 = n ? h * ay : ay;
    c.lineWidth = width; c.beginPath(); c.moveTo(ax * reach - 4, y0); c.quadraticCurveTo(mx * reach, h * my, bx * reach, h * by); c.stroke();
    for (let i = 1; i <= 9; i++) {
      const u = i / 9, k = 1 - u, x = k * k * (ax * reach) + 2 * k * u * mx * reach + u * u * bx * reach, y = k * k * y0 + 2 * k * u * h * my + u * u * h * by;
      blossom(c, x + Math.sin(i * 5 + n) * 11, y + Math.cos(i * 3 + n) * 10, 7 + ((i + n) % 3) * 2.5);
    }
  });
  return view;
}
function fuji(t) {
  const s = still ? 0 : t / 1000, shore = h * 0.66;
  fujiView ||= buildFuji();
  g.drawImage(fujiView, 0, 0, w, h);
  g.fillStyle = '#ffe3d6';
  for (let i = 0; i < 12; i++) { // ripples of light on the lake
    g.globalAlpha = 0.22 + 0.18 * Math.sin(s * 1.4 + i * 2);
    const width = 26 + (i % 4) * 16;
    g.fillRect((i * 0.381966 * w + Math.sin(s / 3 + i) * 14) % w, shore + 10 + i * i * 1.6 + i * 6, width, 1.6);
  }
  g.globalAlpha = 0.16; g.fillStyle = '#fff';
  for (let i = 0; i < 3; i++) { // thin drifting cloud
    g.beginPath(); g.ellipse(((s * (5 + i * 2) + i * w * 0.45) % (w + 320)) - 160, h * (0.37 + i * 0.075), 130 - i * 18, 9, 0, 0, Math.PI * 2); g.fill();
  }
  g.globalAlpha = 0.9;
  for (let i = 0; i < 18; i++) { // falling petals
    const p = fallers[i], size = 10 + (i % 4) * 3;
    g.save();
    g.translate((p.x * w + s * 12 + Math.sin(s * 0.8 + i) * 20) % (w + 20) - 10, ((p.y * (h + 40) + s * p.speed * 0.8) % (h + 40)) - 20);
    g.rotate(s * p.spin + i); g.scale(1, 0.55 + Math.abs(Math.sin(s + i)) * 0.45);
    g.drawImage(sakura, -size / 2, -size / 2, size, size);
    g.restore();
  }
  g.globalAlpha = 1;
}
function paint(t) {
  if (mode === 'fuji') return fuji(t);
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
  if (t - last > (touch ? 66 : 40)) { last = t; paint(t); } // 15 frames a second on phones is plenty, and saves battery
  requestAnimationFrame(animate);
}
const themes = ['sunrise', 'sunset', 'moon', 'roses', 'fuji'];
const label = () => { document.body.dataset.theme = mode; $('timeOfDay').textContent = { fuji: 'Fuji', sunrise: 'Sunrise', sunset: 'Sunset', moon: 'Moonlit', roses: 'Roses' }[mode]; };
$('timeOfDay').onclick = () => { mode = themes[(themes.indexOf(mode) + 1) % themes.length]; label(); paint(performance.now()); try { localStorage.setItem('look', mode); } catch {} };
function useTheme(name) {
  ui = name;
  document.documentElement.dataset.ui = ui;
  document.querySelector('meta[name=theme-color]').content = looks[ui].bar;
  for (const b of document.querySelectorAll('[data-theme-pick]')) b.setAttribute('aria-pressed', String(b.dataset.themePick === ui));
  paintSprites(); if (w) paint(performance.now());
  try { localStorage.setItem('ui', ui); } catch {}
}
for (const b of document.querySelectorAll('[data-theme-pick]')) b.onclick = () => useTheme(b.dataset.themePick);
useTheme(ui);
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
  remove.onclick = () => { actions.hidden = true; const id = n.m.id; ask('Delete message?', () => command({ type: 'delete', id }), () => hide([id])); };
  nodes.set(key, n);
  return n;
}
function renderChat() {
  const stick = atBottom();
  const list = [...(state?.chat || []), ...pending];
  const lastMine = [...(state?.chat || [])].reverse().find(m => m.pid === pid && !m.ai);
  const keys = new Set();
  list.forEach((m, i) => {
    const mine = !m.ai && (!m.id || m.pid === pid), key = (mine || m.ai) && m.k ? m.k : 'm' + m.id;
    keys.add(key);
    const n = bubble(key);
    n.m = m;
    n.wrap.className = mine ? 'line mine' : m.ai ? 'line ai' : 'line';
    n.from.hidden = mine; n.from.textContent = m.name || '';
    n.quote.hidden = !m.reply;
    if (m.reply) n.quote.textContent = `${who(m.reply.pid, m.reply.name)}: ${m.reply.text}`;
    n.text.textContent = m.text;
    const read = m.id && m.to.length > 0 && m.to.every(p => m.seen.includes(p));
    const time = new Date(m.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    n.meta.textContent = time + (!mine ? '' : m.failed ? ' · Not sent, tap to retry' : !m.id ? ' 🕓' : read ? ' ✓✓' : ' ✓');
    n.meta.classList.toggle('read', !!read);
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
  if (!chat.length) unread = 0;
  $('clearChat').disabled = !chat.length;
  renderChat(); badge(); markSeen();
}
$('clearChat').onclick = () => ask('Clear the whole chat?', () => command({ type: 'clearchat' }), () => hide((state?.chat || []).map(m => m.id)));

// "Delete for me" only hides the message on this device
let hidden = null;
function gone() {
  if (!hidden) try { hidden = new Set(JSON.parse(localStorage.getItem('gone:' + room) || '[]')); } catch { hidden = new Set(); }
  return hidden;
}
function hide(ids) {
  for (const id of ids) gone().add(id);
  try { localStorage.setItem('gone:' + room, JSON.stringify([...gone()].slice(-200))); } catch {}
  state.chat = (state.chat || []).filter(m => !gone().has(m.id));
  drawChat(state.chat);
}
function ask(title, everyone, me) {
  $('askTitle').textContent = title;
  $('forAll').onclick = () => { $('ask').close(); everyone(); };
  $('forMe').onclick = () => { $('ask').close(); me(); };
  $('ask').showModal();
}
$('askCancel').onclick = () => $('ask').close();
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
  $('chatSub').textContent = thinking ? 'Gemini is thinking\u2026' : names.length ? `${names.join(', ')} ${names.length > 1 ? 'are' : 'is'} typing…` : others.join(', ') || 'Waiting for others…';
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
    const sealedText = await seal({ t: m.text, n: myName, k: m.k, ai: m.ai }, 'chat');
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
  const question = text.match(/^@(?:ai|gemini)\b[\s,:]*([\s\S]+)/i)?.[1];
  if (question) askAI(question);
  input.focus();
};

// "@ai …" asks Gemini. The answer comes back to this phone, which encrypts it and posts it for everyone.
let thinking = false;
function aiNote(text) {
  $('aiNote').textContent = text; $('aiNote').hidden = !text;
  clearTimeout(aiNote.timer); if (text) aiNote.timer = setTimeout(() => aiNote(''), 8000);
}
async function askAI(question) {
  try { if (!localStorage.getItem('ai-ok')) {
    if (!confirm('Your @ai question is sent to Google Gemini and is not end-to-end encrypted. Google may use it to improve its products, so keep it free of private details. You must be 18 or older.\n\nContinue?')) return;
    localStorage.setItem('ai-ok', '1');
  } } catch {}
  thinking = true; aiNote(''); drawTyping();
  const res = await command({ type: 'ai', q: question }).catch(() => null);
  const out = await res?.json().catch(() => null);
  thinking = false; drawTyping();
  if (!out?.text) return aiNote(out?.error || "Gemini couldn't answer. Try again.");
  const m = { k: Math.random().toString(36).slice(2), pid, text: out.text, ai: true, name: '\u2726 Gemini', at: Date.now(), replyTo: 0 };
  pending.push(m); deliver(m); toBottom();
}

// YouTube search and links
const videoId = text => text.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:\S*&)?v=|shorts\/|embed\/|live\/))([\w-]{11})/)?.[1];
async function pick(youtube, title, by = '', queue = false) {
  const box = await seal({ youtube, name: String(title).slice(0, 120), by: String(by).slice(0, 80) }, 'song');
  const res = await command({ type: 'song', box, queue }).catch(() => null);
  if (!res?.ok) return void ($('searchNote').textContent = res?.status === 413 ? 'The queue is full. Remove a song first.' : "Couldn't add it. Try again.");
  if (queue) return void ($('searchNote').textContent = 'Added to the queue.');
  $('results').replaceChildren(); $('q').value = ''; $('searchNote').textContent = '';
  searching(false);
}
// While searching, the search box and results get the screen, so the keyboard doesn't cover what you type
function searching(on) {
  const app = $('app');
  if (app.classList.contains('searching') === on) return;
  app.classList.toggle('searching', on);
  app.classList.toggle('chatting', on); // same roomy layout as the chat
  if (!on) $('q').blur();
  fit();
}
$('q').onfocus = () => searching(true);
$('searchDone').onclick = () => searching(false);
let drawnQueue = '';
function drawQueue() {
  $('autoplay').checked = state.autoplay;
  const sign = state.version + state.queue.map(x => x.qid + ':' + x.name).join('|');
  if (sign === drawnQueue) return;
  drawnQueue = sign;
  $('queueEmpty').hidden = state.queue.length > 0;
  $('queue').replaceChildren(...state.queue.map(item => {
    const li = el('li', item.qid === state.version ? 'now' : ''), play = el('button', 'title', item.name || 'Song'), remove = el('button', 'remove', '\u2715');
    play.type = remove.type = 'button'; remove.setAttribute('aria-label', 'Remove from queue');
    play.onclick = () => step(item.qid);
    remove.onclick = () => command({ type: 'remove', qid: item.qid });
    li.append(play, item.qid === state.version ? el('span', 'tag', 'Now') : remove);
    return li;
  }));
}
$('searchForm').onsubmit = async e => {
  e.preventDefault();
  const q = $('q').value.trim();
  if (!q) return;
  if (videoId(q)) return pick(videoId(q), 'YouTube video');
  $('q').blur(); // put the keyboard away to show the results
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
      row.onclick = () => pick(v.id, v.title, v.channel);
      const line = el('div', 'found'), add = el('button', 'addq', '+ Queue');
      add.type = 'button'; add.onclick = () => pick(v.id, v.title, v.channel, true);
      line.append(row, add);
      return line;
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
  clearTimeout(p.retry); p.pc.close(); p.out.srcObject = null; peers.delete(id);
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
  pc.onconnectionstatechange = () => {
    drawVoice(); clearTimeout(p.retry);
    if (['failed', 'disconnected'].includes(pc.connectionState)) p.retry = setTimeout(() => { if (peers.get(id) === p) redial(id); }, 5000);
  };
  return p;
}
async function onSignal(from, data) {
  if (!mic) return;
  if (data.restart) { drop(from); return syncVoice(); }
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
// Keeping a call alive when the app goes to the background. Phones can pause the microphone or cut the
// connection (iPhone especially), so it is repaired as soon as the phone lets us run again.
let awake = null, healing = false;
async function stayAwake() {
  if (!mic) { awake?.release().catch(() => {}); awake = null; return; }
  if (document.hidden || (awake && !awake.released)) return;
  try { awake = await navigator.wakeLock?.request('screen'); } catch {}
  if (!mic) stayAwake();
}
function redial(id) { // start that one connection again; the side with the lower id always makes the offer
  drop(id);
  if (pid > id) signal(id, { restart: true });
  syncVoice();
}
const micOptions = { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } };
function watchMic() { for (const t of mic.getAudioTracks()) t.onended = () => { if (!document.hidden) healCall(); }; }
async function healCall() {
  if (!mic || healing || document.hidden) return;
  healing = true;
  stayAwake();
  const old = mic.getAudioTracks()[0];
  if (old.readyState === 'ended') {
    try {
      const fresh = await navigator.mediaDevices.getUserMedia(micOptions);
      if (!mic) fresh.getTracks().forEach(t => t.stop());
      else {
        fresh.getAudioTracks()[0].enabled = old.enabled;
        for (const p of peers.values()) for (const s of p.pc.getSenders()) await s.replaceTrack(fresh.getAudioTracks()[0]).catch(() => {});
        mic = fresh; watchMic();
      }
    } catch { $('voiceNote').textContent = 'Your phone stopped the microphone. Leave the call and join again.'; }
  }
  for (const [id, p] of [...peers]) {
    if (['failed', 'disconnected', 'closed'].includes(p.pc.connectionState)) redial(id);
    else p.out.play().catch(() => {});
  }
  healing = false;
}
document.addEventListener('visibilitychange', healCall);
addEventListener('pageshow', healCall);

// The microphone hears this phone's speaker and sends the song back to the others as an echo,
// so the music is turned down while you're talking. Mute your mic to get full volume back.
let ducked = false;
function duck() {
  const on = !!mic?.getAudioTracks()[0]?.enabled;
  audio.volume = on ? 0.2 : 1;
  if ((on || ducked) && ytReady && yt.setVolume) { yt.setVolume(on ? 20 : 100); ducked = on; }
}
function syncVoice() {
  duck(); stayAwake();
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
    mic = await navigator.mediaDevices.getUserMedia(micOptions); watchMic();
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
  duck();
};

// Tabs
function show(name) {
  $('app').classList.remove('searching');
  for (const other of ['music', 'chat', 'game', 'more']) {
    $('panel-' + other).hidden = other !== name;
    $('tab-' + other).setAttribute('aria-selected', String(other === name));
  }
  $('app').classList.toggle('chatting', name === 'chat' || name === 'game'); // both get the whole screen on phones
  if (name === 'chat') { unread = 0; badge(); drawTyping(); toBottom(); markSeen(); }
  else input.blur();
}
for (const name of ['music', 'chat', 'game', 'more']) $('tab-' + name).onclick = () => show(name);
$('chatBack').onclick = $('gameBack').onclick = () => show('music');
$('leave').onclick = async () => {
  es?.close();
  await command({ type: 'leave' }).catch(() => {});
  location.href = '/';
};

// ---- Color Clash ----
let myHand = { cards: [], drawn: '' }, drawnGame = '', picking = '';
const COLOURS = { r: 'Red', y: 'Gold', g: 'Green', b: 'Blue' }, SHAPES = { r: '\u25CF', y: '\u25B2', g: '\u25A0', b: '\u25C6', w: '\u2726' };
const FACES = { S: '\u2298', R: '\u21C4', D: '+2', W: '\u2726', F: '+4' }, WORDS = { S: 'skip', R: 'turn around', D: 'draw two', W: 'wild', F: 'wild draw four' };
// Our own artwork for the action cards
const icon = body => `<svg viewBox="0 0 48 48" aria-hidden="true">${body}</svg>`;
const ART = {
  S: icon('<g fill="none" stroke="currentColor" stroke-width="6" stroke-linecap="round"><circle cx="24" cy="24" r="17"/><path d="M12 36 36 12"/></g>'),
  R: icon('<g fill="none" stroke="currentColor" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 17h28M29 8l9 9-9 9M39 33H11M19 24l-9 9 9 9"/></g>'),
  W: icon(['#d63a55', '#f0a81c', '#1f9a6a', '#3569cc'].map((c, i) => `<path fill="${c}" transform="rotate(${i * 90} 24 24)" d="M24 24C13 19 13 6 20 3l4 5 4-5c7 3 7 16-4 21Z"/>`).join('') + '<circle cx="24" cy="24" r="4" fill="#fff"/>')
};
function card(code, tag = 'div') {
  const c = el(tag, 'card c-' + code[0]), face = FACES[code[1]] || code[1];
  const corner = () => { const i = el('i', '', face); i.append(el('small', '', SHAPES[code[0]])); return i; };
  const gem = el('span', 'gem'), middle = el('b', face.length > 1 ? 'two' : '69'.includes(face) ? 'line6' : '', face);
  if (ART[code[1]]) middle.innerHTML = ART[code[1]]; // fixed drawings above, never anything typed by a person
  gem.append(middle);
  c.append(corner(), gem, corner());
  c.setAttribute('aria-label', (COLOURS[code[0]] || '') + ' ' + (WORDS[code[1]] || code[1]));
  return c;
}
const move = body => command(body).catch(() => null);
function drawGame() {
  const g = state.game, seat = p => state.people.find(x => x.pid === p)?.name || 'Player';
  const mine = !!g && g.players.some(p => p.pid === pid), myTurn = mine && !g.winner && g.turn === pid;
  $('turnDot').hidden = !myTurn;
  const sign = JSON.stringify([g, myHand, state.people, picking]);
  if (sign === drawnGame) return;
  drawnGame = sign;
  if (!myTurn) picking = '';
  $('gameStart').hidden = !!g && !g.winner;
  $('gameStart').disabled = state.members < 2;
  $('gameStart').textContent = state.members < 2 ? 'Invite a friend to play' : g ? 'Play again' : 'Deal the cards';
  $('table').hidden = !g;
  $('gameEnd').hidden = !mine || !!g.winner;
  $('gameSay').textContent = !g ? 'Match the colour or the number. First to play every card wins.'
    : g.winner ? (g.winner === pid ? 'You win! \uD83C\uDF89' : seat(g.winner) + ' wins!')
    : !mine ? 'A game is on. You can join the next one.'
    : myTurn ? (picking ? 'Pick a colour' : myHand.drawn ? 'Play the card you drew, or pass' : 'Your turn') : seat(g.turn) + "'s turn";
  $('pickColour').hidden = !picking;
  $('gamePass').hidden = !myTurn || !myHand.drawn;
  $('hand').replaceChildren();
  if (!g) return;
  $('rivals').replaceChildren(...g.players.map(p => el('span', p.pid === g.turn && !g.winner ? 'on' : '', `${p.pid === pid ? 'You' : seat(p.pid)} \u00B7 ${p.cards}${p.cards === 1 ? ' card!' : ''}`)));
  $('pile').replaceChildren(card(g.top));
  $('colourNow').textContent = SHAPES[g.colour] + ' ' + COLOURS[g.colour];
  $('colourNow').className = 'c-' + g.colour;
  $('deck').disabled = !myTurn || !!myHand.drawn;
  if (g.winner) return;
  const order = c => 'rygbw'.indexOf(c[0]) * 100 + c.charCodeAt(1);
  for (const code of [...myHand.cards].sort((a, b) => order(a) - order(b))) {
    const c = card(code, 'button');
    c.type = 'button';
    c.disabled = !myTurn || !(code[0] === 'w' || code[0] === g.colour || code[1] === g.top[1]) || (!!myHand.drawn && code !== myHand.drawn);
    c.onclick = () => {
      if (code[0] !== 'w') return move({ type: 'playcard', card: code });
      picking = code; drawGame();
    };
    $('hand').append(c);
  }
}
$('gameStart').onclick = () => move({ type: 'deal' });
$('deck').onclick = () => move({ type: 'drawcard' });
$('gamePass').onclick = () => move({ type: 'passturn' });
$('gameEnd').onclick = () => { if (confirm('End this game for everyone?')) move({ type: 'endgame' }); };
for (const b of $('pickColour').querySelectorAll('button')) b.onclick = () => { const code = picking; picking = ''; move({ type: 'playcard', card: code, colour: b.dataset.colour }); drawGame(); };

// Fit exactly into what is visible, also when the phone keyboard is open
function fit() {
  const stick = atBottom();
  const height = window.visualViewport?.height || innerHeight;
  document.documentElement.style.setProperty('--h', height + 'px');
  $('app').classList.toggle('short', height < 520 && !$('app').classList.contains('searching')); // the keyboard is open
  window.scrollTo(0, 0);
  if (stick) toBottom();
}
window.visualViewport?.addEventListener('resize', fit);
window.visualViewport?.addEventListener('scroll', () => window.scrollTo(0, 0));
addEventListener('resize', fit); fit();
