import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

// Verify a flat dist/ bundle closure (static + dynamic imports, direct + ternary worker URLs),
// required embedded strings, and optional Node worker startup smoke check.
const rawArgs = process.argv.slice(2)
const smokeWorker = rawArgs[0] === '--smoke-worker'
const [entryArg, ...needles] = smokeWorker ? rawArgs.slice(1) : rawArgs
if (!entryArg) {
  console.error('Usage: verify-bundle-closure.mjs [--smoke-worker] <entrypoint.js> [needle ...]')
  process.exit(2)
}

const entry = resolve(entryArg)
const distDir = dirname(entry)
const visited = new Set()
const stack = [entry]
const importRe = /(?:^|[\s;])(?:import|export)\s*(?:[^"'();]*?\s+from\s*)?["'](\.[^"']+\.js)["']/gm
const dynamicImportRe = /\bimport\s*\(\s*["'](\.[^"']+\.js)["']\s*\)/g
const workerUrlRe = /new\s+URL\(((?:[^;()]|\([^;()]*\))*?),\s*import\.meta\.url\s*\)/g
const relativeJsLiteralRe = /["'](\.[^"']+\.js)["']/g
const texts = []

const checkFlatTarget = (kind, file, specifier) => {
  const target = resolve(dirname(file), specifier)
  if (dirname(target) !== distDir) {
    console.error(`${kind} escapes flat dist directory: ${specifier} (${target})`)
    process.exit(1)
  }
  return target
}

while (stack.length > 0) {
  const file = stack.pop()
  if (visited.has(file)) continue
  if (!existsSync(file)) {
    console.error(`Missing imported bundle chunk: ${file}`)
    process.exit(1)
  }
  visited.add(file)
  const text = readFileSync(file, 'utf8')
  texts.push(text)

  for (const re of [importRe, dynamicImportRe]) {
    re.lastIndex = 0
    for (let match = re.exec(text); match !== null; match = re.exec(text)) {
      const target = checkFlatTarget('Bundle chunk', file, match[1])
      if (!visited.has(target)) stack.push(target)
    }
  }

  workerUrlRe.lastIndex = 0
  for (let match = workerUrlRe.exec(text); match !== null; match = workerUrlRe.exec(text)) {
    relativeJsLiteralRe.lastIndex = 0
    for (let lit = relativeJsLiteralRe.exec(match[1]); lit !== null; lit = relativeJsLiteralRe.exec(match[1])) {
      const target = checkFlatTarget('Worker URL', file, lit[1])
      if (!existsSync(target)) {
        console.error(`Missing worker module referenced by ${file}: ${lit[1]} (${target})`)
        process.exit(1)
      }
    }
  }
}

for (const needle of needles) {
  if (!texts.some((text) => text.includes(needle))) {
    console.error(`Bundle closure for ${entryArg} is missing expected string: ${needle}`)
    process.exit(1)
  }
}

if (smokeWorker) {
  await new Promise((resolvePromise, rejectPromise) => {
    const worker = new Worker(pathToFileURL(entry), { env: {} })
    let settled = false
    let timer
    const finish = (error) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      worker.terminate().then(
        () => (error ? rejectPromise(error) : resolvePromise()),
        () => (error ? rejectPromise(error) : resolvePromise()),
      )
    }
    worker.once('online', () => {
      timer = setTimeout(() => finish(), 200)
    })
    worker.once('error', (error) => finish(error))
    worker.once('exit', (code) => {
      if (code === 0) finish()
      else finish(new Error(`Worker ${entryArg} exited prematurely with code ${code}`))
    })
    // Safety fallback if 'online' never fires.
    setTimeout(() => finish(new Error(`Worker ${entryArg} failed to come online within 5000ms`)), 5000).unref()
  })
}
