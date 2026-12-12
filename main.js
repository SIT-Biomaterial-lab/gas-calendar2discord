// 設定用定数

const NOTIFICATION_HOUR = 8; // 通知する時間（24時間表記）
const WEEKLY_NOTIFICATION_DAY = 1; // 曜日番号での月曜日（0:日曜, 1:月曜, ..., 6:土曜）

// DiscordのWebhook URLとGoogleカレンダーIDは、コードに直接書かず
// スクリプトプロパティ（DISCORD_WEBHOOK_URL / CALENDAR_ID）に設定しておくこと

// Discordの1メッセージあたりの上限は2000文字。余裕を持たせて分割する
const DISCORD_MESSAGE_LIMIT = 1900;
const DISCORD_MAX_ATTEMPTS = 3; // 送信の最大試行回数
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 標準のDateオブジェクトを拡張し、日付操作のユーティリティメソッドを提供するクラス。
 * @extends {Date}
 */
class ExDate extends Date {
  /**
   * 日付を「M月d日(ddd)」形式の日本語文字列に変換します。
   * @returns {string} フォーマットされた日付文字列。
   */
  toFormattedString() {
    return this.toLocaleString("ja-JP", {
      month: "short",
      day: "numeric",
      weekday: "short",
    });
  }
  /**
   * 時刻を「H:mm」形式の文字列に変換します。
   * @returns {string} フォーマットされた時刻文字列。
   */
  toTimeLabel() {
    return `${this.getHours()}:${String(this.getMinutes()).padStart(2, "0")}`;
  }
  /**
   * このインスタンスの時刻を0時0分0秒0ミリ秒に設定します（破壊的メソッド）。
   * @returns {ExDate} 時刻がリセットされた自身のインスタンス。
   */
  omitTime() {
    this.setHours(0, 0, 0, 0);
    return this;
  }
  /**
   * このインスタンスの日付を指定された日数だけ前後にずらします（破壊的メソッド）。
   * @param {number} [days=1] - ずらす日数。正の数で未来、負の数で過去に移動します。
   * @returns {ExDate} 日付が変更された自身のインスタンス。
   */
  shiftDate(days = 1) {
    this.setDate(this.getDate() + days);
    return this;
  }
  /**
   * このExDateインスタンスから標準のDateオブジェクトを生成します。
   * @returns {Date} 標準のDateオブジェクト。
   */
  toDate() {
    return new Date(this.getTime());
  }
  /**
   * 2つのDateオブジェクトが同じ年、月、日であるかを比較します。
   * @param {Date} day1 - 比較する1つ目の日付。
   * @param {Date} day2 - 比較する2つ目の日付。
   * @returns {boolean} 2つの日付が同じ日であればtrue、そうでなければfalse。
   */
  static isSameDay(day1, day2) {
    return day1.getFullYear() === day2.getFullYear()
      && day1.getMonth() === day2.getMonth()
      && day1.getDate() === day2.getDate();
  }
}

/**
 * Discordへの送信に失敗したことを表すエラー。
 * 送信自体が失敗しているときに、同じWebhookへエラー通知を試みないための目印です。
 */
class DiscordError extends Error {
  constructor(message) {
    super(message);
    this.name = "DiscordError";
  }
}

/**
 * スクリプトプロパティから設定を読み込み、不備があれば原因の分かるエラーを投げます。
 * @returns {{webhookUrl: string, calendarId: string}} 検証済みの設定。
 */
function getConfig() {
  const props = PropertiesService.getScriptProperties();
  const webhookUrl = (props.getProperty("DISCORD_WEBHOOK_URL") || "").trim();
  const calendarId = (props.getProperty("CALENDAR_ID") || "").trim();

  const missing = [];
  if (!webhookUrl) missing.push("DISCORD_WEBHOOK_URL");
  if (!calendarId) missing.push("CALENDAR_ID");
  if (missing.length > 0) {
    throw new Error(
      `スクリプトプロパティ ${missing.join(", ")} が設定されていません。`
      + "「プロジェクトの設定」>「スクリプト プロパティ」を確認してください。"
    );
  }
  if (!/^https:\/\/([a-z]+\.)?discord(app)?\.com\/api\/webhooks\/.+/.test(webhookUrl)) {
    throw new Error(
      "スクリプトプロパティ DISCORD_WEBHOOK_URL がDiscordのWebhook URLの形式ではありません。"
    );
  }
  return { webhookUrl, calendarId };
}

