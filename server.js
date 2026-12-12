// Rádio a Dois — servidor
// Roda um Chromium escondido com o YouTube Music, captura só o som e manda
// pros ouvintes como uma rádio (MP3). O site no GitHub Pages controla tudo
// por WebSocket: pesquisa, início, álbuns/artistas, fila, tocar/pausar/pular.

import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { chromium } from 'playwright';

const PORT = +(process.env.PORT || 8080);
const PASSWORD = process.env.RADIO_SENHA || '';
const PROFILE_DIR = process.env.PROFILE_DIR || path.resolve('perfil-chrome');
const EXT_DIR = process.env.EXT_DIR || path.resolve('extensoes/ublock');
const PULSE_SOURCE = process.env.PULSE_SOURCE || 'radio.monitor';
const BITRATE = process.env.BITRATE || '128k';
const AUTO_PAUSE_SEG = +(process.env.AUTO_PAUSE_SEG || 90);
const YTM = 'https://music.youtube.com/';

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (!PASSWORD) log('AVISO: RADIO_SENHA vazia — qualquer um com o endereço pode usar.');

/* ------------------------------------------------------------------ */
/* Áudio: PulseAudio (monitor do sink "radio") -> ffmpeg -> MP3        */
/* ------------------------------------------------------------------ */
const listeners = new Set();
let ffmpeg = null;

function startFfmpeg() {
  ffmpeg = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-fflags', 'nobuffer',
    '-f', 'pulse', '-fragment_size', '4096', '-i', PULSE_SOURCE,
    '-ac', '2', '-ar', '44100',
    '-c:a', 'libmp3lame', '-b:a', BITRATE,
    '-flush_packets', '1',
    '-f', 'mp3', 'pipe:1'
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  ffmpeg.stdout.on('data', chunk => {
    for (const res of listeners) {
      if (res.writableLength > 512 * 1024) { res.destroy(); listeners.delete(res); continue; } // ouvinte travado
      res.write(chunk);
    }
  });
  ffmpeg.stderr.on('data', d => log('[ffmpeg]', d.toString().trim()));
  ffmpeg.on('exit', code => { log('ffmpeg saiu', code, '— reiniciando'); setTimeout(startFfmpeg, 2000); });
}

/* ------------------------------------------------------------------ */
/* Navegador                                                           */
/* ------------------------------------------------------------------ */
let context, player, browse;
let browseChain = Promise.resolve();
const runBrowse = fn => (browseChain = browseChain.then(fn, fn));

async function startBrowser() {
  const args = [
    '--autoplay-policy=no-user-gesture-required',
    '--no-first-run', '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=Translate,MediaRouter',
    '--window-size=1280,900',
    '--lang=pt-BR',
    '--disable-blink-features=AutomationControlled'
  ];
  if (process.env.PROXY) { args.push(`--proxy-server=${process.env.PROXY}`); log('Usando proxy:', process.env.PROXY); }
  if (process.env.ADBLOCK === '1' && fs.existsSync(path.join(EXT_DIR, 'manifest.json'))) {
    args.push(`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`);
    log('Extensão carregada:', EXT_DIR);
  }
  context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    viewport: { width: 1280, height: 900 },
    locale: 'pt-BR',
    args,
    ignoreDefaultArgs: ['--mute-audio', '--disable-extensions', '--enable-automation'],
  });
  context.on('close', () => { log('Navegador fechou — saindo pra reiniciar'); process.exit(1); });

  player = context.pages()[0] || await context.newPage();
  browse = await context.newPage();
  await gotoSafe(player, YTM);
  await gotoSafe(browse, YTM);
  await player.bringToFront();
  log('YouTube Music aberto.');
}

async function gotoSafe(page, url) {
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  } catch (e) { log('goto falhou', url, e.message); }
  await handleConsent(page);
}

// Tela de cookies/consentimento do Google (aparece em algumas regiões)
async function handleConsent(page) {
  try {
    if (!/consent\./.test(page.url())) return;
    const btn = page.locator('button').filter({ hasText: /rejeitar tudo|reject all|aceitar tudo|accept all/i }).first();
    await btn.click({ timeout: 5000 });
    await page.waitForURL(/music\.youtube\.com/, { timeout: 15000 });
  } catch {}
}

