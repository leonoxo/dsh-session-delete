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

**Telegram 指令**（v0.7.0，選配）：同 profile 安裝了 [@soffits/dsh-telegram-bot](https://www.npmjs.com/package/@soffits/dsh-telegram-bot) 時，外掛透過其官方 `telegramTopics.extend()` 擴充 API 自動註冊三個指令（不改造 bot、升級 bot 不受影響；指令自動進 bot 的指令選單與 `/help`；四個指令全部由白名單顯式啟用）：

| 指令 | 行為 |
|---|---|
| `/trash` → `/trash confirm` | 把**此主題绑定的對話**移入資源回收筒（走同一條歸檔/級聯/審計流水線）；執行中的對話會被擋下並提示先 `/stop`；確認有效於原 session，期間 `/new` 過則自動取消。完成後發 `/new` 開新對話 |
| `/restore` → `/restore <n>` | 列出回收筒根項目編號清單（連帶子項不佔編號）；按編號還原，連帶子項一併歸位 |
| `/purge <n\|all>` → `/purge confirm` | 永久刪除該根**及其連帶子項**，兩段式確認（WebUI 的單項 purge 語意不變） |
| `/cleanup` → `/cleanup confirm` | **（v0.8.0，預設關閉）**批次清理「未綁定主題」的對話：預覽清單（標題/年齡/級聯/體積）→ 確認後級聯進回收筒。資格四重閘：不在任何主題綁定表（含 All/私聊）、非綁定對話的血緣親屬、非執行中（執行中者連坐其子代理）、預覽人工過目。**只適用純 VPS 部署**——本機（電腦也在用 DSH）上「沒綁 telegram」不等於「沒人用」，預設別開 |

**指令白名單**（預設全關——本機部署零掛載，Telegram 端純聊天；刪除走本機 web 面板）：

```yaml
# 部署方在 profile 的 cordis.patch.yml 覆蓋本外掛 row 的 config 才掛指令。
# 純 VPS 部署（無電腦端使用）的推薦組合——零指令無人值守：
- insert:
    - id: session-delete
      name: dsh-session-delete
      config:
        telegram:
          autoCleanupDays: 3   # 領回窗按「誤刪當下想不起來」的記憶曲線定，長留無益
# 生命週期全自動：主題不要了 → bot 的 /topic delete（綁定即時解除）→
# 存檔連續「失綁無人領」滿 N 天（上例 3）自動進回收筒（期間用 /sessions
# 綁回即續命、計時作廢）→ 回收筒再滿 3 天由 retention（每日掃描）永久清除——
# 從刪主題到物理抹除 ≤7 天，全部視窗都縮到「說得出、記得住」的尺度。
# 注意：橋接指令的提示文案內寫死的「14 天」是佔位口徑，實際保留期以部署側
# retention 為準。
# Telegram 端一條指令都不用掛；
# /cleanup /restore /purge /trash 属 admin 工具，要用時加進 commands 白名單，
# 或 SSH 開隧道走回收筒網頁面板。
```

`commands` 可列 `cleanup`/`restore`/`purge`/`trash` 任意子集；沒列的指令不註冊（不進 bot 菜單與 `/help`）。主題＝生命週期根的模型下，四個指令對 Telegram 端用戶都屬多餘——本船隊現行姿態：VPS 三隻只掛 `cleanup`，本機零掛載。舊開關 `cleanupEnabled: true` 仍相容，等價 `commands: [cleanup]`。

推薦姿勢（主題＝生命週期的根）：整個主題不要了 → `/topic delete <名稱>`（bot 指令，會順手清掉綁定）→ 之後 `/cleanup` 一次收荒。**不要在 Telegram 介面直接刪主題**——bot 收不到通知，綁定變幽靈、存檔會被清理清單跳過（上游對账支援後自愈）。

確認採文字兩段式（沿用 bot 自身 `/topic wipe confirm` 的慣例），每主題各自記帳、60 秒過期。私聊與 All 主體的綁定透過 bot 持久化狀態檔唯讀解析（其 `topics()` 服務按設計只暴露論壇主題）。權限繼承 bot 的 `allowedUsers` 白名單——白名單外的人發指令根本到不了外掛。


**舊版 DSH 回退**：線上解除歸檔走 workspaceRegistry 內部狀態機，外掛啟動時自動探測能力；不可用時隱藏還原入口，可在 DSH 停止時執行 `node tools/unhide.mjs <sessionId>` 離線找回。舊版同樣無法在重啟時清理歸檔 ghost（能力缺失時 reconcile 靜默跳過）。

**任意渠道 id（IM 等）**：DSH 核心約定 SessionId 是 unvalidated 字串（核心寫入磁碟前也一律轉義），外掛同理——id 白名單隻做防注入（`/ \ 空白` 等仍拒絕），不假設字元集。含 `:`/`@` 的 IM 渠道 id（如 `im:weixin_...@im.wechat`）可正常刪除/還原；資源回收筒項目名用與核心 `encodeSegment` 相同的 `~XXXX` 轉義（Windows 保留字元安全），還原/清空的工作階段 id 始終取自項目內 `meta.json`，絕不反解項目名。

**相容性**：同時支援新版（0.1.5+，`sessionPersistence.list()` 返回 `{header, revision, sizeBytes}` 快照）與舊版（≤0.1.1-rc.x，直接返回 header 陣列）兩代持久化介面——v0.4.0 在 DSH 0.1.5 上 `/list`、`/trash` 全部 500（"reading 'length'"）的問題已在 v0.4.1 修復。

## 開發

```sh
npm test   # node test/smoke.mjs && node test/render.mjs
```

## License

Apache-2.0
