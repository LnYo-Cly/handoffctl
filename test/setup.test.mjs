import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseCodexProviders } from '../src/setup.mjs'
import { runSetup, safeBaseUrlText } from '../src/setup.mjs'
import { loadConfig } from '../src/config.mjs'

const sampleToml = `
[model_providers.pirten_a]
name = "Pirten A"
base_url = "https://gw-a.example/v1"
wire_api = "responses"
env_key = "PIRTEN_A_API_KEY"
requires_openai_auth = false
experimental_bearer_token = "do-not-leak-this"

[model_providers.pirten_b]
name = "Pirten B"
base_url = "https://gw-b.example/v1"
wire_api = "responses"
env_key = "PIRTEN_B_API_KEY"
`

test('Codex provider parsing exposes routing fields only, never secret fields', () => {
  const providers = parseCodexProviders(sampleToml)
  assert.deepEqual(providers.map((p) => p.id), ['pirten_a', 'pirten_b'])
  assert.equal(providers[0].env_key, 'PIRTEN_A_API_KEY')
  const serialized = JSON.stringify(providers)
  assert.ok(!serialized.includes('do-not-leak-this'))
  assert.equal(safeBaseUrlText('https://user:pass@gw-a.example/v1'), 'https://gw-a.example/v1')
})

async function scriptedSetup(home, answers) {
  let i = 0
  const questions = []
  const out = []
  const ask = async (q, fallback = '') => {
    questions.push(q)
    if (i >= answers.length) throw new Error('test answers exhausted at: ' + q)
    const a = answers[i++]
    return a === undefined || a === null || a === '' ? fallback : a
  }
  const print = (s) => out.push(String(s))
  const saved = await runSetup({ home, ask, print })
  return { saved, questions, out: out.join('\n') }
}

test('interactive setup creates two isolated lanes and saves config', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoffctl-setup-'))
  const home = path.join(dir, 'home')
  const codexHome = path.join(dir, 'codex')
  fs.mkdirSync(codexHome, { recursive: true })
  fs.writeFileSync(path.join(codexHome, 'config.toml'), sampleToml)
  const oldCodexHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = codexHome
  try {
    const { saved, out, questions } = await scriptedSetup(home, [
      '2', '2',
      '', 'pirten_a', 'pirten_a/gpt-6.3-astra', '1',
      '', 'pirten_b', 'pirten_b/gpt-6.3-astra', '2',
      'Y', 'Y',
    ])
    assert.ok(saved)
    assert.ok(out.includes('检测到 Codex 配置'))
    assert.ok(out.includes('pirten_a'))
    assert.ok(out.includes('pirten_b'))
    assert.ok(out.includes('handoffctl start --lane A'))
    assert.ok(questions.some((q) => q.includes('运行方式')))
    const cfg = loadConfig(home)
    assert.deepEqual(cfg.lanes, {
      A: { provider: 'pirten_a', model: 'pirten_a/gpt-6.3-astra', concurrency: 1 },
      B: { provider: 'pirten_b', model: 'pirten_b/gpt-6.3-astra', concurrency: 2 },
    })
    assert.equal(cfg.worker.softItems, 82)
    assert.equal(cfg.worker.hardItems, 93)
  } finally {
    if (oldCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = oldCodexHome
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('interactive setup supports single provider mode', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoffctl-setup-single-'))
  const home = path.join(dir, 'home')
  const oldCodexHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = path.join(dir, 'missing-codex')
  try {
    const { saved, out } = await scriptedSetup(home, ['1', 'pirten', 'pirten/gpt-6.3-astra', 'Y', 'Y'])
    assert.ok(saved)
    assert.ok(out.includes('以下 provider 未在 Codex 配置中发现'))
    const cfg = loadConfig(home)
    assert.equal(cfg.worker.provider, 'pirten')
    assert.equal(cfg.worker.model, 'pirten/gpt-6.3-astra')
    assert.deepEqual(cfg.lanes, {})
  } finally {
    if (oldCodexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = oldCodexHome
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
