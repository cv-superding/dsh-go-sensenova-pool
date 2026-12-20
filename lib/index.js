// dsh-go 原生插件 + DSH 引擎侧组件：商汤 Key 池
//
// 引擎加载时：
//   1. 确保数据目录（默认 ~/.dsh/sensenova-pool）存在，生成/读取网关 token
//   2. 把 token 写进凭据库 SENSENOVA_POOL_TOKEN（供 llm-pi-ai 路由使用）
//   3. 拉起本地 OpenAI 兼容网关（server.mjs），带多 Key 轮换和模型兜底
// dsh-go App 侧：输入框上方状态条 + 「商汤 Key 池」面板（可导入 keys.txt、重新加载）
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-go-sensenova-pool'

const DIR = path.dirname(fileURLToPath(import.meta.url))
const SERVER = path.join(DIR, 'server.mjs')
const HOST = process.env.SENSENOVA_POOL_HOST || '127.0.0.1'
const PORT = Number(process.env.SENSENOVA_POOL_PORT || 8791)
const DATA_DIR = process.env.SENSENOVA_POOL_DATA_DIR
  || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'sensenova-pool')
const KEYS_FILE = process.env.SENSENOVA_POOL_KEYS || path.join(DATA_DIR, 'keys.txt')
const TOKEN_FILE = path.join(DATA_DIR, 'token.txt')
const LOG_FILE = path.join(DATA_DIR, 'gateway.log')
const CRED_REF = 'SENSENOVA_POOL_TOKEN'

function ensureDataDir() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 }) } catch {}
}

function readToken(create = true) {
  try {
    const token = fs.readFileSync(TOKEN_FILE, 'utf8').trim()
    if (token) return token
  } catch {}
  if (!create) return ''
  const token = randomBytes(24).toString('hex')
  try { fs.writeFileSync(TOKEN_FILE, token + '\n', { mode: 0o600 }) } catch {}
  return token
}

function portOpen(port, host) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port })
    const done = (open) => { socket.removeAllListeners(); socket.destroy(); resolve(open) }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.setTimeout(500, () => done(false))
  })
}

function countKeys() {
  try {
    const text = fs.readFileSync(KEYS_FILE, 'utf8')
    let n = 0
    for (const line of text.split(/\r?\n/)) {
      const t = line.trim()
      if (t && !t.startsWith('#') && /^sk-[A-Za-z0-9_-]{8,}$/.test(t.split(/\s+/)[0])) n++
    }
    return n
  } catch { return 0 }
}

async function startGateway(ctx) {
  ensureDataDir()
  if (await portOpen(PORT, HOST)) return true
  if (!countKeys()) {
    ctx.logger?.warn?.(`[sensenova-pool] no keys in ${KEYS_FILE}, gateway not started`)
    return false
  }
  let logFd
  try { logFd = fs.openSync(LOG_FILE, 'a') } catch { return false }
  try {
    const child = spawn(process.execPath, [SERVER], {
      cwd: DATA_DIR,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: {
        ...process.env,
        SENSENOVA_POOL_HOST: HOST,
        SENSENOVA_POOL_PORT: String(PORT),
        SENSENOVA_POOL_DATA_DIR: DATA_DIR,
        SENSENOVA_POOL_KEYS: KEYS_FILE,
      },
    })
    child.once('error', (e) => ctx.logger?.warn?.(`[sensenova-pool] spawn failed: ${e?.message || e}`))
    child.unref()
    ctx.logger?.info?.(`[sensenova-pool] started pid=${child.pid} on ${HOST}:${PORT}`)
    return true
  } catch (e) {
    ctx.logger?.warn?.(`[sensenova-pool] cannot start gateway: ${e?.message || e}`)
    return false
  } finally {
    try { fs.closeSync(logFd) } catch {}
  }
}

async function fetchHealth() {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 1500)
    const res = await fetch(`http://${HOST}:${PORT}/health`, { signal: controller.signal })
    clearTimeout(timer)
    if (!res.ok) return null
    return await res.json()
  } catch { return null }
}

