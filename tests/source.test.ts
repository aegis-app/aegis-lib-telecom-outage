// ==========================================
// 🧪 テスト: 通信障害情報ソース (巡回・ライフサイクル・失敗分離)
// ==========================================
// 📌 取得関数は URL → 応答のスタブに差し替え、実フィクスチャと
// 合成ページで3事業者の作法を検証する:
// - ドコモ: 地域ブロック単位の発生→復旧 (キーは発生日つき)
// - 楽天モバイル / ソフトバンク: 一覧タイトルのマーカーで
//   発生→訂正→復旧を追い、詳細から最終内容 (復旧時刻) を取る
// - 失敗分離: 1社の取得・解釈失敗はその事業者のスコープだけを
//   落とし、他社と既存の追跡状態を巻き込まない
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  DOCOMO_STATUS_URL,
  TelecomOutageSource,
} from "../src/source.js";
import {
  RAKUTEN_FAILURE_DETAIL_BASE,
  RAKUTEN_FAILURE_LIST_URL,
  SOFTBANK_IMPORTANT_API_URL,
} from "../src/convert.js";

function fixtureText(name: string): string {
  return readFileSync(new URL(`../../tests/fixtures/telecom/${name}`, import.meta.url), "utf-8");
}

// 🕐 2026-12-02 10:00 JST に固定 (ドコモの発生日キーの検証用)
const NOW = new Date("2026-12-02T01:00:00.000Z");
const SOFTBANK_PREV_YEAR_URL = `${SOFTBANK_IMPORTANT_API_URL}&year=2025`;
const EMPTY_SB_JSON = '{"total_count":0,"data":[]}';

type PageMap = Map<string, string | Error>;

function stubFetch(pages: PageMap): (url: string) => Promise<string> {
  return async (url: string): Promise<string> => {
    const v = pages.get(url);
    if (v === undefined) throw new Error(`unexpected url: ${url}`);
    if (v instanceof Error) throw v;
    return v;
  };
}

// 📄 実フィクスチャで埋めた素の状態 (ドコモ全正常・楽天と
// ソフトバンクは全案件復旧済み = 下書きゼロが正解の状態)
function basePages(): PageMap {
  return new Map<string, string | Error>([
    [DOCOMO_STATUS_URL, fixtureText("telecom-docomo-status.html")],
    [RAKUTEN_FAILURE_LIST_URL, fixtureText("telecom-rakuten-list.html")],
    [SOFTBANK_IMPORTANT_API_URL, fixtureText("telecom-softbank-list.json")],
    [SOFTBANK_PREV_YEAR_URL, EMPTY_SB_JSON],
  ]);
}

function makeSource(pages: PageMap): TelecomOutageSource {
  return new TelecomOutageSource({ fetchText: stubFetch(pages), now: () => NOW });
}

test("素の状態: 全事業者が健全で下書きは無い (復旧済み案件は追跡しない)", async () => {
  const snap = await makeSource(basePages()).fetchSnapshots();
  assert.deepEqual(snap.fetchedScopes.sort(), ["docomo", "rakuten", "softbank"]);
  assert.deepEqual(snap.failures, []);
  assert.deepEqual(snap.drafts, []);
});

test("ドコモ: 地域ブロックの発生→継続→復旧を追う", async () => {
  const pages = basePages();
  const source = makeSource(pages);
  await source.fetchSnapshots();

  // 📶 関東・甲信越で障害 (合成フィクスチャ: 東京 down / 神奈川 degraded)
  pages.set(DOCOMO_STATUS_URL, fixtureText("telecom-docomo-status-outage.html"));
  const occurred = await source.fetchSnapshots();
  const docomoDrafts = occurred.drafts.filter((d) => d.carrier === "docomo");
  assert.equal(docomoDrafts.length, 1);
  const draft = docomoDrafts[0];
  assert.equal(draft.key, "telecom-outage:docomo:kanto-koshinetsu:20261202");
  assert.equal(draft.status, "down");
  assert.deepEqual(draft.areas, [
    { name: "東京都", status: "down" },
    { name: "神奈川県", status: "degraded" },
  ]);
  assert.equal(draft.startedAt, NOW.toISOString());
  assert.ok(draft.detail.includes("東京都:"));

  // 🔁 継続中は同じキー・同じ開始時刻で下書きが出続ける
  const continuing = await source.fetchSnapshots();
  const again = continuing.drafts.filter((d) => d.carrier === "docomo");
  assert.equal(again.length, 1);
  assert.equal(again[0].key, draft.key);
  assert.equal(again[0].startedAt, draft.startedAt);

  // ✅ 全県正常へ戻ると復旧の下書きが1回だけ出る
  pages.set(DOCOMO_STATUS_URL, fixtureText("telecom-docomo-status.html"));
  const recovered = await source.fetchSnapshots();
  const recDrafts = recovered.drafts.filter((d) => d.carrier === "docomo");
  assert.equal(recDrafts.length, 1);
  assert.equal(recDrafts[0].status, "recovered");
  assert.equal(recDrafts[0].key, draft.key);
  assert.deepEqual(recDrafts[0].areas, draft.areas);
  const after = await source.fetchSnapshots();
  assert.equal(after.drafts.filter((d) => d.carrier === "docomo").length, 0);
});

