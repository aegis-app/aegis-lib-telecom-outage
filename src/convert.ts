// ==========================================
// 📶 通信障害情報ページの変換 (通信事業者 → 構造化データ)
// ==========================================
// 📌 通信事業者の障害情報は統一形式が無く、事業者ごとに公開
// ページの形が違う。本モジュールは事業者ごとのパーサを持ち、
// 「キャリア × 案件」の下書き材料へそろえる (判断記録 28)。
// 📌 解釈健全性 (parse-health) が要: ページの形が変わって
// 基準から外れた場合は ok: false を返し、呼び出し側
// (sources/telecom-outage.ts) はその事業者の更新を見送る。
// 壊れた解釈を「全復旧」と誤読させないための番人である
// (停電情報と同じ作法)。
// 📌 内容の規律: イベントへ載せるのは事実 (事業者・エリア・
// 状態・時刻) と公式詳細 URL のみ。自由文の長文は転載せず、
// 対象サービス・原因などの短い抜粋だけを上限付きで持つ。
import type { TelecomOutageStatus } from "./types.js";

// ✅ パース結果 (ok: false は解釈健全性の失敗。理由はログ用)
export type TelecomParse<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string };

function fail<T>(reason: string): TelecomParse<T> {
  return { ok: false, reason };
}

// 🧹 HTML 断片をプレーンテキストへ (タグ除去 + 実体参照の復号 +
// 空白の正規化)。行の区切りは呼び出し側が <br> などを先に
// 改行へ置換してから渡す前提
export function htmlToText(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t　]+/g, " ")
    .trim();
}

// 🧹 HTML 全体を行の配列へ (<br> とブロック要素の閉じタグを
// 改行として扱う。script / style の中身は本文ではないため
// 先に取り除く)
export function htmlToLines(html: string): string[] {
  const withBreaks = html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h\d|li|tr)>/gi, "\n");
  return withBreaks
    .split("\n")
    .map((line) => htmlToText(line))
    .filter((line) => line !== "");
}

// ✂️ 抜粋テキストの上限 (末尾は省略記号で締める)
export function boundText(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

// 🔢 全角数字を半角へ (ソフトバンクの見出し「１．日時」対策)
function halfWidthDigits(s: string): string {
  return s.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
}

// 🕐 日本語日時 (例: 2026年11月21日(土)午前7時00分頃 /
// 2026年11月24日（火）午後8時26分) を ISO 8601 (JST) へ変換する。
// テキスト中の最初の一致を返す。見つからなければ null
const JP_DATETIME_RE =
  /(\d{4})年(\d{1,2})月(\d{1,2})日(?:[（(][^）)]*[）)])?\s*(午前|午後)\s*(\d{1,2})時(?:\s*(\d{1,2})分)?/;

export function parseJapaneseDateTime(text: string): string | null {
  const all = findJapaneseDateTimes(text);
  return all.length > 0 ? all[0] : null;
}

// 🕐 テキスト中の日本語日時をすべて ISO 8601 (JST) で返す
// (「AからBまで」の範囲表現の解釈に使う)
export function findJapaneseDateTimes(text: string): string[] {
  const out: string[] = [];
  const re = new RegExp(JP_DATETIME_RE.source, "g");
  for (const m of text.matchAll(re)) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const pm = m[4] === "午後";
    let hour = Number(m[5]) % 12;
    if (pm) hour += 12;
    const minute = m[6] ? Number(m[6]) : 0;
    // JST (UTC+9) の壁時計を UTC へ直して ISO 化する
    out.push(new Date(Date.UTC(year, month - 1, day, hour - 9, minute)).toISOString());
  }
  return out;
}

// 🕐 日付のみ (例: 2026年11月25日) を ISO 8601 (JST 0時) へ
export function parseJapaneseDate(text: string): string | null {
  const m = /(\d{4})年(\d{1,2})月(\d{1,2})日/.exec(text);
  if (!m) return null;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), -9)).toISOString();
}

