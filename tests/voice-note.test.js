const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const webhookPath = path.resolve(__dirname, "../api/telegram-webhook.js");
const notionPath = path.resolve(__dirname, "../lib/notionTaskPage.js");
const geminiPath = path.resolve(__dirname, "../lib/geminiService.js");
const calendarPath = path.resolve(__dirname, "../lib/googleCalendarMeeting.js");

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

function loadVoiceHandler({ analyzeTelegramVoiceNote, createNotionTaskPage, createNotionNotePage, createGoogleCalendarMeetingEvent }) {
    delete require.cache[webhookPath];
    delete require.cache[notionPath];
    delete require.cache[geminiPath];
    delete require.cache[calendarPath];

    require.cache[notionPath] = {
        id: notionPath,
        filename: notionPath,
        loaded: true,
        exports: {
            createNotionTaskPage:
                createNotionTaskPage ||
                (async () => ({ ok: true, id: "task-1", url: "", taskName: "Tarea", dateYmd: "2026-12-30" })),
            createNotionNotePage: createNotionNotePage || (async () => ({ id: "note-1" })),
            createNotionTensionPage: async () => ({ ok: true }),
            parseTensionSlashContent: () => ({ ok: false }),
            parseTensionQuery: () => ({ ok: false }),
            queryNotionTensionLast21Days: async () => ({ ok: true, readings: [] }),
            queryNotionTensionTop5: async () => ({ ok: true, readings: [] }),
            formatTensionHistoryTelegramMessage: () => "",
            formatTensionTop5TelegramMessage: () => "",
            TENSION_INVALID_FORMAT_MSG: "invalid",
            TENSION_HISTORY_MISSING_QUIEN_MSG: "quien",
            normalizeNotionArea: (v) => v,
            readNotionTasks: async () => ({ tasks: [] }),
            getDailyTasks: async () => ({ tasks: [] }),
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
        },
    };
    require.cache[geminiPath] = {
        id: geminiPath,
        filename: geminiPath,
        loaded: true,
        exports: {
            generarIdeaDetalle: async () => "idea",
            analyzeTelegramVoiceNote,
        },
    };
    require.cache[calendarPath] = {
        id: calendarPath,
        filename: calendarPath,
        loaded: true,
        exports: {
            tryHandleMeetingSlashCommand: async () => false,
            createGoogleCalendarMeetingEvent:
                createGoogleCalendarMeetingEvent ||
                (async () => ({ ok: true, htmlLink: "https://calendar.example/e1" })),
        },
    };
    return require(webhookPath);
}

function mockTelegramVoiceFetch(sent) {
    global.fetch = async (url, options = {}) => {
        const urlStr = String(url);
        if (urlStr.includes("/getFile")) {
            return { ok: true, json: async () => ({ ok: true, result: { file_path: "voice/note.ogg" } }) };
        }
        if (urlStr.includes("/file/bot")) {
            return {
                ok: true,
                arrayBuffer: async () => Uint8Array.from(Buffer.from("ogg-bytes")).buffer,
            };
        }
        if (urlStr.includes("/sendMessage")) {
            sent.push(JSON.parse(options.body));
            return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
        }
        return { ok: true, json: async () => ({ ok: true }) };
    };
}

test("nota de voz con intent task crea la tarea en Notion", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    const sent = [];
    const created = [];
    mockTelegramVoiceFetch(sent);
    const previousFetch = global.fetch;

    const handler = loadVoiceHandler({
        analyzeTelegramVoiceNote: async ({ base64Audio, mimeType, nowBogotaIso }) => {
            assert.equal(mimeType, "audio/ogg");
            assert.equal(base64Audio, Buffer.from("ogg-bytes").toString("base64"));
            assert.match(nowBogotaIso, /-05:00$/);
            return {
                intent: "task",
                transcript: "comprar pan mañana",
                title: "Comprar pan",
                area: "Personales",
                date: "2026-12-31",
                startTime: null,
                durationMinutes: 30,
            };
        },
        createNotionTaskPage: async (taskData) => {
            created.push(taskData);
            return {
                ok: true,
                id: "task-1",
                url: "https://notion.so/task-1",
                taskName: taskData.Name,
                dateYmd: taskData.Fecha,
            };
        },
    });

    try {
        const res = createMockRes();
        await handler(
            {
                method: "POST",
                body: {
                    message: {
                        chat: { id: 42 },
                        voice: { file_id: "voice-1", mime_type: "audio/ogg", file_size: 1200, duration: 8 },
                    },
                },
            },
            res
        );
        assert.equal(res.statusCode, 200);
        assert.deepEqual(created, [{ Name: "Comprar pan", Area: "Personales", Fecha: "2026-12-31" }]);
        assert.ok(sent.some((msg) => /Procesando tu nota de voz/.test(msg.text)));
        const confirmation = sent.find((msg) => /Tarea creada desde tu nota de voz/.test(msg.text));
        assert.ok(confirmation);
        assert.match(confirmation.text, /Comprar pan/);
        assert.match(confirmation.text, /Personales/);
        assert.match(confirmation.text, /comprar pan mañana/);
    } finally {
        global.fetch = previousFetch;
        delete require.cache[webhookPath];
    }
});

