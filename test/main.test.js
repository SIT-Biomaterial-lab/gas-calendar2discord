// main.js をGASのグローバルを差し替えた環境で読み込んで検証する。
// タイムゾーンはGAS側（appsscript.json）と同じ Asia/Tokyo を前提とする（npm test が TZ を設定）。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "main.js"), "utf8");
const exportNames = [
  "ExDate", "DiscordError", "getConfig", "getCalendar", "splitMessage", "notify",
  "isMultiDayEvent", "formatEventLine", "makeDailyNotificationMessage",
  "makeWeeklyNotificationMessage", "main", "refreshTrigger", "removeTriggers",
];

const WEBHOOK = "https://discord.com/api/webhooks/123/abc";

/** GASのグローバルを偽物に差し替えて main.js を読み込む */
function load({ props = { DISCORD_WEBHOOK_URL: WEBHOOK, CALENDAR_ID: "cal@example.com" }, calendar = null, responses = [] } = {}) {
  const state = { requests: [], sleeps: [], triggers: [], logs: [] };
  const queue = [...responses];
  const context = {
    PropertiesService: {
      getScriptProperties: () => ({ getProperty: key => props[key] ?? null }),
    },
    CalendarApp: { getCalendarById: () => calendar },
    UrlFetchApp: {
      fetch: (url, options) => {
        state.requests.push({ url, body: JSON.parse(options.payload), options });
        const next = queue.shift() ?? { code: 204, body: "" };
        if (next.throws) throw new Error(next.throws);
        return { getResponseCode: () => next.code, getContentText: () => next.body ?? "" };
      },
    },
    Utilities: { sleep: ms => state.sleeps.push(ms) },
    Logger: { log: message => state.logs.push(message) },
    ScriptApp: {
      getProjectTriggers: () => [...state.triggers],
      deleteTrigger: trigger => state.triggers.splice(state.triggers.indexOf(trigger), 1),
      newTrigger: handler => {
        const builder = {
          timeBased: () => builder,
          everyDays: () => builder,
          atHour: () => builder,
          at: () => builder,
          create: () => state.triggers.push({ getHandlerFunction: () => handler }),
        };
        return builder;
      },
    },
  };
  vm.createContext(context);
  const api = vm.runInContext(`${source}\n;({ ${exportNames.join(", ")} })`, context);
  return { ...api, state };
}

function event(title, start, end, allDay = false) {
  return {
    getTitle: () => title,
    getStartTime: () => new Date(start),
    getEndTime: () => new Date(end),
    isAllDayEvent: () => allDay,
  };
}

function calendarOf(events) {
  return {
    getName: () => "テスト",
    getEventsForDay: () => events,
    getEvents: () => events,
  };
}

test("splitMessage: 上限以内ならそのまま1通", () => {
  const { splitMessage } = load();
  assert.deepEqual([...splitMessage("a\nb", 10)], ["a\nb"]);
});

test("splitMessage: 行の区切りで分割し、どの通も上限を超えない", () => {
  const { splitMessage } = load();
  const message = Array.from({ length: 300 }, (_, i) => `- 予定その${i}`).join("\n");
  const chunks = [...splitMessage(message, 200)];
  assert.ok(chunks.length > 1);
  chunks.forEach(chunk => assert.ok(chunk.length <= 200));
  assert.equal(chunks.join("\n"), message);
});

test("splitMessage: 1行が上限を超える場合は強制的に切る", () => {
  const { splitMessage } = load();
  const chunks = [...splitMessage(`${"x".repeat(25)}\nend`, 10)];
  assert.deepEqual(chunks, ["x".repeat(10), "x".repeat(10), `${"x".repeat(5)}\nend`]);
});

test("notify: メンションを無効化して送信する", () => {
  const { notify, state } = load();
  notify(WEBHOOK, "@everyone 集合");
  assert.equal(state.requests.length, 1);
  assert.deepEqual(state.requests[0].body.allowed_mentions, { parse: [] });
  assert.equal(state.requests[0].body.content, "@everyone 集合");
});

test("notify: 長いメッセージは複数回に分けて送る", () => {
  const { notify, state } = load();
  notify(WEBHOOK, Array.from({ length: 500 }, (_, i) => `- 予定その${i}`).join("\n"));
  assert.ok(state.requests.length > 1);
  state.requests.forEach(request => assert.ok(request.body.content.length <= 2000));
});

test("notify: 429は待ってから再試行して成功する", () => {
  const { notify, state } = load({
    responses: [{ code: 429, body: JSON.stringify({ retry_after: 1.5 }) }, { code: 204 }],
  });
  notify(WEBHOOK, "hello");
  assert.equal(state.requests.length, 2);
  assert.deepEqual(state.sleeps, [2000]);
});

test("notify: 404は再試行せず例外を投げる", () => {
  const { notify, state, DiscordError } = load({ responses: [{ code: 404, body: "Unknown Webhook" }] });
  assert.throws(() => notify(WEBHOOK, "hello"), error => error instanceof DiscordError && /404/.test(error.message));
  assert.equal(state.requests.length, 1);
});

test("notify: 通信エラーが続いたら例外を投げ、メッセージにWebhook URLを含めない", () => {
  const failure = { throws: `Request failed for ${WEBHOOK}` };
  const { notify, state } = load({ responses: [failure, failure, failure] });
  assert.throws(() => notify(WEBHOOK, "hello"), error => !error.message.includes(WEBHOOK));
  assert.equal(state.requests.length, 3);
});