// 📶 タイトルからの状態判定 (楽天モバイル / ソフトバンク共通)。
// 【復旧】マーカーがあれば復旧。「ご利用できない / ご利用
// いただけない」を含めば down、それ以外 (しづらい のみ等) は
// degraded とする
export function statusFromIncidentTitle(title: string): TelecomOutageStatus {
  if (title.includes("【復旧】")) return "recovered";
  if (title.includes("ご利用できない") || title.includes("ご利用いただけない")) return "down";
  return "degraded";
}

// 📄 詳細ページの番号付きセクション (「1. 日時」など) を
// 見出し名 → 本文行の配列へ分解する。対象セクション以外は捨てる
export function extractNumberedSections(
  lines: string[],
  wanted: readonly string[],
): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current: string | null = null;
  for (const rawLine of lines) {
    const line = halfWidthDigits(rawLine);
    const m = /^\d+\s*[.．]\s*(.+)$/.exec(line);
    if (m) {
      const name = m[1].trim();
      current = wanted.includes(name) ? name : null;
      if (current && !sections.has(current)) sections.set(current, []);
      continue;
    }
    if (current) {
      const bucket = sections.get(current)!;
      // 📌 ページ末尾の共通部品 (パンくず等) を際限なく拾わない
      // よう、1セクションの行数に上限を設ける
      if (bucket.length < 40) bucket.push(rawLine);
    }
  }
  return sections;
}

// 📍 エリアセクションの行をエリア名の配列へ (導入文・注記・
// 他社ページへの誘導文はエリア名ではないため除く)
export function areasFromSection(lines: string[]): string[] {
  return lines
    .filter(
      (line) =>
        !line.startsWith("以下") &&
        !line.startsWith("対象地域") &&
        !line.startsWith("※") &&
        !line.includes("ご確認ください"),
    )
    .map((line) => boundText(line, 200))
    .filter((line) => line !== "")
    .slice(0, 30);
}

// 📝 対象サービスセクション + 原因から概要テキストを作る
// (事実の短い抜粋のみ。ボイラープレートは含めない)
export function detailFromSections(
  servicesLines: string[] | undefined,
  causeLines: string[] | undefined,
): string {
  const parts: string[] = [];
  if (servicesLines) {
    const bullets = servicesLines
      .filter(
        (line) =>
          !line.startsWith("以下") &&
          line !== "対象サービス：" &&
          !line.startsWith("影響：") &&
          // 🧹 ページ共通部品 (パンくず・タイトルの繰り返し) と
          // お詫びの定型文は概要に含めない
          !["トップ", "お知らせ", "障害情報のお知らせ"].includes(line) &&
          !line.startsWith("【") &&
          !line.includes("ご迷惑をおかけ") &&
          !line.includes("申し上げます"),
      )
      .map((line) => line.replace(/^・/, "").trim())
      .filter((line) => line !== "")
      .slice(0, 12);
    if (bullets.length > 0) parts.push(`対象サービス: ${bullets.join("、")}`);
  }
  if (causeLines && causeLines.length > 0) {
    const cause = causeLines.join(" ").trim();
    if (cause) parts.push(`原因: ${cause}`);
  }
  return boundText(parts.join(" / "), 300);
}

// 📄 詳細ページの共通解釈結果 (楽天モバイル / ソフトバンク)
export interface ParsedIncidentDetail {
  // 🕐 掲載日 (ISO 8601。取れなければ null)
  publishedAt: string | null;
  // 🕐 発生時刻 (「日時」セクションの範囲の開始。取れなければ null)
  startedAt: string | null;
  // 🕐 復旧時刻 (範囲の終了、または「復旧日時」セクション)
  endedAt: string | null;
  // 📍 影響エリアの行
  areas: string[];
  // 📝 概要 (対象サービス・原因の短い抜粋)
  detail: string;
}

