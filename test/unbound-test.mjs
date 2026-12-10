/**
 * src/unbound.js 純函式單元測試：四重閘的前三重（綁定、血緣、執行）。
 * 零依賴、零 I/O——fixture header 直接餵。
 */
import assert from 'node:assert/strict'
import { selectUnboundCandidates, planAutoCleanup } from '../src/unbound.js'

const H = (id, extra = {}) => ({ id, createdAt: 1_700_000_000_000, ...extra })

// fixture：
//   ROOT-B（被綁定）→ KID-B → GRAND-B     —— 血緣整團不可動
//   GHOST（綁定但盤上沒有）               —— 幽靈值忽略
//   U1（未綁定）→ U1K → U1G              —— 摺疊成一個根候選，級聯 2
//   U2（未綁定、無子）                    —— 單獨候選
//   R1（未綁定但執行中）→ R1K             —— 執行連坐：整團跳過
//   E1（isRunning 拋錯）                  —— 寧漏不清：跳過
const headers = [
  H('ROOT-B'), H('KID-B', { parentSession: 'ROOT-B' }), H('GRAND-B', { parentSession: 'KID-B' }),
  H('U1', { createdAt: 1_600_000_000_000 }), H('U1K', { parentSession: 'U1', createdAt: 1_600_000_000_001 }), H('U1G', { parentSession: 'U1K', createdAt: 1_600_000_000_002 }),
  H('U2', { createdAt: 1_650_000_000_000 }),
  H('R1'), H('R1K', { parentSession: 'R1' }),
  H('E1'),
]
const running = new Set(['R1'])
const picked = selectUnboundCandidates(headers, new Set(['ROOT-B', 'GHOST']), (id) => {
  if (id === 'E1') throw new Error('boom')
  return running.has(id)
})

const byId = new Map(picked.map((p) => [p.id, p]))
assert.deepEqual([...byId.keys()].sort(), ['U1', 'U2'], `候選應只有 U1/U2，實得 ${[...byId.keys()]}`)

// 血緣：綁定團完全消失於候選，也不作為別組的成員
assert.ok(![...byId.values()].some((p) => p.memberIds.some((m) => m.startsWith('KID-B') || m === 'ROOT-B' || m === 'GRAND-B')), '綁定血緣混進來了')

// 摺疊＋級聯計數：U1 一組 cover U1K/U1G
const u1 = byId.get('U1')
assert.equal(u1.childCount, 2, 'U1 應級聯 cover 2 個後代')
assert.deepEqual([...u1.memberIds].sort(), ['U1', 'U1G', 'U1K'])

// U2 孤身
assert.equal(byId.get('U2').childCount, 0)
assert.deepEqual(byId.get('U2').memberIds, ['U2'])

// 執行中連坐：R1 在跑 → R1 與其後代 R1K 一起不可動（父在跑時抽子代理存檔＝拆零件）
assert.ok(!byId.has('R1'), '執行中不得入選')

// isRunning 拋錯 → 寧漏不清
assert.ok(!byId.has('E1'), 'isRunning 拋錯必須當作執行中跳過')

// 排序：最老的在前（U1 的 createdAt 比 U2 舊）
assert.equal(picked[0].id, 'U1')

// 空輸入優雅
assert.deepEqual(selectUnboundCandidates([], new Set(['x'])), [])
assert.deepEqual(selectUnboundCandidates(undefined, undefined, undefined), [])

// 環狀髒資料：互為父子 → 互相摺疊到沒有根 → 整團放棄清理（誤刪防護；宿主
// 建頭時驗證 parent，正常資料不會出現環，這裡只鎖死防禦行為）
const cyclic = [H('CA', { parentSession: 'CB' }), H('CB', { parentSession: 'CA' })]
const cyc = selectUnboundCandidates(cyclic, new Set())
assert.equal(cyc.length, 0, '環狀髒資料應整團放棄')

// ---- planAutoCleanup：失綁計時器 ----
const DAY = 86_400_000
const now = 100 * DAY
const items = [{ id: 'X', memberIds: ['X', 'Xk'] }, { id: 'Y', memberIds: ['Y'] }]
// 首見：只記時不動手
let p = planAutoCleanup({ items, firstSeen: {}, nowMs: now, minAgeDays: 14 })
assert.deepEqual(p.due, [])
assert.equal(Object.keys(p.firstSeen).length, 2)
// 滿 14 天：入站（含級聯 memberIds 透傳）
const aged = { X: now - 15 * DAY, Y: now - 13 * DAY }
p = planAutoCleanup({ items, firstSeen: aged, nowMs: now, minAgeDays: 14 })
assert.deepEqual(p.due.map((d) => d.id), ['X'], '只有失綁滿 14 天的到線')
assert.deepEqual(p.due[0].memberIds, ['X', 'Xk'])
// 重新綁定 → 掉出候選 → 計時自然作廢
p = planAutoCleanup({ items: [{ id: 'Y', memberIds: ['Y'] }], firstSeen: aged, nowMs: now, minAgeDays: 14 })
assert.deepEqual(p.firstSeen.X, undefined)
// 熔斷：單輪上限，最久無人領的優先
const many = []
const seenMany = {}
for (let i = 0; i < 5; i++) { many.push({ id: 'S' + i, memberIds: ['S' + i] }); seenMany['S' + i] = now - (19 - i) * DAY }
p = planAutoCleanup({ items: many, firstSeen: seenMany, nowMs: now, minAgeDays: 14, maxItems: 2 })
assert.equal(p.due.length, 2)
assert.equal(p.due[0].id, 'S0', '最久無人領的先收')
assert.equal(p.truncated, true)

console.log('unbound-test: 全部通過 ✅')
