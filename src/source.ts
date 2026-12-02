// ==========================================
// 📶 通信障害情報 (通信事業者の公開ページ) の取り込み
// ==========================================
// 📌 通信事業者3社 (NTTドコモ / 楽天モバイル / ソフトバンク)
// の障害情報を巡回し、事業者×案件の下書きを作る (判断記録 28)。
// 変換は convert/telecom-outage.ts が担い、本ファイルは巡回と
// 下書き化、案件のライフサイクル追跡 (発生→続報→復旧) を行う。
// 📌 作法は有効集合型 (停電情報と同じ):
// - 事業者をスコープとし、健全に取得できた事業者だけを
//   fetchedScopes に入れる
// - 取得・解釈に失敗した事業者は fetchedScopes から外し、
//   ストア側が前回状態を保持する (障害を「全復旧」と誤読しない)
// - 復旧した案件は status: "recovered" の下書きを1回だけ出し、
//   ストア側が最終内容で配信して閉じる
// 📌 事業者ごとの形:
// - ドコモ: 地域別ステータスページ (単一 URL) の県別アイコンを
//   地域ブロック単位に集約する。出典に発生時刻が無いため、
//   開始日と検知時刻は本モジュールが地域ごとに保持する
// - 楽天モバイル / ソフトバンク: 案件一覧 (楽天は HTML、
//   ソフトバンクは一覧アプリが読む JSON API) のタイトル
//   マーカーでライフサイクルを追い、詳細ページの構造化
//   セクション (日時 / 影響エリア / 対象サービス / 原因) から
//   事実だけを抜く。詳細の取得失敗はその案件だけを見送る
//   (一覧が取れていれば事業者スコープは健全なまま)
import { createFetchText, logWarn, outageProxyUrlFromEnv } from "aegis-lib-core";
import {
  DOCOMO_REGIONS,
  RAKUTEN_FAILURE_LIST_URL,
  SOFTBANK_IMPORTANT_API_URL,
  boundText,
  parseDocomoStatusPage,
  parseRakutenFailureDetail,
  parseRakutenFailureList,
  parseSoftbankImportantDetail,
  parseSoftbankImportantList,
  type ParsedIncidentDetail,
  type TelecomParse,
} from "./convert.js";
import type {
  TelecomCarrierId,
  TelecomOutageArea,
  TelecomOutageDraft,
} from "./types.js";

// 🌐 ページをテキストで取得する (403 のときは curl
// フォールバック。判断記録 29)。送信プロキシが設定されて
// いれば両経路ともプロキシ経由にする (判断記録 31)
const fetchTextDefault = createFetchText({
  label: "通信障害情報ページ",
  logTag: "telecom-outage",
  proxyUrl: outageProxyUrlFromEnv(),
});

export interface TelecomOutageFetchOptions {
  fetchText?: (url: string) => Promise<string>;
  // 🕐 現在時刻の差し替え (テスト用。ドコモの検知時刻に使う)
  now?: () => Date;
}

// ⚠️ スコープ (事業者) 単位の失敗 (ストアはこの事業者の前回状態を保持する)
export interface TelecomOutageFailure {
  scope: string;
  message: string;
}

export interface TelecomOutageSnapshots {
  drafts: TelecomOutageDraft[];
  fetchedScopes: string[];
  failures: TelecomOutageFailure[];
}

// 📶 事業者の表示名
export const TELECOM_CARRIER_NAMES: Record<TelecomCarrierId, string> = {
  docomo: "NTTドコモ",
  rakuten: "楽天モバイル",
  softbank: "ソフトバンク",
};

export const DOCOMO_STATUS_URL = "https://www.docomo.ne.jp/info/status/";
// 📄 楽天モバイルの一覧の追加ページ (監視中の案件が1ページ目から
// 押し出された場合にだけ辿る)
const RAKUTEN_LIST_PAGE_URL = (n: number) =>
  `https://network.mobile.rakuten.co.jp/information/failure/index${n}.html`;
