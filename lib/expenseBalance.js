const { escapeTelegramMarkdown } = require("./categoryPriority");
const {
    getNotionClient,
    resolveDataSourceId,
    requireDbIdFromEnv,
    PROP_PERIODO_SELECT,
    PERIODO_CURRENT_VALUE,
    PROP_GASTO_MONTO,
    PROP_GASTO_CLASIFICACION,
    PROP_GASTO_ESTADO_DIAN,
    PROP_GASTO_PERIODO,
} = require("./notionService");
const { CLASIFICACION_FORMAL } = require("./expenseFilter");

const FALLBACK_CATEGORY = "Otros";
const FALLBACK_PERIOD_NAME = "Periodo activo";

/**
 * @param {object} page
 * @returns {string}
 */
function readPageTitle(page) {
    const props = page?.properties || {};
    for (const value of Object.values(props)) {
        if (value?.type === "title" || Array.isArray(value?.title)) {
            const title = (value.title || [])
                .map((item) => item?.plain_text || item?.text?.content || "")
                .join("")
                .trim();
            if (title) return title;
        }
    }
    return FALLBACK_PERIOD_NAME;
}

/**
 * @param {object} page
 * @returns {number|null}
 */
function readExpenseAmount(page) {
    const raw = page?.properties?.[PROP_GASTO_MONTO]?.number;
    const amount = Number(raw);
    return Number.isFinite(amount) ? amount : null;
}

/**
 * En DB_Gastos_Maestros la categoría operativa es `Clasificacion Fiscal`.
 * @param {object} page
 * @returns {string}
 */
function readExpenseCategory(page) {
    const props = page?.properties || {};
    const named =
        props.Categoria?.select?.name ||
        props["Categoría"]?.select?.name ||
        props[PROP_GASTO_CLASIFICACION]?.select?.name;
    const category = String(named || "").trim();
    return category || FALLBACK_CATEGORY;
}

/**
 * @param {object} page
 * @returns {string}
 */
function readExpenseDianStatus(page) {
    const prop = page?.properties?.[PROP_GASTO_ESTADO_DIAN];
    return String(prop?.status?.name || prop?.select?.name || "").trim();
}

/**
 * @param {object} page
 * @param {string} dianFormalLabel
 * @returns {boolean}
 */
function isFormalDianExpense(page, dianFormalLabel) {
    const status = readExpenseDianStatus(page);
    if (dianFormalLabel && status === dianFormalLabel) return true;
    if (!dianFormalLabel) {
        const classification = String(page?.properties?.[PROP_GASTO_CLASIFICACION]?.select?.name || "").trim();
        return classification === CLASIFICACION_FORMAL;
    }
    return false;
}

/**
 * Agrega páginas de gasto en un resumen de balance.
 * @param {object[]} pages
 * @param {{ dianFormalLabel?: string }} [opts]
 */
function aggregateExpensesBalance(pages, opts = {}) {
    const list = Array.isArray(pages) ? pages : [];
    const dianFormalLabel = String(opts.dianFormalLabel ?? process.env.NOTION_ESTADO_DIAN_FORMAL ?? "").trim();
    const byCategoryMap = new Map();
    let totalAmount = 0;
    let dianFormalCount = 0;

    for (const page of list) {
        const amount = readExpenseAmount(page);
        if (amount != null) totalAmount += amount;
        const category = readExpenseCategory(page);
        const current = byCategoryMap.get(category) || { category, amount: 0, count: 0 };
        current.count += 1;
        if (amount != null) current.amount += amount;
        byCategoryMap.set(category, current);
        if (isFormalDianExpense(page, dianFormalLabel)) dianFormalCount += 1;
    }

    const byCategory = [...byCategoryMap.values()]
        .map((row) => ({
            category: row.category,
            amount: row.amount,
            count: row.count,
            percentage: totalAmount > 0 ? Math.round((row.amount / totalAmount) * 100) : 0,
        }))
        .sort((a, b) => b.amount - a.amount || a.category.localeCompare(b.category, "es"));

    return {
        totalAmount,
        count: list.length,
        byCategory,
        dianFormalCount,
        dianPendingCount: list.length - dianFormalCount,
    };
}

