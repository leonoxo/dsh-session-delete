/**
 * dsh-session-delete — Telegram 橋接（選配，掛在 @soffits/dsh-telegram-bot 上）。
 *
 * 透過 telegramTopics.extend() 註冊三個文字指令（兩段式確認，沿用 bot 的
 * `/topic wipe confirm` 慣例，不依賴 callback 按鈕）：
 *
 *   /trash [confirm]          把「此主題绑定的對話」移入資源回收筒（連帶子會話）
 *   /restore [n]              列出回收筒根項目編號；`/restore <n>` 還原該根＋連帶子項
 *   /purge <n|all> [confirm]  永久刪除（連帶子項），兩段式確認
 *
 * 設計边界（與使用者選定的範圍一致）：
 *   - 只操作當前主題绑定的 session；跨主題清理走 WebUI 管理頁。
 *   - 刪除/還原/清除全部復用宿主半既有流水線（歸檔、級聯、審計、執行保護）。
 *   - 回收筒清單只列根項目（cascadeOf=null）；連帶子項由 restoreSession 自動
 *     跟著還原，purge 則由本橋接補上級聯（WebUI 的單項粒度語意保持不變）。
 *   - 執行中的 session 由流水線第 1 步擋下（RUNNING），這裡只翻譯成人話。
 *
 * 语言：bot 傳來的 `context.language` 為 'zh' | 'ru' | 'en'；本橋接字串以繁中
 * 為主，其餘語言回退英文（與 bundle 整體 zh-TW 定位一致）。
 */

const CONFIRM_TTL_MS = 60_000
/** 清單一次最多列出的根項目數。 */
const LIST_LIMIT = 10

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Telegram 的 General / All / 私聊線程（與 bot 的 isAllThread 同義）。 */
function isAllThread(threadId) {
  return threadId === undefined || threadId === null || threadId === 0 || threadId === 1
}

/**
 * 解析一個對話位置绑定的 session id。
 *
 * 論壇主題走 bot 公開的 topics() 對账表；All / 私聊（thread 0/1/undefined）被
 * topics() 按設計排除，退而讀 bot 自己的持久化狀態檔（只讀；綁定變更即寫盤，
 * 缺檔/壞檔優雅降級為未綁定）。key 慣例與 bot 的 chatFor 一致：`${chatId}:${threadId ?? 0}`。
 */
async function boundSessionId(telegramTopics, chatId, threadId) {
  const wantedThread = threadId ?? 0
  const hit = (telegramTopics.topics() ?? []).find((t) => t.chatId === chatId && t.threadId === wantedThread)
  if (hit !== undefined && typeof hit.sessionId === 'string') return hit.sessionId
  if (!isAllThread(threadId)) return undefined
  try {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    const state = JSON.parse(await readFile(join(home, 'telegram', 'state.json'), 'utf8'))
    const threads = state?.threads ?? {}
    for (const key of [`${chatId}:0`, `${chatId}:1`]) {
      if (typeof threads[key] === 'string') return threads[key]
    }
  } catch {
    /* 狀態檔缺失或損壞：視為未綁定 */
  }
  return undefined
}

/**
 * 全部綁定值（/cleanup 血緣閘的輸入）：topics() 的公開對账＋state.json 的所有
 * threads 值（All/私聊的綁定也在裡邊）。幽靈綁定（指向已消失 session）照收——
 * 篩選端只認盤上存在的 id，多給不會誤刪、少給才會。
 */
export async function allBoundSessionIds(telegramTopics) {
  const ids = new Set()
  for (const t of telegramTopics.topics() ?? []) {
    if (typeof t?.sessionId === 'string') ids.add(t.sessionId)
  }
  try {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    const state = JSON.parse(await readFile(join(home, 'telegram', 'state.json'), 'utf8'))
    for (const value of Object.values(state?.threads ?? {})) {
      if (typeof value === 'string') ids.add(value)
    }
  } catch {
    /* 狀態檔缺失或損壞：只剩 topics() 的視野，可能少認 All/私聊綁定 */
  }
  return ids
}

