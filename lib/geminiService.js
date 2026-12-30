const { GoogleGenerativeAI } = require("@google/generative-ai");
const { CATEGORY_PRIORITY_CONFIG, resolveCanonicalCategory } = require("./categoryPriority");

/**
 * Flash vigente en la Gemini API.
 * `gemini-1.5-flash` fue apagado; el resto de Aura ya llama a este modelo.
 */
const INVOICE_MODEL = "gemini-2.5-flash";
const VOICE_INTENTS = Object.freeze(["task", "calendar", "inbox"]);
const VOICE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const VOICE_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Por debajo de maxDuration (60s) en vercel.json, para que la función alcance a responder. */
const GEMINI_TIMEOUT_MS = 50000;

const INVOICE_PROMPT =
    'Eres un auditor fiscal. Analiza la imagen de esta factura y extrae exclusivamente el NIT (o número de identificación) y la Razón Social (nombre del comercio). Responde ÚNICAMENTE con un objeto JSON válido con la siguiente estructura exacta: {"nit": "valor", "razonSocial": "valor"}. Si un dato no existe o no es legible, asigna null al valor. No devuelvas texto adicional ni markdown.';

/**
 * @param {unknown} value
 * @returns {string|null}
 */
function normalizeFiscalValue(value) {
    if (value == null) return null;
    const text = String(value).trim();
    if (!text || text.toLowerCase() === "null") return null;
    return text;
}

function readFiscalField(parsed, names) {
    const norm = (value) =>
        String(value)
            .toLowerCase()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[^a-z0-9]/g, "");
    const wanted = new Set(names.map(norm));
    for (const [key, value] of Object.entries(parsed)) {
        if (wanted.has(norm(key))) return value;
    }
    return null;
}

/**
 * Primer objeto JSON balanceado. Sirve cuando Gemini deja texto alrededor del JSON.
 * @param {string} text
 * @returns {string|null}
 */
function extractBalancedJsonObject(text) {
    const start = text.indexOf("{");
    if (start < 0) return null;
    let depth = 0;
    let inString = false;
    let escape = false;
    for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (escape) escape = false;
            else if (ch === "\\") escape = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') inString = true;
        else if (ch === "{") depth += 1;
        else if (ch === "}") {
            depth -= 1;
            if (depth === 0) return text.slice(start, i + 1);
        }
    }
    return null;
}

/**
 * @param {string} raw
 * @returns {{ nit: string|null, razonSocial: string|null }}
 */
function parseInvoiceJson(raw) {
    const rawText = String(raw || "");
    const cleanText = rawText.replace(/```json/gi, "").replace(/```/g, "").trim();
    if (!cleanText) throw new Error("Gemini devolvió una respuesta vacía.");

    let parsed;
    try {
        parsed = JSON.parse(cleanText);
    } catch {
        const objectText = extractBalancedJsonObject(cleanText);
        if (!objectText) {
            throw new Error(`Gemini devolvió un JSON inválido: ${cleanText.slice(0, 400)}`);
        }
        try {
            parsed = JSON.parse(objectText);
        } catch {
            throw new Error(`Gemini devolvió un JSON inválido: ${cleanText.slice(0, 400)}`);
        }
    }

    if (typeof parsed === "string") {
        try {
            parsed = JSON.parse(parsed);
        } catch {
            throw new Error(`Gemini devolvió un JSON inválido: ${cleanText.slice(0, 400)}`);
        }
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(`Gemini devolvió un JSON con forma inesperada: ${cleanText.slice(0, 400)}`);
    }

    return {
        nit: normalizeFiscalValue(readFiscalField(parsed, ["nit", "nitCedula", "cedula", "identificacion"])),
        razonSocial: normalizeFiscalValue(
            readFiscalField(parsed, ["razonSocial", "razon", "nombreComercio", "comercio"])
        ),
    };
}

/**
 * Extrae NIT y razón social de una factura (imagen o PDF).
 * @param {Buffer} fileBuffer
 * @param {string} mimeType
 * @returns {Promise<{ nit: string|null, razonSocial: string|null }>}
 */
