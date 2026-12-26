// MetaGen BD core logic: platforms, prompt building, Gemini call, CSV export.
// The user's Gemini API key is only ever used from the browser (localStorage)
// and sent directly to Google — never to this artifact's server.

export type PlatformId =
  | "general" | "adobestock" | "magnific" | "shutterstock"
  | "vecteezy" | "depositphotos" | "123rf" | "dreamstime";

export interface Platform {
  id: PlatformId;
  label: string;
  mark: string;
  color: string;
  maxKeywords: number;
  needsCategory: boolean;
  rules: string;
  csvNote: string;
}

export const PLATFORMS: Platform[] = [
  { id: "general", label: "General", mark: "◐", color: "#94a3b8", maxKeywords: 50, needsCategory: false,
    rules: "General stock metadata: clear descriptive title, one-sentence description, broad-to-specific keywords.",
    csvNote: "Filename, Title, Description, Keywords" },
  { id: "adobestock", label: "AdobeStock", mark: "St", color: "#a78bfa", maxKeywords: 50, needsCategory: true,
    rules: "Adobe Stock: title is a descriptive phrase (not a sentence, no period at end, max 200 characters). Keywords ordered by relevance, most important first, up to 50, no repeated words across keyword phrases where avoidable. Pick exactly one category from the Adobe Stock category list provided.",
    csvNote: "Filename, Title, Keywords, Category (number), Releases" },
  { id: "magnific", label: "Magnific", mark: "♛", color: "#facc15", maxKeywords: 50, needsCategory: false,
    rules: "Magnific / Freepik style: short searchable title focused on the main subject and use-case, keywords include style, format and concept terms buyers search for.",
    csvNote: "Filename, Title, Keywords" },
  { id: "shutterstock", label: "Shutterstock", mark: "◉", color: "#38bdf8", maxKeywords: 50, needsCategory: true,
    rules: "Shutterstock: description is a full descriptive sentence (this is the main searchable text, 5-200 characters ideally longer), keywords up to 50 ordered by relevance, pick 1-2 categories from the Shutterstock category list provided. No brand names, no editorial claims.",
    csvNote: "Filename, Description, Keywords, Categories" },
  { id: "vecteezy", label: "Vecteezy", mark: "◆", color: "#fb923c", maxKeywords: 50, needsCategory: false,
    rules: "Vecteezy: title states subject + style (e.g. flat vector illustration), description explains elements and possible uses, keywords cover subject, style, color and concept.",
    csvNote: "Filename, Title, Description, Keywords" },
  { id: "depositphotos", label: "Depositphotos", mark: "◇", color: "#60a5fa", maxKeywords: 50, needsCategory: true,
    rules: "Depositphotos: descriptive title, description with use-case, up to 50 keywords, one main category.",
    csvNote: "Filename, Title, Description, Keywords, Category" },
  { id: "123rf", label: "123RF", mark: "⬡", color: "#c084fc", maxKeywords: 50, needsCategory: true,
    rules: "123RF: clear title, description sentence, keywords ordered by relevance, one main category.",
    csvNote: "Filename, Title, Description, Keywords, Category" },
  { id: "dreamstime", label: "Dreamstime", mark: "○", color: "#4ade80", maxKeywords: 50, needsCategory: true,
    rules: "Dreamstime: descriptive title (no keyword stuffing), description, up to 50 keywords, one main category.",
    csvNote: "Filename, Title, Description, Keywords, Category" },
];

export const ADOBE_CATEGORIES = [
  "Animals", "Buildings and Architecture", "Business", "Drinks", "Environment",
  "States of Mind", "Food", "Graphic Resources", "Hobbies and Leisure", "Industry",
  "Landscapes", "Lifestyle", "People", "Plants and Flowers", "Culture and Religion",
  "Science", "Social Issues", "Sports", "Technology", "Transport", "Travel",
];

export const SHUTTERSTOCK_CATEGORIES = [
  "Abstract", "Animals/Wildlife", "Arts", "Backgrounds/Textures", "Beauty/Fashion",
  "Buildings/Landmarks", "Business/Finance", "Celebrities", "Education", "Food and Drink",
  "Healthcare/Medical", "Holidays", "Industrial", "Interiors", "Miscellaneous", "Nature",
  "Objects", "Parks/Outdoor", "People", "Religion", "Science", "Signs/Symbols", "Sports/Recreation",
  "Technology", "Transportation", "Vintage",
];

export interface ModelOption { id: string; label: string }

