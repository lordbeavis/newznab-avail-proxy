// Newznab availability-filter proxy: merges upstream Newznab indexers and
// drops releases AvailNZB reports bad for the configured provider.
// Fail-open: unknown/error verdicts keep the release. Modeled on torznab-debrid.
// Management UI at /ui (admin endpoints require the proxy API key).
// Preset indexers (name + base URL) are copied from Prowlarr indexer
// definitions and verified against their live caps endpoints.
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');

const env = process.env;
const PRESETS = [
  { id: 'nzbgeek', name: 'NZBgeek', base: 'https://api.nzbgeek.info/api' },
  { id: 'usenetcrawler', name: 'Usenet Crawler', base: 'https://www.usenet-crawler.com/api' },
  { id: 'dognzb', name: 'DogNZB', base: 'https://api.dognzb.cr/api' },
  { id: 'nzbfinder', name: 'NZBFinder', base: 'https://nzbfinder.ws/api' },
  { id: 'drunkenslug', name: 'DrunkenSlug', base: 'https://drunkenslug.com/api' },
  { id: 'nzbplanet', name: 'NZBPlanet', base: 'https://api.nzbplanet.net/api' },
  { id: 'gingadaddy', name: 'GingaDADDY', base: 'https://gingadaddy.com/api' },
  { id: 'nzbsrus', name: 'NZBsRus', base: 'https://www.nzbsrus.com/api' },
];
function parseUpstreams(s) {
  return (s || '').split(',').filter(Boolean).map(function (part) {
    const seg = part.split('|');
    return { name: seg[0] || '', base: (seg[1] || '').replace(/\/+$/, ''), key: seg[2] || '', queryLimit: 0, grabLimit: 0 };
  }).filter(function (u) { return u.base; });
}
const cfg = {
  port: parseInt(env.PORT || '9338', 10),
  apiKey: env.API_KEY || '',
  availKey: env.AVAILNZB_KEY || '',
  provider: env.AVAIL_PROVIDER || 'news.frugalusenet.com',
  upstreams: parseUpstreams(env.UPSTREAMS || ''),
  maxCheck: parseInt(env.AVAIL_MAX_CHECK || '40', 10),
  defaultQueryLimit: parseInt(env.DEFAULT_QUERY_LIMIT || '0', 10),
  defaultGrabLimit: parseInt(env.DEFAULT_GRAB_LIMIT || '0', 10),
  rewriteLinks: env.REWRITE_LINKS !== '0',
  availTimeoutMs: parseInt(env.AVAIL_TIMEOUT_MS || '15000', 10),
  cacheFile: env.CACHE_FILE || '/app/cache-store.json',
  usageFile: env.USAGE_FILE || '/app/usage.json',
  configFile: env.CONFIG_FILE || '/app/config.json',
  ua: env.UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};
function loadConfigFile() {
  try {
    const j = JSON.parse(fs.readFileSync(cfg.configFile, 'utf8'));
    if (Array.isArray(j.upstreams) && j.upstreams.length) cfg.upstreams = j.upstreams;
    if (typeof j.availKey === 'string' && j.availKey) cfg.availKey = j.availKey;
    if (typeof j.provider === 'string' && j.provider) cfg.provider = j.provider;
    if (typeof j.apiKey === 'string' && j.apiKey) cfg.apiKey = j.apiKey;
    if (j.admin && typeof j.admin === 'object' && j.admin.username && j.admin.salt && j.admin.hash) cfg.admin = j.admin;
    if (Number.isFinite(j.maxCheck)) cfg.maxCheck = j.maxCheck;
    if (Number.isFinite(j.defaultQueryLimit)) cfg.defaultQueryLimit = j.defaultQueryLimit;
    if (Number.isFinite(j.defaultGrabLimit)) cfg.defaultGrabLimit = j.defaultGrabLimit;
    if (typeof j.rewriteLinks === 'boolean') cfg.rewriteLinks = j.rewriteLinks;
    log('config file loaded: upstreams=', cfg.upstreams.length);
  } catch (e) { /* env defaults */ }
}
function saveConfigFile() {
  try {
    const data = {
      upstreams: cfg.upstreams, availKey: cfg.availKey, provider: cfg.provider,
      maxCheck: cfg.maxCheck, defaultQueryLimit: cfg.defaultQueryLimit,
      defaultGrabLimit: cfg.defaultGrabLimit, rewriteLinks: cfg.rewriteLinks,
      apiKey: cfg.apiKey, admin: cfg.admin || null,
    };
    fs.writeFileSync(cfg.configFile, JSON.stringify(data, null, 1), { mode: 0o600 });
  } catch (e) { log('config save err', String(e).slice(0, 160)); }
}
loadConfigFile();

