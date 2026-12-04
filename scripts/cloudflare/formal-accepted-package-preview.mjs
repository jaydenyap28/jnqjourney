import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { formalDigest } from '../../cloudflare/admin-preview/formal-publication.mjs'
import packageMedia from '../../cloudflare/static-recovery/package-media-restoration.json' with { type: 'json' }
import { verifyStaticAnalytics } from './static-analytics.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const origin = 'https://www.jnqjourney.com'

export async function packageReleasePublicContentDigest(feeds) {
  const copy = structuredClone(feeds)
  const database = copy['database.json']
  delete database.inventory
  const visible = new Set(database.locations.map(location => String(location.id)))
  copy['location-slugs.json'] = Object.fromEntries(Object.entries(copy['location-slugs.json']).filter(([id]) => visible.has(id)))
  return formalDigest(copy)
}

export async function prepareAcceptedPackagePreview({ job, live, inventory, approval, cloud, workspace }) {
  const { previewId, manifestSha256, gitCommit } = approval.acceptedPackagePreview
  assert.match(previewId, /^[a-f0-9-]{36}$/)
  assert.match(gitCommit, /^[a-f0-9]{40}$/)
  assert.equal(job.payload.approvals.length, 1)
  assert.deepEqual(job.payload.approvals[0], { kind: 'media', key: 'package-images', version: job.payload.packageMediaRevision, action: 'publish' })
  assert.equal(job.payload.packageMediaRevision, await formalDigest(packageMedia))
  assert.equal(await packageReleasePublicContentDigest(job.payload.feeds), await packageReleasePublicContentDigest(live.source.feeds), 'PACKAGE_RELEASE_FEEDS_CHANGED')
  assert.equal(job.payload.media.length, 0)
  assert.ok(Object.values(job.payload.removed).every(items => items.length === 0))
  assert.ok(inventory?.routes?.length && inventory.mediaPaths?.length)
  const [preview, production] = await Promise.all([cloud('/deployments/' + previewId), cloud('/deployments/' + live.deploymentId)])
  assert.equal(preview.environment, 'preview')
  assert.equal(preview.latest_stage.status, 'success')
  assert.equal(preview.uses_functions, false)
  assert.match(preview.url, /^https:\/\/[a-f0-9]+\.jnqjourney-static-recovery-candidate\.pages\.dev$/)
  assert.equal(await formalDigest(preview.files), manifestSha256, 'APPROVED_PREVIEW_MANIFEST_CHANGED')
  await verifyStaticAnalytics(async file => {
    assert.ok(Object.hasOwn(preview.files, file), 'APPROVED_PREVIEW_GA4_ASSET_MISSING')
    const urlPath = { '/index.html': '/', '/en.html': '/en' }[file] ?? file
    const response = await fetch(preview.url + urlPath, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20000) })
    assert.ok(response.ok, 'APPROVED_PREVIEW_GA4_ASSET_UNAVAILABLE')
    return response.text()
  })
  assert.ok(Object.keys(production.files).every(file => Object.hasOwn(preview.files, file)))
  for (const file of inventory.mediaPaths) assert.equal(preview.files[file], production.files[file])
  const newMedia = Object.keys(preview.files).filter(file => file.startsWith('/media/static/') && !production.files[file]).sort()
  assert.deepEqual(newMedia, packageMedia.decisions.map(row => row.path).sort())

  const readReceipt = async base => {
    const response = await fetch(base + '/_publication.json', { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20000) })
    assert.ok(response.ok)
    return response.json()
  }
  const [candidate, current] = await Promise.all([readReceipt(preview.url), readReceipt(origin)])
  assert.equal(candidate.previousProductionId, production.id)
  assert.equal(candidate.sourceFingerprint, current.sourceFingerprint)
  assert.equal(candidate.packageMediaRevision, job.payload.packageMediaRevision)
  assert.equal(candidate.packageMediaImages, newMedia.length)
  assert.equal(candidate.runtimeFunctions, 0)
  const receipt = { ...candidate, published: true, formalMigration: 'PRODUCTION_PACKAGE_MEDIA_AUTHORIZED',
    acceptedPreviewId: previewId, formalJobId: job.id, gitCommit }
  const output = path.join(workspace, 'production-publisher', 'package-release-' + job.id.slice(0, 16))
  await mkdir(output)
  const content = JSON.stringify(receipt)
  await writeFile(path.join(output, '_publication.json'), content, { flag: 'wx' })
  const cachedManifest = { ...preview.files, '/robots.txt': production.files['/robots.txt'] }
  return { output, receiptSha256: sha(content), cachedManifest, previousProductionId: production.id, routes: inventory.routes, redirects: [],
    mediaPaths: [...inventory.mediaPaths, ...newMedia], source: { ...live.source, packageMediaRevision: job.payload.packageMediaRevision } }
}

export async function submitAcceptedPackagePreview({ record, settings, token, account, cloudBase, run }) {
  async function request(url, authorization, body) {
    const response = await fetch(url, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + authorization,
      ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}) }, body, redirect: 'error', signal: AbortSignal.timeout(45000) })
    const data = await response.json()
    assert.ok(response.ok && data.success, `PACKAGE_PAGES_API_${response.status}`)
    return data.result
  }
  const { jwt } = await request(cloudBase + '/upload-token', token)
  const checkCache = files => request('https://api.cloudflare.com/client/v4/pages/assets/check-missing', jwt,
    JSON.stringify({ hashes: [...new Set(Object.values(files))] }))
  assert.deepEqual(await checkCache(record.built.cachedManifest), [], 'PACKAGE_RELEASE_CACHE_MISS')
  const manifestPath = path.join(record.built.output, '..', 'package-receipt-' + record.id + '.json')
  await run(process.execPath, [settings.wranglerCli, 'pages', 'project', 'upload', record.built.output, '--output-manifest-path', manifestPath], {
    windowsHide: true, timeout: 60000, env: { ...process.env, CF_PAGES_UPLOAD_JWT: jwt, CLOUDFLARE_ACCOUNT_ID: account, WRANGLER_SEND_METRICS: 'false' },
  }).catch(() => { throw Error('PACKAGE_RECEIPT_UPLOAD_FAILED') })
  const receiptManifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  assert.deepEqual(Object.keys(receiptManifest), ['/_publication.json'])
  const baseline = 'artifacts/cloudflare-static-recovery/runs/image-emergency-20261111/production-deploy'
  const form = new FormData()
  form.set('manifest', JSON.stringify({ ...record.built.cachedManifest, ...receiptManifest }))
  form.set('branch', record.branch)
  form.set('commit_hash', record.commit)
  form.set('commit_message', 'Restore 32 original travel package images')
  for (const file of ['_headers', '_redirects']) form.set(file, new File([await readFile(path.join(baseline, file))], file))
  const project = await request(cloudBase, token)
  assert.equal(project.canonical_deployment.id, record.built.previousProductionId)
  assert.equal(project.production_branch, record.branch)
  await request(cloudBase + '/deployments', token, form)
}

export async function verifyAcceptedPackageMedia(get) {
  for (const image of packageMedia.decisions) assert.equal(sha(await get(origin, image.path)), image.approvedBytesSha256)
}
