/**
 * Site router + views.
 *
 * One site, five surfaces. The landing page stays deliberately minimal:
 * a greeting, picked fresh on every visit. Detail lives on the linked pages.
 *
 *   #/                    minimal landing  (random greeting)
 *   #/research            publications
 *   #/blog                post index (migrated blogspot archive)
 *   #/blog/:id            single post
 */
import 'katex/dist/katex.min.css';
import './styles/site.css';
import { mountScene, type SceneHost } from './lib/registry.ts';
import { publications, site, authorsHtml, cv, blogCategories, illustrations } from './lib/site.ts';

const app = document.getElementById('app')!;
const topnav = document.getElementById('topnav')!;

const postCache = new Map<string, BlogPost>();

interface BlogIndexEntry {
  id: string;
  title: string;
  date: string;
  tags: string[];
  excerpt: string;
  preview?: string[];
  images?: { src: string; alt: string }[];
  source?: string;
}

interface BlogPost extends BlogIndexEntry {
  html: string;
}

const esc = (s: string) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const slugify = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

async function fetchJson<T>(path: string): Promise<T | null> {
  const res = await fetch(path);
  if (!res.ok) return null;
  return (await res.json()) as T;
}

/* ---------------------------------- nav ---------------------------------- */

const NAV = [
  { href: '#/', label: 'Home', nav: '#/' },
  { href: '#/cv', label: 'CV', nav: '#/cv' },
  { href: '#/illustrations', label: 'Illustrations', nav: '#/illustrations' },
  { href: '#/blog', label: 'Writing', nav: '#/blog' },
];

function renderNav() {
  topnav.innerHTML = NAV.map(
    (item) => `<a href="${item.href}" data-nav="${item.nav}">${esc(item.label)}</a>`,
  ).join('');
}

function markActiveNav(hash: string) {
  const path = hash.split('?')[0] || '#/';
  topnav.querySelectorAll<HTMLAnchorElement>('a[data-nav]').forEach((a) => {
    const target = a.dataset.nav || '#/';
    const active = target === '#/' ? path === '#/' : path === target || path.startsWith(target + '/');
    a.classList.toggle('active', active);
  });
}

/* -------------------------------- greeting -------------------------------- */

type DayPart = 'morning' | 'afternoon' | 'evening' | 'night';

interface Greeting {
  text: string;
  lang: string;
  emoji?: string;
  parts: DayPart[];
}

/**
 * A small, hand-picked set of greetings. One is chosen at random for every
 * visit; the visitor's language and time zone only tilt the odds, so the
 * page still surprises. Nothing here is about the site owner.
 */