// Fallback list shown before an API key is saved. Once a key is saved/tested
// the dropdown is populated from the live models list for that exact key
// (fetchGeminiModels below), so the choices always match the user's account.
// Auto-selection is NOT a fixed list: scoreModel() below ranks whatever the
// live list contains by family + version, so future models (e.g. a
// gemini-4.2-flash-lite) are picked automatically with no code change.
// Flash-Lite ranks first because it is the fastest family for metadata
// (real-key test 2026-12-26: flash-lite answered in ~4s, 3.8-flash hung).
export const DEFAULT_MODEL_ID = "gemini-3.5-flash-lite";
export const MODELS: ModelOption[] = [
  { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite (default, fast, recommended)" },
  { id: "gemini-flash-lite-latest", label: "Gemini Flash-Lite Latest" },
  { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
  { id: "gemini-3.6-flash", label: "Gemini 3.6 Flash" },
  { id: "gemini-helium", label: "Gemini Helium" },
  { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen" },
  { id: "gemini-4-neon", label: "Gemini 4 Neon" },
  { id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
];

export function pickDefaultModel(models: ModelOption[]): ModelOption | null {
  return orderedAutoModels(models)[0] ?? null;
}

/**
 * Version-aware Auto Model score — no hardcoded model list, so models that
 * do not exist yet are ranked correctly the day Google releases them:
 *  - family first (fastest for metadata wins): flash-lite > flash >
 *    helium > hydrogen > neon > carbon > pro > anything else
 *  - within a family the higher version number wins
 *    (gemini-4.2-flash-lite beats gemini-3.5-flash-lite,
 *     gemini-5-flash beats gemini-3.8-flash)
 *  - "-latest" aliases score high within their family (they always point
 *    at Google's current release of that family)
 *  - preview / experimental builds are deprioritized below every stable
 *    model, however new (gemini-9-flash-lite-preview loses to a stable
 *    flash-lite), because they can be slow, limited or withdrawn
 */
export function scoreModel(id: string): number {
  const s = id.toLowerCase();
  let family: number;
  if (/flash-lite|flash_lite/.test(s)) family = 600;
  else if (/flash/.test(s)) family = 500;
  else if (/helium/.test(s)) family = 400;
  else if (/hydrogen/.test(s)) family = 390;
  else if (/neon/.test(s)) family = 380;
  else if (/carbon/.test(s)) family = 370;
  else if (/\blite\b|-lite/.test(s)) family = 350;
  else if (/pro/.test(s)) family = 300;
  else family = 100;

  // First version number in the id: gemini-3.5-… → 3.5, gemini-5-… → 5.
  // Capped so a far-future version can never jump a whole family tier.
  const versionMatch = s.match(/(\d+(?:\.\d+)?)/);
  const version = versionMatch ? Number(versionMatch[1]) : 0;
  let score = family + Math.min(version, 20) * 2;
  // A "-latest" alias always points at Google's current release of its
  // family, so it scores high within the family — level with today's
  // explicit flash-lite — while any future explicit version
  // (gemini-4.2-flash-lite) still outranks it.
  if (/-latest\b/.test(s)) score += 7;
  if (/preview|experimental|-exp\b|exp-|-beta\b/.test(s)) score -= 1000;
  return score;
}

/**
 * Auto Model candidate order, best first. Used for auto-selection and for
 * the fallback retry when the selected model is unavailable/rate-limited.
 */
export function orderedAutoModels(models: ModelOption[]): ModelOption[] {
  return [...models].sort(
    (a, b) => scoreModel(b.id) - scoreModel(a.id) || a.id.localeCompare(b.id),
  );
}

/** Fit (w,h) inside max×max keeping aspect ratio; never upscale. */
export function fitDimensions(w: number, h: number, max: number): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(w) || 1);
  const safeH = Math.max(1, Math.round(h) || 1);
  const scale = Math.min(1, max / Math.max(safeW, safeH));
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

/**
 * Run `worker` over `items` with at most `limit` in flight at once.
 * Workers pull the next index as they finish, so a slow file never blocks
 * the rest of the queue. Cancellation is the worker's job (it checks its
 * AbortSignal); this helper only bounds concurrency.
 */
/**
 * Files processed at the same time (user request: 10 at once). This is ONLY
 * the rolling parallel window — there is NO limit on the total number of
 * files. Add unlimited files; as each of the 10 finishes, the next queued
 * file starts automatically until the whole queue is done.
 */
export const MAX_PARALLEL_FILES = 10;

export async function runWithConcurrency<T>(
  items: T[], limit: number, worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  const lanes = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: lanes }, async () => {
    while (next < items.length) {
      const index = next++;
      const item = items[index] as T;
      await worker(item, index);
    }
  }));
}

export interface UnlimitedQueueResult {
  /** Files whose worker reported success. */
  ok: number;
  /** Files that were started and finished (success, failure or cancelled). */
  finished: number;
  /** Every file the queue knew about, including ones added while running. */
  total: number;
  /** Ids that were actually started (the rest never began, e.g. after Cancel). */
  attemptedIds: Set<string>;
}

/**
 * Unlimited rolling queue: at most `limit` workers run at once, but the
 * total number of items is NOT limited. `pending()` is re-read whenever a
 * slot frees, so items added while the queue is already running join the
 * queue and are processed too — the queue only ends when nothing is waiting
 * and nothing is in flight (or `aborted()` turns true). Call
 * `wakeSignal.current?.()` when new items arrive so they start immediately
 * instead of waiting for the next slot to free; a 500ms poll covers races.
 * Each item is attempted at most once per run, so failures never loop.
 */
