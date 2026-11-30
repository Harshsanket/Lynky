const siteRoutes = new Set([
  'api', 'about', 'blog', 'mcp', 'sysadmin',
  'health', 'ready', 'ping', 'stats', 'status',
]);

export function readRedirectCode(pathname) {
  let path;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }

  const code = /^\/([0-9A-Za-z]{1,64})\/?$/.exec(path)?.[1];
  return code && !siteRoutes.has(code.toLowerCase()) ? code : null;
}