// ---------- admin sessions (in-memory; restart = logout) ----------
const sessions = new Map();
function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}
function checkPassword(password, admin) {
  if (!admin || !admin.salt || !admin.hash) return false;
  const got = Buffer.from(hashPassword(password, admin.salt), 'hex');
  const want = Buffer.from(admin.hash, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
function makeSession(username) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { username: username, t: Date.now() });
  return token;
}
function sessionUser(req) {
  const cookie = String(req.headers.cookie || '');
  const m = /(?:^|;\s*)session=([0-9a-f]{64})/.exec(cookie);
  if (!m) return null;
  const s = sessions.get(m[1]);
  if (!s) return null;
  if (Date.now() - s.t > 7 * 86400000) { sessions.delete(m[1]); return null; }
  return s.username;
}
function sessionCookie(token) {
  return 'session=' + token + '; HttpOnly; Path=/; SameSite=Lax; Max-Age=604800';
}
function effQueryLimit(up) { return Number.isFinite(up.queryLimit) ? up.queryLimit : cfg.defaultQueryLimit; }
function effGrabLimit(up) { return Number.isFinite(up.grabLimit) ? up.grabLimit : cfg.defaultGrabLimit; }

// ---------- daily usage counters (UTC day, per upstream) ----------
function todayKey() { return new Date().toISOString().slice(0, 10); }
let usage = { day: todayKey(), counts: {} };
function loadUsage() {
  try {
    const j = JSON.parse(fs.readFileSync(cfg.usageFile, 'utf8'));
    if (j && typeof j === 'object') usage = j;
  } catch (e) { /* fresh */ }
  if (usage.day !== todayKey()) usage = { day: todayKey(), counts: {} };
}
let usageDirty = false, usageTimer = null;
function saveUsage() {
  try { fs.writeFileSync(cfg.usageFile, JSON.stringify(usage), { mode: 0o600 }); } catch (e) { /* ignore */ }
  usageDirty = false;
}
function usageCount(name, kind) {
  if (usage.day !== todayKey()) usage = { day: todayKey(), counts: {} };
  const c = usage.counts[name] || { q: 0, g: 0 };
  return kind === 'q' ? (c.q || 0) : (c.g || 0);
}
function usageInc(name, kind) {
  if (usage.day !== todayKey()) usage = { day: todayKey(), counts: {} };
  if (!usage.counts[name]) usage.counts[name] = { q: 0, g: 0 };
  usage.counts[name][kind] = (usage.counts[name][kind] || 0) + 1;
  if (!usageDirty) {
    usageDirty = true;
    usageTimer = setTimeout(function () { usageTimer = null; saveUsage(); }, 3000);
    if (usageTimer.unref) usageTimer.unref();
  }
}
loadUsage();

const VERDICT_TTL_BAD = 7 * 86400000;
const VERDICT_TTL_UNKNOWN = 86400000;

function log() {
  const args = Array.prototype.slice.call(arguments);
  console.log('[' + new Date().toISOString().replace('T', ' ').slice(0, 19) + ']', args.join(' '));
}

// ---------- verdict cache ----------
let verdicts = new Map();
let dirty = false, dirtyTimer = null;
function loadVerdicts() {
  try {
    const raw = JSON.parse(fs.readFileSync(cfg.cacheFile, 'utf8'));
    for (const k of Object.keys(raw || {})) verdicts.set(k, raw[k]);
    log('verdict cache loaded:', verdicts.size);
  } catch (e) { /* fresh start */ }
}
function saveVerdicts() {
  try {
    const out = {};
    verdicts.forEach(function (v, k) { out[k] = v; });
    const tmp = cfg.cacheFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out));
    fs.renameSync(tmp, cfg.cacheFile);
  } catch (e) { log('verdict cache save err', String(e).slice(0, 160)); }
  dirty = false;
}
function verdictSet(url, v) {
  verdicts.set(url, v);
  if (!dirty) {
    dirty = true;
    dirtyTimer = setTimeout(function () { dirtyTimer = null; saveVerdicts(); }, 3000);
    if (dirtyTimer.unref) dirtyTimer.unref();
  }
}
function verdictGet(url) {
  const v = verdicts.get(url);
  if (!v) return null;
  const ttl = v.bad ? VERDICT_TTL_BAD : VERDICT_TTL_UNKNOWN;
  if (Date.now() - v.t > ttl) { verdicts.delete(url); return null; }
  return v;
}
loadVerdicts();

// ---------- http helpers ----------
async function jget(url, headers, timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(function () { ac.abort(); }, timeoutMs || 35000);
  try {
    const r = await fetch(url, { headers: Object.assign({ 'User-Agent': cfg.ua }, headers || {}), signal: ac.signal });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* xml */ }
    return { status: r.status, text: text, json: json };
  } finally { clearTimeout(timer); }
}

