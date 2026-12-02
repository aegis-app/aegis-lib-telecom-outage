// ==========================================
// 📶 通信障害情報のイベント型
// ==========================================
// 📌 ハブの types.ts から分離 (判断記録 28 の種別)。封筒
// (A2sEventBase) は aegis-lib-core が正で、本ファイルは通信
// 障害固有の形だけを持つ
import type { A2sEventBase } from "aegis-lib-core";

// 📶 通信事業者の識別子 (キーとスコープに使う)
export type TelecomCarrierId =
  | "docomo" // NTTドコモ
  | "rakuten" // 楽天モバイル
  | "softbank"; // ソフトバンク

// 📶 通信障害の状態。degraded = ご利用しづらい、down = ご利用
// いただけない、recovered = 復旧 (配信専用で保存されない)
export type TelecomOutageStatus = "degraded" | "down" | "recovered";

// 📍 影響エリア。docomo は県単位で状態が分かるため県ごとに状態を
// 付ける。楽天モバイル / ソフトバンクは詳細ページのエリア表記を
// 行単位で持ち、行ごとの状態は出典に無いため付けない
export interface TelecomOutageArea {
  // 🗾 エリア表記 (docomo は都道府県名、それ以外は詳細ページの行)
  name: string;
  // 📶 県単位の状態 (docomo のみ)
  status?: "degraded" | "down";
}

export interface TelecomOutageEvent extends A2sEventBase {
  kind: "telecom-outage";
  // 📶 通信事業者
  carrier: TelecomCarrierId;
  // 📶 事業者名 (表示用)
  carrierName: string;
  // 📶 状態 (recovered は配信専用で保存されない)
  status: TelecomOutageStatus;
  // 📍 影響エリア (影響があるものだけ)
  areas: TelecomOutageArea[];
  // 🕐 障害の発生時刻 (ISO 8601。出典に無い場合は null。docomo は
  // 出典に発生時刻が無いため、ハブが最初に検知した時刻が入る)
  startedAt: string | null;
  // 🕐 復旧時刻 (ISO 8601。復旧イベントでのみ。出典に無い場合は null)
  endedAt: string | null;
  // 📝 概要 (対象サービス・原因など事実のみの短い抜粋。上限あり)
  detail: string;
  // 🕐 出典の掲載・更新日 (ISO 8601。docomo は出典に無いため null)
  reportedAt: string | null;
  // 🕐 代表時刻 (= startedAt。無い場合は reportedAt、それも無ければ "")
  time: string;
  // 🌐 出典ページの URL
  sourceUrl: string;
}

export type TelecomOutageDraft = Omit<TelecomOutageEvent, "id" | "source" | "sources" | "receivedAt" | "updatedAt">;