test("getConfig: 未設定のプロパティ名を示す", () => {
  const { getConfig } = load({ props: { DISCORD_WEBHOOK_URL: WEBHOOK } });
  assert.throws(() => getConfig(), /CALENDAR_ID/);
});

test("getConfig: Webhook URLの形式が違えばエラー", () => {
  const { getConfig } = load({ props: { DISCORD_WEBHOOK_URL: "https://example.com/hook", CALENDAR_ID: "x" } });
  assert.throws(() => getConfig(), /DISCORD_WEBHOOK_URL/);
});

test("getCalendar: カレンダーが取れなければ原因の分かるエラー", () => {
  const { getCalendar } = load({ calendar: null });
  assert.throws(() => getCalendar("x"), /CALENDAR_ID/);
});

test("formatEventLine: 種類ごとの表示", () => {
  const { formatEventLine } = load();
  assert.equal(
    formatEventLine(event("ゼミ", "2026-12-15T10:00:00+09:00", "2026-12-15T11:30:00+09:00")),
    "- 10:00〜11:30 ゼミ"
  );
  assert.equal(
    formatEventLine(event("大掃除", "2026-12-15T00:00:00+09:00", "2026-12-16T00:00:00+09:00", true)),
    "- 大掃除"
  );
  assert.equal(
    formatEventLine(event("学会", "2026-12-15T00:00:00+09:00", "2026-12-18T00:00:00+09:00", true)),
    "- 学会（12月15日(火)〜12月17日(木)）"
  );
  assert.equal(
    formatEventLine(event("", "2026-12-15T09:00:00+09:00", "2026-12-15T09:30:00+09:00")),
    "- 9:00〜9:30 （タイトルなし）"
  );
});

test("日次: 予定がなければnull", () => {
  const { makeDailyNotificationMessage } = load();
  assert.equal(makeDailyNotificationMessage(calendarOf([]), new Date("2026-12-15T08:00:00+09:00")), null);
});

test("日次: 終日、時刻順、複数日の順に並ぶ", () => {
  const { makeDailyNotificationMessage } = load();
  const message = makeDailyNotificationMessage(calendarOf([
    event("学会", "2026-12-14T00:00:00+09:00", "2026-12-17T00:00:00+09:00", true),
    event("輪講", "2026-12-15T15:00:00+09:00", "2026-12-15T16:00:00+09:00"),
    event("ゼミ", "2026-12-15T10:00:00+09:00", "2026-12-15T11:00:00+09:00"),
    event("大掃除", "2026-12-15T00:00:00+09:00", "2026-12-16T00:00:00+09:00", true),
  ]), new Date("2026-12-15T08:00:00+09:00"));
  assert.equal(message, [
    "本日の予定はこちらです",
    "- 大掃除",
    "- 10:00〜11:00 ゼミ",
    "- 15:00〜16:00 輪講",
    "- 学会（12月14日(月)〜12月16日(水)）",
  ].join("\n"));
});

test("週次: 日付ごとにまとめ、複数日の予定は末尾、前日からの持ち越しは載せない", () => {
  const { makeWeeklyNotificationMessage } = load();
  const message = makeWeeklyNotificationMessage(calendarOf([
    event("徹夜実験", "2026-12-13T22:00:00+09:00", "2026-12-14T02:00:00+09:00"),
    event("輪講", "2026-12-16T15:00:00+09:00", "2026-12-16T16:00:00+09:00"),
    event("学会", "2026-12-15T00:00:00+09:00", "2026-12-18T00:00:00+09:00", true),
    event("ゼミ", "2026-12-14T10:00:00+09:00", "2026-12-14T11:00:00+09:00"),
    event("大掃除", "2026-12-16T00:00:00+09:00", "2026-12-17T00:00:00+09:00", true),
  ]), new Date("2026-12-14T08:00:00+09:00"));
  assert.equal(message, [
    "今週の予定はこちらです",
    "",
    "12月14日(月)",
    "- 10:00〜11:00 ゼミ",
    "",
    "12月16日(水)",
    "- 大掃除",
    "- 15:00〜16:00 輪講",
    "",
    "期間の予定",
    "- 学会（12月15日(火)〜12月17日(木)）",
  ].join("\n"));
});

test("週次: 予定がなければnull", () => {
  const { makeWeeklyNotificationMessage } = load();
  assert.equal(makeWeeklyNotificationMessage(calendarOf([]), new Date("2026-12-14T08:00:00+09:00")), null);
});

test("main: カレンダーが取れないときはDiscordに知らせたうえで失敗させる", () => {
  const { main, state } = load({ calendar: null });
  assert.throws(() => main(), /カレンダーを取得できません/);
  assert.equal(state.requests.length, 1);
  assert.match(state.requests[0].body.content, /エラーが発生しました/);
});

test("main: Discordへの送信が失敗したら、重ねて通知せずに失敗させる", () => {
  const today = new Date();
  const calendar = calendarOf([event("ゼミ", today, today)]);
  const { main, state } = load({ calendar, responses: [{ code: 404, body: "Unknown Webhook" }] });
  assert.throws(() => main(), /Discordへの通知送信に失敗/);
  assert.equal(state.requests.length, 1);
});

test("refreshTrigger / removeTriggers: トリガーの作成と全削除", () => {
  const { refreshTrigger, removeTriggers, state } = load();
  refreshTrigger();
  refreshTrigger();
  assert.deepEqual(state.triggers.map(trigger => trigger.getHandlerFunction()).sort(), ["main", "refreshTrigger"]);
  removeTriggers();
  assert.equal(state.triggers.length, 0);
});
