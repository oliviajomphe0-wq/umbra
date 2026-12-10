// Neutral content engine: strict front-matter parsing and validation,
// collection loading, a reloadable content store, and safe Markdown
// rendering. Originally built for the Guide (now retired; its articles
// live unserved in content/archive/guide/) and retained for reuse by
// upcoming spaces.
//
// A broken file raises a ContentError naming the file, the field and the
// reason. Callers decide the failure policy: the store below logs the
// error and keeps any previously loaded content live, so a failed reload
// never takes working content down. `npm run check-content` runs the
// archived-article loader standalone for a loud, scriptable check.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import MarkdownIt from 'markdown-it';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Sections A-F, in the brief's order. An article's `section` must be one of
// these; the index lists sections in this order.
export const ARTICLE_SECTIONS = Object.freeze([
  'Getting Started',
  'Finding Your Way Around',
  'Privacy and Security Basics',
  'Scams and Misleading Services',
  'Troubleshooting',
  'Getting Help',
]);

export const ARTICLE_TYPES = Object.freeze(['established guidance', 'practical suggestion']);
export const ARTICLE_STATUSES = Object.freeze(['verified', 'needs review']);

// Slugs that would collide with real routes under /guide.
const RESERVED_SLUGS = new Set(['search', 'reload']);

export const ARTICLE_FRONT_MATTER_KEYS = new Set([
  'title',
  'summary',
  'section',
  'type',
  'last_reviewed',
  'status',
  'order',
  'sources',
]);

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export class ContentError extends Error {
  constructor(file, field, reason) {
    super(`${file}: ${field}: ${reason}`);
    this.name = 'ContentError';
    this.file = file;
    this.field = field;
    this.reason = reason;
  }
}

function fail(file, field, reason) {
  throw new ContentError(file, field, reason);
}

// Only official Tor Project pages count as sources.
function isOfficialSource(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === 'https:' &&
    (parsed.hostname === 'torproject.org' || parsed.hostname.endsWith('.torproject.org'))
  );
}

function todayLocalISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// ---------------------------------------------------------------------------
// Front-matter parsing (strict subset: `key: value` lines plus a block list
// for `sources:`). Unknown keys, duplicate keys and indented junk all fail.
// ---------------------------------------------------------------------------

