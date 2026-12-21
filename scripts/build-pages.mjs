#!/usr/bin/env node
// Builds the website's generated pages from the app's public data:
//   /bmx-tracks/                         every country
//   /bmx-tracks/<country>/               every state + track in a country
//   /bmx-tracks/<country>/<state>/       every track in a state/region
//   /bmx-tracks/<country>/<state>/<track>/  one track
//   /bmx-frame-size-chart/  and  /bmx-gear-ratio-calculator/
// and rewrites sitemap.xml.
//
// Data: the Supabase RPC get_public_site_data() (app repo migration 169), which
// returns only public places (approved, not private) and approved events. It is
// called with the publishable key the legal pages already use.
//
// Run:  node scripts/build-pages.mjs              (fetches live data)
//       node scripts/build-pages.mjs --data f.json (uses a saved copy)
// The daily GitHub Action (.github/workflows/build-pages.yml) runs it and
// commits only when a page changed. Nothing here is edited by hand: change
// this script, not the generated HTML.

import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SITE = 'https://holeshotbmx.com.au';
const APP_STORE = 'https://apps.apple.com/app/holeshot-bmx/id6786330800';
const PLAY = 'https://play.google.com/store/apps/details?id=com.holeshotbmx.app';
const MIN_TRACKS = 300;          // refuse to publish if the data looks broken
const STATE_INDEX_MIN = 3;       // state pages with fewer tracks are noindex
const NEARBY_TRACK_KM = 150;

