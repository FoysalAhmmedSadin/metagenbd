import { memo, useCallback, useEffect, useRef, useState, type ClipboardEvent as ReactClipboardEvent, type CSSProperties, type ReactNode } from "react";
import { SafeAreaTopScrim } from "@hatch/space-sdk/client";
import {
  ADOBE_CATEGORIES, DEFAULT_MODEL_ID, DEFAULT_SETTINGS, GeminiError, MAX_PARALLEL_FILES, MODELS, PLATFORMS, SHUTTERSTOCK_CATEGORIES,
  buildCsv, buildMetadataPrompt, buildPromptPrompt, buildTxt, callGemini, copyText,
  downloadText, duplicateExportNames, exportFileName, fetchGeminiModels, fitDimensions, formatResetTime, formatSize, isQuotaError, isRetryableModelError, isUnsupportedMimeError, migrateSettings, nextPacificMidnight, orderedAutoModels, pacificDayKey,
  parseGenResult, pickDefaultModel, platformById, runUnlimitedQueue, runWithConcurrency, wordCount,
  type ModelOption, type Platform, type PlatformId, type QuotaInfo, type Settings, type UnlimitedQueueResult,
} from "./lib";

type Kind = "image" | "vector" | "video";
type Status = "ready" | "queued" | "processing" | "done" | "failed" | "cancelled";

interface Item {
  id: string; fileName: string; size: number; kind: Kind;
  previewUrl: string | null; base64: string | null; mimeType: string;
  noPreview: boolean; status: Status; error: string;
  title: string; description: string; keywords: string; category: string;
  prompt: string; negativePrompt: string;
  startedAt: number | null; durationMs: number | null;
}

interface Toast { id: number; text: string; kind: "ok" | "err" | "info" }

const PREFS_KEY = "metagen_bd_prefs_v1";
const API_KEY_KEY = "metagen_bd_gemini_key";
const MODELS_CACHE_KEY = "metagen_bd_models_cache_v1";
const USAGE_KEY = "metagen_bd_usage_v1";
const RATE_LIMIT_URL = "https://aistudio.google.com/rate-limit";
const MODELS_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // refresh weekly
const MAX_PARALLEL = MAX_PARALLEL_FILES; // rolling window: 10 at once, unlimited total

interface ModelsCache { models: ModelOption[]; updatedAt: number; keyTag: string }

// Local usage counter (this browser only): files processed + Gemini
// requests today. "Today" follows the Pacific day, because that is when
// Google's daily limit resets — the counter resets at the same moment.
interface Usage { dayKey: string; files: number; requests: number }

function loadUsage(): Usage {
  const today = pacificDayKey();
  try {
    const raw = localStorage.getItem(USAGE_KEY);
    if (raw) {
      const saved = JSON.parse(raw) as Usage;
      if (saved.dayKey === today) {
        return { dayKey: today, files: Math.max(0, saved.files | 0), requests: Math.max(0, saved.requests | 0) };
      }
    }
  } catch { /* start fresh */ }
  return { dayKey: today, files: 0, requests: 0 };
}

// API limit indicator state: processing is PAUSED (files stay Queued, not
// Failed) until resumeAt (per-minute countdown / daily reset), the user
// presses Resume Now, a new API key is saved, or Cancel stops everything.
interface LimitState {
  kind: QuotaInfo["kind"];
  resumeAt: number;
  model: string;
}

// ---- API key persistence (browser-only, never server-side) ----
// Primary: localStorage (synchronous, restored instantly on reopen).
// Backup mirror: IndexedDB, in case localStorage is blocked/cleared while
// IndexedDB survives. Both live in this browser profile only; inside an
// embedded frame they are partitioned to this site's origin, which is the
// most persistent client storage available here. Every write is verified
// by reading it back, so a blocked store is reported, never silent.
function localStorageWorks(): boolean {
  try {
    const probe = "metagen_bd_storage_probe";
    localStorage.setItem(probe, "1");
    const ok = localStorage.getItem(probe) === "1";
    localStorage.removeItem(probe);
    return ok;
  } catch { return false; }
}
function readKeyLocal(): string {
  try { return localStorage.getItem(API_KEY_KEY) ?? ""; } catch { return ""; }
}
function writeKeyLocal(key: string): boolean {
  try {
    localStorage.setItem(API_KEY_KEY, key);
    return localStorage.getItem(API_KEY_KEY) === key;
  } catch { return false; }
}
function idbKeyStore(mode: IDBTransactionMode): Promise<IDBObjectStore | null> {
  return new Promise((resolve) => {
    try {
      if (!("indexedDB" in window)) { resolve(null); return; }
      const open = indexedDB.open("metagen-bd", 1);
      open.onupgradeneeded = () => { open.result.createObjectStore("kv"); };
      open.onerror = () => resolve(null);
      open.onblocked = () => resolve(null);
      open.onsuccess = () => {
        try { resolve(open.result.transaction("kv", mode).objectStore("kv")); }
        catch { resolve(null); }
      };
    } catch { resolve(null); }
  });
}
async function idbGetKey(): Promise<string> {
  const store = await idbKeyStore("readonly");
  if (!store) return "";
  return new Promise((resolve) => {
    try {
      const req = store.get(API_KEY_KEY);
      req.onsuccess = () => resolve(typeof req.result === "string" ? req.result : "");
      req.onerror = () => resolve("");
    } catch { resolve(""); }
  });
}
async function idbSetKey(key: string): Promise<boolean> {
  const store = await idbKeyStore("readwrite");
  if (!store) return false;
  return new Promise((resolve) => {
    try {
      const req = key ? store.put(key, API_KEY_KEY) : store.delete(API_KEY_KEY);
      req.onsuccess = () => resolve(true);
      req.onerror = () => resolve(false);
    } catch { resolve(false); }
  });
}
// Saves the key locally and verifies it. Returns true when at least one
// persistent store holds it; also asks the browser to keep this site's
// storage from being auto-evicted where supported.
async function persistApiKey(key: string): Promise<boolean> {
  const localOk = writeKeyLocal(key);
  const idbOk = await idbSetKey(key);
  try { void navigator.storage?.persist?.(); } catch { /* optional */ }
  return localOk || idbOk;
}
async function clearApiKey(): Promise<boolean> {
  let localOk = true;
  try {
    localStorage.removeItem(API_KEY_KEY);
    localStorage.removeItem(MODELS_CACHE_KEY);
    localOk = localStorage.getItem(API_KEY_KEY) === null;
  } catch { localOk = false; }
  const idbOk = await idbSetKey("");
  return localOk && idbOk;
}
const maskKey = (key: string) => (key.length > 4 ? `••••••••${key.slice(-4)}` : "••••••••");

// A value pasted into the key box auto-saves when it is one token of a
// plausible key length (Gemini keys are ~39 chars; newer formats vary,
// so this stays permissive about the exact characters). Pasting into
// this box means "this is my key" — no Save Key press needed.
const looksLikeApiKey = (value: string) => value.length >= 8 && /^[A-Za-z0-9._\-]+$/.test(value);
const firstToken = (text: string) => text.trim().split(/\s+/)[0] ?? "";

// Non-reversible tag so a cached list is only reused for the same key.
// (The key itself already lives in localStorage; this stores no key material
// beyond a short hash + length.)
function keyTag(key: string): string {
  let h = 5381;
  for (let i = 0; i < key.length; i++) h = ((h << 5) + h + key.charCodeAt(i)) | 0;
  return `${key.length}:${h}`;
}

function loadModelsCache(key: string): ModelsCache | null {
  if (!key) return null;
  try {
    const raw = localStorage.getItem(MODELS_CACHE_KEY);
    if (!raw) return null;
    const cache = JSON.parse(raw) as ModelsCache;
    if (!Array.isArray(cache.models) || !cache.models.length) return null;
    if (cache.keyTag !== keyTag(key)) return null;
    return cache;
  } catch { return null; }
}

function saveModelsCache(key: string, models: ModelOption[]): number {
  const updatedAt = Date.now();
  try {
    localStorage.setItem(MODELS_CACHE_KEY, JSON.stringify({ models, updatedAt, keyTag: keyTag(key) } satisfies ModelsCache));
  } catch { /* ignore */ }
  return updatedAt;
}

function loadPrefs(): Settings {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    const saved = raw ? (JSON.parse(raw) as Partial<Settings>) : null;
    // migrateSettings resets the six metadata limits to the new defaults
    // (8/22, 25/35, 18/32) once for pre-update saved prefs.
    const base = migrateSettings(saved);
    // First run with Auto Model (older prefs have no autoModel): start from
    // the proven-fast default model instead of a previously saved one.
    if (saved && saved.autoModel === undefined) base.model = DEFAULT_MODEL_ID;
    // Retired models from older versions can never match a key again.
    if (/^gemini-(2\.5|2\.0|1\.5|1\.0)/.test(base.model)) base.model = DEFAULT_MODEL_ID;
    if (typeof window !== "undefined" && window.innerWidth < 1024 && !raw) base.sidebarOpen = false;
    return base;
  } catch { return { ...DEFAULT_SETTINGS }; }
}

let uidCounter = 0;
const uid = () => `f${Date.now()}_${++uidCounter}`;

// ---------- small UI ----------
function Icon({ d, size = 18, fill = false }: { d: string; size?: number; fill?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={fill ? "currentColor" : "none"}
      stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}
const I = {
  upload: "M12 16V5m0 0 4 4m-4-4L8 9M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2",
  copy: "M9 9h11v11H9zM5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1",
  trash: "M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14M10 11v6M14 11v6",
  play: "M7 4l13 8-13 8z",
  download: "M12 4v11m0 0 4-4m-4 4-4-4M4 20h16",
  x: "M6 6l12 12M18 6L6 18",
  check: "M4 12.5l5 5L20 6.5",
  refresh: "M20 12a8 8 0 1 1-2.34-5.66M20 3v5h-5",
  menu: "M4 6h16M4 12h16M4 18h16",
  lock: "M7 11V8a5 5 0 0 1 10 0v3M5 11h14v10H5zM12 15v2",
  image: "M4 5h16v14H4zM4 16l5-5 3 3 3-3 5 5M9 9h.01",
  film: "M4 5h16v14H4zM8 5v14M16 5v14M4 10h4M4 14h4M16 10h4M16 14h4",
  pen: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z",
  spark: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9z",
  key: "M14 10a4 4 0 1 0-3.9 4.9L13 17.8V21h3.2v-3.2H19V14.6l-3.4-3.4c.1-.4.4-.8.4-1.2z",
  eye: "M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z",
  eyeOff: "M10.73 5.08a10.74 10.74 0 0 1 11.21 6.57 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-1.44 2.49M14.08 14.16a3 3 0 0 1-4.24-4.24M17.48 17.5a10.75 10.75 0 0 1-15.42-5.15 1 1 0 0 1 0-.7 10.75 10.75 0 0 1 4.45-5.14M2 2l20 20",
  clipboard: "M8 4h8v3H8zM9.5 5.5H7a2 2 0 0 0-2 2V19a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7.5a2 2 0 0 0-2-2h-2.5M9 13h6M9 17h4",
  stop: "M7 7h10v10H7z",
  chev: "M6 9l6 6 6-6",
  help: "M9.5 9a2.5 2.5 0 1 1 3.4 2.3c-.8.3-.9 1-.9 1.7M12 17h.01M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z",
  warn: "M12 4L2.5 20h19zM12 10v4M12 17.2h.01",
  gauge: "M4 14a8 8 0 1 1 16 0M12 14l4-4M3 18h18",
};

function Logo({ size = 38 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" role="img" aria-label="MetaGen BD logo">
      <defs>
        <linearGradient id="mg-grad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#06b6d4" /><stop offset="55%" stopColor="#2563eb" /><stop offset="100%" stopColor="#7c3aed" />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="44" height="44" rx="12" fill="url(#mg-grad)" />
      <path d="M11 34V15l8 10 5-7 5 7 8-10v19" fill="none" stroke="#fff" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="37" cy="11" r="3.2" fill="#f43f5e" stroke="#fff" strokeWidth="1.6" />
    </svg>
  );
}

function Section({ title, icon, children, defaultOpen = true }: { title: string; icon?: string; children: ReactNode; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="border-b border-[var(--border)]/60 px-4 py-3">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}
        className="flex w-full items-center justify-between gap-2 py-1 text-left">
        <span className="flex items-center gap-2 text-[13px] font-bold uppercase tracking-wider text-cyan-300">
          {icon && <Icon d={icon} size={15} />}{title}
        </span>
        <span className={`text-[var(--dim)] transition-transform ${open ? "" : "-rotate-90"}`}><Icon d={I.chev} size={16} /></span>
      </button>
      {open && <div className="pt-2">{children}</div>}
    </section>
  );
}

function Slider({ label, value, min, max, onChange }: { label: string; value: number; min: number; max: number; onChange: (v: number) => void }) {
  const fill = ((value - min) / (max - min)) * 100;
  return (
    <div className="mb-3">
      <div className="mb-1 flex items-center justify-between text-[13px]">
        <label htmlFor={`sl-${label}`} className="text-slate-200">{label}</label>
        <span className="rounded-md bg-cyan-500/15 px-2 py-0.5 font-mono text-xs font-bold text-cyan-300">{value}</span>
      </div>
      <input id={`sl-${label}`} aria-label={label} type="range" min={min} max={max} value={value}
        style={{ "--fill": `${fill}%` } as CSSProperties}
        onChange={(e) => onChange(Number(e.target.value))} />
    </div>
  );
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center justify-between gap-3 py-2">
      <span className="text-[13px] font-semibold uppercase tracking-wide text-slate-200">{label}</span>
      <button type="button" role="switch" aria-checked={checked} aria-label={label} onClick={() => onChange(!checked)}
        className={`relative h-7 w-12 shrink-0 rounded-full transition-colors ${checked ? "bg-cyan-500" : "bg-slate-700"}`} style={{ minHeight: 28 }}>
        <span className={`absolute top-1 h-5 w-5 rounded-full bg-[#0b1220] transition-all ${checked ? "left-6" : "left-1 bg-slate-300"}`} />
      </button>
    </div>
  );
}

const inputCls = "w-full rounded-lg border border-[var(--border)] bg-[#0a1424] px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-cyan-400 focus:outline-none";
const labelCls = "mb-1 block text-[13px] font-semibold text-slate-300";

