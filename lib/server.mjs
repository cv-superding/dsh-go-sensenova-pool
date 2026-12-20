#!/usr/bin/env node
// 商汤 SenseNova 多 Key 自动切换网关（OpenAI 兼容）
//
// 目的：把一大把 sk- Key 组成一个池，请求遇到 401/403/429/5xx/网络错误时
// 立刻换下一个 Key 重试；同一个模型所有 Key 都不行时，按兜底链换模型，
// 让 DSH 的对话尽量不断连。
//
//   GET  /health               池子状态（开放，仅本机）
//   GET  /stats                每个 Key 的成败计数（需要网关 token）
//   GET  /v1/models            模型目录（静态，不消耗 Key）
//   POST /v1/chat/completions  流式/非流式透传，内部自动换 Key、换模型
//   POST /pool/reload          重新读取 keys.txt（需要网关 token）
//
// 环境变量（都有默认值）：
//   SENSENOVA_POOL_PORT=8791  SENSENOVA_POOL_HOST=127.0.0.1
//   SENSENOVA_POOL_KEYS=keys.txt  SENSENOVA_POOL_STATE=state.json
//   SENSENOVA_POOL_TOKEN / SENSENOVA_POOL_TOKEN_FILE=token.txt
//   SENSENOVA_POOL_UPSTREAM=https://token.sensenova.cn/v1
//   SENSENOVA_POOL_PER_MODEL=8    每个模型最多试几个 Key
//   SENSENOVA_POOL_MAX_ATTEMPTS=20  一次请求总尝试上限
//   SENSENOVA_POOL_FALLBACK=sensenova-6.9-flash,glm-5.3,sensenova-6.8-flash,kimi-k3

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

const DIR = path.dirname(fileURLToPath(import.meta.url))
const HOST = process.env.SENSENOVA_POOL_HOST || '127.0.0.1'
const PORT = Number(process.env.SENSENOVA_POOL_PORT || 8791)
const UPSTREAM = (process.env.SENSENOVA_POOL_UPSTREAM || 'https://token.sensenova.cn/v1').replace(/\/+$/, '')
const DATA_DIR = process.env.SENSENOVA_POOL_DATA_DIR
  || path.join(process.env.DSH_HOME || path.join(process.env.HOME || '.', '.dsh'), 'sensenova-pool')
const KEYS_FILE = process.env.SENSENOVA_POOL_KEYS || path.join(DATA_DIR, 'keys.txt')
const STATE_FILE = process.env.SENSENOVA_POOL_STATE || path.join(DATA_DIR, 'state.json')
const TOKEN_FILE = process.env.SENSENOVA_POOL_TOKEN_FILE || path.join(DATA_DIR, 'token.txt')
const PER_MODEL = Number(process.env.SENSENOVA_POOL_PER_MODEL || 16)
const MAX_ATTEMPTS = Number(process.env.SENSENOVA_POOL_MAX_ATTEMPTS || 24)
const WAIT_BUDGET_MS = Number(process.env.SENSENOVA_POOL_WAIT_BUDGET_MS || 90_000)
const WAIT_CHUNK_MS = 25_000
// 网络错误（fetch failed、超时）单独退避：前 2 把 Key 立刻换，从第 3 把起等 1s→2s→4s→8s
const NET_BACKOFF_BASE_MS = Number(process.env.SENSENOVA_POOL_NET_BACKOFF_MS || 1_000)
const NET_BACKOFF_MAX_MS = Number(process.env.SENSENOVA_POOL_NET_BACKOFF_MAX_MS || 8_000)
const NET_BACKOFF_AFTER = Number(process.env.SENSENOVA_POOL_NET_BACKOFF_AFTER || 2)
// 429 限流很常见时，与其一个个 Key 串行试，不如同时打几个 Key 抢第一个成功
const RACE_WIDTH = Math.max(1, Number(process.env.SENSENOVA_POOL_RACE_WIDTH || 4))
const RACE_AFTER = Math.max(1, Number(process.env.SENSENOVA_POOL_RACE_AFTER || 2))
const RACE_STAGGER_MS = Number(process.env.SENSENOVA_POOL_RACE_STAGGER_MS || 150)
const FALLBACK = (process.env.SENSENOVA_POOL_FALLBACK ||
  'sensenova-6.9-flash,glm-5.3,sensenova-6.8-flash,kimi-k3').split(',').map((s) => s.trim()).filter(Boolean)