export function registerTelegramBridge({ telegramTopics, ops, now = () => Date.now(), enabled }) {
  /** 待確認表：`${chatId}:${threadId}` -> { action, sessionId?, entry?, all?, label?, until } */
  const pending = new Map()

  const tr = (language, zh, en) => (language === 'zh' ? zh : en)

  function takePending(chatId, threadId) {
    const key = `${chatId}:${threadId ?? 0}`
    const record = pending.get(key)
    pending.delete(key)
    if (record === undefined || record.until < now()) return undefined
    return record
  }

  function setPending(chatId, threadId, record) {
    pending.set(`${chatId}:${threadId ?? 0}`, { ...record, until: now() + CONFIRM_TTL_MS })
  }

  /** 回收筒根項目清單（同 /restore 與 /purge 的編號基準，排序由 listTrash 決定）。 */
  async function rootItems() {
    const items = await ops.listTrash()
    const roots = items.filter((i) => i.cascadeOf === null)
    const attached = items.filter((i) => i.cascadeOf !== null)
    return { roots, attached }
  }

  function fmtBytes(n) {
    if (!Number.isFinite(n) || n < 0) return ''
    if (n < 1024) return `${n} B`
    const units = ['KB', 'MB', 'GB']
    let value = n
    let unit = 'B'
    for (const u of units) {
      if (value < 1024) break
      value /= 1024
      unit = u
    }
    return `${value.toFixed(1)} ${unit}`
  }

  function fmtTime(iso) {
    if (typeof iso !== 'string') return '?'
    return iso.slice(0, 16).replace('T', ' ') + ' UTC'
  }

  /** 根項目在回收筒中的連帶子項（purge 級聯用；restore 由宿主半自己處理）。 */
  async function childEntriesOf(rootId) {
    const items = await ops.listTrash()
    return items.filter((i) => i.cascadeOf === rootId).map((i) => i.entry)
  }

  /** 把流水線錯誤翻成人話；回傳 true 表示已處理。 */
  async function explainFailure(language, error, reply) {
    const code = error?.code
    if (code === 'RUNNING') {
      await reply(tr(language,
        '⏳ 這個對話正在執行中（模型或子代理還沒結束）。請先 /stop，再發一次 /trash。',
        '⏳ This conversation is still running. Send /stop first, then /trash again.'))
      return true
    }
    if (code === 'NOT_FOUND') {
      await reply(tr(language,
        '🤔 找不到這個對話的資料（可能已被移除）。不需進一步操作。',
        '🤔 The session data is already gone. Nothing to do.'))
      return true
    }
    return false
  }

  // -------------------------------------------------------------------------
  // /trash
  // -------------------------------------------------------------------------

  async function runTrash(args, context) {
    const { chatId, threadId, language, reply } = context
    const second = (args[0] ?? '').toLowerCase()
    if (second === 'confirm') {
      const record = takePending(chatId, threadId)
      if (record === undefined || record.action !== 'trash') {
        await reply(tr(language, '沒有待確認的刪除。請先發送 /trash。', 'Nothing to confirm. Send /trash first.'))
        return
      }
      // 確認期間 binding 可能被 /new 換掉：只認原本那個 session。
      const current = await boundSessionId(telegramTopics, chatId, threadId)
      if (current !== record.sessionId) {
        await reply(tr(language, '主題的對話已在此期間更換，操作取消。', 'The topic session changed in the meantime; cancelled.'))
        return
      }
      try {
        const result = await ops.deleteSession(record.sessionId)
        const cascade = result.cascade ?? { deleted: [], skippedRunning: [], failed: [] }
        const lines = [tr(language, '🗑 已把這個對話移入資源回收筒（可復原）。', '🗑 Moved this conversation to the trash (restorable).')]
        if (cascade.deleted.length > 0) {
          lines.push(tr(language, `連帶子會話：${cascade.deleted.length} 個一併入站。`, `Cascaded ${cascade.deleted.length} child session(s).`))
        }
        if (cascade.failed.length > 0) {
          lines.push(`⚠️ ${tr(language, '部分子會話未移除：', 'Some children failed: ')}${cascade.failed.map((f) => f.message).join('; ')}`)
        }
        if (cascade.skippedRunning.length > 0) {
          lines.push(tr(language, `執行中的子會話 ${cascade.skippedRunning.length} 個已跳過，請稍後走 WebUI 清理。`, `${cascade.skippedRunning.length} running child(ren) skipped; clean them later via the Web UI.`))
        }
        lines.push(tr(language, '發送 /new 為本主題開新對話；後悔可用 /restore 撿回。', 'Send /new to start fresh; /restore brings it back.'))
        await reply(lines.join('\n'))
      } catch (error) {
        if (!(await explainFailure(language, error, reply))) throw error
      }
      return
    }
    if (second !== '') {
      await reply(tr(language, '用法：/trash（之後再發 /trash confirm 確認）', 'Usage: /trash, then /trash confirm'))
      return
    }
    const sessionId = await boundSessionId(telegramTopics, chatId, threadId)
    if (sessionId === undefined) {
      await reply(tr(language, '此主題目前沒有绑定的對話。', 'This topic has no session bound to it.'))
      return
    }
    setPending(chatId, threadId, { action: 'trash', sessionId })
    await reply(tr(language,
      '⚠️ 將把此主題的對話（也就是你正在進行的這個，含連帶子會話）移入資源回收筒，可復原；正在執行中的任務會被擋下。\n發送 /trash confirm 確認（60 秒內有效）。',
      '⚠️ This will move the topic conversation (the very one you are typing in, child sessions included) to the trash. Restorable; a running task is refused.\nSend /trash confirm within 60s.'))
  }

  // -------------------------------------------------------------------------
  // /restore
  // -------------------------------------------------------------------------

  async function runRestore(args, context) {
    const { language, reply } = context
    const { roots } = await rootItems()
    if (roots.length === 0) {
      await reply(tr(language, '資源回收筒是空的。', 'The trash is empty.'))
      return
    }
    const first = (args[0] ?? '').trim()
    if (first === '') {
      const shown = roots.slice(0, LIST_LIMIT)
      const lines = [tr(language, `🗑 資源回收筒（根項目 ${roots.length} 個）：`, `🗑 Trash (${roots.length} root item(s)):`)]
      shown.forEach((item, index) => {
        const title = item.title ?? item.id
        lines.push(`${index + 1}. ${title}（${fmtTime(item.trashedAt)}${fmtBytes(item.sizeBytes) ? `, ${fmtBytes(item.sizeBytes)}` : ''}）`)
      })
      if (roots.length > LIST_LIMIT) {
        lines.push(tr(language, `……其餘 ${roots.length - LIST_LIMIT} 個請用 WebUI。`, `…${roots.length - LIST_LIMIT} more via the Web UI.`))
      }
      lines.push(tr(language, '發送 /restore <編號> 還原（連帶子會話一併回）。', 'Send /restore <n> to restore (children included).'))
      await reply(lines.join('\n'))
      return
    }
    const number = Number.parseInt(first, 10)
    if (!Number.isInteger(number) || number < 1 || number > Math.min(roots.length, LIST_LIMIT)) {
      await reply(tr(language, `編號請取 1–${Math.min(roots.length, LIST_LIMIT)}（先發 /restore 看清單）。`, `Pick a number 1–${Math.min(roots.length, LIST_LIMIT)} (send /restore first).`))
      return
    }
    const item = roots[number - 1]
    try {
      const result = await ops.restoreSession(item.entry)
      const extra = (result.cascadeRestored?.length ?? 0) > 0
        ? tr(language, `（連帶還原 ${result.cascadeRestored.length} 個子會話）`, ` (+${result.cascadeRestored.length} child sessions)`)
        : ''
      await reply(tr(language,
        `↩️ 已還原「${item.title ?? item.id}」${extra}。要继续這個對話：在本主題 /sessions 選它，或開新主題後綁定。`,
        `↩️ Restored "${item.title ?? item.id}"${extra}. To continue it, bind it via /sessions in a topic.`))
    } catch (error) {
      await reply(`❌ ${error?.message ?? String(error)}`)
    }
  }

  // -------------------------------------------------------------------------
  // /purge
  // -------------------------------------------------------------------------

  async function runPurge(args, context) {
    const { chatId, threadId, language, reply } = context
    const first = (args[0] ?? '').toLowerCase().trim()
    if (first === 'confirm') {
      const record = takePending(chatId, threadId)
      if (record === undefined || record.action !== 'purge') {
        await reply(tr(language, '沒有待確認的永久刪除。請先發送 /purge <n|all>。', 'Nothing to confirm. Send /purge <n|all> first.'))
        return
      }
      const result = await ops.purge(record.entry ?? undefined, record.all === true)
      let count = result.count ?? 0
      for (const child of record.children ?? []) {
        await ops.purge(child, false).then(() => { count += 1 }).catch(() => {})
      }
      await reply(tr(language, `🧹 已永久清除 ${count} 項（不可復原）。審計記錄在回收筒 audit.log。`, `🧹 Purged ${count} item(s) for good. Audit: trash audit.log.`))
      return
    }
    if (first === '') {
      await reply(tr(language, '用法：/purge <編號> 或 /purge all（編號見 /restore 清單）', 'Usage: /purge <n> or /purge all (numbers from /restore)'))
      return
    }
    if (first === 'all') {
      const { roots, attached } = await rootItems()
      const total = roots.length + attached.length
      if (total === 0) {
        await reply(tr(language, '資源回收筒是空的。', 'The trash is empty.'))
        return
      }
      setPending(chatId, threadId, { action: 'purge', all: true, label: `all (${total})` })
      await reply(tr(language,
        `⚠️ 將永久清除回收筒全部 ${total} 項，不可復原！\n發送 /purge confirm 確認（60 秒內有效）。`,
        `⚠️ This permanently deletes all ${total} trash item(s). Irreversible!\nSend /purge confirm within 60s.`))
      return
    }
    const number = Number.parseInt(first, 10)
    const { roots } = await rootItems()
    if (!Number.isInteger(number) || number < 1 || number > Math.min(roots.length, LIST_LIMIT)) {
      await reply(tr(language, '編號無效（先發 /restore 看清單）。', 'Invalid number (send /restore first).'))
      return
    }
    const item = roots[number - 1]
    const children = await childEntriesOf(item.id)
    setPending(chatId, threadId, { action: 'purge', entry: item.entry, children, label: item.title ?? item.id })
    await reply(tr(language,
      `⚠️ 將永久清除「${item.title ?? item.id}」${children.length > 0 ? `及 ${children.length} 個連帶子項` : ''}，不可復原！\n發送 /purge confirm 確認（60 秒內有效）。`,
      `⚠️ Permanently deletes "${item.title ?? item.id}"${children.length > 0 ? ` and ${children.length} cascaded item(s)` : ''}. Irreversible!\nSend /purge confirm within 60s.`))
  }

  // -------------------------------------------------------------------------
  // /cleanup —— 清理未綁定對話（僅在宿主開啟 telegram.cleanupEnabled 時註冊；
  // 定位是純 VPS 部署。資格判定見 src/unbound.js，這裡只做預覽與兩段式確認）
  // -------------------------------------------------------------------------

  async function runCleanup(args, context) {
    const { chatId, threadId, language, reply } = context
    const first = (args[0] ?? '').toLowerCase().trim()
    if (first === 'confirm') {
      const record = takePending(chatId, threadId)
      if (record === undefined || record.action !== 'cleanup') {
        await reply(tr(language, '沒有待確認的清理。請先發送 /cleanup 看預覽。', 'Nothing to confirm. Send /cleanup to preview first.'))
        return
      }
      let deleted = 0
      let skippedRunning = 0
      let failed = 0
      for (const id of record.ids ?? []) {
        try {
          const result = await ops.deleteSession(id)
          deleted += 1 + (result?.cascade?.deleted?.length ?? 0)
          skippedRunning += result?.cascade?.skippedRunning?.length ?? 0
        } catch (error) {
          if (error?.code === 'RUNNING') skippedRunning += 1
          else if (error?.code === 'NOT_FOUND') { /* 已被清掉：跳過不算失敗 */ }
          else failed += 1
        }
      }
      let text = tr(language,
        `✅ 清理完成：${deleted} 個對話（含連帶）已移入資源回收筒，14 天內可用 /restore 還原。`,
        `✅ Cleanup done: ${deleted} conversation(s) (cascade included) moved to the trash; /restore works for 14 days.`)
      if (skippedRunning > 0) text += '\n' + tr(language, `⏳ ${skippedRunning} 個正在執行中被跳過（可 /stop 後再跑一次 /cleanup）。`, `⏳ ${skippedRunning} running conversation(s) were skipped (/stop, then /cleanup again).`)
      if (failed > 0) text += '\n' + tr(language, `⚠️ ${failed} 個失敗（詳細見宿主審計）。`, `⚠️ ${failed} failed (see host audit).`)
      await reply(text)
      return
    }
    if (first !== '') {
      await reply(tr(language, '用法：/cleanup 看預覽，/cleanup confirm 執行。', 'Usage: /cleanup to preview, /cleanup confirm to run.'))
      return
    }
    const bound = await allBoundSessionIds(telegramTopics)
    const result = await ops.listUnbound(bound)
    const items = result?.items ?? []
    if (items.length === 0) {
      await reply(tr(language,
        '🧹 目前沒有可清理的對話——磁碟上的存檔不是沒幾個，就是正被主題綁定或正在執行。',
        '🧹 Nothing to clean up — every stored conversation is bound to a topic or still running.'))
      return
    }
    const totalCount = result.totalCount ?? items.length
    const nowMs = now()
    const lines = items.slice(0, LIST_LIMIT).map((item, index) => {
      const title = (item.title ?? item.id).replace(/\s+/g, ' ').slice(0, 48)
      const age = typeof item.createdAt === 'number' ? `，${Math.max(0, Math.floor((nowMs - item.createdAt) / 86_400_000))} 天前` : ''
      const kids = item.childCount > 0 ? `含連帶 ${item.childCount}` : ''
      const size = item.sizeBytes > 0 ? ` ${fmtBytes(item.sizeBytes)}` : ''
      return `${index + 1}. ${title}${age}${kids ? `，${kids}` : ''}${size}`
    })
    if (items.length > LIST_LIMIT) lines.push(`…（共 ${items.length} 組）`)
    setPending(chatId, threadId, { action: 'cleanup', ids: items.map((i) => i.id), count: totalCount })
    await reply(tr(language,
      `🧹 發現 ${items.length} 組未綁定對話（共 ${totalCount} 個存檔，約 ${fmtBytes(result.totalBytes ?? 0)}）：\n${lines.join('\n')}\n發送 /cleanup confirm 將全部移入資源回收筒（60 秒內有效，14 天內可還原）。`,
      `🧹 Found ${items.length} unbound conversation group(s) (${totalCount} stored, ~${fmtBytes(result.totalBytes ?? 0)}):\n${lines.join('\n')}\nSend /cleanup confirm to move all to the trash (60s window, restorable for 14 days).`))
  }

  const commands = [
    {
      command: 'trash',
      description: { zh: '將此主題的對話移入資源回收筒', en: "Move this topic's conversation to the trash", ru: "Move this topic's conversation to the trash" },
      run: runTrash,
    },
    {
      command: 'restore',
      description: { zh: '列出資源回收筒並還原對話', en: 'List the trash and restore a conversation', ru: 'List the trash and restore a conversation' },
      run: runRestore,
    },
    {
      command: 'purge',
      description: { zh: '永久清除資源回收筒項目', en: 'Permanently purge trash items', ru: 'Permanently purge trash items' },
      run: runPurge,
    },
    {
      command: 'cleanup',
      description: { zh: '清理未綁定主題的對話（進回收筒）', en: 'Clean up unbound conversations (to trash)', ru: 'Clean up unbound conversations (to trash)' },
      run: runCleanup,
    },
  ]
  // 指令白名單（config.telegram.commands，預設全關）：只有列出的指令會註冊，
  // 一個都沒列就不碰 bot 的擴展點——本機部署（有 web 面板）天然零掛載。
  // /cleanup 額外要求宿主側提供 ops.listUnbound（同一開關的宿主半截）。
  const allow = new Set(Array.isArray(enabled) ? enabled : [])
  const live = commands.filter((c) => allow.has(c.command) && (c.command !== 'cleanup' || typeof ops.listUnbound === 'function'))
  if (live.length === 0) return { dispose() {} }
  return telegramTopics.extend({ name: 'session-delete', commands: live })
}
