import { pagePath, pageTags, publicPaths } from '../src/lib/page-metadata.js';

const escape = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');

export function pageHtml(template, pathname, origin) {
  const tags = pageTags(pathname, origin).map(([tag, attrs, content]) => {
    const fields = Object.entries(attrs).map(([key, value]) => ' ' + key + '="' + escape(value) + '"').join('');
    const start = '<' + tag + fields + ' data-page-meta>';
    if (content === undefined) return start;
    return start + (tag === 'script' ? content : escape(content)) + '</' + tag + '>';
  });
  return template.replace('</head>', () => tags.join('\n    ') + '\n  </head>');
}

export function pageFile(pathname) {
  const path = pagePath(pathname);
  if (path === '/') return 'index.html';
  return publicPaths.includes(path) ? 'pages' + path + '.html' : 'pages/private.html';
}

// Duplicate only the small HTML shell, keeping Vite's hashed JS and CSS shared.
export function pageMetadataPlugin(origin) {
  return {
    name: 'lynky-page-metadata',
    enforce: 'post',
    transformIndexHtml(html, ctx) {
      if (!ctx.server || ctx.path !== '/index.html') return;
      const { pathname } = new URL(ctx.originalUrl || '/', origin);
      return pageHtml(html, pathname, origin);
    },
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const index = bundle['index.html'];
        if (!index && bundle['redirect.html']) return;
        if (!index) throw new Error('Missing index.html for Lynky page metadata');
        const template = typeof index.source === 'string' ? index.source : new TextDecoder().decode(index.source);
        for (const path of [...publicPaths.slice(1), '/private']) {
          this.emitFile({ type: 'asset', fileName: pageFile(path), source: pageHtml(template, path, origin) });
        }
        index.source = pageHtml(template, '/', origin);
        const urls = publicPaths.map(path => '<url><loc>' + escape(new URL(path, origin).href) + '</loc></url>');
        this.emitFile({
          type: 'asset', fileName: 'sitemap.xml',
          source: '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
            urls.join('\n') + '\n</urlset>\n',
        });
        this.emitFile({
          type: 'asset', fileName: 'robots.txt',
          source: 'User-agent: *\nAllow: /\nSitemap: ' + new URL('/sitemap.xml', origin).href + '\n',
        });
      },
    },
  };
}