// 一个模型在本次请求里连续多个 Key 都 429，就认为该模型档位整体限流，短期换别的模型
const MODEL_429_THRESHOLD = Number(process.env.SENSENOVA_POOL_MODEL_429_THRESHOLD || 16)
const MODEL_COOLDOWN_MS = Number(process.env.SENSENOVA_POOL_MODEL_COOLDOWN_MS || 10_000)
const modelCooling = new Map() // model -> timestamp
const MAX_BODY = 64 * 1024 * 1024
// DSH (pi-ai) 会把历史 assistant 的 reasoning 字段（reasoning_content / reasoning）随上下文重放回来。
// 对 OpenAI 兼容上游来说这是旧思考，既浪费 token 又会让模型看到自己的旧分析而反复重述，默认剥掉。
const STRIP_HISTORY_REASONING = process.env.SENSENOVA_POOL_STRIP_REASONING !== '0'
const REASONING_FIELDS = ['reasoning_content', 'reasoning', 'reasoning_text', 'reasoning_details', 'reasoning_opaque']

function stripHistoryReasoning(body) {
  if (!STRIP_HISTORY_REASONING || !Array.isArray(body?.messages)) return { fields: 0, chars: 0 }
  let fields = 0, chars = 0
  for (const msg of body.messages) {
    if (!msg || typeof msg !== 'object' || msg.role !== 'assistant') continue
    for (const field of REASONING_FIELDS) {
      if (!(field in msg)) continue
      const value = msg[field]
      chars += typeof value === 'string' ? value.length : JSON.stringify(value ?? '').length
      delete msg[field]
      fields++
    }
  }
  return { fields, chars }
}

const CATALOG = {
  'deepseek-flash': { name: 'DeepSeek Flash', context: 1048576, output: 393216, input: ['text', 'image'] },
  'glm-5.3': { name: 'GLM-5.3', context: 1048576, output: 131072, input: ['text'] },
  'sensenova-6.9-flash': { name: 'SenseNova 6.9 Flash', context: 1048576, output: 393216, input: ['text', 'image'] },
  'sensenova-6.8-flash': { name: 'SenseNova 6.8 Flash', context: 1048576, output: 131072, input: ['text', 'image'] },
  'sensenova-6.8-flash-lite': { name: 'SenseNova 6.8 Flash Lite', context: 262144, output: 65536, input: ['text', 'image'] },
  'sensenova-u1.6-lite': { name: 'SenseNova U1.6 Lite', context: 262144, output: 65536, input: ['text', 'image'] },
  'kimi-k3': { name: 'Kimi K3', context: 1048576, output: 131072, input: ['text'] },
}

// ---------------------------------------------------------------- 工具函数

const readTrim = (file) => {
  try { return fs.readFileSync(file, 'utf8').trim() } catch { return '' }
}
const keyId = (key) => crypto.createHash('sha256').update(key).digest('hex').slice(0, 12)
const log = (...args) => console.error(`[pool] ${new Date().toISOString()}`, ...args)

let gatewayToken = (process.env.SENSENOVA_POOL_TOKEN || readTrim(TOKEN_FILE)).trim()
if (!gatewayToken) {
  gatewayToken = crypto.randomBytes(24).toString('hex')
  try { fs.writeFileSync(TOKEN_FILE, gatewayToken + '\n', { mode: 0o600 }) } catch {}
  log('no gateway token configured; generated one in', TOKEN_FILE)
}

// ---------------------------------------------------------------- Key 池

class KeyPool {
  constructor(file) {
    this.file = file
    this.entries = []
    this.byKey = new Map()
    this.cursor = 0
    this.load()
    this.restore()
  }

