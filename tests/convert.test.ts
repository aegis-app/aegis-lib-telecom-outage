// ==========================================
// 🧪 テスト: 通信障害情報の変換 (事業者ページ → 構造化データ)
// ==========================================
// 📌 フィクスチャは 2026-12-02 に実ページから取得したもの
// (ドコモは全県正常な時点、楽天・ソフトバンクは全案件が
// 復旧済みの時点)。ドコモの障害ありフィクスチャだけは、
// 実取得 (全正常) から東京=img_bad / 神奈川=img_nogood_1 へ
// 書き換えた合成品であることをファイル冒頭に明記してある。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  findJapaneseDateTimes,
  parseDocomoStatusPage,
  parseJapaneseDateTime,
  parseRakutenFailureDetail,
  parseRakutenFailureList,
  parseSoftbankImportantDetail,
  parseSoftbankImportantList,
  statusFromIncidentTitle,
} from "../src/convert.js";

function fixtureText(name: string): string {
  return readFileSync(new URL(`../../tests/fixtures/telecom/${name}`, import.meta.url), "utf-8");
}

test("ドコモ: 実ページ (全県正常) は47都道府県がすべて good で解釈できる", () => {
  const parsed = parseDocomoStatusPage(fixtureText("telecom-docomo-status.html"));
  assert.ok(parsed.ok);
  assert.equal(parsed.value.length, 47);
  assert.ok(parsed.value.every((p) => p.status === "good"));
  // 📌 備考は正常時にも入ることがある (石川県)。状態とは独立
  const ishikawa = parsed.value.find((p) => p.name === "石川県");
  assert.ok(ishikawa && ishikawa.remark.length > 0);
  assert.equal(ishikawa.regionId, "hokuriku");
});

test("ドコモ: 合成の障害ありページでは影響県と地域ブロックが取れる", () => {
  const parsed = parseDocomoStatusPage(fixtureText("telecom-docomo-status-outage.html"));
  assert.ok(parsed.ok);
  const affected = parsed.value.filter((p) => p.status !== "good");
  assert.deepEqual(
    affected.map((p) => [p.name, p.status, p.regionId]),
    [
      ["東京都", "down", "kanto-koshinetsu"],
      ["神奈川県", "degraded", "kanto-koshinetsu"],
    ],
  );
  assert.ok(affected[0].remark.includes("ご利用いただけない"));
});

test("ドコモ: 行が欠けたページや未知アイコンは解釈健全性で弾く", () => {
  const html = fixtureText("telecom-docomo-status.html");
  const truncated = parseDocomoStatusPage(html.slice(0, 4000));
  assert.equal(truncated.ok, false);
  // 📌 ページ冒頭の凡例にも同じアイコン名が出るため、東京都の行の
  // アイコンだけを未知のものへ差し替える
  const tokyoAt = html.indexOf("東京都");
  const unknownIcon = parseDocomoStatusPage(
    html.slice(0, tokyoAt) + html.slice(tokyoAt).replace("img_good.png", "img_weird.png"),
  );
  assert.equal(unknownIcon.ok, false);
});

test("楽天モバイル: 実一覧は案件IDと復旧マーカーが取れる", () => {
  const parsed = parseRakutenFailureList(fixtureText("telecom-rakuten-list.html"));
  assert.ok(parsed.ok);
  assert.equal(parsed.value.length, 10);
  assert.equal(parsed.value[0].id, "4005");
  assert.equal(parsed.value[0].status, "recovered");
  assert.equal(
    parsed.value[0].url,
    "https://network.mobile.rakuten.co.jp/information/failure/4005/",
  );
  const empty = parseRakutenFailureList("<html><body>メンテナンス中</body></html>");
  assert.equal(empty.ok, false);
});

