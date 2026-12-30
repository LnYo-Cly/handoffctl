/** Turn a provider base_url into the OpenAI-style models URL. */
export function modelsUrlFor(baseUrl) {
  const u = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!u) throw new Error('base_url is empty')
  if (/\/v1$/i.test(u)) return `${u}/models`
  return `${u}/v1/models`
}

/** GET /v1/models with the supplied key; returns unique model ids. Never logs the key. */
export async function fetchModelIds({ baseUrl, apiKey, timeoutMs = 8000 }) {
  const url = modelsUrlFor(baseUrl)
  const headers = { accept: 'application/json' }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const json = await res.json()
  let rows = []
  if (Array.isArray(json?.data)) rows = json.data
  else if (Array.isArray(json?.models)) rows = json.models
  else if (Array.isArray(json)) rows = json
  const ids = rows
    .map((x) => (typeof x === 'string' ? x : x?.id ?? x?.name))
    .filter((x) => typeof x === 'string' && x.trim().length > 0)
    .map((x) => x.trim())
  return [...new Set(ids)].slice(0, 300)
}