/* ------------------------------------------------------------------ */
/* Estado do player (lido da página a cada segundo)                    */
/* ------------------------------------------------------------------ */
let state = { title: '', artist: '', album: '', art: '', paused: true, t: 0, dur: 0, ad: false, repeat: '', shuffle: false, videoId: '', listeners: 0, at: Date.now() };
let queue = [], queueKey = '';
let lastListenerAt = Date.now(), autoPaused = false;

function readPlayerInPage() {
  const v = document.querySelector('video');
  const md = navigator.mediaSession && navigator.mediaSession.metadata;
  const bar = document.querySelector('ytmusic-player-bar');
  const art = md && md.artwork && md.artwork.length ? md.artwork[md.artwork.length - 1].src : '';
  const ad = !!document.querySelector('.ad-showing, .ad-interrupting');
  let videoId = '';
  try { videoId = new URL(location.href).searchParams.get('v') || ''; } catch {}
  const items = [...document.querySelectorAll('ytmusic-player-queue #contents > ytmusic-player-queue-item, ytmusic-player-queue #contents > ytmusic-playlist-panel-video-wrapper-renderer ytmusic-player-queue-item, ytmusic-player-queue-item')];
  const seen = new Set(), q = [];
  for (const it of items) {
    if (seen.has(it)) continue; seen.add(it);
    const title = (it.querySelector('.song-title') || {}).textContent || '';
    const by = (it.querySelector('.byline') || {}).textContent || '';
    const dur = (it.querySelector('.duration') || {}).textContent || '';
    const img = it.querySelector('img');
    let thumb = img && /^http/.test(img.src) ? img.src : '';
    if (!thumb) {
      try {
        const d = it.data || (it.__data && it.__data.data);
        const th = d && d.thumbnail && d.thumbnail.thumbnails;
        if (th && th.length) thumb = th[th.length - 1].url;
      } catch {}
    }
    const st = it.getAttribute('play-button-state');
    q.push({ title: title.trim(), artist: by.trim(), dur: dur.trim(), thumb, current: it.hasAttribute('selected') || st === 'playing' || st === 'paused' });
    if (q.length >= 60) break;
  }
  return {
    title: md ? md.title : '', artist: md ? md.artist : '', album: md ? md.album : '', art,
    paused: v ? v.paused : true, t: v ? v.currentTime : 0, dur: v && isFinite(v.duration) ? v.duration : 0,
    ad, videoId,
    repeat: bar ? (bar.getAttribute('repeat-mode') || bar.getAttribute('repeat-mode_') || '') : '',
    shuffle: !!document.querySelector('ytmusic-player-bar .shuffle[aria-pressed="true"], ytmusic-player-bar [shuffle-on]'),
    queue: q
  };
}

async function pollPlayer() {
  try {
    const s = await player.evaluate(readPlayerInPage);
    const q = s.queue; delete s.queue;
    state = { ...state, ...s, listeners: listeners.size, at: Date.now() };
    const key = JSON.stringify(q.map(x => [x.title, x.artist, x.current]));
    if (key !== queueKey) { queueKey = key; queue = q; broadcast({ type: 'queue', items: queue }); }
    broadcast({ type: 'state', s: state });
    if (s.ad) await handleAd();
    await dismissDialogs();
  } catch (e) {
    if (!/Execution context was destroyed|navigation/i.test(e.message)) log('poll:', e.message);
  }
}

// Anúncio: silencia e tenta pular
let adMuted = false;
async function handleAd() {
  try {
    await player.evaluate(() => {
      const v = document.querySelector('video'); if (v) v.muted = true;
      const b = document.querySelector('.ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-skip-ad-button, button[class*="skip"]');
      if (b) b.click();
    });
    adMuted = true;
  } catch {}
}
setInterval(async () => {
  if (adMuted && !state.ad) {
    adMuted = false;
    try { await player.evaluate(() => { const v = document.querySelector('video'); if (v) v.muted = false; }); } catch {}
  }
}, 1000);