function LabeledSelect({ label, value, options, onChange, disabled = false }: { label: string; value: string; options: { value: string; label: string }[]; onChange: (v: string) => void; disabled?: boolean }) {
  return (
    <div className="mb-3">
      <label htmlFor={`sel-${label}`} className={labelCls}>{label}</label>
      <select id={`sel-${label}`} aria-label={label} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}
        className={`${inputCls} ${disabled ? "cursor-not-allowed opacity-50" : ""}`}>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </div>
  );
}

// ---------- file preparation ----------
const VIDEO_EXTS = ["mp4", "mov", "webm", "mkv", "avi", "m4v"];
const VECTOR_EXTS = ["svg", "eps", "ai"];
const IMAGE_EXTS = ["jpg", "jpeg", "png", "webp", "gif", "bmp", "avif", "tif", "tiff", "heic", "heif"];

function classify(file: File): Kind | null {
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (VECTOR_EXTS.includes(ext) || file.type === "image/svg+xml") return "vector";
  if (file.type.startsWith("video/") || VIDEO_EXTS.includes(ext)) return "video";
  if (file.type.startsWith("image/") || IMAGE_EXTS.includes(ext)) return "image";
  return null;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image load failed"));
    img.src = src;
  });
}

function canvasThumbUrl(canvas: HTMLCanvasElement): Promise<string> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      resolve(blob ? URL.createObjectURL(blob) : canvas.toDataURL("image/jpeg", 0.75));
    }, "image/jpeg", 0.75);
  });
}

const MIME_BY_EXT: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp",
  gif: "image/gif", bmp: "image/bmp", avif: "image/avif", tif: "image/tiff",
  tiff: "image/tiff", heic: "image/heic", heif: "image/heif", svg: "image/svg+xml",
};

function mimeForFile(file: File): string {
  if (file.type) return file.type;
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return MIME_BY_EXT[ext] ?? "image/jpeg";
}

/**
 * ORIGINAL file bytes, exactly as uploaded — no compression, no resizing
 * (user requirement: compressing causes problems). FileReader is native and
 * async, so reading 10 files at once does not block the UI thread.
 */
function originalBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      resolve(result.split(",")[1] ?? "");
    };
    reader.onerror = () => reject(new Error("file read failed"));
    reader.readAsDataURL(file);
  });
}

/**
 * Fallback ONLY when Gemini itself rejects the original format (SVG/GIF/BMP
 * etc. are not accepted as inline_data): render losslessly to PNG at the
 * file's native size — still no resizing and no lossy compression, so the
 * subject, transparency and quality are preserved exactly.
 */
async function renderLosslessPng(file: File): Promise<{ base64: string; mimeType: string }> {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth || 1024;
    canvas.height = img.naturalHeight || 1024;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas unavailable");
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return { base64: canvas.toDataURL("image/png").split(",")[1] ?? "", mimeType: "image/png" };
  } finally { URL.revokeObjectURL(url); }
}

async function videoFrame(file: File): Promise<{ poster: string; base64: string }> {
  const url = URL.createObjectURL(file);
  try {
    const video = document.createElement("video");
    video.muted = true; video.playsInline = true; video.preload = "auto"; video.src = url;
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error("video load failed"));
    });
    const seekTo = Math.min(1, (video.duration || 2) / 2);
    await new Promise<void>((resolve) => {
      video.onseeked = () => resolve();
      video.currentTime = seekTo;
      setTimeout(resolve, 2500);
    });
    // One frame at the video's native resolution (no resizing); the small
    // poster below is only the on-screen thumbnail, never sent to Gemini.
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth || 640;
    canvas.height = video.videoHeight || 360;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas unavailable");
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const base64 = canvas.toDataURL("image/png").split(",")[1] ?? "";
    const thumb = fitDimensions(canvas.width, canvas.height, 320);
    const thumbCanvas = document.createElement("canvas");
    thumbCanvas.width = thumb.width; thumbCanvas.height = thumb.height;
    thumbCanvas.getContext("2d")?.drawImage(canvas, 0, 0, thumb.width, thumb.height);
    return { poster: await canvasThumbUrl(thumbCanvas), base64 };
  } finally { URL.revokeObjectURL(url); }
}

async function prepareFile(file: File, kind: Kind): Promise<Partial<Item>> {
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (kind === "video") {
    try {
      const { poster, base64 } = await videoFrame(file);
      return { previewUrl: poster, base64, mimeType: "image/png", noPreview: false };
    } catch { return { previewUrl: null, base64: null, noPreview: true }; }
  }
  if (ext === "eps" || ext === "ai") {
    // Gemini cannot read EPS/AI at all — metadata comes from the filename.
    return { previewUrl: null, base64: null, noPreview: true };
  }
  try {
    // Send the original bytes untouched. The card preview is an object URL
    // of the same original file (set when the file was added).
    const base64 = await originalBase64(file);
    return { base64, mimeType: mimeForFile(file), noPreview: false };
  } catch {
    return { base64: null, noPreview: true };
  }
}

// Memoized file card: with stable callbacks + primitive props, updating one
// file (status, elapsed, result) re-renders only that card, not the whole
// list — important on low-end phones with many files queued.
interface ItemCardProps {
  item: Item;
  /** Exact filename that will go into the CSV/TXT for this file. */
  exportName: string;
  /** True when another file in the batch exports with the same filename. */
  duplicateExport: boolean;
  mode: Settings["mode"];
  platform: Platform;
  platformId: PlatformId;
  minTitle: number;
  minKeywords: number;
  maxKeywords: number;
  processingAll: boolean;
  onProcess: (id: string) => void;
  onRemove: (id: string) => void;
  onUpdate: (id: string, p: Partial<Item>) => void;
  onCopy: (text: string, label: string) => void;
}