const GREETINGS: Greeting[] = [
  { text: 'Good morning', lang: 'en', emoji: '☀️', parts: ['morning'] },
  { text: 'Morning', lang: 'en', parts: ['morning'] },
  { text: 'Buenos días', lang: 'es', parts: ['morning'] },
  { text: 'Bonjour', lang: 'fr', parts: ['morning', 'afternoon'] },
  { text: 'Guten Morgen', lang: 'de', parts: ['morning'] },
  { text: 'Buongiorno', lang: 'it', parts: ['morning'] },
  { text: 'Bom dia', lang: 'pt', parts: ['morning'] },
  { text: 'おはよう', lang: 'ja', parts: ['morning'] },
  { text: '早上好', lang: 'zh', parts: ['morning'] },
  { text: '좋은 아침', lang: 'ko', parts: ['morning'] },
  { text: 'Доброе утро', lang: 'ru', parts: ['morning'] },

  { text: 'Hello', lang: 'en', emoji: '👋', parts: ['morning', 'afternoon', 'evening', 'night'] },
  { text: 'Hi there', lang: 'en', parts: ['afternoon'] },
  { text: 'Good afternoon', lang: 'en', parts: ['afternoon'] },
  { text: 'Buenas tardes', lang: 'es', parts: ['afternoon'] },
  { text: 'Bon après-midi', lang: 'fr', parts: ['afternoon'] },
  { text: 'Guten Tag', lang: 'de', parts: ['afternoon'] },
  { text: 'Buon pomeriggio', lang: 'it', parts: ['afternoon'] },
  { text: 'Boa tarde', lang: 'pt', parts: ['afternoon'] },
  { text: 'こんにちは', lang: 'ja', parts: ['afternoon'] },
  { text: '你好', lang: 'zh', parts: ['afternoon'] },
  { text: '안녕하세요', lang: 'ko', parts: ['afternoon'] },
  { text: 'Добрый день', lang: 'ru', parts: ['afternoon'] },

  { text: 'Good evening', lang: 'en', emoji: '🌆', parts: ['evening'] },
  { text: 'Evening', lang: 'en', parts: ['evening'] },
  { text: 'Buenas noches', lang: 'es', parts: ['evening', 'night'] },
  { text: 'Bonsoir', lang: 'fr', parts: ['evening'] },
  { text: 'Guten Abend', lang: 'de', parts: ['evening'] },
  { text: 'Buonasera', lang: 'it', parts: ['evening'] },
  { text: 'Boa noite', lang: 'pt', parts: ['evening', 'night'] },
  { text: 'こんばんは', lang: 'ja', parts: ['evening', 'night'] },
  { text: '晚上好', lang: 'zh', parts: ['evening'] },
  { text: '좋은 저녁', lang: 'ko', parts: ['evening'] },
  { text: 'Добрый вечер', lang: 'ru', parts: ['evening'] },

  { text: 'Still up?', lang: 'en', emoji: '🌙', parts: ['night'] },
  { text: 'Up late', lang: 'en', parts: ['night'] },
  { text: 'Bonne nuit', lang: 'fr', parts: ['night'] },
  { text: 'Gute Nacht', lang: 'de', parts: ['night'] },
  { text: 'おやすみ', lang: 'ja', parts: ['night'] },
  { text: '晚安', lang: 'zh', parts: ['night'] },
  { text: '잘 자', lang: 'ko', parts: ['night'] },
  { text: 'Спокойной ночи', lang: 'ru', parts: ['night'] },
];

/** Time-zone prefixes that suggest a language, used only as a gentle hint. */
const TZ_LANG: [string, string][] = [
  ['Asia/Tokyo', 'ja'],
  ['Asia/Shanghai', 'zh'],
  ['Asia/Hong_Kong', 'zh'],
  ['Asia/Taipei', 'zh'],
  ['Asia/Seoul', 'ko'],
  ['Europe/Paris', 'fr'],
  ['Europe/Berlin', 'de'],
  ['Europe/Vienna', 'de'],
  ['Europe/Zurich', 'de'],
  ['Europe/Madrid', 'es'],
  ['Europe/Rome', 'it'],
  ['Europe/Lisbon', 'pt'],
  ['Europe/Moscow', 'ru'],
  ['America/Sao_Paulo', 'pt'],
];

function dayPart(hour: number): DayPart {
  if (hour < 5) return 'night';
  if (hour < 12) return 'morning';
  if (hour < 18) return 'afternoon';
  return 'evening';
}

/** Browser languages plus a time-zone guess, in order of confidence. */
function preferredLangs(): Set<string> {
  const navLangs = (navigator.languages?.length ? navigator.languages : [navigator.language])
    .filter(Boolean)
    .map((l) => l.toLowerCase().split('-')[0]);
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  const byZone = TZ_LANG.find(([prefix]) => tz === prefix || tz.startsWith(prefix + '/'))?.[1];
  return new Set([...navLangs, ...(byZone ? [byZone] : [])]);
}

function pickGreeting(): Greeting {
  const part = dayPart(new Date().getHours());
  const candidates = GREETINGS.filter((g) => g.parts.includes(part));
  const favoured = candidates.filter((g) => preferredLangs().has(g.lang));
  // Usually lean toward the visitor's language, but keep a little chaos.
  const pool = favoured.length > 0 && Math.random() < 0.65 ? favoured : candidates;

  let last = '';
  try {
    last = sessionStorage.getItem('greeting:last') || '';
  } catch {
    /* private mode — no memory, still random */
  }
  const fresh = pool.length > 1 ? pool.filter((g) => g.text !== last) : pool;
  const choice = fresh[Math.floor(Math.random() * fresh.length)] ?? candidates[0];
  try {
    sessionStorage.setItem('greeting:last', choice.text);
  } catch {
    /* ignore */
  }
  return choice;
}

