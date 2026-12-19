import type { Plugin } from 'vite'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { iconToHTML } from '@iconify/utils'

// Keep hand-drawn inventory icons separate from the official game assets.
// Iconify exports the inline artwork as standalone, namespaced SVG images.
export function seedBadges(): Plugin {
  const root = fileURLToPath(new URL('../core/src/gameConfig/', import.meta.url))
  const assets = new Map<string, string>()
  function collect(folder: string, output: string, pattern: RegExp, size: '64' | '128') {
    const dir = join(root, folder)
    const viewBox = '0 0 ' + size + ' ' + size
    const opening = '<svg width="' + size + '" height="' + size + '" viewBox="' + viewBox + '">'
    for (const name of readdirSync(dir)) {
      if (!pattern.test(name))
        continue
      const markup = readFileSync(join(dir, name), 'utf8').trim()
      const body = markup.startsWith(opening) && markup.endsWith('</svg>') && markup.slice(opening.length, -6)
      if (!body || /<(?!\/?(?:circle|ellipse|g|path|rect|title)\b)|href\s*=|on\w+\s*=|url\s*\(|style\s*=/i.test(body))
        throw new Error('Invalid inventory icon ' + name)
      assets.set(output + '/' + name, iconToHTML(body, { width: size, height: size, viewBox }))
    }
  }
  collect('seed_badges', 'seed-badges', /^\d+_Crop_\d+\.svg$/, '128')
  collect('event_icons', 'activity/event-icons', /^\d+\.svg$/, '64')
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
