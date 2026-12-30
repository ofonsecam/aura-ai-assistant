const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const cronPath = path.resolve(__dirname, "../api/cron-aseo.js");
const cleaningPath = path.resolve(__dirname, "../src/modules/cleaning/cleaningNotion.js");

function createMockRes() {
    return {
        statusCode: 200,
        payload: null,
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(body) {
            this.payload = body;
            return this;
        },
    };
}

function loadCron(getPendingCleaningForToday) {
    delete require.cache[cronPath];
    delete require.cache[cleaningPath];
    delete require.cache[path.resolve(__dirname, "../src/modules/cleaning/cleaningTelegramMenu.js")];
    const realCleaning = require(cleaningPath);
    require.cache[cleaningPath] = {
        id: cleaningPath,
        filename: cleaningPath,
        loaded: true,
        exports: { ...realCleaning, getPendingCleaningForToday },
    };
    return require(cronPath);
}

test("cron-aseo envía pendientes usando TELEGRAM_CHAT_ID si falta MY_TELEGRAM_CHAT_ID", async () => {
    const previous = {
        CRON_SECRET: process.env.CRON_SECRET,
        TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
        TELEGRAM_CHAT_ID: process.env.TELEGRAM_CHAT_ID,
        MY_TELEGRAM_CHAT_ID: process.env.MY_TELEGRAM_CHAT_ID,
        fetch: global.fetch,
    };
    process.env.CRON_SECRET = "secreto";
    process.env.TELEGRAM_BOT_TOKEN = "bot-token";
    process.env.TELEGRAM_CHAT_ID = "999";
    delete process.env.MY_TELEGRAM_CHAT_ID;

    const sent = [];
    global.fetch = async (url, options = {}) => {
        sent.push({ url: String(url), body: JSON.parse(options.body) });
        return { ok: true, json: async () => ({ ok: true, result: { message_id: 1 } }) };
    };

    const handler = loadCron(async () => ({
        ok: true,
        pageId: "page-1",
        pending: [{ propertyKey: "[MIE] Cocina", name: "Cocina" }],
        sortedFilteredNames: ["[MIE] Cocina"],
        dayPrefix: "[MIE]",
        allDone: false,
    }));

    try {
        const res = createMockRes();
        await handler({ headers: { authorization: "Bearer secreto" } }, res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.payload.success, true);
        assert.equal(res.payload.pendingCount, 1);
        assert.equal(sent.length, 1);
        assert.match(sent[0].url, /botbot-token\/sendMessage/);
        assert.equal(sent[0].body.chat_id, "999");
        assert.match(sent[0].body.text, /Cocina/);
    } finally {
        global.fetch = previous.fetch;
        for (const [key, value] of Object.entries(previous)) {
            if (key === "fetch") continue;
            if (value == null) delete process.env[key];
            else process.env[key] = value;
        }
        delete require.cache[cronPath];
        delete require.cache[cleaningPath];
    }
});

test("cron-aseo omite el envío cuando no hay pendientes y reporta skipped", async () => {
    const previous = {
        CRON_SECRET: process.env.CRON_SECRET,
        TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN,
        MY_TELEGRAM_CHAT_ID: process.env.MY_TELEGRAM_CHAT_ID,
        fetch: global.fetch,
    };
    process.env.CRON_SECRET = "secreto";
    process.env.TELEGRAM_BOT_TOKEN = "bot-token";
    process.env.MY_TELEGRAM_CHAT_ID = "111";

    let fetchCalls = 0;
    global.fetch = async () => {
        fetchCalls += 1;
        return { ok: true, json: async () => ({ ok: true }) };
    };

    const handler = loadCron(async () => ({
        ok: true,
        pending: [],
        sortedFilteredNames: ["[MIE] Cocina"],
        dayPrefix: "[MIE]",
        allDone: true,
    }));

    try {
        const res = createMockRes();
        await handler({ headers: { authorization: "Bearer secreto" } }, res);
        assert.equal(res.statusCode, 200);
        assert.equal(res.payload.skipped, true);
        assert.equal(res.payload.reason, "all_done");
        assert.equal(fetchCalls, 0);
    } finally {
        global.fetch = previous.fetch;
        for (const [key, value] of Object.entries(previous)) {
            if (key === "fetch") continue;
            if (value == null) delete process.env[key];
            else process.env[key] = value;
        }
        delete require.cache[cronPath];
        delete require.cache[cleaningPath];
    }
});

test("cron-aseo no bloquea una invocación con Bearer válido", async () => {
    const previousSecret = process.env.CRON_SECRET;
    process.env.CRON_SECRET = "secreto";
    const handler = loadCron(async () => ({ ok: true, pending: [], allDone: true }));
    process.env.TELEGRAM_BOT_TOKEN = "bot-token";
    process.env.MY_TELEGRAM_CHAT_ID = "111";
    try {
        const res = createMockRes();
        await handler({ headers: { authorization: "Bearer secreto" } }, res);
        assert.notEqual(res.statusCode, 401);
        assert.notEqual(res.statusCode, 500);
    } finally {
        if (previousSecret == null) delete process.env.CRON_SECRET;
        else process.env.CRON_SECRET = previousSecret;
        delete require.cache[cronPath];
        delete require.cache[cleaningPath];
    }
});