test("nota de voz con intent inbox escribe en NOTION_INBOX_ID vía createNotionNotePage", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    const sent = [];
    const notes = [];
    mockTelegramVoiceFetch(sent);

    const handler = loadVoiceHandler({
        analyzeTelegramVoiceNote: async () => ({
            intent: "inbox",
            transcript: "se me ocurrió un nombre para el proyecto",
            title: "Nombre del proyecto",
            area: "Proyecto",
            date: null,
            startTime: null,
            durationMinutes: 30,
        }),
        createNotionNotePage: async (title, content) => {
            notes.push({ title, content });
            return { id: "note-1" };
        },
    });

    const res = createMockRes();
    await handler(
        {
            method: "POST",
            body: {
                message: {
                    chat: { id: 7 },
                    voice: { file_id: "voice-2", mime_type: "audio/ogg" },
                },
            },
        },
        res
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(notes, [
        { title: "Nombre del proyecto", content: "se me ocurrió un nombre para el proyecto" },
    ]);
    assert.ok(sent.some((msg) => /inbox/.test(msg.text)));
});

test("nota de voz con intent calendar agenda en Google Calendar", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    const sent = [];
    const meetings = [];
    mockTelegramVoiceFetch(sent);

    const handler = loadVoiceHandler({
        analyzeTelegramVoiceNote: async () => ({
            intent: "calendar",
            transcript: "reunión con el obispo el jueves a las 10 am",
            title: "Reunión con el obispo",
            area: "Iglesia",
            date: "2026-12-31",
            startTime: "10:00",
            durationMinutes: 45,
        }),
        createGoogleCalendarMeetingEvent: async (meeting) => {
            meetings.push(meeting);
            return { ok: true, htmlLink: "https://calendar.example/e1" };
        },
    });

    const res = createMockRes();
    await handler(
        {
            method: "POST",
            body: {
                message: {
                    chat: { id: 9 },
                    voice: { file_id: "voice-3", mime_type: "audio/ogg" },
                },
            },
        },
        res
    );
    assert.equal(res.statusCode, 200);
    assert.deepEqual(meetings, [
        {
            year: 2026,
            month: 12,
            day: 31,
            hour: 10,
            minute: 0,
            durationHours: 0.75,
            title: "Reunión con el obispo",
        },
    ]);
    assert.ok(sent.some((msg) => /Reunión agendada/.test(msg.text)));
});

test("guard de voz rechaza duration > 90 o file_size > 1500000 antes de getFile", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    const cases = [
        { file_id: "voice-long", mime_type: "audio/ogg", duration: 91, file_size: 1200 },
        { file_id: "voice-heavy", mime_type: "audio/ogg", duration: 12, file_size: 1500001 },
    ];

    for (const voice of cases) {
        const sent = [];
        const fetched = [];
        let analyzed = 0;
        global.fetch = async (url, options = {}) => {
            const urlStr = String(url);
            fetched.push(urlStr);
            if (urlStr.includes("/sendMessage")) {
                sent.push(JSON.parse(options.body));
                return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
            }
            return { ok: true, json: async () => ({ ok: true }) };
        };

        const handler = loadVoiceHandler({
            analyzeTelegramVoiceNote: async () => {
                analyzed += 1;
                throw new Error("no debería analizar un audio rechazado");
            },
        });

        const res = createMockRes();
        await handler(
            {
                method: "POST",
                body: { message: { chat: { id: 55 }, voice } },
            },
            res
        );

        assert.equal(res.statusCode, 200);
        assert.equal(analyzed, 0);
        assert.equal(
            fetched.some((url) => url.includes("/getFile")),
            false
        );
        assert.equal(sent.length, 1);
        assert.match(sent[0].text, /máximo 90 segundos/);
    }
});

test("la confirmación de voz escapa title, area y transcript con Markdown", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "test-token";
    const sent = [];
    mockTelegramVoiceFetch(sent);

    const handler = loadVoiceHandler({
        analyzeTelegramVoiceNote: async () => ({
            intent: "inbox",
            transcript: "idea_con *markdown* [x]",
            title: "Nota_con *asterisco*",
            area: "Tareas_u",
            date: null,
            startTime: null,
            durationMinutes: 30,
        }),
        createNotionNotePage: async () => ({ id: "note-esc" }),
    });

    const res = createMockRes();
    await handler(
        {
            method: "POST",
            body: {
                message: {
                    chat: { id: 3 },
                    voice: { file_id: "voice-esc", mime_type: "audio/ogg", duration: 8, file_size: 800 },
                },
            },
        },
        res
    );

    assert.equal(res.statusCode, 200);
    const confirmation = sent.find((msg) => /Nota de voz guardada/.test(msg.text));
    assert.ok(confirmation);
    assert.match(confirmation.text, /Nota\\_con \\\*asterisco\\\*/);
    assert.match(confirmation.text, /Tareas\\_u/);
    assert.match(confirmation.text, /idea\\_con \\\*markdown\\\* \\\[x\\]/);
});