// "Você ainda está aí?" e outros diálogos que pausam a música
async function dismissDialogs() {
  try {
    await player.evaluate(() => {
      const yt = document.querySelector('ytmusic-you-there-renderer');
      if (yt && yt.offsetParent !== null) {
        const b = yt.querySelector('button, yt-button-renderer, tp-yt-paper-button');
        if (b) b.click();
      }
    });
  } catch {}
}

// Simula atividade de vez em quando pra não cair no "ainda está aí?"
setInterval(async () => {
  try { await player.mouse.move(200 + Math.random() * 400, 200 + Math.random() * 300); } catch {}
}, 4 * 60 * 1000);

// Pausa sozinho quando ninguém está ouvindo (economiza e não perde a música)
setInterval(async () => {
  if (listeners.size > 0) { lastListenerAt = Date.now(); return; }
  if (!state.paused && Date.now() - lastListenerAt > AUTO_PAUSE_SEG * 1000) {
    log('Ninguém ouvindo — pausando');
    await cmdPause(); autoPaused = true;
  }
}, 5000);

/* ------------------------------------------------------------------ */
/* Comandos do player                                                  */
/* ------------------------------------------------------------------ */
async function clickFirst(page, selectors) {
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    try { if (await loc.count()) { await loc.click({ timeout: 3000 }); return true; } } catch {}
  }
  return false;
}
async function cmdPlay() {
  await player.evaluate(() => { const p = document.querySelector('#movie_player'); const v = document.querySelector('video'); if (p && p.playVideo) p.playVideo(); else if (v) v.play(); });
}
async function cmdPause() {
  await player.evaluate(() => { const p = document.querySelector('#movie_player'); const v = document.querySelector('video'); if (p && p.pauseVideo) p.pauseVideo(); else if (v) v.pause(); });
}
async function cmdToggle() { state.paused ? await cmdPlay() : await cmdPause(); }
async function cmdNext() {
  if (!await clickFirst(player, ['ytmusic-player-bar .next-button', 'ytmusic-player-bar [aria-label*="Próxima"]', 'ytmusic-player-bar [aria-label*="Next"]']))
    await player.keyboard.press('j');
}
async function cmdPrev() {
  if (!await clickFirst(player, ['ytmusic-player-bar .previous-button', 'ytmusic-player-bar [aria-label*="Anterior"]', 'ytmusic-player-bar [aria-label*="Previous"]']))
    await player.keyboard.press('k');
}
async function cmdSeek(t) {
  await player.evaluate(t => { const p = document.querySelector('#movie_player'); const v = document.querySelector('video'); if (p && p.seekTo) p.seekTo(t, true); else if (v) v.currentTime = t; }, +t || 0);
}
async function cmdShuffle() { await clickFirst(player, ['ytmusic-player-bar .shuffle', 'ytmusic-player-bar [aria-label*="aleatória"]', 'ytmusic-player-bar [aria-label*="Shuffle"]']); }
async function cmdRepeat() { await clickFirst(player, ['ytmusic-player-bar .repeat', 'ytmusic-player-bar [aria-label*="Repetir"]', 'ytmusic-player-bar [aria-label*="Repeat"]']); }

async function cmdQueuePlay(i) {
  const items = player.locator('ytmusic-player-queue-item');
  const n = await items.count();
  if (i < 0 || i >= n) return;
  const it = items.nth(i);
  await it.scrollIntoViewIfNeeded().catch(() => {});
  try { await it.locator('ytmusic-item-thumbnail-overlay-renderer, .thumbnail-overlay, .song-info').first().click({ timeout: 3000 }); }
  catch { await it.click({ timeout: 3000 }).catch(() => {}); }
}

