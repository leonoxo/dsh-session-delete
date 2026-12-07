/**
 * Client 半 SSR 渲染冒煙測試。
 *
 * 用 DSH 自帶的 react/react-dom（18.3.1）對元件做 renderToString 驗證，
 * 復現「設定頁右側一片空白」一類的渲染期異常——render 期拋錯在生產環境
 * 會被槽位錯誤邊界渲染成空 div（data-slot-error），現象即空白。
 *
 * 執行：node test/render.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Resolve react / react-dom from the local DSH install without hard-coding a
 * single node_modules layout. Newer DSH trees keep react at the top level but
 * nest react-dom under a client UI package, and Windows / local wrappers do not
 * share the Linux global path used by earlier smoke harnesses.
 */
function resolveReact() {
  const requireHere = createRequire(import.meta.url)
  const anchors = [
    '/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-client-ui-trajectory/package.json',
    '/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/react/package.json',
    '/usr/lib/node_modules/@deepseek-ai/dsh/package.json',
    join(dirname(fileURLToPath(import.meta.url)), '../package.json'),
  ]
  const errors = []
  for (const anchor of anchors) {
    if (!existsSync(anchor)) continue
    try {
      const req = createRequire(anchor)
      return {
        React: req('react'),
        renderToString: req('react-dom/server').renderToString,
      }
    } catch (error) {
      errors.push(`${anchor}: ${error.message.split('\n')[0]}`)
    }
  }
  try {
    return {
      React: requireHere('react'),
      renderToString: requireHere('react-dom/server').renderToString,
    }
  } catch (error) {
    errors.push(`import.meta.url: ${error.message.split('\n')[0]}`)
  }
  throw new Error(`Unable to resolve react/react-dom for render smoke.\n${errors.join('\n')}`)
}

const { React, renderToString } = resolveReact()

// ---- 樁 __ModuleLoader__ 捕獲 client.js 的 factory ----
let def = null
global.window = {
  __ModuleLoader__: { load: (d) => (def = d) },
}
const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
new Function(src)() // 執行 window.__ModuleLoader__.load(...)
assert.ok(def, 'client.js 未透過 __ModuleLoader__.load 註冊')

const mod = def.factory((name) => {
  if (name === 'react') return React
  throw new Error(`未預期的 require: ${name}`)
})
const { SettingsPage, ArchiveSettingsSection } = mod
assert.ok(typeof SettingsPage === 'function')
assert.ok(typeof ArchiveSettingsSection === 'function')

const h = React.createElement

// ---- 樁 props：對齊 shell 真實傳入（owner close + standard useSessions/useWorkspaces） ----
const useSessions = (sel) => sel({ current: 'session-test-current', ids: [] })
const useWorkspaces = (sel) => sel({ items: [] })

const failed = []
const test = (name, fn) =>
  Promise.resolve()
    .then(fn)
    .then(() => console.log(`  ✓ ${name}`))
    .catch((e) => {
      failed.push(name)
      console.error(`  ✗ ${name}\n    ${e?.stack ?? e}`)
    })

await test('SettingsPage 預設 props 渲染（undefined props 不得拋錯）', () => {
  const html = renderToString(h(SettingsPage))
  assert.ok(typeof html === 'string' && html.length > 100)
})

await test('SettingsPage 完整 props：SSR 顯示空態（effect 不執行，list=null → 空態提示）', () => {
  const html = renderToString(h(SettingsPage, { close: () => {}, currentId: 'session-x' }))
  assert.ok(html.includes('歸檔工作階段'), 'nav 分頁應存在')
})

await test('ArchiveSettingsSection（註冊殼）完整 props 渲染', () => {
  const html = renderToString(h(ArchiveSettingsSection, { close: () => {}, useSessions, useWorkspaces }))
  assert.ok(html.includes('歸檔工作階段'), `應渲染分頁，實際: ${html.slice(0, 200)}`)
})

await test('ArchiveSettingsSection 無 standard props（useSessions 缺失走 fallback）不拋錯', () => {
  const html = renderToString(h(ArchiveSettingsSection, { close: () => {} }))
  assert.ok(html.length > 0)
})

// ---- 有資料分支（經 initial* 注入；SSR 不跑 effect，注入資料即首幀狀態） ----
// 迴歸背景：狀態重新命名（loading → listLoading）漏改頁尾一處引用，ReferenceError
// 只在「清單非空」路徑執行，空態測試測不到，使用者點開分頁才爆。
const mkSession = (over = {}) => ({
  id: 'session-test-0001', cwd: '/tmp/proj', createdAt: Date.now() - 86400000,
  origin: null, delegationDepth: 0, parentSession: null, subagents: 0, orphan: false,
  title: '測試工作階段', archived: true,
  live: false, running: false, sizeBytes: 4096, mtimeMs: Date.now() - 3600e3, ...over,
})