function stripQuotes(value) {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

export function parseFrontMatter(raw, file, allowedKeys = ARTICLE_FRONT_MATTER_KEYS) {
  if (!raw.startsWith('---\n') && !raw.startsWith('---\r\n')) {
    fail(file, 'front matter', 'missing opening --- delimiter');
  }
  const lines = raw.split(/\r?\n/);
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) fail(file, 'front matter', 'missing closing --- delimiter');

  const data = {};
  let listKey = null;
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const itemMatch = line.match(/^\s+-\s+(.+)$/) || line.match(/^-\s+(.+)$/);
    if (itemMatch && listKey === 'sources') {
      data.sources.push(stripQuotes(itemMatch[1].trim()));
      continue;
    }
    if (/^\s/.test(line)) fail(file, 'front matter', `unexpected indented line: ${line.trim()}`);
    const colon = line.indexOf(':');
    if (colon === -1) fail(file, 'front matter', `expected "key: value" but found: ${line.trim()}`);
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (!allowedKeys.has(key)) fail(file, key || 'front matter', `unknown front-matter key "${key}"`);
    if (Object.hasOwn(data, key)) fail(file, key, `duplicate front-matter key "${key}"`);
    if (key === 'sources' && value === '[]') {
      data.sources = [];
      listKey = null;
    } else if (key === 'sources' && value === '') {
      data.sources = [];
      listKey = 'sources';
    } else if (key === 'sources') {
      fail(file, 'sources', 'expected a block list ("sources:" followed by "- <url>" lines) or []');
    } else {
      if (value === '') fail(file, key, `missing value for "${key}"`);
      data[key] = stripQuotes(value);
      listKey = null;
    }
    if (key !== 'sources') listKey = null;
  }

  const body = lines.slice(end + 1).join('\n').trim();
  return { data, body };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function validateArticle(data, body, file) {
  const required = ['title', 'summary', 'section', 'type', 'last_reviewed', 'status', 'order'];
  for (const key of required) {
    if (!Object.hasOwn(data, key) || data[key] === '') fail(file, key, `missing required field "${key}"`);
  }
  if (!Object.hasOwn(data, 'sources')) fail(file, 'sources', 'missing required field "sources"');

  if (data.title.length > 120) fail(file, 'title', 'title is longer than 120 characters');
  if (data.summary.length > 300) fail(file, 'summary', 'summary is longer than 300 characters');
  if (!ARTICLE_SECTIONS.includes(data.section)) {
    fail(file, 'section', `"${data.section}" is not one of: ${ARTICLE_SECTIONS.join(', ')}`);
  }
  if (!ARTICLE_TYPES.includes(data.type)) {
    fail(file, 'type', `must be "established guidance" or "practical suggestion", got "${data.type}"`);
  }
  if (!ARTICLE_STATUSES.includes(data.status)) {
    fail(file, 'status', `must be "verified" or "needs review", got "${data.status}"`);
  }
  if (!DATE_RE.test(data.last_reviewed)) {
    fail(file, 'last_reviewed', `must be YYYY-MM-DD, got "${data.last_reviewed}"`);
  }
  const reviewed = new Date(`${data.last_reviewed}T00:00:00Z`);
  if (
    Number.isNaN(reviewed.getTime()) ||
    reviewed.toISOString().slice(0, 10) !== data.last_reviewed
  ) {
    fail(file, 'last_reviewed', `"${data.last_reviewed}" is not a real calendar date`);
  }
  if (data.last_reviewed > todayLocalISO()) {
    fail(file, 'last_reviewed', `"${data.last_reviewed}" is in the future`);
  }
  if (!/^\d+$/.test(data.order)) fail(file, 'order', `must be a non-negative integer, got "${data.order}"`);
  const order = Number(data.order);

  const sources = data.sources;
  for (const url of sources) {
    if (!isOfficialSource(url)) {
      fail(file, 'sources', `"${url}" is not an official Tor Project https source`);
    }
  }
  if (data.status === 'verified' && sources.length === 0) {
    fail(file, 'sources', 'a "verified" article needs at least one official source');
  }
  if (!body) fail(file, 'body', 'article body is empty');

  return {
    title: data.title,
    summary: data.summary,
    section: data.section,
    type: data.type,
    lastReviewed: data.last_reviewed,
    status: data.status,
    order,
    sources: [...sources],
    body,
  };
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

export function loadArticles(dir) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    fail(dir, 'directory', 'guide content directory not found or unreadable');
  }
  const files = entries.filter((f) => f.endsWith('.md')).sort();
  if (files.length === 0) fail(dir, 'directory', 'guide content directory contains no .md articles');

  const articles = [];
  const seenTitles = new Set();
  const seenOrder = new Map(); // `${section}#${order}` -> file

  for (const name of files) {
    const file = path.join(dir, name);
    const slug = name.slice(0, -3);
    if (!SLUG_RE.test(slug)) fail(file, 'slug', `filename "${name}" is not a valid slug (lowercase letters, digits, hyphens)`);
    if (RESERVED_SLUGS.has(slug)) fail(file, 'slug', `slug "${slug}" is reserved`);
    if (!statSync(file).isFile()) fail(file, 'slug', 'not a regular file');

    let raw;
    try {
      raw = readFileSync(file, 'utf8');
    } catch {
      fail(file, 'file', 'article file could not be read');
    }
    const { data, body } = parseFrontMatter(raw, file);
    const article = { slug, file, ...validateArticle(data, body, file) };

    if (seenTitles.has(article.title)) fail(file, 'title', `duplicate title "${article.title}"`);
    seenTitles.add(article.title);
    const orderKey = `${article.section}#${article.order}`;
    if (seenOrder.has(orderKey)) {
      fail(file, 'order', `duplicate order ${article.order} in section "${article.section}" (also in ${seenOrder.get(orderKey)})`);
    }
    seenOrder.set(orderKey, file);
    articles.push(article);
  }

  // Section order is fixed (A-F); within a section, the `order` field rules.
  const bySlug = new Map();
  const sections = [];
  for (const name of ARTICLE_SECTIONS) {
    const inSection = articles
      .filter((a) => a.section === name)
      .sort((a, b) => a.order - b.order || a.slug.localeCompare(b.slug));
    if (inSection.length === 0) continue;
    inSection.forEach((article, i) => {
      article.prev =
        i > 0 ? { slug: inSection[i - 1].slug, title: inSection[i - 1].title } : null;
      article.next =
        i < inSection.length - 1
          ? { slug: inSection[i + 1].slug, title: inSection[i + 1].title }
          : null;
      bySlug.set(article.slug, article);
    });
    sections.push({ name, articles: inSection });
  }

  return { dir, articles, bySlug, sections };
}

