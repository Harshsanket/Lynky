import { Buffer } from 'node:buffer'
import { defineConfig, loadEnv } from 'vite'
import { pageFile, pageMetadataPlugin } from './scripts/page-html.mjs'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { TURNSTILE_SCRIPT_ID, TURNSTILE_SCRIPT_SRC } from './src/lib/turnstile.js'
import { proxyRequest } from './src/server/proxy.js'
import { redirectDocument } from './src/lib/redirect-failure.js'
import { shortLinkTarget, readResolverCode } from './src/lib/redirect-path.js'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '.', '')

  if (!env.VITE_API_URL) {
    throw new Error(
      'VITE_API_URL is required. Set it in .env.local or the build environment.',
    )
  }

  if (!env.VITE_SHORT_URL) {
    throw new Error(
      'VITE_SHORT_URL is required. Set it in .env.local or the build environment.',
    )
  }

  for (const [flag, key] of [
    ['VITE_TURNSTILE_HOME_ENABLED', 'VITE_TURNSTILE_SITE_KEY'],
    ['VITE_TURNSTILE_REDIRECT_ENABLED', 'VITE_TURNSTILE_REDIRECT_SITE_KEY'],
    ['VITE_TURNSTILE_SYSADMIN_ENABLED', 'VITE_TURNSTILE_SITE_KEY'],
  ]) {
    const value = env[flag]?.trim()
    if (value !== 'true' && value !== 'false') {
      throw new Error(`${flag} must be set to true or false`)
    }
    if (value === 'true' && !env[key]?.trim()) {
      throw new Error(`${key} is required when ${flag}=true`)
    }
  }

  function publicOrigin(value, key) {
    const parsed = new URL(value)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.href !== parsed.origin + '/') {
      throw new Error(key + ' must be an HTTP(S) origin without a subpath, query, fragment, or credentials')
    }
    return parsed.origin
  }
  const shortOrigin = publicOrigin(env.VITE_SHORT_URL, 'VITE_SHORT_URL')
  const siteOrigin = publicOrigin(env.VITE_SITE_URL || shortOrigin, 'VITE_SITE_URL')
  const apiUrl = new URL(env.VITE_API_URL, siteOrigin)
  const useLocalApiProxy = apiUrl.origin !== siteOrigin &&
    ['localhost', '127.0.0.1', '[::1]'].includes(apiUrl.hostname)

  const rewriteRedirect = development => async (req, res, next) => {
    const url = new URL(req.url, 'http://localhost')
    const target = shortLinkTarget(url.pathname, req.method, env.VITE_TURNSTILE_REDIRECT_ENABLED.trim() === 'true')
    if (target) req.url = target === '/redirect.html' ? target + url.search : target
    if (!development && !target && ['GET', 'HEAD'].includes(req.method) &&
        !url.pathname.includes('.') && !/^\/(api\/v1|sysadmin\/api)(\/|$)/i.test(url.pathname)) {
      req.url = '/' + pageFile(url.pathname) + url.search
    }
    const code = readResolverCode(target || url.pathname)
    if (!useLocalApiProxy || !code || !['GET', 'POST'].includes(req.method) ||
        !req.headers.accept?.includes('text/html')) return next()
    try {
      const request = new Request(new URL(req.url, 'http://' + req.headers.host), {
        method: req.method, headers: req.headers,
        ...(req.method === 'POST' ? { body: req, duplex: 'half' } : {}),
      })
      const response = await proxyRequest(request, new URL(target || url.pathname, apiUrl.origin), { development })
      res.statusCode = response.status
      for (const name of ['location', 'content-type', 'cache-control', 'retry-after', 'referrer-policy']) {
        if (response.headers.has(name)) res.setHeader(name, response.headers.get(name))
      }
      res.end(Buffer.from(await response.arrayBuffer()))
    } catch (error) {
      next(error)
    }
  }

  return {
    ...(useLocalApiProxy ? {
      // The served MCP manifest uses same-origin paths, including in dev.
      server: { proxy: { '/api/v1': apiUrl.origin, '/sysadmin/api': apiUrl.origin } },
      preview: { proxy: { '/api/v1': apiUrl.origin, '/sysadmin/api': apiUrl.origin } },
    } : {}),
    plugins: [
      {
        name: 'lynky-redirect-document',
        transformIndexHtml: {
          order: 'pre',
          handler(html, ctx) {
            return ctx.path === '/redirect.html' ? redirectDocument() : html
          },
        },
        generateBundle() {
          const flags = Object.fromEntries(['home', 'redirect', 'sysadmin'].map(key =>
            [key, env['VITE_TURNSTILE_' + key.toUpperCase() + '_ENABLED'].trim() === 'true']))
          this.emitFile({ type: 'asset', fileName: 'lynky-config.json', source: JSON.stringify(flags) })
        },
      },
      react(),
      tailwindcss(),
      {
        name: 'lynky-short-link-page',
        transformIndexHtml(_html, ctx) {
          const attrs = { id: TURNSTILE_SCRIPT_ID, src: TURNSTILE_SCRIPT_SRC, async: true, fetchpriority: 'high' }
          if (ctx.path !== '/redirect.html') {
            // The SPA shares one document. Only start Cloudflare on protected pages.
            const paths = []
            if (env.VITE_TURNSTILE_HOME_ENABLED.trim() === 'true') paths.push('/')
            if (env.VITE_TURNSTILE_SYSADMIN_ENABLED.trim() === 'true') paths.push('/sysadmin/recover')
            if (!paths.length) return
            return [{
              tag: 'script',
              injectTo: 'head-prepend',
              children: `if (${JSON.stringify(paths)}.includes(location.pathname.replace(/\\/$/, '') || '/')) {
                const script = document.createElement('script');
                Object.assign(script, ${JSON.stringify(attrs)}, { fetchPriority: 'high' });
                script.onerror = () => script.remove();
                document.head.appendChild(script);
              }`,
            }]
          }
          if (env.VITE_TURNSTILE_REDIRECT_ENABLED.trim() !== 'true') return
          return [
            { tag: 'link', attrs: { rel: 'preconnect', href: new URL(TURNSTILE_SCRIPT_SRC).origin }, injectTo: 'head-prepend' },
            { tag: 'script', attrs: { ...attrs, onerror: 'this.remove()' }, injectTo: 'head-prepend' },
          ]
        },
        configureServer(server) {
          server.middlewares.use(rewriteRedirect(true))
        },
        configurePreviewServer(server) {
          server.middlewares.use(rewriteRedirect(false))
        },
      },
      pageMetadataPlugin(siteOrigin),
    ],
  }
})
