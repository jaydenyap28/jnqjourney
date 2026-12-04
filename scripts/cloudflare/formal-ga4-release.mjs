import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { formalDigest } from '../../cloudflare/admin-preview/formal-publication.mjs'
import { GA4_MEASUREMENT_ID, verifyLocalStaticAnalytics, verifyStaticAnalytics } from './static-analytics.mjs'

const origin = 'https://www.jnqjourney.com'
const baselineControl = 'artifacts/cloudflare-static-recovery/runs/image-emergency-20261111/production-deploy'
const release = path.resolve('artifacts/ga4-recovery/release')
const json = file => readFile(file, 'utf8').then(JSON.parse)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')

function isGa4DeltaPath(file) {
  return /^\/(?:_next\/(?:static|data)\/[^?#]+|(?:[\w-]+\/)*[\w-]+\.(?:html|txt))$/.test(file) &&
    !file.split('/').some(part => part === '..' || part === '.') &&
    !/^\/(?:media|public-data|admin|api|robots\.txt)(?:\/|$)/.test(file)
}

async function verifyDelta(directory, files) {
  async function walk(relative = '') {
    for (const entry of await readdir(path.join(directory, relative), { withFileTypes: true })) {
      const file = path.posix.join(relative, entry.name)
      if (entry.isDirectory()) { await walk(file); continue }
      assert.ok(entry.isFile() && files['/' + file], 'UNAPPROVED_GA4_UPLOAD_FILE')
      assert.equal(sha(await readFile(path.join(directory, file))), files['/' + file], 'GA4_DELTA_FILE_CHANGED')
      checked++
    }
  }
  let checked = 0
  await walk()
  assert.equal(checked, Object.keys(files).length, 'GA4_DELTA_FILE_MISSING')
}

export async function prepareGa4Release({ job, live, cloud, workspace }) {
  const approved = job.payload.staticRelease
  assert.equal(approved.kind, 'ga4')
  assert.match(approved.gitCommit, /^[a-f0-9]{40}$/)
  assert.equal(await formalDigest(job.payload.feeds), await formalDigest(live.source.feeds))
  assert.equal(job.payload.packageMediaRevision, live.source.packageMediaRevision)
  assert.deepEqual(job.payload.approvals, [])
  assert.deepEqual(job.payload.media, [])
  assert.deepEqual(job.payload.removed, { spot: [], note: [], guide: [] })
  assert.ok(live.routes.length && live.mediaPaths.length)
  const plan = await json(path.join(release, 'delta-plan.json'))
  assert.equal(await formalDigest(plan), approved.planSha256)
  assert.equal(plan.expectedProductionId, live.deploymentId)
  const baseline = await cloud('/deployments/' + live.deploymentId)
  assert.equal(await formalDigest(baseline.files), plan.baseManifestDigest, 'GA4_BASELINE_CHANGED')
  assert.ok(baseline.environment === 'production' && baseline.latest_stage.status === 'success' && !baseline.uses_functions)
  assert.ok(Object.keys(plan.delta).every(isGa4DeltaPath))
  assert.ok(Object.keys(plan.delta).filter(file => !file.startsWith('/_next/')).every(file => Object.hasOwn(baseline.files, file)))
  assert.ok(plan.reusedMediaPaths === live.mediaPaths.length && live.mediaPaths.every(file => Object.hasOwn(baseline.files, file)))
  assert.equal(new Set([...Object.keys(baseline.files), ...Object.keys(plan.delta)]).size, plan.newFileCount)
  assert.ok(plan.newFileCount <= 20000)
  const output = path.join(release, 'ga4-delta')
  await verifyDelta(output, plan.delta)
  await verifyLocalStaticAnalytics(path.join(release, 'source/out'))
  const receiptResponse = await fetch(origin + '/_publication.json', { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20000) })
  assert.ok(receiptResponse.ok)
  const receipt = await receiptResponse.json()
  assert.equal(receipt.formalJobId, live.id)
  assert.equal(receipt.packageMediaRevision, live.source.packageMediaRevision)
  assert.equal(receipt.packageMediaImages, 32)
  const content = JSON.stringify({ ...receipt, formalMigration: 'PRODUCTION_GA4_AUTHORIZED', previousProductionId: live.deploymentId,
    formalJobId: job.id, gitCommit: approved.gitCommit, ga4MeasurementId: GA4_MEASUREMENT_ID })
  const journal = path.join(workspace, 'production-publisher', 'ga4-release-' + job.id.slice(0, 16))
  await mkdir(journal)
  await writeFile(path.join(output, '_publication.json'), content, { flag: 'wx' })
  return { output, journal, receiptSha256: sha(content), baseManifestDigest: plan.baseManifestDigest,
    files: { ...plan.delta, '/_publication.json': sha(content) }, control: plan.control, previousProductionId: live.deploymentId,
    routes: live.routes, mediaPaths: live.mediaPaths, redirects: [], source: live.source }
}

export async function submitGa4Release({ record, cloud, settings, token, account, cloudBase, run }) {
  const built = record.built
  await verifyDelta(built.output, built.files)
  const baseline = await cloud('/deployments/' + built.previousProductionId)
  assert.equal(await formalDigest(baseline.files), built.baseManifestDigest)
  const control = await Promise.all(['_headers', '_redirects'].map(async file => {
    const bytes = await readFile(path.join(baselineControl, file))
    assert.equal(sha(bytes), built.control[file], 'GA4_PAGES_CONTROL_FILE_CHANGED')
    return new File([bytes], file)
  }))
  async function request(url, authorization, body) {
    const response = await fetch(url, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + authorization,
      ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}) }, body, redirect: 'error', signal: AbortSignal.timeout(45000) })
    const result = await response.json()
    assert.ok(response.ok && result.success, 'GA4_PAGES_API_' + response.status + '_' + (result.errors?.[0]?.code || 'UNKNOWN'))
    return result.result
  }
  const { jwt } = await request(cloudBase + '/upload-token', token)
  const uploadManifest = path.join(built.journal, 'uploaded.json')
  await run(process.execPath, [settings.wranglerCli, 'pages', 'project', 'upload', built.output, '--output-manifest-path', uploadManifest], {
    windowsHide: true, timeout: 12 * 60_000, maxBuffer: 4 * 1024 ** 2,
    env: { ...process.env, CF_PAGES_UPLOAD_JWT: jwt, CLOUDFLARE_ACCOUNT_ID: account, WRANGLER_SEND_METRICS: 'false' },
  }).catch(error => { throw Error('GA4_DELTA_UPLOAD_' + (error.code || 'FAILED')) })
  const uploaded = await json(uploadManifest)
  assert.deepEqual(Object.keys(uploaded).sort(), Object.keys(built.files).sort())
  assert.ok(Object.values(uploaded).every(hash => /^[a-f0-9]{32}$/.test(hash)))
  const manifest = { ...baseline.files, ...uploaded }
  assert.ok(built.mediaPaths.every(file => manifest[file] === baseline.files[file]))
  assert.ok(Object.keys(manifest).length <= 20000)
  const missing = await request('https://api.cloudflare.com/client/v4/pages/assets/check-missing', jwt,
    JSON.stringify({ hashes: [...new Set(Object.values(uploaded))] }))
  assert.deepEqual(missing, [], 'GA4_DELTA_CACHE_INCOMPLETE')
  await writeFile(path.join(built.journal, 'expected-manifest.json'), JSON.stringify(manifest), { flag: 'wx' })
  const project = await cloud('')
  assert.equal(project.canonical_deployment.id, built.previousProductionId)
  assert.equal(project.production_branch, record.branch)
  const form = new FormData()
  form.set('manifest', JSON.stringify(manifest))
  form.set('branch', record.branch)
  form.set('commit_hash', record.commit)
  form.set('commit_message', 'Restore GA4 on the static site')
  for (const file of control) form.set(file.name, file)
  const deployment = await request(cloudBase + '/deployments', token, form)
  assert.equal(deployment.environment, 'production')
  await writeFile(path.join(built.journal, 'submitted.json'), JSON.stringify({ id: deployment.id }), { flag: 'wx' })
}

export async function verifyGa4Release({ record, deployment, cloud, get }) {
  const actual = await cloud('/deployments/' + deployment.id)
  assert.deepEqual(actual.files, await json(path.join(record.built.journal, 'expected-manifest.json')))
  for (const base of [origin, new URL(deployment.url).origin]) {
    await verifyStaticAnalytics(async file => {
      const route = file === '/index.html' ? '/' : file === '/en.html' ? '/en' : file
      return (await get(base, route)).toString()
    })
  }
}