export async function runUnlimitedQueue<T>(opts: {
  limit: number;
  pending: () => T[];
  keyOf: (item: T) => string;
  aborted: () => boolean;
  wakeSignal: { current: (() => void) | null };
  onQueued?: (item: T) => void;
  onProgress?: (finished: number, total: number) => void;
  worker: (item: T) => Promise<boolean>;
}): Promise<UnlimitedQueueResult> {
  const attemptedIds = new Set<string>();
  const seenQueued = new Set<string>();
  const running = new Set<Promise<void>>();
  let ok = 0;
  let finished = 0;
  let inFlight = 0;
  const waiting = () => opts.pending().filter((i) => !attemptedIds.has(opts.keyOf(i)));
  const syncProgress = () => opts.onProgress?.(finished, attemptedIds.size + waiting().length);

  for (;;) {
    if (opts.aborted()) break;
    const queue = waiting();
    for (const item of queue) {
      const id = opts.keyOf(item);
      if (!seenQueued.has(id)) {
        seenQueued.add(id);
        opts.onQueued?.(item);
      }
    }
    for (const item of queue) {
      if (inFlight >= opts.limit || opts.aborted()) break;
      attemptedIds.add(opts.keyOf(item));
      inFlight++;
      syncProgress();
      const task = (async () => {
        try {
          if (await opts.worker(item)) ok++;
        } finally {
          inFlight--;
          finished++;
          syncProgress();
          opts.wakeSignal.current?.();
        }
      })();
      running.add(task);
      void task.finally(() => running.delete(task));
    }
    syncProgress();
    if (inFlight === 0 && waiting().length === 0) break;
    // Wait until a file finishes or new files are added (wakeSignal);
    // the timeout fallback covers cancel/clear races.
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 500);
      opts.wakeSignal.current = () => { clearTimeout(t); resolve(); };
    });
    opts.wakeSignal.current = null;
  }

  const total = attemptedIds.size + waiting().length;
  await Promise.allSettled([...running]);
  opts.onProgress?.(finished, total);
  return { ok, finished, total, attemptedIds };
}

export const SETTINGS_VERSION = 2;

export interface Settings {
  settingsVersion: number;
  mode: "metadata" | "prompt";
  platform: PlatformId;
  model: string;
  autoModel: boolean;
  minTitle: number; maxTitle: number;
  minKeywords: number; maxKeywords: number;
  minDesc: number; maxDesc: number;
  backgroundRemove: boolean;
  singleWord: boolean;
  silhouette: boolean;
  customPromptOn: boolean; customPrompt: string;
  prohibitedOn: boolean; prohibited: string;
  promptType: string; promptStyle: string; promptLength: string; promptBg: string;
  promptCustom: string;
  exportFormat: "none" | "eps" | "ai";
  sidebarOpen: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  settingsVersion: SETTINGS_VERSION,
  mode: "metadata", platform: "adobestock", model: DEFAULT_MODEL_ID, autoModel: true,
  // Reference-site defaults the user asked for (2026-12-26).
  minTitle: 8, maxTitle: 22, minKeywords: 25, maxKeywords: 35, minDesc: 18, maxDesc: 32,
  backgroundRemove: false, singleWord: false, silhouette: false,
  customPromptOn: false, customPrompt: "",
  prohibitedOn: false, prohibited: "",
  promptType: "Text-to-Image", promptStyle: "Auto (match image)", promptLength: "Detailed",
  promptBg: "Original", promptCustom: "",
  exportFormat: "none", sidebarOpen: true,
};

// Merge saved prefs over defaults. When the saved settings predate the
// current SETTINGS_VERSION, the six metadata limits reset once to the new
// defaults (8/22 title, 25/35 keywords, 18/32 description) so an old saved
// value cannot override them; everything else the user saved is kept, and
// later changes persist normally under the new version.
export function migrateSettings(saved: Partial<Settings> | null): Settings {
  if (!saved) return { ...DEFAULT_SETTINGS };
  const base: Settings = { ...DEFAULT_SETTINGS, ...saved };
  if (saved.settingsVersion !== SETTINGS_VERSION) {
    base.minTitle = DEFAULT_SETTINGS.minTitle;
    base.maxTitle = DEFAULT_SETTINGS.maxTitle;
    base.minKeywords = DEFAULT_SETTINGS.minKeywords;
    base.maxKeywords = DEFAULT_SETTINGS.maxKeywords;
    base.minDesc = DEFAULT_SETTINGS.minDesc;
    base.maxDesc = DEFAULT_SETTINGS.maxDesc;
    base.settingsVersion = SETTINGS_VERSION;
  }
  // Never let a corrupted saved pair invert min/max.
  base.maxTitle = Math.max(base.minTitle, base.maxTitle);
  base.maxKeywords = Math.max(base.minKeywords, base.maxKeywords);
  base.maxDesc = Math.max(base.minDesc, base.maxDesc);
  return base;
}

export function platformById(id: PlatformId): Platform {
  return PLATFORMS.find((p) => p.id === id) ?? (PLATFORMS[0] as Platform);
}