// 📄 楽天モバイルの合成ページ (実ページと同じ構造)
const RAKUTEN_DETAIL_URL = `${RAKUTEN_FAILURE_DETAIL_BASE}5001/`;
const rakutenList = (title: string): string =>
  `<html><body><a href="/information/failure/5001/">${title}</a></body></html>`;
const RAKUTEN_DETAIL_ACTIVE = `<html><body>
<p style="text-align:right;">2026年12月2日</p>
<p>1. 日時<br>2026年12月2日（水）午前9時00分頃から<br>2. 影響エリア<br>東京都の一部地域<br>3. 対象サービスと影響<br>・データ通信（4G・5G）</p>
</body></html>`;
const RAKUTEN_DETAIL_RECOVERED = RAKUTEN_DETAIL_ACTIVE.replace(
  "2026年12月2日（水）午前9時00分頃から",
  "2026年12月2日（水）午前9時00分頃から2026年12月2日（水）午後3時26分まで",
);

test("楽天モバイル: 発生→訂正→復旧のライフサイクルを追う", async () => {
  const pages = basePages();
  pages.set(
    RAKUTEN_FAILURE_LIST_URL,
    rakutenList("通信サービスがご利用できない状況について（12月2日午前10時00分時点）"),
  );
  pages.set(RAKUTEN_DETAIL_URL, RAKUTEN_DETAIL_ACTIVE);
  const source = makeSource(pages);

  const occurred = await source.fetchSnapshots();
  const drafts = occurred.drafts.filter((d) => d.carrier === "rakuten");
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].key, "telecom-outage:rakuten:5001");
  assert.equal(drafts[0].status, "down");
  assert.equal(drafts[0].startedAt, "2026-12-02T00:00:00.000Z");
  assert.equal(drafts[0].endedAt, null);
  assert.deepEqual(drafts[0].areas, [{ name: "東京都の一部地域" }]);
  assert.equal(drafts[0].reportedAt, "2026-12-01T15:00:00.000Z");

  // 【訂正】でタイトルが変わると詳細を取り直す (内容は同じ)
  pages.set(
    RAKUTEN_FAILURE_LIST_URL,
    rakutenList("【訂正】通信サービスがご利用できない状況について（12月2日午後1時00分時点）"),
  );
  const corrected = await source.fetchSnapshots();
  assert.equal(corrected.drafts.filter((d) => d.carrier === "rakuten").length, 1);

  // 【復旧】で詳細の終了時刻つきの復旧下書きが出て、追跡が終わる
  pages.set(
    RAKUTEN_FAILURE_LIST_URL,
    rakutenList("【復旧】通信サービスがご利用できない状況について（12月2日午後3時30分時点）"),
  );
  pages.set(RAKUTEN_DETAIL_URL, RAKUTEN_DETAIL_RECOVERED);
  const recovered = await source.fetchSnapshots();
  const recDrafts = recovered.drafts.filter((d) => d.carrier === "rakuten");
  assert.equal(recDrafts.length, 1);
  assert.equal(recDrafts[0].status, "recovered");
  assert.equal(recDrafts[0].endedAt, "2026-12-02T06:26:00.000Z");
  const after = await source.fetchSnapshots();
  assert.equal(after.drafts.filter((d) => d.carrier === "rakuten").length, 0);
});