async function extractInvoiceData(fileBuffer, mimeType) {
    const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) throw new Error("Falta GEMINI_API_KEY.");
    if (!Buffer.isBuffer(fileBuffer) || fileBuffer.length === 0) {
        throw new Error("El buffer de la factura está vacío.");
    }

    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel(
        {
            model: INVOICE_MODEL,
            generationConfig: { temperature: 0 },
        },
        { apiVersion: "v1", timeout: GEMINI_TIMEOUT_MS }
    );

    const imagePart = {
        inlineData: {
            mimeType: mimeType || "image/jpeg",
            data: fileBuffer.toString("base64"),
        },
    };
    const result = await model.generateContent([INVOICE_PROMPT, imagePart]);
    const rawText = result.response.text();
    const cleanText = rawText.replace(/```json/gi, "").replace(/```/g, "").trim();
    const extractedData = parseInvoiceJson(cleanText);
    if (extractedData.nit == null && extractedData.razonSocial == null) {
        console.error("[gasto] Gemini respondió sin NIT ni razón social. Texto:", cleanText.slice(0, 400));
    }
    return extractedData;
}

/**
 * Prompt exacto del Generador de Detalles para Yulian.
 * @param {boolean} esAutomatico
 * @returns {string}
 */
function buildDetallePrompt(esAutomatico) {
    const contexto = esAutomatico
        ? "Es un recordatorio semanal automático."
        : "Me pidieron una idea de detalle ahora mismo.";
    return `Actúa como un asesor creativo. ${contexto} Dame 1 sola idea de un detalle romántico, rápido (menos de 15 minutos) y de muy bajo costo que le puedo hacer a mi esposa Yulian hoy mismo en casa. Contexto: Tenemos un bebé de meses y poco tiempo libre. Ejemplos válidos: dejarle una nota en el espejo, prepararle un snack rápido, un masaje de 5 minutos. Responde directamente con la instrucción de lo que debo hacer, sin saludos y en un tono casual.`;
}

/**
 * Genera una idea de detalle romántico, rápido y de bajo costo.
 * @param {boolean} esAutomatico true = recordatorio semanal del cron; false = comando /detalle
 * @returns {Promise<string>}
 */
async function generarIdeaDetalle(esAutomatico) {
    const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) throw new Error("Falta GEMINI_API_KEY.");

    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel(
        {
            model: INVOICE_MODEL,
            generationConfig: { temperature: 0.9 },
        },
        { apiVersion: "v1", timeout: GEMINI_TIMEOUT_MS }
    );

    const result = await model.generateContent(buildDetallePrompt(Boolean(esAutomatico)));
    const idea = String(result?.response?.text() || "").trim();
    if (!idea) throw new Error("Gemini devolvió una idea de detalle vacía.");
    return idea;
}

/**
 * @param {string} nowBogotaIso
 * @returns {string}
 */
