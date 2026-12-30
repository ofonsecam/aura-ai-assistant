const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const cleaningNotionPath = path.resolve(__dirname, "../src/modules/cleaning/cleaningNotion.js");
const {
    filterCleaningCheckboxNamesForDay,
    cleaningDisplayName,
    sortCleaningCheckboxPropertyNames,
    getBogotaNowParts,
} = require(cleaningNotionPath);
const {
    encodeCleaningIndexCallback,
    decodeCleaningIndexCallback,
    buildCleaningPendingKeyboard,
    CLEANING_CALLBACK_PREFIX,
} = require("../src/modules/cleaning/cleaningTelegramMenu");

test("filterCleaningCheckboxNamesForDay incluye [DIARIO] y el día actual", () => {
    const names = [
        "[VIE] Baños",
        "[DIARIO] Camas",
        "[LUN] Cocina",
        "[MAR] Polvo",
        "SinPrefijo",
    ];
    const filtered = filterCleaningCheckboxNamesForDay(names, "[LUN]");
    assert.deepEqual(filtered, ["[DIARIO] Camas", "[LUN] Cocina"]);
});

test("cleaningDisplayName quita el prefijo de día", () => {
    assert.equal(cleaningDisplayName("[LUN] Cocina profunda"), "Cocina profunda");
    assert.equal(cleaningDisplayName("[DIARIO] Camas"), "Camas");
});

test("callback_data de aseo usa índice filtrado ordenado y prefijo cl:", () => {
    const sortedFilteredNames = sortCleaningCheckboxPropertyNames([
        "[LUN] Cocina",
        "[DIARIO] Camas",
    ]);
    const pending = [{ propertyKey: "[LUN] Cocina", name: "Cocina" }];
    const keyboard = buildCleaningPendingKeyboard(pending, sortedFilteredNames);
    const expectedIndex = sortedFilteredNames.indexOf("[LUN] Cocina");
    const callback = keyboard.inline_keyboard[0][0].callback_data;
    assert.equal(callback, `${CLEANING_CALLBACK_PREFIX}${expectedIndex}`);
    assert.equal(callback, encodeCleaningIndexCallback(expectedIndex));
    assert.equal(decodeCleaningIndexCallback(callback), expectedIndex);
    assert.ok(callback.length <= 64);
});

test("getBogotaNowParts usa America/Bogota aunque en UTC ya sea el día siguiente", () => {
    const parts = getBogotaNowParts(new Date("2026-12-30T03:15:00.000Z"));
    assert.equal(parts.dateIso, "2026-12-29");
    assert.equal(parts.dayTitle, "2026 12 29");
    assert.equal(parts.dayPrefix, "[MAR]");
    assert.equal(parts.weekday, 2);
});

test("getPendingCleaningForToday asegura la página por Fecha y no devuelve pending vacío si hay checkboxes del día", async () => {
    const previous = {
        NOTION_CLEANING_ID: process.env.NOTION_CLEANING_ID,
        NOTION_TOKEN: process.env.NOTION_TOKEN,
        fetch: global.fetch,
    };
    process.env.NOTION_CLEANING_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    process.env.NOTION_TOKEN = "notion-secret";
    delete require.cache[cleaningNotionPath];
    const { getPendingCleaningForToday: loadPending, getBogotaNowParts: bogotaParts } = require(cleaningNotionPath);
    const { dateIso, dayPrefix } = bogotaParts();
    const dayCheckbox = `${dayPrefix} Cocina`;
    const calls = [];

    global.fetch = async (url, options = {}) => {
        const urlStr = String(url);
        const body = options.body ? JSON.parse(options.body) : null;
        calls.push({ url: urlStr, method: options.method || "GET", body });

        if (urlStr.includes("/query") && body?.filter?.property === "Fecha") {
            return {
                ok: true,
                json: async () => ({
                    results: [
                        {
                            id: "page-hoy",
                            properties: { Fecha: { date: { start: dateIso } } },
                        },
                    ],
                }),
            };
        }
        if (urlStr.endsWith("/databases/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa")) {
            return {
                ok: true,
                json: async () => ({
                    properties: {
                        Fecha: { type: "date" },
                        "YYYY MM DD": { type: "title" },
                        "[DIARIO] Camas": { type: "checkbox" },
                        [dayCheckbox]: { type: "checkbox" },
                        "[XXX] Otra": { type: "checkbox" },
                    },
                }),
            };
        }
        if (urlStr.endsWith("/pages/page-hoy")) {
            return {
                ok: true,
                json: async () => ({
                    properties: {
                        "[DIARIO] Camas": { checkbox: false },
                        [dayCheckbox]: { checkbox: false },
                    },
                }),
            };
        }
        return { ok: false, json: async () => ({ message: `unexpected ${urlStr}` }) };
    };

    try {
        const result = await loadPending();
        assert.equal(result.ok, true);
        assert.equal(result.pageId, "page-hoy");
        assert.equal(result.dayPrefix, dayPrefix);
        assert.ok(result.pending.length >= 1);
        assert.equal(result.allDone, false);
        const dateQuery = calls.find((c) => c.body?.filter?.property === "Fecha");
        assert.ok(dateQuery);
        assert.equal(dateQuery.body.filter.date.equals, dateIso);
        assert.equal(
            calls.some((c) => c.body?.filter?.property === "Date"),
            false
        );
    } finally {
        global.fetch = previous.fetch;
        if (previous.NOTION_CLEANING_ID == null) delete process.env.NOTION_CLEANING_ID;
        else process.env.NOTION_CLEANING_ID = previous.NOTION_CLEANING_ID;
        if (previous.NOTION_TOKEN == null) delete process.env.NOTION_TOKEN;
        else process.env.NOTION_TOKEN = previous.NOTION_TOKEN;
        delete require.cache[cleaningNotionPath];
    }
});
