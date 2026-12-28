import { defineConfig } from 'vite'
import basicSsl from '@vitejs/plugin-basic-ssl'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { VitePWA } from 'vite-plugin-pwa'
import pairingNetwork from '../server/pairing-network.cjs'

const apiTarget = new URL(process.env.HABITLINE_API_TARGET || 'http://127.0.0.1:3001')
if (!pairingNetwork.localAuthority(apiTarget.host) || !['http:', 'https:'].includes(apiTarget.protocol) ||
  apiTarget.username || apiTarget.password || apiTarget.pathname !== '/' || apiTarget.search || apiTarget.hash) {
  throw new Error('Habitline browser API target must be a loopback origin')
}

const localBrowserOnly = {
  name: 'habitline-loopback-browser',
  configureServer(server) { server.middlewares.use(checkLocalBrowser) },
  configurePreviewServer(server) { server.middlewares.use(checkLocalBrowser) },
}

// Vite's string shorthand rewrites Host, breaking the API's Origin/Host check.
const apiProxy = { '/api': { target: apiTarget.origin, changeOrigin: false } }

function checkLocalBrowser(req, res, next) {
  const authority = req.headers[':authority']
  const host = req.headers.host || authority
  const origin = req.headers.origin
  const scheme = req.socket.encrypted ? 'https' : 'http'
  if (!pairingNetwork.loopback(req.socket.remoteAddress) || !pairingNetwork.localAuthority(host) ||
    (authority && req.headers.host && authority !== req.headers.host) ||
    (req.url?.startsWith('/api') && origin && origin !== scheme + '://' + host)) {
    res.statusCode = 403
    res.end('Open Habitline on this laptop.')
    return
  }
  // The upstream API receives HTTP/1.1 and must see the same validated authority.
  req.headers.host = host
  next()
}

export default defineConfig({
  plugins: [
    localBrowserOnly,
    react(),
    tailwindcss(),
    basicSsl(),
    VitePWA({
      registerType: 'autoUpdate',
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.js',
      includeAssets: ['favicon.svg', 'icon-192.png', 'icon-512.png'],
      manifest: {
        name: 'Habitline — Habit Tracker',
        short_name: 'Habitline',
        description: 'A personal habit tracker.',
        theme_color: '#151313',
        background_color: '#151313',
        display: 'standalone',
        orientation: 'portrait',
        start_url: '/',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
        ]
      },
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
      }
    })
  ],
  preview: { host: '127.0.0.1', proxy: apiProxy },
  server: {
    host: '127.0.0.1',
    https: true,
    proxy: apiProxy,
  }
})
