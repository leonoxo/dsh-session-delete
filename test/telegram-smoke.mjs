/**
 * dsh-session-delete — Telegram 橋接整合冒煙測試。
 *
 * 用 @soffits/dsh-telegram-bot 官方的假宿主框架（test/fakes.js）跑「真」bot 迴圈：
 *   telegram.push('/trash') → bot 白名單/指令解析 → extensions dispatch →
 *   本橋接 → 宿主半真流水線（臨時 DSH_HOME 上的歸檔/移動/審計）。
 *
 * 覆蓋：/trash 兩段確認＋級聯入站、確認過期綁定檢查、/restore 清單與級聯還原、
 * /purge 級聯永久刪除、執行保護（RUNNING → 人話）、指令選單發佈（setMyCommands）。
 *
 * bot 套件位置可用環境變數 DSH_TGBOT_DIR 覆蓋；缺席時整份跳過（exit 0）。
 * 執行：node test/telegram-smoke.mjs
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const candidates = [
  process.env.DSH_TGBOT_DIR,
  // 首選：本倉庫自己的 devDependency（乾淨上游，CI 可重現）。
  join(process.cwd(), 'node_modules/@soffits/dsh-telegram-bot'),
  join(homedir(), '.dsh/profiles/desktop/node_modules/@soffits/dsh-telegram-bot'),
].filter(Boolean)
const botDir = candidates.find((dir) => existsSync(join(dir, 'test/fakes.js')))
if (botDir === undefined) {
  console.log('skip: @soffits/dsh-telegram-bot not found (set DSH_TGBOT_DIR)')
  process.exit(0)
}

// 先 import fakes：它的第一行 import './setup-home.js' 把 DSH_HOME 指向全新臨時目錄，
// 之後 import 鏈上任何讀 DSH_HOME 的模組（含 bot 的 constants）都落在沙箱裡。
const fakes = await import(pathToFileURL(join(botDir, 'test/fakes.js')).href)
const { start, wait } = fakes
const home = process.env.DSH_HOME
const sessionsRoot = join(home, 'sessions')
const trashRoot = join(home, 'trash', 'sessions')

// ---- 磁碟佈局＋宿主服務樁（與 smoke.mjs 同構，取 telegram 橋接所需子集） ----
const ROOT_ID = 'session-fixed0000000000000000000000'
const KID_ID = 'session-kid000000000000000000000000'
const CWD = '/tmp/telegram-smoke-project'
const headers = []
const archived = new Set()
const running = new Set()

function segOf(raw) {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    out += ch !== '~' && /[A-Za-z0-9._-]/.test(ch) ? ch : '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}
const slug = (cwd) => `--${cwd.replace(/\//g, '-').slice(1)}--`
const locate = (header) => ({ kind: 'jsonl', path: join(sessionsRoot, slug(header.cwd), segOf(header.id), 'session.jsonl.zstd') })

async function createSession(id, cwd, extra = {}) {
  const header = { type: 'session', version: 1, id, createdAt: Date.now() - 86400000, delegationDepth: 0, cwd, ...extra }
  headers.push(header)
  const dir = dirname(locate(header).path)
  await mkdir(dir, { recursive: true })
  await writeFile(locate(header).path, 'x'.repeat(128))
  return header
}

const ctx = {
  emit: () => {},
  logger: { info: () => {}, warn: () => {} },
  sessionPersistence: {
    list: async () => headers.map((header) => ({ header, revision: `mtime:${headers.indexOf(header)}:1`, sizeBytes: 128 })),
    locate,
  },
  workspaceRegistry: {
    archiveSession: async (id) => archived.add(id),
    get archivedSessionIds() {
      return [...archived]
    },
    list: () => [{ id: 'w1', title: 'telegram-smoke', path: CWD }],
    enqueueOperation: (op) => op(),
    requireState: () => ({ initialized: true, workspaceIds: ['w1'], archivedSessionIds: [...archived] }),
    setState: async (state) => {
      archived.clear()
      for (const id of state.archivedSessionIds ?? []) archived.add(id)
    },
  },
  agents: { get: (id) => (running.has(id) ? { status: 'running' } : undefined) },
  sessionQuery: {
    readTitleSnapshots: async (ids) =>
      ids.map((id) => ({
        status: 'fulfilled',
        value: { session: { id }, title: { title: `對話 ${id.slice(8, 12)}`, messageSeqs: [], source: 'user', eventSeq: 1, updatedAt: 1 } },
      })),
  },
  webServer: { register: () => () => {} },
  effect: (fn) => {
    fn()
    return () => {}
  },
  // 樑接依賴：bot 的 telegramTopics 服務在 start() 之後才存在，用延遲解析餵給
  // 宿主半的 ctx.get fallback 路徑（樁 ctx 沒有 ctx.inject，走的正是舊宿主分支）。
  get: (name) => (name === 'sessionQuery' ? ctx.sessionQuery : name === 'telegramTopics' ? telegramTopicsRef : undefined),
}
let telegramTopicsRef = null

// ---- 起 bot（假 Bot API＋假宿主），再把本外掛掛進同一個 telegramTopics ----
const run = await start(
  { language: 'zh' },
  { threads: { [`100:0`]: ROOT_ID }, sessions: { [ROOT_ID]: { cwd: CWD } } },
)
telegramTopicsRef = run.host.provided.telegramTopics
assert.ok(typeof telegramTopicsRef?.extend === 'function', 'bot 必須提供 telegramTopics.extend')

const { apply } = await import('../src/index.js')
apply(ctx, { telegram: { commands: ['trash', 'restore', 'purge', 'cleanup'] } })

// ---- 小工具 ----
const sentTexts = () => run.telegram.calls.filter((c) => c.method === 'sendMessage').map((c) => String(c.body?.text ?? ''))
/** 只在本輪 push 之後的新回覆裡找 needle（避免匹配到早先的相似文案）。 */
async function expectText(needle, baseline = 0, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const hit = sentTexts().slice(baseline).find((t) => t.includes(needle))
    if (hit !== undefined) return hit
    await wait(100)
  }
  throw new Error(`no NEW sendMessage containing ${JSON.stringify(needle)}; got:\n${sentTexts().slice(baseline).join('\n---\n')}`)
}
/** push 一條指令並等新回覆。 */
async function send(text, needle, timeoutMs) {
  const baseline = sentTexts().length
  run.telegram.push({ text })
  return expectText(needle, baseline, timeoutMs)
}
async function trashEntries() {
  try {
    return (await readdir(trashRoot)).filter((name) => name !== 'audit.log')
  } catch {
    return []
  }
}
const sessionDirExists = (id) => existsSync(dirname(locate({ id, cwd: CWD }).path))

