# 臺灣繁體（台灣用語）本地化

這個目錄是 [`xohmai/dsh-session-delete`](https://github.com/xohmai/dsh-session-delete) 的
本地 fork，唯一差別是**介面文字全部改成臺灣繁體**。功能、API、資料格式、磁碟配置完全不動
（翻譯只動中文字元，程式碼一個 byte 都沒變——見下方驗證）。

## 為什麼要 fork，而不是加一個語言包

上游外掛把 UI 文案**直接寫死在 `src/client.js` / `src/index.js` 裡**，沒有走 DSH 的
Client locale 服務（`ctx.locale`／`t()`），也沒有 `locale/*.json`。DSH 的語言包
（例如 `dsh-locale-zh-tw`）只能在**外掛主動查表**時提供譯文；字串既然寫死，任何語言包都
碰不到它——所以它永遠顯示簡體。修法只有兩條：

1. **改外掛本身**（本目錄的做法）：把寫死的字串換成繁體。
2. **上游加上 i18n**：外掛改用 locale 服務 + 提供 `locale/zh-tw.json`，語言包就能覆蓋。
   這才是長期正解，值得向上游提 issue／PR。

本 fork 走 (1)，但用「產生器」而非手改翻譯：維護的是**詞表**，不是幾百條字串。

## 運作方式

```
上游簡體原始檔 ──套詞表（253 條）──▶ ──OpenCC s2twp──▶ ──人工覆寫──▶ 臺灣繁體
```

- `tools/terminology-tw.json`：詞表。前 200 條取自 `dsh-locale-zh-tw` 的
  `glossary-tw.json`，讓本外掛與 DSH 本體用語一致（工作階段、外掛、側邊欄、歸檔…），
  後面是本外掛專屬詞彙（資源回收筒、永久刪除、子代理工作階段…）。
- `tools/localize-tw.py`：產生器。翻譯 `src/index.js`、`src/client.js`、`README.md`、
  `package.json` 的 `description`，以及 `test/*.mjs`（測試斷言比對中文字串，必須同步）。

### 產生器的三道驗證（不通過就不寫檔）

1. **ASCII 骨架不變**：原檔與譯檔去掉所有 CJK 字元後必須逐 byte 相同 →
   程式碼、識別字、樣板字串 `${…}`、正則、CSS 都不可能被動到。
2. **無殘留簡體**：逐字 `s2t` 後仍會變形的字元即視為簡體（台灣標準異體白名單除外）。
3. **冪等**：對已譯過的檔案再跑一次，輸出完全相同。

## 改一個詞怎麼做

```bash
# 例如想用「垃圾桶」而不是「資源回收筒」
$EDITOR tools/terminology-tw.json     # 改 "回收站" 那條的右側
git checkout -- src README.md test && python3 tools/localize-tw.py
```

詞表左側寫**簡體**（先套詞表、再過 OpenCC），覆寫（`overrides.map`）左側寫**繁體**
（最後套用）。條目不可含 ASCII，置換結果也不可含自己的左側（會每跑一次疊一層，產生器會擋）。

## 上游改版怎麼更新（重上 patch）

```bash
./tools/refresh.sh              # 對齊 upstream/main（原作者 repo）
./tools/refresh.sh v0.7.0       # 或指定 tag／commit
git push origin HEAD            # 推回你自己的 fork
```

五個步驟，全部自動：抓上游 → 把原始檔一字不改蓋回工作區 → 重跑產生器 →
跑上游自帶的兩套測試 → 顯示差異。**不必手動合併翻譯**（衝突會沒完沒了），
也不必重裝外掛：profile 是 `link:` 安裝，檔案換了、重啟 App 就生效。

看輸出時盯三件事：

| 輸出 | 意思 | 該做什麼 |
|---|---|---|
| `上游沒有新提交` | 只是重跑一次，確認產出可重現 | 沒事的，`git status` 應該乾淨 |
| `?? src/xxx.js` | 上游新增了檔案 | 產生器已自動翻譯它（glob 掃 `src/**/*.js`、`test/*.mjs`），`git add -A` 一併納入 |
| `D  src/xxx.js` | 上游刪了檔案，工作區還留著 | `git rm` 掉它（`git restore` 不會刪檔） |
| 產生器報 `殘留簡體字 …` | 有新文案的字 OpenCC 沒轉到 | 把它加進 `tools/terminology-tw.json` 再重跑 |

上游新增的**用語**（OpenCC 會轉字、但語氣仍是大陸用法）不會報錯，只能靠
`git diff -- src README.md` 掃一眼；看到就補一條詞表。未命中的舊條目無害，留給未來版本。

## 遠端

| remote | 指向 | 用途 |
|---|---|---|
| `origin` | `github.com/leonoxo/dsh-session-delete` | 你自己的 fork，日常提交與推送 |
| `upstream` | `github.com/xohmai/dsh-session-delete` | 原作者 repo，只用來抓新版 |

要讓別人（或別台機器）用這份繁體版，也可以直接從 fork 安裝：
`dsh plugin --profile desktop add "github:leonoxo/dsh-session-delete#<commit-sha>"`——
但本機建議維持 `link:` 安裝，改詞表重跑就生效，不必每次 push。

## 測試

```bash
npm install          # 第一次需要（react／react-dom 給 SSR 冒煙測試）
npm test             # node test/smoke.mjs && node test/render.mjs
```

- `test/smoke.mjs`：Host 半（路由、刪除／還原／清空、級聯、准入、id 白名單…）
- `test/render.mjs`：Client 半以 react-dom/server 實際渲染設定頁，並斷言槽位註冊的
  標籤是「歸檔工作階段」——也就是說，介面文案確實換成繁體了。

## 安裝／移除

外掛套件名稱刻意保持 `dsh-session-delete`（與上游相同），所以 profile 的 bundle 清單
不用改，只要把依賴來源從 GitHub 換成本目錄：

```bash
DSH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"

# 1. 移除原本的 GitHub 版
"$DSH" plugin --profile desktop remove dsh-session-delete

# 2. 改成本目錄（link 安裝，改詞表重跑立即生效）
"$DSH" plugin --profile desktop add "link:$PWD"
```

接著重新啟動 DeepSeek Harness（套件內容變更要重啟才會載入新的模組世代）。

移除：`"$DSH" plugin --profile desktop remove dsh-session-delete`

## 已知限制

- 本 fork 的翻譯是**產生出來的**，不是校稿過的母語文案；語氣以「與 DSH 官方 zh-TW
  用語一致」為準，若某句讀起來卡，改詞表或加一條 `overrides.map` 即可。
- 上游若之後自己加上 i18n，本 fork 就可以退場——改用上游版本 + 語言包即可。
- 繁體化只涵蓋介面文字與文件；`CHANGELOG.md` 仍為簡體（不會顯示在介面上）。
