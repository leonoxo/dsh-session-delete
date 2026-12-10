# dsh-session-delete

DSH（DeepSeek Harness）工作階段刪除外掛：官方「歸檔」只把工作階段移出側邊欄，磁碟日誌永久堆積——本外掛補上真正的刪除，先進資源回收筒可還原。

- **歸檔工作階段**：已歸檔工作階段行內「還原」解除歸檔（側邊欄原分組立即可見），或一鍵真刪，支援勾選批次
- **全部工作階段**：按工作區分組，支援搜尋、篩選、全選、批次刪除，點選整行即可選取；父工作階段帶「子工作階段 ×N」標記，孤兒工作階段可一鍵篩選清理
- **資源回收筒**：按工作階段名稱識別被刪項目，多選批次還原（自動解除歸檔，一步回到側邊欄）/ 永久刪除，或一鍵清空
- **連帶刪除**（v0.6.0）：刪除任一工作階段時，以其 `parentSession` 鏈為據連帶刪除全部子代理子工作階段（執行中的跳過並提示）；還原主工作階段時它們一併歸位
- 正在執行的工作階段拒絕刪除；刪除目前開啟的工作階段時自動切到空白工作階段

## 安裝

`dsh plugin add` 會自動完成依賴連結與 profile 註冊，裝完重啟 `dsh web` 生效。解除安裝：`dsh plugin --profile web remove dsh-session-delete`。

**方式一：GitHub 直裝（推薦）**

```sh
dsh plugin --profile web add github:xohmai/dsh-session-delete
# 鎖定版本更安全：github:xohmai/dsh-session-delete#<commit-sha>
```

本外掛零建構（純 JS，無 TypeScript / 無打包步驟），git 安裝不會踩「原始碼拉下來沒跑 build」的坑，也無需 pnpm allowBuilds 授權。

**方式二：tarball 離線分發（內網場景）**

```sh
npm pack                                               # 產出 dsh-session-delete-0.6.1.tgz
dsh plugin --profile web add ./dsh-session-delete-0.6.1.tgz
```

## 使用

1. 開啟 **設定 → 歸檔工作階段**
2. 首次載入為串流取得：居中過渡動畫即時顯示「已載入 N / M 個工作階段」，工作階段很多時也能看到進度；重新載入（已有資料）則靜默重新整理，舊清單保持可操作。標題優先走 DSH 投影快取（與側邊欄同源、零解壓），幾百個工作階段也是亞秒級；僅快取未命中的工作階段批次補一次解壓
3. 在側邊欄右鍵歸檔的工作階段出現在「歸檔工作階段」分頁：行內「還原」解除歸檔（側邊欄原分組立即可見），或刪除；「全部工作階段」分頁可處理任意工作階段
4. 刪除先入資源回收筒（`~/.dsh/trash/sessions/`），「還原」時檔案歸位並自動解除歸檔；確定不要再「永久刪除」
5. **連帶刪除**（v0.6.0，issue #5）：刪除任一工作階段時，按其 header 的 `parentSession` 鏈遞迴連帶全部子代理子工作階段（含子代理再派的子代理）；執行中的子工作階段跳過並在通知裡點名，單個失敗不影響其餘。隨刪的子工作階段在資源回收筒裡帶「子代理」標記，還原主工作階段時一併歸位；只刪單個工作階段可對 API 傳 `cascade: false`。審計日誌為每個子工作階段各寫一行 `delete`（帶 `cascadeOf`）並附 `delete-cascade` 彙總行，`purge-all` 也記錄全部項目 id
6. **歷史孤兒清理**：v0.6.0 之前刪除主工作階段遺留的孤兒子工作階段（父已不在磁碟）在「全部工作階段」分頁帶紅色「孤兒」標記，工具條出現「孤兒 (N)」篩選按鈕——點開、全選、刪除即完成清理（外掛絕不在啟動時自動刪任何資料）
7. **刪除後不會回到側邊欄**：工作階段的歸檔 id 在執行期間有意保留（它只是側邊欄的隱藏標記；沒有行資料的 ghost id 在官方 UI 裡不渲染任何東西）。執行期間摘除它會廣播歸檔變更，把已連線使用者端清單快取裡的殘留行重新顯示出來——因此 ghost 統一在重啟 DSH 時由啟動 reconcile 清理（此刻所有使用者端都用全新基線，摘除絕對安全）
8. 資源回收筒還原不受此限制：檔案歸位 + 自動解除歸檔，工作階段立即回到側邊欄原分組
9. **最近活動時間**（v0.6.1）：取工作階段日誌檔案的 mtime。此前取的是目錄 mtime——日誌是原地追加，目錄時間只在新增/刪除檔案時才變，長期使用的工作階段會被排到末尾、落進「30 天未動」篩選
10. **介面放行**（v0.6.1）：外掛路由與官方 `/api` 走同一套 Host/Origin 驗證和瀏覽器認證（沿用 DSH 的 `connection.requestRejection`），防 DNS rebinding。因此 `curl` 等不帶登入 Cookie 的請求會得到 401：請透過 `dsh web` 列印的位址存取；用非本機位址的網域存取時，需將它加入 `trustedHosts`（與官方 `/api` 的要求相同）