/**
 * カレンダーを取得します。見つからない場合は原因の分かるエラーを投げます。
 * @param {string} calendarId - GoogleカレンダーID。
 * @returns {GoogleAppsScript.Calendar.Calendar} カレンダー。
 */
function getCalendar(calendarId) {
  const calendar = CalendarApp.getCalendarById(calendarId);
  if (!calendar) {
    throw new Error(
      "カレンダーを取得できませんでした。スクリプトプロパティ CALENDAR_ID が正しいか、"
      + "スクリプトを実行しているGoogleアカウントにそのカレンダーの閲覧権限があるかを確認してください。"
    );
  }
  return calendar;
}

/**
 * refreshTrigger関数用のトリガーを初期化します。
 * 既に存在する場合は何もせず、存在しない場合は毎日3時に実行されるトリガーを作成します。
 * この関数はmain関数の最初に呼び出され、トリガーが常に存在することを保証します。
 */
function initTrigger() {
  if (ScriptApp.getProjectTriggers().some(trigger => trigger.getHandlerFunction() === "refreshTrigger")) {
    return;
  }
  ScriptApp
    .newTrigger("refreshTrigger")
    .timeBased()
    .everyDays(1)
    .atHour(3)
    .create();
  Logger.log("refreshTrigger用のトリガーを新規作成しました");
}

/**
 * スクリプトの実行トリガーを再設定します。
 * 既存の'main'関数用トリガーをすべて削除し、指定された時刻に実行される新しいトリガーを作成します。
 */
function refreshTrigger() {
  const allTriggers = ScriptApp.getProjectTriggers();
  allTriggers.filter(trigger => trigger.getHandlerFunction() === "main").forEach(trigger => {
    ScriptApp.deleteTrigger(trigger);
  });

  const now = new ExDate();

  const next = new ExDate();
  next.setHours(NOTIFICATION_HOUR, 0, 0, 0);

  if (now.getTime() >= next.getTime()) {
    next.shiftDate();
  }

  ScriptApp.newTrigger("main").timeBased().at(next.toDate()).create();
  initTrigger();
  Logger.log(`次回の通知を ${next.toLocaleString("ja-JP")} に予約しました`);
}

/**
 * 初回セットアップ用の関数。エディタから手動で一度だけ実行します。
 * 設定とカレンダーへのアクセスを確認し、次回の通知を予約したうえで、Discordに確認メッセージを送ります。
 * NOTIFICATION_HOURを変更した直後に実行すると、変更をすぐに反映できます。
 */
function setup() {
  const config = getConfig();
  const calendar = getCalendar(config.calendarId);
  refreshTrigger();
  notify(
    config.webhookUrl,
    `カレンダー通知を設定しました。「${calendar.getName()}」の予定を毎日${NOTIFICATION_HOUR}時ごろにお知らせします。`
  );
}

/**
 * このスクリプトのトリガーをすべて削除し、通知を停止します。
 * 引き継ぎや廃止のときに、それまで運用していた人がエディタから手動で実行します。
 * 削除されるのは実行した本人のトリガーだけです。
 */
function removeTriggers() {
  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(trigger => ScriptApp.deleteTrigger(trigger));
  Logger.log(`${triggers.length}件のトリガーを削除しました。通知は停止しています`);
}

/**
 * メッセージをDiscordの文字数上限に収まるよう、できるだけ行の区切りで分割します。
 * @param {string} message - 分割するメッセージ。
 * @param {number} [limit=DISCORD_MESSAGE_LIMIT] - 1通あたりの最大文字数。
 * @returns {string[]} 分割されたメッセージの配列。
 */
function splitMessage(message, limit = DISCORD_MESSAGE_LIMIT) {
  const chunks = [];
  let current = "";
  const push = () => {
    if (current.trim() !== "") chunks.push(current);
    current = "";
  };

  for (const line of message.split("\n")) {
    // 1行だけで上限を超える場合は、その行を強制的に切る
    let rest = line;
    while (rest.length > limit) {
      push();
      chunks.push(rest.slice(0, limit));
      rest = rest.slice(limit);
    }
    const candidate = current === "" ? rest : `${current}\n${rest}`;
    if (candidate.length > limit) {
      push();
      current = rest;
    } else {
      current = candidate;
    }
  }
  push();
  return chunks;
}

/**
 * Discord Webhookに1通のメッセージを送信します。
 * レート制限（429）とサーバーエラー（5xx）は時間をおいて再試行し、それでも失敗した場合は例外を投げます。
 * @param {string} url - 送信先のWebhook URL。
 * @param {string} content - 送信するメッセージ本文（2000文字以内）。
 */