await test('歸檔分頁有資料：行 + 頁尾（全選/刪除所選）+ 工具條全部渲染', () => {
  const list = [mkSession(), mkSession({ id: 'session-test-0002', title: '第二個', sizeBytes: 8192 })]
  const html = renderToString(h(SettingsPage, { close: () => {}, currentId: 'x', initialList: list, initialWorkspaces: [] }))
  assert.ok(html.includes('測試工作階段'), '工作階段行標題')
  assert.ok(html.includes('第二個'), '第二行')
  assert.ok(html.includes('全選'), '頁尾全選按鈕（上次事故點）')
  assert.ok(html.includes('刪除所選'), '頁尾批次刪除按鈕')
  assert.ok(html.includes('還原</button>'), '行內還原按鈕（線上解除歸檔）')
  assert.ok(html.includes('還原所選'), '頁尾批次還原按鈕')
  assert.ok(html.includes('立即回到側邊欄'), '工具條線上還原提示')
  assert.ok(html.includes('2 個已歸檔工作階段'), '工具條統計')
  assert.ok(html.includes('確認刪除') === false, '未武裝時不應出現確認刪除')
})

await test('歸檔分頁（舊版 DSH 無線上解檔）：無還原入口 + 保留離線提示', () => {
  const html = renderToString(h(SettingsPage, {
    close: () => {}, currentId: 'x', initialList: [mkSession()], initialWorkspaces: [],
    initialUnarchiveSupported: false,
  }))
  assert.ok(!html.includes('還原</button>'), '不應有行內還原按鈕')
  assert.ok(!html.includes('還原所選'), '不應有批次還原按鈕')
  assert.ok(html.includes('unhide'), '應保留離線 unhide 指引')
})

await test('全部工作階段分頁有資料：分組頭 + 行 + 搜尋/篩選工具條', () => {
  const list = [
    mkSession({ id: 'session-test-0001', archived: false }),
    mkSession({ id: 'session-test-0002', archived: false, cwd: '/tmp/other', origin: 'subagent' }),
  ]
  const html = renderToString(h(SettingsPage, {
    close: () => {}, currentId: 'x', initialTab: 'all', initialList: list,
    initialWorkspaces: [{ workspaceId: 'w1', title: 'proj', path: '/tmp/proj' }],
  }))
  assert.ok(html.includes('proj'), '工作區分組頭（workspace 標題）')
  assert.ok(html.includes('子代理'), '子代理標記')
  assert.ok(html.includes('未歸檔'), '篩選按鈕')
  assert.ok(html.includes('2 / 2'), '命中計數')
  // 核取方塊統一尺寸迴歸：2 工作階段行 + 2 分組頭，每個都必須掛 .sd-check
  // （舊 bug：尺寸選擇器只覆蓋 .sd-row，分組頭按預設 13px 渲染顯得更小）
  assert.equal((html.match(/sd-check/g) ?? []).length, 4, '工作階段行與分組頭的核取方塊都應掛 sd-check 類')
})

await test('全部工作階段分頁：子工作階段計數 + 孤兒標記 + 孤兒篩選按鈕（issue #5）', () => {
  const list = [
    mkSession({ id: 'session-test-0001', archived: false, subagents: 3 }),
    mkSession({ id: 'session-test-0002', archived: false, cwd: '/tmp/other', origin: 'subagent', orphan: true, parentSession: 'session-gone' }),
  ]
  const html = renderToString(h(SettingsPage, {
    close: () => {}, currentId: 'x', initialTab: 'all', initialList: list,
    initialWorkspaces: [{ workspaceId: 'w1', title: 'proj', path: '/tmp/proj' }],
  }))
  assert.ok(html.includes('子工作階段 ×3'), '後代計數標記（刪除將連帶）')
  assert.ok(html.includes('孤兒 (1)'), '孤兒篩選按鈕（僅存在孤兒時出現）')
  assert.ok(html.includes('>孤兒</span>'), '孤兒行標記')
})

