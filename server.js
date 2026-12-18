// Newznab availability-filter proxy: NZBgeek + Usenet Crawler merged,
// dropping releases AvailNZB reports bad for the configured provider.
// Fail-open: unknown/error verdicts keep the release. Modeled on torznab-debrid.
// Management UI at /ui (admin endpoints require the proxy API key).
const http = require('http');
const fs = require('fs');

const env = process.env;
function parseUpstreams(s) {
  return (s || '').split(',').filter(Boolean).map(function (part) {
    const seg = part.split('|');
    return { name: seg[0] || '', base: (seg[1] || '').replace(/\/+$/, ''), key: seg[2] || '' };
  }).filter(function (u) { return u.base && u.key; });
}
const cfg = {
  port: parseInt(env.PORT || '9338', 10),
  apiKey: env.API_KEY || '',
  availKey: env.AVAILNZB_KEY || '',
  provider: env.AVAIL_PROVIDER || 'news.frugalusenet.com',
  upstreams: parseUpstreams(env.UPSTREAMS || ''),
  maxCheck: parseInt(env.AVAIL_MAX_CHECK || '40', 10),
  availTimeoutMs: parseInt(env.AVAIL_TIMEOUT_MS || '15000', 10),
  cacheFile: env.CACHE_FILE || '/app/cache-store.json',
  configFile: env.CONFIG_FILE || '/app/config.json',
  ua: env.UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};
function loadConfigFile() {
  try {
    const j = JSON.parse(fs.readFileSync(cfg.configFile, 'utf8'));
    if (Array.isArray(j.upstreams) && j.upstreams.length) cfg.upstreams = j.upstreams;
    if (typeof j.availKey === 'string' && j.availKey) cfg.availKey = j.availKey;
    if (typeof j.provider === 'string' && j.provider) cfg.provider = j.provider;
    if (Number.isFinite(j.maxCheck)) cfg.maxCheck = j.maxCheck;
    log('config file loaded: upstreams=', cfg.upstreams.length);
  } catch (e) { /* env defaults */ }
}
function saveConfigFile() {
  try {
    const data = { upstreams: cfg.upstreams, availKey: cfg.availKey, provider: cfg.provider, maxCheck: cfg.maxCheck };
    fs.writeFileSync(cfg.configFile, JSON.stringify(data, null, 1), { mode: 0o600 });
  } catch (e) { log('config save err', String(e).slice(0, 160)); }
}
loadConfigFile();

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
  const qs = new URLSearchParams();
  Object.keys(params).forEach(function (k) { if (params[k] !== undefined && params[k] !== '') qs.set(k, String(params[k])); });
  qs.set('apikey', up.key);
  const url = up.base + '?' + qs.toString();
  const r = await jget(url, {}, 45000);
  if (r.status !== 200 || !r.text || r.text.indexOf('<item>') < 0) {
    log('upstream', up.name, 'status', r.status, 'bytes', r.text ? r.text.length : 0);
    return [];
  }
  return parseItems(r.text, up.name);
}