// ---- 盤上放根＋級聯子工作階段 ----
await createSession(ROOT_ID, CWD)
await createSession(KID_ID, CWD, { parentSession: ROOT_ID, delegationDepth: 1 })

// ---- 指令選單應含四個新指令（bot 自動發佈 extensions 指令；debounce 後才發） ----
{
  const deadline = Date.now() + 10000
  let published = null
  while (Date.now() < deadline && published === null) {
    const call = run.telegram.calls.find(
      (c) => c.method === 'setMyCommands' && JSON.stringify(c.body?.commands ?? []).includes('cleanup'),
    )
    if (call !== undefined) published = call
    else await wait(100)
  }
  assert.ok(published !== null, 'setMyCommands 應包含 /cleanup（find: ' + JSON.stringify(run.telegram.calls.map((c) => c.method)) + '）')
  const names = published.body.commands.map((c) => c.command)
  for (const name of ['trash', 'restore', 'purge', 'cleanup']) assert.ok(names.includes(name), `選單缺 /${name}`)
}
console.log('ok: 指令選單含 /trash /restore /purge /cleanup')

// ---- /trash：未確認不動刀 ----
await send('/trash', 'trash confirm')
assert.equal(await trashEntries().then((e) => e.length), 0, '僅第一步不應入站')
console.log('ok: /trash 第一步只要求確認')

// ---- /trash confirm：級聯入站 + 審計 ----
await send('/trash confirm', '資源回收筒')
const entries = await trashEntries()
assert.equal(entries.length, 2, `應有根+子兩筆，實得 ${entries.length}`)
assert.ok(!sessionDirExists(ROOT_ID) && !sessionDirExists(KID_ID), '磁碟上應已移走')
assert.ok(archived.has(ROOT_ID) && archived.has(KID_ID), '兩筆都應歸檔')
const audit = await readFile(join(trashRoot, 'audit.log'), 'utf8')
assert.match(audit, /"action":"delete"/)
assert.match(audit, /"action":"delete-cascade"/)
console.log('ok: /trash confirm 級聯入站、歸檔、審計')

// ---- 回收筒空清單前的 /restore 應列出根（級聯子項不佔編號） ----
const list = await send('/restore', '/restore <')
assert.ok(list.includes('1.'), '清單应有編號 1')
assert.ok(!list.includes('2.'), '級聯子項不應佔用編號')
console.log('ok: /restore 清單只列根項目')

// ---- /restore 1：連帶還原 ----
await send('/restore 1', '已還原')
assert.equal(await trashEntries().then((e) => e.length), 0, '還原後回收筒應空')
assert.ok(sessionDirExists(ROOT_ID) && sessionDirExists(KID_ID), '兩筆都應回位')
console.log('ok: /restore 1 連帶還原')

