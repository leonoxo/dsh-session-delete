/**
 * 「清理未綁定」的純篩選邏輯（Telegram /cleanup 專用；WebUI 不用）。
 *
 * 用戶對「清整」的定義（2026-12-10 定案）：純 VPS 部署（dsh + telegram bot，
 * 無電腦端使用）裡，凡沒有被任何主題綁定、也不屬於被綁定對話血緣的存檔，
 * 都可以安全進回收筒。四重閘在此實作前三重（第四重「預覽後手動確認」在橋接）：
 *
 *   1. 不在綁定表內（topics() + state.json 的所有綁定值，幽靈綁定也算數——
 *      用戶還能在 TG 裡摸到那個主題，不能偷刪）。
 *   2. 血緣保護：被綁定對話的後代（含傳遞閉包）不可動——抽掉子代理存檔會
 *      破壞正在使用的對話的連帶性；候選若掛在另一個候選底下，摺疊進上層
 *      （由上層的級聯刪除-cover，預覽也不重複列）。
 *   3. 執行中（RUNNING）的一律跳過——純 VPS 上 live-idle 的未綁定存檔反而是
 *      最典型的清理對象（上一輪殘留的記憶體幽靈），所以只擋「正在跑」。
 *
 * 純函式、零 I/O：headers 由呼叫端供給，方便單元測血緣邏輯。
 */

/** 父子索引：parentSession → 子 headers（自指/髒值忽略；與宿主半同語義）。 */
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

/** rootId 的全部後代（傳遞閉包；環狀髒資料由 seen 擋住）。 */
function descendantsOf(childrenOf, rootId) {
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
 * 挑出可安全清理的「根候選」。
 *
 * @param headers  磁碟上全部工作階段 header（需含 id，可用 parentSession/createdAt）
 * @param boundIds 目前被綁定的 session id 集合（含幽靈：不在盤上的值會被忽略）
 * @param isRunning (id) => boolean；執行中判定，throw 視為 true（寧漏不清）
 * @returns {{ id: string, childCount: number, memberIds: string[], createdAt: number|undefined }[]}
 *          每項＝一個級聯刪除單元；memberIds 含自身＋所有可清後代。
 */
export function selectUnboundCandidates(headers, boundIds, isRunning = () => false) {
  const byId = new Map()
  for (const h of headers ?? []) {
    if (typeof h?.id === 'string' && h.id !== '') byId.set(h.id, h)
  }
  const childrenOf = childrenIndex(byId)

  // 血緣閘：盤上的綁定者＋其所有後代 = 不可動；執行中者同樣待遇——父在跑時
  // 抽掉子代理的存檔，等於拆正在工作對話的零件。
  const kin = new Set()
  const protect = (id) => {
    if (!byId.has(id) || kin.has(id)) return
    kin.add(id)
    for (const h of descendantsOf(childrenOf, id)) kin.add(h.id)
  }
  for (const id of boundIds ?? []) protect(id)
  for (const h of byId.values()) {
    if (kin.has(h.id)) continue
    try {
      if (isRunning(h.id) === true) protect(h.id)
    } catch {
      protect(h.id) // isRunning 拋錯：寧漏不清
    }
  }

  // 候選：非血緣、非執行中（isRunning 判定已折進上面的 protect）
  const cand = []
  for (const h of byId.values()) {
    if (kin.has(h.id)) continue
    cand.push(h)
  }

  // 摺疊：父也是候選 → 由父的級聯 cover，這裡只留頂層
  const candIds = new Set(cand.map((h) => h.id))
  const roots = []
  for (const h of cand) {
    const p = h.parentSession
    if (typeof p === 'string' && candIds.has(p)) continue
    const members = descendantsOf(childrenOf, h.id).filter((x) => candIds.has(x.id))
    roots.push({
      id: h.id,
      childCount: members.length,
      memberIds: [h.id, ...members.map((x) => x.id)],
      createdAt: typeof h.createdAt === 'number' ? h.createdAt : undefined,
    })
  }
  // 最新的排最後、最老的排前面——預覽先看到最該清的
  roots.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
  return roots
}