export function wordCount(s: string): number {
  const t = s.trim();
  return t ? t.split(/\s+/).length : 0;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export interface GenResult {
  title: string; description: string; keywords: string[]; category: string;
  prompt: string; negativePrompt: string;
}

function categoryInstruction(p: Platform): string {
  if (p.id === "adobestock") return `Choose "category" as exactly one of: ${ADOBE_CATEGORIES.join("; ")}.`;
  if (p.id === "shutterstock") return `Choose "category" as one or two of: ${SHUTTERSTOCK_CATEGORIES.join("; ")} (comma separated if two).`;
  if (p.needsCategory) return `Choose "category" as one short main category name (e.g. Animals, Business, Food, Nature, Technology, Holidays, Graphic Resources).`;
  return `Set "category" to an empty string.`;
}

export function buildMetadataPrompt(s: Settings, fileName: string, kind: string, hasImage: boolean): string {
  const p = platformById(s.platform);
  const maxKw = Math.min(s.maxKeywords, p.maxKeywords);
  const lines: string[] = [
    `You are an expert stock-media metadata writer for ${p.label}.`,
    hasImage
      ? `Look at the attached ${kind} carefully: identify every main subject/element, style (photo, flat vector illustration, 3D render, sticker set, icon set...), colors, background, composition, mood and likely commercial uses.`
      : `No visual preview is available for this file. Infer the subject ONLY from the filename "${fileName}" and write honest, generic-but-relevant metadata. Do not invent specific details you cannot know.`,
    `Filename: ${fileName}`,
    `Platform rules: ${p.rules}`,
    `Write SEO metadata that real buyers would search for. Requirements:`,
    `- "title": between ${s.minTitle} and ${s.maxTitle} words. Descriptive, natural, no keyword stuffing, no ALL CAPS.`,
    `- "description": between ${s.minDesc} and ${s.maxDesc} words, one or two natural sentences.`,
    `- "keywords": between ${s.minKeywords} and ${maxKw} keywords, ordered most relevant first, lowercase, no duplicates, no hashtags. Mix subject, style, color, concept and use-case terms.`,
    s.singleWord
      ? `- Every keyword MUST be a single word only (no phrases, no spaces inside a keyword).`
      : `- Keywords may be single words or short 2-3 word phrases where buyers search that way.`,
    `- ${categoryInstruction(p)}`,
    `- Never mention brand names, trademarks, copyrighted characters by name, or the words "AI generated". Describe generic subjects instead.`,
    `- Do not mention the filename or file format in title/description.`,
  ];
  if (s.backgroundRemove) lines.push(`- The asset has / will have a transparent or removed background: reflect "transparent background", "isolated" wording in title/description and include keywords like transparent, isolated, cut out (single words if single-word mode is on).`);
  if (s.silhouette) lines.push(`- This is a silhouette asset: include "silhouette" in title and keywords and describe shapes accordingly.`);
  if (kind === "vector") lines.push(`- This is a vector asset: mention vector illustration style where accurate and include vector-related keywords.`);
  if (kind === "video") lines.push(`- This is a video clip (you see one frame): write title/description as a video clip and include motion/footage keywords only if clearly implied.`);
  if (s.prohibitedOn && s.prohibited.trim()) lines.push(`- PROHIBITED words — never use these anywhere: ${s.prohibited.trim()}`);
  if (s.customPromptOn && s.customPrompt.trim()) lines.push(`- Extra instruction from the contributor (follow it unless it conflicts with the rules above): ${s.customPrompt.trim()}`);
  lines.push(`Respond with ONLY a JSON object, no markdown fences: {"title":"...","description":"...","keywords":["...","..."],"category":"..."}`);
  return lines.join("\n");
}

export function buildPromptPrompt(s: Settings, fileName: string, hasImage: boolean): string {
  const lengthGuide = s.promptLength === "Short" ? "1-2 sentences, under 40 words"
    : s.promptLength === "Medium" ? "one paragraph, 40-90 words"
    : "a rich detailed paragraph, 90-180 words, covering subject, details, colors, lighting, composition, style, mood and quality tags";
  const typeGuide: Record<string, string> = {
    "Text-to-Image": "a general text-to-image prompt usable in any AI image generator",
    "Midjourney": "a Midjourney prompt ending with suitable parameters like --ar (match the image aspect) --style raw --v 6.1",
    "DALL·E": "a natural-language DALL·E / ChatGPT image prompt, descriptive and unambiguous",
    "Stable Diffusion": "a Stable Diffusion / SDXL prompt with comma-separated descriptive tags, plus a useful negative prompt",
    "Adobe Firefly": "an Adobe Firefly prompt, clear subject + style + composition wording, commercially safe",
    "Leonardo / Ideogram": "a Leonardo/Ideogram style prompt with subject, style, lighting and detail descriptors",
  };
  const lines = [
    `You are an expert AI image prompt engineer. ${hasImage ? "Analyze the attached image in detail" : `Infer from the filename "${fileName}" only`} and write ${typeGuide[s.promptType] ?? typeGuide["Text-to-Image"]} that would recreate a very similar image.`,
    `Prompt type: ${s.promptType}. Style: ${s.promptStyle}. Length: ${lengthGuide}. Background: ${s.promptBg}${s.promptBg === "Transparent" ? " (state transparent background / isolated on transparent background)" : s.promptBg === "White" ? " (state isolated on pure white background)" : ""}.`,
    `Describe: main subject(s) and count/layout if it is a set, art style, colors, outlines, shading, lighting, background, composition, mood. Do not name copyrighted characters or brands; describe them generically.`,
  ];
  if (s.promptCustom.trim()) lines.push(`Extra instruction: ${s.promptCustom.trim()}`);
  lines.push(`Respond with ONLY a JSON object, no markdown fences: {"prompt":"...","negativePrompt":"..."} — negativePrompt may be empty unless the prompt type benefits from one.`);
  return lines.join("\n");
}

export class GeminiError extends Error {
  status: number;
  apiMessage: string;
  /** Set when this is a 429 quota / rate-limit error (see parseQuotaError). */
  quota: QuotaInfo | null;
  constructor(message: string, status = 0, apiMessage = "", quota: QuotaInfo | null = null) {
    super(message);
    this.status = status;
    this.apiMessage = apiMessage;
    this.quota = quota;
  }
}

// ---------- API limit (429 RESOURCE_EXHAUSTED) ----------
// Gemini's free tier has per-minute AND per-day limits, and they need
// opposite advice: per-minute = wait seconds and resume automatically;
// per-day = wait for the midnight-Pacific reset or add a new API key
// (from a different project — keys in the same project share the limit).
// The 429 body says which one it is, in error.details (QuotaFailure
// violations with quotaId like "GenerateRequestsPerDayPerProjectPerModel-
// FreeTier", plus a RetryInfo retryDelay) and in the message text.
export type QuotaKind = "per-minute" | "per-day" | "unknown";

export interface QuotaInfo {
  kind: QuotaKind;
  /** Seconds Google asks us to wait (RetryInfo.retryDelay), if given. */
  retryDelaySec: number | null;
  quotaId: string;
  quotaMetric: string;
  model: string;
}

interface QuotaViolation {
  quotaMetric?: string;
  quotaId?: string;
  quotaDimensions?: Record<string, string>;
}
interface ErrorDetail {
  "@type"?: string;
  violations?: QuotaViolation[];
  retryDelay?: string;
}

export function parseRetryDelay(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = value.trim().match(/^(\d+(?:\.\d+)?)s$/);
  if (!m) return null;
  const sec = Number(m[1]);
  return Number.isFinite(sec) && sec > 0 ? sec : null;
}

/**
 * Classify a Gemini error body as a quota limit, or null when it is not
 * one. Per-day wins over per-minute when both appear (it is the limit
 * that actually blocks processing for hours).
 */
export function parseQuotaError(
  status: number,
  apiMessage: string,
  details?: unknown,
  errorStatus?: string,
): QuotaInfo | null {
  const isQuota = status === 429
    || /RESOURCE_EXHAUSTED/i.test(errorStatus ?? "")
    || /quota|rate limit|resource_exhausted/i.test(apiMessage ?? "");
  if (!isQuota || status === 400 || status === 403) return null;

  let quotaId = "";
  let quotaMetric = "";
  let model = "";
  let retryDelaySec: number | null = null;
  const list = Array.isArray(details) ? (details as ErrorDetail[]) : [];
  for (const d of list) {
    const delay = parseRetryDelay(d?.retryDelay);
    if (delay != null) retryDelaySec = delay;
    for (const v of d?.violations ?? []) {
      // Keep the most specific (per-day) violation for display/classify.
      const id = v?.quotaId ?? "";
      if (!quotaId || /perday/i.test(id)) {
        quotaId = id || quotaId;
        quotaMetric = v?.quotaMetric ?? quotaMetric;
        model = v?.quotaDimensions?.model ?? model;
      }
    }
  }
  const haystack = `${quotaId} ${quotaMetric} ${apiMessage ?? ""}`;
  let kind: QuotaKind = "unknown";
  if (/perday|per_day|per day|daily/i.test(haystack)) kind = "per-day";
  else if (/perminute|per_minute|per minute/i.test(haystack)) kind = "per-minute";
  if (!model) {
    const m = (apiMessage ?? "").match(/model:\s*([\w.-]+)/i);
    if (m?.[1]) model = m[1];
  }
  return { kind, retryDelaySec, quotaId, quotaMetric, model };
}

/** True when the failure is an API limit (429), whatever its kind. */
export function isQuotaError(e: unknown): e is GeminiError {
  return e instanceof GeminiError && e.quota != null;
}

const PACIFIC_TZ = "America/Los_Angeles";

function tzParts(date: Date, timeZone: string): Record<string, number> {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  const out: Record<string, number> = {};
  for (const p of parts) if (p.type !== "literal") out[p.type] = Number(p.value);
  return out;
}

/** Offset (ms) of `timeZone` from UTC at `date` (negative west of UTC). */
function tzOffsetMs(date: Date, timeZone: string): number {
  const p = tzParts(date, timeZone);
  const asUtc = Date.UTC(p.year ?? 1970, (p.month ?? 1) - 1, p.day ?? 1, p.hour ?? 0, p.minute ?? 0, p.second ?? 0);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** Calendar day in Pacific time, "YYYY-MM-DD" — the daily-limit day. */
export function pacificDayKey(date: Date = new Date()): string {
  const p = tzParts(date, PACIFIC_TZ);
  const mm = String(p.month ?? 1).padStart(2, "0");
  const dd = String(p.day ?? 1).padStart(2, "0");
  return `${p.year ?? 1970}-${mm}-${dd}`;
}

/**
 * Next midnight Pacific time — when Gemini's daily limit resets.
 * Handles PST/PDT automatically (14:00 in Dhaka in winter, 13:00 in
 * summer), including the DST transition days themselves.
 */
export function nextPacificMidnight(from: Date = new Date()): Date {
  const p = tzParts(from, PACIFIC_TZ);
  // Midnight at the start of the NEXT Pacific day, first as if it were UTC,
  // then corrected by the Pacific offset at that moment (iterated twice so
  // a DST change between now and then is accounted for).
  let target = Date.UTC(p.year ?? 1970, (p.month ?? 1) - 1, (p.day ?? 1) + 1, 0, 0, 0);
  for (let i = 0; i < 2; i++) {
    target = Date.UTC(p.year ?? 1970, (p.month ?? 1) - 1, (p.day ?? 1) + 1, 0, 0, 0)
      - tzOffsetMs(new Date(target), PACIFIC_TZ);
  }
  return new Date(target);
}

/** "2:00 PM" / "tomorrow 2:00 PM" style reset time in the viewer's zone. */
export function formatResetTime(reset: Date, now: Date = new Date()): string {
  const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(reset);
  const sameDay = reset.toDateString() === now.toDateString();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (sameDay) return `today at ${time}`;
  if (reset.toDateString() === tomorrow.toDateString()) return `tomorrow at ${time}`;
  const day = new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "short" }).format(reset);
  return `${day} at ${time}`;
}

