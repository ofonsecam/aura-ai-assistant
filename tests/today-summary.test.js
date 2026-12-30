const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const webhookPath = path.resolve(__dirname, "../api/telegram-webhook.js");
const notionPath = path.resolve(__dirname, "../lib/notionTaskPage.js");
const calendarPath = path.resolve(__dirname, "../lib/googleCalendarMeeting.js");
const todaySummaryPath = path.resolve(__dirname, "../lib/todaySummary.js");
const calendarApiPath = require.resolve("@googleapis/calendar");

function createMockRes() {
    return {
        statusCode: 200,
        payload: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        send(body) {
            this.payload = body;
            return this;
        },
        json(body) {
            this.payload = body;
            return this;
        },
    };
}

function mockModule(modulePath, exports) {
    require.cache[modulePath] = { id: modulePath, filename: modulePath, loaded: true, exports };
}

test("getBogotaTodayBounds usa el día civil de America/Bogota con offset -05:00", () => {
    const { getBogotaTodayBounds } = require(calendarPath);
    const bounds = getBogotaTodayBounds(new Date("2026-12-30T03:30:00.000Z"));
    assert.equal(bounds.ymd, "2026-12-29");
    assert.equal(bounds.timeMin, "2026-12-29T00:00:00-05:00");
    assert.equal(bounds.timeMax, "2026-12-29T23:59:59-05:00");

    const sameDay = getBogotaTodayBounds(new Date("2026-12-30T15:00:00.000Z"));
    assert.equal(sameDay.ymd, "2026-12-30");
    assert.equal(sameDay.timeMin, "2026-12-30T00:00:00-05:00");
    assert.equal(sameDay.timeMax, "2026-12-30T23:59:59-05:00");
});

test("getTodayCalendarEventsBogota consulta events.list del día y normaliza hora / todo el día", async () => {
    const listCalls = [];
    process.env.GOOGLE_CALENDAR_ID = "cal-test@group.calendar.google.com";
    process.env.GOOGLE_SERVICE_ACCOUNT_JSON = JSON.stringify({
        client_email: "bot@example.com",
        private_key: "-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----",
    });

    delete require.cache[calendarPath];
    mockModule(calendarApiPath, {
        auth: {
            GoogleAuth: class {
                constructor() {}
            },
        },
        calendar: () => ({
            events: {
                list: async (params) => {
                    listCalls.push(params);
                    return {
                        data: {
                            items: [
                                {
                                    summary: "Standup *equipo*",
                                    start: { dateTime: "2026-12-30T09:00:00-05:00" },
                                    end: { dateTime: "2026-12-30T10:00:00-05:00" },
                                },
                                {
                                    summary: "Cumpleaños",
                                    start: { date: "2026-12-30" },
                                    end: { date: "2026-12-31" },
                                },
                            ],
                        },
                    };
                },
            },
        }),
    });

    const { getTodayCalendarEventsBogota, getBogotaTodayBounds } = require(calendarPath);
    const events = await getTodayCalendarEventsBogota();
    const bounds = getBogotaTodayBounds();

    assert.equal(listCalls.length, 1);
    assert.equal(listCalls[0].calendarId, "cal-test@group.calendar.google.com");
    assert.equal(listCalls[0].timeMin, bounds.timeMin);
    assert.equal(listCalls[0].timeMax, bounds.timeMax);
    assert.equal(listCalls[0].singleEvents, true);
    assert.equal(listCalls[0].orderBy, "startTime");
    assert.equal(listCalls[0].timeZone, "America/Bogota");
    assert.deepEqual(events, [
        { summary: "Standup *equipo*", startLabel: "09:00 - 10:00", isAllDay: false },
        { summary: "Cumpleaños", startLabel: "Todo el día", isAllDay: true },
    ]);
});

test("formatTodayOverviewMessage escapa textos y limita pendientes a 8", () => {
    const { formatTodayOverviewMessage } = require(todaySummaryPath);
    const tasks = Array.from({ length: 10 }, (_, index) => ({
        name: index === 0 ? "Pagar *arriendo*" : `Tarea ${index + 1}`,
        area: index === 0 ? "Matrimonio" : "Personales",
    }));
    const text = formatTodayOverviewMessage({
        events: [{ summary: "Cita_medica", startLabel: "09:00 - 10:00", isAllDay: false }],
        tasks,
    });

    assert.match(text, /📅 \*Agenda de hoy\*/);
    assert.match(text, /09:00 - 10:00 · Cita\\_medica/);
    assert.match(text, /🎯 \*Pendientes de hoy\*/);
    assert.match(text, /1\. 💍 Pagar \\\*arriendo\\\*/);
    assert.match(text, /\.\.\.y 2 más \(\/ld para ver todas\)/);
    assert.doesNotMatch(text, /Tarea 9/);
});

