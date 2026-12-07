#!/usr/bin/env python3
"""把上游簡體中文文案轉成臺灣繁體（台灣用語）。

為什麼需要這支腳本：本外掛沒有 i18n（字串直接寫死在 src/*.js 裡，不經過 DSH 的
Client locale 服務），所以任何語言包都碰不到它。唯一的辦法是改外掛本身；這裡用
「產生器」而不是手改翻譯，讓你維護的是詞表（tools/terminology-tw.json），不是
幾百條字串——上游改版後重跑一次即可。

流程（順序不可換）：
  1. 套用詞表（左側寫簡體）：搜索→搜尋、文件→檔案、回收站→資源回收筒…
  2. OpenCC s2twp（字 + 詞）：简→繁、软件→軟體、打印→列印…
  3. 套用人工覆寫（左側寫繁體）：整句級的修正

驗證（全部通過才寫回檔案）：
  - ASCII 骨架不變：原檔與譯檔去掉所有 CJK 字元後必須逐 byte 相同，
    代表程式碼、識別字、樣板字串（${…}）、正則、CSS 一個字都沒被動到。
  - 沒有殘留簡體：逐字 s2t 後仍會變形的字元即視為簡體（台灣標準異體白名單除外）。
  - 冪等：對已譯過的檔案再跑一次，輸出必須完全相同。

用法：
  python3 tools/localize-tw.py            # 翻譯並寫回（只改有差異的檔案）
  python3 tools/localize-tw.py --verify   # 只檢查現況，不寫檔（CI / refresh 用）
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

from opencc import OpenCC

ROOT = Path(__file__).resolve().parent.parent
TOOL = Path(__file__).resolve().parent

PHRASE = OpenCC("s2twp")  # 字 + 詞
CHAR = OpenCC("s2t")      # 逐字（驗證簡體殘留用）

DESC_FILES = ["package.json"]


def code_files() -> list[str]:
    """要翻譯的檔案：src 下所有 .js、test 下所有 .mjs、README。

    用 glob 而不是寫死清單——上游若新增／改名檔案，重跑就會自動涵蓋，
    不會出現「新檔案忘了翻」的漏網之魚。
    """
    paths = sorted(ROOT.glob("src/**/*.js")) + sorted(ROOT.glob("test/*.mjs"))
    readme = ROOT / "README.md"
    if readme.exists():
        paths.append(readme)
    return [p.relative_to(ROOT).as_posix() for p in paths]

CJK = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")
ASCII = re.compile(r"[\x00-\x7f]")

# OpenCC 逐字轉換會把這些台灣標準字形改成異體或罕用字，必須保留原樣
# （台→臺、里→裏、群→羣、秘→祕、吃→喫、干擾→乾擾…個個都是台灣正常寫法）
OK_VARIANT = set("台群裡核線准游只秘祕著干吃")


def load_table() -> tuple[list[tuple[str, str]], dict[str, str]]:
    data = json.loads((TOOL / "terminology-tw.json").read_text(encoding="utf-8"))
    table = [(a, b) for a, b in data["table"]]
    table.sort(key=lambda kv: -len(kv[0]))  # 長詞優先，避免短詞先吃掉
    for bad, good in table:
        if ASCII.search(bad) or ASCII.search(good):
            raise SystemExit(f"詞表條目不可含 ASCII：{bad!r} -> {good!r}")
        if bad in good and bad != good:
            # 置換結果含自己的左側 → 每跑一次就多疊一層（非冪等），直接擋掉
            raise SystemExit(f"詞表條目會自我遞迴：{bad!r} -> {good!r}")
    overrides = {k: v for k, v in data.get("overrides", {}).get("map", {}).items() if not k.startswith("_")}
    return table, overrides


def localize(text: str, table, overrides) -> str:
    for bad, good in table:
        if bad in text:
            text = text.replace(bad, good)
    text = PHRASE.convert(text)
    for bad, good in overrides.items():
        if bad in text:
            text = text.replace(bad, good)
    return text


def skeleton(text: str) -> str:
    """去掉所有 CJK 字元後的骨架：必須與原檔完全相同。"""
    return CJK.sub("", text)


def simplified_leftovers(text: str) -> list[str]:
    bad = []
    for ch in set(CJK.findall(text)):
        if ch in OK_VARIANT:
            continue
        if CHAR.convert(ch) != ch:
            bad.append(ch)
    return sorted(bad)


def convert_file(rel: str, table, overrides) -> tuple[str, str] | None:
    path = ROOT / rel
    original = path.read_text(encoding="utf-8")
    localized = localize(original, table, overrides)
    if skeleton(original) != skeleton(localized):
        raise SystemExit(f"{rel}：ASCII 骨架被改動——詞表不可含 ASCII，且換行/縮排不可變")
    leftovers = simplified_leftovers(localized)
    if leftovers:
        raise SystemExit(f"{rel}：殘留簡體字 {''.join(leftovers)}")
    again = localize(localized, table, overrides)
    if again != localized:
        raise SystemExit(f"{rel}：非冪等——第二次轉換仍有變化")
    if localized == original:
        return None
    return original, localized


def convert_description(table, overrides) -> tuple[str, str] | None:
    for rel in DESC_FILES:
        path = ROOT / rel
        raw = path.read_text(encoding="utf-8")
        data = json.loads(raw)
        desc = data.get("description")
        if not isinstance(desc, str):
            continue
        new = localize(desc, table, overrides)
        if new == desc:
            continue
        data["description"] = new
        return raw, json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    return None


def main() -> int:
    verify_only = "--verify" in sys.argv[1:]
    table, overrides = load_table()

    hits = {bad: 0 for bad, _ in table}
    changed: list[str] = []
    files = code_files()
    for rel in files:
        text = (ROOT / rel).read_text(encoding="utf-8")
        for bad, _ in table:
            if bad in text:
                hits[bad] += text.count(bad)

    problems = 0
    print(f"檢查檔案：{'、'.join(files)}")
    for rel in files:
        result = convert_file(rel, table, overrides)
        if result is None:
            print(f"  = {rel}（已是臺灣繁體）")
            continue
        if verify_only:
            print(f"  ! {rel} 尚有簡體未轉換")
            problems += 1
            continue
        (ROOT / rel).write_text(result[1], encoding="utf-8")
        changed.append(rel)
        print(f"  * {rel}（已轉換）")

    desc = convert_description(table, overrides)
    if desc is not None:
        if verify_only:
            print("  ! package.json description 尚有簡體未轉換")
            problems += 1
        else:
            (ROOT / DESC_FILES[0]).write_text(desc[1], encoding="utf-8")
            changed.append(DESC_FILES[0])
            print(f"  * {DESC_FILES[0]} description（已轉換）")

    unused = [bad for bad, n in hits.items() if n == 0]
    print(f"\n詞表 {len(table)} 條 · 本次命中 {len(table) - len(unused)} 條 · 未命中 {len(unused)} 條（留給未來上游版本）")
    if changed:
        print("寫回：" + "、".join(changed))
    print("✅ 驗證通過：ASCII 骨架不變、無殘留簡體、冪等")
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main())
