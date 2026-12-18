import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import vm from 'node:vm'

const OPAQUE_TOKEN_SESSION_CHECK =
  /let ([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\.sessionId\?\?void 0;if\(\1\)\{let ([A-Za-z_$][\w$]*)=await ([A-Za-z_$][\w$]*)\.context\.adapter\.findOne\(\{model:"session",where:\[\{field:"id",value:\1\}\]\}\);if\(!\3\|\|\3\.expiresAt<new Date\)return ([A-Za-z_$][\w$]*)\(\)\}/g

const OFFLINE_ACCESS_REPLACEMENT =
  'let $1=$2.sessionId??void 0;if($1){let $3=await $4.context.adapter.findOne({model:"session",where:[{field:"id",value:$1}]});if(!$3||$3.expiresAt<new Date){if(!$2.scopes?.includes("offline_access"))return $5();$1=void 0}}'

export function patchOAuthSessionCheck(source, filename = 'chunk.js') {
  let matches = 0
  const patched = source.replace(OPAQUE_TOKEN_SESSION_CHECK, (...args) => {
    matches += 1
    const [, sidVar, tokenVar, sessionVar, ctxVar, inactiveFn] = args
    return OFFLINE_ACCESS_REPLACEMENT.replaceAll('$1', sidVar)
      .replaceAll('$2', tokenVar)
      .replaceAll('$3', sessionVar)
      .replaceAll('$4', ctxVar)
      .replaceAll('$5', inactiveFn)
  })
  if (matches > 0) {
    // Parse patched chunk to fail closed if syntax is invalid.
    new vm.Script(patched, { filename })
  }
  return { patched, matches }
}

function collectJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      collectJsFiles(fullPath, out)
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(fullPath)
    }
  }
  return out
}

export function patchChunksDir(
  sourceDir = '/app/app/.next/server/chunks',
  targetDir = '/work/chunks',
) {
  fs.rmSync(targetDir, { recursive: true, force: true })
  fs.cpSync(sourceDir, targetDir, { recursive: true })

  const patchedFiles = []
  let totalMatches = 0

  for (const filePath of collectJsFiles(targetDir)) {
    const source = fs.readFileSync(filePath, 'utf8')
    const { patched, matches } = patchOAuthSessionCheck(source, filePath)
    if (matches > 0) {
      fs.writeFileSync(filePath, patched, 'utf8')
      patchedFiles.push(path.relative(targetDir, filePath))
      totalMatches += matches
    }
  }

  if (patchedFiles.length === 0) {
    throw new Error(
      'Review the OAuth offline_access session patch against the new frontend image (0 chunks matched)',
    )
  }

  return { patchedFiles, totalMatches }
}

if (
  process.argv[1] &&
  pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url
) {
  const { patchedFiles, totalMatches } = patchChunksDir(process.argv[2], process.argv[3])
  console.log(
    `[oauth-offline-access] patched ${patchedFiles.length} chunk(s) (${totalMatches} match(es)): ${patchedFiles.join(', ')}`,
  )
}
