import type { Cache } from './store.js'
import { hash, invalid } from '../store.js'
import type { Runtime } from '../tasks.js'

// Only an operator-configured loopback endpoint can receive text. Never accept
// an endpoint, credentials or a model name from the conversation.
export async function semantic(
  c: Cache,
  r: Runtime,
  question: string,
  label: string,
  count: number,
  sources: string[],
) {
  const endpoint = process.env.DSH_ZOTERO_EMBEDDING_URL
  const model = process.env.DSH_ZOTERO_EMBEDDING_MODEL
  if (!endpoint || !model) return
  const url = new URL(endpoint)
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    invalid('向量服务仅支持本机回环地址')
  await r.approve(
    `混合检索将向本机 ${url.origin} 的 ${model} 发送问题和所选材料片段（${label}，${count} 项，${sources.join('、')}）。请确认服务及用量。`,
  )
  async function embed(input: string[]) {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input }),
      signal: AbortSignal.any([r.signal, AbortSignal.timeout(30000)]),
    })
    if (!response.ok) invalid('向量服务不可用')
    const body = (await response.json()) as { data: { index: number; embedding: number[] }[] }
    if (!Array.isArray(body.data) || body.data.length !== input.length) invalid('向量数量不一致')
    return body.data
      .sort((a, b) => a.index - b.index)
      .map(({ index, embedding: v }, i) => {
        if (index !== i || !Array.isArray(v) || !v.length || v.length > 8192 || !v.every(Number.isFinite))
          invalid('向量无效')
        const norm = Math.sqrt(v.reduce((sum, x) => sum + x * x, 0))
        if (!Number.isFinite(norm) || !norm) invalid('向量无效')
        return v.map((x) => x / norm)
      })
  }
  try {
    const [q] = await embed([question])
    return {
      model,
      dimension: q.length,
      async scores(doc: string, texts: string[]) {
        const key = 'vectors-' + hash(JSON.stringify([endpoint, model, q.length, doc]))
        let vectors = c.find<number[][]>('vectors', key)
        if (!vectors) {
          vectors = []
          for (let i = 0; i < texts.length; i += 16) vectors.push(...(await embed(texts.slice(i, i + 16))))
          if (vectors.some((v) => v.length !== q.length)) invalid('向量维度已变化')
          c.put('vectors', vectors, key)
        }
        return vectors.map((v) => v.reduce((sum, x, i) => sum + x * q[i], 0))
      },
    }
  } catch {
    r.signal.throwIfAborted()
    return
  }
}
