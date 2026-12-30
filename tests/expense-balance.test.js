const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const notionServicePath = path.resolve(__dirname, "../lib/notionService.js");
const expenseBalancePath = path.resolve(__dirname, "../lib/expenseBalance.js");
const expenseFilterPath = path.resolve(__dirname, "../lib/expenseFilter.js");
const notionClientPath = require.resolve("@notionhq/client");

function mockModule(modulePath, exports) {
    require.cache[modulePath] = { id: modulePath, filename: modulePath, loaded: true, exports };
}

function gastoPage({ amount, category, dian }) {
    return {
        properties: {
            Monto: { number: amount },
            "Clasificacion Fiscal": { select: { name: category } },
            "Estado DIAN": dian ? { status: { name: dian } } : { status: null },
        },
    };
}

function loadBalanceModules(clientImpl) {
    mockModule(notionClientPath, { Client: clientImpl });
    delete require.cache[notionServicePath];
    delete require.cache[expenseFilterPath];
    delete require.cache[expenseBalancePath];
    return require(expenseBalancePath);
}

test("aggregateExpensesBalance suma montos, ordena categorías y calcula porcentajes", () => {
    const { aggregateExpensesBalance } = loadBalanceModules(class {});
    const result = aggregateExpensesBalance(
        [
            gastoPage({ amount: 520000, category: "Mercado", dian: "Formalizado" }),
            gastoPage({ amount: 310000, category: "Servicios", dian: "Pendiente Documento Soporte" }),
            gastoPage({ amount: 420000, category: "Otros", dian: "Gasto Personal" }),
        ],
        { dianFormalLabel: "Formalizado" }
    );

    assert.equal(result.totalAmount, 1250000);
    assert.equal(result.count, 3);
    assert.deepEqual(
        result.byCategory.map((row) => row.category),
        ["Mercado", "Otros", "Servicios"]
    );
    assert.equal(result.byCategory[0].amount, 520000);
    assert.equal(result.byCategory[0].percentage, 42);
    assert.equal(result.byCategory[1].percentage, 34);
    assert.equal(result.byCategory[2].percentage, 25);
});

test("aggregateExpensesBalance cuenta DIAN formales vs pendientes", () => {
    const { aggregateExpensesBalance } = loadBalanceModules(class {});
    const pages = [
        gastoPage({ amount: 1000, category: "Categoría 1 - Formal", dian: "Formalizado" }),
        gastoPage({ amount: 2000, category: "Categoría 1 - Formal", dian: "Formalizado" }),
        gastoPage({ amount: 3000, category: "Categoría 2 - Informal Menor", dian: "Gasto Personal" }),
        gastoPage({ amount: 4000, category: "Categoría 3 - Informal Mayor", dian: "Pendiente Documento Soporte" }),
    ];
    const result = aggregateExpensesBalance(pages, { dianFormalLabel: "Formalizado" });
    assert.equal(result.dianFormalCount, 2);
    assert.equal(result.dianPendingCount, 2);
});

test("formatBalanceTelegramMessage cubre periodo vacío y sin periodo activo", () => {
    const { formatBalanceTelegramMessage } = loadBalanceModules(class {});
    assert.match(
        formatBalanceTelegramMessage({ hasActivePeriod: false }),
        /No hay un periodo activo/
    );
    const empty = formatBalanceTelegramMessage({
        hasActivePeriod: true,
        periodName: "Enero 2026",
        count: 0,
        totalAmount: 0,
        byCategory: [],
        dianFormalCount: 0,
        dianPendingCount: 0,
    });
    assert.match(empty, /Balance: Enero 2026/);
    assert.match(empty, /No hay gastos registrados/);
});

test("formatBalanceTelegramMessage escapa Markdown en periodo y categorías", () => {
    const { formatBalanceTelegramMessage, aggregateExpensesBalance } = loadBalanceModules(class {});
    const aggregated = aggregateExpensesBalance(
        [gastoPage({ amount: 1500, category: "Casa_ *servicios*", dian: "Formalizado" })],
        { dianFormalLabel: "Formalizado" }
    );
    const text = formatBalanceTelegramMessage({
        hasActivePeriod: true,
        periodName: "Q1_ *2026*",
        ...aggregated,
    });
    assert.match(text, /Balance: Q1\\_ \\\*2026\\\*/);
    assert.match(text, /Casa\\_ \\\*servicios\\\*/);
    assert.match(text, /\$1\.500/);
    assert.doesNotMatch(text, /Q1_ \*2026\*/);
});

test("getActivePeriodBalance pagina gastos y no lanza si no hay periodo Current", async () => {
    process.env.NOTION_TOKEN = "secret";
    process.env.NOTION_GASTOS_DB_ID = "11111111111111111111111111111111";
    process.env.NOTION_PERIODOS_DB_ID = "22222222222222222222222222222222";
    process.env.NOTION_PERIODOS_SELECT_PROP = "Select";
    process.env.NOTION_ESTADO_DIAN_FORMAL = "Formalizado";

    const queries = [];
    class FakeClient {
        constructor() {
            this.databases = {
                retrieve: async ({ database_id }) => ({ data_sources: [{ id: `ds-${database_id}` }] }),
            };
            this.dataSources = {
                query: async (args) => {
                    queries.push(args);
                    if (String(args.data_source_id).includes("22222222")) {
                        return { results: [], has_more: false };
                    }
                    return { results: [], has_more: false };
                },
            };
        }
    }

    const { getActivePeriodBalance } = loadBalanceModules(FakeClient);
    const emptyPeriod = await getActivePeriodBalance();
    assert.deepEqual(emptyPeriod, { hasActivePeriod: false });

    queries.length = 0;
    class PeriodClient {
        constructor() {
            this.databases = {
                retrieve: async ({ database_id }) => ({ data_sources: [{ id: `ds-${database_id}` }] }),
            };
            this.dataSources = {
                query: async (args) => {
                    queries.push(args);
                    if (String(args.data_source_id).includes("22222222")) {
                        return {
                            results: [
                                {
                                    id: "periodo-1",
                                    properties: { Name: { type: "title", title: [{ plain_text: "Enero 2026" }] } },
                                },
                            ],
                            has_more: false,
                        };
                    }
                    if (!args.start_cursor) {
                        return {
                            results: [gastoPage({ amount: 100, category: "Mercado", dian: "Formalizado" })],
                            has_more: true,
                            next_cursor: "cursor-2",
                        };
                    }
                    return {
                        results: [gastoPage({ amount: 50, category: "Otros", dian: "Gasto Personal" })],
                        has_more: false,
                    };
                },
            };
        }
    }

    const loaded = loadBalanceModules(PeriodClient);
    const balance = await loaded.getActivePeriodBalance();
    assert.equal(balance.hasActivePeriod, true);
    assert.equal(balance.periodName, "Enero 2026");
    assert.equal(balance.count, 2);
    assert.equal(balance.totalAmount, 150);
    assert.equal(balance.dianFormalCount, 1);
    assert.equal(balance.dianPendingCount, 1);
    assert.equal(
        queries.some((q) => q.start_cursor === "cursor-2"),
        true
    );
    const gastoQuery = queries.find((q) => q.filter?.property === "DB_Periodos");
    assert.deepEqual(gastoQuery.filter.relation, { contains: "periodo-1" });
});