const RAKUTEN_MAX_EXTRA_PAGES = 4;

// 🗓️ JST の日付 (YYYYMMDD)。ドコモのキー (発生日) に使う
function jstDateKey(d: Date): string {
  const jst = new Date(d.getTime() + 9 * 60 * 60 * 1000);
  const mm = String(jst.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(jst.getUTCDate()).padStart(2, "0");
  return `${jst.getUTCFullYear()}${mm}${dd}`;
}

// 📶 ドコモの地域ブロックの追跡状態
interface DocomoRegionState {
  key: string;
  startedAt: string;
  areas: TelecomOutageArea[];
  detail: string;
}

// 📶 案件型事業者 (楽天 / ソフトバンク) の追跡状態
interface WatchedIncident {
  title: string;
  draft: TelecomOutageDraft;
}

// 📋 案件一覧の1件 (事業者間でそろえた形)
interface IncidentListItem {
  id: string;
  title: string;
  status: "degraded" | "down" | "recovered";
  url: string;
}

export class TelecomOutageSource {
  private readonly fetchText: (url: string) => Promise<string>;
  private readonly now: () => Date;
  private readonly docomoRegions = new Map<string, DocomoRegionState>();
  private readonly rakutenWatch = new Map<string, WatchedIncident>();
  private readonly softbankWatch = new Map<string, WatchedIncident>();

  constructor(options: TelecomOutageFetchOptions = {}) {
    this.fetchText = options.fetchText ?? fetchTextDefault;
    this.now = options.now ?? (() => new Date());
  }

  // 🔄 3事業者を巡回してスナップショットを作る。事業者単位で
  // 失敗を分離し、1社の障害が他社を巻き込まない
  async fetchSnapshots(): Promise<TelecomOutageSnapshots> {
    const drafts: TelecomOutageDraft[] = [];
    const fetchedScopes: string[] = [];
    const failures: TelecomOutageFailure[] = [];
    const jobs: [TelecomCarrierId, () => Promise<TelecomOutageDraft[]>][] = [
      ["docomo", () => this.fetchDocomo()],
      ["rakuten", () => this.fetchRakuten()],
      ["softbank", () => this.fetchSoftbank()],
    ];
    for (const [carrier, job] of jobs) {
      try {
        drafts.push(...(await job()));
        fetchedScopes.push(carrier);
      } catch (err) {
        failures.push({
          scope: carrier,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { drafts, fetchedScopes, failures };
  }

  // 📶 ドコモ: ステータスページを地域ブロック単位へ集約する
  private async fetchDocomo(): Promise<TelecomOutageDraft[]> {
    const html = await this.fetchText(DOCOMO_STATUS_URL);
    const parsed = parseDocomoStatusPage(html);
    if (!parsed.ok) throw new Error(`ドコモのステータスページを解釈できませんでした: ${parsed.reason}`);
    const nowIso = this.now().toISOString();
    const drafts: TelecomOutageDraft[] = [];
    for (const region of DOCOMO_REGIONS) {
      const affected = parsed.value.filter(
        (p) => p.regionId === region.id && p.status !== "good",
      );
      const state = this.docomoRegions.get(region.id);
      if (affected.length === 0) {
        if (state) {
          // ✅ 地域が全て正常に戻った: 復旧の下書きを1回だけ出す
          drafts.push({
            kind: "telecom-outage",
            key: state.key,
            carrier: "docomo",
            carrierName: TELECOM_CARRIER_NAMES.docomo,
            status: "recovered",
            areas: state.areas,
            startedAt: state.startedAt,
            endedAt: null,
            detail: state.detail,
            reportedAt: null,
            time: state.startedAt,
            sourceUrl: DOCOMO_STATUS_URL,
          });
          this.docomoRegions.delete(region.id);
        }
        continue;
      }
      const areas: TelecomOutageArea[] = affected.map((p) => ({
        name: p.name,
        status: p.status === "down" ? "down" : "degraded",
      }));
      const detail = boundText(
        affected
          .filter((p) => p.remark !== "")
          .map((p) => `${p.name}: ${p.remark}`)
          .join(" / "),
        300,
      );
      const status = affected.some((p) => p.status === "down") ? "down" : "degraded";
      if (!state) {
        const key = `telecom-outage:docomo:${region.id}:${jstDateKey(this.now())}`;
        this.docomoRegions.set(region.id, { key, startedAt: nowIso, areas, detail });
        drafts.push({
          kind: "telecom-outage",
          key,
          carrier: "docomo",
          carrierName: TELECOM_CARRIER_NAMES.docomo,
          status,
          areas,
          startedAt: nowIso,
          endedAt: null,
          detail,
          reportedAt: null,
          time: nowIso,
          sourceUrl: DOCOMO_STATUS_URL,
        });
      } else {
        state.areas = areas;
        state.detail = detail;
        drafts.push({
          kind: "telecom-outage",
          key: state.key,
          carrier: "docomo",
          carrierName: TELECOM_CARRIER_NAMES.docomo,
          status,
          areas,
          startedAt: state.startedAt,
          endedAt: null,
          detail,
          reportedAt: null,
          time: state.startedAt,
          sourceUrl: DOCOMO_STATUS_URL,
        });
      }
    }
    return drafts;
  }

  // 📶 楽天モバイル: 一覧 (1ページ目 + 監視中案件の押し出し分)
  private async fetchRakuten(): Promise<TelecomOutageDraft[]> {
    const firstHtml = await this.fetchText(RAKUTEN_FAILURE_LIST_URL);
    const first = parseRakutenFailureList(firstHtml);
    if (!first.ok) throw new Error(`楽天モバイルの障害情報一覧を解釈できませんでした: ${first.reason}`);
    const items: IncidentListItem[] = [...first.value];
    // 👀 監視中なのに1ページ目に無い案件は後続ページを辿る
    // (一覧は新しい順で、更新の無い長期案件が押し出されるため)
    const seen = new Set(items.map((i) => i.id));
    const missing = () =>
      [...this.rakutenWatch.keys()].filter((id) => !seen.has(id));
    for (let n = 2; n <= 1 + RAKUTEN_MAX_EXTRA_PAGES && missing().length > 0; n++) {
      let extraHtml: string;
      try {
        extraHtml = await this.fetchText(RAKUTEN_LIST_PAGE_URL(n));
      } catch {
        break; // 後続ページの失敗は一覧全体の失敗にしない
      }
      const extra = parseRakutenFailureList(extraHtml);
      if (!extra.ok) break;
      for (const item of extra.value) {
        if (!seen.has(item.id) && this.rakutenWatch.has(item.id)) {
          items.push(item);
          seen.add(item.id);
        }
      }
    }
    return this.buildIncidentDrafts("rakuten", items, this.rakutenWatch, parseRakutenFailureDetail);
  }

  // 📶 ソフトバンク: 一覧 JSON API (当年 + 前年を併せて読む。
  // 年替わり直後に前年発生の案件が一覧から消えて「復旧」に
  // 化けないようにするため。どちらか失敗したら事業者全体を
  // 見送る)
  private async fetchSoftbank(): Promise<TelecomOutageDraft[]> {
    const prevYear = this.now().getFullYear() - 1;
    const texts = await Promise.all([
      this.fetchText(SOFTBANK_IMPORTANT_API_URL),
      this.fetchText(`${SOFTBANK_IMPORTANT_API_URL}&year=${prevYear}`),
    ]);
    const items: IncidentListItem[] = [];
    const seen = new Set<string>();
    for (const text of texts) {
      const parsed = parseSoftbankImportantList(text);
      if (!parsed.ok) {
        throw new Error(`ソフトバンクの重要なお知らせを解釈できませんでした: ${parsed.reason}`);
      }
      for (const item of parsed.value) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
    }
    return this.buildIncidentDrafts("softbank", items, this.softbankWatch, parseSoftbankImportantDetail);
  }

  // 📶 案件型事業者の共通処理: タイトルの変化を見て詳細を取り、
  // 発生→続報→復旧のライフサイクルで下書きを作る
  private async buildIncidentDrafts(
    carrier: "rakuten" | "softbank",
    items: IncidentListItem[],
    watch: Map<string, WatchedIncident>,
    parseDetail: (html: string) => TelecomParse<ParsedIncidentDetail>,
  ): Promise<TelecomOutageDraft[]> {
    const drafts: TelecomOutageDraft[] = [];
    for (const item of items) {
      const watched = watch.get(item.id);
      if (item.status === "recovered") {
        if (!watched) continue; // 追跡開始前に復旧した案件は扱わない
        const detail = await this.tryFetchDetail(carrier, item, parseDetail);
        const base = watched.draft;
        drafts.push({
          ...base,
          status: "recovered",
          areas:
            detail && detail.areas.length > 0
              ? detail.areas.map((name) => ({ name }))
              : base.areas,
          startedAt: detail?.startedAt ?? base.startedAt,
          endedAt: detail?.endedAt ?? null,
          detail: detail ? detail.detail : base.detail,
          reportedAt: detail?.publishedAt ?? base.reportedAt,
          time: (detail?.startedAt ?? base.startedAt) ?? base.time,
        });
        watch.delete(item.id);
        continue;
      }
      if (watched && watched.title === item.title) {
        // 🔁 変化なし: 前回の下書きをそのまま出す (ストア側の
        // 署名比較で無変化になる。有効集合から落とさないため
        // 毎回出す必要がある)
        drafts.push(watched.draft);
        continue;
      }
      const detail = await this.tryFetchDetail(carrier, item, parseDetail);
      if (!detail) {
        // ⚠️ 詳細が取れない案件は今回見送る (既存の追跡があれば
        // 前回の下書きを維持し、復旧とも新規とも誤読しない)
        if (watched) drafts.push(watched.draft);
        continue;
      }
      const draft: TelecomOutageDraft = {
        kind: "telecom-outage",
        key: `telecom-outage:${carrier}:${item.id}`,
        carrier,
        carrierName: TELECOM_CARRIER_NAMES[carrier],
        status: item.status,
        areas: detail.areas.map((name) => ({ name })),
        startedAt: detail.startedAt,
        endedAt: null,
        detail: detail.detail,
        reportedAt: detail.publishedAt,
        time: detail.startedAt ?? detail.publishedAt ?? "",
        sourceUrl: item.url,
      };
      watch.set(item.id, { title: item.title, draft });
      drafts.push(draft);
    }
    return drafts;
  }

  // 📄 詳細ページの取得・解釈 (失敗はその案件だけ見送り、警告を残す)
  private async tryFetchDetail(
    carrier: "rakuten" | "softbank",
    item: IncidentListItem,
    parseDetail: (html: string) => TelecomParse<ParsedIncidentDetail>,
  ): Promise<ParsedIncidentDetail | null> {
    try {
      const html = await this.fetchText(item.url);
      const parsed = parseDetail(html);
      if (!parsed.ok) {
        logWarn(
          `通信障害情報: ${carrier} の案件 ${item.id} の詳細を解釈できませんでした (この案件は見送ります): ${parsed.reason}`,
          "telecom-outage",
        );
        return null;
      }
      return parsed.value;
    } catch (err) {
      logWarn(
        `通信障害情報: ${carrier} の案件 ${item.id} の詳細取得に失敗しました (この案件は見送ります): ${err instanceof Error ? err.message : String(err)}`,
        "telecom-outage",
      );
      return null;
    }
  }
}

// 📶 既定インスタンスでの取得 (ハブの既定取得関数)
let defaultSource: TelecomOutageSource | null = null;
export function fetchTelecomOutageSnapshots(): Promise<TelecomOutageSnapshots> {
  defaultSource ??= new TelecomOutageSource();
  return defaultSource.fetchSnapshots();
}