  load() {
    const text = fs.readFileSync(this.file, 'utf8')
    const keys = []
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      const key = line.split(/\s+/)[0]
      if (!/^sk-[A-Za-z0-9_-]{8,}$/.test(key)) continue
      if (!keys.includes(key)) keys.push(key)
    }
    this.entries = keys.map((key) => ({
      key,
      id: keyId(key),
      bad: false,
      badAt: 0,
      badReason: '',
      cooldownUntil: 0,
      failures: 0,
      successes: 0,
      attempts: 0,
      lastError: '',
      lastUsed: 0,
    }))
    this.byKey = new Map(this.entries.map((e) => [e.key, e]))
    log(`loaded ${this.entries.length} keys from ${this.file}`)
  }

  restore() {
    let saved = {}
    try { saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {} } catch {}
    // bad = 认证失败的 Key：不删除，只是排到队尾；老版本 state 里的 dead 也按 bad 恢复
    const bad = new Set([...(saved.bad || []), ...(saved.dead || [])])
    const cooldown = saved.cooldown || {}
    let restored = 0
    for (const entry of this.entries) {
      if (bad.has(entry.id)) {
        entry.bad = true
        entry.badAt = 1
        entry.badReason = 'restored'
        restored++
      }
      const until = Number(cooldown[entry.id] || 0)
      if (until > Date.now()) { entry.cooldownUntil = until; restored++ }
    }
    if (restored) log(`restored ${restored} key states (bad/cooldown)`)
  }

  save() {
    const bad = this.entries.filter((e) => e.bad).map((e) => e.id)
    const cooldown = {}
    const now = Date.now()
    for (const e of this.entries) if (e.cooldownUntil > now) cooldown[e.id] = e.cooldownUntil
    try {
      fs.writeFileSync(STATE_FILE, JSON.stringify({ savedAt: new Date().toISOString(), bad, cooldown }), { mode: 0o600 })
    } catch (e) {
      log('cannot save state:', e?.message || e)
    }
  }

  get size() { return this.entries.length }

  // 健康 Key：没被标记 bad，且不在冷却中
  healthy(now = Date.now()) {
    return this.entries.filter((e) => !e.bad && e.cooldownUntil <= now)
  }

  // 健康 Key：没用过的新号优先，其次按游标轮询
  next(tried) {
    const now = Date.now()
    const healthy = this.healthy(now).filter((e) => !tried.has(e.key))
    if (!healthy.length) return null
    const fresh = healthy.filter((e) => e.attempts === 0)
    if (fresh.length) {
      const pick = fresh[Math.floor(Math.random() * fresh.length)]
      this.cursor = (this.entries.indexOf(pick) + 1) % this.entries.length
      return pick
    }
    const n = this.entries.length
    for (let i = 0; i < n; i++) {
      const idx = (this.cursor + i) % n
      const entry = this.entries[idx]
      if (entry.bad || entry.cooldownUntil > now || tried.has(entry.key)) continue
      this.cursor = (idx + 1) % n
      return entry
    }
    return null
  }

  // 队尾：认证失败的 Key，最久没被确认坏过的最先重试（只在好号都用尽时才用）
  nextBad(tried) {
    const badPool = this.entries
      .filter((e) => e.bad && !tried.has(e.key))
      .sort((a, b) => a.badAt - b.badAt)
    return badPool[0] || null
  }

  markSuccess(entry) {
    entry.failures = 0
    entry.successes++
    entry.attempts++
    entry.cooldownUntil = 0
    entry.lastUsed = Date.now()
    entry.lastError = ''
    if (entry.bad) {
      entry.bad = false
      entry.badAt = 0
      entry.badReason = ''
      this.save()
      log(`key ...${entry.id} recovered, back to healthy queue`)
    }
  }

  // 认证类错误（401/403）：不再永久拉黑，丢到队列末尾，等前面的都没得用或别的请求轮到时再试
  markBad(entry, reason) {
    const wasBad = entry.bad
    entry.bad = true
    entry.badAt = Date.now()
    entry.badReason = reason
    entry.lastError = reason
    entry.failures++
    entry.attempts++
    entry.cooldownUntil = 0
    this.save()
    if (!wasBad) log(`key ...${entry.id} auth failed, moved to queue tail: ${reason.slice(0, 80)}`)
    else log(`key ...${entry.id} auth failed again, stays at queue tail`)
  }

  markCooldown(entry, ms, reason) {
    entry.failures++
    entry.attempts++
    entry.cooldownUntil = Date.now() + ms
    entry.lastError = reason
    entry.lastUsed = Date.now()
    this.save()
  }

  summary() {
    const now = Date.now()
    const bad = this.entries.filter((e) => e.bad).length
    const cooling = this.entries.filter((e) => !e.bad && e.cooldownUntil > now).length
    const used = this.entries.filter((e) => e.attempts > 0).length
    return { total: this.entries.length, available: this.entries.length - bad - cooling, bad, cooling, used }
  }
}