// ---------- xml out ----------
function itemXml(it) {
  const attrs = Object.keys(it.attrs).map(function (k) {
    return '<torznab:attr name="' + k + '" value="' + x(it.attrs[k]) + '"/>';
  }).join('');
  return '<item>'
    + '<title>' + x(it.title) + '</title>'
    + '<guid isPermaLink="false">' + x(it.guid) + '</guid>'
    + '<link>' + x(it.link) + '</link>'
    + '<pubDate>' + x(it.pubDate) + '</pubDate>'
    + '<size>' + (it.size || 0) + '</size>'
    + '<description>' + x(it.description) + '</description>'
    + '<category>' + x(it.category) + '</category>'
    + '<enclosure url="' + x(it.link) + '" length="' + (it.size || 0) + '" type="application/x-nzb"/>'
    + attrs
    + '</item>';
}
function rss(items) {
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:torznab="http://torznab.com/schemas/2015/feed">\n'
    + '<channel>\n'
    + '<title>Newznab Avail Filter</title>\n'
    + '<description>NZBgeek + Usenet Crawler merged, AvailNZB-bad releases for ' + x(cfg.provider) + ' dropped</description>\n'
    + '<link>http://localhost/</link>\n'
    + '<language>en-US</language>\n'
    + '<category/>\n'
    + (items || []).map(itemXml).join('\n')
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
function adminAuthorized(req) {
  if (!cfg.apiKey) return true;
  const hdr = req.headers['x-admin-key'];
  const u = new URL(req.url, 'http://localhost');
  return hdr === cfg.apiKey || u.searchParams.get('apikey') === cfg.apiKey;
}
function publicConfig() {
  return {
    upstreams: cfg.upstreams.map(function (u) { return { name: u.name, base: u.base, keySet: !!u.key, keyLen: (u.key || '').length }; }),
    provider: cfg.provider,
    availConfigured: !!cfg.availKey,
    availKeyLen: (cfg.availKey || '').length,
    maxCheck: cfg.maxCheck,
    verdictCacheSize: verdicts.size,
  };
}

// ---------- management UI ----------
const UI_HTML = '<!doctype html><html><head><meta charset="utf-8"><title>Newznab Avail Filter</title>'
  + '<style>body{font-family:system-ui;background:#111;color:#ddd;margin:24px}input{background:#222;color:#fff;border:1px solid #444;padding:6px;margin:2px}button{background:#245;color:#fff;border:0;padding:7px 12px;cursor:pointer}table{border-collapse:collapse;margin:12px 0}td,th{border:1px solid #333;padding:6px 10px}.err{color:#f88}.ok{color:#8f8}</style></head><body>'
  + '<h2>Newznab Avail Filter</h2>'
  + '<p>Proxy API key (admin): <input id="adminkey" type="password" size="40"> <button onclick="saveKey()">Save</button></p>'
  + '<h3>Upstream indexers</h3><div id="ups"></div>'
  + '<p>Name <input id="upname" size="18"> Base URL <input id="upbase" size="42" placeholder="https://api.example.com/api"> API key <input id="upkey" size="30"> <button onclick="addUp()">Add/Replace</button></p>'
  + '<h3>AvailNZB settings</h3>'
  + '<p>Provider host: <input id="provider" size="34"> Max checks/search: <input id="maxcheck" size="6"> AvailNZB key: <input id="availkey" type="password" size="38"> <button onclick="saveSettings()">Save settings</button></p>'
  + '<p id="status"></p>'
  + '<h3>Test search</h3>'
  + '<p>Query <input id="tq" size="50" value="60 Days In S04E04"> <button onclick="testSearch()">Search</button></p><pre id="testout"></pre>'
  + '<script>'
  + 'function H(){return {"x-admin-key":localStorage.getItem("adminkey")||"","Content-Type":"application/json"};}'
  + 'function saveKey(){localStorage.setItem("adminkey",document.getElementById("adminkey").value);load();}'
  + 'async function load(){const r=await fetch("/admin/config",{headers:H()});if(!r.ok){document.getElementById("status").textContent="admin auth failed ("+r.status+")";return;}const c=await r.json();'
  + 'document.getElementById("status").textContent="upstreams="+c.upstreams.length+" provider="+c.provider+" avail="+c.availConfigured+" verdictCache="+c.verdictCacheSize;'
  + 'document.getElementById("provider").value=c.provider||"";document.getElementById("maxcheck").value=c.maxCheck||40;'
  + 'let h="<table><tr><th>Name</th><th>Base</th><th>Key</th><th></th></tr>";'
  + 'c.upstreams.forEach(function(u,i){h+="<tr><td>"+u.name+"</td><td>"+u.base+"</td><td>"+(u.keySet?"set ("+u.keyLen+")":"MISSING")+"</td><td><button onclick=\\"delUp(\'"+u.name.replace(/\'/g,"")+"\')\\">Delete</button></td></tr>";});'
  + 'document.getElementById("ups").innerHTML=h+"</table>";}'
  + 'async function addUp(){const b={name:document.getElementById("upname").value.trim(),base:document.getElementById("upbase").value.trim(),key:document.getElementById("upkey").value.trim()};await fetch("/admin/upstreams",{method:"POST",headers:H(),body:JSON.stringify(b)});load();}'
  + 'async function delUp(n){await fetch("/admin/upstreams/"+encodeURIComponent(n),{method:"DELETE",headers:H()});load();}'
  + 'async function saveSettings(){const b={provider:document.getElementById("provider").value.trim(),maxCheck:parseInt(document.getElementById("maxcheck").value||"40",10),availKey:document.getElementById("availkey").value.trim()};await fetch("/admin/settings",{method:"POST",headers:H(),body:JSON.stringify(b)});load();}'
  + 'async function testSearch(){const q=document.getElementById("tq").value;const r=await fetch("/admin/test",{method:"POST",headers:H(),body:JSON.stringify({t:"tvsearch",q:q,limit:"20"})});const j=await r.json();document.getElementById("testout").textContent=JSON.stringify(j,null,1).slice(0,4000);}'
  + 'document.getElementById("adminkey").value=localStorage.getItem("adminkey")||"";load();'
  + '<\/script></body></html>';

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
  if (u.pathname.indexOf('/admin/') === 0) {
    if (!adminAuthorized(req)) { sendJson(res, 403, { error: 'admin key required' }); return; }
    if (req.method === 'GET' && u.pathname === '/admin/config') { sendJson(res, 200, publicConfig()); return; }
    if (req.method === 'GET' && u.pathname === '/admin/stats') {
      sendJson(res, 200, { verdictCacheSize: verdicts.size, upstreams: cfg.upstreams.length, provider: cfg.provider });
      return;
    }
    if (req.method === 'POST' && u.pathname === '/admin/upstreams') {
      const b = await readBody(req);
      const name = String(b.name || '').trim();
      const base = String(b.base || '').trim().replace(/\/+$/, '');
      const key = String(b.key || '').trim();
      if (!name || !base || !key) { sendJson(res, 400, { error: 'name, base, key required' }); return; }
      const i = cfg.upstreams.findIndex(function (x) { return x.name === name; });
      const entry = { name: name, base: base, key: key };
      if (i >= 0) cfg.upstreams[i] = entry; else cfg.upstreams.push(entry);
      saveConfigFile();
      log('admin upstream saved', name, base);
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
    if (req.method === 'POST' && u.pathname === '/admin/settings') {
      const b = await readBody(req);
      if (typeof b.provider === 'string' && b.provider.trim()) cfg.provider = b.provider.trim();
      if (Number.isFinite(b.maxCheck)) cfg.maxCheck = Math.max(0, Math.min(200, b.maxCheck));
      if (typeof b.availKey === 'string' && b.availKey.trim()) cfg.availKey = b.availKey.trim();
      saveConfigFile();
      log('admin settings saved provider=', cfg.provider, 'maxCheck=', cfg.maxCheck);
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
    send(res, 403, rss([]));
    return;
  }
  const t = String(p.t || 'search');
  if (t === 'caps') { send(res, 200, capsXml()); return; }
  if (t === 'music' || t === 'book' || t === 'get') { send(res, 200, rss([])); return; }
  try {
    const items = await doSearch(p);
    log('search', t, p.q || p.imdbid || p.tvdbid || '-', '->', items.length);
    send(res, 200, rss(items));
  } catch (e) {
    log('search err', String(e).slice(0, 200));
    send(res, 200, rss([]));
  }
}

const server = http.createServer(function (req, res) {
  handle(req, res).catch(function (e) {
    log('handle err', String(e).slice(0, 200));
    try { send(res, 200, rss([])); } catch (e2) { /* ignore */ }
  });
});
server.listen(cfg.port, '0.0.0.0', function () {
  log('listening on 0.0.0.0:' + cfg.port, 'upstreams=', cfg.upstreams.map(function (u) { return u.name; }).join(','),
    'avail=', cfg.availKey ? 'configured' : 'OFF', 'provider=', cfg.provider);
});
