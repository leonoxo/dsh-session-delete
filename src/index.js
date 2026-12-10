/**
 * dsh-session-delete — Host half.
 *
 * 本機 HTTP 路由（Cache-Control: no-store）。兩道放行防線（見 requestRejection）：
 *   1. DSH 官方的 Host/Origin 圍欄 + 瀏覽器認證（connection.requestRejection，
 *      擋 DNS rebinding；舊版宿主無此服務時跳過）；
 *   2. 非 GET 要求自訂標頭 `x-dsh-plugin: session-delete` 作最低限度 CSRF 防線——
 *      自訂標頭跨域必觸發預檢，而本服務不答 CORS 預檢。
 *   GET  /api/session-delete/list           全量工作階段清單（清理面板資料源）
 *   GET  /api/session-delete/preview?id=    單工作階段刪除預覽
 *   POST /api/session-delete/delete         { id, cascade? } 歸檔 + 移入資源回收筒（預設連帶全部子代理子工作階段）
 *   GET  /api/session-delete/trash          資源回收筒清單
 *   POST /api/session-delete/restore        { entry } 原位還原 + 自動解除歸檔（連帶隨刪的子工作階段）
 *   POST /api/session-delete/unarchive      { id } 線上解除歸檔（舊版回退 501）
 *   POST /api/session-delete/purge          { entry? , all? } 永久刪除（保留歸檔隱藏）
 *
 * 刪除流水線（順序不可換；根工作階段與連帶子工作階段共用，見 trashOne）：
 *   1. 執行保護：agents.get(id) 存在且 status !== 'idle' → 拒絕（根工作階段）/
 *      跳過並回報（連帶子工作階段，見 deleteSession 的 cascade.skippedRunning）
 *   2. workspaceRegistry.archiveSession(id) —— 必須在檔案移動之前呼叫：
 *      官方實現要求工作階段「live 或仍在持久化清單中」，歸檔後宿主會向使用者端
 *      廣播 host/archived-sessions-changed，側邊欄即時隱藏；
 *   3. sessionPersistence.locate(header) 定位真實磁碟目錄（不硬編碼路徑）；
 *   4. rename 移入 <DSH_HOME>/trash/sessions/<時間戳>-<轉義id>/data/（資源回收筒；
 *      id 經 encodeEntrySegment 轉義成檔案系統安全片段，見 ID_RE 註釋 / issue #3）；
 *   5. 歸檔 id 保留（keptHidden），執行期間永不摘除：
 *      使用者端側邊欄的行來自記憶體 list store——只有 host/session-removed 幀
 *      （僅 live 工作階段 dispose 時宿主才發）或全新的 session.list 基線才能把
 *      行移除；冷工作階段被刪後宿主不發任何幀，行一直留在已連線使用者端的 store
 *      裡。此時若把 id 摘出歸檔集，archived-sessions-changed 廣播會把這條
 *      殘留行重新顯示回側邊欄（"刪除後又回到工作區"）；live 工作階段同理（宿主
 *      session.list 無條件從記憶體吐活工作階段，DSH 也沒有公開的他人 agent 解除安裝
 *      API——dispose 閉包私有於 agent-loop 工廠）。歸檔集只是隱藏標記：
 *      沒有行的 ghost id 在官方 UI 裡不渲染任何東西，保留代價為零。
 *      ghost 的最終清理由「宿主重啟時的 reconcile」完成（見 apply 尾部）：
 *      重啟後所有使用者端都用全新基線重建 store，已刪工作階段的行不復存在，此時
 *      摘除歸檔 id 不可能復活任何東西。操作方使用者端刪除後還會主動調
 *      sessions.refresh() 剪掉自己 store 裡的殘留行（見 client 半）。
 *      live 工作階段後續的 flush 會因父目錄已移走而 ENOENT 失敗（append 用
 *      open("a") 但目錄不存在），不會在磁碟上重建工作階段。
 *   6. 連帶（issue #5）：刪除任一工作階段時，以持久化 header 的 parentSession
 *      為鏈（核心 SessionHeader 契約欄位，建立時驗證、隨工作階段寫入磁碟）BFS 收集
 *      全部後代子代理工作階段，逐個走同一條流水線移入資源回收筒（meta.json 記
 *      cascadeOf=<根 id>，審計行同）；執行中的後代跳過並在響應裡回報。
 *      restore 對稱：還原某工作階段時，資源回收筒裡 cascadeOf 指向它的項目一併
 *      還原。歷史孤兒（父已不在磁碟、子仍在）由 /list 的 orphan 標記暴露，
 *      供使用者篩選後手動清理——啟動時絕不自動刪資料。
 *
 * 審計：<DSH_HOME>/trash/sessions/audit.log（JSONL 追加）。
 *
 * 已知邊界（有意為之，見 README）：
 *   - 解除歸檔沒有公開 API，走 registry 內部狀態機（enqueueOperation /
 *     requireState / setState，與 archiveSession 同源）。setState 寫入磁碟觸發
 *     domain/changed(workspace)，宿主 apiproxy 檢測到歸檔集變化後自動廣播
 *     host/archived-sessions-changed，側邊欄即時恢復——與歸檔傳播完全對稱。
 *     能力探測失敗（未來版本內部變更）時：/unarchive 回退 501 UNSUPPORTED；
 *     重啟 reconcile 同樣靜默跳過（舊版無法改 archivedSessionIds，ghost
 *     只能由 tools/unhide.mjs 離線清理）。
 *   - 投影快取 session_projcache.json 中可能殘留死項目（無害，重啟自動修復）。
 *   - 搜尋索引（sqlite）按磁碟清單 reconcile，檔案消失後自動清行。
 */
import { appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { registerTelegramBridge, allBoundSessionIds } from './telegram.js'
import { selectUnboundCandidates, planAutoCleanup } from './unbound.js'

export const name = 'session-delete'
export const inject = ['webServer', 'sessionPersistence', 'workspaceRegistry', 'agents']

const PREFIX = '/api/session-delete'
/** 自訂標頭防跨站 POST（見檔案頭註釋）。 */
const PLUGIN_HEADER = 'x-dsh-plugin'
/**
 * 工作階段 id 白名單（寬進嚴出：仍要求存在於磁碟清單，見 inventory()）。
 *
 * DSH 核心契約：SessionId 是 unvalidated branded string——dsh-session-persistence-jsonl
 * 明言「it MUST be encoded before use in a path」，即 id 的字元集沒有任何保證，
 * 寫入磁碟轉義是使用方（本外掛）的義務，而不是對 id 的格式要求。因此本白名單隻承擔
 * 防注入職責（拒絕 `/`、`\`、空白、控制字元等），不假設 id 是檔案系統安全的；
 * id 寫入磁碟（資源回收筒項目名）前一律經 encodeEntrySegment 轉義（issue #3）。
 *
 * 已知四類 id 形態：
 *   - session-<uuid>                       主工作階段（dsh-headless / dsh-session 生成）
 *   - <uuid>                               可延續子代理（dsh-subagent startContinuable）
 *   - <id>-session-<uuid>                  設定子代理（dsh-agent-loop 生成）
 *   - im:<渠道>:dm:<seq>:<uid>@<host>      IM 渠道（dsh-im-connect 生成，含
 *                                          `:`/`@`/`_`/`.`；`:` 是 Windows 保留字元，
 *                                          直接拼目錄名會 ENOENT——絕不能進項目名）
 */
const ID_RE = /^[A-Za-z0-9._:@~-]{8,200}$/
/**
 * 資源回收筒項目名白名單（<UTC 緊湊時間戳>-<encodeEntrySegment(id)>，無路徑分隔符）。
 * 字元集必須嚴格等於 encodeEntrySegment 的輸出字元集：含 `~`（轉義字首），
 * 絕不能含 `:` / `@`——項目名會真實落成目錄名，而 `:` 在 Windows 上非法
 * （issue #3 第二層）。只加一半會出現「刪得掉、但還原/永久刪除失敗」的新坑。
 * 上限 240 保證最壞情況（15 位時間戳 + '-' + 轉義膨脹）仍在 Linux/Windows
 * 單檔案名 255 上限內；deleteSession 在動手前硬驗證項目名落在本正則內，
 * 維持不變式：凡刪除成功建立的項目必然能 restore / purge（不自造死項目）。
 */
const ENTRY_RE = /^[A-Za-z0-9._~-]{1,240}$/
/** 資源回收筒根內的保留檔案名（審計日誌），不可作為項目操作。 */
const AUDIT_LOG = 'audit.log'

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function httpError(statusCode, code, message) {
  return Object.assign(new Error(message), { statusCode, code })
}

/** 遞迴求目錄位元組佔用；不可讀項目按 0 計，不拋錯。 */
async function dirSize(path) {
  let total = 0
  let entries
  try {
    entries = await readdir(path, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const entry of entries) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) total += await dirSize(child)
    else if (entry.isFile()) {
      try {
        total += (await stat(child)).size
      } catch {
        /* 併發消失的檔案忽略 */
      }
    }
  }
  return total
}

