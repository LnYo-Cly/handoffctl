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

async function scriptedSetup(home, answers, opts = {}) {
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
  const saved = await runSetup({
    home, ask, print,
    askSecret: opts.askSecret || ask,
    fetchModels: opts.fetchModels || (async () => { throw new Error('unexpected model fetch') }),
    ...(opts.codexConfig ? { codexConfig: opts.codexConfig } : {}),
  })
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

test('new user without any Codex provider is guided through API key, /v1/models and Codex provider creation', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoffctl-setup-new-'))
  const home = path.join(dir, 'home')
  const codexHome = path.join(dir, 'codex')
  fs.mkdirSync(codexHome, { recursive: true })
  const codexConfig = path.join(codexHome, 'config.toml')
  fs.writeFileSync(codexConfig, '# existing user config\nmodel = "keep-this"\n', 'utf8')
  const oldEnv = process.env.PIR_API_KEY_TEST
  delete process.env.PIR_API_KEY_TEST
  let fetched = null
  try {
    const { saved, out } = await scriptedSetup(home, [
      '1',            // single lane
      'pirten',       // provider id (does not exist yet)
      'Y',            // confirm create provider
      'https://pirten.example/v1', // base_url
      'PIR_API_KEY_TEST', // env_key name
      '2',            // enter API key now
      '',             // choose default model from fetched list
      'Y',            // default thresholds
      'Y',            // save
    ], {
      codexConfig,
      askSecret: async () => 'fake-key-for-test-only',
      fetchModels: async ({ baseUrl, apiKey }) => {
        fetched = { baseUrl, apiKey }
        return ['gpt-6.3-astra', 'gpt-6.2-sol']
      },
    })
    assert.ok(saved)
    assert.deepEqual(fetched, { baseUrl: 'https://pirten.example/v1', apiKey: 'fake-key-for-test-only' })
    assert.ok(out.includes('GET https://pirten.example/v1/models 成功'))
    assert.ok(out.includes('gpt-6.3-astra'))
    assert.ok(!out.includes('fake-key-for-test-only'), 'API key must never be printed')
    const cfg = loadConfig(home)
    assert.equal(cfg.worker.provider, 'pirten')
    assert.equal(cfg.worker.model, 'gpt-6.3-astra')
    assert.deepEqual(cfg.lanes, {})
    const toml = fs.readFileSync(codexConfig, 'utf8')
    assert.match(toml, /model = "keep-this"/)
    assert.match(toml, /\[model_providers\.pirten\]/)
    assert.match(toml, /base_url = "https:\/\/pirten\.example\/v1"/)
    assert.match(toml, /wire_api = "responses"/)
    assert.match(toml, /env_key = "PIR_API_KEY_TEST"/)
    assert.ok(!toml.includes('fake-key-for-test-only'), 'Codex TOML must not contain raw key')
    const backups = fs.readdirSync(codexHome).filter((f) => f.startsWith('config.toml.bak-'))
    assert.equal(backups.length, 1)
    assert.match(fs.readFileSync(path.join(codexHome, backups[0]), 'utf8'), /model = "keep-this"/)
    const secrets = JSON.parse(fs.readFileSync(path.join(home, 'secrets.json'), 'utf8'))
    assert.equal(secrets.PIR_API_KEY_TEST, 'fake-key-for-test-only')
  } finally {
    if (oldEnv === undefined) delete process.env.PIR_API_KEY_TEST
    else process.env.PIR_API_KEY_TEST = oldEnv
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