await test('資源回收筒分頁有資料：名稱 + 多選 + 批次按鈕 + 底部清空欄', () => {
  const trash = [
    { entry: '20260801-000000-session-test-0001', id: 'session-test-0001', title: '被刪的工作階段', cwd: '/tmp', trashedAt: new Date().toISOString(), sizeBytes: 4096 },
    { entry: '20260801-000100-session-test-0002', id: 'session-test-0002', title: null, cwd: '/tmp', trashedAt: new Date().toISOString(), sizeBytes: 1024 },
  ]
  const html = renderToString(h(SettingsPage, { close: () => {}, currentId: 'x', initialTab: 'trash', initialTrash: trash }))
  assert.ok(html.includes('被刪的工作階段'), '有標題的項目應顯示工作階段名')
  assert.ok(html.includes('session-test-0002'), '無標題項目回退顯示 id')
  assert.ok(html.includes('還原'), '單條還原按鈕')
  assert.ok(html.includes('永久刪除'), '單條永久刪除按鈕')
  assert.ok(html.includes('還原所選'), '批次還原按鈕')
  assert.ok(html.includes('永久刪除所選'), '批次永久刪除按鈕')
  assert.ok(html.includes('全選'), '全選按鈕')
  assert.ok(html.includes('清空資源回收筒'), '底部清空欄')
  assert.ok(html.includes('type="checkbox"'), '資源回收筒行應有核取方塊（多選）')
})

await test('資源回收筒：子代理項目帶「子代理」標記（issue #5）', () => {
  const trash = [
    { entry: '20260801-000000-casc-r1', id: 'casc-r1', title: '隨主工作階段刪除的子代理', cwd: '/tmp', trashedAt: new Date().toISOString(), sizeBytes: 64, origin: 'subagent', cascadeOf: 'session-root' },
  ]
  const html = renderToString(h(SettingsPage, { close: () => {}, currentId: 'x', initialTab: 'trash', initialTrash: trash }))
  assert.ok(html.includes('>子代理</span>'), '資源回收筒的子代理項目應有標記')
  assert.ok(html.includes('隨主工作階段刪除的子代理'), '項目標題')
})

await test('首次載入：居中過渡動畫 + 串流進度計數（已載入 N / M）', () => {
  const html = renderToString(h(SettingsPage, {
    close: () => {}, currentId: 'x',
    initialListLoading: true, initialListProgress: { count: 2, total: 5 },
  }))
  assert.ok(html.includes('sd-spin'), '居中 spinner 應存在')
  assert.ok(html.includes('正在讀取工作階段資料'), '主文案')
  assert.ok(html.includes('已載入 2 / 5 個工作階段'), '串流進度計數（count/total）')
  // 居中佈局：容器應為 flex 列 + 主軸/交叉軸居中 + 撐滿捲動區高度
  assert.ok(html.includes('justify-content:center'), '垂直居中')
  assert.ok(html.includes('align-items:center'), '水平居中')
  assert.ok(html.includes('height:100%'), '撐滿捲動區以實現垂直居中')
  assert.ok(!html.includes('載入中…'), '舊的左上角小字載入文案應已移除')
})

await test('資源回收筒首次載入：居中動畫（無計數）', () => {
  const html = renderToString(h(SettingsPage, {
    close: () => {}, currentId: 'x', initialTab: 'trash', initialTrashLoading: true,
  }))
  assert.ok(html.includes('正在讀取資源回收筒'), '資源回收筒載入文案')
  assert.ok(html.includes('justify-content:center'), '居中')
  assert.ok(!html.includes('個工作階段'), '資源回收筒是毫秒級介面，不顯示計數')
})