const pool = new KeyPool(KEYS_FILE)
if (!pool.size) {
  log('no keys loaded, refusing to start:', KEYS_FILE)
  process.exit(2)
}

// ---------------------------------------------------------------- 上游请求

class AttemptError extends Error {
  constructor(message, { status = 0, retryable = true, switchModel = false, body = '', headers = null } = {}) {
    super(message)
    this.status = status
    this.retryable = retryable
    this.switchModel = switchModel
    this.body = body
    this.headers = headers
  }
}

const MODEL_LEVEL_ERRORS = [
  'ResourcePoolNoMatchingBinding',
  'model_not_found',
  'does not exist',
  'unsupported model',
  'invalid model',
]
// 429 分两类：临时限流（等一会就好）vs 额度耗尽（这把 Key 已经用光了，丢队尾）
const TRANSIENT_429 = /(tpm|rpm|rate[ _-]?limit|per[ _-]minute|too many requests|slow down)/i
const EXHAUSTED_429 = /(entitlement|quota|exhausted|insufficient|used[ _-]up|credit|balance)/i
const classify429 = (text) => {
  if (TRANSIENT_429.test(text)) return 'transient'
  if (EXHAUSTED_429.test(text)) return 'exhausted'
  return 'transient'
}

const looksLikeModelProblem = (text) => {
  const lower = text.toLowerCase()
  return MODEL_LEVEL_ERRORS.some((needle) => lower.includes(needle.toLowerCase()))
}
const retryAfterMs = (headers) => {
  const raw = headers?.get?.('retry-after')
  if (!raw) return 0
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 600_000)
  const at = Date.parse(raw)
  return Number.isFinite(at) ? Math.min(Math.max(at - Date.now(), 0), 600_000) : 0
}

function classify(status, text, headers) {
  if (status === 401 || status === 403) {
    return new AttemptError(`auth ${status}: ${text.slice(0, 160)}`, { status, retryable: true, body: text })
  }
  if (status === 402) {
    return new AttemptError(`quota 402: ${text.slice(0, 160)}`, { status, retryable: true, body: text, headers })
  }
  if (status === 429) {
    return new AttemptError(`rate limited 429: ${text.slice(0, 160)}`, { status, retryable: true, body: text, headers })
  }
  if (status === 408) {
    return new AttemptError(`timeout 408: ${text.slice(0, 160)}`, { status, retryable: true, body: text })
  }
  if (status >= 500) {
    return new AttemptError(`upstream ${status}: ${text.slice(0, 160)}`, { status, retryable: true, body: text })
  }
  if (status >= 400) {
    const modelProblem = looksLikeModelProblem(text)
    return new AttemptError(`client ${status}: ${text.slice(0, 240)}`, {
      status,
      retryable: false,
      switchModel: modelProblem,
      body: text,
    })
  }
  return new AttemptError(`unexpected ${status}: ${text.slice(0, 160)}`, { status, body: text })
}