function detailFromLines(lines: string[], publishedAt: string | null): ParsedIncidentDetail {
  const sections = extractNumberedSections(lines, ["日時", "影響エリア", "対象サービスと影響", "復旧日時", "原因"]);
  const range = findJapaneseDateTimes((sections.get("日時") ?? []).join(" "));
  const recovery = parseJapaneseDateTime((sections.get("復旧日時") ?? []).join(" "));
  return {
    publishedAt,
    startedAt: range[0] ?? null,
    endedAt: recovery ?? range[1] ?? null,
    areas: areasFromSection(sections.get("影響エリア") ?? []),
    detail: detailFromSections(sections.get("対象サービスと影響"), sections.get("原因")),
  };
}

// ==========================================
// 📶 NTTドコモ: 地域別ステータスページ
// ==========================================
// 📌 https://www.docomo.ne.jp/info/status/ は単一ページに
// 9地域 × 47都道府県の状態アイコン (img_good = 正常 /
// img_nogood_1・img_nogood_2 = ご利用しづらい / img_bad =
// ご利用いただけない) と備考欄を持つサーバーレンダリング。
// 解釈健全性は「47都道府県が既知のアイコンで過不足なく
// そろうこと」を基準にする (2026-12-02 に実ページで確認)。

// 🗾 地域ブロック (ページの見出し順)
export interface DocomoRegion {
  id: string;
  name: string;
  prefectures: readonly string[];
}

export const DOCOMO_REGIONS: readonly DocomoRegion[] = [
  { id: "hokkaido", name: "北海道", prefectures: ["北海道"] },
  { id: "tohoku", name: "東北", prefectures: ["青森県", "岩手県", "宮城県", "秋田県", "山形県", "福島県"] },
  {
    id: "kanto-koshinetsu",
    name: "関東・甲信越",
    prefectures: ["茨城県", "栃木県", "群馬県", "埼玉県", "千葉県", "東京都", "神奈川県", "新潟県", "山梨県", "長野県"],
  },
  { id: "tokai", name: "東海", prefectures: ["岐阜県", "静岡県", "愛知県", "三重県"] },
  { id: "hokuriku", name: "北陸", prefectures: ["富山県", "石川県", "福井県"] },
  { id: "kansai", name: "関西", prefectures: ["滋賀県", "京都府", "大阪府", "兵庫県", "奈良県", "和歌山県"] },
  { id: "chugoku", name: "中国", prefectures: ["鳥取県", "島根県", "岡山県", "広島県", "山口県"] },
  { id: "shikoku", name: "四国", prefectures: ["徳島県", "香川県", "愛媛県", "高知県"] },
  {
    id: "kyushu-okinawa",
    name: "九州・沖縄",
    prefectures: ["福岡県", "佐賀県", "長崎県", "熊本県", "大分県", "宮崎県", "鹿児島県", "沖縄県"],
  },
];

// 🗾 都道府県名 → 地域ブロックの逆引き
export const DOCOMO_PREFECTURE_REGION: ReadonlyMap<string, DocomoRegion> = new Map(
  DOCOMO_REGIONS.flatMap((r) => r.prefectures.map((p) => [p, r] as const)),
);

// 📶 県単位の状態 (good = 正常)
export type DocomoPrefectureStatus = "good" | "degraded" | "down";

export interface ParsedDocomoPrefecture {
  name: string;
  regionId: string;
  regionName: string;
  status: DocomoPrefectureStatus;
  // 📝 備考欄の自由文 (正常時でも入ることがある。障害時の
  // 下書きでは影響県分だけを短く連結して使う)
  remark: string;
}

const DOCOMO_ICON_STATUS: Readonly<Record<string, DocomoPrefectureStatus>> = {
  img_good: "good",
  img_nogood_1: "degraded",
  img_nogood_2: "degraded",
  img_bad: "down",
};