async function dirMtime(path) {
  try {
    return (await stat(path)).mtimeMs
  } catch {
    return 0
  }
}

/** 資源回收筒項目名：<UTC 緊湊時間戳>-<工作階段 id>。 */
function entryStamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')
}

/** encodeEntrySegment 的原樣保留字元集（與核心 encodeSegment 一致，不含 `~`）。 */
const SAFE_SEG_CH = /^[A-Za-z0-9._-]$/
/**
 * 工作階段 id → 可安全用作單個目錄名的片段（`~XXXX` 轉義）。
 *
 * 與 DSH 核心 dsh-session-persistence-jsonl 的 encodeSegment 保持同一策略與
 * 同一輸出（逐字元對齊，含 `.`/`..` 整體轉義與 `~` 自身轉義）：SessionId 是
 * unvalidated branded string，寫入磁碟前必須轉義（issue #3）。安全字元原樣保留，
 * 其餘字元（`:`、`@`、`/`、`\`、空白、`~`……）轉為 `~` + 大寫十六進位制 4 位。
 * 僅用於項目命名：restore / purge 的工作階段 id 一律取自項目內 meta.json，
 * 絕不從項目名反解（轉義單射但雙向相容由 meta.json 保證，勿改成反解）。
 */
function encodeEntrySegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && SAFE_SEG_CH.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

// ---------------------------------------------------------------------------
// 外掛本體
// ---------------------------------------------------------------------------

