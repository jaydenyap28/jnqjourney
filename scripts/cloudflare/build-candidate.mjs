import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { staticBuildEnvironment, verifyLocalStaticAnalytics } from './static-analytics.mjs'
const root = process.cwd()
const env = staticBuildEnvironment()
const source = process.argv.includes('--recovery') ? (await import('./recovery-sources.mjs')).SOURCE : process.argv.includes('--public-readiness') ? 'artifacts/cloudflare-public-readiness/source' : 'artifacts/cloudflare-candidate/source'
const dependencies=process.env.JNQ_RECOVERY_VERIFIED_MEDIA&&process.argv.includes('--recovery')?source:root
const result = spawnSync(process.execPath, [path.join(dependencies,'node_modules/next/dist/bin/next'),'build'], {cwd:path.resolve(root,source),env,stdio:'inherit'})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
if (process.exitCode === 0) await verifyLocalStaticAnalytics(path.resolve(root, source, 'out'))
if(process.exitCode===0&&process.argv.includes('--recovery')&&process.env.JNQ_RECOVERY_REUSE_MEDIA==='1'){
  const {readFinalMediaPlan,linkFinalMediaToExport}=await import('./recovery-media-staging.mjs')
  const media=await readFinalMediaPlan({reuseExistingMedia:true})
  await linkFinalMediaToExport(path.resolve(root,source,'out'),media)
}