/** A quiet, visitor-only line: local clock plus the city in their time zone. */
function localTimeLine(): string {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  const city = tz.split('/').pop()?.replace(/_/g, ' ') || '';
  const clock = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (!city) return clock;
  return `${clock} · ${city}`;
}

/* --------------------------------- landing -------------------------------- */

function viewHome() {
  // Deliberately tiny: one random greeting; navigation lives in the top bar.
  const greeting = pickGreeting();
  const when = localTimeLine();
  const motion = Math.random() < 0.5 ? 'rise' : 'pop';
  app.innerHTML = `
    <section class="landing">
      <h1 class="greeting ${motion}" lang="${esc(greeting.lang)}">${esc(greeting.text)}${
        greeting.emoji ? ` <span class="greet-emoji" aria-hidden="true">${greeting.emoji}</span>` : ''
      }</h1>
      ${when ? `<p class="greet-meta">${esc(when)}</p>` : ''}
    </section>
  `;
}

/* ----------------------------- illustrations ------------------------------ */

let illustrationHost: SceneHost | null = null;
let lastRoutedHash = "";

const ILL_PER_PAGE = 6;

/** Shared pager: step links plus numbered pages. Hidden for single-page lists. */
function renderPager(
  page: number,
  totalPages: number,
  base: string,
  prevLabel = '← Prev',
  nextLabel = 'Next →',
  params: Record<string, string> = {},
): string {
  if (totalPages <= 1) return '';
  const href = (n: number) =>
    `${base}?${new URLSearchParams({ ...params, page: String(n) }).toString()}`;
  const nums = Array.from({ length: totalPages }, (_, i) => i + 1)
    .map((n) =>
      n === page
        ? `<span class="pager-num is-current" aria-current="page">${n}</span>`
        : `<a class="pager-num" href="${href(n)}">${n}</a>`,
    )
    .join('');
  const prev =
    page > 1
      ? `<a class="pager-step" href="${href(page - 1)}">${prevLabel}</a>`
      : `<span class="pager-step is-disabled">${prevLabel}</span>`;
  const next =
    page < totalPages
      ? `<a class="pager-step" href="${href(page + 1)}">${nextLabel}</a>`
      : `<span class="pager-step is-disabled">${nextLabel}</span>`;
  return `<nav class="pager" aria-label="Pagination">${prev}<span class="pager-nums">${nums}</span>${next}</nav>`;
}

function viewIllustrations(requested = 1, categorySlug = '') {
  const categories = Array.from(new Set(illustrations.map((ill) => ill.category).filter(Boolean)));
  const counts = new Map(
    categories.map((name) => [name, illustrations.filter((ill) => ill.category === name).length]),
  );
  const activeName = categories.find((name) => slugify(name) === categorySlug) || '';
  const filtered = activeName
    ? illustrations.filter((ill) => ill.category === activeName)
    : illustrations;

  const totalPages = Math.max(1, Math.ceil(filtered.length / ILL_PER_PAGE));
  const page = Math.min(Math.max(1, requested), totalPages);
  const slice = filtered.slice((page - 1) * ILL_PER_PAGE, page * ILL_PER_PAGE);

  // Index page: one row per illustration, each linking to its own page.
  const items = slice
    .map(
      (ill) => `<a class="ill-card-link" href="#/illustrations/${esc(ill.id)}">
        <h2>${esc(ill.title)}</h2>
        <p>${esc(ill.blurb)}</p>
        <span class="ill-open">Open →</span>
      </a>`,
    )
    .join('');

  const categoryLinks = [
    `<a class="blog-cat-link${activeName ? '' : ' is-active'}" href="#/illustrations">All<span>${illustrations.length}</span></a>`,
    ...categories.map((name) => {
      const slug = slugify(name);
      return `<a class="blog-cat-link${activeName === name ? ' is-active' : ''}" href="#/illustrations?category=${slug}">${esc(name)}<span>${counts.get(name)}</span></a>`;
    }),
  ].join('');

  const pageNote = totalPages > 1 ? ` · page ${page} of ${totalPages}` : '';
  const summary = activeName
    ? `${filtered.length} illustrations in ${activeName}${pageNote}.`
    : `${illustrations.length} illustrations${pageNote}.`;

  app.innerHTML = `<article class="page">
    <header>
      <h1>Interactives</h1>
      <p class="reading">${summary}</p>
    </header>
    <div class="blog-layout">
      <aside class="blog-side">
        <div class="blog-side-title">Topics</div>
        <nav class="blog-cats" aria-label="Topics">${categoryLinks}</nav>
      </aside>
      <div class="blog-main">
        <nav class="ill-index">${items || '<p class="dim">Nothing here yet.</p>'}</nav>
        ${renderPager(page, totalPages, '#/illustrations', '← Prev', 'Next →', activeName ? { category: categorySlug } : {})}
      </div>
    </div>
  </article>`;
}