/**
 * True when switching to another model could fix the failure: model not
 * found / not supported for this key, or quota / rate limit (429).
 * Invalid-key and permission errors are never retryable by switching models.
 */
export function isRetryableModelError(e: unknown): boolean {
  if (!(e instanceof GeminiError)) return false;
  if (e.apiMessage === "cancelled") return false;
  const m = `${e.apiMessage} ${e.message}`;
  if (/api key|api_key|permission|forbidden/i.test(m) && e.status !== 429) return false;
  if (e.status === 404 || e.status === 429) return true;
  return /not found|not supported|unsupported|does not exist|quota|rate limit|resource_exhausted|overloaded|unavailable|timeout|timed out/i.test(m);
}

/**
 * True when Gemini rejected the file's format itself (e.g. SVG/GIF/BMP,
 * which inline_data does not accept). The caller may then render the file
 * losslessly to PNG at native size and retry — originals are always tried
 * first, exactly as uploaded, with no compression or resizing.
 */
export function isUnsupportedMimeError(e: unknown): boolean {
  if (!(e instanceof GeminiError) || e.status !== 400) return false;
  return /mime|unsupported.*(image|format|type)|invalid.*(image|format)|image.*format/i
    .test(`${e.apiMessage} ${e.message}`);
}

function friendlyError(status: number, apiMessage: string, quota?: QuotaInfo | null): string {
  const m = apiMessage || "";
  if (status === 400 && /api key/i.test(m)) return "Invalid API key — please check your Gemini API key and try again.";
  if (status === 400 && /too large|payload|size|exceeds/i.test(m)) {
    return "This file is too large for Gemini (20 MB request limit). Files are sent in original quality without compression, so please use a smaller file for this one.";
  }
  if (status === 400 && /mime|unsupported|invalid.*image/i.test(m)) {
    return `Gemini does not accept this file format: ${m || "unsupported image type"}. JPG, PNG, WEBP or HEIC work best.`;
  }
  if (status === 403) return `Access denied (403): ${m || "key may be restricted or API not enabled."}`;
  if (status === 404) return `Model not found (404): ${m || "pick another model in API Key Settings."}`;
  if (status === 429 || quota) {
    if (quota?.kind === "per-day") return "Daily API limit reached (429) — wait for the daily reset (midnight Pacific time), or add a new API key from a different Google project.";
    if (quota?.kind === "per-minute") return "Per-minute API limit reached (429) — wait a moment and processing will resume automatically, or add a new API key.";
    return "API limit reached (429) — wait a moment and try again, or add a new API key.";
  }
  if (status >= 500) return `Google server error (${status}) — try again in a moment.`;
  return `Gemini error ${status}: ${m || "unknown error"}`;
}

