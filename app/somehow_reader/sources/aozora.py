"""Aozora Bunko: catalog, download and notation parser."""

from __future__ import annotations

import csv
import io
import re
import zipfile
from pathlib import Path

from ..document import Block, Document, Seg

CATALOG_URL = "https://www.aozora.gr.jp/index_pages/list_person_all_extended_utf8.zip"


# ---------------------------------------------------------------- catalog


def to_hiragana(s: str) -> str:
    return "".join(chr(ord(c) - 0x60) if "ァ" <= c <= "ヶ" else c for c in s)


def person_name(sei: str, mei: str) -> str:
    # foreign names are written in katakana; keep a space between the parts like the library does
    if mei and re.fullmatch(r"[ァ-ヶー・＝=]+", sei + mei):
        return f"{sei} {mei}"
    return f"{sei}{mei}"


def parse_catalog(zip_bytes: bytes) -> tuple[list[dict], list[dict]]:
    """Works (one row each) and persons (one row per work x person, as in the CSV)."""
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
        name = next(n for n in zf.namelist() if n.endswith(".csv"))
        text = zf.read(name).decode("utf-8-sig")
    works: dict[str, dict] = {}
    persons: list[dict] = []
    for row in csv.DictReader(io.StringIO(text)):
        wid = row["作品ID"]
        w = works.get(wid)
        if w is None:
            w = works[wid] = {
                "work_id": wid,
                "title": row["作品名"],
                "title_yomi": row["作品名読み"],
                "subtitle": row["副題"],
                "kana_type": row["文字遣い種別"],
                "ndc": row["分類番号"],
                "authors": [],
                "others": [],
                "author_yomi": [],
                "text_url": row["テキストファイルURL"],
                "text_encoding": row["テキストファイル符号化方式"],
                "card_url": row["図書カードURL"],
                "published": row["公開日"],
            }
        person = person_name(row["姓"], row["名"])
        persons.append(
            {
                "work_id": wid,
                "name": person,
                "yomi": to_hiragana(f"{row['姓読み']}{row['名読み']}"),
                "role": row["役割フラグ"],
                "born": row["生年月日"][:4],
                "died": row["没年月日"][:4],
            }
        )
        if row["役割フラグ"] == "著者":
            w["authors"].append(person)
            w["author_yomi"].append(f"{row['姓読み']}{row['名読み']}")
        else:
            w["others"].append(f"{person}（{row['役割フラグ']}）")
    out = []
    for w in works.values():
        if not w["text_url"]:
            continue
        out.append(
            {
                "work_id": w["work_id"],
                "title": w["title"] + (f" {w['subtitle']}" if w["subtitle"] else ""),
                "title_yomi": to_hiragana(w["title_yomi"]),
                "author": "・".join(w["authors"]),
                "author_yomi": to_hiragana("・".join(w["author_yomi"])),
                "others": "・".join(w["others"]),
                "kana_type": w["kana_type"],
                "ndc": w["ndc"],
                "text_url": w["text_url"],
                "text_encoding": w["text_encoding"],
                "card_url": w["card_url"],
                "published": w["published"],
            }
        )
    listed = {w["work_id"] for w in out}
    return out, [p for p in persons if p["work_id"] in listed]


# NDC (Nippon Decimal Classification) labels for the codes that are common in Aozora Bunko
_NDC_CLASS = {
    "0": "総記", "1": "哲学・宗教", "2": "歴史・地理", "3": "社会科学", "4": "自然科学",
    "5": "技術・家政", "6": "産業", "7": "芸術・スポーツ", "8": "言語", "9": "文学",
}
_NDC_LABELS = {
    "121": "日本思想", "210": "日本史", "222": "中国史", "289": "伝記", "291": "日本の地理・紀行",
    "312": "政治史", "367": "家族・女性", "451": "気象", "596": "料理", "712": "彫刻",
    "721": "日本画", "751": "陶芸", "770": "演劇", "771": "劇場・演出", "772": "演劇史",
    "774": "歌舞伎", "775": "各種の演劇", "778": "映画", "779": "大衆演芸", "786": "野外活動",
    "787": "釣り・狩猟", "901": "文学理論", "910": "日本文学（総記）", "911": "日本の詩歌",
    "912": "日本の戯曲", "913": "日本の小説・物語", "914": "日本の評論・随筆", "915": "日本の日記・書簡・紀行",
    "916": "日本の記録・ルポルタージュ", "917": "箴言・アフォリズム", "918": "日本文学の作品集", "919": "漢詩文",
}
_NDC_LANG = {"2": "中国", "3": "英米", "4": "ドイツ", "5": "フランス", "6": "スペイン", "7": "イタリア", "8": "ロシア", "9": "その他の国の"}
_NDC_FORM = {"1": "詩", "2": "戯曲", "3": "小説・物語", "4": "評論・随筆", "5": "日記・書簡・紀行", "6": "記録", "7": "箴言", "8": "作品集", "9": "その他"}


