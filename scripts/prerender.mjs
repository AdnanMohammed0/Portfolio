/**
 * Bakes the published content into the built HTML.
 *
 * The site is a single-page app: without this step every URL is served the
 * same empty index.html with the template's placeholder title and
 * description, and a crawler that reads the HTML before (or without) running
 * JavaScript sees none of the real content. This script runs after
 * `vite build` and, from the same database the site reads at runtime:
 *
 *   - writes the real title, description, canonical link and social tags;
 *   - adds Person / CreativeWork JSON-LD to the HTML itself;
 *   - puts a plain-HTML copy of the content inside #root (React replaces it
 *     on its first render, so visitors never see it as a separate page);
 *   - embeds the data as a snapshot so the first render already shows the
 *     real content instead of the built-in placeholders;
 *   - writes one HTML file per published project, at dist/work/<slug>.html.
 *
 * It needs VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY (the public anon key;
 * row-level security limits it to published content) and SITE_URL. If any of
 * them is missing or the database cannot be reached, it leaves the build
 * untouched rather than failing the deployment.
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const DIST = path.resolve(process.cwd(), 'dist');

const siteUrl = (process.env.SITE_URL || process.env.VITE_SITE_URL || '').replace(/\/+$/, '');
const supabaseUrl = (process.env.VITE_SUPABASE_URL || '').replace(/\/+$/, '');
const supabaseKey = process.env.VITE_SUPABASE_ANON_KEY || '';

const PROJECT_SELECT =
  'id,title,slug,short_description,full_description,cover_image,cover_alt,video_url,technologies,category,year,project_url,github_url,featured,published,sort_order,created_at,updated_at,project_images(id,project_id,url,alt,sort_order)';

async function rest(query) {
  const response = await fetch(`${supabaseUrl}/rest/v1/${query}`, {
    headers: { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` },
  });
  if (!response.ok) throw new Error(`${query.split('?')[0]} returned ${response.status}`);
  return response.json();
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** JSON that is safe inside a <script> element. */
function scriptJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(new RegExp(String.fromCharCode(0x2028), 'g'), '\\u2028')
    .replace(new RegExp(String.fromCharCode(0x2029), 'g'), '\\u2029');
}

function paragraphs(text) {
  return String(text ?? '')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${esc(p)}</p>`)
    .join('');
}

function contentFrom(rows) {
  const content = {};
  for (const row of rows) {
    if (row.value && typeof row.value === 'object') content[row.key] = row.value;
  }
  return content;
}

function sameAs(contact) {
  return [contact.github, contact.linkedin, contact.instagram, contact.x]
    .map((v) => (v ?? '').trim())
    .filter((v) => /^https?:\/\/.+\..+/.test(v))
    .filter((v) => !/^https?:\/\/(github|linkedin|instagram)\.com\/?$/i.test(v));
}

function personNode(content, skills) {
  const settings = content.settings ?? {};
  const about = content.about ?? {};
  const contact = content.contact ?? {};
  const alternateName = (settings.alt_names ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter((v) => v && v !== settings.site_name);
  const profiles = sameAs(contact);

  return {
    '@type': 'Person',
    '@id': `${siteUrl}/#person`,
    name: settings.site_name,
    ...(alternateName.length ? { alternateName } : {}),
    url: `${siteUrl}/`,
    jobTitle: 'Software Developer',
    description: about.short_bio,
    ...(about.profile_image ? { image: about.profile_image } : {}),
    ...(contact.location ? { address: { '@type': 'PostalAddress', addressLocality: contact.location } } : {}),
    ...(profiles.length ? { sameAs: profiles } : {}),
    ...(skills.length ? { knowsAbout: skills.map((s) => s.name) } : {}),
  };
}

function headTags({ title, description, url, image, type, jsonLd }) {
  return [
    `<title>${esc(title)}</title>`,
    `<meta name="description" content="${esc(description)}" />`,
    `<link rel="canonical" href="${esc(url)}" />`,
    `<meta property="og:type" content="${type}" />`,
    `<meta property="og:title" content="${esc(title)}" />`,
    `<meta property="og:description" content="${esc(description)}" />`,
    `<meta property="og:url" content="${esc(url)}" />`,
    image ? `<meta property="og:image" content="${esc(image)}" />` : '',
    `<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}" />`,
    `<meta name="twitter:title" content="${esc(title)}" />`,
    `<meta name="twitter:description" content="${esc(description)}" />`,
    image ? `<meta name="twitter:image" content="${esc(image)}" />` : '',
    `<script type="application/ld+json" id="structured-data">${scriptJson(jsonLd)}</script>`,
  ]
    .filter(Boolean)
    .join('\n    ');
}

/** Removes the template's own title and description/social tags. */
function stripTemplateHead(html) {
  return html
    .replace(/<title>[\s\S]*?<\/title>\s*/i, '')
    .replace(/<meta\s+(name|property)="(description|og:[a-z:]+|twitter:[a-z:]+)"[^>]*>\s*/gi, '')
    .replace(/<link\s+rel="canonical"[^>]*>\s*/gi, '');
}

function render(template, { head, body, snapshot }) {
  return stripTemplateHead(template)
    .replace('</head>', `    ${head}\n  </head>`)
    .replace(
      '<div id="root"></div>',
      `<div id="root">${body}</div>\n    <script>window.__PORTFOLIO_SNAPSHOT__=${scriptJson(snapshot)}</script>`,
    );
}