// 📄 ソフトバンクの合成ページ (実 API / 実詳細と同じ構造)
const SB_DETAIL_URL = "https://www.softbank.jp/mobile/info/personal/important/20261202-01/";
const sbList = (title: string): string =>
  JSON.stringify({
    total_count: 1,
    data: [
      {
        month: "202612",
        list: [
          {
            date: "20261202",
            display_date: "2026年12月2日",
            title,
            url: "/mobile/info/personal/important/20261202-01/",
            target: "",
            size: "",
            is_new: true,
            is_top: true,
          },
        ],
      },
    ],
  });
const SB_DETAIL_ACTIVE = `<html><body><p>掲載日：2026年12月2日</p><div class="h3_wrap"><h3>１．日時 </h3></div><br>2026年12月2日(水)午前8時30分頃から<br><div class="h3_wrap"><h3>２．影響エリア </h3></div><br>以下エリアの一部で影響が発生しております。<br>大阪府　　大阪市<br><div class="h3_wrap"><h3>３．対象サービスと影響 </h3></div><br>・ソフトバンクの携帯電話サービス<br><div class="h3_wrap"><h3>５．原因 </h3></div><br>設備故障</body></html>`;
const SB_DETAIL_RECOVERED = SB_DETAIL_ACTIVE.replace(
  "午前8時30分頃から",
  "午前8時30分頃から2026年12月2日(水)午後2時15分",
);

test("ソフトバンク: 一覧 JSON と詳細で発生→復旧を追う", async () => {
  const pages = basePages();
  pages.set(
    SOFTBANK_IMPORTANT_API_URL,
    sbList("携帯電話サービスがご利用しづらい状況について（12月2日午前10時00分時点）"),
  );
  pages.set(SB_DETAIL_URL, SB_DETAIL_ACTIVE);
  const source = makeSource(pages);

  const occurred = await source.fetchSnapshots();
  const drafts = occurred.drafts.filter((d) => d.carrier === "softbank");
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].key, "telecom-outage:softbank:20261202-01");
  assert.equal(drafts[0].status, "degraded");
  assert.equal(drafts[0].startedAt, "2026-12-01T23:30:00.000Z");
  assert.deepEqual(drafts[0].areas, [{ name: "大阪府 大阪市" }]);
  assert.ok(drafts[0].detail.includes("原因: 設備故障"));

  pages.set(
    SOFTBANK_IMPORTANT_API_URL,
    sbList("【復旧】携帯電話サービスがご利用しづらい状況について（12月2日午後2時30分時点）"),
  );
  pages.set(SB_DETAIL_URL, SB_DETAIL_RECOVERED);
  const recovered = await source.fetchSnapshots();
  const recDrafts = recovered.drafts.filter((d) => d.carrier === "softbank");
  assert.equal(recDrafts.length, 1);
  assert.equal(recDrafts[0].status, "recovered");
  assert.equal(recDrafts[0].endedAt, "2026-12-02T05:15:00.000Z");
});

test("失敗分離: 1社の失敗はそのスコープだけを落とし、他社を巻き込まない", async () => {
  const pages = basePages();
  pages.set(DOCOMO_STATUS_URL, new Error("fetch failed"));
  pages.set(RAKUTEN_FAILURE_LIST_URL, "<html><body>形の変わったページ</body></html>");
  pages.set(SOFTBANK_PREV_YEAR_URL, new Error("fetch failed"));
  const snap = await makeSource(pages).fetchSnapshots();
  assert.deepEqual(snap.fetchedScopes, []);
  assert.deepEqual(
    snap.failures.map((f) => f.scope).sort(),
    ["docomo", "rakuten", "softbank"],
  );
  assert.deepEqual(snap.drafts, []);
});

test("失敗分離: 新規案件の詳細が取れなくても事業者スコープは健全なまま", async () => {
  const pages = basePages();
  pages.set(
    RAKUTEN_FAILURE_LIST_URL,
    rakutenList("通信サービスがご利用できない状況について（12月2日午前10時00分時点）"),
  );
  pages.set(RAKUTEN_DETAIL_URL, new Error("fetch failed"));
  const snap = await makeSource(pages).fetchSnapshots();
  assert.ok(snap.fetchedScopes.includes("rakuten"));
  assert.deepEqual(snap.failures, []);
  // ⚠️ 詳細が無い案件は下書きを作らない (発生とも復旧とも誤読しない)
  assert.equal(snap.drafts.filter((d) => d.carrier === "rakuten").length, 0);
});
