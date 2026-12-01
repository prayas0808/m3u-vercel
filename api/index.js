const e = encodeURIComponent;
const E = process.env;
const clean = s => String(s == null ? '' : s).replace(/"/g, "'").replace(/[\r\n]+/g, ' ');
const uaOf = c => c.ua || ('Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) ' + c.model + ' stbapp ver: 4 rev: 1812 Safari/533.3');
const urlOf = r => ((r && r.cmd) || '').replace(/^(ffmpeg|ffrt\d?|auto)\s+/, '').trim();
let TOK = { t: '', exp: 0 };
let PLC = { text: '', exp: 0 };
let BLOCK = 0;

async function call(c, token, qs) {
  if (Date.now() < BLOCK) throw new Error('Portal is rate-limiting; paused for ' + Math.ceil((BLOCK - Date.now()) / 60000) + ' more minutes');
  const base = c.portal.trim().replace(/\/+$/, '').replace(/\/c$/, '') + '/server/load.php';
  const h = { 'User-Agent': uaOf(c), 'X-User-Agent': 'Model: ' + c.model + '; Link: WiFi', Accept: '*/*',
    Cookie: 'mac=' + c.mac + '; stb_lang=en; timezone=GMT' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(base + '?' + qs + '&JsHttpRequest=1-xml', { headers: h });
  const t = await r.text();
  if (r.status === 429) {
    const ra = parseInt(r.headers.get('retry-after') || '600', 10);
    BLOCK = Date.now() + Math.min(isNaN(ra) ? 600 : ra, 3600) * 1000;
  }
  try { return JSON.parse(t).js; } catch (x) {
    const ra = r.headers.get('retry-after');
    throw new Error('Portal replied HTTP ' + r.status + (ra ? ' (retry after ' + ra + 's)' : '') + ': ' + t.slice(0, 120).replace(/\s+/g, ' '));
  }
}
function profileQs(c) {
  return 'type=stb&action=get_profile&hd=1&auth_second_step=0&client_type=STB&num_banks=2&video_out=hdmi&stb_type=' + e(c.model)
    + (c.sn ? '&sn=' + e(c.sn) : '') + (c.did ? '&device_id=' + e(c.did) : '')
    + (c.did2 ? '&device_id2=' + e(c.did2) : '') + (c.sig ? '&signature=' + e(c.sig) : '');
}
async function auth(c, force) {
  if (!force && TOK.t && Date.now() < TOK.exp) return TOK.t;
  const h = await call(c, '', 'type=stb&action=handshake&token=');
  const token = h && h.token;
  if (!token) throw new Error('Handshake failed');
  try { await call(c, token, profileQs(c)); } catch (x) {}
  TOK = { t: token, exp: Date.now() + 15 * 60 * 1000 };
  return token;
}
async function api(c, qs) {
  let token = await auth(c);
  try { return await call(c, token, qs); }
  catch (x) {
    if (!/Authorization failed|HTTP 401|HTTP 403/i.test(x.message)) throw x;
    token = await auth(c, true);
    return await call(c, token, qs);
  }
}
async function channels(c) {
  const g = await api(c, 'type=itv&action=get_genres');
  const gm = {}; (Array.isArray(g) ? g : []).forEach(x => { gm[x.id] = x.title; });
  const r = await api(c, 'type=itv&action=get_all_channels');
  return { gm, data: (r && r.data) || [] };
}
async function makeLink(c, cmd) {
  const q = 'type=itv&action=create_link&forced_title=&disable_ad=0&download=0&series=&cmd=' + e(cmd);
  let url = urlOf(await api(c, q));
  if (!/^https?:\/\//.test(url)) { const t = await auth(c, true); url = urlOf(await call(c, t, q)); }
  if (!/^https?:\/\//.test(url)) throw new Error('Portal returned no stream link');
  return url;
}

module.exports = async (req, res) => {
  const txt = { 'Content-Type': 'text/plain; charset=utf-8' };
  const send = (s, b, h) => { res.writeHead(s, h || txt); res.end(b); };
  const c = { portal: E.STALKER_PORTAL, mac: E.STALKER_MAC, key: E.STALKER_KEY,
    sn: E.STALKER_SN || '', did: E.STALKER_DID || '', did2: E.STALKER_DID2 || '',
    sig: E.STALKER_SIG || '', model: E.STALKER_MODEL || 'MAG270', ua: E.STALKER_UA || '' };
  if (!c.portal || !c.mac || !c.key) return send(500, 'Set STALKER_PORTAL, STALKER_MAC and STALKER_KEY in Vercel environment variables, then redeploy.');
  const q = req.query || {};
  if (q.key !== c.key) return send(401, 'Invalid key');
  const origin = 'https://' + (req.headers['x-forwarded-host'] || req.headers.host);
  try {
    if (q.a === 'check') {
      await auth(c, true);
      return send(200, 'OK: logged in, model ' + c.model);
    }
    if (q.a === 'info') {
      const out = {};
      for (const [name, qs] of [['profile', profileQs(c)], ['main_info', 'type=account_info&action=get_main_info']]) {
        try {
          const r = await api(c, qs);
          const keep = {};
          if (r && typeof r === 'object') Object.keys(r).forEach(k => {
            if (/expir|end|date|tariff|status|created/i.test(k) && !/pass/i.test(k)) keep[k] = r[k];
          });
          out[name] = keep;
        } catch (x) { out[name] = 'failed: ' + x.message; }
      }
      return send(200, JSON.stringify(out, null, 1));
    }
    if (q.a === 'play') {
      if (!q.cmd) return send(400, 'cmd required');
      const url = await makeLink(c, q.cmd);
      return send(302, '', { Location: url, 'Cache-Control': 'no-store' });
    }
    if (q.a === 'playlist') {
      if (!PLC.text || Date.now() > PLC.exp) {
        try {
          const { gm, data } = await channels(c);
          let out = '#EXTM3U\n';
          data.forEach(x => {
            const logo = /^https?:\/\//.test(x.logo || '') ? x.logo : '';
            out += '#EXTINF:-1 tvg-id="' + clean(x.id) + '" tvg-name="' + clean(x.name) + '" tvg-logo="' + logo
              + '" group-title="' + clean(gm[x.tv_genre_id] || 'Other') + '",' + clean(x.name) + '\n'
              + origin + '/play?key=' + e(c.key) + '&cmd=' + e(x.cmd) + '\n';
          });
          PLC = { text: out, exp: Date.now() + 6 * 60 * 60 * 1000 };
        } catch (x) {
          if (!PLC.text) throw x;
          PLC.exp = Date.now() + 5 * 60 * 1000;
        }
      }
      return send(200, PLC.text, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 's-maxage=3600' });
    }
    return send(404, 'Use /check, /info or /playlist.m3u with ?key=YOUR_KEY');
  } catch (x) {
    console.error('ERR ' + q.a + ' ' + x.message);
    return send(500, 'Error: ' + x.message);
  }
};