// 📶 ドコモのステータスページ全体を解釈する
export function parseDocomoStatusPage(html: string): TelecomParse<ParsedDocomoPrefecture[]> {
  const rowRe =
    /<th headers="cell-name\d+"[^>]*>([^<]+)<\/th>\s*<td headers="cell-status\d+"[^>]*>\s*<img[^>]*src="[^"]*?\/(img_[a-z0-9_]+)\.png"[^>]*>\s*<\/td>\s*<td headers="cell-remarks\d+"[^>]*>([\s\S]*?)<\/td>/g;
  const byName = new Map<string, ParsedDocomoPrefecture>();
  for (const m of html.matchAll(rowRe)) {
    const name = m[1].trim();
    const region = DOCOMO_PREFECTURE_REGION.get(name);
    if (!region) return fail(`未知の都道府県行です: ${name}`);
    const status = DOCOMO_ICON_STATUS[m[2]];
    if (!status) return fail(`未知の状態アイコンです: ${m[2]} (${name})`);
    if (byName.has(name)) return fail(`都道府県行が重複しています: ${name}`);
    byName.set(name, {
      name,
      regionId: region.id,
      regionName: region.name,
      status,
      remark: htmlToText(m[3].replace(/<br\s*\/?>/gi, " ")),
    });
  }
  if (byName.size !== DOCOMO_PREFECTURE_REGION.size) {
    return fail(
      `都道府県行が ${byName.size} 件しか取れませんでした (基準 ${DOCOMO_PREFECTURE_REGION.size} 件)`,
    );
  }
  return { ok: true, value: [...byName.values()] };
}

// ==========================================
// 📶 楽天モバイル: 障害情報の一覧と詳細
// ==========================================
// 📌 一覧 https://network.mobile.rakuten.co.jp/information/failure/
// はサーバーレンダリングで、案件ごとの詳細ページへのリンクと
// 【復旧】【訂正】マーカー付きタイトルを持つ。詳細ページは
// 「1. 日時」「2. 影響エリア」「3. 対象サービスと影響」の
// 番号付きセクションで構造化されている (2026-12-02 に実物で確認)。

export interface ParsedRakutenListItem {
  // 🔢 案件 ID (詳細ページ URL の数値部分)
  id: string;
  // 🏷️ タイトル (【復旧】【訂正】マーカーを含む)
  title: string;
  // 📶 タイトルからの状態
  status: TelecomOutageStatus;
  // 🌐 詳細ページの URL (絶対)
  url: string;
}

export const RAKUTEN_FAILURE_LIST_URL = "https://network.mobile.rakuten.co.jp/information/failure/";
export const RAKUTEN_FAILURE_DETAIL_BASE = "https://network.mobile.rakuten.co.jp/information/failure/";

// 📶 楽天モバイルの障害情報一覧を解釈する
export function parseRakutenFailureList(html: string): TelecomParse<ParsedRakutenListItem[]> {
  const itemRe = /<a href="\/information\/failure\/(\d+)\/"[^>]*>([\s\S]*?)<\/a>/g;
  const items: ParsedRakutenListItem[] = [];
  const seen = new Set<string>();
  for (const m of html.matchAll(itemRe)) {
    const id = m[1];
    if (seen.has(id)) continue;
    const title = htmlToText(m[2]);
    if (title === "") continue;
    seen.add(id);
    items.push({
      id,
      title,
      status: statusFromIncidentTitle(title),
      url: `${RAKUTEN_FAILURE_DETAIL_BASE}${id}/`,
    });
  }
  if (items.length === 0) return fail("障害情報の案件が1件も取れませんでした");
  return { ok: true, value: items };
}

// 📶 楽天モバイルの障害情報詳細を解釈する
export function parseRakutenFailureDetail(html: string): TelecomParse<ParsedIncidentDetail> {
  const lines = htmlToLines(html);
  const sections = extractNumberedSections(lines, ["日時"]);
  if (!sections.has("日時")) return fail("詳細ページに「日時」セクションがありません");
  // 📅 掲載日は右寄せの日付行 (例: 2026年11月21日)
  let publishedAt: string | null = null;
  const pubMatch = /<p style="text-align:right;">\s*(\d{4}年\d{1,2}月\d{1,2}日)\s*<\/p>/.exec(html);
  if (pubMatch) publishedAt = parseJapaneseDate(pubMatch[1]);
  return { ok: true, value: detailFromLines(lines, publishedAt) };
}

