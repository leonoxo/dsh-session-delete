# 給上游的 i18n 提案（issue / PR 草稿）

> 目的：讓 `dsh-session-delete` 的介面文字走 DSH 的 Client locale 服務，語言包就能覆蓋它，
> 不必像本 fork 一樣改死字串。這份草稿可以直接貼成 GitHub issue，或當 PR 的設計說明。
>
> 依據：DSH 0.2.2-rc.5 內建文件
> `@deepseek-ai/dsh-client-locale/README.md`（Registering a dictionary / Registering a language pack）。

---

## TL;DR (English)

`src/client.js` and `src/index.js` hard-code ~110 Simplified-Chinese UI strings and never call
`ctx.locale`, so every user of a non-Chinese DSH locale sees Simplified Chinese, and no language
pack can override anything. Register a `sessionDelete` namespace (baseline `zh` + `en`, optional
additional locales such as `zh-tw`) and route every visible string through
`ctx.locale.bind('sessionDelete')`. The client half only needs `export const inject = ['locale']`;
no build step or TypeScript is required.

---

## Issue 草稿（简体中文，可直接贴）

**标题：界面文案硬编码简体中文，未走 Client locale 服务，语言包无法覆盖**

### 现状

插件把全部界面文案直接写在 `src/client.js` / `src/index.js` 里，例如：

```js
const NAV_LABEL = '归档会话'
setNotice({ kind: 'ok', title: `已删除「${title || shortId(id)}」` })
const LIST_FAILED_TITLE = '会话清单加载失败，尚未读取到任何数据。'
```

仓库里没有 `locale/` 目录，client 半也没有声明 `inject = ['locale']`，全插件没有任何
`ctx.locale` 调用（`grep -c "ctx.locale" src/*.js` → 0）。

### 影响

- 非简体用户（繁体 / 英语 / 日语…）看到的是简体中文，与宿主界面语言不一致。
- DSH 的语言包**无法**覆盖这些文字：语言包只能给「主动查表」的插件提供译文，
  写死的字符串对它不可见。繁体中文用户目前的唯一解法是 fork 本插件改源文件。
- 插件在「插件管理」里的标题 / 描述同样只有英文 + 简体两种，同理无法被语言包覆盖。

### 建议

1. client 半声明依赖 locale 服务，并注册自己的命名空间（DSH 要求至少 `zh` + `en` 两个基线语言）：

```js
export const inject = ['locale']

const DICTS = {
  zh: { navLabel: '归档会话', tabAll: '全部会话', tabTrash: '回收站', /* … */ },
  en: { navLabel: 'Archived sessions', tabAll: 'All sessions', tabTrash: 'Trash', /* … */ },
  'zh-tw': { navLabel: '歸檔工作階段', tabAll: '全部工作階段', tabTrash: '資源回收筒', /* … */ },
}

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register('sessionDelete', DICTS), 'session-delete: dictionaries')
  const t = ctx.locale.bind('sessionDelete')
  // 之后所有可见文案都走 t('key', { title })；占位符原样保留
}
```

2. 界面里改用 `t(...)`，占位符（`{title}`、`${id}` 之类）保持逐字节一致：

```js
setNotice({ kind: 'ok', title: t('deletedOne', { title: title || shortId(id) }) })
```

3. 「插件管理」页显示的标题 / 描述走 `locale/*.json` 的 `meta.title` / `meta.description`，
   并在 `package.json` 的 `exports` / `files` 里补齐（参见 DSH 的 host plugin 约定）。

4. 顺带好处：繁体（`zh-tw`）、日语等可以由社区以 PR 追加字典，不必再 fork 源文件。

### 备注

本插件零构建（纯 JS、手写 `__ModuleLoader__` 包壳），上面的改法同样零构建：
字典就是普通对象，`inject = ['locale']` 一行即可，不需要 TypeScript 或打包器。

如果维护者愿意接受，我可以直接提 PR：拆出 `t()` 调用、补齐 `en` / `zh` 字典
（`zh` 用现有文案逐条搬过去，键名即现状文案的语义缩写），现有的
`test/render.mjs` 断言改成按语言查字典即可继续通过。

---

## 若要提 PR：落地步骤

1. `src/client.js`
   - 抽出 `DICTS`（`en` / `zh` / `zh-tw`），键名按区块命名：`nav.*`、`tab.*`、`notice.*`、
     `toolbar.*`、`row.*`、`confirm.*`、`empty.*`、`error.*`。
   - `apply` 里 `ctx.effect(() => ctx.locale.register(...))`，再 `const t = ctx.locale.bind('sessionDelete')`。
   - 保留现有 `ctx.slots.register(... label: () => t('nav.label'))` 的惰性 label 形态
     （locale 切换后无需重挂）。
2. `src/index.js`：把返回给客户端的错误文案（`httpError(..., '会话 id 非法')` 等）改成
   稳定错误码 + 英文兜底文案；客户端按 code 查字典显示（错误码已经是稳定契约，
   比把中文写进 HTTP 响应更干净，也不会泄露内部细节）。
3. `package.json`：`exports` 增加 `"./locale/*.json"`，`files` 增加 `"locale/*.json"`；
   新增 `locale/en.json`、`locale/zh.json`（`meta.title` / `meta.description`）。
4. 测试：`test/render.mjs` 里断言标签的地方改为查 `DICTS`（例如
   `assert.ok(html.includes(DICTS[lang].navLabel))`），保留中英两套断言。
5. 文档：README 增加「语言 / i18n」一节，说明新增语言只需加一个字典对象。

## 驗證清單（PR 送出前）

- [ ] `grep -rn "ctx.locale" src/` 不再為 0，且 `export const inject = ['locale']` 存在
- [ ] `npm test` 全綠（`smoke.mjs` + `render.mjs`）
- [ ] 切換 DSH 語言（設定 → 一般 → 語言）後，設定頁標籤、通知、按鈕文字都跟著變
- [ ] 未提供字典的語言回退到 `en`（DSH 的 fallback 鏈以 `en` 為終點），不會出現 key 原文
- [ ] 佔位符 / 斜線指令 / API 欄位名在譯文中逐字保留
