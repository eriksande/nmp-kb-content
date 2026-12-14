#!/usr/bin/env node
// NMP Knowledge Base sync: mirrors https://help.leadconnectorhq.com/support/solutions into ./data
// for kb.networkmarketerpro.com (AI Studio project "NMP Knowledge Base", which reads these files at runtime).
//
//   node scripts/sync.mjs            weekly run: re-crawls the structure, re-downloads only new or changed articles
//   node scripts/sync.mjs --full     re-downloads every article
//   node scripts/sync.mjs --dry-run  reports what would change, writes nothing
//
// Output (all under data/):
//   index.json          categories > folders > (subfolders) > articles, in the source's order, plus totals
//   articles/<id>.json  one article: title, category/folder path, source modified date, cleaned HTML, headings
//   search.json         compact search index (title, path, headings, opening text)
//   changes.json        new / edited / removed articles, newest first, last 90 days
// Content is copied word for word; images and videos keep pointing at HighLevel's servers.

import * as cheerio from 'cheerio';
import { mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

const BASE = 'https://help.leadconnectorhq.com';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DATA = path.join(ROOT, 'data');
const ART = path.join(DATA, 'articles');
const FULL = process.argv.includes('--full');
const DRY = process.argv.includes('--dry-run');
const CONCURRENCY = 4;
const now = new Date().toISOString();

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(url) {
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(BASE + url, { headers: { 'user-agent': 'NMP-KB-sync/1.0 (+https://kb.networkmarketerpro.com)' } });
      if (r.status === 404) return null;
      if (r.ok) return cheerio.load(await r.text());
      if (r.status === 429 || r.status >= 500) { await sleep(2000 * (i + 1)); continue; }
      throw new Error(`HTTP ${r.status}`);
    } catch (e) { if (i === 4) throw new Error(`${url}: ${e.message}`); await sleep(1500 * (i + 1)); }
  }
}
async function pool(items, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}
const clean = s => (s || '').replace(/\s+/g, ' ').trim();
const idOf = href => (href.match(/\/(?:folders|articles)\/(\d+)/) || href.match(/\/solutions\/(\d+)/) || [])[1];
// "Wed, 25 Jun, 2025 at  5:50 AM" -> ISO (source times are shown without a zone; kept as given)
function parseDate(s) {
  const m = clean(s).match(/(\d{1,2}) (\w{3}), (\d{4}) at (\d{1,2}):(\d{2}) (AM|PM)/);
  if (!m) return null;
  const mon = 'JanFebMarAprMayJunJulAugSepOctNovDec'.indexOf(m[2]) / 3;
  let h = +m[4] % 12; if (m[6] === 'PM') h += 12;
  return new Date(Date.UTC(+m[3], mon, +m[1], h, +m[5])).toISOString().slice(0, 16);
}