// ---- 註冊殼：settings.section + 官方導覽圖示槽（宿主按相同 id 匹配才渲染） ----
await test('apply 註冊兩個槽位：圖示 id 與 settings.section 一致；不再依賴 MutationObserver', async () => {
  const injected = []
  const registered = []
  // apply 會往 document.head 掛一份 <style>（隨 effect 清理）；Node 下給個最小樁
  global.document = {
    createElement: () => ({ textContent: '', remove() {} }),
    head: { appendChild() {} },
  }
  try {
    mod.apply({
      effect(fn) {
        fn()
        return () => {}
      },
      slots: {
        inject: (key, callback) => {
          injected.push(key)
          callback() // 槽位已宣告：inject 立即執行回撥（未宣告時宿主不會呼叫）
          return () => {}
        },
        register: (options, component) => {
          registered.push({ ...options, component })
          return () => {}
        },
      },
    })
  } finally {
    delete global.document
  }
  assert.deepEqual(injected, ['settings.section', 'settings.section.icon'], '主入口先註冊，圖示在後')
  const section = registered.find((r) => r.name === 'settings.section')
  const icon = registered.find((r) => r.name === 'settings.section.icon')
  assert.ok(section && icon, '兩類貢獻都應註冊')
  assert.equal(icon.id, section.id, '圖示 id 必須與 section id 一致，否則宿主不渲染')
  assert.equal(section.label(), '歸檔工作階段', 'section 的 label 不受影響')
  const html = renderToString(h(icon.component, { size: 16 }))
  assert.ok(html.startsWith('<svg'), `圖示應是 svg，實際: ${html.slice(0, 80)}`)
  assert.ok(html.includes('viewBox="0 0 16 16"') && html.includes('width="16"') && html.includes('height="16"'), '16 的 viewBox，按宿主給的 size 渲染')
  assert.ok(html.includes('stroke-width="1.3"'), '與宿主 medium 檔圖示同粗細')
  assert.ok(!html.includes('stroke-linecap'), '與宿主圖示一致：預設平頭端點')
  assert.equal((html.match(/<path /g) || []).length, 5, '官方 trash-outline 是 5 段 path')
  assert.equal((html.match(/stroke="currentColor"/g) || []).length, 5, '每段 path 都用 currentColor')
  assert.ok(html.includes('aria-hidden="true"'), '裝飾性圖示應對讀屏隱藏')
  assert.ok(!html.includes('<text') && !html.includes('style='), '不含文字，也不帶內聯 style（與宿主圖示一致）')
  // 原始碼裡不應再有改宿主 DOM 的 hack（只查實際用法，註釋裡提及不算）
  assert.ok(!/new MutationObserver|typeof MutationObserver/.test(src), '不應再使用 MutationObserver')
  assert.ok(!src.includes('data-sd-nav'), '不應再給宿主導覽按鈕打 data-sd-nav 標記')
})

await test('圖示註冊失敗不影響主入口：section 仍註冊，降級為預設圖示並告警', async () => {
  const registered = []
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => warnings.push(args.map(String).join(' '))
  global.document = {
    createElement: () => ({ textContent: '', remove() {} }),
    head: { appendChild() {} },
  }
  try {
    mod.apply({
      effect(fn) {
        fn()
        return () => {}
      },
      slots: {
        inject: (key, callback) => callback(),
        register: (options, component) => {
          if (options.name === 'settings.section.icon') throw new Error('slot entry crashed')
          registered.push(options.name, component)
          return () => {}
        },
      },
    })
  } finally {
    console.warn = originalWarn
    delete global.document
  }
  assert.deepEqual(registered, ['settings.section', mod.ArchiveSettingsSection], 'section 必須照常註冊')
  assert.equal(warnings.length, 1, '應恰好告警一次')
  assert.ok(warnings[0].includes('導覽圖示註冊失敗') && warnings[0].includes('slot entry crashed'), warnings[0])
})

// ---- 首次載入失敗態：不能顯示成「沒有工作階段」 ----
await test('首次載入失敗：失敗態 + 重試，不顯示空態文案，錯誤只出現一次', () => {
  const html = renderToString(h(SettingsPage, { close: () => {}, currentId: 'x', initialListError: 'DSH 登入已失效' }))
  assert.ok(html.includes('工作階段清單載入失敗'), '失敗態標題')
  assert.ok(html.includes('DSH 登入已失效'), '顯示錯誤原因')
  assert.ok(html.includes('重試'), '重試按鈕')
  assert.ok(!html.includes('沒有已歸檔的工作階段'), '不應顯示空態文案')
  assert.equal(html.split('DSH 登入已失效').length - 1, 1, '錯誤原因只出現一次（頂部不再重複）')

  const all = renderToString(h(SettingsPage, { close: () => {}, currentId: 'x', initialTab: 'all', initialListError: 'boom' }))
  assert.ok(all.includes('工作階段清單載入失敗') && !all.includes('沒有可列出的工作階段'), '「全部工作階段」分頁同理')

  const trash = renderToString(h(SettingsPage, { close: () => {}, currentId: 'x', initialTab: 'trash', initialTrashError: 'boom' }))
  assert.ok(trash.includes('資源回收筒載入失敗') && !trash.includes('資源回收筒為空'), '資源回收筒分頁同理')
})

await test('已有資料時重新整理失敗：頂部錯誤行保留，清單照常渲染', () => {
  const html = renderToString(h(SettingsPage, {
    close: () => {}, currentId: 'x', initialList: [mkSession()], initialWorkspaces: [], initialListError: '重新整理失敗',
  }))
  assert.ok(html.includes('重新整理失敗'), '頂部錯誤行')
  assert.ok(!html.includes('工作階段清單載入失敗'), '已有資料時不走首次失敗態')
  assert.ok(html.includes('class="sd-row'), '清單照常渲染')
})

if (failed.length) {
  console.error(`\nFAILED: ${failed.join(', ')}`)
  process.exit(1)
}
console.log('\n渲染冒煙全部透過')