function buildVoiceNotePrompt(nowBogotaIso) {
    const areas = Object.keys(CATEGORY_PRIORITY_CONFIG).join(", ");
    return `Eres el clasificador de notas de voz de Aura AI. Escucha el audio y responde ÚNICAMENTE un objeto JSON válido.

Fecha y hora actual en America/Bogota (ISO): ${nowBogotaIso}
Usa esa referencia para resolver fechas relativas como "mañana", "el jueves a las 10 am" o "hoy en la tarde".

Clasifica el audio en exactamente una intención:
- "task": pendiente, recordatorio o acción por hacer.
- "calendar": reunión, cita o evento con fecha y hora específica.
- "inbox": idea suelta, nota rápida o pensamiento sin acción inmediata.

Asigna "area" eligiendo estrictamente una de estas 9 categorías canónicas: ${areas}. Si no hay evidencia clara, usa "Personales".

Estructura JSON obligatoria:
{
  "intent": "task | calendar | inbox",
  "transcript": "transcripción breve en español",
  "title": "título limpio y accionable",
  "area": "Matrimonio | Martin | Yulis | Personales | Iglesia | Proyecto | Tareas_u | Universidad | Trabajo",
  "date": "YYYY-MM-DD o null",
  "startTime": "HH:mm (24h) o null",
  "durationMinutes": 30
}

Reglas:
- "date" y "startTime" van en null si no se dijeron o no se pueden inferir con certeza.
- "durationMinutes" es un entero; si no se menciona, usa 30.
- No agregues markdown ni texto fuera del JSON.`;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalizeVoiceArea(value) {
    const resolved = resolveCanonicalCategory(value);
    if (resolved && CATEGORY_PRIORITY_CONFIG[resolved]) return resolved;
    return "Personales";
}

/**
 * @param {unknown} raw
 * @returns {string|null}
 */
function normalizeVoiceDate(raw) {
    if (raw == null) return null;
    const text = String(raw).trim();
    if (!text || text.toLowerCase() === "null") return null;
    return VOICE_DATE_RE.test(text) ? text : null;
}

/**
 * @param {unknown} raw
 * @returns {string|null}
 */
function normalizeVoiceStartTime(raw) {
    if (raw == null) return null;
    const text = String(raw).trim();
    if (!text || text.toLowerCase() === "null") return null;
    const match = text.match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return null;
    const padded = `${String(Number(match[1])).padStart(2, "0")}:${match[2]}`;
    return VOICE_TIME_RE.test(padded) ? padded : null;
}

/**
 * @param {unknown} raw
 * @returns {number}
 */
function normalizeVoiceDurationMinutes(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 30;
    return Math.min(Math.round(n), 12 * 60);
}

/**
 * @param {object} parsed
 * @returns {{ intent: string, transcript: string, title: string, area: string, date: string|null, startTime: string|null, durationMinutes: number }}
 */
function normalizeVoiceAnalysis(parsed) {
    const intentRaw = String(parsed?.intent || "")
        .trim()
        .toLowerCase();
    const intent = VOICE_INTENTS.includes(intentRaw) ? intentRaw : "inbox";
    const transcript = String(parsed?.transcript || "").trim();
    const title = String(parsed?.title || transcript || "Nota de voz").trim() || "Nota de voz";
    return {
        intent,
        transcript,
        title,
        area: normalizeVoiceArea(parsed?.area),
        date: normalizeVoiceDate(parsed?.date),
        startTime: normalizeVoiceStartTime(parsed?.startTime),
        durationMinutes: normalizeVoiceDurationMinutes(parsed?.durationMinutes),
    };
}

/**
 * Clasifica una nota de voz de Telegram con Gemini 2.5 Flash multimodal.
 * El audio viaja en memoria como Base64; no se escribe a disco.
 * @param {{ base64Audio: string, mimeType?: string, nowBogotaIso: string }} input
 */
async function analyzeTelegramVoiceNote({ base64Audio, mimeType = "audio/ogg", nowBogotaIso }) {
    const apiKey = String(process.env.GEMINI_API_KEY || "").trim();
    if (!apiKey) throw new Error("Falta GEMINI_API_KEY.");
    const audio = String(base64Audio || "").trim();
    if (!audio) throw new Error("El audio de la nota de voz está vacío.");
    const referenceIso = String(nowBogotaIso || "").trim();
    if (!referenceIso) throw new Error("Falta nowBogotaIso para interpretar la nota de voz.");

    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel(
        {
            model: INVOICE_MODEL,
            generationConfig: { temperature: 0, responseMimeType: "application/json" },
        },
        { apiVersion: "v1", timeout: GEMINI_TIMEOUT_MS }
    );

    const prompt = buildVoiceNotePrompt(referenceIso);
    const audioPart = {
        inlineData: {
            mimeType: mimeType || "audio/ogg",
            data: audio,
        },
    };
    const result = await model.generateContent([prompt, audioPart]);
    const rawText = String(result?.response?.text() || "").trim();
    const cleanText = rawText.replace(/```json/gi, "").replace(/```/g, "").trim();
    if (!cleanText) throw new Error("Gemini devolvió una respuesta vacía para la nota de voz.");

    let parsed;
    try {
        parsed = JSON.parse(cleanText);
    } catch {
        const objectText = extractBalancedJsonObject(cleanText);
        if (!objectText) {
            throw new Error(`Gemini devolvió un JSON inválido para la nota de voz: ${cleanText.slice(0, 400)}`);
        }
        parsed = JSON.parse(objectText);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Gemini devolvió un JSON con forma inesperada para la nota de voz.");
    }
    return normalizeVoiceAnalysis(parsed);
}

module.exports = {
    INVOICE_MODEL,
    extractInvoiceData,
    buildDetallePrompt,
    generarIdeaDetalle,
    buildVoiceNotePrompt,
    analyzeTelegramVoiceNote,
};
