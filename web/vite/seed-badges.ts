import type { Plugin } from 'vite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { iconToHTML } from '@iconify/utils'

// Keep hand-drawn inventory icons separate from the official game assets.
// Iconify exports the inline artwork as standalone, namespaced SVG images.
export function seedBadges(): Plugin {
  const dir = fileURLToPath(new URL('../../core/src/gameConfig/seed_badges/', import.meta.url))
  const assets = new Map<string, string>()
  for (const name of readdirSync(dir)) {
    if (!/^\d+_Crop_\d+\.svg$/.test(name))
      continue
    const markup = readFileSync(join(dir, name), 'utf8').trim()
    const body = /^<svg width="128" height="128" viewBox="0 0 128 128">([\s\S]+)<\/svg>$/.exec(markup)?.[1]
    if (!body || /<(?!\/?(?:circle|ellipse|g|path|rect|title)\b)|href=|on\w+\s*=|url\(/i.test(body))
      throw new Error(`Invalid seed badge ${name}`)
    assets.set(`seed-badges/${name}`, iconToHTML(body, { width: '128', height: '128', viewBox: '0 0 128 128' }))
  }
  return {
    name: 'seed-badges',
    generateBundle() {
      for (const [fileName, source] of assets)
        this.emitFile({ type: 'asset', fileName, source })
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const image = assets.get(req.url?.slice(1).split('?')[0] ?? '')
        if (!image)
          return next()
        res.setHeader('Content-Type', 'image/svg+xml')
        res.end(image)
      })
    },
  }
}
