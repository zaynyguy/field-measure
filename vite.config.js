import { defineConfig } from 'vite'

// Phones only allow GPS on https (or localhost). `npm run dev:phone` serves a self-signed
// https dev server on your LAN; accept the certificate warning once on the phone.
export default defineConfig(async () => {
  const plugins = []
  if (process.env.HTTPS) plugins.push((await import('@vitejs/plugin-basic-ssl')).default())
  return { base: './', plugins, server: { port: 5190 } }
})
