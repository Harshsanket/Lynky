// Shared by the static HTML build and React Router navigation.
const pages = new Map([
  ['/', {
    title: 'Lynky — Clean & Shorten URLs',
    description: 'Remove known tracking parameters from long URLs and turn them into short, shareable links with Lynky.',
    type: 'WebApplication',
  }],
  ['/blog', {
    title: 'How Lynky cleans and shortens URLs · Engineering notes',
    description: 'Follow a link through Lynky’s cleaner, blocklists, storage and redirect cache. Explore the engineering decisions and performance measurements.',
    type: 'TechArticle',
  }],
  ['/api', {
    title: 'URL shortener API guide · Lynky',
    description: 'Request a Lynky API key, shorten a URL and check monthly usage with REST. Includes curl examples, response fields and error codes.',
    type: 'TechArticle',
  }],
  ['/mcp', {
    title: 'Connect your AI agent to the Lynky MCP server',
    description: 'Set up Lynky over Streamable HTTP with a bearer key. Copy the MCP configuration, verify access and use your agent to shorten links.',
    type: 'TechArticle',
  }],
  ['/about', {
    title: 'About Lynky · A URL cleaner and shortener',
    description: 'Learn why Lynky removes tracking parameters, how it handles shared links and which open-source projects power its URL cleaner.',
    type: 'AboutPage',
  }],
  ['/iphone-shortcut', {
    title: 'Shorten links on iPhone with Lynky Shortcuts',
    description: 'Install the Lynky shortcut, add your API key and shorten links directly from the iPhone share sheet.',
    type: 'TechArticle',
  }],
]);

export const publicPaths = [...pages.keys()];
const privateTitles = new Map([
  ['/api/usage', 'API usage'],
  ['/sysadmin', 'Sysadmin'],
  ['/sysadmin/setup', 'Set up Sysadmin'],
  ['/sysadmin/recover', 'Recover Sysadmin'],
  ['/temp-metrics', 'Temporary metrics'],
  ['/not-found', 'Page not found'],
]);

export const pagePath = (pathname) => pathname.replace(/\/+$/, '').toLowerCase() || '/';

export function pageTags(pathname, origin) {
  const path = pagePath(pathname);
  const page = pages.get(path);
  if (!page) {
    const label = privateTitles.get(path);
    return [
      ['title', {}, label ? label + ' · Lynky' : 'Lynky'],
      ['meta', { name: 'robots', content: 'noindex, nofollow' }],
    ];
  }

  const { title, description, type } = page;
  const url = new URL(path, origin).href;
  const image = new URL('/lynky-icon.png', origin).href;
  const structured = {
    '@context': 'https://schema.org',
    '@type': type,
    name: path === '/' ? 'Lynky' : title,
    url, description, image,
    author: { '@type': 'Person', name: 'Harsh Sanket' },
    ...(type === 'WebApplication' && { applicationCategory: 'UtilitiesApplication', operatingSystem: 'Any' }),
    ...(type === 'TechArticle' && { headline: title }),
  };
  return [
    ['title', {}, title],
    ['link', { rel: 'canonical', href: url }],
    ['meta', { name: 'description', content: description }],
    ['meta', { name: 'robots', content: 'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1' }],
    ['meta', { property: 'og:type', content: type === 'TechArticle' ? 'article' : 'website' }],
    ['meta', { property: 'og:locale', content: 'en_US' }],
    ['meta', { property: 'og:site_name', content: 'Lynky' }],
    ['meta', { property: 'og:url', content: url }],
    ['meta', { property: 'og:title', content: title }],
    ['meta', { property: 'og:description', content: description }],
    ['meta', { property: 'og:image', content: image }],
    ['meta', { property: 'og:image:width', content: '512' }],
    ['meta', { property: 'og:image:height', content: '512' }],
    ['meta', { property: 'og:image:type', content: 'image/png' }],
    ['meta', { property: 'og:image:alt', content: 'Lynky' }],
    ['meta', { name: 'twitter:card', content: 'summary' }],
    ['meta', { name: 'twitter:creator', content: '@harshsanket1' }],
    ['meta', { name: 'twitter:image:alt', content: 'Lynky' }],
    ['meta', { name: 'twitter:title', content: title }],
    ['meta', { name: 'twitter:description', content: description }],
    ['meta', { name: 'twitter:image', content: image }],
    ['script', { type: 'application/ld+json' }, JSON.stringify(structured).replaceAll('<', '\\u003c')],
  ];
}