// ---------- AvailNZB ----------
function verdictFromResponse(j) {
  if (!j || typeof j !== 'object') return { bad: false, known: false };
  const summary = (j.summary && typeof j.summary === 'object') ? j.summary : null;
  const hasSummary = !!(summary && Object.keys(summary).length);
  const warden = j.warden;
  const hasWarden = !!(warden && (typeof warden !== 'object' || Object.keys(warden).length));
  let bad = false;
  if (j.available === false && (hasSummary || hasWarden)) bad = true;
  const s = JSON.stringify(j).toLowerCase();
  if (s.indexOf('"available":false') >= 0 && (hasSummary || hasWarden)) bad = true;
  return { bad: bad, known: !!(hasSummary || hasWarden) };
}
async function availCheck(url) {
  if (!cfg.availKey) return { bad: false, known: false };
  const hit = verdictGet(url);
  if (hit) return hit;
  try {
    const u = 'https://snzb.stream/api/v1/status/url?url=' + encodeURIComponent(url)
      + '&provider=' + encodeURIComponent(cfg.provider);
    const r = await jget(u, { 'X-API-Key': cfg.availKey }, cfg.availTimeoutMs);
    if (r.status !== 200 || !r.json) return { bad: false, known: false };
    const v = verdictFromResponse(r.json);
    v.t = Date.now();
    verdictSet(url, v);
    return v;
  } catch (e) {
    return { bad: false, known: false };
  }
}
async function filterByAvail(items) {
  if (!cfg.availKey) return items;
  const check = items.slice(0, cfg.maxCheck);
  const rest = items.slice(cfg.maxCheck);
  const verdictByUrl = new Map();
  const CONC = 5;
  for (let i = 0; i < check.length; i += CONC) {
    const batch = check.slice(i, i + CONC);
    const results = await Promise.all(batch.map(function (it) { return availCheck(it.link); }));
    batch.forEach(function (it, idx) { verdictByUrl.set(it.link, results[idx]); });
  }
  const kept = [];
  let dropped = 0, knownGood = 0;
  for (const it of items) {
    const v = verdictByUrl.get(it.link);
    if (v && v.bad) { dropped++; log('avail-drop', it.title.slice(0, 80)); continue; }
    if (v && v.known) knownGood++;
    kept.push(it);
  }
  if (dropped || knownGood) log('avail filter: kept', kept.length, 'dropped', dropped, 'knownGoodChecked', knownGood, 'uncheckedRest', rest.length);
  return kept;
}

// ---------- upstream newznab ----------
function dec(s) {
  return String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#(\d+);/g, function (m, n) { return String.fromCharCode(parseInt(n, 10)); })
    .replace(/&amp;/g, '&');
}
function x(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c];
  });
}
function tag(block, name) {
  const m = new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>').exec(block);
  return m ? dec(m[1].trim()) : '';
}
function parseItems(xmlText, upstreamName) {
  const out = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = re.exec(xmlText)) !== null) {
    const b = m[1];
    const enc = /<enclosure[^>]*\burl="([^"]+)"/.exec(b);
    const link = enc ? dec(enc[1]) : tag(b, 'link');
    if (!link) continue;
    const attrs = {};
    const are = /<torznab:attr[^>]*\bname="([^"]+)"[^>]*\bvalue="([^"]*)"/g;
    let am;
    while ((am = are.exec(b)) !== null) attrs[dec(am[1])] = dec(am[2]);
    out.push({
      title: tag(b, 'title') || '(untitled)',
      guid: tag(b, 'guid') || link,
      link: link,
      pubDate: tag(b, 'pubDate') || new Date().toUTCString(),
      size: parseInt(tag(b, 'size') || attrs.size || '0', 10) || 0,
      description: tag(b, 'description') || '',
      category: tag(b, 'category') || '5000',
      attrs: attrs,
      upstream: upstreamName,
    });
  }
  return out;
}
async function upstreamSearch(up, params) {
  const qlim = effQueryLimit(up);
  if (qlim > 0 && usageCount(up.name, 'q') >= qlim) {
    log('upstream query limit reached, skipping', up.name, usageCount(up.name, 'q') + '/' + qlim);
    return [];
  }
  const qs = new URLSearchParams();
  Object.keys(params).forEach(function (k) { if (params[k] !== undefined && params[k] !== '') qs.set(k, String(params[k])); });
  if (up.key) qs.set('apikey', up.key);
  const url = up.base + '?' + qs.toString();
  usageInc(up.name, 'q');
  const r = await jget(url, {}, 45000);
  if (r.status !== 200 || !r.text || r.text.indexOf('<item>') < 0) {
    log('upstream', up.name, 'status', r.status, 'bytes', r.text ? r.text.length : 0);
    return [];
  }
  return parseItems(r.text, up.name);
}