/**
 * @param {number} amount
 * @returns {string}
 */
function formatCopBalance(amount) {
    const n = Number(amount);
    const safe = Number.isFinite(n) ? n : 0;
    const hasCents = Math.abs(safe % 1) > 0;
    return `$${new Intl.NumberFormat("es-CO", {
        minimumFractionDigits: 0,
        maximumFractionDigits: hasCents ? 2 : 0,
    }).format(safe)}`;
}

/**
 * @param {import("@notionhq/client").Client} notion
 * @param {string} dataSourceId
 * @param {object} [filter]
 * @returns {Promise<object[]>}
 */
async function queryAllDataSourcePages(notion, dataSourceId, filter) {
    const pages = [];
    let cursor;
    do {
        const response = await notion.dataSources.query({
            data_source_id: dataSourceId,
            ...(filter ? { filter } : {}),
            ...(cursor ? { start_cursor: cursor } : {}),
            page_size: 100,
        });
        pages.push(...(response?.results || []));
        cursor = response?.has_more ? response.next_cursor : undefined;
    } while (cursor);
    return pages;
}

/**
 * Consulta el periodo Current y agrega los gastos ligados.
 * Sin periodo activo: `{ hasActivePeriod: false }` (sin throw).
 */
async function getActivePeriodBalance() {
    const notion = getNotionClient();
    const periodosDbId = requireDbIdFromEnv("NOTION_PERIODOS_DB_ID");
    const gastosDbId = requireDbIdFromEnv("NOTION_GASTOS_DB_ID");
    const periodosDsId = await resolveDataSourceId(periodosDbId);
    const periodoPages = await queryAllDataSourcePages(notion, periodosDsId, {
        property: PROP_PERIODO_SELECT,
        select: { equals: PERIODO_CURRENT_VALUE },
    });
    const periodo = periodoPages[0];
    if (!periodo?.id) {
        return { hasActivePeriod: false };
    }

    const gastosDsId = await resolveDataSourceId(gastosDbId);
    const expensePages = await queryAllDataSourcePages(notion, gastosDsId, {
        property: PROP_GASTO_PERIODO,
        relation: { contains: periodo.id },
    });
    const aggregated = aggregateExpensesBalance(expensePages, {
        dianFormalLabel: process.env.NOTION_ESTADO_DIAN_FORMAL,
    });

    return {
        hasActivePeriod: true,
        periodId: periodo.id,
        periodName: readPageTitle(periodo),
        ...aggregated,
    };
}

/**
 * @param {object} balanceData
 * @returns {string}
 */
function formatBalanceTelegramMessage(balanceData) {
    if (!balanceData || balanceData.hasActivePeriod === false) {
        return "📊 No hay un periodo activo en DB_Periodos. Marca uno como Current y vuelve a pedir /balance.";
    }

    const periodName = escapeTelegramMarkdown(balanceData.periodName || FALLBACK_PERIOD_NAME);
    const count = Number(balanceData.count) || 0;
    if (count === 0) {
        return `📊 *Balance: ${periodName}*\n\nNo hay gastos registrados en este periodo.`;
    }

    const totalLabel = formatCopBalance(balanceData.totalAmount);
    const gastoWord = count === 1 ? "gasto" : "gastos";
    const lines = [
        `📊 *Balance: ${periodName}*`,
        `💰 *Total:* ${totalLabel} (${count} ${gastoWord})`,
        "",
        "*Por categoría:*",
    ];
    for (const row of balanceData.byCategory || []) {
        const category = escapeTelegramMarkdown(row.category || FALLBACK_CATEGORY);
        lines.push(`• ${category}: ${formatCopBalance(row.amount)} (${row.percentage}%)`);
    }
    lines.push("");
    lines.push(
        `🧾 *DIAN:* ${Number(balanceData.dianFormalCount) || 0} formales · ${Number(balanceData.dianPendingCount) || 0} pendientes/informales`
    );
    return lines.join("\n");
}

module.exports = {
    aggregateExpensesBalance,
    formatBalanceTelegramMessage,
    formatCopBalance,
    getActivePeriodBalance,
    readPageTitle,
    readExpenseCategory,
};
