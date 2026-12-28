import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

// Verify a flat dist/ bundle closure, relative worker URLs, and required embedded strings.
const [entryArg, ...needles] = process.argv.slice(2)
if (!entryArg) {
  console.error('Usage: verify-bundle-closure.mjs <entrypoint.js> [needle ...]')
  process.exit(2)
}

const entry = resolve(entryArg)
const distDir = dirname(entry)
const visited = new Set()
const stack = [entry]
const importRe = /(?:^|[\s;])(?:import|export)\s*(?:[^"'();]*?\s+from\s*)?["'](\.[^"']+\.js)["']/gm
const workerUrlRe = /new\s+URL\(\s*["'](\.[^"']+\.js)["']\s*,\s*import\.meta\.url\s*\)/g
const texts = []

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

  importRe.lastIndex = 0
  for (let match = importRe.exec(text); match !== null; match = importRe.exec(text)) {
    const target = resolve(dirname(file), match[1])
    if (dirname(target) !== distDir) {
      console.error(`Bundle chunk escapes flat dist directory: ${match[1]} (${target})`)
      process.exit(1)
    }
    if (!visited.has(target)) stack.push(target)
  }

  workerUrlRe.lastIndex = 0
  for (let match = workerUrlRe.exec(text); match !== null; match = workerUrlRe.exec(text)) {
    const target = resolve(dirname(file), match[1])
    if (dirname(target) !== distDir) {
      console.error(`Worker URL escapes flat dist directory: ${match[1]} (${target})`)
      process.exit(1)
    }
    if (!existsSync(target)) {
      console.error(`Missing worker module referenced by ${file}: ${match[1]} (${target})`)
      process.exit(1)
    }
  }
}

for (const needle of needles) {
  if (!texts.some((text) => text.includes(needle))) {
    console.error(`Bundle closure for ${entryArg} is missing expected string: ${needle}`)
    process.exit(1)
  }
}