async function callGateway(pathname, method = 'GET') {
  const token = readToken(false)
  try {
    const res = await fetch(`http://${HOST}:${PORT}${pathname}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
    })
    return { ok: res.ok, status: res.status, body: await res.json().catch(() => null) }
  } catch (e) {
    return { ok: false, status: 0, body: { error: e?.message || String(e) } }
  }
}

function importKeysText(text) {
  const keys = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith('#')) continue
    const k = t.split(/\s+/)[0]
    if (/^sk-[A-Za-z0-9_-]{8,}$/.test(k) && !keys.includes(k)) keys.push(k)
  }
  if (!keys.length) return 0
  ensureDataDir()
  const tmp = KEYS_FILE + '.tmp'
  fs.writeFileSync(tmp, keys.join('\n') + '\n', { mode: 0o600 })
  fs.renameSync(tmp, KEYS_FILE)
  return keys.length
}

export function apply(ctx) {
  ensureDataDir()
  const token = readToken(true)

  // 同步网关 token 到凭据库，llm-pi-ai 路由的 apiKeyEnv 才解析得到
  ctx.inject(['credentials'], async (ctx) => {
    try {
      const existing = await ctx.credentials.resolve(CRED_REF)
      if (!existing || existing.value !== token) {
        await ctx.credentials.set(CRED_REF, token)
      }
    } catch (e) {
      ctx.logger?.warn?.(`[sensenova-pool] cannot store credential ${CRED_REF}: ${e?.message || e}`)
    }
  })

  // 启动网关（不阻塞引擎启动）
  startGateway(ctx).catch(() => {})

  // ---- dsh-go 原生界面（只在带桥接的主机上注册） ----
  ctx.inject(['dshGo'], (ctx) => {
    const zh = (caps) => !String(caps?.locale || '').startsWith('en')
    const t = (caps, a, b) => (zh(caps) ? a : b)

    const describe = async () => {
      const health = await fetchHealth()
      const running = !!health?.ok
      const pool = health?.pool || {}
      return {
        running,
        total: pool.total ?? 0,
        available: pool.available ?? 0,
        bad: pool.bad ?? 0,
        cooling: pool.cooling ?? 0,
        used: pool.used ?? 0,
        keysPath: KEYS_FILE,
        keyCount: countKeys(),
      }
    }

    const statusText = (caps, d) => {
      if (!d.running) return d.keyCount ? t(caps, '网关未启动', 'Gateway down') : t(caps, '未导入 Key', 'No keys yet')
      return t(caps, `Key池 ${d.available} 可用`, `Key pool ${d.available} ready`)
    }

    ctx.dshGo.strip('sensenova-pool', (scope, emit, caps) => {
      let stopped = false
      const tick = async () => {
        const d = await describe()
        if (stopped) return
        emit({ text: statusText(caps, d), icon: 'model', tone: d.running ? undefined : 'warn' })
      }
      tick()
      const timer = setInterval(tick, 20_000)
      return () => { stopped = true; clearInterval(timer) }
    })

    ctx.dshGo.panel('pool', {
      view: (scope, caps) => {
        const isZh = zh(caps)
        const children = [
          { type: 'keyValue', items: [
            [isZh ? '可用 Key' : 'Usable keys', { $: 'data.available' }],
            [isZh ? '队尾（坏 Key）' : 'At tail (bad keys)', { $: 'data.bad' }],
            [isZh ? '冷却中' : 'Cooling down', { $: 'data.cooling' }],
            [isZh ? 'Key 总数' : 'Total keys', { $: 'data.total' }],
            [isZh ? '已用过' : 'Ever used', { $: 'data.used' }],
          ] },
          { type: 'text', text: { $: 'data.status' } },
          { type: 'text', text: { $: 'data.keysPath' }, tone: 'muted' },
        ]
        const buttons = []
        if (caps.features?.includes('files')) {
          buttons.push({ label: isZh ? '导入 Key 文件' : 'Import key file', action: 'import', icon: 'file', style: 'primary', requires: ['files'] })
        }
        buttons.push({ label: isZh ? '重新加载' : 'Reload', action: 'reload', icon: 'refresh' })
        children.push({ type: 'actions', items: buttons })
        return { type: 'stack', title: isZh ? '商汤 Key 池' : 'SenseNova Key Pool', children }
      },
      data: (scope, emit, caps) => {
        let stopped = false
        const tick = async () => {
          const d = await describe()
          if (stopped) return
          emit({
            total: d.total,
            available: d.available,
            bad: d.bad,
            cooling: d.cooling,
            used: d.used,
            keysPath: d.keysPath,
            status: d.running ? t(caps, '网关运行中', 'Gateway running') : t(caps, '网关未运行', 'Gateway stopped'),
          })
        }
        tick()
        const timer = setInterval(tick, 15_000)
        return () => { stopped = true; clearInterval(timer) }
      },
      actions: {
        reload: async () => {
          const health = await fetchHealth()
          if (!health?.ok) await startGateway(ctx)
          const r = await callGateway('/pool/reload', 'POST')
          return {
            toast: r.ok ? '已重新加载 Key' : '重新加载失败',
            type: 'refresh',
            id: 'pool',
          }
        },
        import: () => ({ type: 'pickFile', action: 'selected', maxFiles: 1 }),
        selected: async (scope, event) => {
          const value = event?.value
          if (!value || value.status === 'cancelled') return { toast: '已取消' }
          if (value.status !== 'selected') return { toast: '选择文件失败' }
          try {
            const file = value.files?.[0]
            const bytes = await ctx.dshGo.readPickedFile(file.handle)
            const text = Buffer.from(bytes).toString('utf8')
            const count = importKeysText(text)
            if (!count) return { toast: '文件里没有找到 sk- 开头的 Key' }
            const health = await fetchHealth()
            if (!health?.ok) await startGateway(ctx)
            else await callGateway('/pool/reload', 'POST')
            return { toast: `已导入 ${count} 个 Key`, type: 'refresh', id: 'pool' }
          } catch (e) {
            return { toast: '导入失败' }
          }
        },
      },
    })
  })
}