test("formatTodayOverviewMessage cubre agenda vacía y error de Calendar", () => {
    const { formatTodayOverviewMessage } = require(todaySummaryPath);
    const empty = formatTodayOverviewMessage({ events: [], tasks: [] });
    assert.match(empty, /Sin reuniones programadas/);
    assert.match(empty, /Sin pendientes para hoy/);

    const calendarFail = formatTodayOverviewMessage({
        calendarError: true,
        events: [],
        tasks: [{ name: "Comprar pañales", area: "Martin" }],
    });
    assert.match(calendarFail, /No pude leer Calendar/);
    assert.match(calendarFail, /🧸 Comprar pañales/);
});

test("getTodayOverview no aborta si Calendar falla y ordena tareas por prioridad", async () => {
    delete require.cache[todaySummaryPath];
    delete require.cache[calendarPath];
    delete require.cache[notionPath];
    mockModule(calendarPath, {
        getTodayCalendarEventsBogota: async () => {
            throw new Error("calendar down");
        },
    });
    mockModule(notionPath, {
        getDailyTasks: async () => ({
            tasks: [
                { name: "Correo", area: "Trabajo" },
                { name: "Cita", area: "Matrimonio" },
            ],
        }),
    });

    const { getTodayOverview } = require(todaySummaryPath);
    const overview = await getTodayOverview();
    assert.equal(overview.calendarError, true);
    assert.equal(overview.notionError, false);
    assert.deepEqual(
        overview.tasks.map((task) => task.name),
        ["Cita", "Correo"]
    );
});

function loadWebhookForHoyIdea({ calendarEvents, calendarError, tasks, noteResult }) {
    delete require.cache[webhookPath];
    delete require.cache[notionPath];
    delete require.cache[calendarPath];
    delete require.cache[todaySummaryPath];

    mockModule(notionPath, {
        createNotionTaskPage: async () => ({ ok: true }),
        createNotionNotePage: async (title, content) => {
            if (typeof noteResult === "function") return noteResult(title, content);
            return noteResult || { id: "note-1", url: "https://notion.so/note-1" };
        },
        createNotionTensionPage: async () => ({ ok: true }),
        parseTensionSlashContent: () => ({ ok: false }),
        parseTensionQuery: () => ({ ok: false }),
        queryNotionTensionLast21Days: async () => ({ ok: true, readings: [] }),
        queryNotionTensionTop5: async () => ({ ok: true, readings: [] }),
        formatTensionHistoryTelegramMessage: () => "",
        formatTensionTop5TelegramMessage: () => "",
        TENSION_INVALID_FORMAT_MSG: "invalid",
        TENSION_HISTORY_MISSING_QUIEN_MSG: "quien",
        normalizeNotionArea: (value) => value,
        readNotionTasks: async () => ({ tasks: [] }),
        getDailyTasks: async () => ({ tasks: tasks || [] }),
        getWeeklyTasks: async () => ({ tasks: [] }),
        getMonthTasks: async () => ({ tasks: [] }),
        getOverdueTasks: async () => [],
        rescheduleTaskDateByPageId: async () => ({ ok: true }),
        updateNotionTaskStatus: async () => ({ ok: true }),
        deleteNotionTask: async () => "ok",
        getPendingHabitsForToday: async () => ({ ok: true, pending: [], sortedCheckboxNames: [] }),
        resolveHabitCheckboxPropertyBySortedIndex: async () => ({ ok: false }),
        markHabitCheckboxDone: async () => ({ ok: true }),
        parseTaskText: () => ({ cleanTitle: "", taskDate: null }),
        taskDateToBogotaYmd: () => "2026-12-30",
        parseExpenseAmount: () => 0,
    });
    mockModule(calendarPath, {
        tryHandleMeetingSlashCommand: async () => false,
        createGoogleCalendarMeetingEvent: async () => ({ ok: true }),
        getTodayCalendarEventsBogota: async () => {
            if (calendarError) throw new Error("calendar down");
            return calendarEvents || [];
        },
    });
    return require(webhookPath);
}

