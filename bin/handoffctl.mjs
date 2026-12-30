#!/usr/bin/env node
import { main } from '../src/cli.mjs'

main(process.argv.slice(2)).catch((err) => {
  const json = process.argv.includes('--json')
  if (json) process.stderr.write(JSON.stringify({ ok: false, error: { message: err?.message || String(err), code: err?.code || 'error' } }) + '\n')
  else process.stderr.write(`Error: ${err?.message || String(err)}\n`)
  process.exitCode = 1
})
