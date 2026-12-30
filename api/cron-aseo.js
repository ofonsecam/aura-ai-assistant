/**
 * Recordatorios proactivos de aseo pendiente (Vercel Cron).
 * Schedule UTC en vercel.json: `30 15,20 * * 1-5`
 * → Bogotá (UTC−5), lun–vie: 10:30 y 15:30.
 * Silencio total si no hay pendientes.
 */
const { getPendingCleaningForToday } = require("../src/modules/cleaning/cleaningNotion");
const {
    buildCleaningPendingMessage,
    buildCleaningPendingKeyboard,
} = require("../src/modules/cleaning/cleaningTelegramMenu");
const { verifyCronAuthorization } = require("../lib/cronAuth");

function resolveTelegramChatId() {
    return String(process.env.MY_TELEGRAM_CHAT_ID || process.env.TELEGRAM_CHAT_ID || "").trim();
}

/**
 * @param {string} token
 * @param {Record<string, unknown>} payload
 * @returns {Promise<{ ok: boolean, description?: string, status: number }>}
 */
async function sendTelegramMessage(token, payload) {
    const post = async (body) => {
        const telegramRes = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
        const telegramData = await telegramRes.json().catch(() => ({}));
        return { telegramRes, telegramData };
    };

    const first = await post(payload);
    if (first.telegramRes.ok && first.telegramData?.ok !== false) {
        return { ok: true, status: first.telegramRes.status };
    }

    const description = first.telegramData?.description || String(first.telegramRes.status);
    if (payload.parse_mode) {
        const retryBody = { ...payload };
        delete retryBody.parse_mode;
        const retry = await post(retryBody);
        if (retry.telegramRes.ok && retry.telegramData?.ok !== false) {
            return { ok: true, status: retry.telegramRes.status, description: `markdown_retry: ${description}` };
        }
        return {
            ok: false,
            status: retry.telegramRes.status,
            description: retry.telegramData?.description || String(retry.telegramRes.status),
        };
    }

    return { ok: false, status: first.telegramRes.status, description };
}

async function handler(req, res) {
    const auth = verifyCronAuthorization(req);
    if (!auth.ok) {
        console.log("[cron-aseo] skipped", {
            reason: "unauthorized",
            status: auth.status,
            error: auth.error,
        });
        return res.status(auth.status).json({ error: auth.error });
    }

    const token = String(process.env.TELEGRAM_BOT_TOKEN || "").trim();
    const chatId = resolveTelegramChatId();

    if (!token || !chatId) {
        console.log("[cron-aseo] skipped", {
            reason: "missing_telegram_env",
            hasToken: Boolean(token),
            hasChatId: Boolean(chatId),
        });
        return res.status(500).json({
            error: "Faltan TELEGRAM_BOT_TOKEN o MY_TELEGRAM_CHAT_ID/TELEGRAM_CHAT_ID.",
        });
    }

    try {
        const result = await getPendingCleaningForToday();
        if (!result.ok) {
            console.log("[cron-aseo] skipped", {
                reason: "notion_error",
                message: result.message,
            });
            console.error("Cron Aseo:", result.message);
            return res.status(500).json({ error: result.message });
        }

        const pendingCount = Array.isArray(result.pending) ? result.pending.length : 0;
        console.log("[cron-aseo] pending", {
            pendingCount,
            dayPrefix: result.dayPrefix || null,
            pageId: result.pageId || null,
            allDone: Boolean(result.allDone),
        });

        if (result.allDone || pendingCount === 0) {
            console.log("[cron-aseo] skipped", {
                reason: "all_done",
                pendingCount: 0,
                dayPrefix: result.dayPrefix || null,
            });
            return res.status(200).json({ success: true, skipped: true, reason: "all_done" });
        }

        const text = buildCleaningPendingMessage(result.pending, {
            cron: true,
            dayPrefix: result.dayPrefix,
        });
        const keyboard = buildCleaningPendingKeyboard(result.pending, result.sortedFilteredNames);

        const telegram = await sendTelegramMessage(token, {
            chat_id: chatId,
            text,
            parse_mode: "Markdown",
            reply_markup: keyboard,
        });

        console.log("[cron-aseo] telegram", {
            ok: telegram.ok,
            status: telegram.status,
            description: telegram.description || null,
            pendingCount,
            chatIdSource: process.env.MY_TELEGRAM_CHAT_ID ? "MY_TELEGRAM_CHAT_ID" : "TELEGRAM_CHAT_ID",
        });

        if (!telegram.ok) {
            return res.status(502).json({
                error: `Telegram sendMessage error: ${telegram.description || telegram.status}`,
                pendingCount,
            });
        }

        return res.status(200).json({
            success: true,
            pendingCount,
            dayPrefix: result.dayPrefix,
        });
    } catch (error) {
        console.error("Cron Aseo Error:", error);
        console.log("[cron-aseo] skipped", {
            reason: "exception",
            message: error?.message || String(error),
        });
        return res.status(500).json({ error: error.message });
    }
}

module.exports = handler;