// Reloadable holder for loaded content. `load` is a zero-argument function
// returning content or throwing (typically a ContentError). A failed load
// keeps any previously loaded content live, remembers the error, and logs
// "<label> content unavailable: <file>: <field>: <reason>" — the byte-for-
// byte behaviour the Guide's admin reload relied on, now reusable by any
// space. `initialLoad` mirrors startup: log the loaded count on success.
export function createContentStore({ load, label = 'content', onLoad = null }) {
  let current = null;
  let lastError = null;
  function tryLoad() {
    try {
      const loaded = load();
      current = loaded;
      lastError = null;
      return { ok: true, content: loaded };
    } catch (err) {
      lastError = err;
      const text =
        err instanceof ContentError
          ? `${err.file}: ${err.field}: ${err.reason}`
          : String(err && err.message ? err.message : err);
      console.error(`[${label}] content unavailable: ${text}`);
      return { ok: false, error: err };
    }
  }
  return {
    get: () => current,
    getError: () => lastError,
    reload: tryLoad,
    loadInitial() {
      const result = tryLoad();
      if (result.ok && onLoad) onLoad(result.content);
      return result;
    },
  };
}

// ---------------------------------------------------------------------------
// Rendering: markdown-it with raw HTML disabled and link/image overrides so
// no external URL ever becomes a clickable link or a loaded resource.
// ---------------------------------------------------------------------------

const md = new MarkdownIt({ html: false, linkify: false, breaks: false, typographer: false });

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function slugifyHeading(text, seen) {
  const base =
    text
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .replace(/\s+/g, '-') || 'section';
  let slug = base;
  let n = 2;
  while (seen.has(slug)) slug = `${base}-${n++}`;
  seen.add(slug);
  return slug;
}

function isInternalHref(href) {
  return (
    href.startsWith('/guide/') ||
    href === '/guide' ||
    href.startsWith('#') ||
    /^[a-z0-9]+(?:-[a-z0-9]+)*(?:#[a-z0-9-]*)?$/.test(href)
  );
}

md.renderer.rules.heading_open = (tokens, idx, _options, env) => {
  const level = Number(tokens[idx].tag.slice(1));
  const inline = tokens[idx + 1];
  const text = inline
    ? inline.children.map((t) => t.content || '').join('')
    : '';
  const id = slugifyHeading(text, env._guideSeen);
  tokens[idx].attrSet('id', id);
  if (level <= 3 && text.trim()) env._guideToc.push({ level, id, text: text.trim() });
  return `<${tokens[idx].tag} id="${id}">`;
};

md.renderer.rules.link_open = (tokens, idx, _options, env) => {
  const href = tokens[idx].attrGet('href') || '';
  if (isInternalHref(href)) {
    env._guideLinks.push(false);
    const normalized = href.startsWith('#') || href.startsWith('/')
      ? href
      : `/guide/${href}`;
    return `<a href="${escapeHtml(normalized)}">`;
  }
  // External or dangerous URL: plain text, never an anchor.
  env._guideLinks.push(true);
  return '<span class="guide-ext">';
};

md.renderer.rules.link_close = (_tokens, _idx, _options, env) => {
  const external = env._guideLinks.pop();
  return external ? '</span>' : '</a>';
};

md.renderer.rules.image = (tokens, idx) => {
  const alt = tokens[idx].content || '';
  return `<span class="guide-ext">[image: ${escapeHtml(alt)}]</span>`;
};

export function renderMarkdown(body) {
  const env = { _guideToc: [], _guideSeen: new Set(), _guideLinks: [] };
  const html = md.render(body, env);
  return { html, toc: env._guideToc.filter((h) => h.level === 2) };
}
