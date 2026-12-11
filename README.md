# Somehow Reader

青空文庫と Project Gutenberg の作品をローカルのブラウザで読み、ローカル GPU 上の
[Irodori-TTS](https://github.com/Aratako/Irodori-TTS)（既定は v4.1-Small）で読み上げるソフトです。
旧字旧仮名の作品や外国語の作品は、OpenRouter 経由の LLM で現代語訳・日本語訳・抄訳・要約を作って、
それを読み上げることもできます。外部への公開は想定していません（127.0.0.1 でだけ待ち受けます）。

## できること

- **探す**: 青空文庫（約 1.8 万作品）と Project Gutenberg のカタログから作品を探して書棚に追加する。カタログは初回に取得する
  - キーワード（青空文庫は読み・ひらがなでも引ける）
  - 眺める: 青空文庫は作家（50 音、生没年つき・翻訳者でも）、作品名（50 音）、分類（NDC。児童書は K つき）から。
    Gutenberg は書棚（Bookshelves）から。どれも 100 件ずつ「さらに表示」
  - **AI に相談**: 読みたい方向性を書くと、LLM が作品を挙げ、カタログと照合して実在する作品だけを「読む」ボタンつきで出す
    （作品名の表記ゆれは読みでも照合。見つからなかった提案は別に表示）。「ほかにも」で重複を除いて追加で聞ける
- **読む**: ルビ・見出し・外字（JIS X 0213 の面区点、U+XXXX）・くの字点を解釈して表示する。横書き／縦書き、文字の大きさを切り替えられる
- **聞く**: 文ごとに読み上げ、読んでいる文を強調して追いかける。文をクリックするとそこから読む。
  先の数文を先に合成しておくので途切れにくい。合成した音声はディスクにキャッシュする
  - 速さ（0.7〜2 倍、音程は保つ）、Space で再生／一時停止、←→（縦書きでは ↑↓）で前後の文
  - 新仮名の作品ではルビを読みに使う（難読語の読み間違いが減る）。旧仮名のルビは旧仮名のままなので使わない
- **声**: 声の説明（例「落ち着いた声の女性が、穏やかに朗読している」）から見本を 1 本作り、それを参照音声として以降の文に使う。
  文ごとに声が変わるのを防げる。手持ちの音声ファイルをアップロードして声にすることもできる
- **現代語訳・翻訳**: 本文を数千字ずつに分けて OpenRouter に送り、処理済みの部分から読める・聞ける
  - 種類: 現代語訳／日本語訳（全訳）／抄訳（約 1/3）／要約。追加の指示も書ける
  - モデルは OpenRouter のモデル一覧から選ぶ（料金と、作品全体の費用の目安を表示）
  - 原文と変換文を切り替えると、だいたい同じ位置に移る
- 読みかけの位置（どの表示の何文目か）を作品ごとに覚える。「目次」から見出しへ移れる
- **読みの補正**: 表記→読み（例: 蟋蟀→こおろぎ）を登録すると、読み上げのときだけ置き換える
  - 本文を選択すると出る「読みを直す」か、再生バーの「読みを直す」から登録する。範囲は「この作品だけ」か「すべての作品」
  - 補正後に TTS へ送る文を確認でき、その場で試聴できる。選択した語にルビがあれば、ルビを読みの初期値にする
  - 「この段落を調べる」で、LLM に誤読されそうな語と読みを挙げさせ、選んで登録できる（1 段落で $0.001 未満）。
    LLM の読みが原文のルビと違うこともある（羅生門の「円柱」はルビでは「まるばしら」）ので、確かめてから使う
  - 一覧と削除は「声と設定」でもできる

## 構成

```
app/   FastAPI のアプリ本体とブラウザ用の画面（素の HTML/JS）。SQLite と JSON を data/ に置く
tts/   Irodori-TTS を読み込んで HTTP で合成する小さなサーバー（/v1/synthesize, /v1/voices）
data/  書棚・カタログ・変換結果（reader.db）、本文（works/）、音声キャッシュ（audio/）、声（voices/）
```

ブラウザ → app（:8770）→ tts（:8771）/ OpenRouter / 青空文庫・Gutenberg

## 使い方

```sh
cp .env.example .env   # OPENROUTER_API_KEY を書く（現代語訳などを使わないなら空でもよい）
```

### A. TTS もコンテナで動かす（GPU コンテナが使える環境）

ホストに NVIDIA ドライバと [nvidia-container-toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)
が必要です。

```sh
docker compose --profile gpu up -d --build   # .env に COMPOSE_PROFILES=gpu と書けば --profile は不要
```

初回はモデル（約 1GB）を Hugging Face から取得します。`~/.cache/huggingface` をマウントするので、
ホストで取得済みならそれを使います。

### B. TTS はホストで動かす（GPU コンテナが使えない環境）

既存の Irodori-TTS のチェックアウト（`uv sync --extra cu128` 済み）を使います。

```sh
scripts/run-host-tts.sh            # IRODORI_DIR（既定 ~/Irodori-TTS）の .venv で tts/server.py を起動
docker compose -f compose.yaml -f compose.host-tts.yaml up -d --build
```

app はホストのネットワークに参加して 127.0.0.1:8771 の TTS を使います（待ち受けは 127.0.0.1:8770 のまま）。

どちらも http://127.0.0.1:8770/ を開きます。

### Docker を使わずに動かす（開発用）

```sh
cd app && uv venv && uv pip install -e .
set -a; . ../.env; set +a
DATA_DIR=../data TTS_URL=http://127.0.0.1:8771 .venv/bin/somehow-reader
```

## 設定（環境変数）

| 変数 | 既定 | 説明 |
| --- | --- | --- |
| `OPENROUTER_API_KEY` | なし | 現代語訳などに使う |
| `OPENROUTER_DEFAULT_MODEL` | `anthropic/claude-sonnet-5.5` | 変換ダイアログの初期値 |
| `OPENROUTER_MODELS` | Sonnet 5.5, Haiku 5.5, Gemini 3.8 Flash, DeepSeek V4.1 Flash | 候補の先頭に出すモデル |
| `APP_PORT` | 8770 | |
| `TTS_CHECKPOINT` | `Aratako/Irodori-TTS-v4.1-Small` | Hugging Face のリポジトリかローカルのパス |
| `TTS_PRECISION` | GPU では `bf16` | |
| `TTS_NUM_STEPS` | チェックポイントの推奨値 | 画面の「生成ステップ数」で文ごとに上書きできる |
| `HF_CACHE_DIR` | `~/.cache/huggingface` | コンテナにマウントするモデルのキャッシュ |

## 目安（RTX 3060 12GB）

- v4.1-Small・bf16: 14 秒の音声を約 2.5 秒で合成（既定ステップ数）。16 ステップで約 1.4 秒、8 ステップで約 1 秒。
  8 ステップでは難しい語が崩れることがあった。VRAM は TTS だけで約 5GB
- 現代語訳: 「羅生門」（約 5,700 字、5 分割）を claude-haiku-5.5 で約 1 分・約 $0.008

## テスト

```sh
PLAYWRIGHT_DIR=<playwright を入れたディレクトリ> node tests/e2e.mjs http://127.0.0.1:8770 <スクリーンショットの出力先>
```

書棚に「羅生門」（旧字旧仮名版, 000128）とその現代語訳、「吾輩は猫である」（000789）がある状態を前提にしています。
`E2E_AI=1` を付けると AI のお勧めも試します（OpenRouter を呼ぶので約 $0.02〜0.04 かかります）。
テストは読みかけの位置を動かします。

## 注意

- 青空文庫・Project Gutenberg には作品を開くたびに 1 回だけアクセスします（カタログは手動更新）。
  Gutenberg は機械的な大量取得を禁じているので、一括取得はしないでください
- 生成音声には Irodori-TTS の仕組みで電子透かし（SilentCipher）が入ります