/** Build a GeminiError from an API error body, parsing quota details. */
function geminiErrorFromBody(status: number, data: unknown): GeminiError {
  const err = (data as { error?: { message?: string; status?: string; details?: unknown } } | null)?.error;
  const msg = err?.message ?? "";
  const quota = parseQuotaError(status, msg, err?.details, err?.status);
  return new GeminiError(friendlyError(status, msg, quota), status, msg, quota);
}

/** Per-attempt cap: flash-lite answered in ~4s in the real-key test while
 *  gemini-3.8-flash hung past 120s, so 45s is generous for a healthy model
 *  and still lets Auto Model fall back quickly instead of feeling frozen. */
export const GEMINI_TIMEOUT_MS = 45_000;

export async function callGemini(
  apiKey: string, model: string, prompt: string,
  image: { base64: string; mimeType: string } | null,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
  const parts: unknown[] = [{ text: prompt }];
  if (image) parts.push({ inline_data: { mime_type: image.mimeType, data: image.base64 } });
  const timeoutMs = opts.timeoutMs ?? GEMINI_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (opts.signal?.aborted) controller.abort();
  else opts.signal?.addEventListener("abort", onExternalAbort, { once: true });
  let res: Response;
  try {
    res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: { temperature: 0.7, maxOutputTokens: 2048, responseMimeType: "application/json" },
      }),
    });
  } catch (e) {
    if (opts.signal?.aborted && !timedOut) {
      throw new GeminiError("Cancelled.", 0, "cancelled");
    }
    if (e instanceof DOMException && e.name === "AbortError") {
      throw new GeminiError(
        `Model ${model} timed out after ${Math.round(timeoutMs / 1000)} seconds — it did not respond in time.`,
        0, "timeout",
      );
    }
    throw new GeminiError("Network error — check your internet connection and try again.");
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onExternalAbort);
  }
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    throw geminiErrorFromBody(res.status, data);
  }
  const text = (data as { candidates?: { content?: { parts?: { text?: string }[] } }[] } | null)
    ?.candidates?.[0]?.content?.parts?.map((x) => x.text ?? "").join("") ?? "";
  if (!text.trim()) throw new GeminiError("Gemini returned an empty response — please try again (Retry).");
  return text;
}