function postToDiscord(url, content) {
  let lastError = "";
  for (let attempt = 1; attempt <= DISCORD_MAX_ATTEMPTS; attempt++) {
    let waitMs = 2000 * attempt;
    try {
      const response = UrlFetchApp.fetch(url, {
        method: "post",
        contentType: "application/json",
        payload: JSON.stringify({
          content,
          // 予定のタイトルに @everyone などが含まれていてもメンションを発生させない
          allowed_mentions: { parse: [] },
        }),
        muteHttpExceptions: true,
      });
      const code = response.getResponseCode();
      if (code >= 200 && code < 300) return;

      const body = response.getContentText();
      lastError = `HTTP ${code}: ${body.slice(0, 200)}`;
      if (code === 429) {
        try {
          const retryAfter = Number(JSON.parse(body).retry_after);
          if (retryAfter > 0) waitMs = Math.min(retryAfter * 1000 + 500, 30000);
        } catch (_) {
          // retry_afterが読めなければ既定の待ち時間を使う
        }
      } else if (code < 500) {
        // 400番台（URLの無効化や本文の不備など）は再試行しても直らない
        break;
      }
    } catch (e) {
      // 例外メッセージにWebhook URLが含まれることがあるので、ログに残さないよう伏せる
      lastError = String(e.message).split(url).join("<Webhook URL>");
    }
    if (attempt < DISCORD_MAX_ATTEMPTS) Utilities.sleep(waitMs);
  }
  throw new DiscordError(`Discordへの通知送信に失敗しました（${lastError}）`);
}

/**
 * 指定されたURL（Discord Webhook）にメッセージを送信します。
 * 長いメッセージは複数に分割して順番に送ります。送信に失敗した場合は例外を投げます。
 * @param {string} url - 送信先のWebhook URL。
 * @param {string} message - 送信するメッセージ本文。
 */
function notify(url, message) {
  splitMessage(message).forEach(chunk => postToDiscord(url, chunk));
}

/**
 * イベントが複数日にまたがるかどうかを判定します。
 * 終日イベントは2日以上続くもの、時刻つきイベントは24時間以上続くものを複数日とみなします。
 * @param {GoogleAppsScript.Calendar.CalendarEvent} event - 判定するイベント。
 * @returns {boolean} 複数日にまたがればtrue。
 */
function isMultiDayEvent(event) {
  const start = event.getStartTime();
  const end = event.getEndTime();
  if (event.isAllDayEvent()) {
    // 終日イベントの終了時刻は最終日の翌日0時
    return !ExDate.isSameDay(start, new ExDate(end.getTime()).shiftDate(-1));
  }
  return end.getTime() - start.getTime() >= DAY_MS;
}

/**
 * イベント1件を通知用の1行に整形します。
 * - 複数日の予定: 「- タイトル（12月14日(月)〜12月16日(水)）」
 * - 終日の予定: 「- タイトル」
 * - 時刻つきの予定: 「- 10:00〜11:30 タイトル」
 * @param {GoogleAppsScript.Calendar.CalendarEvent} event - 整形するイベント。
 * @returns {string} 整形された1行。
 */
function formatEventLine(event) {
  const title = (event.getTitle() || "").trim() || "（タイトルなし）";
  const start = new ExDate(event.getStartTime().getTime());
  const end = new ExDate(event.getEndTime().getTime());

  if (isMultiDayEvent(event)) {
    const lastDay = event.isAllDayEvent() ? end.shiftDate(-1) : end;
    return `- ${title}（${start.toFormattedString()}〜${lastDay.toFormattedString()}）`;
  }
  if (event.isAllDayEvent()) {
    return `- ${title}`;
  }
  return `- ${start.toTimeLabel()}〜${end.toTimeLabel()} ${title}`;
}

/**
 * 同じ日のイベントを、終日の予定、時刻つきの予定（開始時刻順）の順に並べ替えます。
 * @param {GoogleAppsScript.Calendar.CalendarEvent[]} events - 並べ替えるイベント。
 * @returns {GoogleAppsScript.Calendar.CalendarEvent[]} 並べ替えた新しい配列。
 */
function sortEvents(events) {
  return [...events].sort((a, b) => {
    const allDayDiff = Number(b.isAllDayEvent()) - Number(a.isAllDayEvent());
    if (allDayDiff !== 0) return allDayDiff;
    return a.getStartTime().getTime() - b.getStartTime().getTime();
  });
}