// ---------- xml out ----------
function grabUrl(it, hostBase) {
  if (!cfg.rewriteLinks || !hostBase) return it.link;
  const u = encodeURIComponent(it.link);
  const up = encodeURIComponent(it.upstream || '');
  return hostBase + '/get?u=' + u + '&up=' + up + '&apikey=' + encodeURIComponent(cfg.apiKey);
}
function itemXml(it, hostBase) {
  const attrs = Object.keys(it.attrs).map(function (k) {
    return '<torznab:attr name="' + k + '" value="' + x(it.attrs[k]) + '"/>';
  }).join('');
  const link = grabUrl(it, hostBase);
  return '<item>'
    + '<title>' + x(it.title) + '</title>'
    + '<guid isPermaLink="false">' + x(it.guid) + '</guid>'
    + '<link>' + x(link) + '</link>'
    + '<pubDate>' + x(it.pubDate) + '</pubDate>'
    + '<size>' + (it.size || 0) + '</size>'
    + '<description>' + x(it.description) + '</description>'
    + '<category>' + x(it.category) + '</category>'
    + '<enclosure url="' + x(link) + '" length="' + (it.size || 0) + '" type="application/x-nzb"/>'
    + attrs
    + '</item>';
}
function rss(items, hostBase) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:torznab="http://torznab.com/schemas/2015/feed">\n'
    + '<channel>\n'
    + '<title>Newznab Avail Filter</title>\n'
    + '<description>Upstream indexers merged, AvailNZB-bad releases for ' + x(cfg.provider) + ' dropped</description>\n'
    + '<link>http://localhost/</link>\n'
    + '<language>en-US</language>\n'
    + '<category/>\n'
    + (items || []).map(function (it) { return itemXml(it, hostBase); }).join('\n')
    + '\n</channel>\n</rss>\n';
}
function capsXml() {
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<caps>\n'
    + '<server version="1.0" title="Newznab Avail Filter"/>\n'
    + '<limits max="100" default="50"/>\n'
    + '<searching>\n'
    + '<search available="yes" supportedParams="q"/>\n'
    + '<tv-search available="yes" supportedParams="q,season,ep,imdbid,tvdbid"/>\n'
    + '<movie-search available="yes" supportedParams="q,imdbid"/>\n'
    + '</searching>\n'
    + '<categories>\n'
    + '<category id="2000" name="Movies"><subcat id="2010" name="Movies/Foreign"/><subcat id="2020" name="Movies/Other"/><subcat id="2030" name="Movies/SD"/><subcat id="2040" name="Movies/HD"/><subcat id="2045" name="Movies/UHD"/><subcat id="2050" name="Movies/BluRay"/><subcat id="2060" name="Movies/3D"/></category>\n'
    + '<category id="5000" name="TV"><subcat id="5020" name="TV/SD"/><subcat id="5030" name="TV/SD"/><subcat id="5040" name="TV/HD"/><subcat id="5045" name="TV/UHD"/><subcat id="5050" name="TV/Other"/><subcat id="5060" name="TV/Sport"/><subcat id="5070" name="TV/Anime"/></category>\n'
    + '</categories>\n'
    + '</caps>\n';
}
function send(res, code, body, type) {
  res.writeHead(code, { 'Content-Type': type || 'application/xml; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise(function (resolve) {
    let data = '';
    req.on('data', function (c) { data += c; if (data.length > 65536) req.destroy(); });
    req.on('end', function () {
      try { resolve(data ? JSON.parse(data) : {}); } catch (e) { resolve({}); }
    });
  });
}
function adminAuthorized(req, u) {
  if (!cfg.apiKey) return true;
  if (sessionUser(req)) return true;
  return req.headers['x-admin-key'] === cfg.apiKey || u.searchParams.get('apikey') === cfg.apiKey;
}
function publicConfig() {
  if (usage.day !== todayKey()) usage = { day: todayKey(), counts: {} };
  return {
    upstreams: cfg.upstreams.map(function (u) {
      return {
        name: u.name, base: u.base, keySet: !!u.key, keyLen: (u.key || '').length,
        queryLimit: effQueryLimit(u), grabLimit: effGrabLimit(u),
        usageToday: { q: usageCount(u.name, 'q'), g: usageCount(u.name, 'g') },
      };
    }),
    provider: cfg.provider,
    availConfigured: !!cfg.availKey,
    availKeyLen: (cfg.availKey || '').length,
    maxCheck: cfg.maxCheck,
    defaultQueryLimit: cfg.defaultQueryLimit,
    defaultGrabLimit: cfg.defaultGrabLimit,
    rewriteLinks: cfg.rewriteLinks,
    verdictCacheSize: verdicts.size,
    usageDay: usage.day,
  };
}