test("/hoy envía agenda y pendientes, y reintenta en texto plano si Markdown falla", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    const sends = [];
    global.fetch = async (url, options = {}) => {
        const body = options.body ? JSON.parse(options.body) : {};
        if (String(url).includes("/sendMessage")) {
            sends.push(body);
            if (body.parse_mode === "Markdown") {
                return { ok: true, json: async () => ({ ok: false, description: "can't parse entities" }) };
            }
            return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
        }
        return { ok: true, json: async () => ({ ok: true }) };
    };

    const handler = loadWebhookForHoyIdea({
        calendarEvents: [{ summary: "Standup *equipo*", startLabel: "09:00 - 10:00", isAllDay: false }],
        tasks: [{ name: "Pagar *arriendo*", area: "Matrimonio" }],
    });
    const res = createMockRes();
    await handler(
        { method: "POST", body: { message: { chat: { id: 7 }, text: "/hoy@AuraBot" } } },
        res
    );

    assert.equal(res.statusCode, 200);
    assert.equal(sends.length, 2);
    assert.equal(sends[0].parse_mode, "Markdown");
    assert.equal(sends[1].parse_mode, undefined);
    assert.match(sends[0].text, /Standup \\\*equipo\\\*/);
    assert.match(sends[0].text, /💍 Pagar \\\*arriendo\\\*/);
});

test("/hoy sigue con pendientes si Calendar falla", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    const sends = [];
    global.fetch = async (url, options = {}) => {
        const body = options.body ? JSON.parse(options.body) : {};
        if (String(url).includes("/sendMessage")) {
            sends.push(body);
            return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
        }
        return { ok: true, json: async () => ({ ok: true }) };
    };

    const handler = loadWebhookForHoyIdea({
        calendarError: true,
        tasks: [{ name: "Comprar pañales", area: "Martin" }],
    });
    const res = createMockRes();
    await handler({ method: "POST", body: { message: { chat: { id: 7 }, text: "/hoy" } } }, res);

    assert.equal(res.statusCode, 200);
    assert.match(sends[0].text, /No pude leer Calendar/);
    assert.match(sends[0].text, /🧸 Comprar pañales/);
});

test("/idea sin texto responde el uso y no crea nota", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    let created = false;
    const sends = [];
    global.fetch = async (url, options = {}) => {
        const body = options.body ? JSON.parse(options.body) : {};
        if (String(url).includes("/sendMessage")) {
            sends.push(body);
            return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
        }
        return { ok: true, json: async () => ({ ok: true }) };
    };

    const handler = loadWebhookForHoyIdea({
        noteResult: async () => {
            created = true;
            return { id: "nope" };
        },
    });
    const res = createMockRes();
    await handler({ method: "POST", body: { message: { chat: { id: 8 }, text: "/idea" } } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(created, false);
    assert.equal(sends[0].text, "💡 Uso: /idea <tu idea, nota o enlace>");
});

test("/idea guarda el texto completo, escapa el título y envía el enlace", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    const saved = [];
    const sends = [];
    global.fetch = async (url, options = {}) => {
        const body = options.body ? JSON.parse(options.body) : {};
        if (String(url).includes("/sendMessage")) {
            sends.push(body);
            return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
        }
        return { ok: true, json: async () => ({ ok: true }) };
    };

    const handler = loadWebhookForHoyIdea({
        noteResult: async (title, content) => {
            saved.push({ title, content });
            return { id: "note-9", url: "https://notion.so/note-9" };
        },
    });
    const res = createMockRes();
    await handler(
        {
            method: "POST",
            body: {
                message: {
                    chat: { id: 8 },
                    text: "/idea@AuraBot idea_con *markdown*\nsegunda línea",
                },
            },
        },
        res
    );

    assert.equal(res.statusCode, 200);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].title, "idea_con *markdown*");
    assert.equal(saved[0].content, "idea_con *markdown*\nsegunda línea");
    assert.match(sends[0].text, /idea\\_con \\\*markdown\\\*/);
    assert.match(sends[0].text, /https:\/\/notion\.so\/note-9/);
});
