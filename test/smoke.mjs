/**
 * dsh-session-delete 宿主半冒煙測試。
 *
 * 用樁 ctx 直接驅動 apply() 註冊的 HTTP 路由，在臨時目錄裡模擬真實儲存佈局：
 *   <home>/sessions/<slug>/session-<id>/session.jsonl.zstd
 * 驗證：list / preview / delete（含執行保護、歸檔時序、live 工作階段保持隱藏）/
 * trash / restore / purge / CSRF。
 *
 * 執行：node test/smoke.mjs
 */
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../src/index.js'

const home = await mkdtemp(join(tmpdir(), 'dsh-sd-'))
const sessionsRoot = join(home, 'sessions')
const cwdA = '/tmp/project-a'
const cwdB = '/tmp/project-b'

// ---- 真實 locate 佈局的樁：sessions/<slug>/session-<id>/session.jsonl.zstd ----
const headers = []
const archived = new Set()
const archiveCalls = []
const running = new Map() // id -> true 表示執行中
const liveIdle = new Set() // id -> attach 在記憶體裡但閒置（「開啟中」）

function slug(cwd) {
  return `--${cwd.replace(/\//g, '-').slice(1)}--`
}
/**
 * 與核心 dsh-session-persistence-jsonl encodeSegment 同款的 id → 目錄名轉義。
 * 樁裡工作階段目錄必須用它（測試 id 含 `:` 等 IM 渠道字元時，Windows 不允許直接建目錄；
 * 外掛本體的資源回收筒項目轉義見 src/index.js encodeEntrySegment，PR #4 報告者實測發現）。
 */
function segOf(raw) {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    out += ch !== '~' && /[A-Za-z0-9._-]/.test(ch) ? ch : '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}
function locate(header) {
  return { kind: 'jsonl', path: join(sessionsRoot, slug(header.cwd), segOf(header.id), 'session.jsonl.zstd') }
}

async function createSession(id, cwd, bytes = 128, extra = {}) {
  const header = { type: 'session', version: 1, id, createdAt: Date.now() - 86400000, delegationDepth: 0, cwd, ...extra }
  headers.push(header)
  const dir = join(sessionsRoot, slug(cwd), segOf(id))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'session.jsonl.zstd'), 'x'.repeat(bytes))
  return header
}

const routes = new Map()
// 預設模擬 DSH 0.1.5+ 的 list() 返回形狀：{ header, revision, sizeBytes } 快照陣列
// （舊版 ≤0.1.1-rc.x 直接返回 header 陣列；legacyListShape 測試單獨覆蓋舊形狀）。
let legacyListShape = false
// 呼叫軌跡（驗證零 I/O 投影快取路徑）：titleReadIds 記錄實際解壓讀取過的
// 工作階段 id；projCacheTitles 模擬 sessionProjectionCache 的 title 投影行。
const titleReadIds = []
const projCacheTitles = new Map()
// ctx.emit 呼叫軌跡（PR #4：刪除/還原向所有使用者端廣播 api-session/* 事件）
const emitLog = []
const ctx = {
  emit: (event, ...args) => {
    emitLog.push([event, ...args])
  },
  sessionPersistence: {
    list: async () => {
      const items = headers.slice()
      return legacyListShape ? items : items.map((header) => ({ header, revision: `mtime:${items.indexOf(header)}:1`, sizeBytes: 128 }))
    },
    locate,
  },
  workspaceRegistry: {
    archiveSession: async (id) => {
      archiveCalls.push(id)
      archived.add(id)
    },
    get archivedSessionIds() {
      return [...archived]
    },
    list: () => [{ id: 'w1', title: 'project-a', path: cwdA }],
    // 與真實 WorkspaceRegistry 同構的內部狀態機（線上解除歸檔所依賴）：
    // enqueueOperation 序列、requireState 讀快照、setState 整體替換並寫入磁碟
    enqueueOperation: (op) => op(),
    requireState: () => ({ initialized: true, workspaceIds: ['w1'], archivedSessionIds: [...archived] }),
    setState: async (state) => {
      archived.clear()
      for (const id of state.archivedSessionIds ?? []) archived.add(id)
    },
  },
  agents: {
    get: (id) => (running.get(id) ? { status: 'running' } : liveIdle.has(id) ? { status: 'idle' } : undefined),
  },
  // 模擬真實 sessionQuery：readTitleSnapshots 返回的 title 是 SessionTitleSnapshot
  // 物件（含 title/messageSeqs/source/eventSeq/updatedAt），不是字串。
  sessionQuery: {
    readTitleSnapshots: async (ids) => {
      titleReadIds.push(...ids)
      return ids.map((id) => ({
        status: 'fulfilled',
        value: { session: { id }, title: { title: `工作階段 ${id.slice(8, 12)}`, messageSeqs: [], source: 'user', eventSeq: 1, updatedAt: 1 } },
      }))
    },
  },
  // 投影快取樁（sessionProjectionCache 同構）：官方語義 seeded 頭不走
  // cachedSnapshot（走 predecessor），此處同樣返回 undefined。
  sessionProjectionCache: {
    cachedSnapshot: (header, inheritedEventCount, keys) => {
      if (header.isSeeded) return undefined
      if (!projCacheTitles.has(header.id)) return undefined
      return { asOfSeq: 1, values: { title: projCacheTitles.get(header.id) } }
    },
    cachedPredecessorTitle: () => undefined,
  },
  webServer: {
    register: (route) => routes.set(route.path, route.handler),
  },
  effect(fn) {
    fn()
    return () => {}
  },
  get: (name) =>
    name === 'sessionQuery'
      ? ctx.sessionQuery
      : name === 'sessionProjectionCache'
        ? ctx.sessionProjectionCache
        : undefined,
}

apply(ctx)

// ---- 微型 req/res ----
function res() {
  const r = { status: 0, body: null, headersWritten: null, chunks: [] }
  r.writeHead = (status, headers) => {
    r.status = status
    r.headersWritten = headers
  }
  // 串流（NDJSON）路由用：收集寫入的分塊；返回 true 模擬可寫（無背壓）
  r.write = (chunk) => {
    r.chunks.push(String(chunk))
    return true
  }
  r.end = (body) => {
    r.body = body ? JSON.parse(body) : null
  }
  return r
}
/** 解析 NDJSON 響應：拼接 chunks 後按行 parse（忽略空行）。 */
const ndjson = (r) =>
  r.chunks
    .join('')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
const bodyReq = (method, url, obj, withHeader = true) => ({
  method,
  url,
  headers: withHeader ? { 'x-dsh-plugin': 'session-delete' } : {},
  async *[Symbol.asyncIterator]() {
    if (obj) yield Buffer.from(JSON.stringify(obj))
  },
})
const get = (url) => bodyReq('GET', url, null)

const P = '/api/session-delete'

