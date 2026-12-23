# 秘密のミッション

Google Meetなどの通話と一緒に遊ぶ、3〜8人向けのブラウザゲームです。おすすめは5人。標準設定なら1ゲーム約5〜10分です。

## セットアップ

Node.js 24以上と npm を用意します。リポジトリのルートで実行します。

```sh
npm ci
npm run build
npm start
```

ブラウザで `http://localhost:3000` を開きます。1台で動作を見るときは、別々のブラウザプロファイルやPlaywrightのブラウザコンテキストを使ってください。同じブラウザのタブでは、同じルームの参加セッションを共有します。

### 環境変数

| 変数 | 既定値 | 用途 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | 待受アドレス |
| `PORT` | `3000` | HTTPポート |
| `DATA_FILE` | `.secret-mission/rooms.json` | ルーム、得点計算に必要な回答、参加セッションの保存先 |
| `SECURE_COOKIE` | `false` | 本番のHTTPS配信では `true` を設定 |

Supabase、Google Meet API、APIキーは不要です。アプリは音声・映像を取得しません。

## ゲームルール

1. ホストがニックネームを入力して部屋を作成し、招待URLか6文字のコードを共有します。3人以上で開始できます。自由会話は3〜8分、任務は1〜3件で、既定は5分・3件です。
2. 各自、通話の中で自分だけに見える秘密の任務をこなします。達成したらボタンを押します。会話時間中は申告を取り消せます。
3. 他の各プレイヤーについて、実際に配られた任務1件と同じカテゴリのダミー3件から、本物を1件選びます。全員の回答が揃うか、60秒経過すると締め切ります。時間切れで未送信の回答は0点です。
4. 全員の任務・申告・推理結果が公開されます。本人以外の全参加者を分母にして、過半数が承認した申告を達成とします。90秒で締め切り、棄権や未投票は承認に数えません。申告が0件の場合は投票を省略します。
5. 達成1件につき100点、正しく推理されていない達成任務はさらに50点、推理の正解1件につき100点です。最高得点が同点なら同順位です。ホストは同じメンバーのロビーに戻れます。

## 設計

TypeScriptのNode.jsサーバーを1プロセスで動かします。サーバーが `LOBBY → PLAYING → GUESSING → REVIEWING → RESULTS` を進め、本人の操作権限と回答・投票の重複を検証します。得点は確定した回答と投票から算出します。

同一オリジンのHTTP APIとリアルタイム接続（Node.js版はServer-Sent Events、Cloudflare版はWebSocket）で、各セッション向けの状態だけを配信します。推理段階には4択の文面が配信され、正解と全員の任務は答え合わせで公開されます。残り時間はサーバーの期限と時刻から表示します。再読み込みや切断後は同じブラウザと招待URLで復帰できます。Cookieの有効期間は24時間です。Cloudflare版では最後の更新から24時間後に部屋を削除します。Node.js版では接続者がいない場合に削除します。

## Cloudflare Workers にデプロイ

ルームごとに SQLite ベースの Durable Object を使います。ゲーム状態と時刻を永続化し、フェーズ切り替えには Durable Object のアラームを使います。参加者への状態配信には、アイドル時に休止できる WebSocket を使います。フロントエンドも同じ Worker の Static Assets から配信するため、データベースや外部の API キーは不要です。

### ローカルで確認

```sh
npm ci
npm run build
npm run dev:cloudflare
```

`http://localhost:8787` を開きます。同じテストを Cloudflare のローカルランタイムで実行するには、別のターミナルから `TEST_WORKER_URL=http://localhost:8787 npm run test:e2e` を実行します。Cloudflare版では実際の3分の会話タイマーを待ちます。

### 公開する

Cloudflare アカウントで Workers を利用できる状態にし、`workers.dev` のサブドメインを設定します。リポジトリのルートで次を実行してください。

```sh
npm run login:cloudflare
npm run deploy:cloudflare
```

Wrangler が出力した HTTPS の URL を開いてルームを作成し、招待URLを参加者に共有します。Worker 名は `wrangler.jsonc` の `name` で設定できます。初回のデプロイで Durable Object クラスのマイグレーションも適用されます。Cloudflare では `HOST`、`PORT`、`DATA_FILE`、`SECURE_COOKIE` の設定は不要です。HTTPS では Cookie に自動で `Secure` が付きます。

公開前に設定とバンドルを確認するには、`npm run deploy:cloudflare -- --dry-run` を実行します。

## Node.js ホストにデプロイ

Node.js 24以上をサポートする常時稼働のホストで、`npm ci --omit=dev` と `npm start` を使い、アプリを1インスタンスで動かします。`DATA_FILE` を永続ボリューム上の書き込み可能なパス（例 `/data/rooms.json`）に設定し、外部に公開しないでください。アプリの前段でHTTPSを終端し、本番では `SECURE_COOKIE=true` にします。

リバースプロキシを使う場合はSSEのレスポンスをバッファーせずに配信してください。Nginxでは `proxy_buffering off;` を指定できます。配信ができたら、参加者全員がアクセスできるHTTPSのホスト名でルームを作り、そこで発行した招待URLを共有します。

## テスト

```sh
npm test
npm run build
npx playwright install chromium
npm run test:e2e
```

既存のChromiumを使うには `CHROMIUM_PATH=/usr/bin/chromium npm run test:e2e` を実行します。E2Eは独立した5セッションで招待、参加、申告、再読み込み、一時切断、推理、投票、ランキング、再戦を確認します。サーバー時刻はテスト内で進めます。
