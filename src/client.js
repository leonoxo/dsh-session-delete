/**
 * dsh-session-delete — Client half.
 *
 * 手寫 __ModuleLoader__ 包殼（與 tsdown 產物同構），零建構步驟。
 * 槽位：
 *   settings.section  設定頁「歸檔工作階段」管理頁（唯一入口）：
 *     · 歸檔工作階段（預設分頁）—— 已歸檔工作階段清單：線上還原（解除歸檔，側邊欄
 *       原分組立即可見）+ 單條刪除（兩步確認）+ 多選批次
 *     · 全部工作階段 —— 按工作區分組的全量清單，搜尋/篩選/批次刪除
 *     · 資源回收筒 —— 按名稱識別被刪工作階段，多選批次還原 / 永久刪除 / 一鍵清空
 *   settings.section.icon  上面這一行的導覽圖示（id 相同即匹配；舊版 DSH 未宣告
 *     該槽時不渲染，回退宿主預設圖示）
 *
 * 資料全部來自本機 Host API（/api/session-delete/*）；刪除目前開啟的工作階段後
 * 經 workspaces.startSession() 切到同工作區空白工作階段，UI 不懸空。
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-delete',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState } = React

    const PREFIX = '/api/session-delete'
    const HDR = 'x-dsh-plugin'

    // ---------- 互動樣式（注入 <style>，隨外掛停止移除） ----------
    const CSS = `
      @keyframes sdFade { from { opacity: 0; transform: translateY(2px) } to { opacity: 1; transform: translateY(0) } }
      @keyframes sdSpin { to { transform: rotate(360deg) } }
      .sd-fade { animation: sdFade .18s ease-out both }
      .sd-btn { transition: background .15s ease, border-color .15s ease, color .15s ease, transform .1s ease, opacity .15s ease }
      .sd-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-1)); border-color: var(--dsw-alias-border-l2) }
      .sd-btn:active:not(:disabled) { transform: scale(.96) }
      .sd-btn:disabled { opacity: .55; cursor: default }
      .sd-spin { display: inline-block; animation: sdSpin .8s linear infinite }
      /* 清單行：行間真實間距讓相鄰的選取背景彼此分開；選取/懸停樣式統一在類裡，
       * 避免 inline style 壓掉 :hover（選取行懸停加深的回饋不能丟）。 */
      .sd-row { border-radius: 6px; margin-bottom: 3px; transition: background .14s ease, box-shadow .14s ease }
      .sd-row:hover { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 6%, transparent) }
      /* 選取態三件套：品牌色底 + 3px 左側強調條 + 1px 內描邊——描邊讓選取行
       * 在密集清單裡「浮」出來，與僅變灰的懸停態拉開層級；切換有 0.14s 過渡。 */
      .sd-row.sd-sel {
        background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent);
        box-shadow:
          inset 3px 0 0 var(--dsw-alias-brand-primary),
          inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-brand-primary) 28%, transparent);
      }
      .sd-row.sd-sel:hover {
        background: color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent);
      }
      /* 核取方塊統一 14px：工作階段行/分組頭/資源回收筒行三處共用 .sd-check 類——
       * 尺寸規則掛在類上而非位置派生選擇器上，分組頭（非 .sd-row）不會漏；
       * 預設 13px 與顯式 14px 混用正是「分組的選擇框看起來更小」的原因。 */
      .sd-check { width: 14px; height: 14px; flex: none }
      /* 工作區分組頭：標籤化（小一號/加粗/次要色），吸頂 + 底部分隔線——
       * 長清單捲動時分組歸屬始終可見；與 13px/常規/主色的工作階段行形成清晰層級。 */
      .sd-grouphd {
        position: sticky;
        top: 0;
        z-index: 1;
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 7px 6px 5px 10px;
        margin-top: 8px;
        border-bottom: 1px solid var(--dsw-alias-border-l1);
        background: var(--dsw-alias-bg-layer-2);
        cursor: pointer;
      }
      .sd-grouphd:first-child { margin-top: 0 }
      .sd-grouphd:hover { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 5%, transparent) }
      /*
       * 捲動讓渡：官方設定面板把 section 內容放進 .options 容器（overflow-y:auto、
       * 普通 block）——按設計各 section 整體長高、容器捲動，tab 欄會跟著滾走。
       * 本頁啟用時（slot 錨點的直接子元素是 .sd-page）把該容器變成有界 flex 列並
       * 關掉自身捲動，讓頁面內部的清單區接管捲動、頭部區固定。
       * 選擇器只用結構（data-slot 錨點 + 類名），不依賴官方 CSS-module 雜湊類名。
       */
      div:has(> [data-slot="settings.section"] > .sd-page) {
        display: flex;
        flex-direction: column;
        overflow: hidden;
      }
      @media (prefers-reduced-motion: reduce) {
        .sd-fade, .sd-spin { animation: none !important }
        .sd-btn, .sd-row { transition: none !important }
      }
    `

    const T = {
      bg: 'var(--dsw-alias-bg-layer-2)',
      layer1: 'var(--dsw-alias-bg-layer-1)',
      border: 'var(--dsw-alias-border-l1)',
      border2: 'var(--dsw-alias-border-l2)',
      label: 'var(--dsw-alias-label-primary)',
      secondary: 'var(--dsw-alias-label-secondary)',
      brand: 'var(--dsw-alias-brand-primary)',
      ok: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      err: 'var(--dsw-alias-state-error-primary)',
    }

    // ---------- workspaces 使用者端服務（apply 時注入） ----------
    let workspacesService = null
    // 外掛 client ctx（apply 時記錄）：用於刪除/還原後重新整理宿主工作階段清單 store。
    let clientCtx = null

    /**
     * 讓操作方使用者端的 list store 重拉 session.list 基線。
     * 刪除冷工作階段後宿主不發任何幀，本使用者端 store 裡的殘留行只能靠基線重拉
     * 剪掉（mergeOrderedBaseline 會移除基線中不存在的 id）——不重新整理的話行雖
     * 被歸檔隱藏，卻仍留在記憶體裡。refresh 不在 ISessions 型別化介面上（具體
     * 類 SessionRuntime 的方法），故惰性解析 + 能力探測，失敗靜默。
     */
    function refreshClientSessionList() {
      try {
        const s = clientCtx?.sessions ?? clientCtx?.get?.('sessions')
        s?.refresh?.()?.catch?.(() => {})
      } catch {
        /* 能力缺失時跳過：歸檔隱藏本身已保證已刪工作階段不復活 */
      }
    }

    // ---------- 本機 API ----------
    async function api(path, options) {
      const res = await fetch(path, options)
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw Object.assign(new Error(data?.error?.message ?? `HTTP ${res.status}`), { data })
      return data
    }
    function post(path, body) {
      return api(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [HDR]: 'session-delete' },
        body: JSON.stringify(body ?? {}),
      })
    }

    // ---------- 批次刪除（返回統計與成功 id；命中目前工作階段時自動切走） ----------
    /**
     * 連帶感知（issue #5）：服務端預設連帶刪除所選工作階段的全部子代理子工作階段。
     * - 已隨某次連帶刪除的 id 記入 handled：同批後續顯式命中時按已刪跳過，
     *   不再對已消失的工作階段發無謂請求（否則整批被 404 計成失敗）；
     * - cascaded / skippedRunning 彙總進返回值，供通知展示。
     */
    async function deleteMany(ids, currentId, onProgress) {
      let ok = 0
      let failed = 0
      let cascaded = 0
      let message = null
      const okIds = []
      const skippedRunning = []
      const handled = new Set()
      let deletedCurrent = false
      const countId = (id) => {
        okIds.push(id)
        if (id === currentId) deletedCurrent = true
      }
      for (let i = 0; i < ids.length; i += 1) {
        const id = ids[i]
        if (handled.has(id)) {
          ok += 1
          countId(id)
          if (onProgress) onProgress(i + 1, ids.length)
          continue
        }
        try {
          const r = await post(`${PREFIX}/delete`, { id })
          ok += 1
          countId(id)
          const casc = r?.cascade ?? {}
          for (const c of casc.deleted ?? []) {
            handled.add(c.id)
            countId(c.id)
          }
          cascaded += (casc.deleted ?? []).length
          skippedRunning.push(...(casc.skippedRunning ?? []))
        } catch (e) {
          failed += 1
          if (message === null) message = `${shortId(id)}：${e?.message ?? e}`
        }
        if (onProgress) onProgress(i + 1, ids.length)
      }
      if (deletedCurrent && workspacesService) {
        try {
          workspacesService.startSession()
        } catch {}
      }
      return { ok, failed, message, okIds, cascaded, skippedRunning }
    }

    // ---------- 格式化 ----------
    function fmtSize(b) {
      if (b == null) return '—'
      if (b < 1024) return `${b} B`
      if (b < 1024 ** 2) return `${(b / 1024).toFixed(1)} KB`
      if (b < 1024 ** 3) return `${(b / 1024 ** 2).toFixed(1)} MB`
      return `${(b / 1024 ** 3).toFixed(2)} GB`
    }
    function fmtAgo(ms) {
      if (!ms) return '—'
      const s = Math.floor((Date.now() - ms) / 1000)
      if (s < 60) return '剛剛'
      const m = Math.floor(s / 60)
      if (m < 60) return `${m} 分鐘前`
      const hh = Math.floor(m / 60)
      if (hh < 48) return `${hh} 小時前`
      return `${Math.floor(hh / 24)} 天前`
    }
    function fmtDate(ms) {
      if (!ms) return '—'
      const d = new Date(ms)
      const p = (n) => String(n).padStart(2, '0')
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
    }
    function shortId(id) {
      return String(id ?? '').replace(/^session-/, '').slice(0, 8)
    }

    // ---------- 樣式片段 ----------
    const btnBase = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: 6,
      padding: '4px 10px',
      border: `1px solid ${T.border}`,
      borderRadius: 6,
      background: 'transparent',
      color: T.label,
      fontSize: 13,
      cursor: 'pointer',
      whiteSpace: 'nowrap',
    }
    const smallBtn = {
      ...btnBase,
      padding: '3px 9px',
      fontSize: 12,
    }
    const inputStyle = {
      padding: '4px 8px',
      border: `1px solid ${T.border}`,
      borderRadius: 6,
      background: T.layer1,
      color: T.label,
      fontSize: 13,
      outline: 'none',
      minWidth: 0,
    }
    const tagStyle = (color) => ({
      fontSize: 11,
      color,
      border: `1px solid ${color}`,
      borderRadius: 4,
      padding: '0 4px',
      lineHeight: '15px',
      flexShrink: 0,
      opacity: 0.9,
    })
    /**
     * 統一操作回饋通知：狀態點 + 標題 + 詳情 + 關閉。
     * ok 6 秒自動消失；warn/err 常駐直到手動關閉或下一次操作。
     */
    function NoticeBanner({ notice, onClose }) {
      if (!notice) return null
      const color = notice.kind === 'err' ? T.err : notice.kind === 'warn' ? T.warn : T.ok
      return h(
        'div',
        {
          className: 'sd-fade',
          style: {
            display: 'flex',
            alignItems: 'flex-start',
            gap: 8,
            margin: '10px 0 0',
            padding: '7px 10px',
            borderRadius: 8,
            flex: 'none',
            background: `color-mix(in srgb, ${color} 8%, transparent)`,
            border: `1px solid color-mix(in srgb, ${color} 30%, ${T.border})`,
          },
        },
        [
          h('span', { key: 'dot', style: { width: 7, height: 7, borderRadius: '50%', background: color, flexShrink: 0, marginTop: 5 } }),
          h(
            'div',
            { key: 'body', style: { flex: 1, minWidth: 0 } },
            [
              h('div', { key: 't', style: { fontSize: 13, fontWeight: 600, color: T.label, lineHeight: '20px', wordBreak: 'break-word' } }, notice.title),
              notice.detail
                ? h('div', { key: 'd', style: { fontSize: 12, color: T.secondary, lineHeight: '18px', marginTop: 2, wordBreak: 'break-word' } }, notice.detail)
                : null,
            ].filter(Boolean),
          ),
          h(
            'button',
            {
              key: 'x',
              className: 'sd-btn',
              onClick: onClose,
              title: '關閉',
              style: { border: 'none', background: 'transparent', color: T.secondary, cursor: 'pointer', padding: '0 2px', fontSize: 12, lineHeight: '18px', flexShrink: 0 },
            },
            '✕',
          ),
        ],
      )
    }

    /** 單條兩步確認刪除按鈕：第一次點選武裝（變紅），4 秒內再點執行。 */
    function ArmDeleteButton({ armed, onArm, onFire, busy, label = '刪除', hint }) {
      return h(
        'button',
        {
          className: 'sd-btn',
          style: {
            ...smallBtn,
            background: armed ? T.err : 'transparent',
            borderColor: armed ? T.err : T.border,
            color: armed ? '#fff' : T.label,
            fontWeight: armed ? 600 : 400,
          },
          disabled: busy,
          title: hint,
          onClick: armed ? onFire : onArm,
        },
        armed ? '確認刪除' : label,
      )
    }

    // =========================================================================
    // 設定頁
    // =========================================================================
    function SettingsPage(props) {
      const currentId = props?.currentId

      // 可選 initial* 用於測試注入（生產恆為 undefined → 走 fetch 載入），
      // 讓渲染測試能確定性覆蓋「有資料」的分支（頁尾/行/分組頭等）。
      const [tab, setTab] = useState(props?.initialTab ?? 'archived') // archived | all | trash
      const [list, setList] = useState(props?.initialList ?? null)
      const [workspaces, setWorkspaces] = useState(props?.initialWorkspaces ?? [])
      const [trash, setTrash] = useState(props?.initialTrash ?? null)
      // 按資料域獨立的載入/錯誤狀態：資源回收筒後臺重新整理不會干擾工作階段分頁的按鈕與錯誤提示
      const [listLoading, setListLoading] = useState(props?.initialListLoading ?? false)
      const [listError, setListError] = useState(props?.initialListError ?? null)
      // 串流清單進度：{ count, total }——count 為已到達的工作階段行數，total 來自
      // 首行 meta。僅首次載入（list === null）時展示，靜默重新整理不顯示。
      const [listProgress, setListProgress] = useState(props?.initialListProgress ?? null)
      const [trashLoading, setTrashLoading] = useState(props?.initialTrashLoading ?? false)
      const [trashError, setTrashError] = useState(props?.initialTrashError ?? null)
      // 宿主 /list 回報的線上解除歸檔能力（registry 內部狀態機可用性）；
      // 舊版 DSH 為 false：隱藏還原入口，保留離線 unhide 指引
      const [unarchiveSupported, setUnarchiveSupported] = useState(props?.initialUnarchiveSupported ?? true)
      const [query, setQuery] = useState('')
      const [filter, setFilter] = useState('active') // active | archived | stale30 | all（僅 all 分頁）
      const [selected, setSelected] = useState(new Set())
      const [busy, setBusy] = useState(false)
      const [progress, setProgress] = useState(null)
      const [notice, setNotice] = useState(null) // { kind: 'ok'|'warn'|'err', title, detail, at }
      const [arm, setArm] = useState(null) // 單條兩步確認的目標（工作階段 id 或資源回收筒項目名）
      const [purgeAllArmed, setPurgeAllArmed] = useState(false)

      // ok 類通知 6 秒自動消失（warn/err 常駐，直到手動關閉或下一次操作）
      useEffect(() => {
        if (!notice || notice.kind !== 'ok') return
        const timer = setTimeout(() => setNotice(null), 6000)
        return () => clearTimeout(timer)
      }, [notice?.at])

      /**
       * 串流取得全量清單（/list-stream，NDJSON 逐行）：
       * 首行 meta 帶 total（即時知道總量）與 workspaces；隨後每算完一個工作階段推
       * 一行。行到達即更新計數（首次載入時居中動畫顯示「已載入 N / M」），
       * 全部到齊後使用者端按 mtimeMs 降序排序一次性渲染（與舊 /list 的服務端
       * 排序同序，避免串流期間行序閃跳）。已有資料時靜默重新整理：保留舊清單，
       * 僅右上角 ↻ 旋轉。
       */
      async function loadList() {
        setListLoading(true)
        setListError(null)
        if (list === null) setListProgress({ count: 0, total: null })
        try {
          const resp = await fetch(`${PREFIX}/list-stream`)
          if (!resp.ok || !resp.body) {
            let message = `HTTP ${resp.status}`
            try {
              const data = await resp.json().catch(() => ({}))
              if (data?.error?.message) message = data.error.message
            } catch {
              /* 非 JSON 錯誤體保留 HTTP 狀態碼文案 */
            }
            throw new Error(message)
          }
          const rows = []
          const reader = resp.body.getReader()
          const decoder = new TextDecoder()
          let buf = ''
          for (;;) {
            const { done, value } = await reader.read()
            if (value) buf += decoder.decode(value, { stream: true })
            const lines = buf.split('\n')
            buf = lines.pop() ?? ''
            for (const line of lines) {
              if (!line.trim()) continue
              const msg = JSON.parse(line)
              if (msg.type === 'meta') {
                setWorkspaces(msg.workspaces ?? [])
                setUnarchiveSupported(msg.unarchiveSupported === true)
                setListProgress((p) => ({ count: p?.count ?? 0, total: msg.total }))
              } else if (msg.type === 'session') {
                rows.push(msg.session)
                setListProgress((p) => ({ count: rows.length, total: p?.total ?? null }))
              } else if (msg.type === 'error') {
                throw new Error(String(msg.message ?? '串流載入失敗'))
              }
              // 'done'：迴圈自然結束，無需處理
            }
            if (done) break
          }
          rows.sort((a, b) => (b.mtimeMs ?? 0) - (a.mtimeMs ?? 0))
          setList(rows)
        } catch (e) {
          setListError(String(e?.message ?? e))
        } finally {
          setListLoading(false)
          setListProgress(null)
        }
      }
      async function loadTrash() {
        setTrashLoading(true)
        setTrashError(null)
        try {
          const data = await api(`${PREFIX}/trash`)
          setTrash(data.items ?? [])
        } catch (e) {
          setTrashError(String(e?.message ?? e))
        } finally {
          setTrashLoading(false)
        }
      }

      useEffect(() => {
        setNotice(null)
        setArm(null)
        setSelected(new Set())
        // 僅首次（資料為 null）取得；已有資料直接展示——刪除/還原後各動作
        // 已顯式調 loadList/loadTrash 同步，分頁來回切換不再重拉（要重新整理點 ↻）。
        if (tab === 'trash') {
          if (trash === null) loadTrash()
          return
        }
        if (list === null) {
          loadList()
          // 預載資源回收筒計數：首開即有「資源回收筒 (N)」徽標，刪除後能立即遞增
          if (trash === null) loadTrash()
        }
      }, [tab])

      // 4 秒未確認自動解除武裝
      useEffect(() => {
        if (arm === null && !purgeAllArmed) return
        const t = setTimeout(() => {
          setArm(null)
          setPurgeAllArmed(false)
        }, 4000)
        return () => clearTimeout(t)
      }, [arm, purgeAllArmed])

      // ---------- 動作 ----------
      /** 刪除成功後本地移除對應行，並同步資源回收筒狀態（分頁徽標即時反映新刪項目）。 */
      function removeDeletedLocally(okIds) {
        if (okIds.length === 0) return
        if (list !== null) {
          const gone = new Set(okIds)
          setList(list.filter((s) => !gone.has(s.id)))
        }
        loadTrash() // 1ms 級介面；trash 從 null→有值 後「資源回收筒 (N)」徽標立即出現/更新
        refreshClientSessionList() // 剪掉本使用者端 list store 裡的殘留行
      }
      /** 線上解除歸檔成功後本地把對應行標記為未歸檔：離開歸檔分頁、徽標即時遞減。 */
      function markUnarchivedLocally(okIds) {
        if (okIds.length === 0 || list === null) return
        const done = new Set(okIds)
        setList(list.map((s) => (done.has(s.id) ? { ...s, archived: false } : s)))
      }
      /** 成功刪除的工作階段體積合計（按刪除前清單精確計算）。 */
      const sizeById = new Map((list ?? []).map((s) => [s.id, s.sizeBytes ?? 0]))
      const freedOf = (okIds) => okIds.reduce((acc, id) => acc + (sizeById.get(id) ?? 0), 0)
      const at = () => Date.now()
      /** 連帶結果字尾（issue #5）：連帶刪除數 + 執行中跳過數（無連帶時為空串）。 */
      const cascadeNote = (r) => {
        const parts = []
        if (r.cascaded > 0) parts.push(`連帶刪除 ${r.cascaded} 個子代理工作階段`)
        if ((r.skippedRunning ?? []).length > 0) parts.push(`${r.skippedRunning.length} 個子代理執行中已跳過`)
        return parts.length > 0 ? ` · ${parts.join(' · ')}` : ''
      }

      async function fireSingleDelete(id) {
        setArm(null)
        setBusy(true)
        const title = (list ?? []).find((s) => s.id === id)?.title
        try {
          const r = await deleteMany([id], currentId)
          if (r.ok > 0) {
            setNotice({
              kind: (r.skippedRunning ?? []).length > 0 ? 'warn' : 'ok',
              title: `已刪除「${title || shortId(id)}」`,
              detail: `已移入資源回收筒（${fmtSize(freedOf(r.okIds))}）${cascadeNote(r)} · 側邊欄已隱藏 · 可在「資源回收筒」分頁還原`,
              at: at(),
            })
          } else {
            setNotice({ kind: 'err', title: '刪除失敗', detail: r.message, at: at() })
          }
          removeDeletedLocally(r.okIds)
        } finally {
          setBusy(false)
          setSelected(new Set())
        }
      }
      async function fireBatchDelete(ids) {
        setArm(null)
        setBusy(true)
        setProgress({ done: 0, total: ids.length })
        try {
          const r = await deleteMany(ids, currentId, (done, total) => setProgress({ done, total }))
          if (r.failed === 0) {
            setNotice({
              kind: (r.skippedRunning ?? []).length > 0 ? 'warn' : 'ok',
              title: `已刪除 ${r.ok} 個工作階段 · 釋放 ${fmtSize(freedOf(r.okIds))}`,
              detail: `已移入資源回收筒${cascadeNote(r)} · 側邊欄已隱藏 · 可在「資源回收筒」分頁還原`,
              at: at(),
            })
          } else if (r.ok > 0) {
            setNotice({
              kind: 'warn',
              title: `已刪除 ${r.ok} 個 · ${r.failed} 個失敗`,
              detail: `成功部分已入資源回收筒；第一筆失敗：${r.message}`,
              at: at(),
            })
          } else {
            setNotice({ kind: 'err', title: `全部刪除失敗（${r.failed} 個）`, detail: r.message, at: at() })
          }
          removeDeletedLocally(r.okIds)
        } finally {
          setBusy(false)
          setProgress(null)
          setSelected(new Set())
        }
      }
      async function fireSingleUnarchive(id) {
        setBusy(true)
        const title = (list ?? []).find((s) => s.id === id)?.title
        try {
          await post(`${PREFIX}/unarchive`, { id })
          markUnarchivedLocally([id])
          setNotice({
            kind: 'ok',
            title: `已還原「${title || shortId(id)}」`,
            detail: '已解除歸檔 · 側邊欄原分組立即可見',
            at: at(),
          })
        } catch (e) {
          const code = e?.data?.error?.code
          setNotice({
            kind: code === 'UNSUPPORTED' ? 'warn' : 'err',
            title: '還原失敗',
            detail: String(e?.message ?? e),
            at: at(),
          })
        } finally {
          setBusy(false)
        }
      }
      async function fireBatchUnarchive(ids) {
        setBusy(true)
        setProgress({ done: 0, total: ids.length, label: '還原中' })
        let ok = 0
        let failed = 0
        let message = null
        const okIds = []
        try {
          for (let i = 0; i < ids.length; i += 1) {
            const id = ids[i]
            try {
              await post(`${PREFIX}/unarchive`, { id })
              ok += 1
              okIds.push(id)
            } catch (e) {
              failed += 1
              if (message === null) message = `${shortId(id)}：${e?.message ?? e}`
            }
            setProgress({ done: i + 1, total: ids.length, label: '還原中' })
          }
          markUnarchivedLocally(okIds)
          if (failed === 0) {
            setNotice({ kind: 'ok', title: `已還原 ${ok} 個工作階段`, detail: '已解除歸檔 · 側邊欄原分組立即可見', at: at() })
          } else if (ok > 0) {
            setNotice({ kind: 'warn', title: `已還原 ${ok} 個 · ${failed} 個失敗`, detail: `第一筆失敗：${message}`, at: at() })
          } else {
            setNotice({ kind: 'err', title: `全部還原失敗（${failed} 個）`, detail: message, at: at() })
          }
        } finally {
          setBusy(false)
          setProgress(null)
          setSelected(new Set())
        }
      }
      async function fireRestore(entry) {
        setArm(null)
        setBusy(true)
        try {
          const r = await post(`${PREFIX}/restore`, { entry })
          // 連帶還原（issue #5）：隨該工作階段一併刪除的子代理工作階段被服務端帶回來
          const casc = (r?.cascadeRestored ?? []).length > 0 ? ` · 連帶還原 ${r.cascadeRestored.length} 個子代理工作階段` : ''
          if (r.stillArchived) {
            setNotice({
              kind: 'warn',
              title: `檔案已還原（${shortId(r.id ?? '')}）`,
              detail: `目前 DSH 版本無法線上解除歸檔；永久找回見 README 的 unhide 步驟${casc}`,
              at: at(),
            })
          } else {
            setNotice({ kind: 'ok', title: `已還原（${shortId(r.id ?? '')}）`, detail: `已解除歸檔 · 側邊欄原分組立即可見${casc}`, at: at() })
          }
        } catch (e) {
          setNotice({ kind: 'err', title: '還原失敗', detail: String(e?.message ?? e), at: at() })
        } finally {
          setBusy(false)
          await loadTrash()
          loadList() // 還原的工作階段回到清單（歸檔分頁/全部分頁與徽標同步）
          refreshClientSessionList() // 拉最新基線，讓還原的工作階段行資料與磁碟一致
        }
      }
      async function firePurge(entry) {
        setArm(null)
        setBusy(true)
        try {
          await post(`${PREFIX}/purge`, { entry })
          setNotice({ kind: 'ok', title: '已永久刪除 1 項', detail: '資源回收筒中已無法復原', at: at() })
        } catch (e) {
          setNotice({ kind: 'err', title: '永久刪除失敗', detail: String(e?.message ?? e), at: at() })
        } finally {
          setBusy(false)
          await loadTrash()
        }
      }
      async function firePurgeAll() {
        setPurgeAllArmed(false)
        setBusy(true)
        try {
          const r = await post(`${PREFIX}/purge`, { all: true })
          setNotice({ kind: 'ok', title: `已清空資源回收筒（${r.count ?? 0} 項）`, detail: null, at: at() })
        } catch (e) {
          setNotice({ kind: 'err', title: '清空失敗', detail: String(e?.message ?? e), at: at() })
        } finally {
          setBusy(false)
          await loadTrash()
        }
      }
      /** 批次還原資源回收筒項目：檔案歸位 + 自動解除歸檔，逐條容錯。 */
      async function fireBatchRestore(entries) {
        setArm(null)
        setBusy(true)
        setProgress({ done: 0, total: entries.length, label: '還原中' })
        let ok = 0
        let failed = 0
        let message = null
        try {
          for (let i = 0; i < entries.length; i += 1) {
            try {
              await post(`${PREFIX}/restore`, { entry: entries[i] })
              ok += 1
            } catch (e) {
              failed += 1
              if (message === null) message = String(e?.message ?? e)
            }
            setProgress({ done: i + 1, total: entries.length, label: '還原中' })
          }
          if (failed === 0) {
            setNotice({
              kind: 'ok',
              title: `已還原 ${ok} 項`,
              detail: unarchiveSupported ? '已解除歸檔 · 側邊欄原分組立即可見' : '檔案已歸位；解除歸檔見「歸檔工作階段」分頁',
              at: at(),
            })
          } else if (ok > 0) {
            setNotice({ kind: 'warn', title: `已還原 ${ok} 項 · ${failed} 項失敗`, detail: `第一筆失敗：${message}`, at: at() })
          } else {
            setNotice({ kind: 'err', title: `全部還原失敗（${failed} 項）`, detail: message, at: at() })
          }
        } finally {
          setBusy(false)
          setProgress(null)
          setSelected(new Set())
          await loadTrash()
          loadList()
          refreshClientSessionList()
        }
      }
      /** 批次永久刪除所選項目（兩步確認後進入）。 */
      async function fireBatchPurgeSelected() {
        const entries = [...selected]
        setArm(null)
        setBusy(true)
        setProgress({ done: 0, total: entries.length, label: '永久刪除中' })
        let ok = 0
        let failed = 0
        let message = null
        try {
          for (let i = 0; i < entries.length; i += 1) {
            try {
              await post(`${PREFIX}/purge`, { entry: entries[i] })
              ok += 1
            } catch (e) {
              failed += 1
              if (message === null) message = String(e?.message ?? e)
            }
            setProgress({ done: i + 1, total: entries.length, label: '永久刪除中' })
          }
          if (failed === 0) {
            setNotice({ kind: 'ok', title: `已永久刪除 ${ok} 項`, detail: '資源回收筒中已無法復原', at: at() })
          } else if (ok > 0) {
            setNotice({ kind: 'warn', title: `已永久刪除 ${ok} 項 · ${failed} 項失敗`, detail: `第一筆失敗：${message}`, at: at() })
          } else {
            setNotice({ kind: 'err', title: `全部永久刪除失敗（${failed} 項）`, detail: message, at: at() })
          }
        } finally {
          setBusy(false)
          setProgress(null)
          setSelected(new Set())
          await loadTrash()
        }
      }

      // ---------- 資料檢視 ----------
      const sessions = list ?? []
      const archivedSessions = sessions.filter((s) => s.archived)
      // 孤兒工作階段數（issue #5）：>0 時「全部工作階段」工具條出現「孤兒」篩選按鈕
      const orphanCount = sessions.filter((s) => s.orphan).length
      const q = query.trim().toLowerCase()
      const now = Date.now()
      const filteredAll = sessions.filter((s) => {
        if (filter === 'active' && s.archived) return false
        if (filter === 'archived' && !s.archived) return false
        if (filter === 'orphan' && !s.orphan) return false
        if (filter === 'stale30' && now - (s.mtimeMs ?? 0) < 30 * 86400000) return false
        if (q && !`${s.title ?? ''}\n${s.id}`.toLowerCase().includes(q)) return false
        return true
      })

      const toggle = (id) => {
        // 批次刪除/永久刪除處於武裝態時改選集會讓按鈕計數失真——直接解除武裝
        if (arm === 'trash-sel' || arm === 'sel:del') setArm(null)
        setSelected((prev) => {
          const next = new Set(prev)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }
      const toggleGroup = (groupSessions) => {
        if (arm === 'sel:del') setArm(null)
        setSelected((prev) => {
          const next = new Set(prev)
          const allIn = groupSessions.every((s) => next.has(s.id))
          for (const s of groupSessions) {
            if (allIn) next.delete(s.id)
            else next.add(s.id)
          }
          return next
        })
      }

      const groups = new Map()
      for (const s of filteredAll) {
        const key = s.cwd ?? '(無目錄)'
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(s)
      }
      const groupMeta = (key) => {
        const ws = workspaces.find((w) => w.path === key)
        const name = ws?.title || (key === '(無目錄)' ? key : key.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || key)
        return { name, path: key }
      }

      const tabBtn = (id, label, count) => {
        const active = tab === id
        return h(
          'button',
          {
            key: id,
            className: 'sd-btn',
            style: {
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              padding: '3px 10px',
              border: 'none',
              borderRadius: 6,
              background: active ? 'color-mix(in srgb, var(--dsw-alias-brand-primary) 15%, transparent)' : 'transparent',
              color: active ? T.brand : T.secondary,
              fontWeight: active ? 600 : 400,
              fontSize: 13,
              lineHeight: '20px',
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            },
            onClick: () => setTab(id),
          },
          [
            h('span', { key: 'l' }, label),
            count !== undefined && count !== null
              ? h('span', { key: 'c', style: { fontSize: 11, opacity: 0.8, fontVariantNumeric: 'tabular-nums' } }, String(count))
              : null,
          ].filter(Boolean),
        )
      }

      const selectedBytes = (rows) => rows.filter((s) => selected.has(s.id)).reduce((acc, s) => acc + (s.sizeBytes ?? 0), 0)

      // ---------- 行渲染 ----------
      /** 工作階段行：整行可點選切換選取（核取方塊/操作按鈕自身阻止冒泡）。選取態樣式見 .sd-sel。 */
      const sessionRow = (s, opts) => {
        const isSel = selected.has(s.id)
        return h(
          'div',
          {
            key: s.id,
            className: isSel ? 'sd-row sd-sel' : 'sd-row',
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: opts?.indent ? '4px 6px 4px 22px' : '4px 6px 4px 10px',
              cursor: 'pointer',
              minHeight: 32,
            },
            onClick: () => toggle(s.id),
          },
          [
            h('input', {
              key: 'c',
              type: 'checkbox',
              className: 'sd-check',
              checked: selected.has(s.id),
              onChange: () => toggle(s.id),
              onClick: (e) => e.stopPropagation(),
              style: { accentColor: T.brand, cursor: 'pointer' },
            }),
            h(
              'span',
              { key: 't', style: { fontSize: 13, color: T.label, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 }, title: `${s.title ?? '未命名'}\n${s.id}\n${s.cwd ?? ''}` },
              s.title || `未命名 · ${shortId(s.id)}`,
            ),
            s.running ? h('span', { key: 'r', style: tagStyle(T.err) }, '執行中') : null,
            s.live && !s.running ? h('span', { key: 'lv', style: tagStyle(T.brand) }, '開啟中') : null,
            s.origin === 'subagent' ? h('span', { key: 'sa', style: tagStyle(T.warn) }, '子代理') : null,
            s.subagents > 0
              ? h('span', { key: 'sc', style: tagStyle(T.brand), title: '刪除該工作階段時會一併移入資源回收筒（可在資源回收筒一併還原）' }, `子工作階段 ×${s.subagents}`)
              : null,
            s.orphan ? h('span', { key: 'or', style: tagStyle(T.err), title: '父工作階段已不在磁碟：這是歷史刪除遺留的孤兒工作階段，可安全刪除' }, '孤兒') : null,
            h('span', { key: 'm', title: fmtDate(s.mtimeMs), style: { fontSize: 11, color: T.secondary, flexShrink: 0, width: 64, textAlign: 'right' } }, fmtAgo(s.mtimeMs)),
            h('span', { key: 's', style: { fontSize: 11, color: T.secondary, flexShrink: 0, width: 64, textAlign: 'right', fontVariantNumeric: 'tabular-nums' } }, fmtSize(s.sizeBytes)),
            opts?.restore
              ? h(
                  'span',
                  { key: 'rw', onClick: (e) => e.stopPropagation(), style: { display: 'inline-flex', flexShrink: 0 } },
                  h('button', {
                    className: 'sd-btn',
                    style: { ...smallBtn, borderColor: `color-mix(in srgb, ${T.brand} 45%, ${T.border})`, color: T.brand },
                    disabled: busy,
                    title: '解除歸檔：工作階段立即回到側邊欄原分組',
                    onClick: () => fireSingleUnarchive(s.id),
                  }, '還原'),
                )
              : null,
            opts?.singleDelete
              ? h(
                  'span',
                  { key: 'dw', onClick: (e) => e.stopPropagation(), style: { display: 'inline-flex', flexShrink: 0 } },
                  h(ArmDeleteButton, {
                    armed: arm === s.id,
                    onArm: () => setArm(s.id),
                    onFire: () => fireSingleDelete(s.id),
                    busy,
                    hint: s.subagents > 0
                      ? `刪除後移入資源回收筒，並連帶其 ${s.subagents} 個子代理子工作階段；均可在「資源回收筒」分頁一併還原`
                      : '刪除後移入資源回收筒並保持側邊欄隱藏，可在「資源回收筒」分頁還原',
                  }),
                )
              : null,
          ].filter(Boolean),
        )
      }

      /** 資源回收筒行：與工作階段行同款多選互動（整行點選選取，按鈕阻止冒泡）。
       * 主文字優先顯示工作階段名（刪除時隨 meta.json 帶入），舊項目無標題回退 id。 */
      const trashRow = (it) => {
        const isSel = selected.has(it.entry)
        return h(
          'div',
          {
            key: it.entry,
            className: isSel ? 'sd-row sd-sel' : 'sd-row',
            style: { display: 'flex', alignItems: 'center', gap: 8, padding: '5px 6px 5px 10px', minHeight: 32, cursor: 'pointer' },
            onClick: () => toggle(it.entry),
          },
          [
            h('input', {
              key: 'c',
              type: 'checkbox',
              className: 'sd-check',
              checked: isSel,
              onChange: () => toggle(it.entry),
              onClick: (e) => e.stopPropagation(),
              style: { accentColor: T.brand, cursor: 'pointer' },
            }),
            h(
              'span',
              { key: 't', style: { fontSize: 13, color: T.label, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 }, title: `${it.title ?? ''}\n${it.id}\n${it.cwd ?? ''}` },
              it.title || it.id,
            ),
            it.origin === 'subagent'
              ? h('span', { key: 'sa', style: tagStyle(T.warn), title: it.cascadeOf ? '隨主工作階段一併刪除的子代理工作階段；還原主工作階段時會一併還原' : '子代理工作階段' }, '子代理')
              : null,
            h('span', { key: 'm', title: it.trashedAt ?? '', style: { fontSize: 11, color: T.secondary, flexShrink: 0, width: 64, textAlign: 'right' } }, fmtAgo(it.trashedAt ? Date.parse(it.trashedAt) : 0)),
            h('span', { key: 's', style: { fontSize: 11, color: T.secondary, flexShrink: 0, width: 64, textAlign: 'right', fontVariantNumeric: 'tabular-nums' } }, fmtSize(it.sizeBytes)),
            h(
              'span',
              { key: 'rw', onClick: (e) => e.stopPropagation(), style: { display: 'inline-flex', flexShrink: 0 } },
              h('button', { className: 'sd-btn', style: { ...smallBtn, borderColor: `color-mix(in srgb, ${T.brand} 45%, ${T.border})`, color: T.brand }, disabled: busy, onClick: () => fireRestore(it.entry) }, '還原'),
            ),
            h(
              'span',
              { key: 'pw', onClick: (e) => e.stopPropagation(), style: { display: 'inline-flex', flexShrink: 0 } },
              h(ArmDeleteButton, {
                armed: arm === `t:${it.entry}`,
                onArm: () => setArm(`t:${it.entry}`),
                onFire: () => firePurge(it.entry),
                busy,
                label: '永久刪除',
              }),
            ),
          ],
        )
      }

      // ---------- 分頁內容（僅捲動清單區） ----------
      /**
       * 首次載入的居中過渡動畫：在捲動區（flex:1 定高）內水平垂直居中。
       * spinner 下方顯示主文案，串流清單再下方顯示真實進度「已載入 N / M 個工作階段」。
       */
      function CenterLoading({ label, count, total }) {
        return h(
          'div',
          { style: { height: '100%', minHeight: 160, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10 } },
          [
            h('span', { key: 'i', className: 'sd-spin', style: { fontSize: 24, lineHeight: 1, color: T.secondary } }, '↻'),
            h('div', { key: 't', style: { fontSize: 13, color: T.secondary } }, label),
            count !== undefined && count !== null
              ? h(
                  'div',
                  { key: 'c', style: { fontSize: 12, color: 'var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))', fontVariantNumeric: 'tabular-nums' } },
                  `已載入 ${count}${typeof total === 'number' ? ` / ${total}` : ''} 個工作階段`,
                )
              : null,
          ],
        )
      }

      /**
       * 首次載入失敗態（資料仍為 null 時請求出錯）。不能落到各分頁的空態文案：
       * 對刪除工具來說，「紅字報錯 + 沒有工作階段」容易被讀成資料丟了。已有資料時的
       * 重新整理失敗不走這裡——舊清單保持可操作，錯誤仍顯示在頁面頂部那一行。
       */
      function LoadFailed({ title, message, onRetry }) {
        return h('div', { style: { fontSize: 13, color: T.secondary, padding: '8px 0', lineHeight: '20px' } }, [
          h('div', { key: 't', style: { color: T.err, fontWeight: 600 } }, title),
          message ? h('div', { key: 'm', style: { marginTop: 4 } }, message) : null,
          h('button', { key: 'r', className: 'sd-btn', style: { ...smallBtn, marginTop: 8 }, onClick: onRetry }, '重試'),
        ])
      }
      const LIST_FAILED_TITLE = '工作階段清單載入失敗，尚未讀取到任何資料。'

      function ArchivedTab() {
        if (listLoading && list === null) return h(CenterLoading, { label: '正在讀取工作階段資料', count: listProgress?.count, total: listProgress?.total })
        if (list === null && listError) return h(LoadFailed, { title: LIST_FAILED_TITLE, message: listError, onRetry: loadList })
        if (archivedSessions.length === 0) {
          return h('div', { style: { fontSize: 13, color: T.secondary, padding: '8px 0', lineHeight: '20px' } }, [
            h('div', { key: 'a' }, '沒有已歸檔的工作階段。'),
            h('div', { key: 'b', style: { marginTop: 4 } }, '在側邊欄工作階段上右鍵「歸檔工作階段」後，可在此處真正刪除其磁碟記錄。'),
          ])
        }
        return h('div', null, archivedSessions.map((s) => sessionRow(s, { singleDelete: true, restore: unarchiveSupported })))
      }

      function AllTab() {
        if (listLoading && list === null) return h(CenterLoading, { label: '正在讀取工作階段資料', count: listProgress?.count, total: listProgress?.total })
        if (list === null && listError) return h(LoadFailed, { title: LIST_FAILED_TITLE, message: listError, onRetry: loadList })
        if (sessions.length === 0) return h('div', { style: { fontSize: 13, color: T.secondary, padding: '8px 0' } }, '沒有可列出的工作階段')
        return h(
          'div',
          null,
          groups.size === 0
            ? h('div', { key: 'e', style: { fontSize: 13, color: T.secondary, padding: '8px 0' } }, '目前篩選條件下沒有工作階段')
            : [...groups].map(([key, groupSessions]) => {
                const meta = groupMeta(key)
                return h(
                  'div',
                  { key: `g:${key}` },
                  [
                    h('div', {
                      key: 'h',
                      className: 'sd-grouphd',
                      onClick: () => toggleGroup(groupSessions),
                    }, [
                      h('input', {
                        key: 'c',
                        type: 'checkbox',
                        className: 'sd-check',
                        checked: groupSessions.every((s) => selected.has(s.id)),
                        onChange: () => toggleGroup(groupSessions),
                        onClick: (e) => e.stopPropagation(),
                        style: { accentColor: T.brand, cursor: 'pointer' },
                      }),
                      h('span', { key: 'n', style: { fontSize: 12, fontWeight: 600, color: T.secondary, letterSpacing: 0.3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: meta.path }, meta.name),
                      h('span', { key: 'i', style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))', flexShrink: 0 } }, `${groupSessions.length} 工作階段 · ${fmtSize(groupSessions.reduce((a, s) => a + (s.sizeBytes ?? 0), 0))}`),
                    ]),
                    ...groupSessions.map((s) => sessionRow(s, { indent: true, singleDelete: true, restore: s.archived && unarchiveSupported })),
                  ],
                )
              }),
        )
      }

      function TrashTab() {
        if (trashLoading && trash === null) return h(CenterLoading, { label: '正在讀取資源回收筒' })
        if (trash === null && trashError) {
          return h(LoadFailed, { title: '資源回收筒載入失敗，尚未讀取到任何資料。', message: trashError, onRetry: loadTrash })
        }
        const items = trash ?? []
        return h(
          'div',
          null,
          items.length === 0
            ? h('div', { key: 'e', style: { fontSize: 13, color: T.secondary, padding: '8px 0' } }, '資源回收筒為空')
            : items.map((it) => trashRow(it)),
        )
      }

      // ---------- 底部操作條 ----------
      function Footer() {
        if (tab === 'trash') {
          const items = trash ?? []
          if (items.length === 0) return null
          const selItems = items.filter((i) => selected.has(i.entry))
          const allSelected = items.every((i) => selected.has(i.entry))
          const purgeSelArmed = arm === 'trash-sel'
          return h(
            'div',
            { style: { borderTop: `1px solid ${T.border}`, paddingTop: 8, marginTop: 8, flex: 'none' } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } }, [
              h(
                'span',
                { key: 'n', style: { fontSize: 12, color: T.secondary } },
                busy
                  ? `${progress?.label ?? '處理中'} ${progress?.done ?? 0}/${progress?.total ?? 0}`
                  : selected.size > 0
                    ? `已選 ${selected.size} 項 · ${fmtSize(selItems.reduce((a, i) => a + (i.sizeBytes ?? 0), 0))}`
                    : `${items.length} 項 · ${fmtSize(items.reduce((a, i) => a + (i.sizeBytes ?? 0), 0))}`,
              ),
              h(
                'button',
                { key: 'all', className: 'sd-btn', style: smallBtn, disabled: busy || trashLoading, onClick: () => setSelected(allSelected ? new Set() : new Set(items.map((i) => i.entry))) },
                allSelected ? '取消全選' : `全選 (${items.length})`,
              ),
              selected.size > 0
                ? h('button', { key: 'c', className: 'sd-btn', style: smallBtn, disabled: busy, onClick: () => setSelected(new Set()) }, '清除')
                : null,
              h(
                'button',
                {
                  key: 'r',
                  className: 'sd-btn',
                  style: { ...smallBtn, borderColor: `color-mix(in srgb, ${T.brand} 45%, ${T.border})`, color: T.brand, fontWeight: 600 },
                  disabled: busy || selected.size === 0,
                  title: '還原所選：檔案歸位並解除歸檔',
                  onClick: () => fireBatchRestore([...selected]),
                },
                `還原所選 (${selected.size})`,
              ),
              h(
                'button',
                {
                  key: 'ps',
                  className: 'sd-btn',
                  style: { ...smallBtn, marginLeft: 'auto', background: purgeSelArmed ? T.err : 'transparent', borderColor: purgeSelArmed ? T.err : T.border, color: purgeSelArmed ? '#fff' : T.err, fontWeight: 600 },
                  disabled: busy || selected.size === 0,
                  onClick: () => (purgeSelArmed ? fireBatchPurgeSelected() : setArm('trash-sel')),
                },
                purgeSelArmed ? `確認永久刪除 (${selected.size})` : `永久刪除所選 (${selected.size})`,
              ),
              h(
                'button',
                {
                  key: 'p',
                  className: 'sd-btn',
                  style: { ...smallBtn, background: purgeAllArmed ? T.err : 'transparent', borderColor: purgeAllArmed ? T.err : T.border, color: purgeAllArmed ? '#fff' : T.err, fontWeight: 600 },
                  disabled: busy,
                  onClick: () => (purgeAllArmed ? firePurgeAll() : setPurgeAllArmed(true)),
                },
                purgeAllArmed ? '確認清空（無法復原）' : '清空資源回收筒',
              ),
            ]),
          )
        }
        const rows = tab === 'archived' ? archivedSessions : filteredAll
        if (rows.length === 0) return null
        // 全選切換：作用於目前分頁的可見行（歸檔頁=全部歸檔；全部工作階段頁=篩選+搜尋後）
        const allSelected = rows.every((s) => selected.has(s.id))
        const toggleSelectAll = () => setSelected(allSelected ? new Set() : new Set(rows.map((s) => s.id)))
        const showRestore = tab === 'archived' && unarchiveSupported
        // 批次刪除與行內單刪/資源回收筒清空同款兩步確認：第一次點選武裝（4 秒有效），
        // 再點執行——誤觸不會一次刪掉整組工作階段。改選集/切分頁會自動解除武裝。
        const batchDelArmed = arm === 'sel:del'
        return h('div', { style: { borderTop: `1px solid ${T.border}`, paddingTop: 8, marginTop: 8, flex: 'none' } }, [
          h('div', { key: 'b', style: { display: 'flex', alignItems: 'center', gap: 8 } }, [
            h('span', { key: 'n', style: { fontSize: 12, color: T.secondary } }, busy ? `${progress?.label ?? '刪除中'} ${progress?.done ?? 0}/${progress?.total ?? 0}` : `已選 ${selected.size} 項 · ${fmtSize(selectedBytes(rows))}`),
            h(
              'button',
              { key: 'all', className: 'sd-btn', style: smallBtn, disabled: busy || listLoading, onClick: toggleSelectAll, title: allSelected ? '取消選取目前清單的全部工作階段' : '選取目前清單的全部工作階段（跟隨篩選與搜尋）' },
              allSelected ? '取消全選' : `全選 (${rows.length})`,
            ),
            selected.size > 0
              ? h('button', { key: 'c', className: 'sd-btn', style: smallBtn, disabled: busy, onClick: () => setSelected(new Set()) }, '清除')
              : null,
            showRestore
              ? h(
                  'button',
                  {
                    key: 'rs',
                    className: 'sd-btn',
                    style: { ...smallBtn, marginLeft: 'auto', borderColor: `color-mix(in srgb, ${T.brand} 45%, ${T.border})`, color: T.brand, fontWeight: 600 },
                    disabled: busy || selected.size === 0,
                    title: '解除所選工作階段的歸檔：側邊欄原分組立即可見',
                    onClick: () => fireBatchUnarchive([...selected]),
                  },
                  `還原所選 (${selected.size})`,
                )
              : null,
            h(
              'button',
              {
                key: 'd',
                className: 'sd-btn',
                style: { ...smallBtn, marginLeft: showRestore ? 0 : 'auto', background: selected.size > 0 ? T.err : 'transparent', borderColor: selected.size > 0 ? T.err : T.border, color: selected.size > 0 ? '#fff' : T.label, fontWeight: 600 },
                disabled: busy || selected.size === 0,
                title: '刪除後移入資源回收筒（各自的子代理子工作階段會一併移入），可在「資源回收筒」分頁還原',
                onClick: () => (batchDelArmed ? fireBatchDelete([...selected]) : setArm('sel:del')),
              },
              busy ? h('span', { className: 'sd-spin' }, '↻') : null,
              batchDelArmed ? `確認刪除 (${selected.size})` : `刪除所選 (${selected.size})`,
            ),
          ]),
        ])
      }

      // ---------- 固定工具區（不隨清單捲動） ----------
      function Toolbar() {
        if (tab === 'all' && list !== null && sessions.length > 0) {
          const filterBtn = (id, label) =>
            h(
              'button',
              { key: id, className: 'sd-btn', style: { ...smallBtn, borderColor: filter === id ? T.brand : T.border, color: filter === id ? T.brand : T.secondary, fontWeight: filter === id ? 600 : 400 }, onClick: () => { setFilter(id); setSelected(new Set()); setArm(null) } },
              label,
            )
          return h(
            'div',
            { key: 'tb-all', style: { display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', margin: '10px 0 0', flex: 'none' } },
            [
              h('input', { key: 'q', style: { ...inputStyle, width: 160 }, placeholder: '搜尋標題 / id', value: query, onChange: (e) => setQuery(e.target.value) }),
              filterBtn('active', '未歸檔'),
              filterBtn('stale30', '30 天未動'),
              filterBtn('archived', '已歸檔'),
              // 孤兒篩選（issue #5）：父工作階段已刪的遺留子工作階段集中清理入口
              orphanCount > 0 ? filterBtn('orphan', `孤兒 (${orphanCount})`) : null,
              filterBtn('all', '全部'),
              h('span', { key: 'n', style: { fontSize: 12, color: T.secondary, marginLeft: 'auto' } }, `${filteredAll.length} / ${sessions.length}`),
            ],
          )
        }
        if (tab === 'archived' && archivedSessions.length > 0) {
          return h(
            'div',
            { key: 'tb-arch', style: { margin: '10px 0 0', flex: 'none' } },
            [
              h('div', { key: 'a', style: { fontSize: 12, color: T.secondary, lineHeight: '18px' } },
                `${archivedSessions.length} 個已歸檔工作階段 · 共 ${fmtSize(archivedSessions.reduce((a, s) => a + (s.sizeBytes ?? 0), 0))}；刪除後進入資源回收筒，可還原或永久刪除。`),
              h('div', { key: 'b', style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))', lineHeight: '17px', marginTop: 2 } },
                unarchiveSupported
                  ? '點選行內「還原」或勾選後批次還原：工作階段立即回到側邊欄原分組，無需重啟。'
                  : '目前 DSH 版本不支援線上解除歸檔；如需找回，見 README 的 unhide 步驟。'),
              h('div', { key: 'c', style: { fontSize: 11, color: 'var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))', lineHeight: '17px', marginTop: 2 } },
                '刪除後工作階段保持歸檔隱藏，不會回到側邊欄；歸檔標記在下次重啟 DSH 時永久清理，資源回收筒還原則立即恢復顯示。'),
            ],
          )
        }
        return null
      }

      // ---------- 頁面：頭部區固定，僅清單捲動 ----------
      // 頂部錯誤行只負責「已有資料時的重新整理失敗」；首次載入失敗由分頁主體裡的
      // 失敗態（含重試）呈現，這裡不再重複一遍。
      const activeError = tab === 'trash' ? trashError : listError
      const activeData = tab === 'trash' ? trash : list
      return h(
        'div',
        { className: 'sd-page', style: { display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 } },
        [
          h('div', { key: 'hd', style: { display: 'flex', alignItems: 'center', gap: 8, flex: 'none' } }, [
            h(
              'div',
              { key: 'tabs', style: { display: 'inline-flex', gap: 2, padding: 2, background: T.layer1, border: `1px solid ${T.border}`, borderRadius: 8 } },
              [
                tabBtn('archived', '歸檔工作階段', list ? archivedSessions.length : undefined),
                tabBtn('all', '全部工作階段', list ? sessions.length : undefined),
                tabBtn('trash', '資源回收筒', trash ? trash.length : undefined),
              ],
            ),
            h(
              'button',
              { key: 'r', className: 'sd-btn', style: { ...smallBtn, marginLeft: 'auto' }, disabled: busy || (tab === 'trash' ? trashLoading : listLoading), title: '重新載入', onClick: () => (tab === 'trash' ? loadTrash() : loadList()) },
              h('span', { className: (tab === 'trash' ? trashLoading : listLoading) || busy ? 'sd-spin' : undefined }, '↻'),
            ),
          ]),
          h(Toolbar, { key: 'tb' }),
          activeData !== null && activeError
            ? h('div', { key: 'err', style: { fontSize: 13, color: T.err, padding: '8px 0', flex: 'none' } }, activeError)
            : null,
          h(NoticeBanner, { key: 'notice', notice, onClose: () => setNotice(null) }),
          h(
            'div',
            { key: 'body', style: { overflowY: 'auto', flex: 1, minHeight: 0, marginTop: 8 } },
            tab === 'archived' ? h(ArchivedTab) : tab === 'all' ? h(AllTab) : h(TrashTab),
          ),
          h(Footer, { key: 'ft' }),
        ],
      )
    }

    // =========================================================================
    // 註冊殼：恆定 hooks + 自有錯誤邊界 + 官方導覽圖示槽
    // =========================================================================

    /** 設定面板 nav 行的顯示文字（與註冊 label 一致）。 */
    const NAV_LABEL = '歸檔工作階段'

    /**
     * 設定面板導覽行的垃圾桶圖示（官方 settings.section.icon 槽）。
     * 宿主按與 settings.section 貢獻相同的 id 匹配，負責按鈕、標籤和裝飾容器；
     * 元件只收 size（畫素），顏色走 currentColor，與同一排的宿主圖示一致。
     *
     * 圖形直接取自宿主內建圖示 dsw-icon-trash-outline-medium（DSH 前端圖示集，
     * MIT License, Copyright (c) 2026 DeepSeek），這樣與相鄰的官方導覽圖示同寬
     * 同重：viewBox 16、stroke 1.3、預設平頭端點、5 段 path。
     */
    const TRASH_ICON_PATHS = [
      'M1.28149 3.88831H14.7187',
      'M5.41602 3.88833V2.47962C5.41602 2.29282 5.52492 2.11366 5.71876 1.98157C5.9126 1.84948 6.17551 1.77527 6.44964 1.77527H9.55053C9.82466 1.77527 10.0876 1.84948 10.2814 1.98157C10.4753 2.11366 10.5842 2.29282 10.5842 2.47962V3.88833',
      'M2.57349 3.88831L3.19366 13.2943C3.21937 13.5502 3.33952 13.7872 3.53065 13.9593C3.72178 14.1313 3.97016 14.2259 4.22729 14.2246H11.7728C12.0299 14.2259 12.2783 14.1313 12.4694 13.9593C12.6605 13.7872 12.7807 13.5502 12.8064 13.2943L13.4266 3.88831',
      'M6.44946 6.98926V11.1238',
      'M9.55054 6.98926V11.1238',
    ]
    function TrashIcon({ size = 16 }) {
      return h(
        'svg',
        { viewBox: '0 0 16 16', width: size, height: size, fill: 'none', strokeWidth: 1.3, 'aria-hidden': true },
        TRASH_ICON_PATHS.map((d, i) => h('path', { key: i, d, stroke: 'currentColor' })),
      )
    }

    /** 渲染錯誤保底：把「一片空白」變成可見的錯誤資訊（SlotErrorBoundary 只渲染空 div）。 */
    class SectionErrorBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: null }
      }
      static getDerivedStateFromError(error) {
        return { error }
      }
      componentDidCatch(error) {
        console.error('[dsh-session-delete] 設定頁渲染失敗:', error)
      }
      render() {
        if (this.state.error !== null) {
          return h(
            'div',
            { style: { fontSize: 13, color: T.err, lineHeight: '20px', padding: '12px 0' } },
            [
              h('div', { key: 't', style: { fontWeight: 600 } }, '「歸檔工作階段」頁渲染失敗'),
              h('div', { key: 'm', style: { color: T.secondary } }, String(this.state.error?.message ?? this.state.error)),
              h(
                'button',
                {
                  key: 'r',
                  className: 'sd-btn',
                  style: { ...btnBase, marginTop: 8 },
                  onClick: () => this.setState({ error: null }),
                },
                '重試',
              ),
            ],
          )
        }
        return this.props.children
      }
    }

    /**
     * 註冊進 settings.section 的元件：
     * - 恆定呼叫 useSessions（不用條件式 hook，遵守 hooks 規則）；
     * - 自有 ErrorBoundary 保底渲染錯誤。
     */
    function ArchiveSettingsSection(props) {
      const useSessionsHook = props?.useSessions ?? ((selector) => selector(undefined))
      const currentId = useSessionsHook((s) => s?.current)
      return h(SectionErrorBoundary, null, h(SettingsPage, { close: props?.close, currentId }))
    }

    // ---------- 註冊 ----------
    function apply(ctx) {
      workspacesService = ctx.workspaces
      clientCtx = ctx
      ctx.effect(() => {
        const el = document.createElement('style')
        el.id = 'dsh-session-delete-styles'
        el.textContent = CSS
        document.head.appendChild(el)
        return () => el.remove()
      })
      ctx.effect(() =>
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register({ name: 'settings.section', id: 'session-delete', order: 20, label: () => NAV_LABEL }, ArchiveSettingsSection),
        ),
      )
      // 官方導覽圖示槽：id 與上面的 settings.section 貢獻一致即生效（不匹配的 id
      // 不渲染）。舊版 DSH 未宣告該槽時 inject 的回撥不會執行——回退為宿主預設
      // 圖示。不再用 MutationObserver 改宿主 DOM（監聽整個 document.body、按按鈕
      // 文字打標：既隨宿主改版失效，又在聊天串流渲染時持續觸發）。
      // 圖示只是裝飾：inject 在槽位已宣告時會同步執行回撥，所以放在主入口之後，
      // 並把 register 包起來——它失敗只是沒有圖示，絕不能讓設定頁入口消失。
      ctx.effect(() =>
        ctx.slots.inject('settings.section.icon', () => {
          try {
            return ctx.slots.register({ name: 'settings.section.icon', id: 'session-delete', order: 20 }, TrashIcon)
          } catch (error) {
            console.warn('[dsh-session-delete] 導覽圖示註冊失敗，使用宿主預設圖示', error)
            return () => {}
          }
        }),
      )
    }

    exports.apply = apply
    exports.inject = ['slots', 'workspaces']
    exports.SettingsPage = SettingsPage
    exports.ArchiveSettingsSection = ArchiveSettingsSection
    exports.TrashIcon = TrashIcon
    return module.exports
  },
})