// ---------------------------------------------------------------------------
;(() => {
  const failed = []
  const test = (name, fn) =>
    Promise.resolve()
      .then(fn)
      .then(() => console.log(`  ✓ ${name}`))
      .catch((e) => {
        failed.push(name)
        console.error(`  ✗ ${name}\n    ${e?.stack ?? e}`)
      })
  const done = () => {
    if (failed.length) {
      console.error(`\nFAILED: ${failed.join(', ')}`)
      process.exitCode = 1
    } else console.log('\n全部透過')
  }

  ;(async () => {
    await createSession('session-aaaa1111-0000-4000-8000-000000000001', cwdA, 500)
    await createSession('session-aaaa2222-0000-4000-8000-000000000002', cwdA, 900)
    await createSession('session-bbbb3333-0000-4000-8000-000000000003', cwdB, 200)

    await test('GET /list 返回全部工作階段與工作區分組資訊', async () => {
      const r = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), r)
      assert.equal(r.status, 200)
      assert.equal(r.body.sessions.length, 3)
      assert.equal(r.body.workspaces[0].title, 'project-a')
      assert.equal(r.body.unarchiveSupported, true, '/list 應回報線上解檔能力')
      const a1 = r.body.sessions.find((s) => s.id.endsWith('0001'))
      assert.equal(a1.sizeBytes, 500)
      assert.equal(a1.archived, false)
      assert.ok(a1.mtimeMs > 0)
      // title 必須是字串（SessionTitleSnapshot 已解包），否則使用者端渲染報 React #31
      assert.ok(typeof a1.title === 'string' && a1.title.startsWith('工作階段 '), `title 應為字串，實際: ${JSON.stringify(a1.title)}`)
      // 快取路徑：第二次 /list 命中 mtime 快取，結果必須與首次一致
      const r2 = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), r2)
      assert.equal(r2.status, 200)
      const a1b = r2.body.sessions.find((s) => s.id.endsWith('0001'))
      assert.strictEqual(a1b.title, a1.title, '快取命中的 title 應與首次一致')
      assert.strictEqual(a1b.sizeBytes, a1.sizeBytes)
    })

    await test('舊版 DSH（≤0.1.1-rc.x）list() 直接返回 header 陣列也能工作', async () => {
      // v0.4.1 相容兩代返回形狀：0.1.5+ 返回 { header, ... } 快照陣列，
      // 舊版直接返回 header。不解包新形狀會讓 wrapper 流進 locate()，
      // 在 encodeSegment(undefined) 上拋 "reading 'length'"。
      legacyListShape = true
      try {
        const r = res()
        await routes.get(`${P}/list`)(get(`${P}/list`), r)
        assert.equal(r.status, 200)
        assert.equal(r.body.sessions.length, 3)
        const t = res()
        await routes.get(`${P}/trash`)(get(`${P}/trash`), t)
        assert.equal(t.status, 200)
      } finally {
        legacyListShape = false
      }
    })

    await test('GET /list-stream：meta 首行 + 逐工作階段行 + done 收尾（NDJSON）', async () => {
      const r = res()
      await routes.get(`${P}/list-stream`)(get(`${P}/list-stream`), r)
      assert.equal(r.status, 200)
      assert.ok(String(r.headersWritten?.['content-type'] ?? '').startsWith('application/x-ndjson'), '應為 NDJSON content-type')
      const lines = ndjson(r)
      assert.ok(lines.length >= 5, `至少 meta + 3 工作階段 + done，實際 ${lines.length} 行`)
      assert.equal(lines[0].type, 'meta', '首行必須是 meta')
      assert.equal(lines[0].total, 3, 'meta.total 應即時給出工作階段總數')
      assert.equal(lines[0].workspaces[0].title, 'project-a')
      assert.equal(lines[0].unarchiveSupported, true)
      assert.equal(lines.at(-1).type, 'done', '末行必須是 done')
      const sessionLines = lines.filter((l) => l.type === 'session')
      assert.equal(sessionLines.length, 3)
      for (const line of sessionLines) {
        assert.ok(typeof line.session.id === 'string' && line.session.id.startsWith('session-'), '工作階段行應有合法 id')
        assert.ok(typeof line.session.title === 'string', '標題應已摺疊為字串')
        assert.ok(typeof line.session.mtimeMs === 'number' && line.session.mtimeMs > 0)
      }
    })

    await test('GET /list-stream 與 /list 內容一致（逐欄位對比）', async () => {
      const s = res()
      await routes.get(`${P}/list-stream`)(get(`${P}/list-stream`), s)
      const streamed = new Map(
        ndjson(s)
          .filter((l) => l.type === 'session')
          .map((l) => [l.session.id, l.session]),
      )
      const oneShot = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), oneShot)
      assert.equal(oneShot.body.sessions.length, streamed.size, '兩邊工作階段數應一致')
      for (const rec of oneShot.body.sessions) {
        const via = streamed.get(rec.id)
        assert.ok(via, `串流應包含 ${rec.id}`)
        for (const field of ['title', 'cwd', 'archived', 'live', 'running', 'sizeBytes', 'mtimeMs', 'delegationDepth', 'parentSession', 'subagents', 'orphan']) {
          assert.deepStrictEqual(via[field], rec[field], `${rec.id}.${field} 兩邊應一致`)
        }
      }
      // 使用者端排序約定：串流行本身無序，靠 mtimeMs 降序在使用者端重排（此處驗證
      // /list 的排序鍵在串流行裡同樣存在且可用）
      const sorted = [...streamed.values()].sort((a, b) => b.mtimeMs - a.mtimeMs)
      assert.deepEqual(
        sorted.map((x) => x.id),
        oneShot.body.sessions.map((x) => x.id),
        '使用者端按 mtimeMs 降序重排後應與 /list 順序一致',
      )
    })

    await test('投影快取命中：零 I/O 取標題，不觸發日誌解壓', async () => {
      const a = await createSession('session-proj1111-0000-4000-8000-0000000000a1', cwdA, 300)
      const b = await createSession('session-proj2222-0000-4000-8000-0000000000b2', cwdA, 300)
      projCacheTitles.set(a.id, '投影快取標題A')
      // b 故意不入快取 → 應回退 readTitleSnapshots（解壓路徑）
      const before = titleReadIds.length
      const r = res()
      await routes.get(`${P}/list-stream`)(get(`${P}/list-stream`), r)
      const rows = new Map(
        ndjson(r)
          .filter((l) => l.type === 'session')
          .map((l) => [l.session.id, l.session]),
      )
      assert.equal(rows.get(a.id)?.title, '投影快取標題A', '命中工作階段應直接用投影快取標題')
      assert.equal(rows.get(b.id)?.title, `工作階段 ${b.id.slice(8, 12)}`, '未命中工作階段回退解壓摺疊')
      const readAfter = titleReadIds.slice(before)
      assert.ok(!readAfter.includes(a.id), '命中工作階段不應觸發 readTitleSnapshots（零 I/O）')
      assert.ok(readAfter.includes(b.id), '未命中工作階段應走 readTitleSnapshots 回退')
      // mtime 記錄快取二次載入：兩個工作階段都不再觸發任何讀取
      const between = titleReadIds.length
      const r2 = res()
      await routes.get(`${P}/list-stream`)(get(`${P}/list-stream`), r2)
      assert.equal(titleReadIds.length, between, 'recordCache 命中後不應再有解壓讀取')
      projCacheTitles.clear()
    })

    await test('live 工作階段不走投影快取（記憶體標題更新鮮）+ seeded 頭回退', async () => {
      const stale = await createSession('session-live2222-0000-4000-8000-0000000000c3', cwdA, 300)
      liveIdle.add(stale.id)
      projCacheTitles.set(stale.id, '過期的快取標題') // 不應被採用
      const seeded = await createSession('session-seed333-0000-4000-8000-0000000000d4', cwdA, 300)
      seeded.isSeeded = true
      projCacheTitles.set(seeded.id, 'seeded 的快取標題') // seeded 走 predecessor，樁返回 undefined → 回退
      const r = res()
      await routes.get(`${P}/list-stream`)(get(`${P}/list-stream`), r)
      const rows = new Map(
        ndjson(r)
          .filter((l) => l.type === 'session')
          .map((l) => [l.session.id, l.session]),
      )
      assert.equal(rows.get(stale.id)?.title, `工作階段 ${stale.id.slice(8, 12)}`, 'live 工作階段標題應來自記憶體讀取而非投影快取')
      assert.equal(rows.get(seeded.id)?.title, `工作階段 ${seeded.id.slice(8, 12)}`, 'seeded 頭應回退解壓路徑')
      liveIdle.delete(stale.id)
      projCacheTitles.clear()
    })

    await test('POST /list-stream → 405', async () => {
      const r = res()
      await routes.get(`${P}/list-stream`)(bodyReq('POST', `${P}/list-stream`, {}), r)
      assert.equal(r.status, 405)
    })

    await test('執行期間 /list 不清歸檔 ghost（防止長連使用者端殘留行復活）', async () => {
      const ghost = 'session-ghost9999-0000-4000-8000-000000000099'
      archived.add(ghost)
      assert.ok(!headers.some((h) => h.id === ghost), 'ghost 不在磁碟清單')
      const r = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), r)
      assert.equal(r.status, 200)
      // 0.4.0 起 ghost 清理只在宿主重啟（外掛重新 apply）時進行：
      // 執行期間摘除歸檔會廣播 archived-sessions-changed，把已連線使用者端
      // list store 裡的殘留行重新顯示回側邊欄。
      assert.ok(archived.has(ghost), '/list 不應在執行期間摘除歸檔 ghost')
    })

    await test('GET /preview 命中單個工作階段', async () => {
      const r = res()
      await routes.get(`${P}/preview`)(get(`${P}/preview?id=session-aaaa1111-0000-4000-8000-000000000001`), r)
      assert.equal(r.status, 200)
      assert.equal(r.body.session.sizeBytes, 500)
    })

    await test('GET /preview 未知 id → 404', async () => {
      const r = res()
      await routes.get(`${P}/preview`)(get(`${P}/preview?id=session-zzzz9999-0000-4000-8000-000000000009`), r)
      assert.equal(r.status, 404)
    })

    await test('執行中的工作階段拒絕刪除（409 RUNNING）', async () => {
      running.set('session-bbbb3333-0000-4000-8000-000000000003', true)
      const r = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: 'session-bbbb3333-0000-4000-8000-000000000003' }), r)
      assert.equal(r.status, 409)
      assert.equal(r.body.error.code, 'RUNNING')
      running.delete('session-bbbb3333-0000-4000-8000-000000000003')
    })

    await test('POST /delete：歸檔先行 + 目錄移入資源回收筒 + meta + 審計', async () => {
      const id = 'session-aaaa1111-0000-4000-8000-000000000001'
      const dirBefore = join(sessionsRoot, slug(cwdA), id)
      assert.ok(await stat(dirBefore).then(() => true, () => false))
      const r = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id }), r)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(archiveCalls.at(-1), id, '必須先呼叫 archiveSession')
      assert.ok(archived.has(id), '刪除後應保留歸檔隱藏（keptHidden），防止殘留行復活')
      assert.equal(r.body.keptHidden, true, '響應應報告 keptHidden')
      assert.ok(r.body.entry.startsWith('20'), r.body.entry)
      const entryDir = join(home, 'trash', 'sessions', r.body.entry)
      const meta = JSON.parse(await readFile(join(entryDir, 'meta.json'), 'utf8'))
      assert.equal(meta.id, id)
      assert.equal(meta.cwd, cwdA)
      assert.equal(meta.sizeBytes, 500)
      assert.equal(meta.title, '工作階段 aaaa', '標題應隨工作階段進資源回收筒（快取命中路徑）')
      assert.ok(await stat(join(entryDir, 'data', 'session.jsonl.zstd')).then(() => true, () => false), '日誌檔案應進入資源回收筒')
      assert.ok(!(await stat(dirBefore).then(() => true, () => false)), '原目錄應消失')
      const audit = await readFile(join(home, 'trash', 'sessions', 'audit.log'), 'utf8')
      assert.ok(audit.includes(`"action":"delete"`) && audit.includes(id))
      assert.ok(audit.includes('"keptHidden":true'), '審計應記錄保留了歸檔隱藏')
      // 磁碟清單不再包含該工作階段（樁的 list 模擬真實掃描）
      headers.splice(headers.findIndex((x) => x.id === id), 1)
    })

    await test('重複刪除同一工作階段 → 404 NOT_FOUND', async () => {
      const r = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: 'session-aaaa1111-0000-4000-8000-000000000001' }), r)
      assert.equal(r.status, 404)
    })

    await test('GET /trash 列出項目', async () => {
      const r = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), r)
      assert.equal(r.status, 200)
      assert.equal(r.body.items.length, 1)
      assert.equal(r.body.items[0].id, 'session-aaaa1111-0000-4000-8000-000000000001')
      assert.equal(r.body.items[0].title, '工作階段 aaaa', '資源回收筒應回傳工作階段名稱')
      assert.equal(r.body.items[0].sizeBytes, 500)
    })

    await test('POST /restore 原位還原 + 自動解除歸檔', async () => {
      const r0 = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), r0)
      const entry = r0.body.items[0].entry
      const r = res()
      await routes.get(`${P}/restore`)(bodyReq('POST', `${P}/restore`, { entry }), r)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(r.body.stillArchived, false, '還原後應自動解除歸檔')
      assert.ok(!archived.has('session-aaaa1111-0000-4000-8000-000000000001'), '歸檔集應移除該 id')
      const restored = join(sessionsRoot, slug(cwdA), 'session-aaaa1111-0000-4000-8000-000000000001')
      assert.ok(await stat(join(restored, 'session.jsonl.zstd')).then(() => true, () => false))
      // 資源回收筒項目應被清掉；還原後重新加入磁碟清單（模擬真實掃描）
      const r1 = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), r1)
      assert.equal(r1.body.items.length, 0)
      headers.push({ type: 'session', version: 1, id: 'session-aaaa1111-0000-4000-8000-000000000001', createdAt: Date.now(), delegationDepth: 0, cwd: cwdA })
    })

    await test('刪除/還原向所有使用者端廣播 api-session 事件（PR #4）', async () => {
      emitLog.length = 0
      const id = 'session-eeee5555-0000-4000-8000-000000000005'
      await createSession(id, cwdA, 64)

      // 刪除 → api-session/removed（裸 id 字串載荷，與宿主 session/disposed 同形）
      const rDel = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id }), rDel)
      assert.equal(rDel.status, 200, JSON.stringify(rDel.body))
      headers.splice(headers.findIndex((x) => x.id === id), 1)
      assert.ok(
        emitLog.some(([event, arg]) => event === 'api-session/removed' && arg === id),
        `刪除應廣播 api-session/removed，實際 ${JSON.stringify(emitLog)}`,
      )

      // 還原 → api-session/added（最小摘要：sessionId/formatStatus 等與宿主 summaryFor 對齊）。
      // 先把 header 推回樁清單，模擬真實場景「檔案已歸位、持久化 list() 重新可見」。
      headers.push({ type: 'session', version: 1, id, createdAt: Date.now() - 86400000, delegationDepth: 0, cwd: cwdA })
      const r = res()
      await routes.get(`${P}/restore`)(bodyReq('POST', `${P}/restore`, { entry: rDel.body.entry }), r)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      const added = emitLog.find(([event]) => event === 'api-session/added')
      assert.ok(added, `還原應廣播 api-session/added，實際 ${JSON.stringify(emitLog)}`)
      assert.equal(added[1].sessionId, id)
      assert.equal(added[1].formatStatus, 'current', 'added 摘要必須帶 formatStatus（宿主 summaryFor 恆帶）')
      assert.equal(added[1].running, false)
      assert.equal(added[1].cwd, cwdA)

      // 清理：再刪一次並永久清空，不影響後續測試的資源回收筒斷言
      const rDel2 = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id }), rDel2)
      headers.splice(headers.findIndex((x) => x.id === id), 1)
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { entry: rDel2.body.entry }), res())
    })

    await test('POST /unarchive 線上解除歸檔（冪等 + 審計）', async () => {
      const id = 'session-aaaa2222-0000-4000-8000-000000000002'
      await ctx.workspaceRegistry.archiveSession(id) // 模擬側邊欄「歸檔工作階段」
      const r = res()
      await routes.get(`${P}/unarchive`)(bodyReq('POST', `${P}/unarchive`, { id }), r)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(r.body.changed, true)
      assert.ok(!archived.has(id), '歸檔集應移除該 id')
      const auditText = await readFile(join(home, 'trash', 'sessions', 'audit.log'), 'utf8')
      assert.ok(auditText.includes('"action":"unarchive"') && auditText.includes(id), '應寫審計行')
      // 冪等：未歸檔的 id 直接成功（changed:false），不再寫審計
      const r2 = res()
      await routes.get(`${P}/unarchive`)(bodyReq('POST', `${P}/unarchive`, { id }), r2)
      assert.equal(r2.status, 200)
      assert.equal(r2.body.changed, false)
    })

    await test('POST /unarchive 非法 id → 400 / 缺自訂標頭 → 403', async () => {
      const r = res()
      await routes.get(`${P}/unarchive`)(bodyReq('POST', `${P}/unarchive`, { id: '../../etc' }), r)
      assert.equal(r.status, 400)
      const r2 = res()
      await routes.get(`${P}/unarchive`)(bodyReq('POST', `${P}/unarchive`, { id: 'session-aaaa2222-0000-4000-8000-000000000002' }, false), r2)
      assert.equal(r2.status, 403)
    })

    await test('POST /purge 單條永久刪除（歸檔 id 保留，執行期間不摘）', async () => {
      const id = 'session-aaaa2222-0000-4000-8000-000000000002'
      const rDel = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id }), rDel)
      assert.equal(rDel.status, 200)
      assert.ok(archived.has(id), 'delete 保留歸檔隱藏')
      headers.splice(headers.findIndex((x) => x.id === id), 1)
      const r0 = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), r0)
      const entry = r0.body.items[0].entry
      const r = res()
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { entry }), r)
      assert.equal(r.status, 200)
      assert.ok(archived.has(id), 'purge 單條同樣保留歸檔隱藏（執行期間不摘，防復活）')
      const r1 = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), r1)
      assert.equal(r1.body.items.length, 0)
    })

    await test('POST /purge all 清空資源回收筒（歸檔 id 保留）', async () => {
      const id = 'session-bbbb3333-0000-4000-8000-000000000003'
      const rDel = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id }), rDel)
      assert.equal(rDel.status, 200)
      headers.splice(headers.findIndex((x) => x.id === id), 1)
      const r = res()
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { all: true }), r)
      assert.equal(r.status, 200)
      assert.equal(r.body.count, 1)
      assert.ok(archived.has(id), 'purge-all 同樣保留歸檔隱藏')
      const left = await readdir(join(home, 'trash', 'sessions')).then((xs) => xs.filter((x) => x !== 'audit.log'))
      assert.equal(left.length, 0)
    })

    // --- live（開啟中）工作階段：刪除後保持歸檔隱藏，防止側邊欄復活（0.3.0 修復） ---
    // 宿主 session.list 無條件吐出 attach 在記憶體裡的活工作階段；若刪除時摘掉歸檔，
    // archived-sessions-changed 廣播會讓它立刻在側邊欄復活（檔案卻已進資源回收筒）。
    const LIVE_ID = 'session-live1111-0000-4000-8000-000000000010'

    await test('刪除「開啟中」工作階段：檔案進資源回收筒，但保持歸檔隱藏（keptHidden）', async () => {
      await createSession(LIVE_ID, cwdA, 64)
      liveIdle.add(LIVE_ID)
      const r = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: LIVE_ID }), r)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.equal(r.body.keptHidden, true, 'live 工作階段刪除後應報告 keptHidden')
      assert.ok(archived.has(LIVE_ID), 'live 工作階段應保持歸檔隱藏（摘掉會在側邊欄復活）')
      assert.ok(r.body.entry, '應返回資源回收筒項目')
      assert.ok(
        await stat(join(home, 'trash', 'sessions', r.body.entry, 'data', 'session.jsonl.zstd')).then(() => true, () => false),
        '檔案應移入資源回收筒',
      )
      const audit = await readFile(join(home, 'trash', 'sessions', 'audit.log'), 'utf8')
      assert.ok(audit.includes('"keptHidden":true'), '審計應記錄 keptHidden')
      headers.splice(headers.findIndex((x) => x.id === LIVE_ID), 1) // 模擬真實磁碟掃描
    })

    await test('/list reconcile 跳過 live 工作階段的歸檔 id（有意保留的隱藏態）', async () => {
      assert.ok(archived.has(LIVE_ID) && liveIdle.has(LIVE_ID))
      const r = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), r)
      assert.equal(r.status, 200)
      assert.ok(archived.has(LIVE_ID), 'live ghost 不應被 reconcile 清掉（清掉會在側邊欄復活）')
      assert.ok(!r.body.sessions.some((s) => s.id === LIVE_ID), '已刪除工作階段不應出現在面板清單')
    })

    await test('purge live 工作階段的資源回收筒項目：保持歸檔；不再 live 後 /list 仍不摘', async () => {
      const rT = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), rT)
      const entry = rT.body.items.find((i) => i.id === LIVE_ID)?.entry
      assert.ok(entry, '資源回收筒應有該工作階段的項目')
      const r = res()
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { entry }), r)
      assert.equal(r.status, 200)
      assert.ok(archived.has(LIVE_ID), 'purge 後 live 工作階段仍應保持歸檔隱藏')
      // 工作階段不再 live（宿主側 agent 消失）：/list 仍不應在執行期間摘除 ghost
      liveIdle.delete(LIVE_ID)
      const r2 = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), r2)
      assert.equal(r2.status, 200)
      assert.ok(archived.has(LIVE_ID), '執行期間 /list 仍不應摘除 ghost')
    })

    await test('宿主重啟（外掛重新 apply）時 boot reconcile 清掉歷史 ghost', async () => {
      // 此刻 LIVE_ID 已 purge、不再 live，但仍留在 archived（執行期間有意保留）；
      // 另有早前遺留的 ghost9999。模擬宿主重啟：外掛用同一儲存重新 apply。
      assert.ok(archived.has(LIVE_ID) && archived.has('session-ghost9999-0000-4000-8000-000000000099'))
      const routes2 = new Map()
      const ctx2 = { ...ctx, webServer: { register: (route) => routes2.set(route.path, route.handler) } }
      apply(ctx2)
      // boot reconcile 是 fire-and-forget：輪詢等待其完成
      for (let i = 0; i < 100 && (archived.has(LIVE_ID) || archived.has('session-ghost9999-0000-4000-8000-000000000099')); i += 1) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.ok(!archived.has(LIVE_ID), 'boot reconcile 應清掉已刪工作階段的歸檔 ghost')
      assert.ok(!archived.has('session-ghost9999-0000-4000-8000-000000000099'), 'boot reconcile 應清掉歷史 ghost')
      const audit = await readFile(join(home, 'trash', 'sessions', 'audit.log'), 'utf8')
      assert.ok(audit.includes('"action":"reconcile-archived-ghosts"'), '應寫 reconcile 審計')
    })

    await test('無快取刪除也能取標題（titlesFor 直讀路徑）', async () => {
      // cccc 從未經過 /list、/preview——recordCache 無記錄，刪除時走 titlesFor
      await createSession('session-eeee7777-0000-4000-8000-000000000007', cwdA, 120)
      const rDel = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: 'session-eeee7777-0000-4000-8000-000000000007' }), rDel)
      assert.equal(rDel.status, 200, JSON.stringify(rDel.body))
      headers.splice(headers.findIndex((x) => x.id === 'session-eeee7777-0000-4000-8000-000000000007'), 1)
      const r = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), r)
      assert.equal(r.body.items[0].title, '工作階段 eeee', '無快取路徑也應取到標題')
      // 收尾：永久刪除該項目，不汙染後續用例
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { entry: r.body.items[0].entry }), res())
    })

    await test('舊版資源回收筒項目缺 title → 回退 id 顯示（title 為 null）', async () => {
      const entryDir = join(home, 'trash', 'sessions', '20200101-000000-session-ffff8888-0000-4000-8000-000000000008')
      await mkdir(join(entryDir, 'data'), { recursive: true })
      await writeFile(join(entryDir, 'data', 'session.jsonl.zstd'), 'x'.repeat(32))
      await writeFile(join(entryDir, 'meta.json'), JSON.stringify({ id: 'session-ffff8888-0000-4000-8000-000000000008', cwd: cwdA, trashedAt: '2020-01-01T00:00:00Z', sizeBytes: 32 }))
      const r = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), r)
      const it = r.body.items.find((x) => x.id.endsWith('0008'))
      assert.ok(it, '手動項目應出現在資源回收筒清單')
      assert.equal(it.title, null, '缺 title 的舊項目應為 null（使用者端回退顯示 id）')
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { entry: it.entry }), res())
    })

    await test('缺自訂標頭的 POST → 403（CSRF 防線）', async () => {
      const r = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: 'x' }, false), r)
      assert.equal(r.status, 403)
    })

    await test('非法 id → 400', async () => {
      const r = res()
      await routes.get(`${P}/preview`)(get(`${P}/preview?id=../../etc`), r)
      assert.equal(r.status, 400)
    })

    await test('非 session- 字首的合法 id 形態可正常操作（裸 UUID 子代理 / <id>-session-<uuid> 設定子代理）', async () => {
      // 可延續子代理：dsh-subagent startContinuable 生成裸 UUID（無 session- 字首）
      const bareUuid = '123e4567-e89b-42d3-a456-426614174000'
      // 設定子代理：dsh-agent-loop 生成 <id>-session-<uuid>
      const configured = 'researcher-session-11111111-2222-4333-8444-555555555555'
      await createSession(bareUuid, cwdA, 64)
      await createSession(configured, cwdA, 64)

      // preview 均應 200（修復前裸 UUID 形態被 ID_RE 拒絕 → 400）
      for (const id of [bareUuid, configured]) {
        const r = res()
        await routes.get(`${P}/preview`)(get(`${P}/preview?id=${id}`), r)
        assert.equal(r.status, 200, `preview ${id} 應 200，實際 ${r.status} ${JSON.stringify(r.body)}`)
        assert.equal(r.body.session.id, id)
      }

      // delete 均應 200 且進資源回收筒（修復前裸 UUID 形態在 delete 時被 400 攔截）
      for (const id of [bareUuid, configured]) {
        const r = res()
        await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id }), r)
        assert.equal(r.status, 200, `delete ${id} 應 200，實際 ${r.status} ${JSON.stringify(r.body)}`)
        assert.ok(r.body.entry, `delete ${id} 應返回資源回收筒項目`)
        headers.splice(headers.findIndex((x) => x.id === id), 1)
      }

      // restore 均應 200 且自動解除歸檔（資源回收筒項目名 = <時間戳>-<id>，長度仍在 ENTRY_RE 內）
      for (const id of [bareUuid, configured]) {
        const rTrash = res()
        await routes.get(`${P}/trash`)(get(`${P}/trash`), rTrash)
        const entry = rTrash.body.items.find((i) => i.id === id)?.entry
        assert.ok(entry, `trash 應包含 ${id} 的項目`)
        const r = res()
        await routes.get(`${P}/restore`)(bodyReq('POST', `${P}/restore`, { entry }), r)
        assert.equal(r.status, 200, `restore ${id} 應 200，實際 ${r.status} ${JSON.stringify(r.body)}`)
        headers.push({ type: 'session', version: 1, id, createdAt: Date.now(), delegationDepth: 0, cwd: cwdA })
      }
    })

    await test('id 白名單邊界：過短 / 含非法字元 / 超長（200）均拒絕', async () => {
      const evil = [
        'abc',
        '1234567',
        'has space',
        '../../etc',
        '..\\..\\windows\\system32',
        'foo/bar',
        'a'.repeat(201),
        'session-' + 'a'.repeat(193),
      ]
      for (const id of evil) {
        const r = res()
        await routes.get(`${P}/preview`)(get(`${P}/preview?id=${encodeURIComponent(id)}`), r)
        assert.equal(r.status, 400, `id ${JSON.stringify(id.slice(0, 30))} 應 400，實際 ${r.status}`)
      }
      // 恰好 200 字元的合法 id 應透過（長度上限邊界）
      const ok200 = 'a'.repeat(200)
      await createSession(ok200, cwdA, 32)
      const rOk = res()
      await routes.get(`${P}/preview`)(get(`${P}/preview?id=${ok200}`), rOk)
      assert.equal(rOk.status, 200, `200 字元 id 應 200，實際 ${rOk.status}`)
      headers.splice(headers.findIndex((x) => x.id === ok200), 1)
    })

    await test('IM 渠道 id（im:...@host，issue #3）全鏈路：preview → delete → trash → restore → purge', async () => {
      // issue #3 的原始 id：含 `:`（Windows 保留字元）、`@`、`_`、`.`
      const imId = 'im:weixin_c1d8b206ed8e:dm:1791437656513:o9cq80wUqilWAr4FrFP3Hy9M-JkU@im.wechat'
      await createSession(imId, cwdA, 96)

      // 第一層修復：ID_RE 放寬後不再 400（寬進仍嚴出：id 必須真實在清單裡）
      const rPrev = res()
      await routes.get(`${P}/preview`)(get(`${P}/preview?id=${encodeURIComponent(imId)}`), rPrev)
      assert.equal(rPrev.status, 200, `preview IM id 應 200，實際 ${rPrev.status} ${JSON.stringify(rPrev.body)}`)
      assert.equal(rPrev.body.session.id, imId)

      // 第二層修復：刪除成功，且項目名是轉義片段（無 `:`/`@`，Windows 可寫入磁碟）
      const rDel = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: imId }), rDel)
      assert.equal(rDel.status, 200, `delete IM id 應 200，實際 ${rDel.status} ${JSON.stringify(rDel.body)}`)
      const entry = rDel.body.entry
      assert.ok(entry, 'delete 應返回資源回收筒項目名')
      assert.ok(!entry.includes(':') && !entry.includes('@'), `項目名不得含保留字元: ${entry}`)
      // 與核心 encodeSegment 逐字對齊：`:` → ~003A、`@` → ~0040
      assert.equal(
        entry.slice(entry.indexOf('-im') + 1),
        'im~003Aweixin_c1d8b206ed8e~003Adm~003A1791437656513~003Ao9cq80wUqilWAr4FrFP3Hy9M-JkU~0040im.wechat',
        '項目名應為核心同款轉義形態',
      )
      headers.splice(headers.findIndex((x) => x.id === imId), 1)

      // meta.json 儲存原始未轉義 id（還原/清空的唯一 id 來源）
      const meta = JSON.parse(await readFile(join(home, 'trash', 'sessions', entry, 'meta.json'), 'utf8'))
      assert.equal(meta.id, imId, 'meta.json 必須儲存原始 id')

      // 資源回收筒清單顯示原始 id（不是轉義片段）
      const rTrash = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), rTrash)
      const item = rTrash.body.items.find((i) => i.entry === entry)
      assert.ok(item, 'trash 應包含該項目')
      assert.equal(item.id, imId, 'trash 清單的 id 應為原始 id')

      // 還原成功且 id 往返一致（使用者端按 entry 定址，id 取自 meta.json）
      const rRes = res()
      await routes.get(`${P}/restore`)(bodyReq('POST', `${P}/restore`, { entry }), rRes)
      assert.equal(rRes.status, 200, `restore 應 200，實際 ${rRes.status} ${JSON.stringify(rRes.body)}`)
      assert.equal(rRes.body.id, imId, 'restore 返回的 id 應為原始 id')
      headers.push({ type: 'session', version: 1, id: imId, createdAt: Date.now(), delegationDepth: 0, cwd: cwdA })

      // 再刪一次走 purge 永久刪除（同樣按 entry 定址）
      const rDel2 = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: imId }), rDel2)
      assert.equal(rDel2.status, 200)
      headers.splice(headers.findIndex((x) => x.id === imId), 1)
      const rPurge = res()
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { entry: rDel2.body.entry }), rPurge)
      assert.equal(rPurge.status, 200, `purge 應 200，實際 ${rPurge.status} ${JSON.stringify(rPurge.body)}`)
    })

    await test('極端長 id 轉義膨脹越界 → 拒絕刪除而非製造不可還原項目', async () => {
      // 150 字元合法 id，其中 50 個 `:` 各膨脹 4 倍 → 項目名 16+100+200=316 > 240。
      // 不建磁碟目錄：越界驗證在 inventory 之前，項目從未被觸碰（且轉義後的目錄名
      // 會超出 Linux 255 位元組上限，真實磁碟上也不可能存在這種工作階段目錄）。
      const longId = 'a:'.repeat(50) + 'a'.repeat(50)
      headers.push({ type: 'session', version: 1, id: longId, createdAt: Date.now(), delegationDepth: 0, cwd: cwdA })
      const r = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: longId }), r)
      assert.equal(r.status, 400, `轉義越界的 id 應 400，實際 ${r.status}`)
      // 未歸檔未移動——驗證發生在動手之前
      assert.ok(!archived.has(longId), '不應產生任何歸檔副作用')
      headers.splice(headers.findIndex((x) => x.id === longId), 1)
    })

    await test('資源回收筒項目路徑穿越防護：entry=".." / "." / "audit.log" 全部拒絕', async () => {
      // 先刪一個工作階段製造資源回收筒內容，確保攻擊發生時目標確實存在
      await createSession('session-cccc4444-0000-4000-8000-000000000004', cwdA, 100)
      const rDel = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: 'session-cccc4444-0000-4000-8000-000000000004' }), rDel)
      assert.equal(rDel.status, 200)
      headers.splice(headers.findIndex((x) => x.id === 'session-cccc4444-0000-4000-8000-000000000004'), 1)

      for (const evil of ['..', '.', 'audit.log']) {
        for (const path of ['/purge', '/restore']) {
          const r = res()
          await routes.get(`${P}${path}`)(bodyReq('POST', `${P}${path}`, { entry: evil }), r)
          assert.equal(r.status, 400, `${path} entry=${evil} 應 400，實際 ${r.status}`)
        }
      }
      // 審計日誌必須仍然存在（未被當作項目刪除）
      const audit = await readFile(join(home, 'trash', 'sessions', 'audit.log'), 'utf8')
      assert.ok(audit.includes('session-cccc4444'))
      // 清理該項目
      const rT = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), rT)
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { entry: rT.body.items[0].entry }), res())
    })

    await test('畸形 JSON 請求內容 → 400（而非 500）', async () => {
      const r = res()
      const badReq = {
        method: 'POST',
        url: `${P}/delete`,
        headers: { 'x-dsh-plugin': 'session-delete' },
        async *[Symbol.asyncIterator]() {
          yield Buffer.from('not-json{')
        },
      }
      await routes.get(`${P}/delete`)(badReq, r)
      assert.equal(r.status, 400)
      assert.equal(r.body.error.code, 'INVALID_BODY')
    })

    // --- 連帶刪除 / 孤兒標記 / 連帶還原（issue #5） ---
    await test('連帶刪除（issue #5）：主工作階段連全體後代入資源回收筒，執行中的跳過並回報', async () => {
      // 結構：root ─┬─ childA（閒置）── grandchild
      //              ├─ childB（執行中 → 跳過）
      //              └─ childC（閒置）
      const root = await createSession('session-casc0001-0000-4000-8000-0000000000aa', cwdA, 200)
      const childA = await createSession('casc-a-11111111-2222-4333-8444-5555555555a1', cwdA, 100, { parentSession: root.id, origin: 'subagent', delegationDepth: 1 })
      const childB = await createSession('casc-b-22222222-3333-4444-8555-6666666666b2', cwdA, 100, { parentSession: root.id, origin: 'subagent', delegationDepth: 1 })
      const childC = await createSession('casc-c-33333333-4444-5555-6666-7777777777c3', cwdA, 100, { parentSession: root.id, origin: 'subagent', delegationDepth: 1 })
      const grand = await createSession('casc-g-44444444-5555-6666-7777-8888888888d4', cwdA, 64, { parentSession: childA.id, origin: 'subagent', delegationDepth: 2 })

      // preview / list 先看血緣暴露：後代清單 + subagents 計數（含傳遞）
      const rPrev = res()
      await routes.get(`${P}/preview`)(get(`${P}/preview?id=${root.id}`), rPrev)
      assert.equal(rPrev.status, 200)
      assert.deepEqual(new Set(rPrev.body.descendants), new Set([childA.id, childB.id, childC.id, grand.id]), 'preview 應列出全體後代（含執行中的）')
      const rL = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), rL)
      const rootRow = rL.body.sessions.find((s) => s.id === root.id)
      assert.equal(rootRow.subagents, 4, 'subagents 應為傳遞閉包計數')
      assert.equal(rootRow.orphan, false)
      const aRow = rL.body.sessions.find((s) => s.id === childA.id)
      assert.equal(aRow.subagents, 1)
      assert.equal(aRow.parentSession, root.id)

      running.set(childB.id, true)
      const r = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: root.id }), r)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.ok(r.body.entry, '根工作階段應入資源回收筒')
      assert.deepEqual(
        new Set(r.body.cascade.deleted.map((d) => d.id)),
        new Set([childA.id, childC.id, grand.id]),
        '閒置後代（含孫代）應全部連帶刪除',
      )
      assert.deepEqual(r.body.cascade.skippedRunning, [childB.id], '執行中的後代應跳過並回報')
      assert.deepEqual(r.body.cascade.failed, [])

      // 磁碟：四個目錄已移走；執行中的 childB 保留
      for (const id of [root.id, childA.id, childC.id, grand.id]) {
        assert.ok(!(await stat(join(sessionsRoot, slug(cwdA), segOf(id))).then(() => true, () => false)), `${id} 目錄應已移走`)
      }
      assert.ok(await stat(join(sessionsRoot, slug(cwdA), segOf(childB.id))).then(() => true, () => false), '執行中的子工作階段應保留')

      // 審計：每個子工作階段一行 delete（帶 cascadeOf）+ 一行彙總
      const lines = (await readFile(join(home, 'trash', 'sessions', 'audit.log'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
      for (const id of [childA.id, childC.id, grand.id]) {
        const line = lines.find((l) => l.action === 'delete' && l.id === id)
        assert.ok(line, `${id} 應有自己的 delete 審計行`)
        assert.equal(line.cascadeOf, root.id, '子工作階段審計行應帶 cascadeOf')
      }
      const summary = lines.find((l) => l.action === 'delete-cascade' && l.root === root.id)
      assert.ok(summary, '應有 delete-cascade 彙總審計行')
      assert.deepEqual(new Set(summary.deleted), new Set([childA.id, childC.id, grand.id]))
      assert.deepEqual(summary.skippedRunning, [childB.id])

      // meta.json 血緣入站；資源回收筒清單暴露 origin/cascadeOf
      const entry = r.body.cascade.deleted.find((d) => d.id === childA.id).entry
      const meta = JSON.parse(await readFile(join(home, 'trash', 'sessions', entry, 'meta.json'), 'utf8'))
      assert.equal(meta.cascadeOf, root.id)
      assert.equal(meta.origin, 'subagent')
      assert.equal(meta.parentSession, root.id)
      const rT = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), rT)
      const item = rT.body.items.find((i) => i.entry === entry)
      assert.equal(item.origin, 'subagent')
      assert.equal(item.cascadeOf, root.id)

      for (const id of [root.id, childA.id, childC.id, grand.id]) headers.splice(headers.findIndex((x) => x.id === id), 1)
      running.delete(childB.id)
    })

    await test('cascade:false 只刪根工作階段；父消失後子工作階段標記為孤兒（issue #5）', async () => {
      const root = await createSession('session-casc0002-0000-4000-8000-0000000000ab', cwdA, 64)
      const child = await createSession('casc-o-55555555-6666-4777-8888-9999999999e5', cwdA, 64, { parentSession: root.id, origin: 'subagent' })

      const r = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: root.id, cascade: false }), r)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.deepEqual(r.body.cascade.deleted, [])
      assert.ok(await stat(join(sessionsRoot, slug(cwdA), segOf(child.id))).then(() => true, () => false), 'cascade:false 時子工作階段應保留')
      headers.splice(headers.findIndex((x) => x.id === root.id), 1)

      // 子工作階段成為孤兒：orphan 標記暴露，供 UI 篩選清理
      const rL = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), rL)
      const row = rL.body.sessions.find((s) => s.id === child.id)
      assert.equal(row.orphan, true, '父工作階段不在磁碟後子工作階段應標記為孤兒')
      assert.equal(row.subagents, 0)

      // 收尾：刪孤兒 + 清空資源回收筒；purge-all 審計應帶上全部項目 id（issue #5 第 3 點）
      const rDel = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: child.id }), rDel)
      headers.splice(headers.findIndex((x) => x.id === child.id), 1)
      const rP = res()
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { all: true }), rP)
      assert.equal(rP.status, 200)
      const lines = (await readFile(join(home, 'trash', 'sessions', 'audit.log'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
      // audit.log 是追加式：歷史測試也寫過 purge-all，取最後一條（本次）
      const purgeLine = lines.filter((l) => l.action === 'purge-all').at(-1)
      assert.ok(purgeLine.ids.includes(root.id) && purgeLine.ids.includes(child.id), 'purge-all 審計應記錄被清項目的 id')
    })

    await test('連帶還原（issue #5）：還原主工作階段時隨刪的子工作階段一併歸位', async () => {
      const root = await createSession('session-casc0003-0000-4000-8000-0000000000ac', cwdA, 64)
      const c1 = await createSession('casc-r1-66666666-7777-4888-9999-aaaaaaaaaaf6', cwdA, 64, { parentSession: root.id, origin: 'subagent' })
      const c2 = await createSession('casc-r2-77777777-8888-4999-aaaa-bbbbbbbbbbf7', cwdA, 64, { parentSession: root.id, origin: 'subagent' })

      const rDel = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: root.id }), rDel)
      assert.equal(rDel.status, 200)
      for (const id of [root.id, c1.id, c2.id]) headers.splice(headers.findIndex((x) => x.id === id), 1)
      const rT = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), rT)
      assert.equal(rT.body.items.filter((i) => i.cascadeOf === root.id).length, 2, '資源回收筒應有兩條帶 cascadeOf 的子工作階段')
      const rootEntry = rT.body.items.find((i) => i.id === root.id).entry

      // 檔案已歸位（模擬真實持久化 list() 重新可見），再觸發還原
      headers.push({ type: 'session', version: 1, id: root.id, createdAt: Date.now(), delegationDepth: 0, cwd: cwdA })
      headers.push({ type: 'session', version: 1, id: c1.id, createdAt: Date.now(), delegationDepth: 1, cwd: cwdA, parentSession: root.id, origin: 'subagent' })
      headers.push({ type: 'session', version: 1, id: c2.id, createdAt: Date.now(), delegationDepth: 1, cwd: cwdA, parentSession: root.id, origin: 'subagent' })
      const r = res()
      await routes.get(`${P}/restore`)(bodyReq('POST', `${P}/restore`, { entry: rootEntry }), r)
      assert.equal(r.status, 200, JSON.stringify(r.body))
      assert.deepEqual(new Set(r.body.cascadeRestored), new Set([c1.id, c2.id]), '隨刪的子工作階段應一併還原')

      for (const id of [root.id, c1.id, c2.id]) {
        assert.ok(await stat(join(sessionsRoot, slug(cwdA), segOf(id), 'session.jsonl.zstd')).then(() => true, () => false), `${id} 應已歸位`)
      }
      const rT2 = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), rT2)
      assert.equal(rT2.body.items.filter((i) => i.cascadeOf === root.id).length, 0, '子工作階段項目應隨之離站')
      const lines = (await readFile(join(home, 'trash', 'sessions', 'audit.log'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
      assert.ok(lines.some((l) => l.action === 'restore-cascade' && l.root === root.id), '應有 restore-cascade 審計行')

      // 收尾：重新刪掉三個工作階段並清空資源回收筒，不影響後續用例
      const rDel2 = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: root.id }), rDel2)
      for (const id of [root.id, c1.id, c2.id]) headers.splice(headers.findIndex((x) => x.id === id), 1)
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { all: true }), res())
    })

    await test('舊版回退：registry 無內部狀態機 → 501 + 還原保留歸檔態', async () => {
      const reg = ctx.workspaceRegistry
      const internals = { enqueueOperation: reg.enqueueOperation, requireState: reg.requireState, setState: reg.setState }
      delete reg.enqueueOperation
      delete reg.requireState
      delete reg.setState

      const rList = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), rList)
      assert.equal(rList.body.unarchiveSupported, false, '/list 應回報能力缺失')

      const rUn = res()
      await routes.get(`${P}/unarchive`)(bodyReq('POST', `${P}/unarchive`, { id: 'session-dddd5555-0000-4000-8000-000000000005' }), rUn)
      assert.equal(rUn.status, 501)
      assert.equal(rUn.body.error.code, 'UNSUPPORTED')

      // 該模式下資源回收筒還原回到舊行為（檔案還原、歸檔態保留），使用者端據此提示離線步驟
      await createSession('session-dddd5555-0000-4000-8000-000000000005', cwdA, 64)
      const rDel = res()
      await routes.get(`${P}/delete`)(bodyReq('POST', `${P}/delete`, { id: 'session-dddd5555-0000-4000-8000-000000000005' }), rDel)
      assert.equal(rDel.status, 200)
      assert.ok(
        archived.has('session-dddd5555-0000-4000-8000-000000000005'),
        '舊版無狀態機時 delete 仍會留下 archivedSessionIds（無法線上清 ghost）',
      )
      headers.splice(headers.findIndex((x) => x.id === 'session-dddd5555-0000-4000-8000-000000000005'), 1)
      const r0 = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), r0)
      const rRestore = res()
      await routes.get(`${P}/restore`)(bodyReq('POST', `${P}/restore`, { entry: r0.body.items.at(-1).entry }), rRestore)
      assert.equal(rRestore.status, 200, JSON.stringify(rRestore.body))
      assert.equal(rRestore.body.stillArchived, true, '無內部狀態機時還原應保留歸檔態')

      Object.assign(reg, internals) // 恢復內部方法，不影響已完成的斷言
    })

    // --- 最近活動時間：取日誌檔案 mtime（目錄 mtime 不隨原地追加變化） ---
    await test('最近活動時間取日誌檔案 mtime：目錄 mtime 停在舊時間也跟隨日誌更新', async () => {
      const id = 'session-mtime001-0000-4000-8000-0000000000e1'
      await createSession(id, cwdA, 64)
      const dir = join(sessionsRoot, slug(cwdA), segOf(id))
      const logFile = join(dir, 'session.jsonl.zstd')
      // 目錄 mtime 停在 2020 年：模擬「session.lock 常駐、日誌只原地追加」的長期工作階段
      const old = new Date('2020-01-01T00:00:00Z')
      await utimes(dir, old, old)
      const st0 = await stat(logFile)
      assert.ok(st0.mtimeMs - old.getTime() > 86400000, '前置：日誌應遠比目錄新')
      const r = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), r)
      const row = r.body.sessions.find((s) => s.id === id)
      assert.ok(Math.abs(row.mtimeMs - st0.mtimeMs) < 2, `mtimeMs 應等於日誌 mtime，實際 ${row.mtimeMs} / 日誌 ${st0.mtimeMs}`)

      // 追加日誌（不新增/刪除檔案，目錄 mtime 不變）：記錄快取按日誌 mtime:size 失效
      await appendFile(logFile, 'y'.repeat(16))
      const st1 = await stat(logFile)
      const r2 = res()
      await routes.get(`${P}/list`)(get(`${P}/list`), r2)
      const row2 = r2.body.sessions.find((s) => s.id === id)
      assert.ok(Math.abs(row2.mtimeMs - st1.mtimeMs) < 2, '追加後 mtimeMs 應跟隨日誌檔案')
      assert.equal(row2.sizeBytes, 80, '體積應隨重新統計更新')
      headers.splice(headers.findIndex((x) => x.id === id), 1)
      await rm(dir, { recursive: true, force: true })
    })

    // --- 請求放行：沿用 DSH 官方的 Host/Origin 圍欄 + 瀏覽器認證 ---
    await test('路由經 DSH 官方放行（connection.requestRejection）：403/401/拋錯均不進 handler，放行後仍查自訂標頭', async () => {
      const seen = []
      const warnings = []
      const connection = {
        // 與真實 HostConnectionService.requestRejection 同形：返回 401/403 或 undefined
        requestRejection: (req) => {
          const mark = req.headers['x-test-mark'] ?? 'ok'
          seen.push(mark)
          if (mark === 'throw') throw new Error('boom')
          if (mark === 'rebound') return 403
          if (mark === 'anon') return 401
          return undefined
        },
      }
      const routes2 = new Map()
      const ctx2 = {
        ...ctx,
        logger: { warn: (...args) => warnings.push(args.map(String).join(' ')) },
        get: (name) => (name === 'connection' ? connection : ctx.get(name)),
        webServer: { register: (route) => routes2.set(route.path, route.handler) },
      }
      apply(ctx2)
      const call = async (method, path, obj, { mark, withHeader = true } = {}) => {
        const req = bodyReq(method, path, obj, withHeader)
        if (mark !== undefined) req.headers['x-test-mark'] = mark
        const r = res()
        await routes2.get(path)(req, r)
        return r
      }
      // 不存在於清單的 id：若放行沒攔住，結果會是 404 而不是 403——測試可見且不會誤刪
      const ghost = 'session-zzzz9999-0000-4000-8000-000000000009'

      // 未透過 Host/Origin 圍欄（如 DNS rebinding）→ 403，handler 不執行
      const r403 = await call('POST', `${P}/delete`, { id: ghost }, { mark: 'rebound' })
      assert.equal(r403.status, 403)
      assert.equal(r403.body.error.code, 'FORBIDDEN')
      // 未透過瀏覽器認證 → 401（GET 同樣要求認證，與官方 /api 一致）
      const r401 = await call('GET', `${P}/trash`, null, { mark: 'anon' })
      assert.equal(r401.status, 401)
      assert.equal(r401.body.error.code, 'UNAUTHORIZED')
      // 放行檢查自身拋錯 → 500：刪除介面寧可失敗也不放行；細節進日誌、不回給使用者端
      const r500 = await call('GET', `${P}/trash`, null, { mark: 'throw' })
      assert.equal(r500.status, 500)
      assert.equal(r500.body.error.code, 'ADMISSION_FAILED')
      assert.ok(!String(r500.body.error.message).includes('boom'), '內部異常細節不回給使用者端')
      assert.ok(warnings.some((w) => w.includes('boom')), '內部異常細節應進宿主日誌')
      // 放行：GET 正常；POST 仍要求自訂標頭（第二道防線保留）
      const rOk = await call('GET', `${P}/trash`)
      assert.equal(rOk.status, 200)
      const rNoHdr = await call('POST', `${P}/purge`, { entry: 'no-such-entry' }, { withHeader: false })
      assert.equal(rNoHdr.status, 403)
      assert.ok(String(rNoHdr.body.error.message).includes('x-dsh-plugin'), '應是自訂標頭缺失的 403，而非放行失敗')
      assert.deepEqual(seen, ['rebound', 'anon', 'throw', 'ok', 'ok'])
    })

    await test('舊版宿主（無 connection 服務）：維持「僅自訂標頭」的舊行為', async () => {
      // 基礎 ctx 的 get() 不認識 'connection' → 放行跳過；本套件其餘用例都走這條路徑
      const rGet = res()
      await routes.get(`${P}/trash`)(get(`${P}/trash`), rGet)
      assert.equal(rGet.status, 200)
      const rPost = res()
      await routes.get(`${P}/purge`)(bodyReq('POST', `${P}/purge`, { entry: 'no-such-entry' }, false), rPost)
      assert.equal(rPost.status, 403)
      assert.ok(String(rPost.body.error.message).includes('x-dsh-plugin'))
    })

    await test('放行回退分支：服務缺失只告警一次並回退；未知返回值 / 查詢拋錯一律拒絕', async () => {
      const warnings = []
      // 先讓日誌器拋錯：舊宿主的回退告警失敗不能影響放行，也不能把回退變成 500
      let warnThrows = true
      // mode：missing（無 connection 服務）| no-method（服務在但沒有 requestRejection）| throw（查詢拋錯）| unknown | null
      let mode = 'missing'
      const connection = { requestRejection: () => (mode === 'unknown' ? 418 : null) }
      const routes3 = new Map()
      const ctx3 = {
        ...ctx,
        logger: {
          warn: (...args) => {
            warnings.push(args.map(String).join(' '))
            if (warnThrows) throw new Error('logger broken')
          },
        },
        get: (name) => {
          if (name !== 'connection') return ctx.get(name)
          if (mode === 'throw') throw new Error('lookup exploded')
          if (mode === 'missing') return undefined
          if (mode === 'no-method') return {}
          return connection
        },
        webServer: { register: (route) => routes3.set(route.path, route.handler) },
      }
      apply(ctx3)
      const callTrash = async () => {
        const r = res()
        await routes3.get(`${P}/trash`)(get(`${P}/trash`), r)
        return r
      }
      // 舊版宿主：沒有 connection 服務 → 放行到原有檢查；只告警一次，告警拋錯也不影響放行
      assert.equal((await callTrash()).status, 200)
      assert.equal((await callTrash()).status, 200, '告警失敗後的第二個請求行為應一致')
      assert.equal(warnings.length, 1, '服務缺失只應告警一次')
      assert.ok(warnings[0].includes('requestRejection'))
      warnThrows = false
      // 服務在但沒有 requestRejection 方法：同樣回退，不重複告警
      mode = 'no-method'
      assert.equal((await callTrash()).status, 200)
      assert.equal(warnings.length, 1)
      // 查詢服務本身拋錯：拒絕
      mode = 'throw'
      const rThrow = await callTrash()
      assert.equal(rThrow.status, 500)
      assert.equal(rThrow.body.error.code, 'ADMISSION_FAILED')
      // 契約（401 | 403 | undefined）之外的返回值：一律視為檢查失敗，不放行
      for (mode of ['unknown', 'null']) {
        const r = await callTrash()
        assert.equal(r.status, 500, `mode=${mode}`)
        assert.equal(r.body.error.code, 'ADMISSION_FAILED', `mode=${mode}`)
      }
      assert.ok(warnings.some((w) => w.includes('418')), '未知返回值應進宿主日誌')
    })

    await test('收尾：各次 apply 觸發的 boot reconcile 已落定（無殘留 ghost）', async () => {
      // apply 尾部的 boot reconcile 是 fire-and-forget。等它把歸檔集裡「既不在清單、
      // 也不在執行/開啟中」的 ghost 清完（或超時），再讓套件清理臨時目錄——
      // 否則它可能與 rm(home) 搶寫 audit.log。
      const hasGhost = () =>
        [...archived].some((id) => !headers.some((h) => h.id === id) && !running.has(id) && !liveIdle.has(id))
      const deadline = Date.now() + 2000
      while (hasGhost() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
      assert.ok(!hasGhost(), 'boot reconcile 應在超時前清完 ghost')
      // 沒有 ghost 時上面的迴圈不會等待，而後臺 reconcile 仍可能在收尾（例如 trailing 的
      // 審計寫入）：再讓出若干輪事件迴圈，給它們落定的機會。
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
      await new Promise((r) => setTimeout(r, 50))
    })

    await rm(home, { recursive: true, force: true })
    done()
  })()
})()