**Telegram 整合**（v0.11.0 起：零指令）。曾提供的 bot 指令 `/trash` `/restore` `/purge` `/cleanup` 已整層移除——在「主題＝生命週期的根」模型下用戶一個都不需要：

- **捨**：`/topic delete <名稱>`（bot 本自帶），綁定即時解除。
- **認領**：誤刪後在領回窗（`autoCleanupDays`）內，於任何主題發 `/sessions` 選回即續命、計時作費。
- **自動收荒**：`config.telegram.autoCleanupDays = N` 啟用宿主側每 6 小時巡檢——連續失綁滿 N 天的存檔自動進回收筒（四重閘：綁定表含幽靈、血緣含執行中連坐、執行中本體、單輪熔斷上限）。
- **admin 救回/銷毀**：走本外掛的 web 面板回收筒（級聯、解除歸檔、審計一應俱全），Telegram 端不設出口。

**不要在 Telegram 介面直接刪主題**——bot 收不到通知，綁定變幽靈，存檔會被收荒邏輯長期保護（上游對账支援後自愈）。

純 VPS 無人值守配置（本船隊現行姿態）：

```yaml
- insert:
    - id: session-delete
      name: dsh-session-delete
      config:
        telegram:
          autoCleanupDays: 3   # 領回窗按記憶曲線定；回收筒再由部署側 retention 硬刪
```

本機部署（電腦也在用 DSH）**不要設** `autoCleanupDays`——「沒綁 telegram」不等於「沒人用」，刪除請由人在 web 面板動手。

**舊版 DSH 回退**：線上解除歸檔走 workspaceRegistry 內部狀態機，外掛啟動時自動探測能力；不可用時隱藏還原入口，可在 DSH 停止時執行 `node tools/unhide.mjs <sessionId>` 離線找回。舊版同樣無法在重啟時清理歸檔 ghost（能力缺失時 reconcile 靜默跳過）。

**任意渠道 id（IM 等）**：DSH 核心約定 SessionId 是 unvalidated 字串（核心寫入磁碟前也一律轉義），外掛同理——id 白名單隻做防注入（`/ \ 空白` 等仍拒絕），不假設字元集。含 `:`/`@` 的 IM 渠道 id（如 `im:weixin_...@im.wechat`）可正常刪除/還原；資源回收筒項目名用與核心 `encodeSegment` 相同的 `~XXXX` 轉義（Windows 保留字元安全），還原/清空的工作階段 id 始終取自項目內 `meta.json`，絕不反解項目名。

**相容性**：同時支援新版（0.1.5+，`sessionPersistence.list()` 返回 `{header, revision, sizeBytes}` 快照）與舊版（≤0.1.1-rc.x，直接返回 header 陣列）兩代持久化介面——v0.4.0 在 DSH 0.1.5 上 `/list`、`/trash` 全部 500（"reading 'length'"）的問題已在 v0.4.1 修復。

## 開發

```sh
npm test   # node test/smoke.mjs && node test/render.mjs
```

## License

Apache-2.0
