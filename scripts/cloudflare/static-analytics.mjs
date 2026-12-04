import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

// Public ID of the existing JnQ Journey GA4 web stream. Pages deploys prebuilt
// files, so its runtime variables and Vercel's environment cannot set this.
export const GA4_MEASUREMENT_ID = 'G-CP6YQH8L2L'
const tagLoader = 'www.googletagmanager.com/gtag/js?id='

export function staticBuildEnvironment(source = process.env) {
  const suppliedId = source.NEXT_PUBLIC_GA_MEASUREMENT_ID?.trim()
  if (suppliedId) assert.equal(suppliedId, GA4_MEASUREMENT_ID, 'STATIC_BUILD_GA4_STREAM_CHANGED')
  const env = Object.fromEntries(Object.entries(source).filter(([key]) =>
    /^(PATH|SystemRoot|WINDIR|TEMP|TMP|COMSPEC|PATHEXT|APPDATA|LOCALAPPDATA|USERPROFILE|NUMBER_OF_PROCESSORS)$/i.test(key)))
  return {
    ...env,
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    NEXT_PUBLIC_SITE_URL: 'https://www.jnqjourney.com',
    NEXT_PUBLIC_GA_MEASUREMENT_ID: GA4_MEASUREMENT_ID,
    NEXT_PUBLIC_STATIC_EXPORT: '1',
  }
}

export async function verifyStaticAnalytics(readAsset) {
  const cache = new Map()
  for (const file of ['/index.html', '/en.html']) {
    const html = await readAsset(file)
    const scripts = new Set(Array.from(html.matchAll(/<script\b[^>]*\bsrc="(\/_next\/static\/[a-zA-Z0-9_./-]+\.js)"/g), match => match[1]))
    assert.ok(scripts.size, 'STATIC_BUILD_GA4_NO_SCRIPTS_' + file)
    const sources = await Promise.all(Array.from(scripts, asset => {
      if (!cache.has(asset)) cache.set(asset, readAsset(asset))
      return cache.get(asset)
    }))
    assert.ok(html.includes(GA4_MEASUREMENT_ID) || sources.some(source => source.includes(GA4_MEASUREMENT_ID)),
      'STATIC_BUILD_GA4_ID_MISSING_' + file)
    assert.ok(sources.some(source => source.includes(tagLoader)), 'STATIC_BUILD_GA4_TAG_MISSING_' + file)
    assert.ok(sources.some(source => source.includes('send_page_view')), 'STATIC_BUILD_GA4_CONFIG_MISSING_' + file)
  }
}

export function verifyLocalStaticAnalytics(directory) {
  return verifyStaticAnalytics(file => readFile(path.join(directory, file.slice(1)), 'utf8'))
}