// ==========================================
// 📶 ソフトバンク: お知らせ JSON API と重要なお知らせ詳細
// ==========================================
// 📌 障害情報の一覧ページは JS アプリ (news/v2) で、アプリ本体が
// 読む JSON API が https://www.softbank.jp/scsystem/api/CreateJson/
// (category=mobile & sub_category=important)。詳細ページ
// /mobile/info/personal/important/<発生日>-<連番>/ は
// サーバーレンダリングで「１．日時」「２．影響エリア」
// 「３．対象サービスと影響」「４．復旧日時」「５．原因」の
// 番号付きセクションを持つ (2026-12-02 に実物で確認)。
// 📌 www.softbank.jp はこの VM の出口を Akamai が遮断する
// (403) が、本番ホスト (台2) からは通常の GET で取れる
// (停電情報の TEPCO / 中部と同じ構図)。

export const SOFTBANK_IMPORTANT_API_URL =
  "https://www.softbank.jp/scsystem/api/CreateJson/?category=mobile&sub_category=important&label=&language=ja-JP";
export const SOFTBANK_SITE_BASE = "https://www.softbank.jp";

export interface ParsedSoftbankListItem {
  // 🔢 案件 ID (詳細ページ URL の <発生日YYYYMMDD>-<連番>)
  id: string;
  // 🏷️ タイトル (【復旧】マーカーを含む)
  title: string;
  // 📶 タイトルからの状態
  status: TelecomOutageStatus;
  // 🕐 掲載・更新日 (YYYYMMDD。API の date フィールド)
  date: string;
  // 🌐 詳細ページの URL (絶対)
  url: string;
}

// 📶 ソフトバンクの重要なお知らせ JSON を解釈する
export function parseSoftbankImportantList(jsonText: string): TelecomParse<ParsedSoftbankListItem[]> {
  let root: unknown;
  try {
    root = JSON.parse(jsonText);
  } catch {
    return fail("重要なお知らせ JSON を解釈できませんでした");
  }
  const obj = root as { total_count?: unknown; data?: unknown };
  if (typeof obj.total_count !== "number" || !Array.isArray(obj.data)) {
    return fail("重要なお知らせ JSON の形が想定と違います (total_count / data がありません)");
  }
  const items: ParsedSoftbankListItem[] = [];
  const seen = new Set<string>();
  for (const monthEntry of obj.data) {
    const list = (monthEntry as { list?: unknown }).list;
    if (!Array.isArray(list)) return fail("重要なお知らせ JSON の月別 list が配列ではありません");
    for (const raw of list) {
      const item = raw as { title?: unknown; url?: unknown; date?: unknown };
      if (typeof item.title !== "string" || typeof item.url !== "string") {
        return fail("重要なお知らせ JSON の項目に title / url がありません");
      }
      const idMatch = /\/important\/(\d{8}-\d+)\/?$/.exec(item.url);
      if (!idMatch) return fail(`重要なお知らせの URL 形式が想定と違います: ${item.url}`);
      const id = idMatch[1];
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({
        id,
        title: item.title,
        status: statusFromIncidentTitle(item.title),
        date: typeof item.date === "string" ? item.date : "",
        url: `${SOFTBANK_SITE_BASE}${item.url.endsWith("/") ? item.url : `${item.url}/`}`,
      });
    }
  }
  if (items.length !== obj.total_count) {
    return fail(
      `重要なお知らせの件数が一致しません (total_count ${obj.total_count} / 実際 ${items.length})`,
    );
  }
  return { ok: true, value: items };
}

// 📶 ソフトバンクの重要なお知らせ詳細を解釈する
export function parseSoftbankImportantDetail(html: string): TelecomParse<ParsedIncidentDetail> {
  const lines = htmlToLines(html);
  const sections = extractNumberedSections(lines, ["日時"]);
  if (!sections.has("日時")) return fail("詳細ページに「日時」セクションがありません");
  const pubMatch = /掲載日[：:]\s*(\d{4}年\d{1,2}月\d{1,2}日)/.exec(htmlToText(html));
  return { ok: true, value: detailFromLines(lines, pubMatch ? parseJapaneseDate(pubMatch[1]) : null) };
}