function homeBody(content, projects, skills, experience) {
  const { hero = {}, about = {}, contact = {}, settings = {} } = content;
  const links = sameAs(contact)
    .map((href) => `<li><a href="${esc(href)}" rel="me">${esc(href)}</a></li>`)
    .join('');

  return [
    '<main>',
    `<header><p>${esc(hero.label)}</p><h1>${esc(settings.site_name)} — ${esc(hero.heading)}</h1>${paragraphs(hero.description)}</header>`,
    `<section id="about"><h2>${esc(about.heading || 'About')}</h2>${paragraphs(about.short_bio)}${paragraphs(about.long_bio)}</section>`,
    `<section id="works"><h2>Selected works</h2><ul>${projects
      .map(
        (p) =>
          `<li><h3><a href="/work/${esc(p.slug)}">${esc(p.title)}</a></h3><p>${esc(p.short_description)}</p></li>`,
      )
      .join('')}</ul></section>`,
    skills.length
      ? `<section id="skills"><h2>Skills</h2><p>${skills.map((s) => esc(s.name)).join(', ')}</p></section>`
      : '',
    experience.length
      ? `<section id="experience"><h2>Experience</h2><ul>${experience
          .map(
            (e) =>
              `<li><h3>${esc(e.position)} — ${esc(e.organization)}</h3><p>${esc(e.date_range)}</p>${paragraphs(e.description)}</li>`,
          )
          .join('')}</ul></section>`
      : '',
    `<section id="contact"><h2>${esc(contact.heading || 'Contact')}</h2>${paragraphs(contact.intro)}${
      contact.location ? `<p>${esc(contact.location)}</p>` : ''
    }${links ? `<ul>${links}</ul>` : ''}</section>`,
    '</main>',
  ].join('');
}

function projectBody(project, siteName) {
  const tech = (project.technologies ?? []).map(esc).join(', ');
  return [
    '<main><article>',
    `<p><a href="/">${esc(siteName)}</a></p>`,
    `<h1>${esc(project.title)}</h1>`,
    `<p>${esc(project.short_description)}</p>`,
    paragraphs(project.full_description),
    tech ? `<p>Technologies: ${tech}</p>` : '',
    project.project_url ? `<p><a href="${esc(project.project_url)}">${esc(project.project_url)}</a></p>` : '',
    '</article></main>',
  ].join('');
}

async function main() {
  if (!siteUrl || !supabaseUrl || !supabaseKey) {
    console.warn('[prerender] SITE_URL or Supabase variables are missing; index.html left as built.');
    return;
  }

  const [projects, skills, experience, contentRows] = await Promise.all([
    rest(`projects?select=${PROJECT_SELECT}&published=eq.true&order=sort_order.asc`),
    rest('skills?select=*&order=sort_order.asc'),
    rest('experience?select=*&order=sort_order.asc'),
    rest('site_content?select=key,value'),
  ]);

  const content = contentFrom(contentRows);
  const settings = content.settings ?? {};
  const siteName = settings.site_name || 'Portfolio';
  const snapshot = { projects, skills, experience, contentRows };
  const template = await readFile(path.join(DIST, 'index.html'), 'utf8');
  const person = personNode(content, skills);

  const homeTitle = settings.seo_title || siteName;
  const homeDescription = settings.seo_description || content.about?.short_bio || '';

  const home = render(template, {
    head: headTags({
      title: homeTitle,
      description: homeDescription,
      url: `${siteUrl}/`,
      image: settings.og_image,
      type: 'profile',
      jsonLd: {
        '@context': 'https://schema.org',
        '@graph': [
          person,
          {
            '@type': 'WebSite',
            '@id': `${siteUrl}/#website`,
            url: `${siteUrl}/`,
            name: homeTitle,
            description: homeDescription,
            publisher: { '@id': `${siteUrl}/#person` },
          },
          {
            '@type': 'ProfilePage',
            '@id': `${siteUrl}/#profilepage`,
            url: `${siteUrl}/`,
            name: homeTitle,
            mainEntity: { '@id': `${siteUrl}/#person` },
            isPartOf: { '@id': `${siteUrl}/#website` },
          },
        ],
      },
    }),
    body: homeBody(content, projects, skills, experience),
    snapshot,
  });
  await writeFile(path.join(DIST, 'index.html'), home, 'utf8');

  await mkdir(path.join(DIST, 'work'), { recursive: true });
  for (const project of projects) {
    const url = `${siteUrl}/work/${project.slug}`;
    const html = render(template, {
      head: headTags({
        title: `${project.title} — ${siteName}`,
        description: project.short_description,
        url,
        image: project.cover_image,
        type: 'article',
        jsonLd: {
          '@context': 'https://schema.org',
          '@graph': [
            {
              '@type': 'CreativeWork',
              '@id': `${url}#work`,
              name: project.title,
              headline: project.title,
              description: project.short_description,
              url,
              ...(project.cover_image ? { image: project.cover_image } : {}),
              ...(project.year ? { dateCreated: project.year } : {}),
              dateModified: project.updated_at,
              genre: project.category,
              keywords: (project.technologies ?? []).join(', '),
              author: { '@id': `${siteUrl}/#person` },
              creator: { '@id': `${siteUrl}/#person` },
            },
            person,
            {
              '@type': 'BreadcrumbList',
              itemListElement: [
                { '@type': 'ListItem', position: 1, name: 'Home', item: `${siteUrl}/` },
                { '@type': 'ListItem', position: 2, name: project.title, item: url },
              ],
            },
          ],
        },
      }),
      body: projectBody(project, siteName),
      snapshot,
    });
    await writeFile(path.join(DIST, 'work', `${project.slug}.html`), html, 'utf8');
  }

  console.log(`[prerender] Wrote the home page and ${projects.length} project page(s) for ${siteUrl}`);
}

main().catch((cause) => {
  // A failed prerender must not fail the deployment; the SPA still works.
  console.error('[prerender] Failed; index.html left as built:', cause.message);
});