// ── data ────────────────────────────────────────────────────────────────
async function loadData() {
  const i = process.argv.indexOf('--data');
  if (i > 0) return JSON.parse(readFileSync(process.argv[i + 1], 'utf8'));
  // Same project + publishable key the legal pages use (public by design).
  const legal = readFileSync(join(ROOT, 'privacy/index.html'), 'utf8');
  const url = process.env.SUPABASE_URL || legal.match(/https:\/\/[a-z0-9]+\.supabase\.co/)?.[0];
  const key = process.env.SUPABASE_PUBLISHABLE_KEY || legal.match(/sb_publishable_[A-Za-z0-9_-]+/)?.[0];
  if (!url || !key) throw new Error('Supabase URL or publishable key not found');
  const res = await fetch(`${url}/rest/v1/rpc/get_public_site_data`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (!res.ok) throw new Error(`get_public_site_data failed: ${res.status} ${await res.text()}`);
  return res.json();
}

// ── helpers ─────────────────────────────────────────────────────────────
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const slug = (s) => String(s ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'other';
const json = (o) => JSON.stringify(o).replace(/</g, '\\u003c');
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const isHttp = (u) => typeof u === 'string' && /^https?:\/\/[^\s"'<>]+$/i.test(u);
// Only real image files (a few uploads saved a browser blob: URL by mistake).
const goodImage = (u) => isHttp(u) && !/blob:/i.test(u) && /\.(png|jpe?g|webp|gif)(\?.*)?$/i.test(u);
const km = (a, b) => {
  const r = Math.PI / 180, dLat = (b.latitude - a.latitude) * r, dLng = (b.longitude - a.longitude) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * r) * Math.cos(b.latitude * r) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
};
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const fmtDate = (iso) => { const d = new Date(iso + 'T00:00:00Z'); return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
const fmtTime = (t) => { if (!t) return ''; const [h, m] = t.split(':').map(Number); return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`; };

const TRACK_TYPE = { racing: 'BMX racing track', supercross: 'BMX Supercross track', pump: 'Pump track', training: 'Training track', jumps: 'Jumps / dirt track', mtb: 'MTB / skills park', other: 'BMX track' };
const ACCESS = { ungated: 'Open to the public', gated: 'Open for club training and racing', private: 'Private', check_online: 'Check the club website' };
const LEVEL = { club: 'Club', regional: 'Regional', state: 'State', national: 'National', international: 'International' };
const EVENT_TYPE = { race: 'Race', gate: 'Gate practice', practice: 'Practice', come_and_try: 'Come and try', clinic: 'Coaching clinic', expo: 'Expo', trade_show: 'Trade show', meeting: 'Meeting', other: 'Event' };
const PLACE_TYPE = { bmx_shop: 'BMX shop', bike_shop: 'Bike shop', coaching: 'Coaching', brand: 'BMX brand' };
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
const typeLabel = (t) => TRACK_TYPE[t.track_type] || 'BMX track';

// ── page shell ──────────────────────────────────────────────────────────
function page({ path, title, description, h1, body, crumbs = [], ld = [], noindex = false, nav }) {
  const url = SITE + path;
  const crumbLd = crumbs.length ? [{
    '@context': 'https://schema.org', '@type': 'BreadcrumbList',
    itemListElement: crumbs.map((c, i) => ({ '@type': 'ListItem', position: i + 1, name: c.name, item: SITE + c.path })),
  }] : [];
  const navLink = (href, label) => `<a href="${href}"${nav === href ? ' aria-current="page"' : ''}>${label}</a>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${esc(title)}</title>
  <meta name="description" content="${esc(description)}">
  <meta name="robots" content="${noindex ? 'noindex, follow' : 'index, follow'}">
  <link rel="canonical" href="${url}">
  <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
  <link rel="icon" type="image/png" sizes="192x192" href="/favicon-192.png">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${url}">
  <meta property="og:title" content="${esc(title)}">
  <meta property="og:description" content="${esc(description)}">
  <meta property="og:image" content="${SITE}/og-image.jpg">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:site_name" content="Holeshot BMX">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:image" content="${SITE}/og-image.jpg">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@700;800&family=Inter:wght@400;600&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/assets/pages.css">
${[...crumbLd, ...ld].map((o) => `  <script type="application/ld+json">${json(o)}</script>`).join('\n')}
</head>
<body>
<header class="site-header">
  <a class="brand" href="/"><img src="/logo.png" width="577" height="397" alt="Holeshot BMX"><span>Holeshot BMX</span></a>
  <nav aria-label="Site">
    ${navLink('/bmx-tracks/', 'BMX tracks')}
    ${navLink('/bmx-frame-size-chart/', 'Frame size chart')}
    ${navLink('/bmx-gear-ratio-calculator/', 'Gear ratio calculator')}
    ${navLink('/', 'The app')}
  </nav>
</header>
<main>
${crumbs.length > 1 ? `  <nav class="crumbs" aria-label="Breadcrumb"><ol>${crumbs.map((c, i) => i === crumbs.length - 1
    ? `<li aria-current="page">${esc(c.name)}</li>` : `<li><a href="${c.path}">${esc(c.name)}</a></li>`).join('')}</ol></nav>` : ''}
  <h1>${h1}</h1>
${body}
${cta()}
</main>
<footer>
  <p class="footer-links">
    <a href="/">Holeshot BMX app</a>
    <a href="/bmx-tracks/">BMX tracks</a>
    <a href="/bmx-frame-size-chart/">Frame size chart</a>
    <a href="/bmx-gear-ratio-calculator/">Gear ratio calculator</a>
    <a href="/support/">Support</a>
    <a href="/privacy/">Privacy Policy</a>
    <a href="/terms/">Terms of Service</a>
    <a href="https://www.instagram.com/holeshotbmxapp/" target="_blank" rel="noopener">Instagram</a>
    <a href="https://www.youtube.com/@HoleshotBMX" target="_blank" rel="noopener">YouTube</a>
  </p>
  <p>© ${new Date().getUTCFullYear()} Holeshot BMX</p>
</footer>
</body>
</html>
`;
}

function cta(text = 'Log your gate and lap times, import Sqorz results, find events and compare your bike setups. Free on iPhone and Android.') {
  return `  <section class="cta">
    <h2>Track every lap with <em>Holeshot BMX</em></h2>
    <p>${text}</p>
    <div class="stores">
      <a class="store" href="${APP_STORE}" rel="noopener"><small>Download on the</small><strong>App Store</strong></a>
      <a class="store" href="${PLAY}" rel="noopener"><small>Get it on</small><strong>Google Play</strong></a>
    </div>
  </section>`;
}

// ── build ───────────────────────────────────────────────────────────────
const data = await loadData();
const tracks = (data.tracks || []).filter((t) => t.name && t.country);
if (tracks.length < MIN_TRACKS) throw new Error(`Only ${tracks.length} tracks returned; refusing to rebuild (expected ${MIN_TRACKS}+).`);

// URLs: unique slugs per country / state / track
const countries = new Map();
for (const t of tracks) {
  const cSlug = slug(t.country);
  if (!countries.has(cSlug)) countries.set(cSlug, { name: t.country, slug: cSlug, states: new Map(), tracks: [] });
  const c = countries.get(cSlug);
  const stName = t.state_region || 'Other';
  const sSlug = slug(stName);
  if (!c.states.has(sSlug)) c.states.set(sSlug, { name: stName, slug: sSlug, tracks: [], used: new Set() });
  const s = c.states.get(sSlug);
  let ts = slug(t.name);
  if (s.used.has(ts)) ts = slug(`${t.name} ${t.city || ''}`);
  let n = 2; const base = ts;
  while (s.used.has(ts)) ts = `${base}-${n++}`;
  s.used.add(ts);
  t.path = `/bmx-tracks/${cSlug}/${sSlug}/${ts}/`;
  t.statePath = `/bmx-tracks/${cSlug}/${sSlug}/`;
  t.countryPath = `/bmx-tracks/${cSlug}/`;
  t.stateName = stName;
  t.hasGeo = Number.isFinite(t.latitude) && Number.isFinite(t.longitude);
  t.indexable = !!(t.address && t.hasGeo);
  s.tracks.push(t);
  c.tracks.push(t);
}
const sortByName = (a, b) => a.name.localeCompare(b.name, 'en');
const countryList = [...countries.values()].sort((a, b) => b.tracks.length - a.tracks.length || a.name.localeCompare(b.name));

const pages = new Map(); // path -> { html, index }
const add = (path, html, index = true) => pages.set(path, { html, index });

const place = (t) => [t.city, t.stateName !== 'Other' ? t.stateName : null].filter(Boolean).join(', ');
const badges = (t) => [t.uci_certified && 'UCI', t.has_8m_gate && '8 m hill', t.floodlit && 'Lights', t.indoor && 'Indoor', t.track_type === 'supercross' && 'Supercross', t.track_type === 'pump' && 'Pump track']
  .filter(Boolean).map((b) => `<span class="tag">${b}</span>`).join('');
const trackLi = (t, showPlace = true) => {
  const next = t.events?.[0];
  const meta = [showPlace && place(t), next && `Next: ${esc(next.title)}, ${fmtDate(next.start_date)}`].filter(Boolean).join(' · ');
  return `<li><a class="name" href="${t.path}">${esc(t.name)}</a>${badges(t)}${meta ? `<div class="meta">${meta}</div>` : ''}</li>`;
};

// /bmx-tracks/
{
  const total = tracks.length;
  const body = `  <p class="lead">${total} BMX tracks in ${countryList.length} countries, from local club tracks and pump tracks to UCI BMX Supercross venues. Each track page has its address and map, the track details, the club's links, upcoming events and the BMX shops nearby.</p>
  <p class="sub">The list comes from the Holeshot BMX app and updates every day. Missing a track? Add it in the app and we'll check it.</p>
  <h2>Choose a <em>country</em></h2>
  <ul class="list cols">
${countryList.map((c) => `    <li><a class="name" href="/bmx-tracks/${c.slug}/">${esc(c.name)}</a><div class="meta">${plural(c.tracks.length, 'track')}</div></li>`).join('\n')}
  </ul>`;
  add('/bmx-tracks/', page({
    path: '/bmx-tracks/', nav: '/bmx-tracks/',
    title: `BMX Tracks Near You: ${total} Tracks in ${countryList.length} Countries | Holeshot BMX`,
    description: `Find a BMX track near you: ${total} BMX racing tracks, Supercross venues and pump tracks in ${countryList.length} countries, with addresses, maps, track details and upcoming events.`,
    h1: 'BMX tracks <em>near you</em>', body,
    crumbs: [{ name: 'Home', path: '/' }, { name: 'BMX tracks', path: '/bmx-tracks/' }],
    ld: [{ '@context': 'https://schema.org', '@type': 'CollectionPage', name: 'BMX tracks', url: SITE + '/bmx-tracks/' }],
  }));
}

// country + state pages
for (const c of countryList) {
  const states = [...c.states.values()].sort((a, b) => b.tracks.length - a.tracks.length || a.name.localeCompare(b.name));
  const upcoming = c.tracks.flatMap((t) => (t.events || []).map((e) => ({ ...e, t }))).sort((a, b) => a.start_date.localeCompare(b.start_date));
  const cCrumbs = [{ name: 'Home', path: '/' }, { name: 'BMX tracks', path: '/bmx-tracks/' }, { name: c.name, path: `/bmx-tracks/${c.slug}/` }];
  const stateWord = /united states|australia/i.test(c.name) ? 'state' : 'region';
  const body = `  <p class="lead">${plural(c.tracks.length, 'BMX track')} in ${esc(c.name)}${states.length > 1 ? ` across ${plural(states.length, stateWord)}` : ''}${c.tracks.some((t) => t.uci_certified) ? `, including ${plural(c.tracks.filter((t) => t.uci_certified).length, 'UCI certified track')}` : ''}. Tap a track for its address, map, details, club links and upcoming events.</p>
${states.length > 1 ? `  <h2>By <em>${stateWord}</em></h2>
  <ul class="list cols">
${states.map((s) => `    <li><a class="name" href="/bmx-tracks/${c.slug}/${s.slug}/">${esc(s.name)}</a><div class="meta">${plural(s.tracks.length, 'track')}</div></li>`).join('\n')}
  </ul>` : ''}
${upcoming.length ? `  <h2>Coming <em>up</em></h2>
  <ul class="list">
${upcoming.slice(0, 8).map((e) => `    <li><span class="name">${esc(e.title)}</span><div class="meta">${fmtDate(e.start_date)} · <a href="${e.t.path}">${esc(e.t.name)}</a></div></li>`).join('\n')}
  </ul>` : ''}
  <h2>All BMX tracks in <em>${esc(c.name)}</em></h2>
${states.map((s) => `  ${states.length > 1 ? `<h3 style="margin-top:22px">${esc(s.name)}</h3>\n  ` : ''}<ul class="list cols">
${s.tracks.sort(sortByName).map((t) => '    ' + trackLi(t, false).replace('</li>', t.city ? `<div class="meta">${esc(t.city)}</div></li>` : '</li>')).join('\n')}
  </ul>`).join('\n')}`;
  add(`/bmx-tracks/${c.slug}/`, page({
    path: `/bmx-tracks/${c.slug}/`, nav: '/bmx-tracks/',
    title: `BMX Tracks in ${c.name} (${c.tracks.length}) | Holeshot BMX`,
    description: `All ${plural(c.tracks.length, 'BMX track')} in ${c.name}: club racing tracks, Supercross venues and pump tracks, with addresses, maps, track details and upcoming BMX events.`,
    h1: `BMX tracks in <em>${esc(c.name)}</em>`, body, crumbs: cCrumbs,
    ld: [{ '@context': 'https://schema.org', '@type': 'ItemList', name: `BMX tracks in ${c.name}`, numberOfItems: c.tracks.length,
      itemListElement: c.tracks.slice(0, 100).map((t, i) => ({ '@type': 'ListItem', position: i + 1, url: SITE + t.path, name: t.name })) }],
  }));

  for (const s of states) {
    const path = `/bmx-tracks/${c.slug}/${s.slug}/`;
    const sUp = s.tracks.flatMap((t) => (t.events || []).map((e) => ({ ...e, t }))).sort((a, b) => a.start_date.localeCompare(b.start_date));
    const where = s.name === 'Other' ? c.name : `${s.name}, ${c.name}`;
    const sBody = `  <p class="lead">${plural(s.tracks.length, 'BMX track')} in ${esc(where)}. Tap a track for its address, map, track details, club links and upcoming events.</p>
  <ul class="list">
${s.tracks.sort(sortByName).map((t) => '    ' + trackLi(t)).join('\n')}
  </ul>
${sUp.length ? `  <h2>Upcoming BMX events in <em>${esc(s.name === 'Other' ? c.name : s.name)}</em></h2>
  <ul class="list">
${sUp.slice(0, 12).map((e) => `    <li><span class="name">${esc(e.title)}</span><div class="meta">${fmtDate(e.start_date)}${e.start_time ? ', ' + fmtTime(e.start_time) : ''} · ${EVENT_TYPE[e.event_type] || 'Event'} · <a href="${e.t.path}">${esc(e.t.name)}</a></div></li>`).join('\n')}
  </ul>` : ''}
  <p class="note">More BMX tracks in <a href="/bmx-tracks/${c.slug}/">${esc(c.name)}</a>.</p>`;
    add(path, page({
      path, nav: '/bmx-tracks/',
      title: `BMX Tracks in ${where} (${s.tracks.length}) | Holeshot BMX`,
      description: `${plural(s.tracks.length, 'BMX track')} in ${where}${s.tracks.length > 1 ? `: ${s.tracks.slice(0, 4).map((t) => t.name).join(', ')}${s.tracks.length > 4 ? ' and more' : ''}` : ''}. Addresses, maps, track details and upcoming events.`,
      h1: `BMX tracks in <em>${esc(s.name === 'Other' ? c.name : s.name)}</em>`, body: sBody,
      crumbs: [...cCrumbs, { name: s.name, path }],
      noindex: s.tracks.length < STATE_INDEX_MIN,
    }), s.tracks.length >= STATE_INDEX_MIN);
  }
}

// track pages
const geoTracks = tracks.filter((t) => t.hasGeo);
for (const t of tracks) {
  const near = t.hasGeo ? geoTracks.filter((o) => o !== t).map((o) => ({ o, d: km(t, o) })).filter((x) => x.d <= NEARBY_TRACK_KM).sort((a, b) => a.d - b.d).slice(0, 6) : [];
  const facts = [
    ['Type', typeLabel(t)],
    t.surface_type && ['Surface', cap(t.surface_type)],
    t.gate_height_m && ['Start hill', `${Number(t.gate_height_m)} m`],
    t.has_8m_gate && ['Pro start hill', '8 m (Supercross)'],
    t.track_length_m && ['Length', `${Number(t.track_length_m)} m`],
    ['Timing system', t.has_timing_system ? 'Yes' : 'Not listed'],
    t.uci_certified && ['UCI certified', 'Yes'],
    ['Lights', t.floodlit ? 'Yes, floodlit' : 'Not listed'],
    t.indoor && ['Indoor', 'Yes'],
    t.access_type && ACCESS[t.access_type] && ['Access', ACCESS[t.access_type]],
    t.top_competition_level && LEVEL[t.top_competition_level] && ['Highest level raced', LEVEL[t.top_competition_level]],
  ].filter(Boolean);
  const mapUrl = t.hasGeo ? `https://www.google.com/maps/search/?api=1&query=${t.latitude},${t.longitude}` : (t.address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(t.address)}` : null);
  const links = [
    isHttp(t.website) && [t.website, 'Club website'],
    isHttp(t.events_link) && t.events_link !== t.website && [t.events_link, /entryboss/i.test(t.events_link) ? 'Entries (EntryBoss)' : /sqorz/i.test(t.events_link) ? 'Results and events (Sqorz)' : 'Events'],
    ...(t.socials || []).filter((s) => isHttp(s.url)).map((s) => [s.url, s.platform || 'Social']),
  ].filter(Boolean);
  const events = (t.events || []);
  const nearby = (t.nearby || []);
  const where = place(t);
  const isClub = /club|bmx/i.test(t.name);
  const intro = `${esc(t.name)} is ${t.track_type === 'pump' ? 'a pump track' : t.track_type === 'supercross' ? 'a BMX Supercross track' : 'a BMX track'}${where ? ` in ${esc(where)}` : ''}, ${esc(t.country)}.`
    + `${t.uci_certified ? ' It is UCI certified.' : ''}${t.has_8m_gate ? ' It has an 8 m pro start hill.' : ''}${t.floodlit ? ' The track is floodlit for night riding.' : ''}`
    + `${events.length ? ` ${plural(events.length, 'event is', 'events are')} coming up.` : ''}`;
  const img = goodImage(t.image) ? t.image : null;
  const body = `  <div class="hero-row">
${img ? `    <div class="logo-tile"><img src="${esc(img)}" alt="${esc(t.name)} logo" width="96" height="96" loading="lazy"></div>\n` : ''}    <div>
      <p class="lead">${intro}</p>
      ${t.address ? `<p class="sub">${esc(t.address)}</p>` : ''}
      <div class="links">
        ${mapUrl ? `<a class="pill" href="${mapUrl}" target="_blank" rel="noopener">Open in Google Maps</a>` : ''}
        ${links.map(([u, l]) => `<a class="pill" href="${esc(u)}" target="_blank" rel="noopener nofollow">${esc(l)}</a>`).join('\n        ')}
      </div>
    </div>
  </div>
  <h2>Track <em>details</em></h2>
  <dl class="facts">
${facts.map(([k, v]) => `    <div class="fact"><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join('\n')}
  </dl>
${events.length ? `  <h2>Upcoming <em>events</em></h2>
  <ul class="list">
${events.map((e) => `    <li><span class="name">${esc(e.title)}</span><div class="meta">${fmtDate(e.start_date)}${e.end_date && e.end_date !== e.start_date ? ' to ' + fmtDate(e.end_date) : ''}${e.start_time ? ', ' + fmtTime(e.start_time) : ''} · ${EVENT_TYPE[e.event_type] || 'Event'}${isHttp(e.url) ? ` · <a href="${esc(e.url)}" target="_blank" rel="noopener nofollow">Details and entry</a>` : ''}</div></li>`).join('\n')}
  </ul>
  <p class="note">Get a reminder before entries close, and see who else is going, in the Holeshot BMX app.</p>` : ''}
${nearby.length ? `  <h2>BMX shops and coaches <em>nearby</em></h2>
  <ul class="list cols">
${nearby.map((n) => `    <li>${isHttp(n.website) ? `<a class="name" href="${esc(n.website)}" target="_blank" rel="noopener nofollow">${esc(n.name)}</a>` : `<span class="name">${esc(n.name)}</span>`}<div class="meta">${PLACE_TYPE[n.place_type] || 'Shop'}${n.city ? ' · ' + esc(n.city) : ''} · ${n.km} km away</div></li>`).join('\n')}
  </ul>` : ''}
${near.length ? `  <h2>Other BMX tracks <em>nearby</em></h2>
  <ul class="list cols">
${near.map(({ o, d }) => `    <li><a class="name" href="${o.path}">${esc(o.name)}</a><div class="meta">${esc(o.city || o.stateName)} · ${Math.round(d)} km away</div></li>`).join('\n')}
  </ul>` : ''}
  <p class="note">Ride here? Log your laps at ${esc(t.name)} and see how you rank on the track leaderboard in the Holeshot BMX app. Something wrong or missing on this page? Use "Suggest an edit" on the track in the app and we'll update it.</p>`;
  const ld = [{
    '@context': 'https://schema.org', '@type': 'SportsActivityLocation',
    name: t.name, url: SITE + t.path, sport: 'BMX racing',
    ...(img ? { image: img } : {}),
    address: { '@type': 'PostalAddress', ...(t.address ? { streetAddress: t.address } : {}), ...(t.city ? { addressLocality: t.city } : {}), ...(t.state_region ? { addressRegion: t.state_region } : {}), addressCountry: t.country },
    ...(t.hasGeo ? { geo: { '@type': 'GeoCoordinates', latitude: t.latitude, longitude: t.longitude } } : {}),
    ...(links.length ? { sameAs: links.map(([u]) => u) } : {}),
    ...(t.floodlit || t.indoor ? { amenityFeature: [t.floodlit && 'Floodlights', t.indoor && 'Indoor'].filter(Boolean).map((n) => ({ '@type': 'LocationFeatureSpecification', name: n, value: true })) } : {}),
  }, ...events.map((e) => ({
    '@context': 'https://schema.org', '@type': 'SportsEvent', name: e.title, sport: 'BMX racing',
    startDate: e.start_date + (e.start_time ? 'T' + e.start_time.slice(0, 5) : ''), ...(e.end_date ? { endDate: e.end_date } : {}),
    eventStatus: 'https://schema.org/EventScheduled', eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
    location: { '@type': 'Place', name: t.name, address: { '@type': 'PostalAddress', ...(t.address ? { streetAddress: t.address } : {}), ...(t.city ? { addressLocality: t.city } : {}), ...(t.state_region ? { addressRegion: t.state_region } : {}), addressCountry: t.country } },
    ...(e.organiser ? { organizer: { '@type': 'Organization', name: e.organiser } } : {}),
    ...(isHttp(e.url) ? { url: e.url } : {}),
  }))];
  add(t.path, page({
    path: t.path, nav: '/bmx-tracks/',
    title: `${t.name}${isClub ? '' : ' BMX track'}${t.city ? ` – ${t.city}` : ''}${t.state_region ? `, ${t.state_region}` : ''} | Holeshot BMX`,
    description: `${t.name}: ${typeLabel(t).toLowerCase()} in ${where || t.country}. Address and map, ${[t.gate_height_m && 'start hill', t.surface_type && 'surface', 'timing', 'lights'].filter(Boolean).join(', ')}${events.length ? ', upcoming events' : ''}${nearby.length ? ' and BMX shops nearby' : ''}.`,
    h1: esc(t.name), body,
    crumbs: [{ name: 'Home', path: '/' }, { name: 'BMX tracks', path: '/bmx-tracks/' }, { name: t.country, path: t.countryPath }, ...(t.stateName !== 'Other' ? [{ name: t.stateName, path: t.statePath }] : []), { name: t.name, path: t.path }],
    ld, noindex: !t.indexable,
  }), t.indexable);
}

// frame size chart
{
  const fs = data.frame_sizes || [];
  const WHEEL = { '16inch': '16" wheels', '18inch': '18" wheels', '20inch': '20" wheels', '24inch': '24" cruisers' };
  const order = ['16inch', '18inch', '20inch', '24inch'];
  const ftIn = (cm) => { const i = Math.round(cm / 2.54); return `${Math.floor(i / 12)}'${i % 12}"`; };
  const height = (f) => f.height_min_cm && f.height_max_cm ? `${f.height_min_cm}–${f.height_max_cm} cm (${ftIn(f.height_min_cm)}–${ftIn(f.height_max_cm)})` : f.height_min_cm ? `${f.height_min_cm} cm+ (${ftIn(f.height_min_cm)}+)` : '';
  const tt = (f) => f.tt_min_in && f.tt_max_in ? (f.tt_min_in === f.tt_max_in ? `${f.tt_min_in}"` : `${f.tt_min_in}–${f.tt_max_in}"`) : '';
  const groups = order.map((w) => [w, fs.filter((f) => f.wheel_size === w).sort((a, b) => (a.tt_min_in ?? 0) - (b.tt_min_in ?? 0))]).filter(([, l]) => l.length);
  const faq = [
    ['What size BMX frame do I need?', 'BMX frames are sized by top tube length. Start with the rider\'s height: a rider around 150 cm usually fits an Expert (about 19 to 19.5 inch top tube), around 165 cm a Pro (about 20.5 to 20.75 inch), and adults from about 175 cm a Pro XL or XXL (21 inch and up). Use the chart above, then try the bike if you can.'],
    ['Are BMX frame sizes the same across brands?', 'No. Each brand names its sizes differently, so one maker\'s Pro XL can be another\'s Pro XXL. Compare the top tube length in inches rather than the size name.'],
    ['Should a growing rider size up?', 'Going up one size gives room to grow, but a frame that is too long makes the bike harder to manual and jump. If a rider sits between two sizes, the smaller frame is usually quicker on the gate and the bigger one more stable at speed.'],
    ['What is a cruiser?', 'A cruiser is a BMX race bike with 24 inch wheels. Cruiser classes are popular with taller riders and adults, and cruiser frames use their own sizes.'],
  ];
  const body = `  <p class="lead">Pick the right BMX race frame from the rider's height. BMX frames are sized by top tube length, from micro minis on 16" wheels up to Pro XXXXXL and 24" cruisers. These ranges are the median of several makers' own size guides, the same data the Holeshot BMX app uses for its frame size recommendations.</p>
${groups.map(([w, l]) => `  <h2>${WHEEL[w]}</h2>
  <div class="table-wrap"><table>
    <thead><tr><th>Size</th><th>Top tube</th><th>Rider height</th><th>Typical age</th></tr></thead>
    <tbody>
${l.map((f) => `      <tr><td>${esc(f.size_name)}</td><td>${tt(f)}</td><td>${height(f)}</td><td>${esc(f.age_range || '')}</td></tr>`).join('\n')}
    </tbody>
  </table></div>`).join('\n')}
  <h2>How to <em>choose</em></h2>
${faq.map(([q, a]) => `  <h3 style="margin-top:18px">${esc(q)}</h3>\n  <p>${esc(a)}</p>`).join('\n')}
  <p class="note">In the Holeshot BMX app, add your rider's height, inseam, age and level to get a best-fit frame size plus the sizes either side worth trying. Pick your bike's brand and model and it shows that maker's own size names. Looking for gearing? See the <a href="/bmx-gear-ratio-calculator/">BMX gear ratio calculator</a>.</p>`;
  add('/bmx-frame-size-chart/', page({
    path: '/bmx-frame-size-chart/', nav: '/bmx-frame-size-chart/',
    title: 'BMX Frame Size Chart by Rider Height (Micro to Pro XXL & Cruiser) | Holeshot BMX',
    description: 'BMX race frame size chart: top tube length and rider height for every size from 16" micro mini to Pro XXXXXL and 24" cruisers, with tips on choosing between sizes.',
    h1: 'BMX frame size <em>chart</em>', body,
    crumbs: [{ name: 'Home', path: '/' }, { name: 'BMX frame size chart', path: '/bmx-frame-size-chart/' }],
    ld: [{ '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) }],
  }));
}

// gear ratio calculator
{
  const gr = (data.gear_ranges || []).filter((r) => r.output_variable === 'gear_inches');
  const WHEEL = { '16inch': '16"', '18inch': '18"', '20inch': '20"', '24inch': '24" cruiser' };
  const order = ['16inch', '18inch', '20inch', '24inch'];
  const rows = order.flatMap((w) => gr.filter((r) => r.wheel_size === w).sort((a, b) => a.input_min - b.input_min));
  const common = [[36, 16], [38, 16], [40, 16], [41, 16], [42, 16], [43, 16], [44, 16], [45, 16], [39, 15], [42, 15], [43, 15], [44, 15], [33, 13], [36, 14], [28, 12], [25, 10]]
    .map(([c, s]) => ({ c, s, gi: (c / s) * 20 })).sort((a, b) => a.gi - b.gi);
  const faq = [
    ['What are gear inches on a BMX?', 'Gear inches = chainring teeth ÷ sprocket teeth × wheel diameter in inches. On a 20 inch BMX, a 44/16 gear is 44 ÷ 16 × 20 = 55 gear inches. Riders with the same gear inches cover the same distance per pedal turn, whatever the tooth counts.'],
    ['What is rollout?', 'Rollout is how far the bike travels for one full turn of the cranks: gear inches × π. 55 gear inches is about 172.8 inches, or 4.39 m. Measured with your real tyre, rollout is the most accurate way to compare setups, because tyre size changes the wheel diameter.'],
    ['What gear ratio should a BMX racer run?', 'It depends on the rider\'s size, strength and the track. Most adult 20 inch racers run between about 54 and 58 gear inches, juniors less. Lighter gearing helps the gate and short straights; bigger gearing helps long, fast tracks. The table below shows typical ranges by frame size.'],
    ['Does a smaller chainring and sprocket change anything?', 'Same ratio, same gear inches: 44/16 and 33/12 both give 55 gear inches. Smaller combinations save a little weight and clear obstacles better; bigger ones last longer and run smoother.'],
  ];
  const body = `  <p class="lead">Work out gear inches and rollout for any BMX chainring and sprocket, then compare with the typical range for the rider's frame size.</p>
  <div class="card" id="calc">
    <div class="calc">
      <div><label for="cr">Chainring (teeth)</label><input id="cr" type="number" inputmode="numeric" min="20" max="60" value="44"></div>
      <div><label for="sp">Rear sprocket (teeth)</label><input id="sp" type="number" inputmode="numeric" min="8" max="24" value="16"></div>
      <div><label for="wh">Wheel</label><select id="wh">
        <option value="16">16"</option><option value="18">18"</option><option value="20" selected>20"</option><option value="20.75">20" OS20 (20 x 1-3/8 to 1-1/2)</option><option value="24">24" cruiser</option>
      </select></div>
    </div>
    <dl class="calc-out">
      <div class="fact"><dt>Gear ratio</dt><dd id="o-ratio">2.75</dd></div>
      <div class="fact"><dt>Gear inches</dt><dd id="o-gi">55.0"</dd></div>
      <div class="fact"><dt>Rollout</dt><dd id="o-ro">172.8" / 4.39 m</dd></div>
    </dl>
    <p class="note" id="o-fit"></p>
  </div>
  <h2>Typical gear inches by <em>frame size</em></h2>
  <div class="table-wrap"><table>
    <thead><tr><th>Frame size</th><th>Wheel</th><th>Rider height</th><th>Gear inches</th><th>Tip</th></tr></thead>
    <tbody>
${rows.map((r) => `      <tr><td>${esc(r.label)}</td><td>${WHEEL[r.wheel_size] || ''}</td><td>${r.input_max >= 999 ? `${r.input_min} cm+` : `${r.input_min}–${r.input_max} cm`}</td><td>${r.output_min}–${r.output_max}"</td><td style="white-space:normal;min-width:240px">${esc(r.description || '')}</td></tr>`).join('\n')}
    </tbody>
  </table></div>
  <h2>Common 20" BMX <em>gear ratios</em></h2>
  <div class="table-wrap"><table>
    <thead><tr><th>Gear</th><th>Ratio</th><th>Gear inches</th><th>Rollout</th></tr></thead>
    <tbody>
${common.map(({ c, s, gi }) => `      <tr><td>${c}/${s}</td><td>${(c / s).toFixed(3)}</td><td>${gi.toFixed(1)}"</td><td>${(gi * Math.PI).toFixed(1)}" / ${(gi * Math.PI * 0.0254).toFixed(2)} m</td></tr>`).join('\n')}
    </tbody>
  </table></div>
  <h2>Gearing <em>questions</em></h2>
${faq.map(([q, a]) => `  <h3 style="margin-top:18px">${esc(q)}</h3>\n  <p>${esc(a)}</p>`).join('\n')}
  <p class="note">The Holeshot BMX app's rollout calculator starts from your own bike and tyre (with real tyre circumference), lists similar gearing combos, and shows which gearing was fastest for you at each track. Sizing a new bike? See the <a href="/bmx-frame-size-chart/">BMX frame size chart</a>.</p>
  <script>
  (function () {
    var R = ${json(rows.map((r) => ({ l: r.label, w: parseInt(r.wheel_size, 10), lo: r.output_min, hi: r.output_max })))};
    function $(id) { return document.getElementById(id); }
    function run() {
      var c = +$('cr').value, s = +$('sp').value, w = +$('wh').value;
      if (!(c > 0 && s > 0 && w > 0)) return;
      var ratio = c / s, gi = ratio * w, ro = gi * Math.PI;
      $('o-ratio').textContent = ratio.toFixed(3);
      $('o-gi').textContent = gi.toFixed(1) + '"';
      $('o-ro').textContent = ro.toFixed(1) + '" / ' + (ro * 0.0254).toFixed(2) + ' m';
      var wn = Math.floor(w), fit = R.filter(function (r) { return r.w === (wn === 20 ? 20 : wn) && gi >= r.lo && gi <= r.hi; }).map(function (r) { return r.l; });
      $('o-fit').textContent = fit.length ? 'In the typical range for: ' + fit.join(', ') + '.' : 'Outside the typical ranges in the table below for this wheel size.';
    }
    ['cr', 'sp', 'wh'].forEach(function (id) { $(id).addEventListener('input', run); });
    run();
  })();
  </script>`;
  add('/bmx-gear-ratio-calculator/', page({
    path: '/bmx-gear-ratio-calculator/', nav: '/bmx-gear-ratio-calculator/',
    title: 'BMX Gear Ratio & Rollout Calculator (Gear Inches Chart) | Holeshot BMX',
    description: 'Free BMX gear ratio calculator: gear inches and rollout for any chainring and sprocket, common 20" BMX ratios, and the typical gear range for every frame size from micro to Pro XXL.',
    h1: 'BMX gear ratio <em>calculator</em>', body,
    crumbs: [{ name: 'Home', path: '/' }, { name: 'BMX gear ratio calculator', path: '/bmx-gear-ratio-calculator/' }],
    ld: [
      { '@context': 'https://schema.org', '@type': 'WebApplication', name: 'BMX gear ratio calculator', url: SITE + '/bmx-gear-ratio-calculator/', applicationCategory: 'SportsApplication', operatingSystem: 'Any', offers: { '@type': 'Offer', price: '0', priceCurrency: 'AUD' } },
      { '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) },
    ],
  }));
}

// ── write ───────────────────────────────────────────────────────────────
const fileOf = (p) => join(ROOT, p, 'index.html');
const today = new Date().toISOString().slice(0, 10);
const oldSitemap = existsSync(join(ROOT, 'sitemap.xml')) ? readFileSync(join(ROOT, 'sitemap.xml'), 'utf8') : '';
const oldLastmod = new Map([...oldSitemap.matchAll(/<loc>([^<]+)<\/loc>\s*<lastmod>([^<]+)<\/lastmod>/g)].map((m) => [m[1], m[2]]));
const oldHtml = new Map();
for (const p of pages.keys()) if (existsSync(fileOf(p))) oldHtml.set(p, readFileSync(fileOf(p), 'utf8'));

// The whole /bmx-tracks/ tree is regenerated, so removed tracks disappear.
rmSync(join(ROOT, 'bmx-tracks'), { recursive: true, force: true });
let changed = 0;
for (const [p, { html }] of pages) {
  mkdirSync(join(ROOT, p), { recursive: true });
  writeFileSync(fileOf(p), html);
  if (oldHtml.get(p) !== html) changed++;
}

// sitemap: hand-made pages first (kept from the old sitemap), then generated ones.
const STATIC = ['/', '/support/', '/privacy/', '/terms/'];
const entry = (loc, lastmod, freq, prio) => `  <url>\n    <loc>${loc}</loc>\n    <lastmod>${lastmod}</lastmod>\n    <changefreq>${freq}</changefreq>\n    <priority>${prio}</priority>\n  </url>`;
const urls = STATIC.map((p) => entry(SITE + p, oldLastmod.get(SITE + p) || today, p === '/' ? 'weekly' : 'monthly', p === '/' ? '1.0' : '0.5'));
for (const [p, { html, index }] of pages) {
  if (!index) continue;
  const loc = SITE + p;
  const lastmod = oldHtml.get(p) === html && oldLastmod.get(loc) ? oldLastmod.get(loc) : today;
  const depth = p.split('/').filter(Boolean).length;
  urls.push(entry(loc, lastmod, depth >= 4 ? 'weekly' : 'daily', p.startsWith('/bmx-tracks/') ? (depth === 1 ? '0.9' : depth === 2 ? '0.8' : depth === 3 ? '0.7' : '0.6') : '0.8'));
}
writeFileSync(join(ROOT, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`);

// Changed URLs for IndexNow (Bing, Yandex, Seznam…), read by the workflow.
const changedUrls = [...pages].filter(([p, { html, index }]) => index && (process.env.INDEXNOW_ALL === '1' || oldHtml.get(p) !== html)).map(([p]) => SITE + p);
writeFileSync(join(ROOT, '.indexnow-urls.json'), JSON.stringify(changedUrls.slice(0, 10000)));
const indexed = [...pages.values()].filter((x) => x.index).length;
console.log(`Built ${pages.size} pages (${indexed} in the sitemap), ${changed} changed. ${tracks.length} tracks in ${countryList.length} countries.`);