def ndc_label(code: str) -> str:
    kids = code.startswith("K")
    c = code.lstrip("K")
    if c in _NDC_LABELS:
        label = _NDC_LABELS[c]
    elif c.startswith("9") and c[1] in _NDC_LANG and c[2] == "0":
        label = f"{_NDC_LANG[c[1]]}文学"
    elif c.startswith("9") and c[1] in _NDC_LANG and c[2] in _NDC_FORM:
        label = f"{_NDC_LANG[c[1]]}文学の{_NDC_FORM[c[2]]}"
    else:
        label = _NDC_CLASS.get(c[:1], "")
    return ("児童書：" if kids else "") + label


KANA_ROWS = {
    "あ": "あいうえおぁぃぅぇぉゔ", "か": "かきくけこがぎぐげご", "さ": "さしすせそざじずぜぞ",
    "た": "たちつてとだぢづでどっ", "な": "なにぬねの", "は": "はひふへほばびぶべぼぱぴぷぺぽ",
    "ま": "まみむめも", "や": "やゆよゃゅょ", "ら": "らりるれろ", "わ": "わをんゐゑ",
}


def extract_text(zip_bytes: bytes, encoding_hint: str = "") -> str:
    with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
        names = [n for n in zf.namelist() if n.lower().endswith(".txt")]
        if not names:
            raise ValueError("no .txt in archive")
        raw = zf.read(names[0])
    return decode_bytes(raw, encoding_hint)


