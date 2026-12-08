# aegis-lib-telecom-outage

通信障害情報 (通信事業者3社: NTTドコモ / 楽天モバイル / ソフトバンクの
公開ページ) の取り込みライブラリ。
Aegis ハブ (aegis-alert-system) の `src/sources/telecom-outage.ts` /
`src/convert/telecom-outage.ts` から分離した種別ライブラリ
(判断記録 28 の種別)。

- 変換 (`convert`): 事業者ごとの公開ページ・JSON を構造化データへ。
- ドコモ: 地域別ステータスページを47都道府県 × 状態アイコンで解釈
(県単位の状態 `good` / `degraded` / `down` と備考。解釈健全性は
「47都道府県が既知のアイコンでそろうこと」)
- 楽天モバイル: 障害情報の一覧 (案件ID・マーカー) と
詳細ページの番号付きセクション (日時 / 影響エリア /
対象サービスと影響 / 原因)
- ソフトバンク: 重要なお知らせ JSON API と詳細ページ
(全角見出しの番号付きセクション。件数照合つき)
- 解釈健全性 (parse-health) を満たさない応答は `ok: false` で返す
- 巡回 (`source`): `TelecomOutageSource#fetchSnapshots()` が事業者を
スコープとする下書き (TelecomOutageDraft) と、健全に取得できた
事業者の集合 (fetchedScopes) を返す。事業者単位で失敗を分離し、
発生→続報→復旧のライフサイクル (復旧の下書きは1回だけ) を追う
- 型 (`types`): `TelecomOutageEvent` / `TelecomOutageDraft` /
`TelecomCarrierId` (`docomo` / `rakuten` / `softbank`) /
`TelecomOutageStatus` (`degraded` / `down` / `recovered`)
(封筒 `A2sEventBase` は aegis-lib-core が正)

依存: `aegis-lib-core` (ログ・テキスト取得 (403 時 curl
フォールバック / 送信プロキシ対応)・封筒型)

Python 版: 兄弟リポジトリ `aegis-lib-telecom-outage-py` (同じ
フィクスチャを契約として、出力の一致を契約テストで固定している。
二言語方針は `https://github.com/aegis-app/aegis-lib-core/blob/main/SPLIT-PLAN.md` 参照)

## 使い方

```ts
import { TelecomOutageSource} from "aegis-lib-telecom-outage";

const snapshots = await new TelecomOutageSource().fetchSnapshots();
for (const draft of snapshots.drafts) {
console.log(draft.carrierName, draft.status, draft.areas);
}
```

```python
# Python 版 (aegis-lib-telecom-outage-py)
from aegis_lib_telecom_outage import TelecomOutageSource

snapshots = TelecomOutageSource().fetch_snapshots()
for draft in snapshots.drafts:
print(draft.carrier_name, draft.status, draft.areas)
```

## テスト

```sh
npm test # tsc ビルド + node --test (16件、実フィクスチャ使用)
```