async function viewIllustration(id: string) {
  const ill = illustrations.find((x) => x.id === id);
  if (!ill) {
    app.innerHTML = `<article class="page">
      <header><h1>Not here</h1></header>
      <p>No illustration <code>${esc(id)}</code>.</p>
      <p><a href="#/illustrations">← All illustrations</a></p>
    </article>`;
    return;
  }

  app.innerHTML = `<article class="page">
    <header>
      <a class="back" href="#/illustrations">← All illustrations</a>
      <h1>${esc(ill.title)}</h1>
    </header>
    <div class="ill-canvas" id="ill-stage"></div>
  </article>`;

  const mount = app.querySelector<HTMLElement>('#ill-stage');
  if (!mount) return;
  const illustration = await mountScene(ill.scene, mount, []);
  if (!document.contains(mount)) {
    illustration?.destroy();
    return;
  }
  illustrationHost = illustration;
}

/* ----------------------------------- cv ----------------------------------- */

function viewCv() {
  const orgs = cv.experience
    .map((o) => {
      const roles = o.roles
        .map(
          (r) => `<div class="cv-role">
          <span class="cv-title">${esc(r.title)}</span>
          <span class="cv-when">${esc(r.dates)}</span>
        </div>`,
        )
        .join('');
      return `<div class="cv-org">
        <h3 class="cv-org-name">${esc(o.org)}${o.place ? ` <span class="cv-place">${esc(o.place)}</span>` : ''}</h3>
        ${roles}
      </div>`;
    })
    .join('');

  const pubs = publications
    .map((p) => {
      const title = p.href
        ? `<a href="${esc(p.href)}" target="_blank" rel="noopener">${esc(p.title)}</a>`
        : esc(p.title);
      const extra = p.links
        .map((l) => `<a href="${esc(l.href)}" target="_blank" rel="noopener">${esc(l.label)}</a>`)
        .join(' · ');
      return `<article class="pub">
        <div class="pub-body">
          <h3 class="pub-title">${title}</h3>
          <p class="pub-authors">${authorsHtml(p.authors)}</p>
          <p class="pub-venue"><em>${esc(p.venue)}</em></p>
          ${extra ? `<p class="pub-links">${extra}</p>` : ''}
          <p class="pub-blurb">${esc(p.blurb)}</p>
        </div>
      </article>`;
    })
    .join('');

  app.innerHTML = `<article class="page cv">
    <header>
      <h1>${esc(site.name)}</h1>
    </header>

    <section class="cv-section">
      <h2>Experience</h2>
      ${orgs}
    </section>

    <section class="cv-section">
      <h2>Publications
        <a class="cv-scholar" href="https://scholar.google.com.hk/citations?user=ZYVfX7UAAAAJ&hl" target="_blank" rel="noopener">Google Scholar ↗</a>
      </h2>
      <div class="pubs">${pubs}</div>
    </section>

  </article>`;
}

/* -------------------------------- research -------------------------------- */

