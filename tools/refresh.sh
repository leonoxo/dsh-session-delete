#!/usr/bin/env bash
# 上游改版後，重新產生臺灣繁體（台灣用語）版本。
#
#   ./tools/refresh.sh                # 對齊 upstream/main（原作者 repo）
#   ./tools/refresh.sh v0.6.1         # 對齊某個 tag／commit
#
# 流程：把上游原始檔一字不改地蓋回來 → 跑翻譯產生器 → 跑上游自帶測試 → 顯示差異。
# 你的產出永遠由詞表決定，所以「重跑」是安全的，不需要手動合併翻譯。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

REF="${1:-upstream/main}"

bold() { printf '\033[1m%s\033[0m\n' "$*"; }

bold "[1/4] 取得上游 ${REF}"
git fetch --quiet upstream
git checkout "$REF" -- src README.md test package.json

bold "[2/4] 簡轉繁 + 臺灣詞表"
python3 tools/localize-tw.py

bold "[3/4] 測試（上游 smoke + SSR 渲染）"
if ! node -e "require.resolve('react')" >/dev/null 2>&1; then
  echo "  安裝 devDependencies（react／react-dom）…"
  npm install --no-audit --no-fund >/dev/null
fi
node test/smoke.mjs
node test/render.mjs

bold "[4/4] 與上游的差異"
git --no-pager diff --stat
echo
echo "沒問題就提交並推回自己的 fork："
echo "  git add -A && git commit -m 'i18n(tw): 重新轉換上游 ${REF}' && git push origin HEAD"
