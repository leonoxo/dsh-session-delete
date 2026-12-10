#!/usr/bin/env bash
# 上游改版後，重新產生臺灣繁體（台灣用語）版本——也就是「重上 patch」。
#
#   ./tools/refresh.sh                # 對齊 upstream/main（原作者 repo）
#   ./tools/refresh.sh v0.7.0         # 對齊某個 tag
#   ./tools/refresh.sh <commit-sha>   # 對齊某個 commit
#
# 流程：把上游原始檔一字不改地蓋回工作區 → 跑翻譯產生器 → 跑上游自帶測試 → 顯示差異。
# 產出永遠由詞表決定，所以「重跑」是安全的：不需要手動合併翻譯檔，也不需要重裝外掛
# （profile 是 link 安裝，檔案改了、重啟 App 就生效）。
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

REF="${1:-upstream/main}"
FILES=(src README.md test package.json)
# 本 fork 自有、上游不存在的重要檔案：上游蓋回工作區後一律用 HEAD 還原，
# 免得 refresh 一步就把 fork 功能淹掉（v0.7.0 Telegram 橋接等）。
FORK_FILES=(src/telegram.js src/unbound.js test/telegram-smoke.mjs test/unbound-test.mjs README.md CHANGELOG.md package.json)

bold() { printf '\033[1m%s\033[0m\n' "$*"; }

bold "[1/5] 取得上游 ${REF}"
git fetch --quiet upstream "${REF%%/*}" 2>/dev/null || git fetch --quiet upstream
NEW="$(git --no-pager log --oneline "HEAD..$REF" -- "${FILES[@]}" || true)"
if [[ -z "$NEW" ]]; then
  echo "  上游沒有新提交（工作區仍會重跑一次，確認產出可重現）"
else
  echo "  這次要吸收的上游提交："
  echo "$NEW" | sed 's/^/    /'
fi
# 只還原工作區、不動 index：之後的 git diff 就是「這次上游改了什麼、翻成什麼」
git restore --source="$REF" --worktree -- "${FILES[@]}"
# fork 獨有檔案用 fork 自己的 HEAD 蓋回（上游沒有這些路徑，上一條會把它們移走）
if [[ ${#FORK_FILES[@]} -gt 0 ]]; then
  git restore --source=HEAD --worktree -- "${FORK_FILES[@]}" 2>/dev/null || true
fi

bold "[2/5] 簡轉繁 + 臺灣詞表"
python3 tools/localize-tw.py

bold "[3/5] 測試（上游 smoke + SSR 渲染）"
if ! node -e "require.resolve('react')" >/dev/null 2>&1; then
  echo "  安裝 devDependencies（react／react-dom）…"
  npm install --no-audit --no-fund >/dev/null
fi
node test/smoke.mjs | tail -1
node test/render.mjs | tail -1

bold "[4/5] 與目前這版（已翻譯）的差異"
git --no-pager diff --stat
echo "檔案異動（?? 是上游新增、還沒納入版控的檔案；D 是上游已刪除但工作區還在）："
git --no-pager status --short --untracked-files=all
echo
echo "逐句檢查（看是否有新文案還沒進詞表、或語感要調）："
echo "  git --no-pager diff -- src README.md | grep '^[+-]' | grep -v '^[+-][+-]'"

bold "[5/5] 下一步"
cat <<'EOF'
  1) 版號若變了，確認 package.json / CHANGELOG 沒被翻譯規則動到（產生器只碰中文）
  2) ⚠️ fork 自有內容可能被上游版蓋掉，逐一確認：package.json（test 腳本、
     devDependencies @soffits/dsh-telegram-bot）、README.md（Telegram 指令節）。
     被蓋掉就 `git checkout HEAD -- <檔>` 後手動合併上游的變更
  3) 有新的簡體用語？加進 tools/terminology-tw.json 再重跑 python3 tools/localize-tw.py
  4) 提交並推回自己的 fork：
       git add -A && git commit -m 'i18n(tw): 對齊上游 <ref>' && git push origin HEAD
  5) 重啟 DeepSeek Harness（link 安裝，重啟即生效，不必重裝外掛）
EOF