// Models that cannot do image-understanding metadata generation.
const EXCLUDED_MODEL = /embedding|embed|tts|live|imagen|image-generation|-image\b|deep-research|audio|aqa|veo|lyria|chirp|robotics|computer-use|customtools|^gemma-|^lyria-|^antigravity-/i;

interface ApiModel {
  name?: string;
  displayName?: string;
  supportedGenerationMethods?: string[];
}

/**
 * Fetch the models actually available to this API key, browser-direct.
 * Filtered to generateContent-capable Gemini chat/vision models.
 */
export async function fetchGeminiModels(apiKey: string): Promise<ModelOption[]> {
  let res: Response;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    res = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000", {
      headers: { "x-goog-api-key": apiKey },
      signal: controller.signal,
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") {
      throw new GeminiError("Loading models timed out — check your internet connection and press Refresh Models.");
    }
    throw new GeminiError("Network error — check your internet connection.");
  } finally {
    clearTimeout(timer);
  }
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    throw geminiErrorFromBody(res.status, data);
  }
  const raw = (data as { models?: ApiModel[] } | null)?.models ?? [];
  const seen = new Set<string>();
  const models: ModelOption[] = [];
  for (const m of raw) {
    const id = (m.name ?? "").replace(/^models\//, "").trim();
    if (!id || seen.has(id)) continue;
    if (!id.startsWith("gemini")) continue;
    if (!(m.supportedGenerationMethods ?? []).includes("generateContent")) continue;
    if (EXCLUDED_MODEL.test(id)) continue;
    seen.add(id);
    const display = (m.displayName ?? "").trim();
    models.push({ id, label: display && display !== id ? `${display} (${id})` : id });
  }
  if (!models.length) {
    throw new GeminiError("No usable Gemini models were found for this API key. Please check the key in Google AI Studio.");
  }
  // Best Auto Model candidates first (version-aware score), so the dropdown
  // and auto-selection agree and future models surface at the top.
  return orderedAutoModels(models);
}

export function parseGenResult(raw: string, s: Settings): GenResult {
  let text = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = text.indexOf("{"); const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) text = text.slice(start, end + 1);
  let obj: Record<string, unknown> = {};
  try { obj = JSON.parse(text) as Record<string, unknown>; } catch { obj = {}; }

  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  let keywords: string[] = [];
  if (Array.isArray(obj.keywords)) keywords = obj.keywords.map((k) => String(k).trim().toLowerCase()).filter(Boolean);
  else if (typeof obj.keywords === "string") keywords = obj.keywords.split(",").map((k) => k.trim().toLowerCase()).filter(Boolean);

  if (s.singleWord) keywords = keywords.flatMap((k) => k.split(/\s+/)).filter(Boolean);
  const banned = s.prohibitedOn
    ? s.prohibited.split(",").map((w) => w.trim().toLowerCase()).filter(Boolean) : [];
  if (banned.length) keywords = keywords.filter((k) => !banned.some((b) => k.includes(b)));
  keywords = [...new Set(keywords)].slice(0, Math.min(s.maxKeywords, platformById(s.platform).maxKeywords));

  const trimWords = (t: string, max: number) => {
    const w = t.split(/\s+/).filter(Boolean);
    return w.length > max ? w.slice(0, max).join(" ") : t;
  };
  let title = trimWords(str(obj.title), s.maxTitle);
  let description = trimWords(str(obj.description), s.maxDesc);
  if (banned.length) {
    for (const b of banned) {
      const re = new RegExp(b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
      title = title.replace(re, "").replace(/\s+/g, " ").trim();
      description = description.replace(re, "").replace(/\s+/g, " ").trim();
    }
  }
  return {
    title, description, keywords,
    category: str(obj.category),
    prompt: str(obj.prompt), negativePrompt: str(obj.negativePrompt),
  };
}