// ---- 1. structure ----
async function crawlFolder(id) {
  const items = []; let name = null;
  for (let page = 1; ; page++) {
    const $ = await get(`/support/solutions/folders/${id}` + (page > 1 ? `/page/${page}` : ''));
    if (!$) break;
    name ??= clean($('h2.heading').first().text());
    $('.c-article-row').each((_, row) => {
      const a = $(row).find('a').first(); const href = a.attr('href') || '';
      const date = parseDate($(row).find('.help-text').text());
      if (href.includes('/folders/')) items.push({ type: 'folder', id: idOf(href), name: clean(a.text()) });
      else if (href.includes('/articles/')) items.push({ type: 'article', id: idOf(href), slug: href.split('/articles/')[1], title: clean(a.text()), date });
    });
    if (!$('a').filter((_, a) => /Next/.test($(a).text()) && /\/page\//.test($(a).attr('href') || '')).length) break;
  }
  for (const it of items) if (it.type === 'folder') Object.assign(it, await crawlFolder(it.id), { type: 'folder', id: it.id });
  return { name, items };
}
async function crawl() {
  const $ = await get('/support/solutions');
  const cats = []; const seen = new Set();
  $('a[href]').each((_, a) => { const h = $(a).attr('href'); if (/^\/support\/solutions\/\d+$/.test(h) && !seen.has(h)) { seen.add(h); cats.push({ id: idOf(h), name: clean($(a).text()) }); } });
  const out = [];
  for (const c of cats) {
    const $c = await get(`/support/solutions/${c.id}`);
    const fids = []; $c('a[href*="/folders/"]').each((_, a) => { const id = idOf($c(a).attr('href')); if (id && !fids.includes(id)) fids.push(id); });
    const folders = await pool(fids, async id => ({ id, ...(await crawlFolder(id)) }));
    // a category page also links subfolders; keep only top-level folders
    const nested = new Set(); const mark = items => items.forEach(x => { if (x.type === 'folder') { nested.add(x.id); mark(x.items); } });
    folders.forEach(f => mark(f.items));
    out.push({ id: c.id, name: c.name, folders: folders.filter(f => !nested.has(f.id) && f.name) });
  }
  return out;
}

// ---- 2. one article ----
// plain text with a space between blocks (for search snippets)
export function plainText(html) {
  const $ = cheerio.load(`<div id="x">${html}</div>`);
  $('#x').find('p, li, h1, h2, h3, h4, h5, h6, div, td, th, br, tr').each((_, el) => { $(el).append(' '); });
  return clean($('#x').text());
}
// Every link that points at the source help site is turned into a link inside the NMP KB (Rick, 2026-12-14):
// same-page "#section" links stay on the page; articles -> /article/<id>; categories/folders -> /category/<id>;
// source links that are dead or unpublished -> a KB search for their topic, or plain text when there is no topic.
export function rewriteLink(href, articleMap, folderCats) {
  href = (href || '').trim();
  if (!href) return null;
  if (href.startsWith('#')) return { href };
  if (/^\/(article|category|search)(\/|\?|$)/.test(href) || href === '/') return { href };   // already a KB link
  let u; try { u = new URL(href, BASE + '/support/solutions/'); } catch { return { href, external: true }; }
  if (!/(^|\.)help\.leadconnectorhq\.com$/.test(u.host)) return { href: u.href, external: !/^mailto:|^tel:/.test(u.href) };
  const p = u.pathname.replace(/^\/[a-z]{2}(-[a-z]{2})?\//i, '/');           // drop a language prefix like /en/
  const hash = u.hash || '';
  if (/^\/support\/solutions\/?$/.test(p)) return hash ? { href: hash } : { href: '/' };   // source wrote "#x" relative to /support/solutions/
  let m;
  if ((m = p.match(/\/support\/solutions\/articles\/(\d+)(?:-([^/]*))?/))) {
    if (articleMap.has(m[1])) return { href: `/article/${m[1]}${hash}` };
    const words = (m[2] || '').replace(/-/g, ' ').trim();
    return words ? { href: `/search?q=${encodeURIComponent(words)}` } : null;
  }
  if ((m = p.match(/\/support\/solutions\/folders\/(\d+)/))) return folderCats.has(m[1]) ? { href: `/category/${folderCats.get(m[1])}` } : { href: '/' };
  if ((m = p.match(/\/support\/solutions\/(\d+)/))) return { href: folderCats.has('cat:' + m[1]) ? `/category/${m[1]}` : '/' };
  return null;                                                             // anything else on the source site (placeholders, portal pages)
}

function cleanBody($, body, articleMap, folderCats) {
  body.find('script, style, noscript').remove();
  body.find('*').each((_, el) => {
    for (const name of Object.keys(el.attribs || {})) {
      if (/^on/i.test(name) || name === 'style' && /expression|javascript:/i.test(el.attribs[name])) delete el.attribs[name];
    }
  });
  body.find('a[href]').each((_, a) => {
    const r = rewriteLink($(a).attr('href'), articleMap, folderCats);
    if (r === null) { $(a).replaceWith($(a).contents()); return; }           // dead source link: keep the words, drop the link
    $(a).attr('href', r.href);
    if (r.external) $(a).attr('target', '_blank').attr('rel', 'noopener'); else $(a).removeAttr('target').removeAttr('rel');
  });
  body.find('img[src]').each((_, i) => { try { $(i).attr('src', new URL($(i).attr('src'), BASE).href); } catch {} $(i).attr('loading', 'lazy'); });
  body.find('iframe[src]').each((_, f) => { try { $(f).attr('src', new URL($(f).attr('src'), BASE).href); } catch {} });
  return body;
}
async function fetchArticle(meta, articleMap, folderCats) {
  const $ = await get(`/support/solutions/articles/${meta.slug}`);
  if (!$) return null;
  const body = $('#article-body').first();
  const headings = []; body.find('h2, h3').each((_, h) => { const t = clean($(h).text()); if (t && headings.length < 40) headings.push({ level: +h.tagName[1], text: t }); });
  cleanBody($, body, articleMap, folderCats);
  const modText = clean(($('body').text().match(/Modified on:[^\n]*?(AM|PM)/) || [''])[0]).replace(/^Modified on:\s*/, '');
  return {
    // the heading also holds the source's "Print" button: take only its own text
    id: meta.id, slug: meta.slug, title: clean($('h2.heading').first().clone().children().remove().end().text()).replace(/\s*Print$/, '') || meta.title,
    modified: parseDate(modText) || meta.date, modifiedText: modText,
    html: body.html()?.trim() || '', text: plainText(body.html() || '').slice(0, 1200), headings,
    source: `${BASE}/support/solutions/articles/${meta.slug}`,
  };
}

// ---- 3. run ----
async function main() {
  await mkdir(ART, { recursive: true });
  const prevIndex = existsSync(path.join(DATA, 'index.json')) ? JSON.parse(await readFile(path.join(DATA, 'index.json'), 'utf8')) : null;
  const prevDates = new Map(); const prevTitles = new Map();
  const flat = (items, fn) => items.forEach(x => x.type === 'article' ? fn(x) : flat(x.items, fn));
  prevIndex?.categories.forEach(c => c.folders.forEach(f => flat(f.items, a => { prevDates.set(a.id, a.date); prevTitles.set(a.id, a.title); })));

  console.log('Crawling structure…');
  const categories = await crawl();
  const all = []; const articleMap = new Map();
  for (const c of categories) for (const f of c.folders) {
    const walk = (items, trail) => items.forEach(x => {
      if (x.type === 'folder') walk(x.items, [...trail, x.name]);
      else if (!articleMap.has(x.id)) { const m = { ...x, category: c.name, categoryId: c.id, folderId: f.id, path: trail }; articleMap.set(x.id, m); all.push(m); }
    });
    walk(f.items, [f.name]);
  }
  const folderCats = new Map();
  for (const c of categories) { folderCats.set('cat:' + c.id, c.id); const mark = (id, items) => { folderCats.set(id, c.id); items.forEach(x => x.type === 'folder' && mark(x.id, x.items)); }; c.folders.forEach(f => mark(f.id, f.items)); }
  if (all.length < 500) throw new Error(`only ${all.length} articles found; the source layout may have changed, so nothing was written`);

  const toFetch = all.filter(a => FULL || !prevDates.has(a.id) || prevDates.get(a.id) !== a.date || !existsSync(path.join(ART, `${a.id}.json`)));
  const removed = [...prevDates.keys()].filter(id => !articleMap.has(id));
  console.log(`${all.length} articles; ${toFetch.length} to download; ${removed.length} removed`);

  const changes = [];
  let done = 0;
  await pool(toFetch, async meta => {
    const art = await fetchArticle(meta, articleMap, folderCats);
    if (++done % 50 === 0) console.log(`  ${done}/${toFetch.length}`);
    if (!art) return;
    Object.assign(art, { category: meta.category, categoryId: meta.categoryId, folderId: meta.folderId, path: meta.path });
    if (!DRY) await writeFile(path.join(ART, `${meta.id}.json`), JSON.stringify(art));
    if (prevIndex && !FULL) changes.push({ id: meta.id, title: art.title, category: meta.category, type: prevDates.has(meta.id) ? 'edited' : 'new', date: now.slice(0, 10) });
  });
  for (const id of removed) {
    changes.push({ id, title: prevTitles.get(id), type: 'removed', date: now.slice(0, 10) });
    if (!DRY) await rm(path.join(ART, `${id}.json`), { force: true });
  }

  // search index from every article file
  const search = [];
  for (const a of all) {
    const file = path.join(ART, `${a.id}.json`);
    if (!existsSync(file)) continue;
    const j = JSON.parse(await readFile(file, 'utf8'));
    search.push({ id: a.id, t: j.title, c: a.category, p: a.path.join(' › '), h: j.headings.map(h => h.text).join(' | '), x: j.text.slice(0, 600) });
  }
  const strip = items => items.map(x => x.type === 'folder' ? { type: 'folder', id: x.id, name: x.name, count: countA(x.items), items: strip(x.items) } : { type: 'article', id: x.id, title: x.title, date: x.date });
  const countA = items => items.reduce((n, x) => n + (x.type === 'article' ? 1 : countA(x.items)), 0);
  const index = {
    source: `${BASE}/support/solutions`, syncedAt: now,
    totals: { categories: categories.length, articles: all.length },
    categories: categories.map(c => ({ id: c.id, name: c.name, count: c.folders.reduce((n, f) => n + countA(f.items), 0), folders: c.folders.map(f => ({ id: f.id, name: f.name, count: countA(f.items), items: strip(f.items) })) })),
  };
  const prevChanges = existsSync(path.join(DATA, 'changes.json')) ? JSON.parse(await readFile(path.join(DATA, 'changes.json'), 'utf8')).changes : [];
  const cutoff = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);
  const changeLog = { syncedAt: now, changes: [...changes.sort((a, b) => a.type.localeCompare(b.type)), ...prevChanges].filter(c => c.date >= cutoff) };

  const summary = `${changes.filter(c => c.type === 'new').length} new, ${changes.filter(c => c.type === 'edited').length} edited, ${removed.length} removed (${all.length} articles in ${categories.length} categories)`;
  if (DRY) { console.log('DRY RUN:', summary); return; }
  // sanity check: every listed article has a file
  const missing = all.filter(a => !existsSync(path.join(ART, `${a.id}.json`)));
  if (missing.length) console.warn(`WARNING: ${missing.length} articles could not be downloaded: ${missing.slice(0, 10).map(a => a.id).join(', ')}`);
  for (const f of await readdir(ART)) if (!articleMap.has(f.replace('.json', ''))) await rm(path.join(ART, f));
  await writeFile(path.join(DATA, 'index.json'), JSON.stringify(index));
  await writeFile(path.join(DATA, 'search.json'), JSON.stringify(search));
  await writeFile(path.join(DATA, 'changes.json'), JSON.stringify(changeLog));
  await writeFile(path.join(ROOT, 'last-sync.txt'), `${now}\n${summary}\n${changes.map(c => `${c.type}\t${c.id}\t${c.title}`).join('\n')}\n`);
  console.log('Done:', summary);
}
if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) main().catch(e => { console.error('SYNC FAILED:', e.message); process.exit(1); });