def decode_bytes(raw: bytes, encoding_hint: str = "") -> str:
    if raw.startswith(b"\xef\xbb\xbf") or encoding_hint.upper().startswith("UTF"):
        return raw.decode("utf-8-sig", errors="replace")
    for enc in ("cp932", "shift_jisx0213"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("cp932", errors="replace")


# ---------------------------------------------------------------- parser

_KANJI = r"〓々〆〇ヶ仝㐀-䶿一-鿿豈-﫿\U00020000-\U0003ffff"
_RUBY_EXPLICIT = re.compile(r"｜([^｜《》]+?)《([^《》]+)》")
_RUBY_KANJI = re.compile(rf"([{_KANJI}]+)《([^《》]+)》")
_RUBY_ALNUM = re.compile(r"([A-Za-zＡ-Ｚａ-ｚ0-9０-９]+)《([^《》]+)》")
_RUBY_KANA = re.compile(r"([ァ-ヴー]+|[ぁ-ゖ]+)《([^《》]+)》")
_GAIJI = re.compile(r"※［＃([^］]*)］")
_NOTE = re.compile(r"［＃([^］]*)］")
_HEADING = re.compile(r"「(.+?)」は(大|中|小)見出し")
_MENKUTEN = re.compile(r"(?:第[34]水準)?([12])-(\d{1,2})-(\d{1,2})")
_UCODE = re.compile(r"U\+([0-9A-Fa-f]{4,6})")
_HEADING_LEVEL = {"大": 1, "中": 2, "小": 3}
# placeholders for ruby markers while annotations are processed
_RUBY_OPEN = "\ue001"
_RUBY_SEP = "\ue002"
_RUBY_CLOSE = "\ue003"


def gaiji_to_char(note: str) -> str | None:
    """Map a gaiji annotation such as 「てへん＋丑」、第4水準2-12-93 to a character."""
    m = _UCODE.search(note)
    if m:
        try:
            return chr(int(m.group(1), 16))
        except ValueError:
            pass
    m = _MENKUTEN.search(note)
    if m:
        men, ku, ten = (int(x) for x in m.groups())
        if 1 <= ku <= 94 and 1 <= ten <= 94:
            b = bytes([0xA0 + ku, 0xA0 + ten])
            if men == 2:
                b = b"\x8f" + b
            try:
                return b.decode("euc_jisx0213")
            except UnicodeDecodeError:
                return None
    return None


def _replace_gaiji(line: str) -> str:
    def repl(m: re.Match) -> str:
        return gaiji_to_char(m.group(1)) or "〓"

    return _GAIJI.sub(repl, line)


def _mark_ruby(line: str) -> str:
    def mk(m: re.Match) -> str:
        return f"{_RUBY_OPEN}{m.group(1)}{_RUBY_SEP}{m.group(2)}{_RUBY_CLOSE}"

    line = _RUBY_EXPLICIT.sub(mk, line)
    for pat in (_RUBY_KANJI, _RUBY_ALNUM, _RUBY_KANA):
        line = pat.sub(mk, line)
    return line


def _to_segs(line: str) -> list[Seg]:
    segs: list[Seg] = []
    pos = 0
    pat = re.compile(f"{_RUBY_OPEN}(.*?){_RUBY_SEP}(.*?){_RUBY_CLOSE}")
    for m in pat.finditer(line):
        if m.start() > pos:
            segs.append(("t", line[pos : m.start()]))
        segs.append(("r", m.group(1), m.group(2)))
        pos = m.end()
    if pos < len(line):
        segs.append(("t", line[pos:]))
    return [s for s in segs if s[1]]


def _normalize_odoriji(s: str) -> str:
    return s.replace("／″＼", "〴〵").replace("／＼", "〳〵")


def split_header_footer(text: str) -> tuple[list[str], list[str], list[str]]:
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    # header: title/author lines, then an optional block between dashed lines
    dash_idx = [i for i, l in enumerate(lines[:80]) if re.fullmatch(r"-{20,}", l.strip())]
    if len(dash_idx) >= 2:
        head = lines[: dash_idx[0]]
        body_start = dash_idx[1] + 1
    else:
        blank = next((i for i, l in enumerate(lines) if not l.strip()), 0)
        head = lines[:blank]
        body_start = blank
    body = lines[body_start:]
    foot_idx = next((i for i, l in enumerate(body) if l.startswith("底本：")), None)
    footer: list[str] = []
    if foot_idx is not None:
        footer = body[foot_idx:]
        body = body[:foot_idx]
    return head, body, footer


def parse_text(text: str, *, title: str = "", author: str = "") -> Document:
    head, body, footer = split_header_footer(text)
    head = [h.strip() for h in head if h.strip()]
    if not title and head:
        title = head[0]
    if not author and len(head) > 1:
        author = head[-1]

    blocks: list[Block] = []
    pending_break = False
    for raw in body:
        line = _normalize_odoriji(raw.rstrip())
        line = _replace_gaiji(line)
        line = _mark_ruby(line)

        heading_level = None
        page_break = False
        for note in _NOTE.findall(line):
            hm = _HEADING.search(note)
            if hm:
                heading_level = _HEADING_LEVEL[hm.group(2)]
            elif note in ("改ページ", "改丁", "改見開き", "改段"):
                page_break = True
            elif re.fullmatch(r"(ここから)?[大中小]見出し", note):
                heading_level = _HEADING_LEVEL[note[-3]]
        line = _NOTE.sub("", line)

        if page_break:
            pending_break = True
        content = line.strip().strip("　")
        if not content:
            continue
        if pending_break and blocks:
            blocks.append(Block("break"))
        pending_break = False
        segs = _to_segs(line.lstrip("　 "))
        if heading_level:
            blocks.append(Block("h", segs, level=heading_level))
        else:
            blocks.append(Block("p", segs))

    colophon = "\n".join(l for l in footer if l.strip())
    return Document(title=title, author=author, lang="ja", blocks=blocks, colophon=colophon)
