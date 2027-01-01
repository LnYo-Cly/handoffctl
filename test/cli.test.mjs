import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const bin = path.join(root, 'bin', 'handoffctl.mjs')

function runCli(args, env) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
  assert.equal(result.status, 0, `exit ${result.status}: ${result.stderr}`)
  return JSON.parse(result.stdout)
}

test('non-interactive setup parses boolean flag, saves single mode and multi lanes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoffctl-cli-setup-'))
  const env = {
    HANDOFFCTL_HOME: path.join(dir, 'home'),
    CODEX_HOME: path.join(dir, 'codex'),
  }
  fs.mkdirSync(env.CODEX_HOME, { recursive: true })
  fs.writeFileSync(path.join(env.CODEX_HOME, 'config.toml'), [
    '[model_providers.pirten]',
    'name = "Pirten"',
    'base_url = "http://127.0.0.1:3425/v1"',
    'wire_api = "responses"',
    'requires_openai_auth = false',
    '',
  ].join('\n'), 'utf8')
  try {
    const single = runCli([
      'setup', '--non-interactive', '--mode', 'single',
      '--provider', 'pirten', '--model', 'pirten/gpt-6.3-astra',
      '--min-assistant-messages', '12', '--max-assistant-messages', '80', '--json',
    ], env)
    assert.equal(single.saved, true)
    assert.equal(single.worker.provider, 'pirten')
    assert.equal(single.worker.model, 'pirten/gpt-6.3-astra')
    assert.deepEqual(single.lanes, {})
    assert.deepEqual(single.warnings, [])
    assert.deepEqual(single.session, { minAssistantMessages: 12, maxAssistantMessages: 80, minUserTurns: 2, maxAssistantCalls: 95 })

    const lanes = {
      A: { provider: 'pirten', model: 'pirten/gpt-6.3-astra', concurrency: 1 },
      B: { provider: 'pirten', model: 'pirten/gpt-6.2-sol', concurrency: 2 },
    }
    const multi = runCli(['setup', '--non-interactive', '--lanes', JSON.stringify(lanes), '--json'], env)
    assert.equal(multi.saved, true)
    assert.deepEqual(multi.lanes, lanes)
    assert.deepEqual(multi.warnings, [])

    const saved = JSON.parse(fs.readFileSync(path.join(env.HANDOFFCTL_HOME, 'config.json'), 'utf8'))
    assert.deepEqual(saved.lanes, lanes)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