const ItemCard = memo(function ItemCard({
  item, exportName, duplicateExport, mode, platform, platformId, minTitle, minKeywords, maxKeywords,
  processingAll, onProcess, onRemove, onUpdate, onCopy,
}: ItemCardProps) {
  // Per-file elapsed timer; ticks only inside this card while processing.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (item.status !== "processing") return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [item.status]);
  // Some originals (e.g. HEIC) cannot be previewed by the browser even
  // though Gemini reads them fine — hide the broken image, keep the card.
  const [previewBroken, setPreviewBroken] = useState(false);
  useEffect(() => { setPreviewBroken(false); }, [item.previewUrl]);
  const elapsedSec = item.startedAt ? Math.max(0, Math.floor((now - item.startedAt) / 1000)) : 0;

const statusBadge = (item: Item) => {
  const map: Record<Status, { text: string; cls: string }> = {
    ready: { text: "Ready to process", cls: "bg-slate-500/20 text-slate-300" },
    queued: { text: "Queued — waiting for a free slot…", cls: "bg-cyan-500/20 text-cyan-300" },
    processing: { text: `Processing… ${elapsedSec}s`, cls: "bg-amber-500/20 text-amber-300" },
    done: { text: item.durationMs != null ? `Done ✓ ${(item.durationMs / 1000).toFixed(1)}s` : "Done ✓", cls: "bg-emerald-500/20 text-emerald-300" },
    failed: { text: "Failed", cls: "bg-rose-500/20 text-rose-300" },
    cancelled: { text: "Cancelled", cls: "bg-slate-500/20 text-slate-300" },
  };
  const b = map[item.status];
  return <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-bold ${b.cls}`}>
    {item.status === "processing" && <span className="spin inline-block h-3 w-3 rounded-full border-2 border-amber-300 border-t-transparent" />}
    {b.text}</span>;
};

const copyBtn = (text: string, label: string) => (
  <button type="button" aria-label={`Copy ${label}`} onClick={() => onCopy(text, label)}
    className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] px-2 py-1 text-xs font-semibold text-cyan-300" style={{ minHeight: 30 }}>
    <Icon d={I.copy} size={13} /> Copy
  </button>
);

const renderBody = () => {
  const kwList = item.keywords.split(",").map((k) => k.trim()).filter(Boolean);
  const warnings: string[] = [];
  if (item.status === "done" && mode === "metadata") {
    if (wordCount(item.title) < minTitle) warnings.push(`Title ${wordCount(item.title)} words (min ${minTitle})`);
    if (kwList.length < minKeywords) warnings.push(`Keywords ${kwList.length} (min ${minKeywords})`);
    if (platform.needsCategory && !item.category) warnings.push("Category empty");
  }
  return (
    <article key={item.id} className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-3 sm:p-4">
      <div className="flex gap-3">
        <div className="checker flex h-24 w-24 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-[var(--border)] sm:h-32 sm:w-32">
          {item.previewUrl && !previewBroken
            ? <img src={item.previewUrl} alt={item.fileName} loading="lazy" decoding="async"
                onError={() => setPreviewBroken(true)} className="h-full w-full object-contain" />
            : <span className="flex flex-col items-center gap-1 px-2 text-center text-[var(--dim)]">
                <Icon d={item.kind === "video" ? I.film : I.pen} size={30} />
                <span className="text-[11px] font-bold uppercase">{item.fileName.split(".").pop()}</span>
              </span>}
        </div>
        <div className="min-w-0 flex-1">
          <p className="break-all font-mono text-[13px] font-semibold text-slate-100">{item.fileName}</p>
          <p className="mt-0.5 text-xs text-[var(--dim)]">{formatSize(item.size)} · {item.kind}{item.noPreview ? " · no preview — metadata will be generated from the filename" : ""}</p>
          <p className="mt-1 break-all text-xs text-slate-300">
            CSV filename: <span className="font-mono font-bold text-cyan-200">{exportName}</span>
          </p>
          {duplicateExport && (
            <p role="alert" className="mt-1.5 inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-2.5 py-1 text-xs font-bold text-amber-300">
              ⚠ Duplicate CSV filename — another file in this batch exports with this name, and stock sites match metadata by filename. Rename one file before uploading.
            </p>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {statusBadge(item)}
            <button type="button" onClick={() => onProcess(item.id)} disabled={item.status === "processing" || processingAll}
              aria-label={`${item.status === "done" ? "Regenerate" : item.status === "failed" || item.status === "cancelled" ? "Retry" : "Process"} ${item.fileName}`}
              className="inline-flex items-center gap-1.5 rounded-lg bg-rose-500 px-3 py-1.5 text-[13px] font-bold text-white disabled:opacity-40" style={{ minHeight: 32 }}>
              <Icon d={I.play} size={13} fill /> {item.status === "done" ? "Regenerate" : item.status === "failed" || item.status === "cancelled" ? "Retry" : "Process"}
            </button>
            <button type="button" aria-label={`Remove ${item.fileName}`}
              onClick={() => onRemove(item.id)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] px-2.5 py-1.5 text-[13px] font-semibold text-slate-300" style={{ minHeight: 32 }}>
              <Icon d={I.trash} size={14} /> Remove
            </button>
            {item.status === "done" && copyBtn(
              mode === "prompt" ? item.prompt : `Title: ${item.title}\nDescription: ${item.description}\nKeywords: ${item.keywords}${item.category ? `\nCategory: ${item.category}` : ""}`,
              "All")}
          </div>
          {item.status === "failed" && item.error && <p role="alert" className="mt-2 rounded-lg bg-rose-500/10 px-3 py-2 text-[13px] leading-relaxed text-rose-200">{item.error}</p>}
          {warnings.length > 0 && <p className="mt-2 text-xs font-semibold text-amber-300">⚠ {warnings.join(" · ")} — edit it or Regenerate.</p>}
        </div>
      </div>

      {(item.status === "done" || item.title || item.prompt) && (
        <div className="mt-3 space-y-3 border-t border-[var(--border)]/60 pt-3">
          {mode === "metadata" ? (
            <>
              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label htmlFor={`title-${item.id}`} className="text-[13px] font-bold text-slate-200">Title
                    <span className="ml-2 font-mono text-xs font-normal text-[var(--dim)]">{wordCount(item.title)} words · {item.title.length} chars</span></label>
                  {copyBtn(item.title, "Title")}
                </div>
                <textarea id={`title-${item.id}`} aria-label={`Title for ${item.fileName}`} rows={2} value={item.title}
                  onChange={(e) => onUpdate(item.id, { title: e.target.value })} className={inputCls} />
              </div>
              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label htmlFor={`desc-${item.id}`} className="text-[13px] font-bold text-slate-200">Description
                    <span className="ml-2 font-mono text-xs font-normal text-[var(--dim)]">{wordCount(item.description)} words</span></label>
                  {copyBtn(item.description, "Description")}
                </div>
                <textarea id={`desc-${item.id}`} aria-label={`Description for ${item.fileName}`} rows={2} value={item.description}
                  onChange={(e) => onUpdate(item.id, { description: e.target.value })} className={inputCls} />
              </div>
              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label htmlFor={`kw-${item.id}`} className="text-[13px] font-bold text-slate-200">Keywords
                    <span className="ml-2 font-mono text-xs font-normal text-[var(--dim)]">{kwList.length} / {maxKeywords}</span></label>
                  {copyBtn(item.keywords, "Keywords")}
                </div>
                {kwList.length > 0 && (
                  <div className="mb-2 flex flex-wrap gap-1.5">
                    {kwList.map((k, idx) => (
                      <span key={`${k}-${idx}`} className="inline-flex items-center gap-1 rounded-full bg-cyan-500/15 py-1 pl-2.5 pr-1 text-xs font-semibold text-cyan-200">
                        {k}
                        <button type="button" aria-label={`Remove keyword ${k}`}
                          onClick={() => onUpdate(item.id, { keywords: kwList.filter((_, j) => j !== idx).join(", ") })}
                          className="flex h-5 w-5 items-center justify-center rounded-full text-cyan-300" style={{ minHeight: 20 }}>
                          <Icon d={I.x} size={11} />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <textarea id={`kw-${item.id}`} aria-label={`Keywords for ${item.fileName}`} rows={3} value={item.keywords}
                  onChange={(e) => onUpdate(item.id, { keywords: e.target.value })} className={inputCls} />
              </div>
              {platform.needsCategory && (
                <div>
                  <label htmlFor={`cat-${item.id}`} className="mb-1 block text-[13px] font-bold text-slate-200">Category ({platform.label})</label>
                  {platformId === "adobestock" ? (
                    <select id={`cat-${item.id}`} aria-label={`Category for ${item.fileName}`} value={item.category}
                      onChange={(e) => onUpdate(item.id, { category: e.target.value })} className={inputCls}>
                      <option value="">— Select category —</option>
                      {ADOBE_CATEGORIES.map((c, i) => <option key={c} value={c}>{i + 1}. {c}</option>)}
                    </select>
                  ) : (
                    <>
                      <input id={`cat-${item.id}`} aria-label={`Category for ${item.fileName}`} value={item.category}
                        list={platformId === "shutterstock" ? "shutter-cats" : undefined}
                        onChange={(e) => onUpdate(item.id, { category: e.target.value })} className={inputCls} />
                      {platformId === "shutterstock" && (
                        <datalist id="shutter-cats">{SHUTTERSTOCK_CATEGORIES.map((c) => <option key={c} value={c} />)}</datalist>
                      )}
                    </>
                  )}
                </div>
              )}
            </>
          ) : (
            <>
              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label htmlFor={`prompt-${item.id}`} className="text-[13px] font-bold text-slate-200">Prompt
                    <span className="ml-2 font-mono text-xs font-normal text-[var(--dim)]">{wordCount(item.prompt)} words</span></label>
                  {copyBtn(item.prompt, "Prompt")}
                </div>
                <textarea id={`prompt-${item.id}`} aria-label={`Prompt for ${item.fileName}`} rows={5} value={item.prompt}
                  onChange={(e) => onUpdate(item.id, { prompt: e.target.value })} className={inputCls} />
              </div>
              {item.negativePrompt && (
                <div>
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <label htmlFor={`neg-${item.id}`} className="text-[13px] font-bold text-slate-200">Negative Prompt</label>
                    {copyBtn(item.negativePrompt, "Negative Prompt")}
                  </div>
                  <textarea id={`neg-${item.id}`} aria-label={`Negative prompt for ${item.fileName}`} rows={2} value={item.negativePrompt}
                    onChange={(e) => onUpdate(item.id, { negativePrompt: e.target.value })} className={inputCls} />
                </div>
              )}
            </>
          )}
        </div>
      )}
    </article>
  );
};
  return renderBody();
}, (prev, next) => {
  // Skip re-render when nothing this card shows has changed. Slider drags
  // in the sidebar change the word-limit props constantly; they only affect
  // the warning line on finished cards, so other cards stay untouched.
  if (prev.item !== next.item || prev.mode !== next.mode
    || prev.exportName !== next.exportName
    || prev.duplicateExport !== next.duplicateExport
    || prev.platform !== next.platform || prev.platformId !== next.platformId
    || prev.processingAll !== next.processingAll) return false;
  if (next.item.status === "done"
    && (prev.minTitle !== next.minTitle || prev.minKeywords !== next.minKeywords
      || prev.maxKeywords !== next.maxKeywords)) return false;
  return true;
});

// ---------- main app ----------
export function App() {
  const [settings, setSettings] = useState<Settings>(loadPrefs);
  const [items, setItems] = useState<Item[]>([]);
  const [savedKey, setSavedKey] = useState<string>(readKeyLocal);
  const [storageBlocked] = useState<boolean>(() => !localStorageWorks());
  const [storageWarning, setStorageWarning] = useState("");
  const [keyInput, setKeyInput] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [pastingKey, setPastingKey] = useState(false);
  // Set when the browser blocks clipboard reading (common in Android
  // in-app browsers / embedded frames): a hint stays by the box until a
  // paste actually succeeds.
  const [clipboardBlocked, setClipboardBlocked] = useState(false);
  const [keyStatus, setKeyStatus] = useState<{ kind: "none" | "saved" | "ok" | "err" | "testing"; msg: string }>(
    () => ({ kind: "none", msg: "" }));
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [helpOpen, setHelpOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [processingAll, setProcessingAll] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  // Start from the cached live model list (if any) so opening the page does
  // not refetch from Google every time; refreshed weekly / on demand.
  const [initialCache] = useState<ModelsCache | null>(() => {
    try { return loadModelsCache(readKeyLocal()); } catch { return null; }
  });
  const [modelOptions, setModelOptions] = useState<ModelOption[]>(() => initialCache?.models ?? MODELS);
  const [modelsLive, setModelsLive] = useState(() => !!initialCache);
  const [modelsUpdatedAt, setModelsUpdatedAt] = useState<number | null>(() => initialCache?.updatedAt ?? null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [usage, setUsage] = useState<Usage>(loadUsage);
  const [limitState, setLimitState] = useState<LimitState | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const itemsRef = useRef<Item[]>([]);
  itemsRef.current = items;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const dragCounter = useRef(0);
  const batchAbortRef = useRef<AbortController | null>(null);
  // Unlimited queue plumbing: whether a batch is running (so files added
  // mid-batch join the queue), a wake-up signal for the rolling queue, and
  // per-file "original bytes ready" promises so a file added while
  // processing is never sent before its bytes have been read.
  const processingAllRef = useRef(false);
  const batchWakeRef = useRef<(() => void) | null>(null);
  const preparePromisesRef = useRef(new Map<string, Promise<void>>());
  const preparedRef = useRef(new Map<string, Partial<Item>>());
  const errorRefreshRef = useRef<Promise<unknown> | null>(null);
  // Original File objects (for the lossless-PNG fallback if Gemini rejects
  // a format). Kept in a ref, not state, so they never trigger re-renders.
  const fileRefs = useRef(new Map<string, File>());
  // With 10 files in flight, model-fallback toasts would spam — show each
  // distinct switch at most once per 10 seconds.
  const fallbackToastRef = useRef(new Map<string, number>());
  const imgInput = useRef<HTMLInputElement>(null);
  const vecInput = useRef<HTMLInputElement>(null);
  const vidInput = useRef<HTMLInputElement>(null);
  const allInput = useRef<HTMLInputElement>(null);
  const lastDropRef = useRef(0);
  const modelOptionsRef = useRef<ModelOption[]>(MODELS);
  modelOptionsRef.current = modelOptions;
  const keyInputRef = useRef<HTMLInputElement>(null);
  // Latest saved key, readable from paused workers: when the user adds a
  // new key during a limit pause, resumed files must use the NEW key.
  const savedKeyRef = useRef(savedKey);
  savedKeyRef.current = savedKey;
  const usageRef = useRef(usage);
  usageRef.current = usage;
  // Files with a live worker (including limit-paused ones showing Queued),
  // so the same file can never be started twice.
  const runningRef = useRef(new Set<string>());
  const singleAbortRef = useRef<AbortController | null>(null);
  // The shared limit pause gate: every worker that hits the limit waits on
  // the same promise; resolving it resumes them all (with jitter).
  const limitGateRef = useRef<{
    promise: Promise<void>;
    resolve: () => void;
    state: LimitState;
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);

  const patch = useCallback((p: Partial<Settings>) => setSettings((s) => ({ ...s, ...p })), []);
  // Debounced prefs write: dragging a slider fires dozens of changes —
  // persist once when it settles instead of writing localStorage each tick.
  useEffect(() => {
    const t = setTimeout(() => {
      try { localStorage.setItem(PREFS_KEY, JSON.stringify(settings)); } catch { /* ignore */ }
    }, 400);
    return () => clearTimeout(t);
  }, [settings]);
  useEffect(() => {
    if (savedKey && keyStatus.kind === "none") {
      setKeyStatus({ kind: "saved", msg: `API key saved in this browser ✓ (${maskKey(savedKey)}) — restored automatically, no need to paste it again.` });
    }
    if (!savedKey && keyStatus.kind === "saved") setKeyStatus({ kind: "none", msg: "" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedKey]);
  // If localStorage had no key (blocked or cleared) but the IndexedDB
  // mirror does, restore from there and heal localStorage.
  const idbRestoreRef = useRef(false);
  useEffect(() => {
    if (idbRestoreRef.current) return;
    idbRestoreRef.current = true;
    if (readKeyLocal()) return;
    void idbGetKey().then((key) => {
      if (!key) return;
      writeKeyLocal(key);
      setSavedKey(key);
    });
  }, []);
  useEffect(() => {
    if (storageBlocked) {
      setStorageWarning("Warning: this browser is blocking local storage (private/incognito mode or browser settings), so your API key may not stay saved after you close the page. Open the site in a normal browser window to keep the key saved.");
    }
  }, [storageBlocked]);

  const toast = useCallback((text: string, kind: Toast["kind"] = "info") => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-3), { id, text, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4200);
  }, []);

  const updateItem = useCallback((id: string, p: Partial<Item>) => {
    setItems((list) => list.map((it) => (it.id === id ? { ...it, ...p } : it)));
  }, []);

  // ---- local usage counter (this browser only, Pacific-day reset) ----
  const bumpUsage = useCallback((field: "files" | "requests") => {
    const today = pacificDayKey();
    const base = usageRef.current.dayKey === today
      ? usageRef.current
      : { dayKey: today, files: 0, requests: 0 };
    const next: Usage = { ...base, [field]: base[field] + 1 };
    usageRef.current = next;
    setUsage(next);
    try { localStorage.setItem(USAGE_KEY, JSON.stringify(next)); } catch { /* counter only */ }
  }, []);
  // Reset the counter when the Pacific day rolls over while the page is open.
  useEffect(() => {
    const t = setInterval(() => {
      if (usageRef.current.dayKey !== pacificDayKey()) {
        const fresh: Usage = { dayKey: pacificDayKey(), files: 0, requests: 0 };
        usageRef.current = fresh;
        setUsage(fresh);
        try { localStorage.setItem(USAGE_KEY, JSON.stringify(fresh)); } catch { /* ignore */ }
      }
    }, 30_000);
    return () => clearInterval(t);
  }, []);
  // Live countdown tick while the limit banner is showing.
  useEffect(() => {
    if (!limitState) return;
    setNowTick(Date.now());
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [limitState]);

  // ---- API limit pause gate ----
  // When every tried model is rate-limited, workers wait here instead of
  // failing: their files stay Queued, the banner explains wait-vs-new-key,
  // and processing resumes automatically (per-minute countdown / daily
  // reset), on Resume Now, or when a new API key is saved. Cancel aborts
  // the wait through each worker's AbortSignal.
  const resolveLimitGate = useCallback((reason: "timer" | "manual" | "new-key") => {
    const gate = limitGateRef.current;
    if (!gate) return;
    limitGateRef.current = null;
    if (gate.timer) clearTimeout(gate.timer);
    setLimitState(null);
    gate.resolve();
    toast(reason === "new-key"
      ? "New API key saved — resuming the paused files with the new key…"
      : reason === "timer"
        ? "Limit wait finished — resuming processing automatically…"
        : "Resuming processing…", "ok");
  }, [toast]);

  // Cancel path: drop the gate silently (workers wake and see the abort).
  const clearLimitGate = useCallback(() => {
    const gate = limitGateRef.current;
    if (!gate) return;
    limitGateRef.current = null;
    if (gate.timer) clearTimeout(gate.timer);
    setLimitState(null);
    gate.resolve();
  }, []);

  const waitForLimit = useCallback((quota: QuotaInfo, signal?: AbortSignal): Promise<void> => {
    const now = Date.now();
    const resumeAt = quota.kind === "per-day"
      ? nextPacificMidnight(new Date(now)).getTime()
      // Per-minute (or unknown): Google's retryDelay when given, else 60s.
      : now + Math.max(5, Math.ceil(quota.retryDelaySec ?? 60)) * 1000;
    let gate = limitGateRef.current;
    if (!gate) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => { resolve = r; });
      gate = {
        promise, resolve, timer: null,
        state: { kind: quota.kind, resumeAt, model: quota.model },
      };
      limitGateRef.current = gate;
      setLimitState(gate.state);
      toast(quota.kind === "per-day"
        ? "Daily API limit reached — processing is paused. Wait for the reset, or add a new API key."
        : "API limit reached — processing is paused and will resume automatically after the wait.", "err");
    } else if (quota.kind === "per-day" && gate.state.kind !== "per-day") {
      // A daily limit is more severe than the per-minute wait already
      // showing — upgrade the banner and the resume time.
      gate.state = { kind: "per-day", resumeAt, model: quota.model || gate.state.model };
      setLimitState(gate.state);
    } else if (gate.state.kind !== "per-day" && resumeAt > gate.state.resumeAt) {
      gate.state = { ...gate.state, resumeAt };
      setLimitState(gate.state);
    }
    // (Re)arm the auto-resume timer for the current resume time. Daily
    // waits can be hours; setTimeout handles that, and Resume Now / a new
    // key / Cancel can end the wait sooner.
    if (gate.timer) clearTimeout(gate.timer);
    const gateRef = gate;
    gate.timer = setTimeout(
      () => { if (limitGateRef.current === gateRef) resolveLimitGate("timer"); },
      Math.max(0, gate.state.resumeAt - Date.now()),
    );
    if (!signal) return gate.promise;
    if (signal.aborted) return Promise.resolve();
    return Promise.race([
      gate.promise,
      new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
    ]);
  }, [resolveLimitGate, toast]);

  const addFiles = useCallback(async (files: FileList | File[]) => {
    const all = Array.from(files);
    if (!all.length) return;
    const accepted: { file: File; kind: Kind }[] = [];
    const rejected: string[] = [];
    for (const f of all) {
      const kind = classify(f);
      if (kind) accepted.push({ file: f, kind });
      else rejected.push(f.name);
    }
    if (rejected.length) {
      toast(`Unsupported file${rejected.length > 1 ? "s" : ""} skipped: ${rejected.slice(0, 3).join(", ")}${rejected.length > 3 ? ` +${rejected.length - 3} more` : ""}. Supported: images, SVG/EPS/AI vectors, videos.`, "err");
    }
    if (!accepted.length) return;
    const newItems: Item[] = accepted.map(({ file: f, kind }) => {
      const id = uid();
      fileRefs.current.set(id, f);
      const ext = f.name.split(".").pop()?.toLowerCase() ?? "";
      return {
        id, fileName: f.name, size: f.size, kind,
        // Instant preview from the original file itself (object URL,
        // lazy-loaded in the card); videos get a poster frame in prepare.
        previewUrl: kind !== "video" && ext !== "eps" && ext !== "ai"
          ? URL.createObjectURL(f) : null,
        base64: null, mimeType: mimeForFile(f), noPreview: false,
        // Added while a batch is running? Join the queue right away — the
        // rolling queue picks it up automatically, no total limit.
        status: (processingAllRef.current ? "queued" : "ready") as Status,
        error: "", title: "", description: "", keywords: "", category: "",
        prompt: "", negativePrompt: "", startedAt: null, durationMs: null,
      };
    });
    setItems((list) => [...list, ...newItems]);
    toast(processingAllRef.current
      ? `${accepted.length} file${accepted.length > 1 ? "s" : ""} added to the queue — they will process automatically (10 at a time, no total limit)`
      : `${accepted.length} file${accepted.length > 1 ? "s" : ""} added — ready to process. No total limit: add as many as you want (10 process at a time)`, "ok");
    // Wake the rolling queue so files added mid-batch start as soon as a
    // slot is free, without waiting for the current 10 to finish.
    batchWakeRef.current?.();
    // Read the original bytes up to 10 at a time (native async FileReader),
    // so adding unlimited files in one drop/selection stays smooth. Each
    // file gets a promise runItem awaits, so processing never starts
    // before that file's original bytes are ready.
    const resolvers = newItems.map((item) => {
      let resolve!: () => void;
      preparePromisesRef.current.set(item.id, new Promise<void>((r) => { resolve = r; }));
      return resolve;
    });
    await runWithConcurrency(newItems, MAX_PARALLEL, async (item, i) => {
      try {
        const entry = accepted[i];
        if (!entry) return;
        const prepared = await prepareFile(entry.file, item.kind);
        preparedRef.current.set(item.id, prepared);
        updateItem(item.id, prepared);
      } finally {
        resolvers[i]?.();
      }
    });
  }, [toast, updateItem]);

  // Window-level drag & drop + paste. Listening on the window (not just the
  // card) with preventDefault stops the browser from navigating away and
  // opening the dropped file, and a counter keeps the highlight steady while
  // the pointer moves over the card's children.
  useEffect(() => {
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const onDragEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragCounter.current += 1;
      setDragOver(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
      setDragOver(true);
    };
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      dragCounter.current = Math.max(0, dragCounter.current - 1);
      if (dragCounter.current === 0) setDragOver(false);
    };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      lastDropRef.current = Date.now();
      dragCounter.current = 0;
      setDragOver(false);
      const files = e.dataTransfer?.files;
      if (files && files.length) void addFiles(files);
    };
    const onPaste = (e: ClipboardEvent) => {
      const files = Array.from(e.clipboardData?.files ?? []);
      if (!files.length) return;
      const target = e.target as HTMLElement | null;
      const editable = !!target?.closest("input, textarea, [contenteditable='true']");
      const images = files.filter((f) => f.type.startsWith("image/"));
      if (editable && !images.length) return;
      e.preventDefault();
      const named = files.map((f) => {
        if (!/^image\.\w+$/i.test(f.name)) return f;
        const ext = f.type.split("/")[1]?.replace("jpeg", "jpg") || "png";
        return new File([f], `pasted-image-${Date.now()}.${ext}`, { type: f.type });
      });
      void addFiles(named);
    };
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("paste", onPaste);
    };
  }, [addFiles]);

  const openApiSettings = useCallback(() => {
    patch({ sidebarOpen: true });
    setTimeout(() => {
      keyInputRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      keyInputRef.current?.focus({ preventScroll: true });
    }, 80);
  }, [patch]);

  // Load the exact models available to this key and make sure the selected
  // model is one of them; otherwise switch to the default Gemini model.
  const refreshModels = useCallback(async (
    key: string,
    opts: { announceSwitch?: boolean } = {},
  ): Promise<{ models: ModelOption[]; selected: ModelOption; defaultModel: ModelOption; switched: boolean }> => {
    setModelsLoading(true);
    try {
      const models = await fetchGeminiModels(key);
      const defaultModel = pickDefaultModel(models) ?? (models[0] as ModelOption);
      const current = settingsRef.current.model;
      const currentOption = models.find((m) => m.id === current);
      // Auto Model ON: always the best available model for this key.
      // OFF: keep the user's manual choice if the key still offers it.
      const selected = settingsRef.current.autoModel ? defaultModel : (currentOption ?? defaultModel);
      const switched = selected.id !== current;
      setModelOptions(models);
      setModelsLive(true);
      setModelsUpdatedAt(saveModelsCache(key, models));
      if (switched) {
        patch({ model: selected.id });
        if (!settingsRef.current.autoModel && !currentOption && opts.announceSwitch !== false) {
          toast(`Your saved model (${current}) is not available for this API key — switched to the default model: ${selected.label}.`, "info");
        }
      }
      return { models, selected, defaultModel, switched };
    } finally {
      setModelsLoading(false);
    }
  }, [patch, toast]);

  // On load with a saved key: reuse the cached model list when it is fresh
  // (no network call, instant open); silently refresh only when there is no
  // cache yet or it is older than 7 days — that is how brand-new Gemini
  // models arrive on their own, with nothing for the user to do.
  const bootModelsRef = useRef(false);
  useEffect(() => {
    if (bootModelsRef.current || !savedKey) return;
    bootModelsRef.current = true;
    const cache = loadModelsCache(savedKey);
    if (cache && Date.now() - cache.updatedAt < MODELS_CACHE_MAX_AGE_MS) {
      if (settingsRef.current.autoModel) {
        const best = pickDefaultModel(cache.models);
        if (best && best.id !== settingsRef.current.model) patch({ model: best.id });
      }
      return;
    }
    refreshModels(savedKey).catch(() => {
      // Keep the cached/fallback list silently; Test Connection reports it.
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedKey]);

  const STORAGE_FAIL_MSG = "Warning: your API key could NOT be saved in this browser (local storage is blocked — private/incognito mode or browser settings). It will work until you close the page, then you will need to paste it again. Open the site in a normal browser window to keep the key saved.";

  // Save Key (also used by the Paste button and paste-into-the-box):
  // write to localStorage (+ IndexedDB mirror) immediately and verify by
  // reading back, so the key survives reload/reopen — and a blocked store
  // is reported loudly instead of silently losing the key. A pasted key
  // stays visible (masked) in the box so the user sees it landed; a
  // manually saved key clears the box back to the masked placeholder.
  const saveKeyValue = async (raw: string, source: "manual" | "paste") => {
    const k = raw.trim();
    if (!k) return;
    const persisted = await persistApiKey(k);
    savedKeyRef.current = k;
    setSavedKey(k);
    if (source === "paste" && persisted) setClipboardBlocked(false);
    if (source === "paste") setKeyInput(k);
    else { setKeyInput(""); setShowKey(false); }
    if (!persisted) {
      setStorageWarning(STORAGE_FAIL_MSG);
      toast(STORAGE_FAIL_MSG, "err");
    } else {
      setStorageWarning("");
    }
    setKeyStatus({ kind: "testing", msg: persisted
      ? `API key saved in this browser ✓ (${maskKey(k)}) — loading the models available to your key…`
      : "API key set for this session only (could not save locally) — loading models…" });
    try {
      const { selected } = await refreshModels(k);
      // A working new key ends a limit pause: resumed files use this key.
      resolveLimitGate("new-key");
      const how = settingsRef.current.autoModel ? "Auto-selected model" : "Selected model (manual)";
      setKeyStatus({ kind: "ok", msg: persisted
        ? `API key saved in this browser ✓ (${maskKey(k)}) — connected. ${how}: ${selected.label}.`
        : `Connected (${how}: ${selected.label}), but the key could not be saved locally — see the warning below.` });
      if (persisted) {
        toast(source === "paste"
          ? "API key pasted and saved"
          : `Gemini API key saved in this browser — ${how.toLowerCase()}: ${selected.label}`, "ok");
      } else {
        toast("Connected, but the API key could not be saved in this browser.", "err");
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Could not load models for this key.";
      setKeyStatus({ kind: "err", msg: persisted
        ? `API key saved in this browser ✓ (${maskKey(k)}), but loading models failed: ${msg}`
        : `Key set for this session only (could not save locally), and loading models failed: ${msg}` });
      toast(source === "paste" && persisted
        ? `API key pasted and saved, but loading models failed: ${msg}`
        : `Key ${persisted ? "saved" : "set for this session"}, but loading models failed: ${msg}`, "err");
    }
  };

  const saveKey = async () => {
    const k = keyInput.trim();
    if (!k) { toast("Paste your API key first, then press Save Key.", "err"); return; }
    await saveKeyValue(k, "manual");
  };

  // Paste button: read the clipboard, fill the box and save immediately.
  // readText() is called synchronously in the click handler — before any
  // await or state update — so it stays inside the user gesture, which
  // is what browsers require for clipboard access. Clipboard read is
  // still often blocked in Android in-app browsers / embedded frames;
  // then focus+select the box, keep a hint beside it, and the native
  // long-press Paste auto-saves via onKeyInputPaste below.
  const pasteKeyFromClipboard = () => {
    const fallback = () => {
      setClipboardBlocked(true);
      keyInputRef.current?.focus();
      keyInputRef.current?.select();
      toast("Browser blocked clipboard access. Long-press the box and tap Paste — it will save automatically.", "info");
    };
    if (!navigator.clipboard?.readText) { fallback(); return; }
    let readPromise: Promise<string>;
    try {
      readPromise = navigator.clipboard.readText();
    } catch {
      fallback();
      return;
    }
    setPastingKey(true);
    void (async () => {
      try {
        const text = await readPromise;
        const k = firstToken(text);
        if (!k) {
          keyInputRef.current?.focus();
          toast("Clipboard is empty — copy your API key first, then press Paste.", "err");
          return;
        }
        setKeyInput(k);
        await saveKeyValue(k, "paste");
      } catch {
        fallback();
      } finally {
        setPastingKey(false);
      }
    })();
  };

  // Normal paste into the box (Ctrl+V / long-press): if it looks like a
  // key, trim it and auto-save right away; anything else pastes normally.
  const onKeyInputPaste = (e: ReactClipboardEvent<HTMLInputElement>) => {
    const k = firstToken(e.clipboardData.getData("text"));
    if (!looksLikeApiKey(k)) return;
    e.preventDefault();
    setKeyInput(k);
    void saveKeyValue(k, "paste");
  };

  // Eye toggle: swaps eye <-> eye-off and password <-> text. When a saved
  // key was restored masked (box empty), showing reveals the actual saved
  // key in the box; hiding clears it back to the masked placeholder
  // without deleting the saved key.
  const toggleShowKey = () => {
    if (showKey) {
      if (savedKey && keyInput.trim() === savedKey) setKeyInput("");
      setShowKey(false);
    } else {
      if (!keyInput && savedKey) setKeyInput(savedKey);
      setShowKey(true);
    }
  };

  const removeKey = async () => {
    const cleared = await clearApiKey();
    savedKeyRef.current = "";
    setSavedKey(""); setKeyInput(""); setShowKey(false); setKeyStatus({ kind: "none", msg: "" });
    setModelOptions(MODELS); setModelsLive(false); setModelsUpdatedAt(null);
    if (settingsRef.current.autoModel || !MODELS.some((m) => m.id === settingsRef.current.model)) {
      patch({ model: DEFAULT_MODEL_ID });
    }
    toast(cleared
      ? "API key removed from this browser"
      : "API key cleared here, but browser storage could not be fully cleared — check private mode / site data settings.", cleared ? "info" : "err");
  };

  // Test Connection also saves: a freshly typed key is persisted first,
  // an already-saved key is re-persisted (heals a cleared store).
  const testKey = async () => {
    const typed = keyInput.trim();
    const k = typed || savedKey;
    if (!k) { toast("Enter or save an API key first.", "err"); return; }
    const persisted = await persistApiKey(k);
    savedKeyRef.current = k;
    if (typed) { setSavedKey(k); setKeyInput(""); setShowKey(false); }
    if (!persisted) { setStorageWarning(STORAGE_FAIL_MSG); toast(STORAGE_FAIL_MSG, "err"); }
    else setStorageWarning("");
    setKeyStatus({ kind: "testing", msg: "Testing connection and loading your models…" });
    try {
      const { selected } = await refreshModels(k);
      resolveLimitGate("new-key");
      const how = settingsRef.current.autoModel ? "Auto-selected model" : "Selected model (manual)";
      setKeyStatus({ kind: "ok", msg: persisted
        ? `Connection OK ✓ — API key saved in this browser (${maskKey(k)}). ${how}: ${selected.label}.`
        : `Connection OK ✓ (${how}: ${selected.label}), but the key could not be saved locally — see the warning below.` });
      toast(`Gemini connection OK ✓ — ${how.toLowerCase()}: ${selected.label}`, "ok");
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Connection failed";
      setKeyStatus({ kind: "err", msg: persisted ? `API key saved in this browser ✓ (${maskKey(k)}), but the connection test failed: ${msg}` : msg });
      toast(msg, "err");
    }
  };

  const refreshModelsButton = async () => {
    const k = savedKey || keyInput.trim();
    if (!k) {
      setModelOptions(MODELS);
      setModelsLive(false);
      if (settingsRef.current.autoModel) patch({ model: DEFAULT_MODEL_ID });
      toast("No API key saved yet — showing the default model (Gemini 3.5 Flash-Lite). Save your key and the models will load from your account.", "info");
      return;
    }
    try {
      const { models, selected } = await refreshModels(k);
      const how = settingsRef.current.autoModel ? "Auto-selected model" : "Selected model (manual)";
      toast(`Models refreshed ✓ ${models.length} available for your key — ${how.toLowerCase()}: ${selected.label}`, "ok");
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not refresh models.", "err");
    }
  };

  const setAutoModel = (on: boolean) => {
    if (on) {
      const best = pickDefaultModel(modelOptionsRef.current);
      patch({ autoModel: true, ...(best ? { model: best.id } : {}) });
      toast(best
        ? `Auto Model ON — auto-selected model: ${best.label}`
        : "Auto Model ON — the best model for your key will be picked automatically.", "ok");
    } else {
      patch({ autoModel: false });
      toast("Auto Model OFF — choose any model manually below.", "info");
    }
  };

  type RunResult = "done" | "failed" | "cancelled";

  const runItem = useCallback(async (
    id: string, s: Settings, key: string, signal?: AbortSignal,
  ): Promise<RunResult> => {
    // A file added while processing joins the queue immediately; wait until
    // its original bytes have been read before sending anything to Gemini.
    await preparePromisesRef.current.get(id)?.catch(() => { /* prepareFile never rejects */ });
    if (signal?.aborted) {
      updateItem(id, { status: "cancelled", error: "", startedAt: null });
      return "cancelled";
    }
    const found = itemsRef.current.find((x) => x.id === id);
    if (!found) return "failed";
    if (runningRef.current.has(id)) return "failed";
    runningRef.current.add(id);
    const item = { ...found, ...preparedRef.current.get(id) };
    let startedAt = Date.now();
    updateItem(id, { status: "processing", error: "", startedAt, durationMs: null });
    try {
      const hasImage = !!item.base64;
      const prompt = s.mode === "metadata"
        ? buildMetadataPrompt(s, item.fileName, item.kind, hasImage)
        : buildPromptPrompt(s, item.fileName, hasImage);
      let imageArg = hasImage ? { base64: item.base64 as string, mimeType: item.mimeType } : null;
      const sleep = (ms: number) => new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
      });
      const fallbackToast = (msg: string) => {
        const last = fallbackToastRef.current.get(msg) ?? 0;
        if (Date.now() - last < 10_000) return;
        fallbackToastRef.current.set(msg, Date.now());
        toast(msg, "info");
      };
      let converted = false;
      let refreshedList = false;
      let raw = "";
      // Outer loop = limit pauses. Inner loop (max 3 attempts) keeps the
      // existing behavior first: original file exactly as uploaded;
      // lossless-PNG retry if Gemini rejects the format; Auto Model
      // switch-and-retry when a model is missing / rate-limited / timed
      // out. Only when the limit is hit on every tried model (or the
      // manual model) does the file PAUSE — status back to Queued, never
      // Failed — until the wait ends, Resume Now is pressed, or a new
      // API key is saved. Cancel aborts the pause. Invalid-key never pauses.
      for (;;) {
        // Fresh model + key each round, so a key added during a pause (and
        // its auto-selected model) is what resumed files actually use.
        let model = settingsRef.current.model;
        const triedModels = new Set<string>([model]);
        let quotaPause: QuotaInfo | null = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            bumpUsage("requests");
            raw = await callGemini(savedKeyRef.current || key, model, prompt, imageArg, { signal });
            quotaPause = null;
            break;
          } catch (e) {
            if (signal?.aborted) throw e;
            if (!converted && imageArg && isUnsupportedMimeError(e)) {
              const file = fileRefs.current.get(id);
              if (!file) throw e;
              converted = true;
              const png = await renderLosslessPng(file);
              imageArg = png;
              updateItem(id, { base64: png.base64, mimeType: png.mimeType });
              fallbackToast(`Gemini does not accept ${item.fileName.split(".").pop()?.toUpperCase()} files directly — sending a lossless full-size PNG copy instead (no resizing, no quality loss).`);
              continue;
            }
            if (isQuotaError(e)) {
              const next = s.autoModel
                ? orderedAutoModels(modelOptionsRef.current).find((m) => !triedModels.has(m.id))
                : null;
              if (attempt === 2 || (s.autoModel && !next)) {
                quotaPause = e.quota;
                break;
              }
              // Brief jittered backoff so the 10 parallel retries do not
              // all hit Google in the same instant again.
              await sleep(2000 + Math.random() * 2000);
              if (signal?.aborted) throw e;
              if (next) {
                fallbackToast(`Rate limit on ${model} — Auto Model switched to ${next.label} and is retrying.`);
                model = next.id;
                triedModels.add(model);
                patch({ model: next.id });
              } else {
                fallbackToast(`Rate limit reached — waiting a moment and retrying ${item.fileName}…`);
              }
              continue;
            }
            if (attempt === 2 || !isRetryableModelError(e) || !s.autoModel) throw e;
            let candidates = modelOptionsRef.current;
            const notFound = e instanceof GeminiError
              && (e.status === 404 || /not found|not supported|does not exist/i.test(`${e.apiMessage} ${e.message}`));
            if (notFound && !refreshedList) {
              // The model may have been retired since the list was cached:
              // refresh the live list once (shared across parallel files) so a
              // replacement — including a brand-new model — is picked up.
              refreshedList = true;
              try {
                if (!errorRefreshRef.current) {
                  errorRefreshRef.current = refreshModels(savedKeyRef.current || key)
                    .finally(() => { errorRefreshRef.current = null; });
                }
                const refreshed = await errorRefreshRef.current as { models: ModelOption[] };
                candidates = refreshed.models;
              } catch { /* keep the cached list for the fallback below */ }
            }
            const next = orderedAutoModels(candidates).find((m) => !triedModels.has(m.id));
            if (!next) throw e;
            fallbackToast(`Model ${model} timed out or is unavailable — Auto Model switched to ${next.label} and is retrying.`);
            model = next.id;
            triedModels.add(model);
            patch({ model: next.id });
          }
        }
        if (!quotaPause) break;
        // Limit hit everywhere tried: pause this file (Queued, not Failed)
        // behind the shared banner gate until resume.
        updateItem(id, { status: "queued", error: "", startedAt: null });
        await waitForLimit(quotaPause, signal);
        if (signal?.aborted) throw new GeminiError("Cancelled.", 0, "cancelled");
        // Jitter so 10 resumed files do not all hit Google at once.
        await sleep(Math.random() * 2500);
        if (signal?.aborted) throw new GeminiError("Cancelled.", 0, "cancelled");
        startedAt = Date.now();
        updateItem(id, { status: "processing", error: "", startedAt });
      }
      const r = parseGenResult(raw, s);
      if (s.mode === "metadata" && !r.title) throw new Error("Gemini did not return a title — please Retry.");
      if (s.mode === "prompt" && !r.prompt) throw new Error("Gemini did not return a prompt — please Retry.");
      bumpUsage("files");
      updateItem(id, {
        status: "done", error: "", title: r.title, description: r.description,
        keywords: r.keywords.join(", "), category: r.category,
        prompt: r.prompt, negativePrompt: r.negativePrompt,
        startedAt: null, durationMs: Date.now() - startedAt,
      });
      return "done";
    } catch (e) {
      if (signal?.aborted || (e instanceof GeminiError && e.apiMessage === "cancelled")) {
        updateItem(id, { status: "cancelled", error: "", startedAt: null });
        return "cancelled";
      }
      updateItem(id, {
        status: "failed", startedAt: null,
        error: e instanceof Error ? e.message : "Processing failed",
      });
      return "failed";
    } finally {
      runningRef.current.delete(id);
    }
  }, [updateItem, patch, toast, refreshModels, bumpUsage, waitForLimit]);

  const processAll = async () => {
    if (!savedKey) { toast("Save your Gemini API key first — then you can process files.", "err"); openApiSettings(); return; }
    const isPending = (i: Item) =>
      i.status === "ready" || i.status === "queued" || i.status === "failed" || i.status === "cancelled";
    if (runningRef.current.size > 0) { toast("Files are already processing (or paused on the API limit) — wait, resume, or Cancel first.", "info"); return; }
    const initialPending = itemsRef.current.filter(isPending).length;
    if (!initialPending) { toast("There are no pending files to process.", "info"); return; }
    const controller = new AbortController();
    batchAbortRef.current = controller;
    processingAllRef.current = true;
    setProcessingAll(true);
    setProgress({ done: 0, total: initialPending });
    // UNLIMITED total (user request: "not limited"): 10 files process at a
    // time in a rolling window, the rest queue automatically, and files
    // added while processing join the queue and are processed too. The
    // batch ends only when the whole queue is done. Rate limits are
    // handled per file with backoff + Auto Model fallback.
    let result: UnlimitedQueueResult | undefined;
    try {
      result = await runUnlimitedQueue<Item>({
        limit: MAX_PARALLEL,
        pending: () => itemsRef.current.filter(isPending),
        keyOf: (i) => i.id,
        aborted: () => controller.signal.aborted,
        wakeSignal: batchWakeRef,
        onQueued: (item) => {
          if (item.status !== "queued") updateItem(item.id, { status: "queued", error: "" });
        },
        onProgress: (done, total) => setProgress({ done, total }),
        worker: async (item) =>
          (await runItem(item.id, settingsRef.current, savedKey, controller.signal)) === "done",
      });
    } finally {
      // Files added in the final instant, or still waiting when Cancel was
      // pressed, go back to Ready for the next Process All — never stuck
      // showing "Queued" with nothing running.
      const attempted = result?.attemptedIds;
      setItems((list) => list.map((i) => (i.status === "queued" && !attempted?.has(i.id)
        ? { ...i, status: "ready" as Status } : i)));
      processingAllRef.current = false;
      setProcessingAll(false);
      batchAbortRef.current = null;
      batchWakeRef.current = null;
    }
    if (!result) return;
    if (controller.signal.aborted) {
      toast(`Cancelled — ${result.ok}/${result.total} done. Remaining files are ready — press Process All to continue.`, "info");
    } else {
      toast(result.ok === result.total
        ? `All done ✓ ${result.ok}/${result.total} processed`
        : `Finished: ${result.ok}/${result.total} done, ${result.total - result.ok} failed — please Retry.`,
        result.ok ? "ok" : "err");
    }
  };

  const cancelBatch = () => {
    batchAbortRef.current?.abort();
    singleAbortRef.current?.abort();
    clearLimitGate();
    batchWakeRef.current?.();
    toast("Cancelling — stopping the current files…", "info");
  };

  const processOne = useCallback(async (id: string) => {
    if (!savedKey) { toast("Save your Gemini API key first.", "err"); openApiSettings(); return; }
    if (runningRef.current.has(id)) { toast("This file is already processing (or paused on the API limit).", "info"); return; }
    const controller = new AbortController();
    singleAbortRef.current = controller;
    try {
      const result = await runItem(id, settingsRef.current, savedKey, controller.signal);
      toast(result === "done" ? "Done ✓"
        : result === "cancelled" ? "Cancelled — press Process to try again."
        : "Failed — see the error on the card, then Retry.",
        result === "done" ? "ok" : "err");
    } finally {
      if (singleAbortRef.current === controller) singleAbortRef.current = null;
    }
  }, [savedKey, runItem, toast, openApiSettings]);

  const removeItem = useCallback((id: string) => {
    if (runningRef.current.has(id)) {
      toast("This file is processing (or paused on the API limit) — press Cancel first, then remove it.", "info");
      return;
    }
    const item = itemsRef.current.find((x) => x.id === id);
    if (item?.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(item.previewUrl);
    fileRefs.current.delete(id);
    preparePromisesRef.current.delete(id);
    preparedRef.current.delete(id);
    setItems((l) => l.filter((x) => x.id !== id));
    batchWakeRef.current?.();
  }, [toast]);

  const doneItems = items.filter((i) => i.status === "done");
  const counts = {
    total: items.length,
    processed: doneItems.length,
    pending: items.filter((i) => i.status === "ready" || i.status === "queued" || i.status === "processing" || i.status === "cancelled").length,
    failed: items.filter((i) => i.status === "failed").length,
  };
  const platform = platformById(settings.platform);
  const limitRemainingSec = limitState
    ? Math.max(0, Math.ceil((limitState.resumeAt - nowTick) / 1000)) : 0;
  const fmtCountdown = (sec: number) => {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s2 = sec % 60;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${String(s2).padStart(2, "0")}s`;
    return `${s2}s`;
  };

  const doCopy = useCallback(async (text: string, label: string) => {
    if (!text.trim()) { toast(`${label} is empty — process the file first.`, "err"); return; }
    toast(await copyText(text) ? `${label} copied ✓` : "Copy failed — select the text and copy it manually.", "ok");
  }, [toast]);

  const exportItems = doneItems.map((i) => ({
    fileName: i.fileName, title: i.title, description: i.description,
    keywords: i.keywords, category: i.category, prompt: i.prompt, negativePrompt: i.negativePrompt,
  }));

  // Filename matching: the CSV/TXT Filename is each file's exact original
  // basename with only the extension set by the Format selector, so it
  // matches the vector file of the same basename on the stock site.
  // Duplicates clash there (metadata is matched by filename), so they are
  // flagged on the cards, in a banner, and again at download — but never
  // block the download.
  const duplicateNames = duplicateExportNames(items.map((i) => i.fileName), settings.exportFormat);
  const duplicateKeys = new Set(duplicateNames.map((n) => n.toLowerCase()));
  const warnDuplicateDownload = () => {
    const dupDone = duplicateExportNames(doneItems.map((i) => i.fileName), settings.exportFormat);
    if (dupDone.length) {
      toast(`⚠ Duplicate CSV filename${dupDone.length > 1 ? "s" : ""}: ${dupDone.slice(0, 3).join(", ")}${dupDone.length > 3 ? ` +${dupDone.length - 3} more` : ""} — stock sites match metadata by filename, so rename the duplicated files before uploading.`, "info");
    }
  };

  const downloadCsv = () => {
    if (!doneItems.length) return;
    downloadText(`metagen-bd-${settings.mode === "prompt" ? "prompts" : settings.platform}.csv`, buildCsv(exportItems, settings), "text/csv;charset=utf-8");
    toast(`CSV downloaded ✓ (${platform.csvNote})`, "ok");
    warnDuplicateDownload();
  };
  const downloadTxt = () => {
    if (!doneItems.length) return;
    downloadText("metagen-bd-metadata.txt", buildTxt(exportItems, settings), "text/plain;charset=utf-8");
    toast("TXT downloaded ✓", "ok");
    warnDuplicateDownload();
  };

  const clearAll = () => {
    batchAbortRef.current?.abort();
    singleAbortRef.current?.abort();
    clearLimitGate();
    batchWakeRef.current?.();
    items.forEach((i) => { if (i.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(i.previewUrl); });
    fileRefs.current.clear();
    preparePromisesRef.current.clear();
    preparedRef.current.clear();
    setItems([]); setProgress({ done: 0, total: 0 });
    toast("All files cleared", "info");
  };

  const sliderPair = (minKey: "minTitle" | "minKeywords" | "minDesc", maxKey: "maxTitle" | "maxKeywords" | "maxDesc") => ({
    setMin: (v: number) => patch({ [minKey]: v, [maxKey]: Math.max(v, settings[maxKey]) } as Partial<Settings>),
    setMax: (v: number) => patch({ [maxKey]: v, [minKey]: Math.min(v, settings[minKey]) } as Partial<Settings>),
  });
  const titlePair = sliderPair("minTitle", "maxTitle");
  const kwPair = sliderPair("minKeywords", "maxKeywords");
  const descPair = sliderPair("minDesc", "maxDesc");

  const sidebar = (
    <div className="pb-8">
      <Section title="Mode Selection">
        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Mode Selection">
          <button type="button" role="radio" aria-checked={settings.mode === "metadata"} onClick={() => patch({ mode: "metadata" })}
            className={`flex items-center gap-2 rounded-lg border px-3 py-2.5 text-left text-sm font-semibold ${settings.mode === "metadata" ? "border-cyan-400 bg-cyan-600/80 text-white" : "border-[var(--border)] bg-[#0a1424] text-slate-300"}`}>
            <Icon d={I.image} size={16} /> Metadata
          </button>
          <button type="button" role="radio" aria-checked={settings.mode === "prompt"} onClick={() => patch({ mode: "prompt" })}
            className={`flex items-center gap-2 rounded-lg border px-3 py-2.5 text-left text-sm font-semibold ${settings.mode === "prompt" ? "border-cyan-400 bg-cyan-600/80 text-white" : "border-[var(--border)] bg-[#0a1424] text-slate-300"}`}>
            <Icon d={I.pen} size={16} /> Image to Prompt
          </button>
        </div>
        <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
          {settings.mode === "metadata" ? "Generates Title, Description and Keywords for stock sites." : "Generates an AI image prompt from your image (Midjourney, DALL·E and more)."}
        </p>
      </Section>

      {settings.mode === "metadata" ? (
        <>
          <Section title="Metadata Customization">
            <Slider label="Min Title Words" value={settings.minTitle} min={3} max={30} onChange={titlePair.setMin} />
            <Slider label="Max Title Words" value={settings.maxTitle} min={3} max={40} onChange={titlePair.setMax} />
            <Slider label="Min Keywords" value={settings.minKeywords} min={5} max={50} onChange={kwPair.setMin} />
            <Slider label="Max Keywords" value={settings.maxKeywords} min={5} max={50} onChange={kwPair.setMax} />
            <Slider label="Min Description Words" value={settings.minDesc} min={3} max={60} onChange={descPair.setMin} />
            <Slider label="Max Description Words" value={settings.maxDesc} min={3} max={80} onChange={descPair.setMax} />
          </Section>
          <Section title="Settings">
            <Toggle label="Single Word Keywords" checked={settings.singleWord} onChange={(v) => patch({ singleWord: v })} />
            <Toggle label="Silhouette" checked={settings.silhouette} onChange={(v) => patch({ silhouette: v })} />
            <Toggle label="Custom Prompt" checked={settings.customPromptOn} onChange={(v) => patch({ customPromptOn: v })} />
            {settings.customPromptOn && (
              <textarea aria-label="Custom prompt instruction" value={settings.customPrompt} rows={3}
                onChange={(e) => patch({ customPrompt: e.target.value })}
                placeholder="e.g. Focus on Halloween party use, mention sticker set in title…"
                className={`${inputCls} mb-2`} />
            )}
            <Toggle label="Transparent Background" checked={settings.backgroundRemove} onChange={(v) => patch({ backgroundRemove: v })} />
            <Toggle label="Prohibited Words" checked={settings.prohibitedOn} onChange={(v) => patch({ prohibitedOn: v })} />
            {settings.prohibitedOn && (
              <textarea aria-label="Prohibited words, comma separated" value={settings.prohibited} rows={2}
                onChange={(e) => patch({ prohibited: e.target.value })}
                placeholder="Separate with commas: ai, generated, cartoon…"
                className={`${inputCls} mb-2`} />
            )}
          </Section>
        </>
      ) : (
        <Section title="Prompt Settings">
          <LabeledSelect label="Prompt Type" value={settings.promptType}
            options={["Text-to-Image", "Midjourney", "DALL·E", "Stable Diffusion", "Adobe Firefly", "Leonardo / Ideogram"].map((v) => ({ value: v, label: v }))}
            onChange={(v) => patch({ promptType: v })} />
          <LabeledSelect label="Prompt Style" value={settings.promptStyle}
            options={["Auto (match image)", "Photorealistic", "Illustration", "Flat Vector", "3D Render", "Anime", "Watercolor", "Pixel Art", "Sticker / Die-cut"].map((v) => ({ value: v, label: v }))}
            onChange={(v) => patch({ promptStyle: v })} />
          <LabeledSelect label="Prompt Length" value={settings.promptLength}
            options={["Short", "Medium", "Detailed"].map((v) => ({ value: v, label: v }))}
            onChange={(v) => patch({ promptLength: v })} />
          <LabeledSelect label="Background" value={settings.promptBg}
            options={["Original", "White", "Transparent", "Scene"].map((v) => ({ value: v, label: v }))}
            onChange={(v) => patch({ promptBg: v })} />
          <label htmlFor="prompt-custom" className={labelCls}>Custom Instructions</label>
          <textarea id="prompt-custom" aria-label="Custom instructions for prompt" value={settings.promptCustom} rows={3}
            onChange={(e) => patch({ promptCustom: e.target.value })}
            placeholder="e.g. Make it a sticker sheet, pastel colors…"
            className={inputCls} />
        </Section>
      )}

      <Section title="Gemini Auto Model" icon={I.spark}>
        <Toggle label="Auto Model" checked={settings.autoModel} onChange={setAutoModel} />
        <p className="mb-3 text-xs leading-relaxed text-[var(--dim)]">
          {settings.autoModel
            ? "ON: the best available Gemini model for your API key is picked automatically. If it is unavailable or rate-limited while processing, the next best model is tried automatically."
            : "OFF: you choose the model yourself from the list below."}
        </p>
        <p role="status" className="mb-3 rounded-lg bg-cyan-500/10 px-3 py-2 text-[13px] font-semibold leading-relaxed text-cyan-200">
          {modelsLoading
            ? "Loading the models available to your API key…"
            : settings.autoModel
              ? `Auto-selected model: ${modelOptions.find((m) => m.id === settings.model)?.label ?? settings.model}`
              : `Selected model (manual): ${modelOptions.find((m) => m.id === settings.model)?.label ?? settings.model}`}
        </p>
        <LabeledSelect label="AI Model" value={settings.model} disabled={settings.autoModel}
          options={modelOptions.map((m) => ({ value: m.id, label: m.label }))}
          onChange={(v) => patch({ model: v })} />
        {settings.autoModel && (
          <p className="-mt-1 mb-3 text-xs leading-relaxed text-[var(--dim)]">
            Manual selection is disabled while Auto Model is ON — turn it OFF to choose a model yourself.
          </p>
        )}
        <button type="button" onClick={refreshModelsButton} disabled={modelsLoading}
          className="inline-flex items-center gap-2 rounded-lg border border-cyan-500/60 px-4 py-2 text-sm font-bold text-cyan-300 disabled:opacity-50">
          <span className={modelsLoading ? "spin inline-flex" : "inline-flex"}><Icon d={I.refresh} size={15} /></span>
          {modelsLoading ? "Refreshing…" : "Refresh Models"}
        </button>
        <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]" role="status">
          {modelsLive
            ? `✓ Models loaded from your API key (${modelOptions.length} available) — the list always matches your account.`
            : "Showing the default model (Gemini 3.5 Flash-Lite). Save your API key and the exact models available to your key will load automatically."}
          {modelsUpdatedAt && (
            <> Models updated: {new Date(modelsUpdatedAt).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}.</>
          )}
        </p>
        <p className="mt-2 rounded-lg bg-cyan-500/10 px-3 py-2 text-xs leading-relaxed text-cyan-100">
          <strong>New Gemini model in the future?</strong> You do not need to do anything. The model list
          refreshes automatically every week, and Auto Model always picks the best available model —
          a newer Flash-Lite or Flash will be selected on its own. Want it right away? Press
          <strong> Refresh Models</strong> above and the new model will appear instantly.
        </p>
      </Section>

      <Section title="API Key Settings" icon={I.key}>
        <label htmlFor="gemini-key" className={labelCls}>Gemini API Key</label>
        <div className="mb-2 flex items-stretch gap-2">
          <div className="relative min-w-0 flex-1">
            <input id="gemini-key" ref={keyInputRef} aria-label="Gemini API Key"
              type={showKey ? "text" : "password"} value={keyInput} autoComplete="off"
              onChange={(e) => setKeyInput(e.target.value)}
              onPaste={onKeyInputPaste}
              placeholder={savedKey ? `${maskKey(savedKey)} (saved in this browser — paste a new key here to replace it)` : "Paste your key here"}
              className={`${inputCls} h-full pr-11`} />
            <button type="button" aria-label={showKey ? "Hide API key" : "Show API key"}
              aria-pressed={showKey} data-icon={showKey ? "eye-off" : "eye"}
              title={showKey ? "Hide API key" : "Show API key"}
              onClick={toggleShowKey}
              className={`absolute right-1 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg ${showKey ? "text-cyan-300" : "text-slate-400"}`}>
              <Icon d={showKey ? I.eyeOff : I.eye} size={19} />
            </button>
          </div>
          <button type="button" onClick={pasteKeyFromClipboard} disabled={pastingKey}
            aria-label="Paste API key from clipboard"
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-cyan-500/60 px-3 py-2 text-sm font-bold text-cyan-300 disabled:opacity-50">
            <Icon d={I.clipboard} size={15} />
            {pastingKey ? "Pasting…" : "Paste"}
          </button>
        </div>
        {clipboardBlocked ? (
          <p role="alert" className="mb-2 rounded-lg border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-[13px] font-semibold leading-relaxed text-amber-200">
            Browser blocked clipboard access. Long-press the box and tap Paste — it will save automatically.
          </p>
        ) : (
          <p className="mb-2 text-xs leading-relaxed text-[var(--dim)]">
            Press <strong className="text-slate-300">Paste</strong> to fill and save your key automatically — or paste into the box and it saves on its own.
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={saveKey} className="rounded-lg bg-cyan-600 px-4 py-2 text-sm font-bold text-white">Save Key</button>
          <button type="button" onClick={testKey} disabled={keyStatus.kind === "testing"}
            className="rounded-lg border border-cyan-500/60 px-4 py-2 text-sm font-bold text-cyan-300 disabled:opacity-50">
            {keyStatus.kind === "testing" ? "Testing…" : "Test Connection"}
          </button>
          {savedKey && (
            <button type="button" onClick={removeKey} className="rounded-lg border border-rose-500/50 px-3 py-2 text-sm font-semibold text-rose-300">Remove Key</button>
          )}
        </div>
        <p role="status" className={`mt-2 text-[13px] leading-relaxed ${keyStatus.kind === "ok" ? "text-emerald-300" : keyStatus.kind === "err" ? "text-rose-300" : "text-[var(--dim)]"}`}>
          {keyStatus.msg || (savedKey ? `API key saved in this browser ✓ (${maskKey(savedKey)}) — restored automatically, no need to paste it again.` : "No API key set — you need a free Gemini key to process files.")}
        </p>
        {storageWarning && (
          <p role="alert" className="mt-2 rounded-lg border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-[13px] font-semibold leading-relaxed text-amber-200">
            {storageWarning}
          </p>
        )}
        <div className="mt-3 rounded-lg border border-[var(--border)] bg-[#0a1424] px-3 py-2.5" aria-label="Usage today in this browser">
          <p className="flex items-center gap-1.5 text-[13px] font-bold text-slate-200">
            <Icon d={I.gauge} size={15} /> Usage today (this browser only)
          </p>
          <p className="mt-1 text-sm leading-relaxed text-slate-300">
            <strong className="text-cyan-300">{usage.files}</strong> file{usage.files === 1 ? "" : "s"} processed ·{" "}
            <strong className="text-cyan-300">{usage.requests}</strong> requests
          </p>
          <p className="mt-0.5 text-xs leading-relaxed text-[var(--dim)]">
            Counted only in this browser — not your whole Google account. Resets{" "}
            {formatResetTime(nextPacificMidnight())} (midnight Pacific time), the same moment the daily API limit resets.{" "}
            <a href={RATE_LIMIT_URL} target="_blank" rel="noreferrer" className="font-semibold text-cyan-300 underline decoration-cyan-500/50 underline-offset-2">
              Check official usage
            </a>
          </p>
          {limitState && (
            <p role="alert" className="mt-1.5 text-[13px] font-bold leading-relaxed text-amber-300">
              {limitState.kind === "per-day" ? "Daily limit reached" : "API limit reached"} — processing is paused.
              {limitState.kind === "per-day"
                ? ` Wait for the reset (${formatResetTime(new Date(limitState.resumeAt))}) or add a new API key above.`
                : ` It will resume automatically in about ${fmtCountdown(limitRemainingSec)}, or add a new API key above.`}
            </p>
          )}
        </div>
        <a href="https://aistudio.google.com/app/apikey" target="_blank" rel="noreferrer"
          className="mt-1 inline-flex min-h-9 items-center gap-1.5 text-sm font-semibold text-cyan-300 underline decoration-cyan-500/50 underline-offset-4">
          <Icon d={I.key} size={15} /> Get free API Key (Google AI Studio)
        </a>
        <p className="mt-1 flex gap-1.5 text-xs leading-relaxed text-[var(--dim)]">
          <span className="mt-0.5 shrink-0"><Icon d={I.lock} size={13} /></span>
          Your key is saved only in this browser (local storage on this device) and restored automatically when you reopen the site — it is never sent to a server. Use Remove Key to delete it. Images go directly to Google Gemini using your key.
        </p>
      </Section>
    </div>
  );

  return (
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />

      {/* Header */}
      <header className="sticky top-0 z-30 border-b border-[var(--border)] bg-[#0b1526]/95 pt-safe sm:backdrop-blur">
        <div className="flex items-center gap-2 px-3 py-2 sm:gap-3 sm:px-4">
          <button type="button" aria-label={settings.sidebarOpen ? "Hide settings sidebar" : "Show settings sidebar"}
            onClick={() => patch({ sidebarOpen: !settings.sidebarOpen })}
            className="flex h-10 w-10 items-center justify-center rounded-lg border border-[var(--border)] text-slate-200">
            <Icon d={I.menu} size={19} />
          </button>
          <Logo />
          <div className="min-w-0 leading-tight">
            <p className="font-display text-lg font-extrabold tracking-tight sm:text-xl">
              <span className="text-cyan-400">Meta</span><span className="text-white">Gen</span>{" "}
              <span className="rounded-md bg-rose-500 px-1.5 py-0.5 align-middle text-[11px] font-extrabold text-white">BD</span>
            </p>
            <p className="hidden text-[11px] text-[var(--dim)] sm:block">Stock Metadata Generator · Title, Keywords & CSV from your images</p>
          </div>
          <div className="ml-auto flex items-center gap-2">
            {limitState && (
              <button type="button" aria-label="API limit reached — processing paused, view limit banner"
                onClick={() => document.getElementById("limit-banner")?.scrollIntoView({ behavior: "smooth", block: "center" })}
                className="inline-flex items-center gap-1.5 rounded-full bg-amber-400 px-3 py-1.5 text-xs font-extrabold text-black">
                <Icon d={I.warn} size={13} /> Limit reached
                {limitState.kind !== "per-day" && <span className="font-mono tabular-nums">{fmtCountdown(limitRemainingSec)}</span>}
              </button>
            )}
            <button type="button" onClick={openApiSettings} aria-label="API key status — open API key settings"
              className={`hidden items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-bold sm:inline-flex ${savedKey ? "bg-emerald-500/15 text-emerald-300" : "bg-amber-500/15 text-amber-300"}`}>
              <Icon d={I.key} size={13} /> {savedKey ? "API Key ✓" : "No API Key"}
            </button>
            <button type="button" aria-label="Reset settings to defaults"
              onClick={() => { patch({ ...DEFAULT_SETTINGS, sidebarOpen: settings.sidebarOpen, model: settings.model, autoModel: settings.autoModel }); toast("Settings reset to defaults (API key and model kept)", "info"); }}
              className="flex h-10 w-10 items-center justify-center rounded-lg border border-[var(--border)] text-slate-200">
              <Icon d={I.refresh} size={17} />
            </button>
            <button type="button" onClick={() => setHelpOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-600 px-3 py-2 text-sm font-bold text-white">
              <Icon d={I.help} size={16} /> <span className="hidden sm:inline">How to use</span><span className="sm:hidden">Help</span>
            </button>
          </div>
        </div>
      </header>

      <div className="flex items-start">
        {/* Sidebar */}
        {settings.sidebarOpen && (
          <button type="button" aria-label="Close settings sidebar" onClick={() => patch({ sidebarOpen: false })}
            className="fixed inset-0 z-30 bg-black/60 lg:hidden" style={{ minHeight: 0 }} />
        )}
        <aside aria-label="Settings sidebar"
          className={`fixed inset-y-0 left-0 z-40 w-[86vw] max-w-[340px] overflow-y-auto border-r border-[var(--border)] bg-[#0d1930] pt-safe transition-transform lg:sticky lg:top-[61px] lg:z-10 lg:h-[calc(100vh-61px)] lg:w-80 lg:max-w-none lg:shrink-0 lg:pt-0 ${settings.sidebarOpen ? "translate-x-0" : "-translate-x-full lg:hidden"}`}>
          <div className="flex items-center justify-between px-4 pb-1 pt-3 lg:hidden">
            <span className="flex items-center gap-2"><Logo size={30} /><span className="font-display font-extrabold">MetaGen BD</span></span>
            <button type="button" aria-label="Close sidebar" onClick={() => patch({ sidebarOpen: false })}
              className="flex h-10 w-10 items-center justify-center rounded-lg border border-[var(--border)]"><Icon d={I.x} size={18} /></button>
          </div>
          {sidebar}
        </aside>

        {/* Main */}
        <main className="min-w-0 flex-1 px-3 pb-28 pt-4 sm:px-5 lg:px-8">
          <div className="mx-auto max-w-4xl">
            {limitState && (
              <div id="limit-banner" role="alert" aria-live="assertive"
                className="sticky top-[68px] z-20 mb-4 rounded-2xl border-2 border-amber-400 bg-[#2a1c05] p-4 shadow-[0_12px_40px_rgba(0,0,0,.55)]">
                <div className="flex items-start gap-3">
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-amber-400 text-black">
                    <Icon d={I.warn} size={24} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <h3 className="font-display text-lg font-extrabold leading-snug text-amber-200">
                      {limitState.kind === "per-day"
                        ? "Daily API limit reached — processing paused"
                        : "API limit reached — processing paused"}
                    </h3>
                    {limitState.kind === "per-day" ? (
                      <p className="mt-1 text-sm leading-relaxed text-amber-100">
                        Your Gemini daily limit is finished{limitState.model ? ` for ${limitState.model}` : ""}.
                        It resets <strong>{formatResetTime(new Date(limitState.resumeAt))}</strong> (midnight
                        Pacific time, shown in your local time). <strong>Wait for the reset</strong> — processing
                        will resume automatically in about {fmtCountdown(limitRemainingSec)} —{" "}
                        <strong>or add a new API key</strong> to continue now.
                      </p>
                    ) : (
                      <p className="mt-1 text-sm leading-relaxed text-amber-100">
                        {limitState.kind === "per-minute"
                          ? <>Per-minute limit reached{limitState.model ? ` for ${limitState.model}` : ""}. </>
                          : <>Gemini is rate-limiting your key. </>}
                        <strong>Wait about {fmtCountdown(limitRemainingSec)}</strong> — processing will resume
                        automatically when the countdown ends. <strong>Or add a new API key</strong> to continue now.
                      </p>
                    )}
                    <p className="mt-1 text-[13px] leading-relaxed text-amber-200/80">
                      Your files are safe in the queue — nothing failed and nothing was lost.
                      Processed today in this browser: {usage.files} file{usage.files === 1 ? "" : "s"} · {usage.requests} requests.
                    </p>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button type="button" onClick={openApiSettings}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-amber-400 px-4 py-2 text-sm font-extrabold text-black">
                        <Icon d={I.key} size={15} /> Add New API Key
                      </button>
                      <button type="button" onClick={() => resolveLimitGate("manual")}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300/70 px-4 py-2 text-sm font-bold text-amber-100">
                        <Icon d={I.play} size={14} fill /> Resume Now
                      </button>
                      <a href={RATE_LIMIT_URL} target="_blank" rel="noreferrer"
                        className="inline-flex items-center gap-1.5 rounded-lg border border-amber-300/40 px-4 py-2 text-sm font-bold text-amber-200">
                        <Icon d={I.gauge} size={15} /> Check Usage
                      </a>
                      <button type="button" onClick={cancelBatch}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-rose-400/60 px-4 py-2 text-sm font-bold text-rose-200">
                        <Icon d={I.stop} size={13} fill /> Cancel
                      </button>
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-amber-200/70">
                      Note: a new key from the same Google project shares the same limit — create the key in a
                      different project to get a fresh limit. Your current key stays saved until the new one is saved;
                      saving it resumes the paused files automatically.
                    </p>
                  </div>
                  {limitState.kind !== "per-day" && (
                    <div className="shrink-0 text-center" aria-label={`Resuming in ${fmtCountdown(limitRemainingSec)}`}>
                      <p className="font-mono text-2xl font-extrabold tabular-nums text-amber-300">{fmtCountdown(limitRemainingSec)}</p>
                      <p className="text-[11px] font-bold uppercase tracking-wide text-amber-200/70">auto-resume</p>
                    </div>
                  )}
                </div>
              </div>
            )}
            {settings.mode === "metadata" && (
              <>
                <h2 className="text-center text-sm font-extrabold uppercase tracking-[0.2em] text-cyan-300">Platforms</h2>
                <div className="mt-3 flex flex-wrap justify-center gap-2" role="radiogroup" aria-label="Platforms">
                  {PLATFORMS.map((p) => {
                    const selected = settings.platform === p.id;
                    return (
                      <button key={p.id} type="button" role="radio" aria-checked={selected}
                        aria-label={`Platform ${p.label}`}
                        onClick={() => { patch({ platform: p.id as PlatformId }); toast(`${p.label} selected — CSV: ${p.csvNote}`, "info"); }}
                        className={`inline-flex items-center gap-2 rounded-full px-3.5 py-2 text-sm font-semibold transition-colors ${selected ? "bg-violet-700 text-white shadow-[0_0_0_1px_#a78bfa]" : "bg-[#16233a] text-slate-300"}`}>
                        <span aria-hidden="true" className="font-display text-[13px] font-extrabold" style={{ color: selected ? "#fff" : p.color }}>{p.mark}</span>
                        {p.label}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-2 text-center text-xs text-[var(--dim)]">{platform.label} CSV columns: {platform.csvNote}</p>
              </>
            )}
            {settings.mode === "prompt" && (
              <h2 className="text-center text-sm font-extrabold uppercase tracking-[0.2em] text-cyan-300">
                Image to Prompt · {settings.promptType}
              </h2>
            )}

            {!savedKey && (
              <div role="alert" className="mt-4 flex flex-col items-center gap-2 rounded-2xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-center sm:flex-row sm:text-left">
                <p className="flex-1 text-sm leading-relaxed text-amber-100">
                  <strong>Set your free Gemini API key first</strong> — processing will not run without it. Your key stays only in this browser.
                </p>
                <div className="flex shrink-0 gap-2">
                  <button type="button" onClick={openApiSettings} className="rounded-lg bg-amber-500 px-3.5 py-2 text-sm font-extrabold text-black">Set API Key</button>
                  <a href="https://aistudio.google.com/app/apikey" target="_blank" rel="noreferrer"
                    className="inline-flex items-center rounded-lg border border-amber-400/60 px-3.5 py-2 text-sm font-bold text-amber-200">Get free key</a>
                </div>
              </div>
            )}

            {/* Upload card — drag & drop is handled at window level (see the
                drag/drop effect above) so dropping anywhere works and the
                browser never navigates away to open the file. */}
            <div
              data-testid="upload-card"
              className={`relative mt-5 cursor-pointer rounded-3xl bg-gradient-to-br from-cyan-400 via-violet-500 to-rose-500 p-[2px] transition-shadow ${dragOver ? "shadow-[0_0_0_3px_rgba(34,211,238,.7)] sm:shadow-[0_0_0_3px_rgba(34,211,238,.7),0_0_45px_rgba(34,211,238,.45)]" : "sm:shadow-[0_18px_50px_rgba(0,0,0,.45)]"}`}>
              {/* Full-box click target: covers the whole card behind the
                  content, so clicking anywhere (background, icon, heading,
                  empty space) opens the picker. Keyboard: Tab to it, then
                  Enter/Space. The pill buttons sit above it and stop
                  propagation, so exactly one picker opens per click. */}
              <button type="button" data-testid="upload-box-button"
                aria-label="Choose files — click anywhere in this box to browse, or drag and drop files here"
                onClick={() => {
                  if (Date.now() - lastDropRef.current < 400) return;
                  allInput.current?.click();
                }}
                className="absolute inset-0 z-0 h-full w-full cursor-pointer rounded-3xl focus:outline-none focus-visible:ring-4 focus-visible:ring-cyan-300 focus-visible:ring-offset-2 focus-visible:ring-offset-[#050914]"
                style={{ minHeight: 0 }} />
              <div className={`pointer-events-none relative z-10 overflow-hidden rounded-[22px] px-4 py-10 text-center transition-colors ${dragOver ? "bg-cyan-950" : "bg-[#101a2e]"}`}>
                {dragOver && (
                  <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-cyan-500/15">
                    <span className="flex h-20 w-20 items-center justify-center rounded-full bg-cyan-500 text-white sm:shadow-[0_0_35px_rgba(34,211,238,.8)]">
                      <Icon d={I.upload} size={38} />
                    </span>
                    <span className="font-display text-2xl font-extrabold text-white">Drop files to upload</span>
                    <span className="text-sm font-semibold text-cyan-200">Images, vectors and videos — unlimited files, no total limit</span>
                  </div>
                )}
                <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-slate-800 text-slate-100 ring-1 ring-slate-600">
                  <Icon d={I.upload} size={30} />
                </div>
                <h3 className="font-display mt-4 text-2xl font-extrabold text-white">Choose Files</h3>
                <p className="mt-1 text-sm font-semibold text-cyan-200">Click anywhere in this box, or drag &amp; drop your files here</p>
                <p className="mt-0.5 text-sm text-[var(--dim)]">or paste with Ctrl+V — add unlimited files, as many as you want</p>
                <div className="mt-5 flex flex-wrap justify-center gap-2.5">
                  <button type="button" onClick={(e) => { e.stopPropagation(); imgInput.current?.click(); }}
                    className="pointer-events-auto inline-flex items-center gap-2 rounded-full bg-teal-500 px-6 py-2.5 font-bold text-white">
                    <Icon d={I.image} size={17} /> Images
                  </button>
                  <button type="button" onClick={(e) => { e.stopPropagation(); vecInput.current?.click(); }}
                    className="pointer-events-auto inline-flex items-center gap-2 rounded-full bg-cyan-500 px-6 py-2.5 font-bold text-white">
                    <Icon d={I.pen} size={17} /> Vectors
                  </button>
                  <button type="button" onClick={(e) => { e.stopPropagation(); vidInput.current?.click(); }}
                    className="pointer-events-auto inline-flex items-center gap-2 rounded-full bg-red-500 px-6 py-2.5 font-bold text-white">
                    <Icon d={I.film} size={17} /> Videos
                  </button>
                </div>
                <input ref={allInput} type="file" accept="image/*,video/*,.svg,.eps,.ai,.mov,.mkv,.avi" multiple className="hidden" aria-label="Upload files (images, vectors and videos)"
                  onChange={(e) => { if (e.target.files) void addFiles(e.target.files); e.target.value = ""; }} />
                <input ref={imgInput} type="file" accept="image/*" multiple className="hidden" aria-label="Upload images"
                  onChange={(e) => { if (e.target.files) void addFiles(e.target.files); e.target.value = ""; }} />
                <input ref={vecInput} type="file" accept=".svg,.eps,.ai,image/svg+xml" multiple className="hidden" aria-label="Upload vectors"
                  onChange={(e) => { if (e.target.files) void addFiles(e.target.files); e.target.value = ""; }} />
                <input ref={vidInput} type="file" accept="video/*,.mov,.mkv,.avi" multiple className="hidden" aria-label="Upload videos"
                  onChange={(e) => { if (e.target.files) void addFiles(e.target.files); e.target.value = ""; }} />
                <p className="mx-auto mt-6 flex max-w-md items-start justify-center gap-1.5 text-[13px] leading-relaxed text-slate-400">
                  <span className="mt-0.5 shrink-0"><Icon d={I.lock} size={14} /></span>
                  <span><strong className="text-slate-300">Privacy:</strong> files are never saved on a server. Images go directly to Google with your own Gemini key, in original quality — never compressed or resized — and nothing is kept after the metadata returns.</span>
                </p>
                <p className="font-display mt-3 font-bold text-slate-100">Process unlimited files in a single action</p>
                <p className="mt-1 text-sm text-slate-300">10 files process at a time, the rest queue automatically — no total limit. You can even add more files while processing.</p>
                <p className="mt-1 text-xs text-[var(--dim)]">JPG · PNG · WEBP · GIF · SVG · EPS · AI · MP4 · MOV · WEBM</p>
              </div>
            </div>

            {items.length === 0 && (
              <ol className="mx-auto mt-6 grid max-w-2xl gap-2 text-sm text-slate-300 sm:grid-cols-3">
                {["1. Save your free Gemini key (sidebar)", "2. Upload unlimited images, vectors or videos", "3. Process All → download the CSV"].map((step) => (
                  <li key={step} className="rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3.5 py-3 leading-relaxed">{step}</li>
                ))}
              </ol>
            )}

            {/* Generated data */}
            {items.length > 0 && (
              <section aria-label="Generated Data" className="mt-8">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="font-display text-xl font-extrabold text-white">Generated Data</h3>
                  <div className="ml-auto flex flex-wrap gap-1.5 text-xs font-bold">
                    <span className="rounded-full bg-slate-500/20 px-2.5 py-1 text-slate-200">Total {counts.total}</span>
                    <span className="rounded-full bg-emerald-500/20 px-2.5 py-1 text-emerald-300">Processed {counts.processed}</span>
                    <span className="rounded-full bg-amber-500/20 px-2.5 py-1 text-amber-300">Pending {counts.pending}</span>
                    <span className="rounded-full bg-rose-500/20 px-2.5 py-1 text-rose-300">Failed {counts.failed}</span>
                  </div>
                </div>

                <div className="mt-3 flex flex-wrap items-end gap-2">
                  {processingAll ? (
                    <button type="button" onClick={cancelBatch} aria-label="Cancel processing"
                      className="inline-flex items-center gap-2 rounded-xl bg-slate-700 px-5 py-2.5 font-extrabold text-white">
                      <Icon d={I.stop} size={15} fill /> Cancel ({progress.done}/{progress.total})
                    </button>
                  ) : (
                    <button type="button" onClick={processAll} disabled={!savedKey || counts.pending + counts.failed === 0}
                      aria-label="Process All files"
                      className="inline-flex items-center gap-2 rounded-xl bg-rose-500 px-5 py-2.5 font-extrabold text-white disabled:cursor-not-allowed disabled:opacity-40">
                      <Icon d={I.spark} size={17} /> Process All
                    </button>
                  )}
                  <div>
                    <label htmlFor="export-format" className="mb-0.5 block text-[11px] font-bold uppercase tracking-wide text-[var(--dim)]">Format (filename ext)</label>
                    <select id="export-format" aria-label="Export filename format" value={settings.exportFormat}
                      onChange={(e) => patch({ exportFormat: e.target.value as Settings["exportFormat"] })}
                      className="rounded-lg border border-[var(--border)] bg-[#0a1424] px-3 py-2 text-sm font-semibold text-slate-100">
                      <option value="none">None (original)</option>
                      <option value="eps">EPS</option>
                      <option value="ai">AI</option>
                    </select>
                  </div>
                  <button type="button" onClick={downloadCsv} disabled={!doneItems.length}
                    className="inline-flex items-center gap-2 rounded-xl bg-cyan-600 px-4 py-2.5 font-bold text-white disabled:opacity-40">
                    <Icon d={I.download} size={16} /> Download CSV
                  </button>
                  <button type="button" onClick={downloadTxt} disabled={!doneItems.length}
                    className="inline-flex items-center gap-2 rounded-xl border border-cyan-500/60 px-4 py-2.5 font-bold text-cyan-300 disabled:opacity-40">
                    <Icon d={I.download} size={16} /> TXT
                  </button>
                  <button type="button" disabled={!doneItems.length}
                    onClick={() => doCopy(buildTxt(exportItems, settings), "All metadata")}
                    className="inline-flex items-center gap-2 rounded-xl border border-[var(--border)] px-4 py-2.5 font-bold text-slate-200 disabled:opacity-40">
                    <Icon d={I.copy} size={16} /> Copy All
                  </button>
                  <button type="button" onClick={clearAll}
                    className="ml-auto inline-flex items-center gap-2 rounded-xl border border-rose-500/50 px-4 py-2.5 font-bold text-rose-300">
                    <Icon d={I.trash} size={16} /> Clear All
                  </button>
                </div>
                <p className="mt-2 text-[13px] leading-relaxed text-[var(--dim)]">
                  The CSV filename keeps your <strong className="text-slate-200">exact file name</strong> — only the extension changes with Format.
                  For vectors, keep the preview and vector names identical (e.g. <span className="font-mono text-slate-200">Halloween Stickers_01.jpg</span> +{" "}
                  <span className="font-mono text-slate-200">Halloween Stickers_01.eps</span>), select <strong className="text-slate-200">EPS</strong> or{" "}
                  <strong className="text-slate-200">AI</strong>, and the CSV filename will match your vector file exactly. Check “CSV filename” on each card before downloading.
                </p>
                {duplicateNames.length > 0 && (
                  <p role="alert" className="mt-2 rounded-lg bg-amber-500/10 px-3 py-2 text-[13px] font-semibold leading-relaxed text-amber-200">
                    ⚠ Duplicate CSV filename{duplicateNames.length > 1 ? "s" : ""}: {duplicateNames.slice(0, 5).join(", ")}{duplicateNames.length > 5 ? ` +${duplicateNames.length - 5} more` : ""}.
                    Stock sites match metadata by filename, so duplicates will clash — rename one of each duplicated pair (and its vector file) before uploading. You can still download.
                  </p>
                )}
                {!savedKey && <p className="mt-2 text-[13px] font-semibold text-amber-300">Process All is disabled — save your API key first (Set API Key above).</p>}
                {processingAll && progress.total > 0 && (
                  <div className="mt-3" role="progressbar" aria-valuenow={progress.done} aria-valuemax={progress.total} aria-label="Processing progress">
                    <div className="h-2.5 overflow-hidden rounded-full bg-slate-800">
                      <div className="h-full rounded-full bg-gradient-to-r from-cyan-400 to-violet-500 transition-[width] duration-300"
                        style={{ width: `${(progress.done / progress.total) * 100}%` }} />
                    </div>
                    <p className="mt-1 text-xs text-[var(--dim)]">Processing {progress.done}/{progress.total} — 10 files process at a time, the rest queue automatically — no total limit. You can add more files anytime; they join the queue. Please keep this page open, or press Cancel to stop.</p>
                  </div>
                )}

                <div className="mt-4 space-y-3">
                  {items.map((item) => (
                    <ItemCard key={item.id} item={item}
                      exportName={exportFileName(item.fileName, settings.exportFormat)}
                      duplicateExport={duplicateKeys.has(exportFileName(item.fileName, settings.exportFormat).toLowerCase())}
                      mode={settings.mode} platform={platform}
                      platformId={settings.platform} minTitle={settings.minTitle}
                      minKeywords={settings.minKeywords} maxKeywords={settings.maxKeywords}
                      processingAll={processingAll} onProcess={processOne} onRemove={removeItem}
                      onUpdate={updateItem} onCopy={doCopy} />
                  ))}
                </div>
              </section>
            )}

            <footer className="mt-10 flex items-center justify-center gap-2 pb-safe text-center text-xs text-[var(--dim)]">
              <Logo size={20} /> MetaGen BD — your Gemini key, your metadata. No login, free to use.
            </footer>
          </div>
        </main>
      </div>

      {/* Help modal */}
      {helpOpen && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-label="How to use MetaGen BD">
          <div className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-t-3xl border border-[var(--border)] bg-[#0d1930] p-5 pb-safe sm:rounded-3xl">
            <div className="flex items-center gap-2.5">
              <Logo size={34} />
              <h3 className="font-display text-lg font-extrabold">How to use MetaGen BD</h3>
              <button type="button" aria-label="Close help" onClick={() => setHelpOpen(false)}
                className="ml-auto flex h-10 w-10 items-center justify-center rounded-lg border border-[var(--border)]"><Icon d={I.x} size={18} /></button>
            </div>
            <ol className="mt-4 list-decimal space-y-3 pl-5 text-sm leading-relaxed text-slate-200">
              <li><strong>Get a free API key:</strong> open <a className="font-semibold text-cyan-300 underline" href="https://aistudio.google.com/app/apikey" target="_blank" rel="noreferrer">Google AI Studio</a>, sign in with your Gmail account and click “Create API key”. The free quota is enough to process many images.</li>
              <li><strong>Save the key:</strong> under “API Key Settings” in the sidebar, press the <em>Paste</em> button next to the key box (it fills and saves your copied key automatically), or paste into the box and it saves on its own — you can also type it and press <em>Save Key</em> (or <em>Test Connection</em> — both save it). The eye button shows or hides the key. The key is saved only in this browser and restored automatically when you reopen the site, so you never need to paste it again; use <em>Remove Key</em> to delete it. Default metadata limits: Title 8–22 words, Keywords 25–35, Description 18–32 words — change them with the sliders any time. <strong>Gemini Auto Model</strong> (sidebar) is ON by default — it picks the best model for your key automatically and switches to the next best if one is unavailable or rate-limited. Turn it OFF if you want to choose a model yourself.</li>
              <li><strong>Select a platform:</strong> AdobeStock, Shutterstock and more — title/keyword rules and CSV columns change to match the platform.</li>
              <li><strong>Upload files:</strong> click anywhere in the Choose Files box, drag &amp; drop files onto it, or paste with Ctrl+V — Images / Vectors (SVG, EPS, AI) / Videos. <strong>There is no limit on the total number of files</strong> — add as many as you want, in one go or a few at a time, even while processing is already running. Files are sent to Gemini in original quality, never compressed or resized. Use the sliders to set title and keyword word limits.</li>
              <li>Press <strong>Process All</strong> to <strong>process unlimited files in a single action</strong> — <strong>10 files process at a time, the rest queue automatically — no total limit</strong>. As each file finishes, the next queued file starts on its own until everything is done, including files you add mid-batch. Each card shows Queued / Processing with elapsed time, and <strong>Cancel</strong> stops the batch. Each file gets a Title, Description and Keywords — edit anything you like, then Copy.</li>
              <li><strong>Download the CSV</strong> and import it in the stock site’s contributor dashboard. <strong>Filename matching:</strong> stock sites attach metadata by filename, so keep your preview and vector file names <strong>identical — only the extension differs</strong> (e.g. <span className="font-mono">Halloween Stickers_01.jpg</span> for generating metadata and <span className="font-mono">Halloween Stickers_01.eps</span> as the vector file). Select <strong>EPS</strong> or <strong>AI</strong> under Format and the CSV filename keeps your exact file name with that extension, matching your vector file. Each card shows its “CSV filename” so you can verify the match before downloading, and duplicates are flagged with a warning because they clash on stock sites.</li>
              <li>Use <strong>Image to Prompt</strong> mode to turn an image into a Midjourney / DALL·E prompt.</li>
            </ol>
            <div className="mt-4 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-3 text-[13px] leading-relaxed text-amber-100">
              <p className="font-extrabold">API limit indicator — wait, or add a new key</p>
              <p className="mt-1">
                Gemini’s free tier has a <strong>per-minute limit</strong> and a <strong>daily limit</strong>. Auto Model
                first switches to the next best model automatically. If every tried model is limited, processing{" "}
                <strong>pauses</strong> (your files stay safely in the queue — they do not fail) and an amber{" "}
                <strong>“API limit reached”</strong> banner appears:
              </p>
              <ul className="mt-1.5 list-disc space-y-1 pl-5">
                <li><strong>Per-minute limit:</strong> just <strong>wait</strong> — the banner counts down and processing resumes automatically.</li>
                <li><strong>Daily limit:</strong> it resets at <strong>midnight Pacific time</strong> (the banner shows the reset time in your local time; in Bangladesh that is 2:00 PM in winter, 1:00 PM in summer). Wait for the reset and it resumes automatically, <strong>or add a new API key</strong> to continue now — saving the new key resumes the paused files with it.</li>
                <li>A new key from the <strong>same Google project shares the same limit</strong> — create the key in a different project for a fresh limit.</li>
                <li><strong>Check Usage</strong> on the banner opens Google AI Studio’s official rate-limit page. The sidebar also counts files/requests processed today in this browser only.</li>
              </ul>
            </div>
            <p className="mt-3 rounded-xl bg-cyan-500/10 px-3.5 py-3 text-[13px] leading-relaxed text-cyan-100">
              <strong>When Google releases a new Gemini model, you do not need to do anything:</strong> the model list refreshes automatically every week and Auto Model picks the best one on its own — or press Refresh Models in the Gemini Auto Model section to get it instantly.
            </p>
            <button type="button" onClick={() => setHelpOpen(false)} className="mt-4 w-full rounded-xl bg-cyan-600 py-3 font-extrabold text-white">Got it — let’s start</button>
          </div>
        </div>
      )}

      {/* Toasts */}
      <div className="pointer-events-none fixed bottom-safe-offset-4 right-3 z-50 flex w-[min(92vw,360px)] flex-col gap-2" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} role="status"
            className={`toast-in pointer-events-auto flex items-start gap-2 rounded-xl border px-3.5 py-3 text-sm leading-relaxed shadow-xl ${t.kind === "ok" ? "border-emerald-500/50 bg-[#0a2418] text-emerald-100" : t.kind === "err" ? "border-rose-500/50 bg-[#2a0f16] text-rose-100" : "border-[var(--border)] bg-[#101c33] text-slate-100"}`}>
            <span className="mt-0.5 shrink-0"><Icon d={t.kind === "ok" ? I.check : I.spark} size={15} /></span>
            <span>{t.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
