import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { TURNSTILE_SCRIPT_SRC } from './src/lib/turnstile.js'
import { readRedirectCode } from './src/lib/redirect-path.js'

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

  const siteUrl = (
    env.VITE_SITE_URL || 'http://localhost:5173'
  ).replace(/\/$/, '')
  const siteOrigin = new URL(siteUrl).origin
  const apiUrl = new URL(env.VITE_API_URL, siteOrigin)
  const useLocalApiProxy = apiUrl.origin !== siteOrigin &&
    ['localhost', '127.0.0.1', '[::1]'].includes(apiUrl.hostname)

  const rewriteRedirect = (req, _res, next) => {
    const url = new URL(req.url, 'http://localhost')
    if (['GET', 'HEAD'].includes(req.method) && req.headers.accept?.includes('text/html') &&
        readRedirectCode(url.pathname)) {
      req.url = '/redirect.html' + url.search
    }
    next()
  }

  return {
    ...(useLocalApiProxy ? {
      // The served MCP manifest uses same-origin paths, including in dev.
      server: { proxy: { '/api/v1': apiUrl.origin, '/sysadmin/api': apiUrl.origin } },
      preview: { proxy: { '/api/v1': apiUrl.origin, '/sysadmin/api': apiUrl.origin } },
    } : {}),
    plugins: [
      react(),
      tailwindcss(),
      {
        name: 'lynky-short-link-page',
        transformIndexHtml(_html, ctx) {
          if (ctx.path !== '/redirect.html' || env.VITE_TURNSTILE_REDIRECT_ENABLED?.trim() !== 'true') return
          return [
            { tag: 'link', attrs: { rel: 'preconnect', href: new URL(TURNSTILE_SCRIPT_SRC).origin }, injectTo: 'head-prepend' },
            { tag: 'link', attrs: { rel: 'preload', as: 'script', href: TURNSTILE_SCRIPT_SRC }, injectTo: 'head-prepend' },
          ]
        },
        configureServer(server) {
          server.middlewares.use(rewriteRedirect)
        },
        configurePreviewServer(server) {
          server.middlewares.use(rewriteRedirect)
        },
      },
      {
        name: 'site-url-html',
        transformIndexHtml(html) {
          return html.replaceAll('%SITE_URL%', siteUrl)
        },
      },
    ],
  }
})
