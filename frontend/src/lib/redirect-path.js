const publicRoutes = ['api', 'about', 'blog', 'mcp', 'iphone-shortcut'];
const reservedRoutes = ['sysadmin', 'health', 'ready', 'ping', 'stats', 'status'];
const siteRoutes = new Set([...publicRoutes, ...reservedRoutes]);

export function readRedirectCode(pathname) {
  let path;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }

  const code = publicPath.exec(path)?.[1];
  return code && !siteRoutes.has(code.toLowerCase()) ? code : null;
}

export const codePattern = '[0-9A-Za-z]{1,64}';
const publicPath = new RegExp('^/(' + codePattern + ')/?$');
const resolver = new RegExp('^/api/v1/r/(' + codePattern + ')/?$');
export const readResolverCode = path => resolver.exec(path)?.[1];
export const resolverPath = code => '/api/v1/r/' + encodeURIComponent(code);

export function shortLinkTarget(pathname, method, verify) {
  if (method !== 'GET' && method !== 'HEAD') return null;
  const code = readRedirectCode(pathname);
  return code ? (verify ? '/redirect.html' : resolverPath(code)) : null;
}

export function shortLinkRewrites() {
  const insensitive = name => name.replace(/[a-z]/g, c => '[' + c.toUpperCase() + c + ']');
  return [
    ...publicRoutes.map(name => ({
      source: '/(' + insensitive(name) + ')(/?)',
      destination: '/pages/' + name + '.html',
    })),
    { source: '/(' + reservedRoutes.map(insensitive).join('|') + ')(/?)', destination: '/pages/private.html' },
    { source: '/(' + codePattern + ')(/?)', destination: '/redirect.html' },
  ];
}