test("楽天モバイル: 実詳細は日時範囲・掲載日・対象サービスが取れる", () => {
  const parsed = parseRakutenFailureDetail(fixtureText("telecom-rakuten-detail.html"));
  assert.ok(parsed.ok);
  // 2026年11月20日(金)午後11時頃 → 2026年11月24日(火)午後8時26分 (JST)
  assert.equal(parsed.value.startedAt, "2026-11-20T14:00:00.000Z");
  assert.equal(parsed.value.endedAt, "2026-11-24T11:26:00.000Z");
  assert.equal(parsed.value.publishedAt, "2026-11-20T15:00:00.000Z");
  assert.ok(parsed.value.detail.startsWith("対象サービス:"));
  // 🧹 ページ共通部品 (パンくず) は概要へ混ざらない
  assert.ok(!parsed.value.detail.includes("障害情報のお知らせ"));
  // 📌 この案件のエリア欄は KDDI ページへの誘導のみで、エリア名の
  // 掲載が無い (パートナー回線の案件)。空が正直な解釈
  assert.deepEqual(parsed.value.areas, []);
  const broken = parseRakutenFailureDetail("<html><body>not found</body></html>");
  assert.equal(broken.ok, false);
});

test("ソフトバンク: 実 JSON は案件ID・タイトル・URLが取れる", () => {
  const parsed = parseSoftbankImportantList(fixtureText("telecom-softbank-list.json"));
  assert.ok(parsed.ok);
  assert.equal(parsed.value.length, 9);
  assert.equal(parsed.value[0].id, "20261121-01");
  assert.equal(parsed.value[0].status, "recovered");
  assert.equal(
    parsed.value[0].url,
    "https://www.softbank.jp/mobile/info/personal/important/20261121-01/",
  );
});

test("ソフトバンク: 件数の不一致や壊れた JSON は解釈健全性で弾く", () => {
  const json = fixtureText("telecom-softbank-list.json");
  const mismatched = parseSoftbankImportantList(json.replace('"total_count":9', '"total_count":3'));
  assert.equal(mismatched.ok, false);
  assert.equal(parseSoftbankImportantList("{not json").ok, false);
  assert.equal(parseSoftbankImportantList('{"total_count":0,"data":[]}').ok, true);
});

test("ソフトバンク: 実詳細はエリア・日時・復旧日時・原因が取れる", () => {
  const parsed = parseSoftbankImportantDetail(fixtureText("telecom-softbank-detail.html"));
  assert.ok(parsed.ok);
  // 2026年11月21日(土)午前7時00分頃 → 復旧 11月25日(水)午後4時43分 (JST)
  assert.equal(parsed.value.startedAt, "2026-11-20T22:00:00.000Z");
  assert.equal(parsed.value.endedAt, "2026-11-25T07:43:00.000Z");
  assert.equal(parsed.value.publishedAt, "2026-11-24T15:00:00.000Z");
  assert.deepEqual(parsed.value.areas, [
    "福島県 福島市、耶麻郡（北塩原村、猪苗代町）",
    "長野県 長野市、大町市、北安曇郡白馬村、上水内郡小川村",
    "岐阜県 高山市、飛騨市、郡上市",
  ]);
  assert.ok(parsed.value.detail.includes("原因: 天候不良による停電など"));
  const broken = parseSoftbankImportantDetail("<html><body>not found</body></html>");
  assert.equal(broken.ok, false);
});

test("日本語日時の解釈: 午前/午後・頃・範囲", () => {
  assert.equal(
    parseJapaneseDateTime("2026年11月21日(土)午前7時00分頃から"),
    "2026-11-20T22:00:00.000Z",
  );
  assert.equal(
    parseJapaneseDateTime("2026年12月2日（水）午後12時30分時点"),
    "2026-12-02T03:30:00.000Z",
  );
  assert.equal(
    parseJapaneseDateTime("2026年12月2日（水）午前12時05分"),
    "2026-12-01T15:05:00.000Z",
  );
  assert.equal(parseJapaneseDateTime("日時は未定です"), null);
  assert.deepEqual(
    findJapaneseDateTimes("2026年11月20日（金）午後11時頃から2026年11月24日（火）午後8時26分まで"),
    ["2026-11-20T14:00:00.000Z", "2026-11-24T11:26:00.000Z"],
  );
});

test("タイトルからの状態判定", () => {
  assert.equal(statusFromIncidentTitle("【復旧】通信サービスがご利用できない状況について"), "recovered");
  assert.equal(statusFromIncidentTitle("通信サービスがご利用できない状況について"), "down");
  assert.equal(statusFromIncidentTitle("【訂正】通信サービスがご利用いただけない状況について"), "down");
  assert.equal(statusFromIncidentTitle("通信サービスがご利用しづらい状況について"), "degraded");
});
