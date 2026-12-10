# 上游需求登記（Telegram 清整對話場景）

本外掛在 2026-12 的「Telegram 端清整對話」落地過程中撞到的三個上游缺口。前兩條屬於
[@soffits/dsh-telegram-bot](https://github.com/soffits/dsh-telegram-bot)（issue 區未開，
先記於此並隨 PR 附帶），第三條屬於 DSH 宿主核心。

## 1. `/menu` 面板支援外掛按鈕（bot）

- **現狀**：`telegramTopics.extend()` 只能註冊 slash 指令；`/menu` 的內嵌鍵盤與
  callback 按鈕走 bot 內部私有路由，外掛進不去。
- **需求**：`extend({ commands, menuItems })`——允許外掛往 `/menu` 追加
  `{ text, callback_data, run(...) }`，回調派發帶與指令相同的 context。
- **動機**：「清理未綁定對話」的理想形態是 /menu 裡一顆按鈕；現以 `/cleanup`
  文字指令等價實作（v0.8.0），按鈕 API 到位後改披皮即可。

## 2. 主題綁定重綁 API（bot）

- **現狀**：外掛能讀綁定（`topics()`，All/私聊讀 state.json），但無法改——
  `/new` 的重綁定是 bot 內部行為。
- **需求**：`telegramTopics.bind(topic, sessionId)` / `unbind(topic)`（或
  `rebind(topic, newSessionId?)`），帶持久化與幽靈綁定清理。
- **動機**：`/reset`（換卷：舊對話進回收筒＋主題自動接新會話）的原子性缺這半截，
  現在要靠文案引導使用者補發 `/new`。

## 3. 會話卸載與刪除的正式契約（DSH 宿主）

- **現狀**：核心無公開的 `agent.unload(id)`（dispose 閉包私有於 agent-loop 工廠）、
  無 `session.delete(id)`。本外掛以「歸檔＋移入回收筒＋審計」自建，並因此有
  已知邊界：記憶體中的 live agent 不會被卸載，刪除後會以幽靈形態續命到宿主重啟
  （對正在使用的對話可用 `/new` 繞過；清理未綁定場景不受影響）。
- **需求**：宿主級 `session.delete(id, {cascade})` 內建卸載 live agent；或最小化
  只給 `agents.dispose(id)`。
- **動機**：生命週期語義收編到宿主後，本外掛可退化為純回收筒/管理 UI 層。

## 4. 主題存活對账（bot）——手動刪主題的幽靈綁定自愈

- **現狀**：使用者在 Telegram 介面直接刪主題（繞過 `/topic delete`）時 bot 收不到通知，
  `state.threads` 的綁定成為幽靈；下游（如本外掛 /cleanup）按「寧漏不清」把幽靈綁定
  視為仍綁定，該會話存檔永遠進不了清理候選。
- **需求**：啟動時（可選：週期性）用 `getForumTopicInfo` 對 `state.threads` 逐筆對账，
  topic gone 即呼叫既有 `forgetGoneTopic` 清理。機器全現成，只差一個呼叫點。