function viewResearch() {
  const pubs = publications
    .map((p) => {
      const images = p.images
        .map(
          (src, i) =>
            `<img src="${esc(src)}" alt="" class="${i === 0 ? 'pub-img primary' : 'pub-img secondary'}" loading="lazy" />`,
        )
        .join('');
      const title = p.href
        ? `<a href="${esc(p.href)}" target="_blank" rel="noopener">${esc(p.title)}</a>`
        : esc(p.title);
      const extra = p.links
        .map((l) => `<a href="${esc(l.href)}" target="_blank" rel="noopener">[${esc(l.label)}]</a>`)
        .join(' ');
      const media = p.images.length
        ? `<div class="pub-media${p.images.length > 1 ? ' swap' : ''}">${images}</div>`
        : '';
      return `<article class="pub">
        ${media}
        <div class="pub-body">
          <h3 class="pub-title">${title}</h3>
          <p class="pub-authors">${authorsHtml(p.authors)}</p>
          <p class="pub-venue"><em>${esc(p.venue)}</em></p>
          ${extra ? `<p class="pub-links">${extra}</p>` : ''}
          <p class="pub-blurb">${esc(p.blurb)}</p>
        </div>
      </article>`;
    })
    .join('');

  app.innerHTML = `<article class="page">
    <header>
      <h1>Research</h1>
      <p class="reading">Selected publications. Full list on
      <a href="https://scholar.google.com.hk/citations?user=ZYVfX7UAAAAJ&hl" target="_blank" rel="noopener">Google Scholar</a>.</p>
    </header>
    <div class="pubs">${pubs}</div>
  </article>`;
}

/* ---------------------------------- blog ---------------------------------- */

async function viewBlog(requested = 1, categorySlug = '') {
  const index = await fetchJson<BlogIndexEntry[]>('./data/blog.json');
  if (!index) {
    app.innerHTML = `<article class="page"><header><h1>Writing</h1></header><p class="dim">Nothing built.</p></article>`;
    return;
  }

  const item = (p: BlogIndexEntry) => {
    const href = `#/blog/${esc(p.id)}`;
    // Stored as rendered HTML so KaTeX in the previews keeps its markup.
    const preview = (p.preview || []).map((paragraph) => `<p>${paragraph}</p>`).join('');
    const images = (p.images || [])
      .map(
        (image) =>
          `<a class="post-thumb" href="${href}" title="${esc(image.alt || '')}"><img src="${esc(image.src)}" alt="${esc(image.alt || '')}" loading="lazy" decoding="async"></a>`,
      )
      .join('');
    return `<li class="post">
        <div class="post-head">
          <a class="post-title" href="${href}">${esc(p.title)}</a>
          <span class="post-date">${esc(p.date)}</span>
        </div>
        ${preview ? `<div class="post-preview">${preview}</div>` : ''}
        ${images ? `<div class="post-thumbs">${images}</div>` : ''}
        <a class="post-more" href="${href}">Read →</a>
      </li>`;
  };

  // Assign each post to the first category whose tags it carries.
  const categoryOf = (p: BlogIndexEntry) => {
    const match = blogCategories.find((category) => p.tags.some((tag) => category.tags.includes(tag)));
    return match ? match.name : 'Other';
  };
  const counts = new Map<string, number>();
  for (const p of index) {
    const name = categoryOf(p);
    counts.set(name, (counts.get(name) || 0) + 1);
  }

  // Newest first is the default view; categories are a filter, not a grouping.
  const posts = [...index].sort((a, b) => (a.date < b.date ? 1 : -1));
  const activeName =
    [...blogCategories.map((c) => c.name), 'Other'].find((name) => slugify(name) === categorySlug) || '';
  const filtered = activeName ? posts.filter((p) => categoryOf(p) === activeName) : posts;

  const BLOG_PER_PAGE = 6;
  const totalPages = Math.max(1, Math.ceil(filtered.length / BLOG_PER_PAGE));
  const page = Math.min(Math.max(1, requested), totalPages);
  const slice = filtered.slice((page - 1) * BLOG_PER_PAGE, page * BLOG_PER_PAGE);

  const categoryLinks = [
    `<a class="blog-cat-link${activeName ? '' : ' is-active'}" href="#/blog">All<span>${index.length}</span></a>`,
    ...[...blogCategories.map((c) => c.name), 'Other']
      .filter((name) => (counts.get(name) || 0) > 0)
      .map((name) => {
        const slug = slugify(name);
        return `<a class="blog-cat-link${activeName === name ? ' is-active' : ''}" href="#/blog?category=${slug}">${esc(name)}<span>${counts.get(name)}</span></a>`;
      }),
  ].join('');

  const note = totalPages > 1 ? ` · page ${page} of ${totalPages}` : '';
  const summary = activeName
    ? `${filtered.length} notes in ${activeName}, newest first${note}.`
    : `${index.length} notes, newest first${note}.`;

  app.innerHTML = `<article class="page">
    <header>
      <h1>Writing</h1>
      <p class="reading">${summary}</p>
    </header>
    <div class="blog-layout">
      <aside class="blog-side">
        <div class="blog-side-title">Topics</div>
        <nav class="blog-cats" aria-label="Topics">${categoryLinks}</nav>
      </aside>
      <div class="blog-main">
        <ul class="post-list">${slice.map(item).join('')}</ul>
        ${filtered.length ? '' : '<p class="dim">No posts in this topic.</p>'}
        ${renderPager(page, totalPages, '#/blog', '← Newer', 'Older →', activeName ? { category: categorySlug } : {})}
      </div>
    </div>
  </article>`;
}