/**
 * 指定された日のGoogleカレンダーの予定から、日次通知メッセージを作成します。
 * @param {GoogleAppsScript.Calendar.Calendar} calendar - 予定を取得するカレンダー。
 * @param {Date} date - 予定を取得する日付。
 * @returns {string|null} 生成された通知メッセージ。予定がない場合はnull。
 */
function makeDailyNotificationMessage(calendar, date) {
  const events = calendar.getEventsForDay(date);
  if (events.length === 0) return null;

  const multiDayEvents = events.filter(isMultiDayEvent);
  const singleDayEvents = sortEvents(events.filter(event => !isMultiDayEvent(event)));
  const lines = [...singleDayEvents, ...multiDayEvents].map(formatEventLine);

  return `本日の予定はこちらです\n${lines.join("\n")}`;
}

/**
 * 指定された開始日から1週間分のGoogleカレンダーの予定から、週次通知メッセージを作成します。
 * 1日で終わる予定は日付ごとに、複数日にまたがる予定は末尾の「期間の予定」にまとめます。
 * @param {GoogleAppsScript.Calendar.Calendar} calendar - 予定を取得するカレンダー。
 * @param {Date} startAt - 予定を取得し始める日付。
 * @returns {string|null} 生成された通知メッセージ。予定がない場合はnull。
 */
function makeWeeklyNotificationMessage(calendar, startAt) {
  const startDate = new ExDate(startAt.getTime()).omitTime();
  const endDate = new ExDate(startAt.getTime()).omitTime().shiftDate(7);

  const events = calendar.getEvents(startDate, endDate);

  const multiDayEvents = events.filter(isMultiDayEvent);
  // 前日の夜から日付をまたいで続いている予定は、前日の予定なので週次の一覧には載せない
  const singleDayEvents = events.filter(
    event => !isMultiDayEvent(event) && event.getStartTime().getTime() >= startDate.getTime()
  );

  if (multiDayEvents.length === 0 && singleDayEvents.length === 0) return null;

  // 1日で終わる予定を、開始日（0時のタイムスタンプ）ごとにまとめる
  const eventsByDay = new Map();
  singleDayEvents.forEach(event => {
    const day = new ExDate(event.getStartTime().getTime()).omitTime().getTime();
    if (!eventsByDay.has(day)) eventsByDay.set(day, []);
    eventsByDay.get(day).push(event);
  });

  const sections = [...eventsByDay.keys()]
    .sort((a, b) => a - b)
    .map(day => {
      const lines = sortEvents(eventsByDay.get(day)).map(formatEventLine);
      return `${new ExDate(day).toFormattedString()}\n${lines.join("\n")}`;
    });

  if (multiDayEvents.length > 0) {
    const lines = [...multiDayEvents]
      .sort((a, b) => a.getStartTime().getTime() - b.getStartTime().getTime())
      .map(formatEventLine);
    sections.push(`期間の予定\n${lines.join("\n")}`);
  }

  return `今週の予定はこちらです\n\n${sections.join("\n\n")}`;
}

/**
 * 通知以外の原因（設定の不備やカレンダーの取得失敗など）で失敗したことをDiscordに知らせます。
 * Discordへの送信自体が失敗している場合や、Webhook URLが使えない場合は何もしません。
 * @param {Error} error - 発生したエラー。
 */
function reportError(error) {
  if (error instanceof DiscordError) return;
  try {
    const url = (PropertiesService.getScriptProperties().getProperty("DISCORD_WEBHOOK_URL") || "").trim();
    if (!url) return;
    notify(url, `⚠️ カレンダー通知の実行中にエラーが発生しました。\n${error.message}`);
  } catch (e) {
    Logger.log(`エラーの通知にも失敗しました: ${e.message}`);
  }
}

/**
 * メイン関数。トリガーによって毎日実行されます。
 * 実行日が指定の曜日（月曜日）であれば週次の予定を、それ以外は当日の予定を通知します。
 * 失敗した場合は可能ならDiscordに知らせたうえで例外を投げ、実行を「失敗」として記録します。
 */
function main() {
  initTrigger();
  try {
    const config = getConfig();
    const calendar = getCalendar(config.calendarId);
    const now = new ExDate();

    const message = (now.getDay() === WEEKLY_NOTIFICATION_DAY)
      ? makeWeeklyNotificationMessage(calendar, now)
      : makeDailyNotificationMessage(calendar, now);

    if (message) {
      notify(config.webhookUrl, message);
    }
  } catch (e) {
    Logger.log(`通知に失敗しました: ${e.message}`);
    reportError(e);
    throw e;
  }
}