// ---- 執行保護：running 的根 → 人話提示 /stop ----
running.add(ROOT_ID)
await send('/trash', '將把此主題的對話')
await send('/trash confirm', '/stop')
assert.equal(await trashEntries().then((e) => e.length), 0, 'RUNNING 不應入站')
running.delete(ROOT_ID)
console.log('ok: RUNNING 轉換為 /stop 提示')

// ---- /purge：先級聯確認文案，再全清 ----
await send('/trash', 'trash confirm')
await send('/trash confirm', '資源回收筒')
assert.equal((await trashEntries()).length, 2)
const purgeAsk = await send('/purge 1', '不可復原')
assert.ok(purgeAsk.includes('1 個連帶子項'), `確認文案應預告級聯，實得：${purgeAsk}`)
await send('/purge confirm', '已永久清除 2')
assert.equal(await trashEntries().then((e) => e.length), 0)
console.log('ok: /purge 級聯永久清除（根+子共 2）')

// ---- /cleanup：預覽只列未綁定血緣；confirm 級聯入站；綁定者一根毛都不動 ----
await createSession(ROOT_ID, CWD) // 重新落盤，threads 100:0 的綁定仍在 state.json
const UNB_ID = 'session-uno00000000000000000000000000'
const UNBK_ID = 'session-unb1000000000000000000000000'
await createSession(UNB_ID, CWD)
await createSession(UNBK_ID, CWD, { parentSession: UNB_ID, delegationDepth: 1 })
const preview = await send('/cleanup', '/cleanup confirm')
assert.ok(preview.includes('發現 1 組'), `預覽應只有 1 組候選，實得：${preview}`)
assert.ok(preview.includes('uno0'), '預覽應列出未綁定候選')
assert.ok(preview.includes('含連帶 1'), '預覽應預告級聯數')
assert.ok(!preview.includes('fixe'), '預覽絕不出現被綁定對話')
await send('/cleanup confirm', '清理完成')
assert.ok(!sessionDirExists(UNB_ID) && !sessionDirExists(UNBK_ID), '未綁定根+子應級聯入站')
assert.ok(sessionDirExists(ROOT_ID), '被綁定對話不得被動到')
// 清掉已入站者的樁 header（真環境由磁碟說話；樁的 list() 不會自己消失）
for (let i = headers.length - 1; i >= 0; i--) {
  if (headers[i].id === UNB_ID || headers[i].id === UNBK_ID) headers.splice(i, 1)
}
await send('/cleanup', '沒有可清理')
// 收掉 /cleanup 遺留的回收筒，讓後面邊界測試回到乾淨基線
await send('/purge all', '不可復原')
await send('/purge confirm', '已永久清除 2')
console.log('ok: /cleanup 預覽/級聯/血緣保護')

// ---- 空回收筒與無待確認的確認 ----
await send('/restore', '空的')
await send('/purge confirm', '沒有待確認')
console.log('ok: 邊界回覆')

// ---- /cleanup 註冊閘：開關未開 → 指令根本不存在（蝦咪等本機部署的保證） ----
{
  const { registerTelegramBridge } = await import('../src/telegram.js')
  const caps = []
  const fakeTopics = { extend: (def) => { caps.push(def); return { dispose() {} } }, topics: () => [] }
  const baseOps = { deleteSession: async () => ({}), listTrash: async () => [], restoreSession: async () => ({}), purge: async () => ({}) }
  const withCleanup = { ...baseOps, listUnbound: async () => ({ items: [] }) }
  // 白名單制：預設（不給 enabled）零註冊——蝦咪等本機部署的保證
  registerTelegramBridge({ telegramTopics: fakeTopics, ops: baseOps })
  // VPS 組合：cleanup+restore+purge，無 trash
  registerTelegramBridge({ telegramTopics: fakeTopics, ops: withCleanup, enabled: ['cleanup', 'restore', 'purge'] })
  // 列了 cleanup 但宿主沒給 listUnbound → 該條不掛
  registerTelegramBridge({ telegramTopics: fakeTopics, ops: baseOps, enabled: ['cleanup'] })
  assert.equal(caps.length, 1, `只有白名單非空且宿主半就緒才該 extend，實得 ${caps.length}`)
  const names = caps[0].commands.map((c) => c.command).sort()
  assert.deepEqual(names, ['cleanup', 'purge', 'restore'], 'VPS 白名單：cleanup/restore/purge 三條，無 trash；缺 listUnbound 的 cleanup 不掛')
}
console.log('ok: /cleanup 註冊受開關控制')

run.stop()
console.log('\ntelegram-smoke: 全部通過 ✅')