export function apply(ctx, config) {
  // Telegram 指令白名單：config.telegram.commands = ["cleanup","restore","purge","trash"] 的子集，
  // 預設全關——本機部署（電腦上有 web 面板）零掛載；純 VPS 部署按需要列。
  // 舊開關 cleanupEnabled: true 仍相容，等價 commands: ["cleanup"]。
  const telegramConfig = config?.telegram ?? {}
  let telegramCommands
  if (Array.isArray(telegramConfig.commands)) {
    telegramCommands = telegramConfig.commands.filter((name) => typeof name === 'string')
  } else if (telegramConfig.cleanupEnabled === true) {
    telegramCommands = ['cleanup']
  } else {
    telegramCommands = []
  }
  /** 快取的 DSH home（trash 根的父目錄）。 */
  let cachedHome = null

  /**
   * 相容兩代 persistence.list() 的返回形狀：
   *   - 舊版（≤0.1.1-rc.x）：直接返回 header 陣列；
   *   - 0.1.5+：返回 { header, revision, sizeBytes } 快照陣列。
   * 統一解包成 header 陣列。不解包的話 wrapper 會被當 header 用：
   * h.id / h.cwd 全為 undefined，locate(wrapper) 深入到
   * encodeSegment(undefined) 後拋 "reading 'length'"（v0.4.0 在
   * DSH 0.1.5-alpha 上 /list、/trash 全掛的根因）。
   * header 自身 schema 無 header 欄位，`in` 判別不會誤傷。
   */
  async function listHeaders() {
    const result = await ctx.sessionPersistence.list()
    if (!Array.isArray(result)) return []
    return result.map((item) => (item !== null && typeof item === 'object' && 'header' in item ? item.header : item))
  }

  /**
   * DSH home 推導：優先從任一現存工作階段的 locate() 路徑反推
   * （<home>/sessions/<projectKey>/<session-id>/session.jsonl.zstd），
   * 無工作階段時退回 DSH_HOME / ~/.dsh。
   */
  async function dshHome() {
    if (cachedHome) return cachedHome
    const headers = await listHeaders()
    for (const header of headers) {
      const location = ctx.sessionPersistence.locate(header)
      if (location && typeof location.path === 'string') {
        const sessionsRoot = resolve(dirname(location.path), '../..')
        cachedHome = resolve(sessionsRoot, '..')
        return cachedHome
      }
    }
    cachedHome = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh')
    return cachedHome
  }

  async function trashRoot() {
    return join(await dshHome(), 'trash', 'sessions')
  }

  async function audit(action, fields) {
    const line = JSON.stringify({ at: new Date().toISOString(), action, ...fields })
    try {
      const root = await trashRoot()
      await mkdir(root, { recursive: true })
      await appendFile(join(root, AUDIT_LOG), line + '\n')
    } catch {
      /* 審計失敗不阻斷主流程 */
    }
  }

  /** 磁碟工作階段清單：id → header。 */
  async function inventory() {
    const headers = await listHeaders()
    const byId = new Map(headers.map((h) => [h.id, h]))
    return { headers, byId }
  }

  /**
   * parentSession 鏈索引（issue #5 連帶刪除的資料源）。
   *
   * 核心 SessionHeader 契約：parentSession 是建立時驗證、隨工作階段頭持久化的
   * SessionId（見 dsh-agent CreateAgentOptions.meta / dsh-session 頭部驗證），
   * 因此「header.parentSession === 某工作階段 id」是磁碟上可依賴的父子鏈，無需
   * 解壓 transcript 找 subagent/catalog 事件。自指 / 缺失欄位忽略。
   */
  function childrenIndex(byId) {
    const childrenOf = new Map()
    for (const h of byId.values()) {
      const p = h.parentSession
      if (typeof p !== 'string' || p === '' || p === h.id) continue
      if (!childrenOf.has(p)) childrenOf.set(p, [])
      childrenOf.get(p).push(h)
    }
    return childrenOf
  }

  /** BFS 收集 rootId 的全部後代 header（傳遞閉包，環狀髒資料由 seen 擋住）。 */
  function descendantsFrom(childrenOf, rootId) {
    const out = []
    const seen = new Set([rootId])
    const queue = [...(childrenOf.get(rootId) ?? [])]
    while (queue.length > 0) {
      const h = queue.shift()
      if (seen.has(h.id)) continue
      seen.add(h.id)
      out.push(h)
      queue.push(...(childrenOf.get(h.id) ?? []))
    }
    return out
  }

  /**
   * 血緣檢視（list/preview/串流清單共用）：
   *   counts   id → 後代數（含傳遞；自底向頂記憶化，環狀髒資料回邊按 0 計）
   *   orphanIds 父工作階段已不在磁碟清單的工作階段（歷史連帶缺失留下的孤兒，issue #5；
   *            只標記供 UI 篩選清理，絕不在啟動時自動刪除）
   */
  function lineageOf(byId) {
    const childrenOf = childrenIndex(byId)
    const counts = new Map()
    const countOf = (id) => {
      if (counts.has(id)) return counts.get(id)
      // 先佔位 0：環上回邊讀到 0，防無限遞迴（真實資料 delegationDepth 有界）
      counts.set(id, 0)
      let n = 0
      for (const h of childrenOf.get(id) ?? []) n += 1 + countOf(h.id)
      counts.set(id, n)
      return n
    }
    for (const id of byId.keys()) countOf(id)
    const orphanIds = new Set()
    for (const h of byId.values()) {
      if (typeof h.parentSession === 'string' && h.parentSession !== '' && !byId.has(h.parentSession)) orphanIds.add(h.id)
    }
    return { childrenOf, counts, orphanIds }
  }

  function agentState(id) {
    const agent = ctx.agents.get(id)
    if (agent === undefined) return { live: false, running: false }
    const status = agent.status
    return { live: true, running: status !== 'idle' }
  }

  function archivedSet() {
    try {
      return new Set(ctx.workspaceRegistry.archivedSessionIds ?? [])
    } catch {
      return new Set()
    }
  }

  /**
   * 線上解除歸檔（archiveSession 的對稱反操作）。
   *
   * registry 沒有公開的 unarchive API，但其內部狀態機與歸檔同源：
   * enqueueOperation（序列佇列）→ requireState → setState（寫 global 儲存）。
   * setState 寫入磁碟觸發 domain/changed(workspace)，apiproxy 檢測到
   * archivedSessionIds 變化後向所有使用者端廣播 host/archived-sessions-changed，
   * 側邊欄原分組即時恢復顯示——無需自建任何通知管道。
   *
   * 這些是內部方法而非公開契約：能力探測失敗（未來版本改名/收窄）時拋
   * 501 UNSUPPORTED，由使用者端回退到「停止 DSH 後執行 tools/unhide.mjs」。
   */
  function registryCanUnarchive() {
    const registry = ctx.workspaceRegistry
    return (
      typeof registry?.unarchiveSession === 'function' ||
      (typeof registry?.enqueueOperation === 'function' &&
        typeof registry?.requireState === 'function' &&
        typeof registry?.setState === 'function')
    )
  }

  async function unarchiveSession(id) {
    const registry = ctx.workspaceRegistry
    if (!registryCanUnarchive()) {
      throw httpError(501, 'UNSUPPORTED', '目前 DSH 的 workspaceRegistry 不支援線上解除歸檔；請停止 DSH 後執行 tools/unhide.mjs')
    }
    const wasArchived = archivedSet().has(id)
    if (typeof registry.unarchiveSession === 'function') {
      // 新版 DSH：走公開的 unarchiveSession，內部自帶序列佇列 + 寫入磁碟 + 廣播，
      // 與歸檔完全對稱。
      await registry.unarchiveSession(id)
    } else {
      // 舊版 DSH 回退：手動走內部狀態機（與 archiveSession 同源），保持原相容性。
      await registry.enqueueOperation(async () => {
        const state = registry.requireState()
        if (!Array.isArray(state.archivedSessionIds) || !state.archivedSessionIds.includes(id)) return false
        await registry.setState({
          ...state,
          archivedSessionIds: state.archivedSessionIds.filter((x) => x !== id),
        })
        return true
      })
    }
    return wasArchived && !archivedSet().has(id)
  }

  /**
   * 刪除/清空後的歸檔 ghost 清理（best-effort）。
   *
   * delete 會先 archiveSession 再移盤：id 因此留在 workspace.json 的
   * global.archivedSessionIds 裡。磁碟工作階段已不存在時，官方歸檔計數仍會虛高。
   * 這裡在檔案操作成功後批次摘掉這些 id；舊版無內部狀態機時靜默跳過，
   * 清理失敗也不回復已完成的刪除/清空。
   */
  async function forgetArchivedSessions(ids) {
    const wanted = [...new Set((ids ?? []).filter((id) => typeof id === 'string' && id))]
    if (wanted.length === 0 || !registryCanUnarchive()) return 0
    const registry = ctx.workspaceRegistry
    const drop = new Set(wanted)
    try {
      return await registry.enqueueOperation(async () => {
        const state = registry.requireState()
        if (!Array.isArray(state.archivedSessionIds) || state.archivedSessionIds.length === 0) return 0
        const next = state.archivedSessionIds.filter((id) => !drop.has(id))
        const removed = state.archivedSessionIds.length - next.length
        if (removed === 0) return 0
        await registry.setState({
          ...state,
          archivedSessionIds: next,
        })
        return removed
      })
    } catch {
      return 0
    }
  }

  /**
   * 清掉「歸檔集裡有、磁碟清單裡沒有」的歷史 ghost。
   * 只在宿主重啟（外掛重新掛載）時呼叫：此刻所有使用者端都會用全新基線重建
   * list store，已刪工作階段的行不復存在，摘除歸檔 id 不會復活任何東西。
   * 執行期間絕不呼叫——長連使用者端的 store 可能還持有已刪工作階段的殘留行，
   * 摘除歸檔會把它們顯示回側邊欄。
   * live 工作階段除外（boot 時設定啟動的 agent 已 resume，但它們都在盤上，
   * 不會命中 ghost 條件；保留檢查作縱深防禦）。
   */
  async function reconcileArchivedGhosts() {
    if (!registryCanUnarchive()) return 0
    const archived = [...archivedSet()]
    if (archived.length === 0) return 0
    const { byId } = await inventory()
    const ghosts = archived.filter((id) => !byId.has(id) && !agentState(id).live)
    if (ghosts.length === 0) return 0
    const forgotten = await forgetArchivedSessions(ghosts)
    if (forgotten > 0) await audit('reconcile-archived-ghosts', { count: forgotten, ids: ghosts.slice(0, 20) })
    return forgotten
  }

  /** 標題批次摺疊（sessionQuery 可選；失敗逐項回退）。 */
  async function titlesFor(ids) {
    const query = ctx.get('sessionQuery')
    if (query === undefined || ids.length === 0) return new Map()
    try {
      const results = await query.readTitleSnapshots(ids)
      const map = new Map()
      for (const r of results) {
        if (r?.status !== 'fulfilled' || r.value?.title === undefined) continue
        // readTitleSnapshots 的 title 是 SessionTitleSnapshot 物件（含 messageSeqs/
        // source/eventSeq/updatedAt），不是字串——必須解包出 .title 文字，
        // 否則物件流到使用者端會被當 React 子節點渲染（Minified error #31）。
        const snap = r.value.title
        const text = typeof snap === 'string' ? snap : typeof snap?.title === 'string' ? snap.title : null
        if (text !== null) map.set(r.value.session.id, text)
      }
      return map
    } catch {
      return new Map()
    }
  }

  /**
   * 零 I/O 標題：sessionProjectionCache 的 title 投影行——與側邊欄 session.list
   * 同源（開啟頁面即預熱），冷工作階段首次載入不再逐個 zstd 解壓整個日誌
   * （readTitleSnapshots 的 readColdSessionLog 路徑；幾百個工作階段時秒級）。
   * 快取行可能略舊但絕不會串工作階段（identity 以 createdAt/cwd/inheritedEventCount
   * 見證，不匹配即拒）；seeded 工作階段按官方 apiproxy 同款規則走 predecessor 探測。
   * miss / 服務缺失 / 舊版 API 不符時返回 undefined，由呼叫方回退解壓路徑。
   * 僅用於冷工作階段：live 工作階段的標題在記憶體裡本就新鮮且免費（readTitleSnapshots
   * 對 live 走 sourceLive，無解壓），避免吃到落後的檢查點。
   */
  function cachedTitleFor(header) {
    const cache = ctx.get('sessionProjectionCache')
    if (cache === undefined || typeof cache?.cachedSnapshot !== 'function') return { title: undefined, via: 'no-service' }
    // 舊格式（v0）工作階段的持久化 header 不帶 isSeeded 欄位（undefined），而投影
    // 快取的 identity 匹配只對儲存側做 `?? false` 預設——期望側是 undefined 時
    // lifecycle 永遠不等，snapshot/predecessor 雙雙落空（實測 predecessor 0 命中，
    // 每次重啟首次載入退回全量解壓）。這裡把 identity 輸入歸一為 false。
    const meta = header.isSeeded === undefined ? { ...header, isSeeded: false } : header
    try {
      const block = meta.isSeeded
        ? undefined
        : cache.cachedSnapshot(meta, 0, ['title'])
      if (block !== undefined && typeof block.values?.title === 'string') return { title: block.values.title, via: 'snapshot' }
      if (typeof cache.cachedPredecessorTitle === 'function') {
        const pred = cache.cachedPredecessorTitle(meta, 0)
        if (pred !== undefined && typeof pred.values?.title === 'string') return { title: pred.values.title, via: 'predecessor' }
      }
      return { title: undefined, via: 'miss' }
    } catch (error) {
      return { title: undefined, via: `error:${String(error?.message ?? error).slice(0, 60)}` }
    }
  }

  /**
   * 記錄快取：id → { key, title, sizeBytes, mtimeMs }。
   * key = 日誌檔案 `mtime:size`——標題摺疊需要 zstd 解壓整個日誌（44 個工作階段
   * 約 0.7s），但內容只有追加一種變化方式，檔案 mtime+size 不變即可沿用。
   * live 工作階段不快取（記憶體態可能領先於磁碟）。
   */
  const recordCache = new Map()

  /**
   * 階段 1：逐工作階段預檢（並行，純 stat 無解壓）。
   * locate → stat 日誌檔案 → mtime 快取命中判定。返回 prep 陣列供後續階段
   * 與 buildRecord 沿用（不重複 stat）。
   *
   * locate() 返回的是「目前代」檔案名（如 session.v3.jsonl.zstd）——這是
   * 追加寫入的目標路徑。尚未遷移的舊格式工作階段磁碟上只有舊代檔案
   * （version 0 保留原名 session.jsonl.zstd），對它們 stat locate 路徑必然
   * ENOENT；若就此放棄，mtime 快取永遠無法為這些工作階段升溫（每次全量重算，
   * 舊格式存量越多越慢——v0.5.1 之前 8s 穩態的元兇之一）。這裡在 ENOENT
   * 時回退：readdir 工作階段目錄，選版本號最高的那代日誌檔案作為快取鍵源。
   */
  const GEN_RE = /^session(?:\.v(\d+))?\.jsonl(?:\.zstd)?$/
  async function locateLogFile(dir, locatedPath) {
    try {
      await stat(locatedPath)
      return locatedPath
    } catch {
      /* 目前代檔案不存在：掃描目錄找實際存在的最高代 */
    }
    try {
      const entries = await readdir(dir, { withFileTypes: true })
      let best = null
      let bestVer = -1
      for (const e of entries) {
        if (!e.isFile()) continue
        const m = GEN_RE.exec(e.name)
        if (m === null) continue
        const ver = m[1] === undefined ? 0 : Number(m[1])
        if (ver > bestVer) {
          bestVer = ver
          best = join(dir, e.name)
        }
      }
      return best
    } catch {
      return null
    }
  }

  async function prepRecords(ids, byId) {
    return (
      await Promise.all(
        ids.map(async (id) => {
          const header = byId.get(id)
          if (header === undefined) return null
          const location = ctx.sessionPersistence.locate(header)
          const dir = location && typeof location.path === 'string' ? dirname(location.path) : null
          let key = null
          // 日誌檔案 mtime：工作階段「最近活動」的來源（見 buildRecord 註釋）
          let logMtimeMs = null
          if (dir !== null) {
            const logFile = await locateLogFile(dir, location.path)
            if (logFile !== null) {
              try {
                const st = await stat(logFile)
                key = `${st.mtimeMs}:${st.size}`
                logMtimeMs = st.mtimeMs
              } catch {
                key = null
                logMtimeMs = null
              }
            }
          }
          const agent = agentState(id)
          const cached = recordCache.get(id)
          // live 工作階段不快取（記憶體態可能領先於磁碟）；日誌 mtime+size 不變即可沿用
          const hit = !agent.live && key !== null && cached !== undefined && cached.key === key
          return { id, header, dir, key, logMtimeMs, agent, cached, hit }
        }),
      )
    ).filter((p) => p !== null)
  }

  /**
   * 階段 2：標題批次解析（僅對階段 1 的快取未命中者）。
   *
   * 關鍵效能約束：readTitleSnapshots 每次呼叫內部都會重掃整個持久化清單
   * （listPersisted），逐工作階段單呼叫是準平方級——520 個工作階段實測 60s 都跑不完
   * （v0.5.0 的教訓）。miss 必須合併成一次批次呼叫，其內部自帶
   * persistedReadConcurrency 併發池解壓。投影快取命中（側邊欄 session.list
   * 同源，開啟頁面即預熱）則完全繞開解壓路徑；recordCache 命中者標題隨
   * 快取行返回，無需解析。live 工作階段不經投影快取（記憶體標題更新鮮），歸入
   * miss 批——批次呼叫對 live 走 sourceLive 記憶體快照，無解壓成本。
   *
   * @returns {{titles: Map<string, string|null>, stats: object}} id → 標題文字 + 來源統計
   */
  async function resolveTitles(preps) {
    const titles = new Map()
    const misses = []
    const stats = { recordHits: 0, snapshot: 0, predecessor: 0, miss: 0, noService: 0, errors: {} }
    // 根因驗證欄位：持久化 header 裡 isSeeded 缺失（undefined）的工作階段數——
    // 這正是投影快取 identity 匹配對舊格式工作階段全部落空的前提（見 cachedTitleFor）。
    stats.headerNoIsSeeded = 0
    for (const p of preps) {
      if (p.header.isSeeded === undefined) stats.headerNoIsSeeded += 1
      if (p.hit) {
        stats.recordHits += 1
        continue
      }
      const { title, via } = p.agent.live ? { title: undefined, via: 'live' } : cachedTitleFor(p.header)
      if (typeof title === 'string') {
        titles.set(p.id, title)
        if (via === 'snapshot') stats.snapshot += 1
        else if (via === 'predecessor') stats.predecessor += 1
        continue
      }
      if (via === 'no-service') stats.noService += 1
      else if (via === 'miss') stats.miss += 1
      else if (via.startsWith('error:')) stats.errors[via] = (stats.errors[via] ?? 0) + 1
      misses.push(p)
    }
    if (misses.length > 0) {
      const folded = await titlesFor(misses.map((p) => p.id))
      for (const p of misses) {
        const text = folded.get(p.id)
        titles.set(p.id, typeof text === 'string' ? text : null)
      }
    }
    stats.batched = misses.length
    return { titles, stats }
  }

  /**
   * 階段 3：單個工作階段記錄產出（list/preview/list-stream 共用）。
   * prep（階段 1）+ titles（階段 2）已就緒，這裡只補體積/mtime 並組裝。
   *
   * mtimeMs（「最近活動」）取日誌檔案的 mtime，不取目錄 mtime：目錄 mtime 只在
   * 其中新增/刪除檔案時才變，而日誌是原地追加、session.lock 是常駐的 flock
   * 租約檔案（釋放時不刪）——長期使用的工作階段其目錄 mtime 會一直停在首次開啟
   * 時，按它排序和「30 天未動」篩選會把活躍工作階段當成陳舊工作階段（實測 7 個工作階段裡
   * 4 個的日誌已比目錄新）。日誌的 stat 階段 1 已做過（快取鍵），這裡零額外
   * I/O；找不到日誌檔案時才回退目錄 mtime。
   */
  async function buildRecord(p, archived, titles, lineage) {
    let title
    let sizeBytes
    let mtimeMs
    if (p.hit) {
      title = p.cached.title
      sizeBytes = p.cached.sizeBytes
      mtimeMs = p.cached.mtimeMs
    } else {
      const text = titles.get(p.id)
      title = typeof text === 'string' ? text : null
      sizeBytes = p.dir ? await dirSize(p.dir) : 0
      mtimeMs = typeof p.logMtimeMs === 'number' ? p.logMtimeMs : p.dir ? await dirMtime(p.dir) : 0
      if (p.key !== null) recordCache.set(p.id, { key: p.key, title, sizeBytes, mtimeMs })
      else recordCache.delete(p.id)
    }
    return {
      id: p.id,
      cwd: p.header.cwd ?? null,
      createdAt: p.header.createdAt ?? null,
      origin: p.header.origin ?? null,
      delegationDepth: p.header.delegationDepth ?? 0,
      parentSession: p.header.parentSession ?? null,
      // 後代子代理數（含傳遞）：UI 據此提示「刪除將連帶 N 個子代理工作階段」
      subagents: lineage?.counts.get(p.id) ?? 0,
      // 父工作階段已不在磁碟：歷史刪除留下的孤兒（issue #5），UI 供篩選清理
      orphan: lineage?.orphanIds.has(p.id) ?? false,
      title,
      archived: archived.has(p.id),
      live: p.agent.live,
      running: p.agent.running,
      sizeBytes,
      mtimeMs,
    }
  }

  /**
   * 併發池：limit 個 worker 搶佔 prep 佇列，每個記錄算完立即回撥 onRecord。
   * 串流路由據此逐個推送；sessionRecords 據此收集後統一排序。
   */
  async function eachRecord(preps, archived, titles, limit, onRecord, lineage) {
    let index = 0
    const worker = async () => {
      while (index < preps.length) {
        const prep = preps[index++]
        await onRecord(await buildRecord(prep, archived, titles, lineage))
      }
    }
    const width = Math.max(1, Math.min(limit, preps.length))
    await Promise.all(Array.from({ length: width }, () => worker()))
  }

  /** 工作階段記錄（list/preview 共用）：磁碟 + 歸檔 + agent 狀態 + 佔用，mtime 降序。 */
  async function sessionRecords(ids) {
    const { byId } = await inventory()
    const archived = archivedSet()
    const lineage = lineageOf(byId)
    const target = (ids ?? [...byId.keys()]).filter((id) => byId.has(id))
    const preps = await prepRecords(target, byId)
    const { titles } = await resolveTitles(preps)
    const records = []
    await eachRecord(preps, archived, titles, 16, (record) => {
      records.push(record)
    }, lineage)
    records.sort((a, b) => b.mtimeMs - a.mtimeMs)
    return records
  }

  // -------------------------------------------------------------------------
  // 刪除 / 還原 / 清空
  // -------------------------------------------------------------------------

  /**
   * 單工作階段入資源回收筒流水線（根工作階段與連帶子工作階段共用；步驟與不變式見檔案頭）。
   * cascadeOf：本次刪除由哪個根工作階段觸發（根自身為 null）——寫入資源回收筒
   * meta.json 與審計行，restore 據此把同批入站的子工作階段一併帶回去。
   * title 由呼叫方預算好傳入（連帶時一次 titlesFor 批次覆蓋全部後代，
   * 避免逐個單呼叫的平方級陷阱，見 resolveTitles 註釋）。
   */
  async function trashOne(id, header, { cascadeOf = null, title = null } = {}) {
    // 項目名在動手之前算好並驗證：id 經轉義後若仍越界（極端長 id 轉義膨脹），
    // 直接拒絕刪除——絕不製造「已歸檔但沒刪成」的中間態或不可還原的資源回收筒項目。
    const entry = `${entryStamp()}-${encodeEntrySegment(id)}`
    if (!ENTRY_RE.test(entry)) {
      throw httpError(400, 'INVALID_ID', '工作階段 id 轉義後項目名過長，無法安全移入資源回收筒')
    }

    // 歸檔必須在檔案移動之前：官方 sessionKnown 檢查 live 或仍在持久化清單。
    // 已歸檔是冪等 no-op；呼叫方保證此刻工作階段一定 known（剛在清單裡找到）。
    try {
      await ctx.workspaceRegistry.archiveSession(id)
    } catch (error) {
      throw httpError(500, 'ARCHIVE_FAILED', `歸檔失敗：${error?.message ?? error}`)
    }

    const location = ctx.sessionPersistence.locate(header)
    if (!location || typeof location.path !== 'string') {
      throw httpError(500, 'UNSUPPORTED', '目前持久化後端無法定位工作階段目錄')
    }
    const dir = dirname(location.path)
    if ((await stat(dir).catch(() => undefined)) === undefined) {
      // 目錄已不存在（例如此前刪了一半）：歸檔已完成，直接視為成功。
      const keptHidden = archivedSet().has(id)
      await audit('delete', { id, note: 'dir-missing', keptHidden, ...(cascadeOf ? { cascadeOf } : {}) })
      // 通知所有使用者端從工作階段清單 store 裡移除該行（typert emit 廣播；
      // mock/舊版 ctx 無 emit 時靜默跳過）。
      ctx.emit?.('api-session/removed', id)
      return { id, ok: true, note: 'dir-missing', keptHidden }
    }
    const sizeBytes = await dirSize(dir)

    const root = await trashRoot()
    const entryDir = join(root, entry)
    const dataDir = join(entryDir, 'data')
    await mkdir(entryDir, { recursive: true })
    try {
      await rename(dir, dataDir)
    } catch (error) {
      await rm(entryDir, { recursive: true, force: true }).catch(() => {})
      throw httpError(500, 'MOVE_FAILED', `移入資源回收筒失敗：${error?.message ?? error}`)
    }
    await writeFile(
      join(entryDir, 'meta.json'),
      JSON.stringify(
        {
          id,
          title,
          cwd: header.cwd ?? null,
          // 血緣隨工作階段入站（issue #5）：cascadeOf 標記本項目由哪次連帶刪除帶入，
          // restore 據此連帶還原；parentSession/origin 供資源回收筒 UI 標記子代理項目。
          ...(cascadeOf ? { cascadeOf } : {}),
          ...(header.parentSession === undefined ? {} : { parentSession: header.parentSession }),
          ...(header.origin === undefined ? {} : { origin: header.origin }),
          trashedAt: new Date().toISOString(),
          sizeBytes,
          plugin: 'dsh-session-delete',
          version: 1,
        },
        null,
        2,
      ),
    )
    // 檔案已離盤。歸檔 id 保留不摘（見檔案頭刪除流水線第 5 步）：摘除會廣播
    // archived-sessions-changed，把已連線使用者端 list store 裡的殘留行（冷工作階段）
    // 或宿主記憶體裡的活工作階段（live）重新顯示回側邊欄。ghost 待宿主重啟時由
    // reconcileArchivedGhosts 統一清理。
    const keptHidden = archivedSet().has(id)
    await audit('delete', { id, entry, keptHidden, ...(cascadeOf ? { cascadeOf } : {}) })
    // 關鍵修復：顯式廣播 api-session/removed，讓 typert 協議把「工作階段已刪除」
    // 推給所有使用者端，使用者端據此把殘留行從 list store 裡剪掉——沒有這一步，
    // 冷工作階段被刪後宿主不發任何幀，行會一直留在側邊欄（點開即 session/not-found）。
    // mock/舊版 ctx 無 emit 時靜默跳過（?. 防禦）。
    ctx.emit?.('api-session/removed', id)
    recordCache.delete(id)
    return { id, ok: true, entry, keptHidden }
  }

  /**
   * 刪除工作階段（issue #5 起預設連帶）：除根工作階段本身外，以 parentSession 鏈
   * BFS 收集全部後代子代理工作階段，逐個走同一條 trashOne 流水線移入資源回收筒。
   * 執行中的後代跳過（不阻塞整批）並在 cascade.skippedRunning 回報；單個
   * 後代失敗不回復已完成的刪除，記入 cascade.failed。根工作階段自身執行中仍是
   * 硬拒絕（409），與單刪語義一致。cascade: false 時退回舊行為（只刪根）。
   */
  async function deleteSession(id, opts = {}) {
    if (typeof id !== 'string' || !ID_RE.test(id)) throw httpError(400, 'INVALID_ID', '工作階段 id 非法')
    const cascade = opts.cascade !== false
    const { byId } = await inventory()
    const header = byId.get(id)
    if (header === undefined) throw httpError(404, 'NOT_FOUND', `工作階段 ${id} 不存在於磁碟記錄（可能已刪除）`)

    const agent = agentState(id)
    if (agent.running) throw httpError(409, 'RUNNING', '工作階段正在執行（模型或子代理未結束），請稍後再試')

    const descendants = cascade ? descendantsFrom(childrenIndex(byId), id) : []
    const skippedRunning = []
    const doomed = []
    for (const h of descendants) {
      if (agentState(h.id).running) skippedRunning.push(h.id)
      else doomed.push(h)
    }

    // 標題一次批次預解析（根 + 全體後代）：recordCache 命中者免解析；miss
    // 合併成單次 readTitleSnapshots——逐工作階段單呼叫會重掃整個持久化清單，
    // 208 個子工作階段就是 208 次全表掃（0.5.0 已證實的平方級陷阱）。
    const titleById = new Map()
    const missIds = [id, ...doomed.map((h) => h.id)].filter((x) => typeof recordCache.get(x)?.title !== 'string')
    if (missIds.length > 0) {
      const folded = await titlesFor(missIds)
      for (const x of missIds) titleById.set(x, folded.get(x) ?? null)
    }
    const titleOf = (x) => {
      const cached = recordCache.get(x)?.title
      return typeof cached === 'string' ? cached : titleById.get(x) ?? null
    }

    const result = await trashOne(id, header, { title: titleOf(id) })
    const deleted = []
    const failed = []
    for (const h of doomed) {
      try {
        const r = await trashOne(h.id, h, { cascadeOf: id, title: titleOf(h.id) })
        deleted.push({ id: h.id, entry: r.entry ?? null })
      } catch (error) {
        failed.push({ id: h.id, message: String(error?.message ?? error) })
      }
    }
    if (deleted.length > 0 || skippedRunning.length > 0) {
      // 連帶彙總行（每個子工作階段仍有各自的 delete 審計行，帶 cascadeOf 可查）
      await audit('delete-cascade', { root: id, deleted: deleted.map((d) => d.id), skippedRunning })
    }
    return { ...result, cascade: { deleted, skippedRunning, failed } }
  }

  async function listTrash() {
    const root = await trashRoot()
    let entries
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch {
      return []
    }
    const items = []
    for (const entry of entries) {
      if (!entry.isDirectory() || !ENTRY_RE.test(entry.name)) continue
      const entryDir = join(root, entry.name)
      let meta
      try {
        meta = JSON.parse(await readFile(join(entryDir, 'meta.json'), 'utf8'))
      } catch {
        meta = null
      }
      items.push({
        entry: entry.name,
        // 真實 id 以 meta.json 為準（原始未轉義）；meta 缺失/損壞時的保底展示
        // 保留項目名裡轉義後的片段（~XXXX 原樣），僅影響顯示不影響定址。
        id: typeof meta?.id === 'string' ? meta.id : entry.name.replace(/^\d+-/, ''),
        title: typeof meta?.title === 'string' && meta.title ? meta.title : null,
        cwd: typeof meta?.cwd === 'string' ? meta.cwd : null,
        // 血緣標記（issue #5）：cascadeOf = 隨哪個主工作階段一併入站；origin 標記
        // 子代理項目。舊項目無這些欄位 → null，使用者端不顯示標記。
        cascadeOf: typeof meta?.cascadeOf === 'string' ? meta.cascadeOf : null,
        origin: typeof meta?.origin === 'string' ? meta.origin : null,
        trashedAt: typeof meta?.trashedAt === 'string' ? meta.trashedAt : null,
        sizeBytes: await dirSize(join(entryDir, 'data')),
      })
    }
    items.sort((a, b) => String(b.trashedAt ?? '').localeCompare(String(a.trashedAt ?? '')))
    return items
  }

  /**
   * 驗證並解析資源回收筒項目路徑（restore/purge 共用的唯一入口）。
   * 除 ENTRY_RE 外還顯式拒絕 `.`/`..`（該正則允許它們，join 後會逃出資源回收筒）
   * 和保留名 audit.log，並要求目標真實存在且是目錄——防止把審計日誌當項目刪除。
   */
  async function resolveTrashEntryDir(entry) {
    if (
      typeof entry !== 'string' ||
      !ENTRY_RE.test(entry) ||
      entry === '.' ||
      entry === '..' ||
      entry === AUDIT_LOG
    ) {
      throw httpError(400, 'INVALID_ENTRY', '資源回收筒項目名非法')
    }
    const dir = join(await trashRoot(), entry)
    const st = await stat(dir).catch(() => undefined)
    if (st === undefined) throw httpError(404, 'NOT_FOUND', '資源回收筒項目不存在')
    if (!st.isDirectory()) throw httpError(400, 'NOT_ENTRY', '資源回收筒項目必須是目錄')
    return dir
  }

  /** 還原單個資源回收筒項目：檔案歸位 + 自動解檔 + api-session/added 廣播。 */
  async function restoreOne(entry) {
    const entryDir = await resolveTrashEntryDir(entry)
    const dataDir = join(entryDir, 'data')
    if ((await stat(dataDir).catch(() => undefined)) === undefined) {
      throw httpError(404, 'NOT_FOUND', '資源回收筒項目不存在')
    }
    let meta
    try {
      meta = JSON.parse(await readFile(join(entryDir, 'meta.json'), 'utf8'))
    } catch {
      throw httpError(500, 'NO_META', '資源回收筒項目缺少 meta.json，無法還原')
    }
    // meta.json 是磁碟檔案，可能被篡改；id 過白名單後再交給 locate（縱深防禦）。
    // 工作階段 id 一律取自 meta.json，絕不從項目名反解——項目名是 encodeEntrySegment
    // 的轉義產物（`~XXXX`），僅作定址（issue #3 修復約定，勿改成反解項目名）。
    if (typeof meta?.id !== 'string' || !ID_RE.test(meta.id)) {
      throw httpError(500, 'BAD_META', '資源回收筒項目 meta.json 中的工作階段 id 非法')
    }
    const location = ctx.sessionPersistence.locate({ id: meta.id, cwd: typeof meta.cwd === 'string' ? meta.cwd : undefined })
    if (!location || typeof location.path !== 'string') {
      throw httpError(500, 'UNSUPPORTED', '目前持久化後端無法定位還原目標')
    }
    const targetDir = dirname(location.path)
    if ((await stat(targetDir).catch(() => undefined)) !== undefined) {
      throw httpError(409, 'EXISTS', '目標位置已存在同名工作階段目錄，未還原')
    }
    await mkdir(dirname(targetDir), { recursive: true })
    await rename(dataDir, targetDir)
    await rm(entryDir, { recursive: true, force: true }).catch(() => {})
    // 檔案已歸位，緊接著線上解除歸檔：工作階段直接回到側邊欄原分組，一步到位。
    // 舊版 DSH（無內部狀態機）保持舊行為：檔案還原、歸檔態保留，由使用者端
    // 提示離線 unhide 步驟——檔案操作永遠不因解檔失敗而回復。
    let stillArchived = archivedSet().has(meta.id)
    if (stillArchived) {
      try {
        await unarchiveSession(meta.id)
      } catch {
        /* UNSUPPORTED（舊版）或內部失敗：歸檔態保留，走提示路徑 */
      }
      stillArchived = archivedSet().has(meta.id)
    }
    await audit('restore', { id: meta.id, entry, unarchived: !stillArchived })
    // 刪除時已透過 api-session/removed 把該行從使用者端 list store 剪掉，這裡
    // 用最小摘要補回（title 由投影快取/後續 refreshProjections 補齊）。
    try {
      const headers = await listHeaders()
      const header = headers.find((h) => h.id === meta.id)
      if (header !== undefined) {
        ctx.emit('api-session/added', {
          sessionId: meta.id,
          updatedAt: header.createdAt ?? Date.now(),
          agentAvailable: false,
          formatStatus: 'current',
          running: false,
          blank: false,
          ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
          ...(header.origin === undefined ? {} : { origin: header.origin }),
          ...(header.cwd === undefined ? {} : { cwd: header.cwd }),
        })
      }
    } catch {
      /* 使用者端清單補回失敗不影響還原結果 */
    }
    recordCache.delete(meta.id)
    return { id: meta.id, ok: true, stillArchived }
  }

  /**
   * 還原資源回收筒項目（issue #5 起支援連帶）：先還原項目本身，再把資源回收筒裡
   * cascadeOf 指向它的項目——隨它一併刪除的子代理工作階段——逐個帶回來，
   * 與連帶刪除完全對稱：還原主工作階段即整批 undo。單個子項目失敗不回復其餘
   * （項目留在資源回收筒可重試）。舊項目（無 cascadeOf 欄位）行為不變。
   */
  async function restoreSession(entry) {
    const result = await restoreOne(entry)
    const cascadeRestored = []
    const kids = (await listTrash()).filter((i) => i.cascadeOf === result.id)
    for (const kid of kids) {
      try {
        const r = await restoreOne(kid.entry)
        cascadeRestored.push(r.id)
      } catch {
        /* 單條失敗不回復整批 */
      }
    }
    if (cascadeRestored.length > 0) {
      await audit('restore-cascade', { root: result.id, restored: cascadeRestored })
    }
    return { ...result, cascadeRestored }
  }

  async function purge(entry, all) {
    const root = await trashRoot()
    if (all) {
      const items = await listTrash()
      for (const item of items) await rm(join(root, item.entry), { recursive: true, force: true })
      // 歸檔 id 保留不摘（同 delete，見檔案頭第 5 步）：執行期間摘除會復活
      // 使用者端殘留行 / 宿主活工作階段；ghost 由宿主重啟時的 reconcile 統一清理。
      // 審計帶上全部被清項目的 id（issue #5 第 3 點：被刪物件必須可追溯）。
      await audit('purge-all', { count: items.length, ids: items.map((i) => i.id) })
      return { ok: true, count: items.length }
    }
    const entryDir = await resolveTrashEntryDir(entry)
    let metaId = null
    try {
      const meta = JSON.parse(await readFile(join(entryDir, 'meta.json'), 'utf8'))
      if (typeof meta?.id === 'string' && ID_RE.test(meta.id)) metaId = meta.id
    } catch {
      /* meta 缺失/損壞時仍允許清空目錄 */
    }
    await rm(entryDir, { recursive: true, force: true })
    // 歸檔 id 保留不摘（同 delete / purge-all）
    await audit('purge', { entry, id: metaId })
    return { ok: true, count: 1 }
  }

  // -------------------------------------------------------------------------
  // HTTP 路由
  // -------------------------------------------------------------------------

  function sendJson(res, status, body) {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(body))
  }

  async function readBody(req) {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const text = Buffer.concat(chunks).toString('utf8')
    if (!text.trim()) return {}
    let data
    try {
      data = JSON.parse(text)
    } catch {
      throw httpError(400, 'INVALID_BODY', '請求內容不是合法 JSON')
    }
    if (typeof data !== 'object' || data === null || Array.isArray(data)) {
      throw httpError(400, 'INVALID_BODY', '請求內容必須是 JSON 物件')
    }
    return data
  }

  /**
   * DSH 官方的請求放行（dsh-client-connection 的 requestRejection）：Host 必須是
   * 迴環名、監聽器繫結的 IP 字面量或 trustedHosts 之一（DNS rebinding 防線——
   * 自訂標頭擋得住跨站表單，擋不住 rebinding：攻擊頁面對自己網域發請求屬於
   * 同源，可帶任意頭），拒絕 sec-fetch-site: cross-site，帶 Origin 時須與 Host
   * 同授權，並要求透過 DSH 的瀏覽器認證。
   *
   * 本服務的精確路由在 webServer 的匹配順序裡優先於官方 /api 字首路由，不經過
   * 官方橋接，所以這道圍欄必須自己呼叫；它沿用 DSH 自己的 trustedHosts 與繫結
   * 位址，區域網 IP 存取與官方 /api 的放行規則完全一致。舊版 DSH 沒有該服務時
   * 返回 undefined 並告警一次，維持「僅自訂標頭」的舊行為；檢查拋錯或返回契約
   * 之外的值時按拒絕處理——這是刪除介面，寧可失敗也不放行。
   *
   * @returns {number|undefined} 拒絕狀態碼（401/403），undefined 表示放行
   */
  let admissionFallbackWarned = false

  /** 放行檢查失敗：細節只進宿主日誌，使用者端只拿到統一的 500。 */
  function admissionFailed(error) {
    try {
      ctx.logger?.warn?.('[session-delete] 請求放行檢查失敗，已拒絕該請求', error)
    } catch {
      /* 日誌失敗不改變「拒絕」的結論 */
    }
    return httpError(500, 'ADMISSION_FAILED', '請求來源驗證失敗，請檢視宿主日誌或重啟 DSH 後重試')
  }

  function requestRejection(req) {
    // Context.get 對未提供的服務返回 undefined（不拋錯）；真拋錯屬於異常，按拒絕處理
    let connection
    try {
      connection = ctx.get('connection')
    } catch (error) {
      throw admissionFailed(error)
    }
    if (typeof connection?.requestRejection !== 'function') {
      // 舊版 DSH：沒有官方放行服務，維持「僅自訂標頭」的舊行為；只提示一次，
      // 免得每個請求都刷一條日誌。日誌自身的失敗不能影響放行。
      if (!admissionFallbackWarned) {
        admissionFallbackWarned = true
        try {
          ctx.logger?.warn?.('[session-delete] 目前 DSH 未提供 connection.requestRejection，路由僅由自訂標頭保護')
        } catch {
          /* ignore */
        }
      }
      return undefined
    }
    try {
      const rejection = connection.requestRejection(req)
      // 契約（ConnectionRequestRejection）只有 401 | 403 | undefined，其餘一律視為檢查失敗
      if (rejection === undefined || rejection === 401 || rejection === 403) return rejection
      throw new Error(`requestRejection 返回了未知值：${String(rejection)}`)
    } catch (error) {
      throw admissionFailed(error)
    }
  }

  function guard(handler) {
    return async (req, res) => {
      try {
        const rejection = requestRejection(req)
        if (rejection !== undefined) {
          throw httpError(
            rejection,
            rejection === 403 ? 'FORBIDDEN' : 'UNAUTHORIZED',
            rejection === 403
              ? '請求未透過 DSH 的 Host/Origin 驗證：請透過 dsh web 列印的位址存取，或將目前存取網域加入 trustedHosts'
              : 'DSH 登入已失效：請重新開啟 dsh web 列印的位址後重試',
          )
        }
        if (req.method !== 'GET' && req.headers[PLUGIN_HEADER] !== 'session-delete') {
          throw httpError(403, 'FORBIDDEN', `缺少 ${PLUGIN_HEADER} 頭`)
        }
        await handler(req, res)
      } catch (error) {
        sendJson(res, error?.statusCode ?? 500, {
          error: { code: error?.code ?? 'INTERNAL', message: String(error?.message ?? error) },
        })
      }
    }
  }

  /** workspaceRegistry.list() 的穩定投影（/list 與 /list-stream 共用；失敗退空）。 */
  async function workspacesView() {
    return Promise.resolve()
      .then(() => ctx.workspaceRegistry.list())
      .then((list) =>
        (list ?? []).map((w) => ({
          workspaceId: String(w.id ?? w.workspaceId ?? ''),
          title: String(w.title ?? ''),
          path: String(w.path ?? ''),
        })),
      )
      .catch(() => [])
  }

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/list`,
      handler: guard(async (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { error: { code: 'METHOD', message: 'GET only' } })
        // 執行期間不做 ghost reconcile（見 reconcileArchivedGhosts 註釋）。
        const [sessions, workspaces] = await Promise.all([sessionRecords(), workspacesView()])
        sendJson(res, 200, {
          ok: true,
          sessions,
          workspaces,
          archivedCount: sessions.filter((s) => s.archived).length,
          unarchiveSupported: registryCanUnarchive(),
        })
      }),
    }),
  )

  /**
   * 串流全量清單（NDJSON，逐行 JSON 物件 + '\n'）：
   *   { type: 'meta', total, workspaces, unarchiveSupported }   首行，總數即時可知
   *   { type: 'session', session }                              每算完一個工作階段推一行
   *   { type: 'error', message }                                中途失敗（此後仍發 done 收尾）
   *   { type: 'done' }                                          結束標記
   * 與一次性 /list 內容同源（buildRecord）；排序交給使用者端（mtimeMs 降序），
   * 服務端串流期間無序產出。工作階段多時（標題摺疊要 zstd 解壓整個日誌）一次性
   * /list 首次可達數秒，本路由讓使用者端從第一行起就顯示「已載入 N / M」。
   * GET 免自訂標頭（與其它 GET 一致）；行很小（~200B），無需背壓處理。
   */
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/list-stream`,
      handler: guard(async (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { error: { code: 'METHOD', message: 'GET only' } })
        const t0 = Date.now()
        const { byId } = await inventory()
        const archived = archivedSet()
        const ids = [...byId.keys()]
        const tInv = Date.now()
        res.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-store',
        })
        const write = (obj) => {
          if (!res.writableEnded) res.write(`${JSON.stringify(obj)}\n`)
        }
        // meta 先行：total 來自 inventory（磁碟清單，快），進度分母即時可知
        write({ type: 'meta', total: ids.length, workspaces: await workspacesView(), unarchiveSupported: registryCanUnarchive() })
        // 階段 1/2：stat 預檢 + 標題批次解析（投影快取命中為主，miss 合批一次
        // 解壓——見 resolveTitles 註釋）。此階段行尚未流出；快取全熱時毫秒級，
        // 冷快取全程解壓時進度停在 0/N（一次性代價，側邊欄預熱後不再出現）。
        let preps = []
        let titles = new Map()
        let titleStats = {}
        try {
          const tPrep = Date.now()
          preps = await prepRecords(ids, byId)
          const tTitle = Date.now()
          const resolved = await resolveTitles(preps)
          titles = resolved.titles
          titleStats = resolved.stats
          titleStats.prepMs = tTitle - tPrep
          titleStats.titleMs = Date.now() - tTitle
        } catch (error) {
          write({ type: 'error', message: String(error?.message ?? error) })
        }
        // 階段 3：行快速流出（recordCache 命中者純組裝，miss 者補 dirSize）。
        // lineage 一併帶入：行帶上 subagents 計數與 orphan 標記（issue #5）。
        const tRows = Date.now()
        const lineage = lineageOf(byId)
        try {
          await eachRecord(preps, archived, titles, 16, (record) => write({ type: 'session', session: record }), lineage)
        } catch (error) {
          write({ type: 'error', message: String(error?.message ?? error) })
        }
        // done 行附帶階段耗時與標題來源統計（診斷效能用，使用者端可忽略）
        write({
          type: 'done',
          stats: {
            total: ids.length,
            inventoryMs: tInv - t0,
            rowMs: Date.now() - tRows,
            ...titleStats,
          },
        })
        res.end()
      }),
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/preview`,
      handler: guard(async (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { error: { code: 'METHOD', message: 'GET only' } })
        const id = new URL(req.url ?? '/', 'http://localhost').searchParams.get('id') ?? ''
        if (!ID_RE.test(id)) return sendJson(res, 400, { error: { code: 'INVALID_ID', message: '工作階段 id 非法' } })
        const [record] = await sessionRecords([id])
        if (record === undefined) {
          return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `工作階段 ${id} 不存在於磁碟記錄` } })
        }
        // 連帶預覽（issue #5）：該工作階段的全體後代 id——UI 刪除前據此提示
        // 「將連帶刪除 N 個子代理工作階段」。執行中的後代同樣列出，由刪除時跳過。
        const { byId } = await inventory()
        const descendants = descendantsFrom(childrenIndex(byId), id).map((h) => h.id)
        sendJson(res, 200, { ok: true, session: record, descendants })
      }),
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/delete`,
      handler: guard(async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { error: { code: 'METHOD', message: 'POST only' } })
        const body = await readBody(req)
        const result = await deleteSession(body.id, { cascade: body.cascade })
        sendJson(res, 200, { ok: true, ...result })
      }),
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/trash`,
      handler: guard(async (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { error: { code: 'METHOD', message: 'GET only' } })
        sendJson(res, 200, { ok: true, items: await listTrash() })
      }),
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/restore`,
      handler: guard(async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { error: { code: 'METHOD', message: 'POST only' } })
        const body = await readBody(req)
        const result = await restoreSession(body.entry)
        sendJson(res, 200, { ok: true, ...result })
      }),
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/unarchive`,
      handler: guard(async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { error: { code: 'METHOD', message: 'POST only' } })
        const body = await readBody(req)
        if (typeof body.id !== 'string' || !ID_RE.test(body.id)) {
          throw httpError(400, 'INVALID_ID', '工作階段 id 非法')
        }
        const changed = await unarchiveSession(body.id)
        if (changed) await audit('unarchive', { id: body.id })
        sendJson(res, 200, { ok: true, id: body.id, changed })
      }),
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: `${PREFIX}/purge`,
      handler: guard(async (req, res) => {
        if (req.method !== 'POST') return sendJson(res, 405, { error: { code: 'METHOD', message: 'POST only' } })
        const body = await readBody(req)
        const result = await purge(body.entry, body.all === true)
        sendJson(res, 200, { ok: true, ...result })
      }),
    }),
  )

  // -------------------------------------------------------------------------
  // /cleanup 支撐：列出「未綁定且可安全級聯入站」的根候選（純 VPS 部署專用；
  // 篩選血緣/執行閘在 src/unbound.js 純函式，這裡只補標題與體積）。
  // -------------------------------------------------------------------------
  async function listUnboundSessions(boundIds) {
    const { headers, byId } = await inventory()
    const picked = selectUnboundCandidates(headers, boundIds, (id) => agentState(id).running)
    const titles = await titlesFor(picked.map((p) => p.id))
    const items = []
    for (const p of picked) {
      let bytes = 0
      for (const memberId of p.memberIds) {
        const header = byId.get(memberId)
        if (header === undefined) continue
        try {
          const location = ctx.sessionPersistence.locate(header)
          if (location && typeof location.path === 'string') bytes += await dirSize(resolve(dirname(location.path)))
        } catch {
          /* 體積估算失敗不阻斷清理 */
        }
      }
      items.push({
        id: p.id,
        title: titles.get(p.id) ?? null,
        createdAt: p.createdAt ?? null,
        memberCount: p.memberIds.length,
        childCount: p.childCount,
        sizeBytes: bytes,
      })
    }
    return {
      items,
      totalCount: items.reduce((n, i) => n + i.memberCount, 0),
      totalBytes: items.reduce((n, i) => n + i.sizeBytes, 0),
    }
  }

  // -------------------------------------------------------------------------
  // Telegram 橋接（選配）：同 profile 掛了 @soffits/dsh-telegram-bot 時，
  // 往 bot 的指令表加 /trash /restore /purge（src/telegram.js）。
  // 沿用 bot 自己的雙軌慣例：新宿主走 ctx.inject（服務何時就緒何時掛），
  // 舊宿主回退 ctx.get + effect（apply 時已就緒才掛）。
  // -------------------------------------------------------------------------
  let telegramTopicsLive = null
  const telegramOps = { deleteSession, listTrash, restoreSession, purge }
  if (telegramCommands.includes('cleanup')) telegramOps.listUnbound = listUnboundSessions
  if (typeof ctx.inject === 'function') {
    ctx.inject(['telegramTopics'], (scoped) => {
      telegramTopicsLive = scoped.telegramTopics
      registerTelegramBridge({ telegramTopics: scoped.telegramTopics, ops: telegramOps, enabled: telegramCommands })
    })
  } else {
    const telegramTopics = ctx.get('telegramTopics')
    if (typeof telegramTopics?.extend === 'function') {
      telegramTopicsLive = telegramTopics
      ctx.effect(() => registerTelegramBridge({ telegramTopics, ops: telegramOps, enabled: telegramCommands }))
    }
  }

  // -------------------------------------------------------------------------
  // 自動收荒（config.telegram.autoCleanupDays = N 時啟用，預設 off）：
  // 每 6 小時 tick 一次——「未綁定且連續失綁滿 N 天」的存檔自動進回收筒
  // （L2 定时器再过 14 天才真刪；計時狀態存 trash/sessions/auto-unbound.json）。
  // 誤刪主題的領回窗完整保留：計時隨候選身份作廢，綁回 /sessions 即續命。
  // -------------------------------------------------------------------------
  const autoCleanupDays = Number(telegramConfig.autoCleanupDays)
  if (Number.isFinite(autoCleanupDays) && autoCleanupDays > 0) {
    ctx.effect(() => {
      let busy = false
      const tick = async () => {
        if (busy) return
        busy = true
        try {
          const home = await dshHome()
          // 嚴格宿主的 ctx.get 對未宣告服務會拋——橋接 inject 就緒的引用優先，
          // ctx.get 只做 best-effort 兜底。
          let tt = typeof telegramTopicsLive?.topics === 'function' ? telegramTopicsLive : null
          if (tt === null) {
            try {
              const got = ctx.get('telegramTopics')
              if (typeof got?.topics === 'function') tt = got
            } catch {
              /* 未宣告就取不到：還有 state.json 路 */
            }
          }
          let stateReadable = true
          try {
            await readFile(join(home, 'telegram', 'state.json'), 'utf8')
          } catch {
            stateReadable = false
          }
          // 沒有 telegram 部署痕跡就不收荒——本功能的前提是「主題是生命週期的根」，
          // 缺綁定表時 candidate 集合會退化成一無所有時的「全是垃圾」，太危險。
          if (!stateReadable && tt === null) return
          const bound = await allBoundSessionIds(tt ?? { topics: () => [] })
          const result = await listUnboundSessions(bound)
          const root = await trashRoot()
          await mkdir(root, { recursive: true })
          const stateFile = join(root, 'auto-unbound.json')
          let firstSeen = {}
          try {
            const parsed = JSON.parse(await readFile(stateFile, 'utf8'))
            if (parsed && typeof parsed === 'object') firstSeen = parsed
          } catch {
            /* 首輪或損壞：從零計時 */
          }
          const plan = planAutoCleanup({ items: result.items, firstSeen, nowMs: Date.now(), minAgeDays: autoCleanupDays })
          await writeFile(stateFile, JSON.stringify(plan.firstSeen))
          if (plan.due.length === 0) return
          let trashed = 0
          const swept = []
          for (const d of plan.due) {
            try {
              await deleteSession(d.id)
              trashed += 1
              swept.push(d.id)
            } catch {
              /* 執行中/消失：留待下輪 */
            }
          }
          for (const id of swept) delete plan.firstSeen[id]
          await writeFile(stateFile, JSON.stringify(plan.firstSeen))
          await audit('auto-cleanup', { days: autoCleanupDays, count: trashed, truncated: plan.truncated, ids: swept })
        } catch (error) {
          try {
            ctx.logger?.warn?.('session-delete auto-cleanup tick failed', error)
          } catch {
            /* 日誌不可用也只能這樣 */
          }
        } finally {
          busy = false
        }
      }
      const timer = setInterval(() => { void tick() }, 6 * 3_600_000)
      const kickoff = setTimeout(() => { void tick() }, 60_000)
      return () => {
        clearInterval(timer)
        clearTimeout(kickoff)
      }
    })
  }

  // 宿主重啟時 reconcile 一次歷史歸檔 ghost（fire-and-forget）。
  // 此刻所有使用者端都將以全新基線重建 list store，已刪工作階段的行不復存在，
  // 摘除歸檔 id 是安全的；執行期間則絕不摘除（詳見 reconcileArchivedGhosts）。
  // inject 保證 workspaceRegistry/sessionPersistence 在 apply 前完成 init，
  // requireState 此處不會拋 "not started yet"。
  reconcileArchivedGhosts().catch(() => {})
}