// ---------- management UI ----------
const UI_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Newznab Avail Filter</title>
<style>body{font-family:system-ui;background:#111;color:#ddd;margin:24px}input,select{background:#222;color:#fff;border:1px solid #444;padding:6px;margin:2px}button{background:#245;color:#fff;border:0;padding:7px 12px;cursor:pointer}table{border-collapse:collapse;margin:12px 0}td,th{border:1px solid #333;padding:6px 10px}.warn{color:#fc8}.err{color:#f88}</style></head><body>
<h2>Newznab Avail Filter</h2>
<div id="setupwiz" hidden>
<h3>First-time setup</h3>
<p>Create the admin login for this proxy.</p>
<p>Username <input id="su_user" size="24"> Password <input id="su_pass" type="password" size="28"> <button onclick="doSetup()">Create admin</button></p>
<div id="setupstep2" hidden>
<p>Admin created. Now generate the proxy API key (used by Prowlarr/Sonarr/Radarr):</p>
<p><button onclick="genKey()">Generate proxy API key</button></p>
<p id="genkeyout" class="warn"></p>
<p class="warn">Copy this key into Prowlarr. Rotating it later invalidates registrations in your *arrs.</p>
<p><button onclick="enterGui()">Enter GUI</button></p>
</div>
</div>
<div id="loginbox" hidden>
<h3>Admin login</h3>
<p>Username <input id="li_user" size="24"> Password <input id="li_pass" type="password" size="28"> <button onclick="doLogin()">Login</button></p>
<p style="color:#999">No account yet? Reload the page - first-time setup will appear. You can also log in with the proxy API key as the password.</p>
<p id="loginerr" class="err"></p>
</div>
<div id="mainui" hidden>
<p>Proxy API key (admin): <input id="adminkey" type="password" size="40"> <button onclick="saveKey()">Use key</button> <button onclick="doLogout()">Logout</button></p>
<h3>Proxy API key</h3>
<p><input id="apikeyfield" type="password" readonly size="44" placeholder="(hidden)"> <button type="button" id="apikeyshowbtn" onclick="toggleApikey()">Show</button> <button type="button" onclick="copyApikey()">Copy</button> <button type="button" onclick="regenApikey()">Regenerate</button></p>
<p style="color:#999">Regenerating invalidates the old key immediately - update Prowlarr/Sonarr/Radarr after regenerating.</p>
<h3>NZB indexers</h3><div id="ups"></div>
<p>Preset: <select id="uppreset" onchange="applyPreset()"></select> Name <input id="upname" size="18"> Base URL <input id="upbase" size="42" placeholder="https://api.example.com/api"> API key <input id="upkey" size="30"> Queries/day <input id="upqlimit" size="7" placeholder="0"> Grabs/day <input id="upglimit" size="7" placeholder="0"> <button onclick="addUp()">Add/Replace</button></p>
<p style="color:#999">0 = unlimited. Limits reset at UTC midnight.</p>
<h3>AvailNZB settings</h3>
<p>Provider host: <input id="provider" size="34"> Max checks/search: <input id="maxcheck" size="6"> Default queries/day: <input id="defq" size="7"> Default grabs/day: <input id="defg" size="7"> Rewrite grab links through proxy: <input id="rewrite" type="checkbox"> AvailNZB key: <input id="availkey" type="password" size="38"> <button onclick="saveSettings()">Save settings</button> <button onclick="resetUsage()">Reset usage</button></p>
<p id="status"></p>
<h3>Test search</h3>
<p>Query <input id="tq" size="50" value="60 Days In S04E04"> <button onclick="testSearch()">Search</button></p><pre id="testout"></pre>
</div>
<script>
let PRESETS=[]; let ME=null;
function H(){return {"x-admin-key":localStorage.getItem("adminkey")||"","Content-Type":"application/json"};}
function show(id){document.getElementById(id).hidden=false;}
function hide(id){document.getElementById(id).hidden=true;}
function saveKey(){localStorage.setItem("adminkey",document.getElementById("adminkey").value);boot();}
async function boot(){
  const pr=await fetch("/presets"); if(pr.ok){PRESETS=await pr.json();const sel=document.getElementById("uppreset");sel.innerHTML="<option value=\\"\\">Custom...</option>"+PRESETS.map(function(p){return "<option value=\\""+p.id+"\\">"+p.name+"</option>";}).join("");}
  let me=null; try{const r=await fetch("/auth/me"); me=await r.json();}catch(e){}
  ME=me;
  if(me && me.setupNeeded){hide("loginbox");hide("mainui");show("setupwiz");return;}
  if(me && me.loggedIn){hide("setupwiz");hide("loginbox");show("mainui");load();return;}
  if(localStorage.getItem("adminkey")){const r=await fetch("/admin/config",{headers:H()});if(r.ok){hide("setupwiz");hide("loginbox");show("mainui");load();return;}}
  hide("setupwiz");hide("mainui");show("loginbox");
}
function enterGui(){hide("setupwiz");show("mainui");load();}
async function doSetup(){
  const b={username:document.getElementById("su_user").value.trim(),password:document.getElementById("su_pass").value};
  const r=await fetch("/auth/setup",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)});
  if(!r.ok){document.getElementById("setupstep2").textContent="setup failed ("+r.status+")";return;}
  show("setupstep2");
}
async function genKey(){
  const r=await fetch("/admin/genkey",{method:"POST",headers:H(),body:"{}"});
  const j=await r.json();
  document.getElementById("genkeyout").textContent=j.apiKey?("Proxy API key: "+j.apiKey):("error "+"status "+r.status);
  if(j.apiKey){localStorage.setItem("adminkey",j.apiKey);const f=document.getElementById("apikeyfield");if(f){f.value=j.apiKey;f.type="text";f.dataset.shown="1";document.getElementById("apikeyshowbtn").textContent="Hide";}}
}
async function doLogin(){
  const b={username:document.getElementById("li_user").value.trim(),password:document.getElementById("li_pass").value};
  const r=await fetch("/auth/login",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)});
  if(!r.ok){document.getElementById("loginerr").textContent="login failed ("+r.status+")";return;}
  hide("loginbox");show("mainui");load();
}
async function doLogout(){try{await fetch("/auth/logout",{method:"POST",headers:H(),body:"{}"});}catch(e){} localStorage.removeItem("adminkey");location.reload();}
function applyPreset(){const v=document.getElementById("uppreset").value;const p=PRESETS.find(function(x){return x.id===v;});if(p){document.getElementById("upname").value=p.name;document.getElementById("upbase").value=p.base;}}
async function fetchApikey(){
  const r=await fetch("/admin/apikey",{headers:H()});
  if(!r.ok) throw new Error("apikey fetch "+r.status);
  const j=await r.json(); return j.apiKey||"";
}
async function toggleApikey(){
  const f=document.getElementById("apikeyfield");
  if(f.dataset.shown==="1"){f.type="password";f.dataset.shown="0";document.getElementById("apikeyshowbtn").textContent="Show";return;}
  try{const k=await fetchApikey();f.value=k;f.type="text";f.dataset.shown="1";document.getElementById("apikeyshowbtn").textContent="Hide";}
  catch(e){document.getElementById("status").textContent="could not load api key ("+e.message+")";}
}
async function copyApikey(){
  const f=document.getElementById("apikeyfield");
  try{
    if(f.dataset.shown!=="1"||!f.value){f.value=await fetchApikey();f.type="text";f.dataset.shown="1";document.getElementById("apikeyshowbtn").textContent="Hide";}
    if(navigator.clipboard&&navigator.clipboard.writeText){await navigator.clipboard.writeText(f.value);}
    else{f.select();document.execCommand("copy");}
    document.getElementById("status").textContent="proxy api key copied";
  }catch(e){document.getElementById("status").textContent="copy failed ("+e.message+")";}
}
async function regenApikey(){
  if(!confirm("Generate a new proxy API key? Searches with the old key will fail immediately - update Prowlarr/Sonarr/Radarr afterwards.")) return;
  const r=await fetch("/admin/genkey",{method:"POST",headers:H(),body:"{}"});
  const j=await r.json();
  if(j.apiKey){const f=document.getElementById("apikeyfield");f.value=j.apiKey;f.type="text";f.dataset.shown="1";document.getElementById("apikeyshowbtn").textContent="Hide";localStorage.setItem("adminkey",j.apiKey);document.getElementById("status").textContent="new proxy api key generated - update your *arr registrations";}
  else{document.getElementById("status").textContent="regenerate failed ("+r.status+")";}
}
async function load(){
  const r=await fetch("/admin/config",{headers:H()});if(!r.ok){document.getElementById("status").textContent="admin auth failed ("+r.status+")";return;}const c=await r.json();
  document.getElementById("status").textContent="nzb indexers="+c.upstreams.length+" provider="+c.provider+" avail="+c.availConfigured+" verdictCache="+c.verdictCacheSize+" usageDay="+(c.usageDay||"");
  document.getElementById("provider").value=c.provider||"";document.getElementById("maxcheck").value=c.maxCheck||40;
  document.getElementById("defq").value=c.defaultQueryLimit||0;document.getElementById("defg").value=c.defaultGrabLimit||0;document.getElementById("rewrite").checked=c.rewriteLinks!==false;
  let h="<table><tr><th>Name</th><th>Base</th><th>Key</th><th>Query limit</th><th>Grab limit</th><th>Usage today</th><th></th></tr>";
  c.upstreams.forEach(function(u){h+="<tr><td>"+u.name+"</td><td>"+u.base+"</td><td>"+(u.keySet?"set ("+u.keyLen+")":"none")+"</td><td>"+u.queryLimit+"</td><td>"+u.grabLimit+"</td><td>q"+u.usageToday.q+" g"+u.usageToday.g+"</td><td><button onclick=\\"delUp('"+u.name.replace(/'/g,"")+"')\\">Delete</button></td></tr>";});
  document.getElementById("ups").innerHTML=h+"</table>";
}
async function addUp(){const b={name:document.getElementById("upname").value.trim(),base:document.getElementById("upbase").value.trim(),key:document.getElementById("upkey").value.trim(),queryLimit:parseInt(document.getElementById("upqlimit").value||"0",10),grabLimit:parseInt(document.getElementById("upglimit").value||"0",10)};await fetch("/admin/upstreams",{method:"POST",headers:H(),body:JSON.stringify(b)});load();}
async function delUp(n){await fetch("/admin/upstreams/"+encodeURIComponent(n),{method:"DELETE",headers:H()});load();}
async function saveSettings(){const b={provider:document.getElementById("provider").value.trim(),maxCheck:parseInt(document.getElementById("maxcheck").value||"40",10),availKey:document.getElementById("availkey").value.trim(),defaultQueryLimit:parseInt(document.getElementById("defq").value||"0",10),defaultGrabLimit:parseInt(document.getElementById("defg").value||"0",10),rewriteLinks:document.getElementById("rewrite").checked};await fetch("/admin/settings",{method:"POST",headers:H(),body:JSON.stringify(b)});load();}
async function resetUsage(){await fetch("/admin/usage/reset",{method:"POST",headers:H(),body:"{}"});load();}
async function testSearch(){const q=document.getElementById("tq").value;const r=await fetch("/admin/test",{method:"POST",headers:H(),body:JSON.stringify({t:"tvsearch",q:q,limit:"20"})});const j=await r.json();document.getElementById("testout").textContent=JSON.stringify(j,null,1).slice(0,4000);}
document.getElementById("adminkey").value=localStorage.getItem("adminkey")||"";boot();
<\/script></body></html>`;

async function doSearch(p) {
  const t = String(p.t || 'search');
  const upParams = { t: t, apikey: '', limit: p.limit || '100' };
  ['q', 'season', 'ep', 'imdbid', 'tvdbid', 'rid', 'cat', 'offset', 'extended', 'genre', 'year', 'tmdbid'].forEach(function (k) {
    if (p[k]) upParams[k] = p[k];
  });
  const emptyQuery = !p.q && !p.imdbid && !p.tvdbid && !p.rid && !p.tmdbid;
  if (emptyQuery) { upParams.q = 'the'; upParams.limit = '8'; }
  const lists = await Promise.all(cfg.upstreams.map(function (up) {
    return upstreamSearch(up, upParams).catch(function (e) { log('upstream err', up.name, String(e).slice(0, 120)); return []; });
  }));
  let merged = [];
  lists.forEach(function (l) { merged = merged.concat(l); });
  merged.sort(function (a, b) { return (Date.parse(b.pubDate) || 0) - (Date.parse(a.pubDate) || 0); });
  const seen = new Set();
  const deduped = [];
  for (const it of merged) {
    const key = it.guid || it.link;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(it);
  }
  const filtered = await filterByAvail(deduped);
  const limit = Math.min(parseInt(p.limit || '100', 10) || 100, 100);
  return filtered.slice(0, limit);
}

async function handle(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const p = Object.fromEntries(u.searchParams.entries());
  if (u.pathname === '/health') {
    sendJson(res, 200, {
      ok: true, upstreams: cfg.upstreams.map(function (x) { return x.name; }),
      availConfigured: !!cfg.availKey, provider: cfg.provider,
    });
    return;
  }
  if (u.pathname === '/ui' || u.pathname === '/ui/') {
    send(res, 200, UI_HTML, 'text/html; charset=utf-8');
    return;
  }
  if (u.pathname === '/get') {
    if (cfg.apiKey && p.apikey !== cfg.apiKey) { send(res, 403, '', 'text/plain'); return; }
    const upName = p.up || '';
    const up = cfg.upstreams.find(function (x) { return x.name === upName; });
    const target = p.u || '';
    if (!target) { send(res, 400, 'missing u', 'text/plain'); return; }
    const glimit = up ? effGrabLimit(up) : 0;
    if (up && glimit > 0 && usageCount(up.name, 'g') >= glimit) {
      log('grab limit reached', up.name, usageCount(up.name, 'g') + '/' + glimit);
      send(res, 429, 'daily grab limit reached for ' + up.name, 'text/plain');
      return;
    }
    try {
      const r = await jget(target, {}, 120000);
      if (r.status !== 200) { send(res, 502, 'upstream fetch failed ' + r.status, 'text/plain'); return; }
      if (up) usageInc(up.name, 'g');
      res.writeHead(200, { 'Content-Type': r.text && r.text.trim().startsWith('<') ? 'application/x-nzb' : 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(r.text);
    } catch (e) {
      log('get err', String(e).slice(0, 160));
      send(res, 502, 'upstream fetch error', 'text/plain');
    }
    return;
  }
  if (u.pathname === '/presets' && req.method === 'GET') { sendJson(res, 200, PRESETS); return; }
  if (u.pathname === '/auth/me' && req.method === 'GET') {
    const un = sessionUser(req);
    sendJson(res, 200, { setupNeeded: !cfg.admin, loggedIn: !!un, username: un || null });
    return;
  }
  if (u.pathname === '/auth/setup' && req.method === 'POST') {
    if (cfg.admin) { sendJson(res, 409, { error: 'admin already exists' }); return; }
    const b = await readBody(req);
    const username = String(b.username || '').trim();
    const password = String(b.password || '');
    if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username) || password.length < 8) {
      sendJson(res, 400, { error: 'username 3-32 chars [A-Za-z0-9_.-], password min 8 chars' });
      return;
    }
    const salt = crypto.randomBytes(16).toString('hex');
    cfg.admin = { username: username, salt: salt, hash: hashPassword(password, salt), createdAt: new Date().toISOString() };
    saveConfigFile();
    const token = makeSession(username);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Set-Cookie': sessionCookie(token) });
    res.end(JSON.stringify({ ok: true, username: username }));
    log('admin created via setup wizard:', username);
    return;
  }
  if (u.pathname === '/auth/login' && req.method === 'POST') {
    const b = await readBody(req);
    const username = String(b.username || '').trim();
    const password = String(b.password || '');
    let okUser = null;
    if (cfg.admin && username === cfg.admin.username && checkPassword(password, cfg.admin)) okUser = username;
    else if (!username && cfg.apiKey && password === cfg.apiKey) okUser = 'api-key';
    else if (cfg.apiKey && password === cfg.apiKey && !cfg.admin) okUser = 'api-key';
    if (!okUser) { sendJson(res, 401, { error: 'invalid credentials' }); return; }
    const token = makeSession(okUser);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Set-Cookie': sessionCookie(token) });
    res.end(JSON.stringify({ ok: true, username: okUser }));
    return;
  }
  if (u.pathname === '/auth/logout' && req.method === 'POST') {
    const cookie = String(req.headers.cookie || '');
    const m = /(?:^|;\s*)session=([0-9a-f]{64})/.exec(cookie);
    if (m) sessions.delete(m[1]);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': 'session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (u.pathname.indexOf('/admin/') === 0) {
    if (!adminAuthorized(req, u)) { sendJson(res, 403, { error: 'admin key required' }); return; }
    if (req.method === 'GET' && u.pathname === '/admin/config') { sendJson(res, 200, publicConfig()); return; }
    if (req.method === 'GET' && u.pathname === '/admin/presets') { sendJson(res, 200, PRESETS); return; }
    if (req.method === 'GET' && u.pathname === '/admin/stats') {
      sendJson(res, 200, { verdictCacheSize: verdicts.size, upstreams: cfg.upstreams.length, provider: cfg.provider, usage: usage });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/admin/upstreams') {
      const b = await readBody(req);
      const name = String(b.name || '').trim();
      const base = String(b.base || '').trim().replace(/\/+$/, '');
      if (!name || !base) { sendJson(res, 400, { error: 'name and base required (key may be empty)' }); return; }
      const entry = {
        name: name, base: base, key: String(b.key || '').trim(),
        queryLimit: Number.isFinite(b.queryLimit) ? Math.max(0, b.queryLimit) : 0,
        grabLimit: Number.isFinite(b.grabLimit) ? Math.max(0, b.grabLimit) : 0,
      };
      const i = cfg.upstreams.findIndex(function (x) { return x.name === name; });
      if (i >= 0) cfg.upstreams[i] = entry; else cfg.upstreams.push(entry);
      saveConfigFile();
      log('admin upstream saved', name, base, 'qlimit', entry.queryLimit, 'glimit', entry.grabLimit);
      sendJson(res, 200, publicConfig());
      return;
    }
    if (req.method === 'DELETE' && u.pathname.indexOf('/admin/upstreams/') === 0) {
      const name = decodeURIComponent(u.pathname.slice('/admin/upstreams/'.length));
      const before = cfg.upstreams.length;
      cfg.upstreams = cfg.upstreams.filter(function (x) { return x.name !== name; });
      saveConfigFile();
      log('admin upstream deleted', name, cfg.upstreams.length < before);
      sendJson(res, 200, publicConfig());
      return;
    }
    if (req.method === 'GET' && u.pathname === '/admin/apikey') { sendJson(res, 200, { apiKey: cfg.apiKey }); return; }
    if (req.method === 'POST' && u.pathname === '/admin/genkey') {
      cfg.apiKey = 'pk_' + crypto.randomBytes(24).toString('hex');
      saveConfigFile();
      log('admin generated new proxy API key');
      sendJson(res, 200, { apiKey: cfg.apiKey });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/admin/settings') {
      const b = await readBody(req);
      if (typeof b.provider === 'string' && b.provider.trim()) cfg.provider = b.provider.trim();
      if (Number.isFinite(b.maxCheck)) cfg.maxCheck = Math.max(0, Math.min(200, b.maxCheck));
      if (typeof b.availKey === 'string' && b.availKey.trim()) cfg.availKey = b.availKey.trim();
      if (Number.isFinite(b.defaultQueryLimit)) cfg.defaultQueryLimit = Math.max(0, b.defaultQueryLimit);
      if (Number.isFinite(b.defaultGrabLimit)) cfg.defaultGrabLimit = Math.max(0, b.defaultGrabLimit);
      if (typeof b.rewriteLinks === 'boolean') cfg.rewriteLinks = b.rewriteLinks;
      saveConfigFile();
      log('admin settings saved provider=', cfg.provider, 'maxCheck=', cfg.maxCheck, 'defQ=', cfg.defaultQueryLimit, 'defG=', cfg.defaultGrabLimit, 'rewrite=', cfg.rewriteLinks);
      sendJson(res, 200, publicConfig());
      return;
    }
    if (req.method === 'POST' && u.pathname === '/admin/usage/reset') {
      usage = { day: todayKey(), counts: {} };
      saveUsage();
      log('admin usage reset');
      sendJson(res, 200, publicConfig());
      return;
    }
    if (req.method === 'POST' && u.pathname === '/admin/test') {
      const b = await readBody(req);
      const items = await doSearch(b);
      sendJson(res, 200, {
        count: items.length,
        items: items.map(function (it) { return { title: it.title, upstream: it.upstream, size: it.size, pubDate: it.pubDate }; }),
      });
      return;
    }
    sendJson(res, 404, { error: 'unknown admin route' });
    return;
  }
  if (cfg.apiKey && p.apikey !== cfg.apiKey && u.searchParams.get('apikey') !== cfg.apiKey) {
    send(res, 403, rss([], null));
    return;
  }
  const t = String(p.t || 'search');
  if (t === 'caps') { send(res, 200, capsXml()); return; }
  if (t === 'music' || t === 'book' || t === 'get') { send(res, 200, rss([], null)); return; }
  try {
    const items = await doSearch(p);
    log('search', t, p.q || p.imdbid || p.tvdbid || '-', '->', items.length);
    const hostBase = 'http://' + (req.headers.host || ('localhost:' + cfg.port));
    send(res, 200, rss(items, cfg.rewriteLinks ? hostBase : null));
  } catch (e) {
    log('search err', String(e).slice(0, 200));
    send(res, 200, rss([], null));
  }
}

const server = http.createServer(function (req, res) {
  handle(req, res).catch(function (e) {
    log('handle err', String(e).slice(0, 200));
    try { send(res, 200, rss([], null)); } catch (e2) { /* ignore */ }
  });
});
server.listen(cfg.port, '0.0.0.0', function () {
  log('listening on 0.0.0.0:' + cfg.port, 'upstreams=', cfg.upstreams.map(function (u) { return u.name; }).join(','),
    'avail=', cfg.availKey ? 'configured' : 'OFF', 'provider=', cfg.provider,
    'rewriteLinks=', cfg.rewriteLinks, 'defQ=', cfg.defaultQueryLimit, 'defG=', cfg.defaultGrabLimit);
});