async function viewPost(id: string) {
  let post = postCache.get(id);
  if (!post) {
    const fetched = await fetchJson<BlogPost>(`./data/blog/${id}.json`);
    if (!fetched) {
      app.innerHTML = `<article class="page"><header><h1>Not found</h1></header><p>No post <code>${esc(id)}</code>.</p></article>`;
      return;
    }
    post = fetched;
    postCache.set(id, post);
  }
  app.innerHTML = `<article class="post-view">
    <a class="back" href="#/blog">← All posts</a>
    <header>
      <h1>${esc(post.title)}</h1>
      <div class="meta">${esc(post.date)}</div>
      <p class="post-tags">${post.tags.map((t) => `<span>${esc(t)}</span>`).join('')}</p>
    </header>
    <div class="prose">${post.html}</div>
    ${post.source ? `<footer class="post-source">Originally posted at <a href="${esc(post.source)}" target="_blank" rel="noopener">blogspot</a>.</footer>` : ''}
  </article>`;
}

/* --------------------------------- routing -------------------------------- */

function teardown() {
  try {
    illustrationHost?.destroy();
  } catch (error) {
    console.warn("illustration teardown failed", error);
  } finally {
    illustrationHost = null;
  }
}

function route() {
  const hash = location.hash || '#/';
  const [path, query] = hash.split('?');
  const params = new URLSearchParams(query || '');
  const requestedPage = Math.max(1, Number(params.get('page')) || 1);
  const requestedCategory = params.get('category') || '';
  window.scrollTo(0, 0);
  if (hash === lastRoutedHash) return;
  lastRoutedHash = hash;
  teardown();
  markActiveNav(hash);

  const post = path.match(/^#\/blog\/(.+)$/);
  if (post) return void viewPost(post[1]);

  if (path.startsWith('#/cv')) return void viewCv();
  const illustration = path.match(/^#\/illustrations\/(.+)$/);
  if (illustration) return void viewIllustration(illustration[1]);
  if (path.startsWith('#/illustrations')) return void viewIllustrations(requestedPage, requestedCategory);
  if (path.startsWith('#/blog')) return void viewBlog(requestedPage, requestedCategory);
  if (path.startsWith('#/research')) return void viewResearch();

  viewHome();
  window.scrollTo(0, 0);
}

async function boot() {
  renderNav();
  document.addEventListener('click', (event) => {
    const anchor = (event.target as Element | null)?.closest<HTMLAnchorElement>('a[href^="#/"]');
    if (!anchor) return;
    const href = anchor.getAttribute('href');
    if (!href) return;
    event.preventDefault();
    if (location.hash === href) {
      route();
    } else {
      location.hash = href;
      route();
    }
  });
  window.addEventListener('hashchange', route);
  route();
}

void boot();