// Só aceita caminhos internos do YouTube Music
function safePath(href) {
  if (typeof href !== 'string') return null;
  href = href.replace(/^https?:\/\/music\.youtube\.com\//, '').replace(/^\//, '');
  if (!/^(watch\?|browse\/|channel\/|playlist\?)/.test(href)) return null;
  if (/[\s"'<>]/.test(href)) return null;
  return href;
}

async function cmdPlayHref(href) {
  const p = safePath(href); if (!p) return;
  let url = YTM + p;
  if (p.startsWith('playlist?')) url = YTM + 'watch?' + p.slice('playlist?'.length);
  await player.bringToFront().catch(() => {});
  await gotoSafe(player, url);
  await player.bringToFront().catch(() => {});
  autoPaused = false;
  // garante que começou a tocar
  for (let i = 0; i < 10; i++) {
    await sleep(800);
    const playing = await player.evaluate(() => { const v = document.querySelector('video'); return v && !v.paused; }).catch(() => false);
    if (playing) break;
    if (i === 4) await cmdPlay().catch(() => {});
  }
}

/* ------------------------------------------------------------------ */
/* Leitura de páginas (início, pesquisa, álbum, playlist, artista)     */
/* ------------------------------------------------------------------ */
function scrapeInPage() {
  const pick = (el, sel) => { const x = el && el.querySelector(sel); return x ? x.textContent.replace(/\s+/g, ' ').trim() : ''; };
  const big = th => (th && th.length ? th[th.length - 1].url : '');
  function deepThumb(o, d = 0) {
    if (!o || typeof o !== 'object' || d > 8) return '';
    if (Array.isArray(o.thumbnails) && o.thumbnails.length && o.thumbnails[0].url) return big(o.thumbnails);
    for (const k in o) { const r = deepThumb(o[k], d + 1); if (r) return r; }
    return '';
  }
  function thumbOf(el) {
    const imgs = el.querySelectorAll('img');
    for (const img of imgs) if (/^https?:/.test(img.src) && !/data:/.test(img.src)) return img.src;
    try { return deepThumb(el.data || (el.__data && el.__data.data)); } catch { return ''; }
  }
  function linkOf(el) {
    const as = [...el.querySelectorAll('a[href]')];
    const href = a => a.getAttribute('href') || '';
    const watch = as.find(a => /watch\?/.test(href(a)));
    const bro = as.find(a => /^(\/)?(browse\/|channel\/|playlist\?)/.test(href(a).replace(/^https?:\/\/music\.youtube\.com/, '')));
    const a = (el.tagName === 'YTMUSIC-TWO-ROW-ITEM-RENDERER' ? (bro || watch) : (watch || bro));
    return a ? href(a).replace(/^https?:\/\/music\.youtube\.com/, '').replace(/^\//, '') : '';
  }
  function item(el) {
    const isRow = el.tagName === 'YTMUSIC-RESPONSIVE-LIST-ITEM-RENDERER';
    let title, sub;
    if (isRow) {
      title = pick(el, '.title-column .title, .title');
      sub = [...el.querySelectorAll('.secondary-flex-columns yt-formatted-string, .flex-column:not(.title-column) yt-formatted-string')].map(x => x.textContent.trim()).filter(Boolean).join(' • ');
    } else {
      title = pick(el, '.title');
      sub = pick(el, '.subtitle');
    }
    const href = linkOf(el);
    const dur = pick(el, '.fixed-columns yt-formatted-string, .fixed-column');
    const round = !!el.querySelector('.thumbnail-wrapper[thumbnail-crop="MUSIC_THUMBNAIL_CROP_CIRCLE"], [aspect-ratio="MUSIC_TWO_ROW_ITEM_THUMBNAIL_ASPECT_RATIO_SQUARE"] .image-wrapper.circle') || /channel\/|browse\/UC/.test(href) && !/watch/.test(href);
    return title && href ? { title, sub, href, thumb: thumbOf(el), dur, round, row: isRow } : null;
  }

  // Cabeçalho (álbum, playlist, artista)
  let header = null;
  const h = document.querySelector('ytmusic-responsive-header-renderer, ytmusic-detail-header-renderer, ytmusic-immersive-header-renderer, ytmusic-visual-header-renderer, ytmusic-editable-playlist-detail-header-renderer');
  if (h && /browse|channel|playlist/.test(location.pathname)) {
    const title = pick(h, 'h1, h2, .title');
    const sub = [pick(h, '.strapline, .subtitle'), pick(h, '.second-subtitle')].filter(Boolean).join(' • ');
    const desc = pick(h, '.description');
    let play = '';
    const firstTrack = document.querySelector('ytmusic-shelf-renderer ytmusic-responsive-list-item-renderer a[href*="watch?"], ytmusic-playlist-shelf-renderer a[href*="watch?"]');
    if (firstTrack) play = firstTrack.getAttribute('href').replace(/^\//, '');
    const hp = h.querySelector('a[href*="watch?"]'); if (hp) play = hp.getAttribute('href').replace(/^\//, '');
    header = { title, sub, desc: desc.slice(0, 300), thumb: thumbOf(h), play, artist: !!document.querySelector('ytmusic-immersive-header-renderer, ytmusic-visual-header-renderer') };
  }

  // Prateleiras
  const shelves = [];
  const shelfEls = document.querySelectorAll('ytmusic-carousel-shelf-renderer, ytmusic-shelf-renderer, ytmusic-card-shelf-renderer, ytmusic-playlist-shelf-renderer, ytmusic-grid-renderer');
  for (const s of shelfEls) {
    if (s.parentElement && s.parentElement.closest('ytmusic-carousel-shelf-renderer, ytmusic-shelf-renderer, ytmusic-card-shelf-renderer')) continue;
    const title = pick(s, 'ytmusic-carousel-shelf-basic-header-renderer .title, h2, .header .title, .title') || '';
    const strap = pick(s, 'ytmusic-carousel-shelf-basic-header-renderer .strapline');
    const els = s.querySelectorAll('ytmusic-two-row-item-renderer, ytmusic-responsive-list-item-renderer');
    const items = [];
    const seen = new Set();
    for (const e of els) { const it = item(e); if (it && !seen.has(it.href)) { seen.add(it.href); items.push(it); } if (items.length >= 40) break; }
    // "Melhor resultado" da pesquisa
    let top = null;
    if (s.tagName === 'YTMUSIC-CARD-SHELF-RENDERER') {
      const t = pick(s, '.details-container .title, .title');
      const a = s.querySelector('.details-container a[href], a[href*="watch?"], a[href*="browse/"]');
      if (t && a) top = { title: t, sub: pick(s, '.details-container .subtitle, .subtitle'), href: a.getAttribute('href').replace(/^\//, ''), thumb: thumbOf(s.querySelector('.thumbnail-container') || s) };
    }
    const isCard = s.tagName === 'YTMUSIC-CARD-SHELF-RENDERER';
    if (items.length || top) shelves.push({ title: s.tagName === 'YTMUSIC-PLAYLIST-SHELF-RENDERER' ? 'Músicas' : (isCard ? '' : title), strap, items, top, kind: s.tagName === 'YTMUSIC-CAROUSEL-SHELF-RENDERER' ? 'carousel' : (s.tagName === 'YTMUSIC-GRID-RENDERER' ? 'grid' : 'list') });
  }

  // Pesquisa no formato novo: lista corrida (um item por seção) -> agrupa por tipo
  const secs = document.querySelectorAll('ytmusic-item-section-renderer');
  if (secs.length) {
    const TIPOS = { 'Música': 'Músicas', 'Song': 'Músicas', 'Vídeo': 'Vídeos', 'Video': 'Vídeos', 'Álbum': 'Álbuns', 'Album': 'Álbuns', 'Single': 'Álbuns', 'EP': 'Álbuns',
      'Artista': 'Artistas', 'Artist': 'Artistas', 'Playlist': 'Playlists', 'Podcast': 'Podcasts', 'Episódio': 'Episódios', 'Episode': 'Episódios', 'Perfil': 'Perfis', 'Profile': 'Perfis' };
    const ORDEM = ['Músicas', 'Vídeos', 'Álbuns', 'Artistas', 'Playlists', 'Resultados', 'Podcasts', 'Episódios', 'Perfis'];
    const groups = {};
    const seen = new Set();
    for (const s of secs) for (const e of s.querySelectorAll('ytmusic-responsive-list-item-renderer')) {
      const it = item(e); if (!it || seen.has(it.href)) continue; seen.add(it.href);
      let parts = it.sub.split('•').map(x => x.trim()).filter(Boolean);
      const g = TIPOS[parts[0]] || 'Resultados';
      if (TIPOS[parts[0]]) parts = parts.slice(1);
      if (!it.dur && parts.length && /^\d+:\d\d(:\d\d)?$/.test(parts[parts.length - 1])) it.dur = parts.pop();
      it.sub = parts.join(' • ');
      if (g === 'Artistas' || g === 'Perfis') it.round = true;
      (groups[g] = groups[g] || []).push(it);
    }
    for (const g of ORDEM) if (groups[g]) shelves.push({ title: g, strap: '', items: groups[g], top: null, kind: 'list' });
  }
  return { header, shelves };
}

async function scrollToLoad(page, rounds) {
  for (let i = 0; i < rounds; i++) {
    await page.mouse.wheel(0, 2500).catch(() => {});
    await sleep(700);
  }
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
}

async function loadPage(url, rounds = 2) {
  return runBrowse(async () => {
    await gotoSafe(browse, url);
    await browse.waitForSelector('ytmusic-two-row-item-renderer, ytmusic-responsive-list-item-renderer, ytmusic-card-shelf-renderer', { timeout: 20000 }).catch(() => {});
    await sleep(800);
    await scrollToLoad(browse, rounds);
    return browse.evaluate(scrapeInPage);
  });
}

let homeCache = null, homeAt = 0;
async function getHome(force) {
  if (!force && homeCache && Date.now() - homeAt < 10 * 60 * 1000) return homeCache;
  homeCache = await loadPage(YTM, 4); homeAt = Date.now();
  return homeCache;
}

/* ------------------------------------------------------------------ */
/* HTTP + WebSocket                                                    */
/* ------------------------------------------------------------------ */
const imgCache = new Map();
function authOk(url) { return !PASSWORD || url.searchParams.get('k') === PASSWORD; }

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (url.pathname === '/health') { res.end('ok'); return; }
  // Diagnóstico — só funciona de dentro do próprio servidor (curl localhost:8080/debug)
  if (url.pathname === '/debug') {
    const local = /127\.0\.0\.1|::1/.test(req.socket.remoteAddress || '') && !req.headers['x-forwarded-for'];
    if (!local) { res.writeHead(403); res.end(); return; }
    const pg = url.searchParams.get('p') === 'browse' ? browse : player;
    (async () => {
      if (url.searchParams.get('front')) await pg.bringToFront();
      if (url.searchParams.get('eval')) {
        const r = await pg.evaluate(src => { try { return String(eval(src)); } catch (e) { return 'ERRO: ' + e.message; } }, url.searchParams.get('eval'));
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(r + '\n'); return;
      }
      const info = await pg.evaluate(() => {
        const v = document.querySelector('video');
        const tags = {};
        document.querySelectorAll('*').forEach(e => { const t = e.tagName.toLowerCase(); if (t.startsWith('ytmusic-')) tags[t] = (tags[t] || 0) + 1; });
        const md = navigator.mediaSession && navigator.mediaSession.metadata;
        return { url: location.href, title: document.title, video: v ? { paused: v.paused, t: v.currentTime, muted: v.muted, ready: v.readyState, vol: v.volume } : null, md: md ? md.title + ' / ' + md.artist : null, text: document.body.innerText.slice(0, +(new URLSearchParams(location.search).get('n')) || 1500), tags };
      });
      if (url.searchParams.get('shot')) await pg.screenshot({ path: '/tmp/radio-shot.png' }).catch(() => {});
      if (url.searchParams.get('html')) info.html = (await pg.evaluate(s => { const e = document.querySelector(s); return e ? e.outerHTML.slice(0, 6000) : null; }, url.searchParams.get('html')));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(info, null, 1));
    })().catch(e => { res.writeHead(500); res.end(String(e)); });
    return;
  }
  // Proxy de imagens (capas), porque i.ytimg.com / googleusercontent podem estar bloqueados no trabalho
  if (url.pathname === '/img') {
    if (!authOk(url)) { res.writeHead(401); res.end(); return; }
    let target; try { target = new URL(url.searchParams.get('u') || ''); } catch { res.writeHead(400); res.end(); return; }
    if (target.protocol !== 'https:' || !/^(i\d?\.ytimg\.com|lh\d\.googleusercontent\.com|yt\d\.ggpht\.com|yt\d\.googleusercontent\.com)$/.test(target.hostname)) { res.writeHead(403); res.end(); return; }
    const key = target.href;
    const hit = imgCache.get(key);
    const send = (status, type, buf) => { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400', 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' }); res.end(buf); };
    if (hit) { send(200, hit.type, hit.buf); return; }
    fetch(target, { headers: { 'user-agent': 'Mozilla/5.0' } }).then(async r => {
      const buf = Buffer.from(await r.arrayBuffer());
      const type = r.headers.get('content-type') || 'image/jpeg';
      if (r.ok) { imgCache.set(key, { type, buf }); if (imgCache.size > 800) imgCache.delete(imgCache.keys().next().value); }
      else log('img', r.status, target.hostname);
      send(r.status, type, buf);
    }).catch(e => { log('img erro', e.message); res.writeHead(502); res.end(); });
    return;
  }
  if (url.pathname === '/stream') {
    if (!authOk(url)) { res.writeHead(401); res.end(); return; }
    res.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Cache-Control': 'no-cache, no-store',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders();
    listeners.add(res);
    lastListenerAt = Date.now();
    log('Ouvinte entrou. Total:', listeners.size);
    if (autoPaused) { autoPaused = false; cmdPlay().catch(() => {}); }
    req.on('close', () => { listeners.delete(res); log('Ouvinte saiu. Total:', listeners.size); });
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Rádio a Dois — servidor ligado.');
});

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== '/ws' || !authOk(url)) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
});

function broadcast(msg) {
  const data = JSON.stringify(msg);
  for (const ws of wss.clients) if (ws.readyState === 1) ws.send(data);
}

wss.on('connection', ws => {
  ws.send(JSON.stringify({ type: 'state', s: state }));
  ws.send(JSON.stringify({ type: 'queue', items: queue }));
  ws.on('message', async raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const reply = obj => { try { ws.send(JSON.stringify({ ...obj, reqId: m.reqId })); } catch {} };
    try {
      switch (m.cmd) {
        case 'toggle': await cmdToggle(); break;
        case 'play': await cmdPlay(); break;
        case 'pause': await cmdPause(); break;
        case 'next': await cmdNext(); break;
        case 'prev': await cmdPrev(); break;
        case 'seek': await cmdSeek(m.t); break;
        case 'shuffle': await cmdShuffle(); break;
        case 'repeat': await cmdRepeat(); break;
        case 'queuePlay': await cmdQueuePlay(+m.i); break;
        case 'playHref': await cmdPlayHref(m.href); break;
        case 'home': reply({ type: 'page', view: 'home', data: await getHome(m.force) }); break;
        case 'search': {
          const q = String(m.q || '').slice(0, 200).trim(); if (!q) break;
          reply({ type: 'page', view: 'search', q, data: await loadPage(YTM + 'search?q=' + encodeURIComponent(q), 1) });
          break;
        }
        case 'open': {
          const p = safePath(m.href); if (!p) break;
          reply({ type: 'page', view: 'open', href: p, data: await loadPage(YTM + p, 2) });
          break;
        }
      }
    } catch (e) {
      log('cmd erro', m.cmd, e.message);
      reply({ type: 'error', msg: 'Não deu certo: ' + e.message });
    }
    setTimeout(pollPlayer, 400);
  });
});

/* ------------------------------------------------------------------ */
(async () => {
  startFfmpeg();
  await startBrowser();
  setInterval(pollPlayer, 1000);
  server.listen(PORT, '127.0.0.1', () => log('Servidor ouvindo na porta', PORT));
  getHome(true).catch(e => log('home:', e.message));
})().catch(e => { log('Falha ao iniciar:', e); process.exit(1); });

process.on('unhandledRejection', e => log('unhandled:', e && e.message));

// Desligamento calmo: fecha o Chrome direito pra salvar os cookies do login
let closing = false;
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, async () => {
  if (closing) return; closing = true;
  log('Desligando com calma…');
  try { if (ffmpeg) ffmpeg.removeAllListeners('exit'), ffmpeg.kill(); } catch {}
  try { context && context.removeAllListeners('close'); await Promise.race([context.close(), sleep(8000)]); } catch {}
  process.exit(0);
});