async function openUpstream(model, key, body, { stream, signal: outer }) {
  const payload = { ...body, model, stream }
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  outer?.addEventListener?.('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(), 180_000)
  let res
  try {
    res = await fetch(`${UPSTREAM}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        accept: stream ? 'text/event-stream' : 'application/json',
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
  } catch (e) {
    clearTimeout(timer)
    outer?.removeEventListener?.('abort', onAbort)
    if (outer?.aborted) throw new AttemptError('race loser cancelled', { retryable: true })
    const reason = e?.name === 'AbortError' ? 'upstream timeout' : `network: ${e?.message || e}`
    throw new AttemptError(reason, { retryable: true })
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    clearTimeout(timer)
    outer?.removeEventListener?.('abort', onAbort)
    throw classify(res.status, text, res.headers)
  }
  const detach = () => outer?.removeEventListener?.('abort', onAbort)
  return { res, timer, detach }
}

// ---------------------------------------------------------------- 一次完整请求

const modelCoolingUntil = (model) => modelCooling.get(model) || 0
const isModelCooling = (model, now = Date.now()) => modelCoolingUntil(model) > now

const chainFor = (model, now = Date.now()) => {
  const others = FALLBACK.filter((m) => m !== model)
  const healthy = others.filter((m) => !isModelCooling(m, now))
  const cooling = others.filter((m) => isModelCooling(m, now))
  // 请求的模型优先；它自己在冷却时把它排到后面，先试健康模型
  return isModelCooling(model, now) ? [...healthy, model, ...cooling] : [model, ...healthy, ...cooling]
}

// 池子暂时没可用 Key 时，等最早解除冷却的那一个（有上限，避免无限等）
async function waitForKey(tried, deadline, state) {
  const now = Date.now()
  const cooling = pool.entries
    .filter((e) => !e.bad && e.cooldownUntil > now)
    .sort((a, b) => a.cooldownUntil - b.cooldownUntil)
  if (!cooling.length) return null
  const budgetLeft = WAIT_BUDGET_MS - state.waited
  if (budgetLeft <= 0) return null
  const wait = Math.min(cooling[0].cooldownUntil - now, WAIT_CHUNK_MS, deadline - now, budgetLeft)
  if (wait <= 0) return null
  log(`no key available, waiting ${Math.round(wait / 1000)}s for cooldown`)
  await new Promise((resolve) => setTimeout(resolve, wait))
  state.waited += wait
  for (const e of cooling) tried.delete(e.key)
  return pool.next(tried)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 同时用几个 Key 打同一个请求，谁先成功就用谁，其余立即取消
async function raceUpstream(model, entries, body, { stream }) {
  return new Promise((resolve) => {
    const controllers = entries.map(() => new AbortController())
    const failures = []
    let pending = entries.length
    let settled = false
    entries.forEach((entry, i) => {
      const launch = () => {
        if (settled) return
        openUpstream(model, entry.key, body, { stream, signal: controllers[i].signal }).then(
          (result) => {
            if (settled) {
              try { result.detach?.() } catch {}
              try { clearTimeout(result.timer) } catch {}
              try { result.res.body?.cancel?.() } catch {}
              return
            }
            settled = true
            entries.forEach((_, j) => { if (j !== i) controllers[j].abort() })
            resolve({ ok: true, entry, ...result, failures })
          },
          (error) => {
            failures.push({ entry, error })
            pending--
            if (!settled && pending === 0) {
              settled = true
              resolve({ ok: false, failures })
            }
          },
        )
      }
      if (i === 0) launch()
      else setTimeout(launch, i * RACE_STAGGER_MS)
    })
  })
}

async function callWithPool(body, { stream }) {
  const requested = String(body.model || 'deepseek-flash')
  const chain = chainFor(requested)
  const tried = new Set()
  const state = { waited: 0, netFailures: 0, failures: 0 }
  const deadline = Date.now() + WAIT_BUDGET_MS + 60_000
  let attempts = 0
  let lastError = null
  let modelIndex = 0

  // 处理一次失败，返回 retry / model-dead / throw
  const consumeFailure = async (entry, e, mctx) => {
    lastError = e
    if (!(e instanceof AttemptError) || e.status === 0) {
      pool.markCooldown(entry, 15_000, e?.message || String(e))
      state.netFailures++
      log(`key ...${entry.id} network error (${state.netFailures}): ${e?.message || e}`)
      attempts-- // 网络抖动不消耗尝试额度
      if (state.netFailures > NET_BACKOFF_AFTER) {
        const wait = Math.min(NET_BACKOFF_BASE_MS * 2 ** Math.min(state.netFailures - NET_BACKOFF_AFTER - 1, 4), NET_BACKOFF_MAX_MS)
        const budgetLeft = WAIT_BUDGET_MS - state.waited
        const real = Math.min(wait, budgetLeft, deadline - Date.now())
        if (real <= 0) return 'throw'
        log(`network unstable, waiting ${Math.round(real / 1000)}s before retrying`)
        await sleep(real)
        state.waited += real
      }
      return 'retry'
    }
    if (e.status === 401 || e.status === 403) {
      pool.markBad(entry, e.message)
      return 'retry'
    }
    if (e.status === 402) {
      pool.markBad(entry, `payment required: ${(e.body || e.message).slice(0, 120)}`)
      return 'retry'
    }
    if (e.status === 429) {
      if (classify429(e.body || e.message) === 'exhausted') {
        pool.markBad(entry, `quota exhausted: ${(e.body || e.message).slice(0, 120)}`)
        return 'retry'
      }
      const wait = Math.min(retryAfterMs(e.headers) || 30_000 * Math.min(2 ** Math.min(entry.failures, 3), 8), 600_000)
      pool.markCooldown(entry, wait, e.message)
      log(`key ...${entry.id} 429, cooling ${Math.round(wait / 1000)}s`)
      mctx.model429++
      if (mctx.model429 >= MODEL_429_THRESHOLD) {
        modelCooling.set(mctx.model, Date.now() + MODEL_COOLDOWN_MS)
        log(`model ${mctx.model} hit ${mctx.model429} x transient 429, cooling model ${MODEL_COOLDOWN_MS / 1000}s`)
        return 'model-dead'
      }
      return 'retry'
    }
    if (e.switchModel) {
      pool.markCooldown(entry, 5_000, e.message)
      modelCooling.set(mctx.model, Date.now() + 10 * 60_000)
      log(`model ${mctx.model} unavailable upstream (${e.message.slice(0, 80)}), cooling model 10min`)
      return 'model-dead'
    }
    if (!e.retryable) return 'throw'
    pool.markCooldown(entry, e.status >= 500 ? 20_000 : 10_000, e.message)
    log(`key ...${entry.id} ${e.status || 'net'} error, cooling`)
    return 'retry'
  }

  while (attempts < MAX_ATTEMPTS && modelIndex < chain.length && Date.now() < deadline) {
    const model = chain[modelIndex]
    const mctx = { model, model429: 0 }
    let modelAttempts = 0
    let modelDead = false
    while (attempts < MAX_ATTEMPTS && modelAttempts < PER_MODEL) {
      // 一旦前面已经失败过（多半是 429），开始并行抢几个 Key
      const racing = state.failures >= RACE_AFTER && RACE_WIDTH > 1
      const width = racing ? Math.min(RACE_WIDTH, MAX_ATTEMPTS - attempts, PER_MODEL - modelAttempts) : 1
      let entries = []
      for (let i = 0; i < width; i++) {
        const candidate = pool.next(tried)
        if (!candidate) break
        tried.add(candidate.key)
        entries.push(candidate)
      }
      if (!entries.length) {
        let entry = await waitForKey(tried, deadline, state)
        if (!entry) entry = pool.nextBad(tried)
        if (!entry) break
        tried.add(entry.key)
        entries = [entry]
      }
      attempts += entries.length
      modelAttempts += entries.length
      if (entries.length === 1) {
        try {
          const { res, timer, detach } = await openUpstream(model, entries[0].key, body, { stream })
          pool.markSuccess(entries[0])
          state.netFailures = 0
          state.failures = 0
          return { res, timer, detach, entry: entries[0], model, attempts, fellBack: model !== requested, requested }
        } catch (e) {
          const action = await consumeFailure(entries[0], e, mctx)
          if (action === 'throw') throw e
          if (action === 'model-dead') { modelDead = true; break }
          state.failures++
          continue
        }
      }
      const race = await raceUpstream(model, entries, body, { stream })
      if (race.ok) {
        pool.markSuccess(race.entry)
        state.netFailures = 0
        state.failures = 0
        return { res: race.res, timer: race.timer, detach: race.detach, entry: race.entry, model, attempts, fellBack: model !== requested, requested }
      }
      for (const { entry, error } of race.failures) {
        const action = await consumeFailure(entry, error, mctx)
        state.failures++
        if (action === 'throw') throw error
        if (action === 'model-dead') { modelDead = true; break }
      }
      if (modelDead) break
    }
    if (modelDead || modelIndex < chain.length - 1) {
      modelIndex++
      if (modelIndex < chain.length) log(`model ${model} exhausted, falling back to ${chain[modelIndex]}`)
    } else {
      break
    }
  }
  throw lastError || new AttemptError('no usable key left in pool', { status: 503, retryable: false })
}

// ---------------------------------------------------------------- HTTP 层

function sendJson(res, status, data) {
  const body = JSON.stringify(data)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

const errorJson = (status, message, type = 'pool_error') => ({
  error: { message, type, code: status, param: null },
})

function authorized(req) {
  const header = req.headers.authorization || ''
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
  const apiKey = String(req.headers['x-api-key'] || '').trim()
  return bearer === gatewayToken || apiKey === gatewayToken
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
  const pathname = url.pathname.replace(/\/+$/, '') || '/'
  const started = Date.now()

  try {
    if (pathname === '/health') {
      return sendJson(res, 200, { ok: true, upstream: UPSTREAM, models: Object.keys(CATALOG), pool: pool.summary(), uptimeSec: Math.round(process.uptime()) })
    }

    if (!authorized(req)) {
      return sendJson(res, 401, errorJson(401, 'gateway token missing or invalid'))
    }

    if (pathname === '/stats') {
      return sendJson(res, 200, {
        pool: pool.summary(),
        keys: pool.entries
          .filter((e) => e.attempts > 0)
          .slice(0, 200)
          .map((e) => ({ id: e.id, attempts: e.attempts, successes: e.successes, failures: e.failures, bad: e.bad, cooldownSec: Math.max(0, Math.round((e.cooldownUntil - Date.now()) / 1000)), lastError: e.lastError })),
      })
    }

    if (pathname === '/pool/reload') {
      if (req.method !== 'POST') return sendJson(res, 405, errorJson(405, 'use POST'))
      pool.load()
      pool.restore()
      return sendJson(res, 200, { ok: true, pool: pool.summary() })
    }

    if (pathname === '/models' || pathname === '/v1/models') {
      const data = Object.entries(CATALOG).map(([id, meta]) => ({
        id, object: 'model', owned_by: 'sensenova-pool', name: meta.name,
        context_length: meta.context, max_output_length: meta.output, input_modalities: meta.input,
      }))
      return sendJson(res, 200, { object: 'list', data })
    }

    if (pathname === '/chat/completions' || pathname === '/v1/chat/completions') {
      if (req.method !== 'POST') return sendJson(res, 405, errorJson(405, 'use POST'))
      const raw = await readBody(req)
      let body
      try { body = JSON.parse(raw.toString('utf8') || '{}') } catch {
        return sendJson(res, 400, errorJson(400, 'invalid JSON body', 'invalid_request_error'))
      }
      const stream = body.stream === true
      const stripped = stripHistoryReasoning(body)
      if (stripped.fields > 0) log(`stripped ${stripped.fields} reasoning field(s) (${stripped.chars} chars) from assistant history`)
      const { res: upstream, timer, entry, model, attempts, fellBack, requested } = await callWithPool(body, { stream })

      const headers = {
        'x-pool-key': `...${entry.id}`,
        'x-pool-model': model,
        'x-pool-requested-model': requested,
        'x-pool-attempts': String(attempts),
      }
      if (fellBack) headers['x-pool-fallback'] = '1'

      if (!stream) {
        try {
          const text = await upstream.text()
          let data
          try { data = JSON.parse(text) } catch { data = null }
          if (!data) throw new AttemptError(`bad upstream json: ${text.slice(0, 200)}`)
          if (fellBack) data.model = data.model || model
          const out = JSON.stringify(data)
          res.writeHead(200, { ...headers, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(out) })
          res.end(out)
        } finally { clearTimeout(timer) }
        log(`ok ${model} key ...${entry.id} attempts=${attempts} ${Date.now() - started}ms`)
        return
      }

      res.writeHead(200, { ...headers, 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
      let sawDone = false
      let bytes = 0
      try {
        for await (const chunk of Readable.fromWeb(upstream.body)) {
          bytes += chunk.length
          res.write(chunk)
          if (!sawDone && chunk.includes('data: [DONE]')) sawDone = true
        }
      } catch (e) {
        log(`stream broke mid-flight (${model}): ${e?.message || e}`)
        pool.markCooldown(entry, 10_000, `stream: ${e?.message || e}`)
      } finally {
        clearTimeout(timer)
        if (!sawDone && !res.writableEnded) res.write('data: [DONE]\n\n')
        res.end()
      }
      log(`ok ${model} key ...${entry.id} attempts=${attempts} ${bytes}B ${Date.now() - started}ms`)
      return
    }

    return sendJson(res, 404, errorJson(404, `unknown path ${pathname}`, 'invalid_request_error'))
  } catch (e) {
    const status = e?.status && e.status >= 400 ? e.status : 502
    log(`request failed ${status}: ${e?.message || e}`)
    if (!res.headersSent) {
      const message = e instanceof AttemptError && e.status === 429
        ? 'all keys rate limited, try again shortly'
        : `pool exhausted: ${e?.message || e}`
      return sendJson(res, status, errorJson(status, message))
    }
    try { if (!res.writableEnded) res.end() } catch {}
  }
})

server.listen(PORT, HOST, () => {
  log(`listening http://${HOST}:${PORT} upstream=${UPSTREAM} keys=${pool.size}`)
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    log(`received ${signal}, shutting down`)
    pool.save()
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 3000).unref()
  })
}