// ---------- Export ----------
export interface ExportItem {
  fileName: string; title: string; description: string;
  keywords: string; category: string; prompt: string; negativePrompt: string;
}

/**
 * The filename written into the CSV/TXT for an uploaded file.
 *
 * Stock sites attach metadata to an uploaded asset by matching the CSV
 * Filename against the asset's filename, so this name must be the EXACT
 * original basename of the file the metadata was generated from — case,
 * spaces, hyphens, underscores, numbers and dots inside the basename are
 * all preserved (never slugified, lowercased, trimmed or renamed). Only
 * the extension is determined by the Format selector:
 *   none -> original name untouched ("Halloween Stickers_01.jpg")
 *   eps  -> same basename + ".eps"  ("Halloween Stickers_01.eps")
 *   ai   -> same basename + ".ai"   ("Halloween Stickers_01.ai")
 * so generating metadata from a JPG preview and selecting EPS makes the
 * CSV filename match the vector file of the same basename exactly.
 * Only the LAST extension is replaced ("My.File.v2.JPG" -> "My.File.v2.eps").
 */
export function exportFileName(name: string, format: Settings["exportFormat"]): string {
  if (format === "none") return name;
  const dot = name.lastIndexOf(".");
  // No extension, a leading-dot name (".hidden") or a trailing dot
  // ("file."): the whole name is the basename — keep it and append.
  const base = dot > 0 ? name.slice(0, dot) : name.replace(/\.$/, "");
  return `${base}.${format}`;
}

/**
 * Export filenames that more than one file in the batch would produce
 * under the current Format. Stock sites match metadata by filename, so
 * duplicates clash (e.g. "cat.jpg" + "cat.png" both exporting as
 * "cat.eps", or the same name added twice). Compared case-insensitively
 * because common filesystems treat "Cat.eps" and "cat.eps" as one file.
 * Returns each duplicated name once, in first-seen order/casing.
 */
export function duplicateExportNames(
  fileNames: string[], format: Settings["exportFormat"],
): string[] {
  const seen = new Map<string, { display: string; count: number }>();
  for (const name of fileNames) {
    const exported = exportFileName(name, format);
    const key = exported.toLowerCase();
    const entry = seen.get(key);
    if (entry) entry.count += 1;
    else seen.set(key, { display: exported, count: 1 });
  }
  return [...seen.values()].filter((e) => e.count > 1).map((e) => e.display);
}

function csvCell(v: string): string {
  return /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function buildCsv(items: ExportItem[], s: Settings): string {
  const rows: string[][] = [];
  if (s.mode === "prompt") {
    rows.push(["Filename", "Prompt", "Negative Prompt"]);
    for (const it of items) rows.push([exportFileName(it.fileName, s.exportFormat), it.prompt, it.negativePrompt]);
    return rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
  }
  const p = s.platform;
  if (p === "adobestock") {
    rows.push(["Filename", "Title", "Keywords", "Category", "Releases"]);
    for (const it of items) {
      const idx = ADOBE_CATEGORIES.indexOf(it.category);
      rows.push([exportFileName(it.fileName, s.exportFormat), it.title, it.keywords, idx >= 0 ? String(idx + 1) : it.category, ""]);
    }
  } else if (p === "shutterstock") {
    rows.push(["Filename", "Description", "Keywords", "Categories"]);
    for (const it of items) rows.push([exportFileName(it.fileName, s.exportFormat), it.description || it.title, it.keywords, it.category]);
  } else if (p === "magnific") {
    rows.push(["Filename", "Title", "Keywords"]);
    for (const it of items) rows.push([exportFileName(it.fileName, s.exportFormat), it.title, it.keywords]);
  } else if (p === "general" || p === "vecteezy") {
    rows.push(["Filename", "Title", "Description", "Keywords"]);
    for (const it of items) rows.push([exportFileName(it.fileName, s.exportFormat), it.title, it.description, it.keywords]);
  } else {
    rows.push(["Filename", "Title", "Description", "Keywords", "Category"]);
    for (const it of items) rows.push([exportFileName(it.fileName, s.exportFormat), it.title, it.description, it.keywords, it.category]);
  }
  return "﻿" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n");
}

export function buildTxt(items: ExportItem[], s: Settings): string {
  return items.map((it) => {
    const name = exportFileName(it.fileName, s.exportFormat);
    if (s.mode === "prompt") {
      return `File: ${name}\nPrompt: ${it.prompt}${it.negativePrompt ? `\nNegative Prompt: ${it.negativePrompt}` : ""}`;
    }
    return `File: ${name}\nTitle: ${it.title}\nDescription: ${it.description}\nKeywords: ${it.keywords}${it.category ? `\nCategory: ${it.category}` : ""}`;
  }).join("\n\n---\n\n");
}

export function downloadText(filename: string, text: string, mime: string): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fallback */ }
  try {
    const ta = document.createElement("textarea");
    ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand("copy");
    ta.remove(); return ok;
  } catch { return false; }
}
