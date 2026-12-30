const {
    getCategoryEmoji,
    sortTasksByCategoryPriority,
    escapeTelegramMarkdown,
} = require("./categoryPriority");

function getTodayCalendarEventsBogota() {
    return require("./googleCalendarMeeting").getTodayCalendarEventsBogota();
}

function getDailyTasks() {
    return require("./notionTaskPage").getDailyTasks();
}

const TODAY_TASK_PREVIEW_LIMIT = 8;

/**
 * Agenda de Calendar + pendientes de Notion. Si Calendar falla, igual devuelve tareas.
 * @returns {Promise<{ events: object[], tasks: object[], calendarError: boolean, notionError: boolean }>}
 */
async function getTodayOverview() {
    const [calendarResult, notionResult] = await Promise.allSettled([
        getTodayCalendarEventsBogota(),
        getDailyTasks(),
    ]);

    const calendarError = calendarResult.status === "rejected";
    const notionError = notionResult.status === "rejected";
    if (calendarError) {
        console.error("[hoy] Calendar:", calendarResult.reason?.message || calendarResult.reason);
    }
    if (notionError) {
        console.error("[hoy] Notion:", notionResult.reason?.message || notionResult.reason);
    }

    const events = calendarError ? [] : Array.isArray(calendarResult.value) ? calendarResult.value : [];
    const rawTasks = notionError ? [] : Array.isArray(notionResult.value?.tasks) ? notionResult.value.tasks : [];
    return {
        events,
        tasks: sortTasksByCategoryPriority(rawTasks),
        calendarError,
        notionError,
    };
}

/**
 * @param {{ events?: object[], tasks?: object[], calendarError?: boolean, notionError?: boolean }} data
 * @returns {string}
 */
function formatTodayOverviewMessage(data) {
    const events = Array.isArray(data?.events) ? data.events : [];
    const tasks = Array.isArray(data?.tasks) ? data.tasks : [];
    const lines = ["📅 *Agenda de hoy*"];

    if (data?.calendarError) {
        lines.push("No pude leer Calendar ahora. Te dejo los pendientes de Notion.");
    } else if (!events.length) {
        lines.push("Sin reuniones programadas");
    } else {
        for (const event of events) {
            const summary = escapeTelegramMarkdown(event.summary || "Sin título");
            const startLabel = escapeTelegramMarkdown(event.startLabel || "");
            lines.push(`• ${startLabel} · ${summary}`);
        }
    }

    lines.push("");
    lines.push("🎯 *Pendientes de hoy*");
    if (data?.notionError) {
        lines.push("No pude leer las tareas de Notion ahora.");
        return lines.join("\n");
    }
    if (!tasks.length) {
        lines.push("Sin pendientes para hoy");
        return lines.join("\n");
    }

    const preview = tasks.slice(0, TODAY_TASK_PREVIEW_LIMIT);
    preview.forEach((task, index) => {
        const emoji = getCategoryEmoji(task.area);
        const name = escapeTelegramMarkdown(task.name || "Sin título");
        lines.push(`${index + 1}. ${emoji} ${name}`);
    });
    const remaining = tasks.length - preview.length;
    if (remaining > 0) {
        lines.push(`...y ${remaining} más (/ld para ver todas)`);
    }
    return lines.join("\n");
}

module.exports = {
    TODAY_TASK_PREVIEW_LIMIT,
    getTodayOverview,
    formatTodayOverviewMessage,
};
