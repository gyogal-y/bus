const URLS = {
  annual: "https://apis.data.go.kr/1613000/RoutebyStopTripVolume/getAnnualRoutebyStopTripVolume",
  monthly: "https://apis.data.go.kr/1613000/RoutebyStopTripVolume/getMonthlyRoutebyStopTripVolume",
  daily: "https://apis.data.go.kr/1613000/RoutebyStopTripVolume/getDailyRoutebyStopTripVolume",
};

const PROXY_BASE_URL = "https://bus-api-proxy.gyogael.workers.dev";
const TURNSTILE_SITE_KEY = "0x4AAAAAAHCgzjRQkl5MGszv";

const NUM_OF_ROWS = 1000;
const MAX_DAILY_RANGE = 31;
const MAX_ROUTES = 30;
const NON_AUTO_GU_PREFIXES = new Set([
  "4111", "4113", "4117", "4119", "4127", "4128", "4146", "4159",
  "4311", "4413", "4511", "5211", "4711", "4812",
]);
const OWN_KEY_TRAFFIC_LIMIT = 1000;
const BROWSER_CACHE_NAME = "bus-viewer-cache-v2";
const BROWSER_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24시간
const BROWSER_CACHE_MAX_ENTRIES = 2000;
const HISTORY_STORAGE_KEY = "bus_viewer_history_v1";
const MAX_HISTORY_ENTRIES = 30;

const TIME_ZONES = [
  ...Array.from({ length: 20 }, (_, i) => String(i + 4).padStart(2, "0")),
  ...Array.from({ length: 4 }, (_, i) => String(i).padStart(2, "0")),
];

class TrafficExceededError extends Error {
  constructor() {
    super("Traffic exceeded");
    this.name = "TrafficExceededError";
  }
}

class RateLimitedError extends Error {
  constructor(msg) {
    super(msg || "Rate limited");
    this.name = "RateLimitedError";
  }
}

class BotCheckError extends Error {
  constructor(msg) {
    super(msg || "Bot check required");
    this.name = "BotCheckError";
  }
}

class QueryAbortedError extends Error {
  constructor() {
    super("Query aborted");
    this.name = "QueryAbortedError";
  }
}

let stationLookup = null;
let routeList = [];
let routeByIdMap = new Map();
let regionCodeNameMap = new Map();
let routeRegionAutoMap = new Map();      // exact rtd_id -> string[]
let routeRegionAutoNormMap = new Map();  // stripLeadingZeros(rtd_id) -> string[]
let routeRegionAutoLoaded = false;
let selectedRoutes = []; // [{ id, no, nm }]
let routeRegionOverrides = new Map(); // routeId -> { add: string[], remove: string[] }
let regionModalTargetRouteId = null; // null이면 기본 지역코드 편집, 문자열이면 특정 노선 추가 지역코드 편집
let currentMode = "daily";
let routeMergeGroups = []; // [{ id, mainId, branchIds: string[] }]
let activeMergeGroupId = null;
let lastResult = null;
let collapsedRoutes = new Set();
let manualOpsValues = new Map(); // `${routeId}|${metricType}|${goffCol}` -> number
let isRunning = false;
let activeQueryAbortController = null;
let proxySessionToken = "";
let proxySessionExpiresAt = 0;
let turnstileWidgetId = null;
let turnstileToken = "";
const TURBO_CONCURRENCY = 2;
let adminAuthenticated = false;
let turboEnabled = false;
let lastTurboSlotTime = 0;
let turboCooldownUntil = 0;
let turboGapMs = 150;
let turboInFlight = 0;
const turboWaitQueue = [];

// --- Utilities ---
function normalizeServiceKey(key) {
  const trimmed = key.trim();
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return trimmed;
  }
}

function parseCodes(rawText) {
  const tokens = String(rawText || "").trim().split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
  return [...new Set(tokens)];
}

function stripLeadingZeros(val) {
  const s = String(val ?? "").trim();
  if (!s) return "";
  return s.replace(/^0+/, "") || "0";
}

function getDefaultDays(mode, year, month) {
  if (mode === "annual") {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || (year % 400 === 0);
    return isLeap ? 366 : 365;
  }
  return new Date(year, month, 0).getDate();
}

function todayKstString() {
  const now = new Date();
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return kst.toISOString().slice(0, 10);
}

function shiftDateStr(dateStr, deltaDays) {
  const d = new Date(`${dateStr}T00:00:00`);
  d.setDate(d.getDate() + deltaDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function simpleHash(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

function isProxyConfigured() {
  return (
    typeof PROXY_BASE_URL === "string" &&
    PROXY_BASE_URL.startsWith("https://") &&
    !PROXY_BASE_URL.includes("YOUR_WORKER_NAME")
  );
}

function isTurnstileConfigured() {
  return (
    typeof TURNSTILE_SITE_KEY === "string" &&
    TURNSTILE_SITE_KEY.trim().length > 0 &&
    !TURNSTILE_SITE_KEY.includes("YOUR_TURNSTILE_SITE_KEY")
  );
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeFilenamePart(str) {
  return String(str ?? "").replace(/[\\/:*?"<>|]/g, "_");
}

function buildResultFilename(routes, periodTag) {
  const firstNo = routes[0] ? (routes[0].no || routes[0].id) : "bus";
  const safeFirst = sanitizeFilenamePart(firstNo);
  const prefix = routes.length > 1 ? `${safeFirst}(외${routes.length - 1})` : safeFirst;
  return `${prefix}_${periodTag}.xlsx`;
}

// --- Manual Ops Helpers (대당/회당 하차 칼럼 수동 입력) ---
function manualOpsKey(routeId, metricType, goffCol) {
  return `${routeId}|${metricType}|${goffCol}`;
}

function getManualOpsValue(routeId, metricType, goffCol) {
  const val = manualOpsValues.get(manualOpsKey(routeId, metricType, goffCol));
  return Number.isFinite(val) && val > 0 ? val : null;
}

function setManualOpsValue(routeId, metricType, goffCol, rawValue) {
  const key = manualOpsKey(routeId, metricType, goffCol);
  const trimmed = String(rawValue ?? "").trim();
  if (!trimmed) {
    manualOpsValues.delete(key);
    return null;
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) {
    manualOpsValues.delete(key);
    return null;
  }
  manualOpsValues.set(key, n);
  return n;
}

// --- Route-Specific Region Overrides (노선별 지역코드 조정) ---
function buildRegionNameMap() {
  regionCodeNameMap = new Map();
  const dicts = [];
  if (typeof CURRENT_REGIONS !== "undefined") dicts.push(CURRENT_REGIONS);
  if (typeof PAST_REGIONS !== "undefined") dicts.push(PAST_REGIONS);
  for (const dict of dicts) {
    for (const [sido, districts] of Object.entries(dict)) {
      for (const [name, code] of Object.entries(districts)) {
        if (!regionCodeNameMap.has(code)) {
          regionCodeNameMap.set(code, name === sido ? sido : name);
        }
      }
    }
  }
}

function formatRegionLabel(code) {
  const nm = regionCodeNameMap.get(code);
  return nm ? `${nm} (${code})` : code;
}

function cloneOverridesMap(srcMap) {
  const copy = new Map();
  for (const [rid, ov] of srcMap.entries()) {
    if (!ov) continue;
    const add = Array.isArray(ov.add) ? [...new Set(ov.add)] : [];
    const remove = Array.isArray(ov.remove) ? [...new Set(ov.remove)] : [];
    if (add.length || remove.length) {
      copy.set(rid, { add, remove });
    }
  }
  return copy;
}

function serializeOverridesMap(srcMap) {
  const obj = {};
  for (const [rid, ov] of srcMap.entries()) {
    if (!ov) continue;
    const add = [...new Set(ov.add || [])];
    const remove = [...new Set(ov.remove || [])];
    if (add.length || remove.length) {
      obj[rid] = { add, remove };
    }
  }
  return obj;
}

function deserializeOverridesObj(obj) {
  const map = new Map();
  if (!obj || typeof obj !== "object") return map;
  for (const [rid, ov] of Object.entries(obj)) {
    if (!ov || typeof ov !== "object") continue;
    const add = Array.isArray(ov.add) ? [...new Set(ov.add.map(String))] : [];
    const remove = Array.isArray(ov.remove) ? [...new Set(ov.remove.map(String))] : [];
    if (add.length || remove.length) {
      map.set(rid, { add, remove });
    }
  }
  return map;
}

function isAutoAssignRegion() {
  const el = document.getElementById("autoAssignRegion");
  return !!(el && el.checked);
}

function getAutoRegionsForRoute(routeId) {
  const id = String(routeId || "").trim();
  if (!id) return [];
  const exact = routeRegionAutoMap.get(id);
  if (exact) return [...exact];
  const norm = stripLeadingZeros(id);
  const byNorm = routeRegionAutoNormMap.get(norm);
  return byNorm ? [...byNorm] : [];
}

function getBaseSggListForRoute(routeId, manualBaseSggList, useAuto = isAutoAssignRegion()) {
  if (useAuto) {
    return getAutoRegionsForRoute(routeId);
  }
  return [...(manualBaseSggList || [])];
}

function isMissingDataSearchEnabled() {
  const el = document.getElementById("missingDataSearch");
  return !!(el && el.checked);
}

function expandMissingDataRegions(sggList) {
  const out = [];
  const seen = new Set();
  const addCode = c => {
    if (c && !seen.has(c)) {
      seen.add(c);
      out.push(c);
    }
  };

  let hasIncheonOrGyeonggi = false;
  for (const raw of (sggList || [])) {
    const code = String(raw || "").trim();
    if (!code) continue;
    addCode(code);
    if (/^\d{5}$/.test(code)) {
      const sido2 = code.slice(0, 2);
      if (sido2 === "28" || sido2 === "41") {
        hasIncheonOrGyeonggi = true;
      }
      addCode(`${sido2}000`);
      const prefix4 = code.slice(0, 4);
      if (NON_AUTO_GU_PREFIXES.has(prefix4)) {
        addCode(`${prefix4}0`);
      }
    }
  }
  if (hasIncheonOrGyeonggi) {
    addCode("11000");
  }
  return out;
}

function getEffectiveSggListForRoute(
  routeId,
  manualBaseSggList,
  overridesMap = routeRegionOverrides,
  useAuto = isAutoAssignRegion(),
  useMissingSearch = false
) {
  const baseList = getBaseSggListForRoute(routeId, manualBaseSggList, useAuto);
  const ov = overridesMap && overridesMap.get(routeId);
  let out = baseList;
  if (ov) {
    const removeSet = new Set(ov.remove || []);
    out = baseList.filter(c => !removeSet.has(c));
    const outSet = new Set(out);
    for (const c of (ov.add || [])) {
      if (!outSet.has(c)) {
        out.push(c);
        outSet.add(c);
      }
    }
  }
  return useMissingSearch ? expandMissingDataRegions(out) : out;
}

function syncAutoRegionUI() {
  const useAuto = isAutoAssignRegion();
  const sggInput = document.getElementById("sggInput");
  const openRegionBtn = document.getElementById("openRegionBtn");
  const summaryEl = document.getElementById("autoRegionSummary");

  if (sggInput) sggInput.style.display = useAuto ? "none" : "block";
  if (openRegionBtn) openRegionBtn.style.display = useAuto ? "none" : "inline-block";

  if (summaryEl) {
    if (!useAuto) {
      summaryEl.style.display = "none";
      summaryEl.innerHTML = "";
    } else {
      summaryEl.style.display = "block";
      if (!selectedRoutes.length) {
        summaryEl.textContent = "노선을 선택하면 지역 코드가 자동 배정됩니다.";
      } else if (!routeRegionAutoLoaded) {
        summaryEl.textContent = "지역 코드 데이터를 불러오는 중입니다...";
      } else {
        const missingRoutes = [];
        let totalRegions = 0;
        for (const r of selectedRoutes) {
          const eff = getEffectiveSggListForRoute(r.id, [], routeRegionOverrides, true, false);
          totalRegions += eff.length;
          if (eff.length === 0) missingRoutes.push(r.no || r.id);
        }
        summaryEl.innerHTML = "";
        const infoDiv = document.createElement("div");
        infoDiv.textContent = `${selectedRoutes.length}개 노선 · 총 ${totalRegions}건 자동 배정됨`;
        summaryEl.appendChild(infoDiv);
        if (missingRoutes.length) {
          const warnDiv = document.createElement("div");
          warnDiv.className = "auto-region-warn";
          warnDiv.textContent = `자동 배정 정보 없음: ${missingRoutes.join(", ")}`;
          summaryEl.appendChild(warnDiv);
        }
      }
    }
  }
  updateRouteRegionButtonBadge();
}

function pruneRouteRegionOverrides() {
  const activeIds = new Set(selectedRoutes.map(r => r.id));
  for (const rid of [...routeRegionOverrides.keys()]) {
    if (!activeIds.has(rid)) {
      routeRegionOverrides.delete(rid);
    }
  }
  syncAutoRegionUI();
}

function updateRouteRegionButtonBadge() {
  const btn = document.getElementById("openRouteRegionBtn");
  if (!btn) return;
  const useAuto = isAutoAssignRegion();
  const manualBase = parseCodes(document.getElementById("sggInput")?.value || "");
  let activeOverrideCount = 0;
  for (const r of selectedRoutes) {
    const ov = routeRegionOverrides.get(r.id);
    if (!ov) continue;
    const baseSet = new Set(getBaseSggListForRoute(r.id, manualBase, useAuto));
    const effAdd = (ov.add || []).filter(c => !baseSet.has(c));
    const effRemove = (ov.remove || []).filter(c => baseSet.has(c));
    if (effAdd.length > 0 || effRemove.length > 0) {
      activeOverrideCount++;
    }
  }
  btn.textContent = activeOverrideCount > 0 ? `노선별 조정 (${activeOverrideCount})` : "노선별 조정";
  btn.classList.toggle("btn-has-override", activeOverrideCount > 0);
}

// --- 24-Hour Atomic Browser Cache (요청 단위 캐싱, 키/토큰 미포함) ---
function buildAtomicCacheUrl(mode, rteId, sggCd, dateVal) {
  const params = new URLSearchParams({
    rte: String(rteId),
    sgg: String(sggCd),
    d: String(dateVal),
  });
  return `https://bus-viewer.local/atomic/${mode}?${params.toString()}`;
}

async function readAtomicCache(cacheUrl) {
  if (typeof window === "undefined" || !("caches" in window)) return null;
  try {
    const cache = await caches.open(BROWSER_CACHE_NAME);
    const res = await cache.match(cacheUrl);
    if (!res) return null;
    const payload = await res.json();
    if (!payload || typeof payload.cachedAt !== "number" || !Array.isArray(payload.items)) {
      await cache.delete(cacheUrl);
      return null;
    }
    if (Date.now() - payload.cachedAt > BROWSER_CACHE_TTL_MS) {
      await cache.delete(cacheUrl);
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

async function writeAtomicCache(cacheUrl, items) {
  if (typeof window === "undefined" || !("caches" in window)) return;
  try {
    const cache = await caches.open(BROWSER_CACHE_NAME);
    const payload = { cachedAt: Date.now(), items };
    const res = new Response(JSON.stringify(payload), {
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
    await cache.put(cacheUrl, res);
  } catch {}
}

async function pruneAtomicCacheIfNeeded() {
  if (typeof window === "undefined" || !("caches" in window)) return;
  try {
    const cache = await caches.open(BROWSER_CACHE_NAME);
    const keys = await cache.keys();
    if (keys.length <= BROWSER_CACHE_MAX_ENTRIES) return;
    const metas = [];
    for (const req of keys) {
      const matched = await cache.match(req);
      if (!matched) continue;
      const data = await matched.json().catch(() => null);
      const ts = data && typeof data.cachedAt === "number" ? data.cachedAt : 0;
      if (!ts || Date.now() - ts > BROWSER_CACHE_TTL_MS) {
        await cache.delete(req);
      } else {
        metas.push({ req, ts });
      }
    }
    if (metas.length > BROWSER_CACHE_MAX_ENTRIES) {
      metas.sort((a, b) => a.ts - b.ts);
      const removeCount = metas.length - BROWSER_CACHE_MAX_ENTRIES;
      for (let i = 0; i < removeCount; i++) {
        await cache.delete(metas[i].req);
      }
    }
  } catch {}
}

// --- Query History (24시간, localStorage) ---
function loadHistoryList() {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_STORAGE_KEY) || "[]");
    if (!Array.isArray(raw)) return [];
    const now = Date.now();
    const valid = raw.filter(h => h && typeof h.ts === "number" && now - h.ts <= BROWSER_CACHE_TTL_MS);
    if (valid.length !== raw.length) {
      localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(valid));
    }
    return valid;
  } catch {
    return [];
  }
}

function saveHistoryList(list) {
  try {
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(list.slice(0, MAX_HISTORY_ENTRIES)));
  } catch {}
}

function saveHistoryEntry(entry) {
  const list = loadHistoryList();
  const key = JSON.stringify({
    mode: entry.mode,
    routes: entry.routes.map(r => r.id),
    useAutoRegion: !!entry.useAutoRegion,
    sggList: [...entry.sggList].sort(),
    routeRegionOverrides: entry.routeRegionOverrides || {},
    missingDataSearch: !!entry.missingDataSearch,
    compareYoY: entry.compareYoY,
    year: entry.year,
    month: entry.month,
    startStr: entry.startStr,
    endStr: entry.endStr,
  });
  const filtered = list.filter(item => item.dedupeKey !== key);
  filtered.unshift({ ...entry, dedupeKey: key, id: String(Date.now()) + Math.random().toString(36).slice(2, 6), ts: Date.now() });
  saveHistoryList(filtered);
}

// --- Turnstile & Proxy Session ---
function mountTurnstileIfNeeded() {
  const wrap = document.getElementById("turnstileWrap");
  if (!wrap) return;
  if (isUsingOwnKey() || !isTurnstileConfigured()) {
    wrap.style.display = "none";
    return;
  }
  wrap.style.display = "block";
  if (turnstileWidgetId !== null) return;
  if (typeof window.turnstile === "undefined") {
    setTimeout(mountTurnstileIfNeeded, 300);
    return;
  }
  turnstileWidgetId = window.turnstile.render("#turnstileWidget", {
    sitekey: TURNSTILE_SITE_KEY,
    theme: "light",
    size: "flexible",
    callback: token => { turnstileToken = token || ""; },
    "expired-callback": () => { turnstileToken = ""; },
    "error-callback": () => { turnstileToken = ""; },
  });
}

async function ensureProxySession() {
  if (isUsingOwnKey() || !isProxyConfigured() || !isTurnstileConfigured()) return;
  if (proxySessionToken && Date.now() < proxySessionExpiresAt - 30000) return;

  if (!turnstileToken && typeof window.turnstile !== "undefined" && turnstileWidgetId !== null) {
    turnstileToken = window.turnstile.getResponse(turnstileWidgetId) || "";
  }
  if (!turnstileToken) {
    throw new BotCheckError("보안 확인을 완료한 뒤 다시 조회해 주세요.");
  }

  const res = await fetch(`${PROXY_BASE_URL.replace(/\/+$/, "")}/session`, {
    method: "POST",
    body: new URLSearchParams({ token: turnstileToken }),
    cache: "no-store",
  });
  const data = await res.json().catch(() => ({}));
  turnstileToken = "";
  if (typeof window.turnstile !== "undefined" && turnstileWidgetId !== null) {
    window.turnstile.reset(turnstileWidgetId);
  }
  if (res.status === 429) {
    throw new RateLimitedError("짧은 시간에 너무 많은 요청이 발생했습니다. 잠시 후 다시 시도해 주세요.");
  }
  if (!res.ok || !data.token) {
    throw new BotCheckError("보안 확인에 실패했습니다. 잠시 후 다시 시도해 주세요.");
  }
  proxySessionToken = data.token;
  proxySessionExpiresAt = Number(data.expiresAt) || (Date.now() + 14 * 60 * 1000);
}

// --- Traffic Counter (개인 API키 전용, localStorage, KST 자정 초기화) ---
const TRAFFIC_STORAGE_KEY = "bus_trip_traffic_v1";

function loadTrafficStore() {
  const today = todayKstString();
  try {
    const parsed = JSON.parse(localStorage.getItem(TRAFFIC_STORAGE_KEY) || "{}");
    if (parsed.date === today && parsed.counts) return parsed;
  } catch {}
  return { date: today, counts: {} };
}

function saveTrafficStore(store) {
  try {
    localStorage.setItem(TRAFFIC_STORAGE_KEY, JSON.stringify(store));
  } catch {}
}

function isUsingOwnKey() {
  const el = document.getElementById("useOwnKey");
  return !!(el && el.checked);
}

function getOwnTrafficCount(serviceKey, mode) {
  const store = loadTrafficStore();
  if (!serviceKey.trim()) return 0;
  const kh = simpleHash(normalizeServiceKey(serviceKey));
  return store.counts[`${kh}_${mode}`] || 0;
}

function incrementOwnTraffic(serviceKey, mode) {
  const store = loadTrafficStore();
  const kh = simpleHash(normalizeServiceKey(serviceKey));
  const k = `${kh}_${mode}`;
  store.counts[k] = (store.counts[k] || 0) + 1;
  saveTrafficStore(store);
  renderTraffic();
}

function renderTraffic() {
  const box = document.getElementById("trafficBox");
  if (!isUsingOwnKey()) {
    box.style.display = "none";
    return;
  }
  box.style.display = "block";
  const key = document.getElementById("apiKeyInput").value;
  const d = getOwnTrafficCount(key, "daily");
  const m = getOwnTrafficCount(key, "monthly");
  const a = getOwnTrafficCount(key, "annual");
  box.innerHTML =
    `<strong>오늘 사용한 트래픽</strong>` +
    `일별 <code>${d}/${OWN_KEY_TRAFFIC_LIMIT}</code> · ` +
    `월별 <code>${m}/${OWN_KEY_TRAFFIC_LIMIT}</code> · ` +
    `연도별 <code>${a}/${OWN_KEY_TRAFFIC_LIMIT}</code>`;
}

// --- Gzip CSV Loading ---
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(field);
        field = "";
      } else if (ch === "\r") {
        // skip
      } else if (ch === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else {
        field += ch;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

async function fetchGzipCsv(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to load ${url}`);
  const ds = new DecompressionStream("gzip");
  const decompressed = res.body.pipeThrough(ds);
  const buf = await new Response(decompressed).arrayBuffer();
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    text = new TextDecoder("euc-kr").decode(buf);
  }
  const rows = parseCsv(text);
  if (rows.length < 2) return [];
  const headers = rows[0].map(h => h.replace(/^\uFEFF/, "").trim());
  const out = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (r.length === 1 && r[0] === "") continue;
    const obj = {};
    for (let j = 0; j < headers.length; j++) {
      obj[headers[j]] = (r[j] ?? "").trim();
    }
    out.push(obj);
  }
  return out;
}

async function loadReferenceData() {
  try {
    const [stations, routes, routeRegions] = await Promise.all([
      fetchGzipCsv("station.csv.gz").catch(() => []),
      fetchGzipCsv("route.csv.gz").catch(() => []),
      fetchGzipCsv("routeregion.csv.gz").catch(() => []),
    ]);

    if (routeRegions.length > 0) {
      routeRegionAutoMap = new Map();
      routeRegionAutoNormMap = new Map();
      for (const rr of routeRegions) {
        const rid = String(rr.rtd_id ?? "").trim();
        const codes = parseCodes(rr.region || "");
        if (!rid || !codes.length) continue;
        routeRegionAutoMap.set(rid, codes);
        const norm = stripLeadingZeros(rid);
        if (norm && !routeRegionAutoNormMap.has(norm)) {
          routeRegionAutoNormMap.set(norm, codes);
        }
      }
    }
    routeRegionAutoLoaded = true;
    syncAutoRegionUI();

    if (stations.length > 0) {
      const sggMap = new Map();
      const ctpvMap = new Map();
      const idMap = new Map();
      for (const s of stations) {
        const nid = stripLeadingZeros(s.sttn_id);
        const nm = s.sttn_nm || "";
        if (!nid || !nm) continue;
        sggMap.set(`${s.sgg_cd}|${nid}`, nm);
        ctpvMap.set(`${s.ctpv_cd}|${nid}`, nm);
        if (!idMap.has(nid)) idMap.set(nid, nm);
      }
      stationLookup = { sggMap, ctpvMap, idMap };
    }

    if (routes.length > 0) {
      routeList = routes;
      routeByIdMap = new Map();
      for (const r of routes) {
        const id = (r["노선아이디"] || "").trim();
        if (id && !routeByIdMap.has(id)) {
          routeByIdMap.set(id, {
            id,
            no: (r["노선번호"] || "").trim(),
            nm: (r["노선명"] || "").trim(),
          });
        }
      }
      document.getElementById("openRouteBtn").disabled = false;
      let updated = false;
      for (const sr of selectedRoutes) {
        const found = routeByIdMap.get(sr.id);
        if (found && (!sr.no || !sr.nm)) {
          sr.no = found.no;
          sr.nm = found.nm;
          updated = true;
        }
      }
      if (updated) renderSelectedRoutes();
    }
  } catch {}
}

function resolveStationName(rawNm, sggCd, ctpvCd, sttnId) {
  if (rawNm && rawNm.trim()) return rawNm.trim();
  if (!stationLookup) return "";
  const rawId = String(sttnId ?? "").trim();
  const normId = stripLeadingZeros(rawId);
  for (const cand of [rawId, normId]) {
    if (!cand) continue;
    const found =
      stationLookup.sggMap.get(`${sggCd}|${cand}`) ||
      stationLookup.ctpvMap.get(`${ctpvCd}|${cand}`) ||
      stationLookup.idMap.get(cand);
    if (found) return found;
  }
  return "";
}

function makeRouteEntry(rawId, no = "", nm = "") {
  const id = String(rawId || "").trim();
  const known = routeByIdMap.get(id);
  return {
    id,
    no: no || (known ? known.no : ""),
    nm: nm || (known ? known.nm : ""),
  };
}

function renderSelectedRoutes() {
  const box = document.getElementById("routeListBox");
  const badge = document.getElementById("routeCountBadge");
  if (badge) badge.textContent = `(${selectedRoutes.length}/${MAX_ROUTES})`;
  box.innerHTML = "";
  box.style.display = selectedRoutes.length > 0 ? "flex" : "none";
  for (const r of selectedRoutes) {
    const row = document.createElement("div");
    row.className = "route-item";

    const rmBtn = document.createElement("button");
    rmBtn.type = "button";
    rmBtn.className = "route-remove-btn";
    rmBtn.title = "노선 삭제";
    rmBtn.textContent = "×";
    rmBtn.addEventListener("click", () => {
      selectedRoutes = selectedRoutes.filter(item => item.id !== r.id);
      pruneRouteRegionOverrides();
      renderSelectedRoutes();
    });

    const text = document.createElement("span");
    text.className = "route-item-text";
    const label = [r.no, r.nm].filter(Boolean).join(" ");
    text.textContent = label ? `${label} (${r.id})` : r.id;
    text.title = text.textContent;

    row.append(rmBtn, text);
    box.appendChild(row);
  }
  pruneRouteRegionOverrides();
}

function addRouteCodesFromText(rawText) {
  const tokens = parseCodes(rawText);
  if (!tokens.length) return;
  const existing = new Set(selectedRoutes.map(r => r.id));
  for (const tok of tokens) {
    if (selectedRoutes.length >= MAX_ROUTES) break;
    if (!existing.has(tok)) {
      selectedRoutes.push(makeRouteEntry(tok));
      existing.add(tok);
    }
  }
  renderSelectedRoutes();
}

// --- API Fetching ---
function sleep(ms, signal) {
  if (signal && signal.aborted) {
    return Promise.reject(new QueryAbortedError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(new QueryAbortedError());
    };
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isTurboActive() {
  if (!adminAuthenticated || !turboEnabled) return false;
  if (!isUsingOwnKey()) return false;
  const key = document.getElementById("apiKeyInput")?.value || "";
  return key.trim().length > 0;
}

function resetTurboPacing() {
  lastTurboSlotTime = 0;
  turboCooldownUntil = 0;
  turboGapMs = 150;
}

function notifyTurboBackoff(isHeavy = false) {
  const now = Date.now();
  const coolMs = isHeavy ? 2000 : 1200;
  turboCooldownUntil = Math.max(turboCooldownUntil, now + coolMs);
  turboGapMs = Math.min(600, turboGapMs + 100);
}

function notifyTurboSuccess() {
  turboGapMs = Math.max(150, turboGapMs - 20);
}

async function acquireTurboPermit(signal = null) {
  if (signal && signal.aborted) throw new QueryAbortedError();
  if (turboInFlight < TURBO_CONCURRENCY) {
    turboInFlight++;
    return;
  }
  await new Promise((resolve, reject) => {
    const entry = { resolve, reject, onAbort: null };
    if (signal) {
      entry.onAbort = () => {
        const idx = turboWaitQueue.indexOf(entry);
        if (idx >= 0) turboWaitQueue.splice(idx, 1);
        reject(new QueryAbortedError());
      };
      signal.addEventListener("abort", entry.onAbort, { once: true });
    }
    turboWaitQueue.push(entry);
  });
  turboInFlight++;
}

function releaseTurboPermit() {
  turboInFlight = Math.max(0, turboInFlight - 1);
  while (turboWaitQueue.length > 0 && turboInFlight < TURBO_CONCURRENCY) {
    const next = turboWaitQueue.shift();
    if (next) {
      next.resolve();
      break;
    }
  }
}

async function acquireTurboSlot(signal = null) {
  if (signal && signal.aborted) throw new QueryAbortedError();
  const now = Date.now();
  const next = Math.max(now, turboCooldownUntil, lastTurboSlotTime + turboGapMs);
  lastTurboSlotTime = next;
  const wait = next - now;
  if (wait > 0) await sleep(wait, signal);
}

function isPerSecondLimitText(text) {
  if (!text) return false;
  const upper = text.toUpperCase();
  return (
    upper.includes("PER_SECOND_EXCEEDS_ERROR") ||
    text.includes("초당 서비스 요청제한") ||
    /"returnReasonCode"\s*:\s*"23"/.test(text) ||
    text.includes("<returnReasonCode>23</returnReasonCode>")
  );
}

function isTrafficExceededText(text) {
  if (!text) return false;
  if (isPerSecondLimitText(text)) return false;
  const upper = text.toUpperCase();
  return (
    upper.includes("LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS") ||
    /"returnReasonCode"\s*:\s*"22"/.test(text) ||
    text.includes("<returnReasonCode>22</returnReasonCode>") ||
    (upper.includes("TRAFFIC") && upper.includes("EXCEED"))
  );
}

function extractXmlTag(text, tagName) {
  const m = text.match(new RegExp(`<${tagName}>([\s\S]*?)</${tagName}>`, "i"));
  return m ? m[1].trim() : "";
}

function extractXmlErrorReason(text) {
  const authMsg = extractXmlTag(text, "returnAuthMsg");
  if (authMsg) return authMsg;
  const rrc = extractXmlTag(text, "returnReasonCode") || extractXmlTag(text, "resultCode");
  const errMsg = extractXmlTag(text, "errMsg") || extractXmlTag(text, "resultMsg");
  const parts = [rrc ? `코드 ${rrc}` : "", errMsg].filter(Boolean);
  return parts.length ? parts.join(": ") : "XML 오류 응답";
}

function formatErrorReasonsSummary(reasonsSet) {
  if (!reasonsSet || !reasonsSet.size) return "";
  const arr = [...reasonsSet].filter(Boolean);
  if (!arr.length) return "";
  const shown = arr.slice(0, 3).join(", ");
  return arr.length > 3 ? `${shown} 외 ${arr.length - 3}건` : shown;
}

function extractItems(body) {
  const container = body && body.items;
  if (!container || typeof container !== "object") return [];
  const items = container.item;
  if (!items) return [];
  return Array.isArray(items) ? items : [items];
}

async function fetchPage({
  url, serviceKey, dateParamName, dateValue, ctpvCd, sggCd, rteId, pageNo,
  mode, maxRetries = 3, timeoutMs = 45000, turbo = false, signal = null,
}) {
  const useOwn = isUsingOwnKey();
  const effectiveRetries = turbo ? Math.max(maxRetries, 4) : maxRetries;
  const baseParams = {
    pageNo: String(pageNo),
    numOfRows: String(NUM_OF_ROWS),
    [dateParamName]: String(dateValue),
    ctpv_cd: String(ctpvCd),
    sgg_cd: String(sggCd),
    rte_id: String(rteId),
    dataType: "JSON",
  };
  if (useOwn) {
    baseParams.serviceKey = normalizeServiceKey(serviceKey);
  } else if (proxySessionToken) {
    baseParams.st = proxySessionToken;
  }
  const params = new URLSearchParams(baseParams);
  const targetUrl = useOwn ? url : `${PROXY_BASE_URL.replace(/\/+$/, "")}/${mode}`;
  const fullUrl = `${targetUrl}?${params.toString()}`;

  let lastReason = "";

  for (let attempt = 1; attempt <= effectiveRetries; attempt++) {
    if (signal && signal.aborted) throw new QueryAbortedError();
    let hasPermit = false;
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    let timer = null;
    let isPerSecRetry = false;
    let isBackendOverload = false;
    try {
      if (turbo && useOwn) {
        await acquireTurboPermit(signal);
        hasPermit = true;
        await acquireTurboSlot(signal);
      }
      if (signal && signal.aborted) throw new QueryAbortedError();
      if (useOwn) {
        incrementOwnTraffic(serviceKey, mode);
      }
      if (signal) signal.addEventListener("abort", onExternalAbort, { once: true });
      timer = setTimeout(() => controller.abort(), timeoutMs);
      const res = await fetch(fullUrl, {
        signal: controller.signal,
        cache: "no-store",
      });
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onExternalAbort);
      const text = await res.text();
      if (res.status === 401) {
        proxySessionToken = "";
        proxySessionExpiresAt = 0;
        throw new BotCheckError("보안 세션이 만료되었습니다. 다시 조회해 주세요.");
      }
      if (res.status === 429) {
        let errCode = "";
        try {
          const errObj = JSON.parse(text);
          errCode = String((errObj && errObj.Error && errObj.Error.code) || "");
        } catch {}
        if (errCode === "RATE_LIMITED") {
          throw new RateLimitedError("짧은 시간에 너무 많은 요청이 발생했습니다. 잠시 후 다시 시도해 주세요.");
        }
        throw new TrafficExceededError();
      }
      if (isPerSecondLimitText(text)) {
        isPerSecRetry = true;
        throw new Error("코드 23: 초당 서비스 요청제한 초과(PER_SECOND_EXCEEDS_ERROR)");
      }
      if (isTrafficExceededText(text)) {
        throw new TrafficExceededError();
      }

      const trimmed = text.trim();
      if (trimmed.startsWith("<")) {
        const upperXml = trimmed.toUpperCase();
        const xmlCode = extractXmlTag(trimmed, "returnReasonCode") || extractXmlTag(trimmed, "resultCode");
        if (xmlCode === "03" || upperXml.includes("NODATA") || upperXml.includes("NO_DATA")) {
          return { data: { Response: { body: { totalCount: 0 } } }, errorReason: "" };
        }
        throw new Error(extractXmlErrorReason(trimmed));
      }

      if (!res.ok) {
        let detail = "";
        try {
          const errJson = JSON.parse(trimmed);
          const oapiErr = errJson && errJson.OpenAPI_ServiceResponse && errJson.OpenAPI_ServiceResponse.cmmMsgHeader;
          if (oapiErr && typeof oapiErr === "object") {
            const authMsg = String(oapiErr.returnAuthMsg ?? "").trim();
            const errMsg = String(oapiErr.errMsg ?? "").trim();
            const rrc = String(oapiErr.returnReasonCode ?? "");
            if (rrc === "04" || errMsg.toUpperCase().includes("HTTP_ERROR")) {
              isBackendOverload = true;
            }
            if (authMsg) {
              throw new Error(authMsg);
            }
            if (errMsg) {
              detail = errMsg;
            }
          }
          if (!detail) {
            const e = errJson && (errJson.Error || errJson.error);
            if (e && (e.code || e.message)) {
              detail = [e.code ? `코드 ${e.code}` : "", e.message].filter(Boolean).join(": ");
            }
          }
          if (!detail) {
            const rootErr = errJson && (errJson.Response || errJson.response);
            const hdrErr = rootErr && rootErr.header;
            if (hdrErr && (hdrErr.resultCode || hdrErr.resultMsg)) {
              detail = String(hdrErr.resultMsg || `코드 ${hdrErr.resultCode}`).trim();
            }
          }
        } catch (parseOrOapiErr) {
          if (parseOrOapiErr instanceof Error && parseOrOapiErr.name !== "SyntaxError") {
            throw parseOrOapiErr;
          }
        }
        throw new Error(detail ? `HTTP ${res.status} (${detail})` : `HTTP ${res.status}`);
      }

      let data;
      try {
        data = JSON.parse(trimmed);
      } catch {
        throw new Error("JSON 파싱 오류");
      }

      if (data && typeof data === "object") {
        const oapi = data.OpenAPI_ServiceResponse && data.OpenAPI_ServiceResponse.cmmMsgHeader;
        if (oapi && typeof oapi === "object") {
          const rrc = String(oapi.returnReasonCode ?? "");
          const authMsg = String(oapi.returnAuthMsg ?? "").trim();
          const errMsg = String(oapi.errMsg ?? "").trim();
          const omsg = `${authMsg} ${errMsg}`.toUpperCase();
          if (rrc === "23" || omsg.includes("PER_SECOND_EXCEEDS")) {
            isPerSecRetry = true;
            throw new Error(authMsg || errMsg || "초당 서비스 요청제한 초과");
          }
          if (rrc === "04" || omsg.includes("HTTP_ERROR")) {
            isBackendOverload = true;
            throw new Error(authMsg || errMsg || "HTTP 에러");
          }
          if (rrc === "22" || omsg.includes("LIMITED_NUMBER_OF_SERVICE_REQUESTS")) {
            throw new TrafficExceededError();
          }
          if (rrc === "03" || omsg.includes("NODATA") || omsg.includes("NO_DATA")) {
            return { data: { Response: { body: { totalCount: 0 } } }, errorReason: "" };
          }
          throw new Error(authMsg || errMsg || (rrc ? `코드 ${rrc}` : "OpenAPI 서비스 오류"));
        }

        const errInfo = data.Error || data.error;
        if (errInfo && typeof errInfo === "object") {
          const code = String(errInfo.code ?? "");
          const rawMsg = String(errInfo.message ?? "").trim();
          const msg = rawMsg.toUpperCase();
          if (code === "23" || msg.includes("PER_SECOND_EXCEEDS")) {
            isPerSecRetry = true;
            throw new Error(`코드 23: ${rawMsg || "PER_SECOND_EXCEEDS_ERROR"}`);
          }
          if (code === "22" || msg.includes("LIMITED_NUMBER_OF_SERVICE_REQUESTS")) {
            throw new TrafficExceededError();
          }
          if (code === "50" || code === "03" || msg.includes("NO_DATA") || msg.includes("NODATA")) {
            return { data: { Response: { body: { totalCount: 0 } } }, errorReason: "" };
          }
          throw new Error([code ? `코드 ${code}` : "", rawMsg].filter(Boolean).join(": ") || "API 오류");
        }

        const root = data.Response || data.response;
        if (root && typeof root === "object") {
          const header = root.header && typeof root.header === "object" ? root.header : {};
          const rc = String(header.resultCode ?? "");
          const rawRm = String(header.resultMsg ?? "").trim();
          const rm = rawRm.toUpperCase();
          if (rc === "23" || rm.includes("PER_SECOND_EXCEEDS")) {
            isPerSecRetry = true;
            throw new Error(`코드 23: ${rawRm || "PER_SECOND_EXCEEDS_ERROR"}`);
          }
          if (rc === "22" || rm.includes("LIMITED_NUMBER_OF_SERVICE_REQUESTS")) {
            throw new TrafficExceededError();
          }
          if (root.body && typeof root.body === "object") {
            if (turbo && useOwn) notifyTurboSuccess();
            return { data: { Response: { body: root.body } }, errorReason: "" };
          }
          if (rc === "00" || rc === "03" || rc === "50" || rm.includes("NODATA") || rm.includes("NO_DATA")) {
            return { data: { Response: { body: { totalCount: 0 } } }, errorReason: "" };
          }
          if (rc || rawRm) {
            throw new Error([rc ? `코드 ${rc}` : "", rawRm].filter(Boolean).join(": "));
          }
        }
      }
      throw new Error("예상치 못한 응답 형식");
    } catch (err) {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onExternalAbort);
      if (hasPermit) {
        releaseTurboPermit();
        hasPermit = false;
      }
      if (signal && signal.aborted) throw new QueryAbortedError();
      if (
        err instanceof QueryAbortedError ||
        err instanceof TrafficExceededError ||
        err instanceof RateLimitedError ||
        err instanceof BotCheckError
      ) throw err;

      if (err && err.name === "AbortError") {
        isBackendOverload = true;
        lastReason = "요청 시간 초과";
      } else if (err && err.message) {
        lastReason = err.message === "Failed to fetch" ? "네트워크 연결 오류" : err.message;
      } else {
        lastReason = "알 수 없는 오류";
      }

      if (turbo && useOwn && (isPerSecRetry || isBackendOverload)) {
        notifyTurboBackoff(isBackendOverload);
      }

      if (attempt < effectiveRetries) {
        const delayMs = isBackendOverload
          ? (1500 * attempt + Math.floor(Math.random() * 500))
          : (isPerSecRetry ? (800 * attempt + Math.floor(Math.random() * 400)) : (1500 * attempt));
        await sleep(delayMs, signal);
      } else {
        return { data: null, errorReason: lastReason };
      }
    } finally {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onExternalAbort);
      if (hasPermit) {
        releaseTurboPermit();
        hasPermit = false;
      }
    }
  }
  return { data: null, errorReason: lastReason || "응답 실패" };
}

// 원자 단위 조회 (mode + rteId + sggCd + dateVal) — 캐시 적중 시 API 미호출, 성공 건 즉시 캐시 저장
async function fetchAtomicUnit({
  mode, serviceKey, rteId, sggCd, dateVal, cacheOnly = false, turbo = false, signal = null, onProgress = null,
}) {
  if (signal && signal.aborted) throw new QueryAbortedError();
  let reported = 0;
  const report = delta => {
    const actual = Math.min(delta, Math.max(0, 1 - reported));
    if (actual > 0) {
      reported += actual;
      if (onProgress) onProgress(actual);
    }
  };
  const finishReport = () => {
    const rem = 1 - reported;
    if (rem > 1e-9) {
      reported = 1;
      if (onProgress) onProgress(rem);
    }
  };

  const cacheUrl = buildAtomicCacheUrl(mode, rteId, sggCd, dateVal);
  const cached = await readAtomicCache(cacheUrl);
  if (cached) {
    finishReport();
    return { items: cached.items, failed: false, fromCache: true, errorReason: "" };
  }
  if (cacheOnly) {
    finishReport();
    return { items: [], failed: true, fromCache: false, errorReason: "" };
  }

  await ensureProxySession();

  const url = URLS[mode];
  const dateParamName = mode === "annual" ? "opr_yr" : (mode === "monthly" ? "opr_ym" : "opr_ymd");
  const timeoutMs = mode === "daily" ? 45000 : 90000;
  const ctpvCd = String(sggCd).slice(0, 2);

  const firstRes = await fetchPage({
    url, serviceKey, dateParamName, dateValue: dateVal, ctpvCd, sggCd, rteId,
    pageNo: 1, mode, timeoutMs, turbo, signal,
  });

  if (!firstRes || !firstRes.data) {
    finishReport();
    return { items: [], failed: true, fromCache: false, errorReason: (firstRes && firstRes.errorReason) || "응답 실패" };
  }

  const body = firstRes.data.Response.body || {};
  const totalCount = Number(body.totalCount || 0);
  const numOfRows = Number(body.numOfRows || NUM_OF_ROWS);
  const collected = [];
  let unitFailed = false;
  let lastErrorReason = "";

  if (totalCount > 0) {
    const totalPages = Math.max(1, Math.ceil(totalCount / numOfRows));
    const pageShare = 1 / totalPages;
    const allPages = new Array(totalPages);
    allPages[0] = extractItems(body);
    report(pageShare);

    if (totalPages > 1) {
      const pageTasks = [];
      for (let p = 2; p <= totalPages; p++) {
        const pageNo = p;
        pageTasks.push(async () => {
          if (signal && signal.aborted) throw new QueryAbortedError();
          const pageRes = await fetchPage({
            url, serviceKey, dateParamName, dateValue: dateVal, ctpvCd, sggCd, rteId,
            pageNo, mode, timeoutMs, turbo, signal,
          });
          if (pageRes && pageRes.data) {
            allPages[pageNo - 1] = extractItems(pageRes.data.Response.body || {});
          } else {
            unitFailed = true;
            if (pageRes && pageRes.errorReason) lastErrorReason = pageRes.errorReason;
          }
          report(pageShare);
        });
      }

      if (turbo) {
        await runTasksWithConcurrency(pageTasks, TURBO_CONCURRENCY, signal);
      } else {
        for (const pt of pageTasks) {
          if (signal && signal.aborted) throw new QueryAbortedError();
          await pt();
        }
      }
    }

    for (const items of allPages) {
      if (!items) continue;
      for (const item of items) {
        const enriched = { ...item };
        enriched.sttn_nm = resolveStationName(item.sttn_nm, sggCd, ctpvCd, item.sttn_id);
        if (mode === "daily") enriched._ymd = dateVal;
        collected.push(enriched);
      }
    }
  }

  finishReport();
  if (!unitFailed) {
    await writeAtomicCache(cacheUrl, collected);
  }
  return { items: collected, failed: unitFailed, fromCache: false, errorReason: lastErrorReason };
}

async function runTasksWithConcurrency(tasks, concurrency, signal = null) {
  const limit = Math.max(1, Math.min(concurrency, tasks.length || 1));
  let idx = 0;
  let fatalErr = null;
  const worker = async () => {
    while (!fatalErr) {
      if (signal && signal.aborted) {
        fatalErr = new QueryAbortedError();
        throw fatalErr;
      }
      const cur = idx++;
      if (cur >= tasks.length) break;
      try {
        await tasks[cur]();
      } catch (err) {
        fatalErr = err;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, () => worker()));
  if (fatalErr) throw fatalErr;
}

function generateDates(startStr, endStr) {
  const s = new Date(`${startStr}T00:00:00`);
  const e = new Date(`${endStr}T00:00:00`);
  if (s > e) return [];
  const diff = Math.round((e - s) / 86400000) + 1;
  if (diff > MAX_DAILY_RANGE) return [];
  const dates = [];
  for (let i = 0; i < diff; i++) {
    const d = new Date(s.getTime() + i * 86400000);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    dates.push({ ymd: `${y}${m}${day}`, dow: d.getDay() });
  }
  return dates;
}

const DOW_KO_LABELS = ["일", "월", "화", "수", "목", "금", "토"];
const DOW_WEEKDAY_KEYS = { 1: "mon", 2: "tue", 3: "wed", 4: "thu", 5: "fri" };
const DAY_BUCKET_KEYS = ["weekday", "mon", "tue", "wed", "thu", "fri", "sat", "holiday"];

function formatYmdWithDow(ymd) {
  const s = String(ymd || "").trim();
  if (!/^\d{8}$/.test(s)) return s;
  const y = Number(s.slice(0, 4));
  const m = Number(s.slice(4, 6));
  const d = Number(s.slice(6, 8));
  const dt = new Date(y, m - 1, d);
  const dow = DOW_KO_LABELS[dt.getDay()] || "";
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}(${dow})`;
}

function shiftYmdByDays(ymd, deltaDays) {
  const s = String(ymd || "").trim();
  if (!/^\d{8}$/.test(s)) return s;
  const dt = new Date(Number(s.slice(0, 4)), Number(s.slice(4, 6)) - 1, Number(s.slice(6, 8)));
  dt.setDate(dt.getDate() + deltaDays);
  const y = String(dt.getFullYear()).padStart(4, "0");
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const d = String(dt.getDate()).padStart(2, "0");
  return `${y}${m}${d}`;
}

function classifyDailyDateType(ymd, dow, extraSet) {
  if ((extraSet && extraSet.has(ymd)) || KR_HOLIDAYS.has(ymd) || dow === 0) {
    return "holiday";
  }
  if (dow === 6) return "sat";
  return "weekday";
}

function filterDailyDates(dates, extraHolidays = [], excludeDays = null) {
  if (!excludeDays || (!excludeDays.weekday && !excludeDays.sat && !excludeDays.holiday)) {
    return dates;
  }
  const extraSet = new Set(extraHolidays || []);
  return dates.filter(({ ymd, dow }) => {
    const dt = classifyDailyDateType(ymd, dow, extraSet);
    if (excludeDays.weekday && dt === "weekday") return false;
    if (excludeDays.sat && dt === "sat") return false;
    if (excludeDays.holiday && dt === "holiday") return false;
    return true;
  });
}

function applyDailyDayTypes(rawItems, dates, validDateSet, includeNoData, extraHolidays) {
  const extraSet = new Set(extraHolidays);
  const dayCounts = { all: dates.length, weekday: 0, mon: 0, tue: 0, wed: 0, thu: 0, fri: 0, sat: 0, holiday: 0 };
  const dateTypeMap = new Map();
  const dateDowKeyMap = new Map();

  for (const { ymd, dow } of dates) {
    let dt = "weekday";
    let dk = DOW_WEEKDAY_KEYS[dow] || "mon";
    if (extraSet.has(ymd) || KR_HOLIDAYS.has(ymd) || dow === 0) {
      dt = "holiday";
      dk = "holiday";
    } else if (dow === 6) {
      dt = "sat";
      dk = "sat";
    }
    dateTypeMap.set(ymd, dt);
    dateDowKeyMap.set(ymd, dk);
    dayCounts[dt]++;
    if (dt === "weekday") dayCounts[dk]++;
  }

  const taggedItems = rawItems.map(item => {
    const ymd = String(item._ymd || item.opr_ymd || "").trim();
    return {
      ...item,
      _day_type: dateTypeMap.get(ymd) || "weekday",
      _dow_key: dateDowKeyMap.get(ymd) || "mon",
    };
  });

  let calcDayCounts = dayCounts;
  if (!includeNoData) {
    calcDayCounts = { all: validDateSet.size, weekday: 0, mon: 0, tue: 0, wed: 0, thu: 0, fri: 0, sat: 0, holiday: 0 };
    for (const d of validDateSet) {
      const dt = dateTypeMap.get(d);
      if (dt) calcDayCounts[dt]++;
      const dk = dateDowKeyMap.get(d);
      if (dt === "weekday" && dk) calcDayCounts[dk]++;
    }
  }

  return { rawItems: taggedItems, calcDayCounts };
}

async function fetchPeriodForRoutes({
  mode, serviceKey, routes, baseSggList, overridesMap, useAutoRegion = false,
  useMissingSearch = false, turbo = false, workers = 1,
  year, month, divisorDays,
  startStr, endStr, includeNoData, extraHolidays, excludeDays = null,
  onStep, cacheOnly = false, signal = null,
}) {
  const routeDataMap = new Map();
  let failedCount = 0;
  const errorReasons = new Set();
  const concurrency = (!cacheOnly && turbo) ? TURBO_CONCURRENCY : 1;

  if (mode === "annual" || mode === "monthly") {
    const dateVal = mode === "annual" ? String(year) : `${year}${String(month).padStart(2, "0")}`;
    const defaultDays = getDefaultDays(mode, year, month);
    const calcDays = divisorDays > 0 ? divisorDays : defaultDays;
    const buckets = new Map();
    const tasks = [];

    for (const route of routes) {
      const items = [];
      buckets.set(route.id, { route, items });
      const sggList = getEffectiveSggListForRoute(route.id, baseSggList, overridesMap, useAutoRegion, useMissingSearch);
      for (const sggRaw of sggList) {
        const sggCd = String(sggRaw);
        tasks.push(async () => {
          const res = await fetchAtomicUnit({ mode, serviceKey, rteId: route.id, sggCd, dateVal, cacheOnly, turbo: concurrency > 1, signal, onProgress: onStep });
          if (res.failed) {
            failedCount++;
            if (res.errorReason) errorReasons.add(res.errorReason);
          }
          if (res.items.length) items.push(...res.items);
        });
      }
    }

    if (concurrency > 1) {
      await runTasksWithConcurrency(tasks, concurrency, signal);
    } else {
      for (const t of tasks) {
        if (signal && signal.aborted) throw new QueryAbortedError();
        await t();
      }
    }

    for (const route of routes) {
      const b = buckets.get(route.id);
      routeDataMap.set(route.id, {
        route,
        rawItems: b ? b.items : [],
        meta: { dateVal, calcDays },
      });
    }
    return { routeDataMap, failedCount, errorReasons, periodTag: dateVal };
  }

  // daily
  const dates = filterDailyDates(generateDates(startStr, endStr), extraHolidays, excludeDays);
  const buckets = new Map();
  const tasks = [];

  for (const route of routes) {
    const items = [];
    const validDates = new Set();
    buckets.set(route.id, { route, items, validDates });
    const sggList = getEffectiveSggListForRoute(route.id, baseSggList, overridesMap, useAutoRegion, useMissingSearch);
    for (const { ymd } of dates) {
      for (const sggRaw of sggList) {
        const sggCd = String(sggRaw);
        tasks.push(async () => {
          const res = await fetchAtomicUnit({ mode: "daily", serviceKey, rteId: route.id, sggCd, dateVal: ymd, cacheOnly, turbo: concurrency > 1, signal, onProgress: onStep });
          if (res.failed) {
            failedCount++;
            if (res.errorReason) errorReasons.add(res.errorReason);
          }
          if (res.items.length > 0) {
            validDates.add(ymd);
            items.push(...res.items);
          }
        });
      }
    }
  }

  if (concurrency > 1) {
    await runTasksWithConcurrency(tasks, concurrency, signal);
  } else {
    for (const t of tasks) {
      if (signal && signal.aborted) throw new QueryAbortedError();
      await t();
    }
  }

  for (const route of routes) {
    const b = buckets.get(route.id);
    const computed = applyDailyDayTypes(b.items, dates, b.validDates, includeNoData, extraHolidays);
    routeDataMap.set(route.id, {
      route,
      rawItems: computed.rawItems,
      meta: { calcDayCounts: computed.calcDayCounts },
    });
  }

  return {
    routeDataMap,
    failedCount,
    errorReasons,
    periodTag: `${startStr.replace(/-/g, "")}_${endStr.replace(/-/g, "")}`,
  };
}

// --- Aggregation, Multi-Route, YoY, DailyAvg, Manual Per-Vehicle / Per-Trip ---
function aggregateRouteItems(rawItems, mode, meta, useDailyAvg, useUserType, useTimeZone, dailyViewMode = "dow") {
  const nmMap = new Map();
  const groupMap = new Map();
  const utOrderMap = new Map();
  const bySttnMap = new Map();

  const totalRaw = makeEmptyRawBucket(true);
  const utTotalsRaw = new Map();

  for (const item of rawItems) {
    const seq = Number.parseInt(item.sttn_seq, 10) || 0;
    const sttnId = String(item.sttn_id ?? "").trim();
    const sttnNm = String(item.sttn_nm ?? "").trim();
    const ride = Number.parseInt(item.ride_nope, 10) || 0;
    const goff = Number.parseInt(item.goff_nope, 10) || 0;
    const utCd = String(item.users_type_cd ?? "").trim();
    const utNm = String(item.users_type_nm ?? "").trim() || utCd;
    const tz = String(item.tzon ?? "").trim().padStart(2, "0");
    const dayType = item._day_type || "weekday";
    const dowKey = item._dow_key || "mon";

    const stKey = `${seq}|${sttnId}`;
    if (sttnNm && !nmMap.has(stKey)) nmMap.set(stKey, sttnNm);
    if (useUserType && !utOrderMap.has(utNm)) utOrderMap.set(utNm, utCd);

    const gKey = useUserType ? `${seq}|${sttnId}|${utCd}|${utNm}` : stKey;
    if (!groupMap.has(gKey)) {
      groupMap.set(gKey, {
        seq, sttnId, utCd, utNm,
        ...makeEmptyRawBucket(true),
      });
    }
    const g = groupMap.get(gKey);
    g.ride += ride;
    g.goff += goff;
    if (g[dayType]) {
      g[dayType].ride += ride;
      g[dayType].goff += goff;
    }
    if (dayType === "weekday" && g[dowKey]) {
      g[dowKey].ride += ride;
      g[dowKey].goff += goff;
    }
    if (useTimeZone && tz) {
      g.tzRide[tz] = (g.tzRide[tz] || 0) + ride;
      g.tzGoff[tz] = (g.tzGoff[tz] || 0) + goff;
    }

    const stMatchKey = useUserType ? `${sttnId}|${utCd}|${utNm}` : sttnId;
    if (!bySttnMap.has(stMatchKey)) {
      bySttnMap.set(stMatchKey, makeEmptyRawBucket(false));
    }
    const sm = bySttnMap.get(stMatchKey);
    sm.ride += ride;
    sm.goff += goff;
    if (sm[dayType]) {
      sm[dayType].ride += ride;
      sm[dayType].goff += goff;
    }
    if (dayType === "weekday" && sm[dowKey]) {
      sm[dowKey].ride += ride;
      sm[dowKey].goff += goff;
    }

    totalRaw.ride += ride;
    totalRaw.goff += goff;
    if (totalRaw[dayType]) {
      totalRaw[dayType].ride += ride;
      totalRaw[dayType].goff += goff;
    }
    if (dayType === "weekday" && totalRaw[dowKey]) {
      totalRaw[dowKey].ride += ride;
      totalRaw[dowKey].goff += goff;
    }
    if (useTimeZone && tz) {
      totalRaw.tzRide[tz] = (totalRaw.tzRide[tz] || 0) + ride;
      totalRaw.tzGoff[tz] = (totalRaw.tzGoff[tz] || 0) + goff;
    }

    if (useUserType) {
      if (!utTotalsRaw.has(utNm)) {
        utTotalsRaw.set(utNm, makeEmptyRawBucket(true));
      }
      const ut = utTotalsRaw.get(utNm);
      ut.ride += ride;
      ut.goff += goff;
      if (ut[dayType]) {
        ut[dayType].ride += ride;
        ut[dayType].goff += goff;
      }
      if (dayType === "weekday" && ut[dowKey]) {
        ut[dowKey].ride += ride;
        ut[dowKey].goff += goff;
      }
      if (useTimeZone && tz) {
        ut.tzRide[tz] = (ut.tzRide[tz] || 0) + ride;
        ut.tzGoff[tz] = (ut.tzGoff[tz] || 0) + goff;
      }
    }
  }

  const calcValues = src => {
    const out = {};
    if (mode === "annual" || mode === "monthly" || mode === "daily_single") {
      const div = (mode === "daily_single" || !useDailyAvg) ? 1 : (meta.calcDays || 1);
      out["승차"] = src.ride / div;
      out["하차"] = src.goff / div;
      if (useTimeZone) {
        for (const tz of TIME_ZONES) {
          out[`${tz}시 승차`] = (src.tzRide?.[tz] || 0) / div;
          out[`${tz}시 하차`] = (src.tzGoff?.[tz] || 0) / div;
        }
      }
    } else {
      const c = meta.calcDayCounts || { all: 0, weekday: 0, mon: 0, tue: 0, wed: 0, thu: 0, fri: 0, sat: 0, holiday: 0 };
      const dAll = useDailyAvg ? c.all : 1;
      if (dailyViewMode === "none") {
        out["승차"] = dAll > 0 ? src.ride / dAll : 0;
        out["하차"] = dAll > 0 ? src.goff / dAll : 0;
      } else if (dailyViewMode === "dowSplit") {
        out["전체 승차"] = dAll > 0 ? src.ride / dAll : 0;
        out["전체 하차"] = dAll > 0 ? src.goff / dAll : 0;
        const splitDefs = [
          ["mon", "월"], ["tue", "화"], ["wed", "수"], ["thu", "목"], ["fri", "금"],
          ["sat", "토"], ["holiday", "공"],
        ];
        for (const [k, lbl] of splitDefs) {
          const d = useDailyAvg ? (c[k] || 0) : 1;
          out[`${lbl} 승차`] = d > 0 ? (src[k]?.ride || 0) / d : 0;
          out[`${lbl} 하차`] = d > 0 ? (src[k]?.goff || 0) / d : 0;
        }
      } else {
        const dW = useDailyAvg ? c.weekday : 1;
        const dS = useDailyAvg ? c.sat : 1;
        const dH = useDailyAvg ? c.holiday : 1;
        out["전체 승차"] = dAll > 0 ? src.ride / dAll : 0;
        out["전체 하차"] = dAll > 0 ? src.goff / dAll : 0;
        out["평일 승차"] = dW > 0 ? src.weekday.ride / dW : 0;
        out["평일 하차"] = dW > 0 ? src.weekday.goff / dW : 0;
        out["토 승차"] = dS > 0 ? src.sat.ride / dS : 0;
        out["토 하차"] = dS > 0 ? src.sat.goff / dS : 0;
        out["공 승차"] = dH > 0 ? src.holiday.ride / dH : 0;
        out["공 하차"] = dH > 0 ? src.holiday.goff / dH : 0;
      }
      if (useTimeZone) {
        for (const tz of TIME_ZONES) {
          out[`${tz}시 승차`] = dAll > 0 ? (src.tzRide?.[tz] || 0) / dAll : 0;
          out[`${tz}시 하차`] = dAll > 0 ? (src.tzGoff?.[tz] || 0) / dAll : 0;
        }
      }
    }
    return out;
  };

  const sortedGroups = [...groupMap.values()].sort((a, b) => {
    if (a.seq !== b.seq) return a.seq - b.seq;
    if (a.sttnId !== b.sttnId) return a.sttnId.localeCompare(b.sttnId);
    if (useUserType) {
      if (a.utCd !== b.utCd) return a.utCd.localeCompare(b.utCd);
      return a.utNm.localeCompare(b.utNm);
    }
    return 0;
  });

  const utOrder = [...utOrderMap.entries()]
    .sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]))
    .map(e => e[0]);

  return {
    nmMap, sortedGroups, bySttnMap, totalRaw, utTotalsRaw, utOrder, calcValues,
    hasData: rawItems.length > 0,
  };
}

function computeYoYValue(curVal, prevVal, usePercent) {
  if (curVal === null || curVal === undefined || prevVal === null || prevVal === undefined) {
    return null;
  }
  if (usePercent) {
    if (prevVal === 0) return null;
    return (curVal - prevVal) / prevVal;
  }
  return curVal - prevVal;
}

function buildManualMetricRow({
  routeId, metricType, label, basePairs, numericCols, diffCols, diffBaseMap,
  curTotalVals, prevTotalVals, useUserType, usePercent,
}) {
  const row = {
    "정류장 코드": "",
    "정류장 순번": null,
    "정류장 명칭": label,
    _rowType: "metric",
    _routeId: routeId,
    _metricType: metricType,
    _isMetric: true,
    _curTotalVals: curTotalVals,
    _prevTotalVals: prevTotalVals,
  };
  if (useUserType) row["이용자 유형"] = "";

  const pairByRide = new Map();
  const pairByGoff = new Map();
  for (const [rCol, gCol] of basePairs) {
    pairByRide.set(rCol, gCol);
    pairByGoff.set(gCol, rCol);
  }

  for (const col of numericCols) {
    if (diffCols.has(col)) {
      const base = diffBaseMap.get(col);
      if (pairByRide.has(base)) {
        const gCol = pairByRide.get(base);
        const denom = getManualOpsValue(routeId, metricType, gCol);
        if (denom !== null && prevTotalVals) {
          row[col] = computeYoYValue(
            curTotalVals[base] / denom,
            prevTotalVals[base] / denom,
            usePercent
          );
        } else {
          row[col] = null;
        }
      } else {
        row[col] = null;
      }
    } else if (pairByGoff.has(col)) {
      row[col] = getManualOpsValue(routeId, metricType, col);
    } else if (pairByRide.has(col)) {
      const gCol = pairByRide.get(col);
      const denom = getManualOpsValue(routeId, metricType, gCol);
      row[col] = denom !== null ? (curTotalVals[col] / denom) : null;
    } else {
      row[col] = null;
    }
  }
  return row;
}

function addRawCounts(dst, src, useTimeZone) {
  dst.ride += src.ride || 0;
  dst.goff += src.goff || 0;
  for (const dt of DAY_BUCKET_KEYS) {
    if (dst[dt] && src[dt]) {
      dst[dt].ride += src[dt].ride || 0;
      dst[dt].goff += src[dt].goff || 0;
    }
  }
  if (useTimeZone && dst.tzRide && src.tzRide) {
    for (const [k, v] of Object.entries(src.tzRide)) {
      dst.tzRide[k] = (dst.tzRide[k] || 0) + v;
    }
    for (const [k, v] of Object.entries(src.tzGoff || {})) {
      dst.tzGoff[k] = (dst.tzGoff[k] || 0) + v;
    }
  }
}

function makeEmptyRawBucket(includeTz) {
  const b = {
    ride: 0, goff: 0,
    weekday: { ride: 0, goff: 0 },
    mon: { ride: 0, goff: 0 },
    tue: { ride: 0, goff: 0 },
    wed: { ride: 0, goff: 0 },
    thu: { ride: 0, goff: 0 },
    fri: { ride: 0, goff: 0 },
    sat: { ride: 0, goff: 0 },
    holiday: { ride: 0, goff: 0 },
  };
  if (includeTz) {
    b.tzRide = {};
    b.tzGoff = {};
  }
  return b;
}

function pruneRouteMergeGroupsForRoutes(routes) {
  const validIds = new Set((routes || []).map(r => r.id));
  routeMergeGroups = routeMergeGroups.filter(g => {
    if (!g || !g.mainId || !validIds.has(g.mainId)) return false;
    if (!Array.isArray(g.branchIds) || !g.branchIds.length) return false;
    return g.branchIds.every(bid => validIds.has(bid));
  });
  if (!routeMergeGroups.some(g => g.id === activeMergeGroupId)) {
    activeMergeGroupId = routeMergeGroups.length ? routeMergeGroups[routeMergeGroups.length - 1].id : null;
  }
}

function getEffectiveDisplayEntities(routes) {
  const branchToMain = new Map();
  const mainToBranches = new Map();
  const validIds = new Set(routes.map(r => r.id));

  for (const grp of routeMergeGroups) {
    if (!grp || !validIds.has(grp.mainId)) continue;
    const branches = (grp.branchIds || []).filter(id => validIds.has(id) && id !== grp.mainId && !branchToMain.has(id));
    if (!branches.length) continue;
    mainToBranches.set(grp.mainId, branches);
    for (const bid of branches) branchToMain.set(bid, grp.mainId);
  }

  const entities = [];
  for (const r of routes) {
    if (branchToMain.has(r.id)) continue;
    const branches = mainToBranches.get(r.id) || [];
    const baseNo = r.no || r.id;
    const displayNo = branches.length > 0 ? `${baseNo}(외${branches.length})` : baseNo;
    entities.push({
      id: r.id,
      no: displayNo,
      mainRoute: r,
      branchIds: branches,
    });
  }
  return entities;
}

function aggregateMergedEntity(entity, routeMap, mode, useDailyAvg, useUserType, useTimeZone, dailyViewMode = "dow") {
  const mainEntry = routeMap ? routeMap.get(entity.mainRoute.id) : null;
  const branchEntries = entity.branchIds
    .map(bid => routeMap ? routeMap.get(bid) : null)
    .filter(e => e && e.rawItems && e.rawItems.length);

  const hasMain = !!(mainEntry && mainEntry.rawItems && mainEntry.rawItems.length);
  if (!hasMain && !branchEntries.length) return null;

  const baseMeta = (mainEntry && mainEntry.meta) || branchEntries[0].meta;
  const mainAgg = aggregateRouteItems(
    hasMain ? mainEntry.rawItems : [],
    mode,
    baseMeta,
    useDailyAvg,
    useUserType,
    useTimeZone,
    dailyViewMode
  );

  if (!branchEntries.length) return mainAgg;

  // 본선 정류장 매핑 (stMatchKey -> 본선에서 가장 앞 순번의 group 객체; 중복 합산 방지)
  const mainFirstGroupByKey = new Map();
  const mainSttnIdSet = new Set();
  for (const g of mainAgg.sortedGroups) {
    mainSttnIdSet.add(g.sttnId);
    const stMatchKey = useUserType ? `${g.sttnId}|${g.utCd}|${g.utNm}` : g.sttnId;
    if (!mainFirstGroupByKey.has(stMatchKey)) {
      mainFirstGroupByKey.set(stMatchKey, g);
    }
  }

  // 지선 전용 정류장 버킷 (stMatchKey -> group 객체, 본선 순번 종료 후 최하단 배치)
  const branchOnlyMap = new Map();
  const branchOnlyOrder = [];
  const branchNmMap = new Map();

  for (const bEntry of branchEntries) {
    const bAgg = aggregateRouteItems(bEntry.rawItems, mode, baseMeta, useDailyAvg, useUserType, useTimeZone, dailyViewMode);

    // 총합 및 이용자 유형별 총합 합산
    addRawCounts(mainAgg.totalRaw, bAgg.totalRaw, useTimeZone);
    if (useUserType) {
      for (const utNm of bAgg.utOrder) {
        const bUt = bAgg.utTotalsRaw.get(utNm);
        if (!bUt) continue;
        if (!mainAgg.utTotalsRaw.has(utNm)) {
          mainAgg.utTotalsRaw.set(utNm, makeEmptyRawBucket(true));
          mainAgg.utOrder.push(utNm);
        }
        addRawCounts(mainAgg.utTotalsRaw.get(utNm), bUt, useTimeZone);
      }
    }

    // 지선 내부에서 stMatchKey별 합산 (지선 내 순번 중복 시에도 sttn_id 기준 1회 합산)
    const branchKeyMap = new Map();
    const branchKeyOrder = [];
    for (const bg of bAgg.sortedGroups) {
      const stMatchKey = useUserType ? `${bg.sttnId}|${bg.utCd}|${bg.utNm}` : bg.sttnId;
      const nm = bAgg.nmMap.get(`${bg.seq}|${bg.sttnId}`) || "";
      if (nm && !branchNmMap.has(bg.sttnId)) branchNmMap.set(bg.sttnId, nm);

      if (!branchKeyMap.has(stMatchKey)) {
        branchKeyMap.set(stMatchKey, {
          sttnId: bg.sttnId,
          utCd: bg.utCd,
          utNm: bg.utNm,
          seq: bg.seq,
          ...makeEmptyRawBucket(useTimeZone),
        });
        branchKeyOrder.push(stMatchKey);
      }
      addRawCounts(branchKeyMap.get(stMatchKey), bg, useTimeZone);
    }

    for (const stMatchKey of branchKeyOrder) {
      const bgSum = branchKeyMap.get(stMatchKey);

      // bySttnMap 합산 (YoY 정류장 ID 기준 비교용)
      if (!mainAgg.bySttnMap.has(stMatchKey)) {
        mainAgg.bySttnMap.set(stMatchKey, makeEmptyRawBucket(false));
      }
      addRawCounts(mainAgg.bySttnMap.get(stMatchKey), bgSum, false);

      if (mainFirstGroupByKey.has(stMatchKey)) {
        // 본선 정류장에 합산 (가장 앞 순번에 1회만)
        addRawCounts(mainFirstGroupByKey.get(stMatchKey), bgSum, useTimeZone);
      } else if (useUserType && mainSttnIdSet.has(bgSum.sttnId)) {
        // 본선에 정류장은 있으나 해당 이용자 유형 행이 없었던 경우 본선 첫 순번 위치에 추가
        const mainRef = mainAgg.sortedGroups.find(mg => mg.sttnId === bgSum.sttnId);
        const newGrp = {
          seq: mainRef ? mainRef.seq : bgSum.seq,
          sttnId: bgSum.sttnId,
          utCd: bgSum.utCd,
          utNm: bgSum.utNm,
          ...makeEmptyRawBucket(useTimeZone),
        };
        addRawCounts(newGrp, bgSum, useTimeZone);
        mainAgg.sortedGroups.push(newGrp);
        mainFirstGroupByKey.set(stMatchKey, newGrp);
        const nmKey = `${newGrp.seq}|${newGrp.sttnId}`;
        if (!mainAgg.nmMap.has(nmKey) && branchNmMap.has(bgSum.sttnId)) {
          mainAgg.nmMap.set(nmKey, branchNmMap.get(bgSum.sttnId));
        }
      } else {
        // 본선에 없는 지선 전용 정류장
        if (!branchOnlyMap.has(stMatchKey)) {
          const bo = {
            seq: "지선",
            sttnId: bgSum.sttnId,
            utCd: bgSum.utCd,
            utNm: bgSum.utNm,
            _isBranchOnly: true,
            ...makeEmptyRawBucket(useTimeZone),
          };
          branchOnlyMap.set(stMatchKey, bo);
          branchOnlyOrder.push(stMatchKey);
        }
        addRawCounts(branchOnlyMap.get(stMatchKey), bgSum, useTimeZone);
      }
    }
  }

  // 본선 정류장 정렬 유지 후, 지선 전용 정류장을 최하단에 추가
  mainAgg.sortedGroups.sort((a, b) => {
    if (a.seq !== b.seq) return a.seq - b.seq;
    if (a.sttnId !== b.sttnId) return a.sttnId.localeCompare(b.sttnId);
    if (useUserType) {
      if (a.utCd !== b.utCd) return a.utCd.localeCompare(b.utCd);
      return a.utNm.localeCompare(b.utNm);
    }
    return 0;
  });

  for (const stMatchKey of branchOnlyOrder) {
    const bo = branchOnlyMap.get(stMatchKey);
    const nmKey = `${bo.seq}|${bo.sttnId}`;
    if (!mainAgg.nmMap.has(nmKey) && branchNmMap.has(bo.sttnId)) {
      mainAgg.nmMap.set(nmKey, branchNmMap.get(bo.sttnId));
    }
    mainAgg.sortedGroups.push(bo);
  }

  mainAgg.hasData = true;
  return mainAgg;
}

function buildSingleDateRouteMap(entity, routeMap, targetYmd) {
  if (!routeMap) return null;
  const out = new Map();
  const ids = [entity.mainRoute.id, ...entity.branchIds];
  for (const id of ids) {
    const entry = routeMap.get(id);
    if (!entry || !entry.rawItems || !entry.rawItems.length) continue;
    const filtered = entry.rawItems.filter(it => String(it._ymd || it.opr_ymd || "").trim() === targetYmd);
    if (filtered.length) {
      out.set(id, {
        route: entry.route,
        rawItems: filtered,
        meta: { calcDays: 1 },
      });
    }
  }
  return out;
}

function collectEntityDates(entity, routeMap) {
  const dateSet = new Set();
  if (!routeMap) return [];
  const ids = [entity.mainRoute.id, ...entity.branchIds];
  for (const id of ids) {
    const entry = routeMap.get(id);
    if (!entry || !entry.rawItems) continue;
    for (const it of entry.rawItems) {
      const ymd = String(it._ymd || it.opr_ymd || "").trim();
      if (ymd) dateSet.add(ymd);
    }
  }
  return [...dateSet].sort();
}

function formatResultPeriodLabel(result) {
  if (!result) return "";
  const mode = result.mode;
  const tag = String(result.periodTag || "").trim();
  if (mode === "daily") {
    const m = tag.match(/^(\d{8})_(\d{8})$/);
    if (m) {
      const [, s, e] = m;
      if (s === e) return formatYmdWithDow(s);
      return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}~${e.slice(0, 4)}-${e.slice(4, 6)}-${e.slice(6, 8)}`;
    }
    if (/^\d{8}$/.test(tag)) return formatYmdWithDow(tag);
    return tag;
  }
  if (mode === "monthly") {
    if (/^\d{6}$/.test(tag)) return `${tag.slice(0, 4)}년 ${Number(tag.slice(4, 6))}월`;
    return tag;
  }
  if (mode === "annual") {
    if (/^\d{4}$/.test(tag)) return `${tag}년`;
    return tag;
  }
  return tag;
}

function buildMultiRouteViewData(
  result, useDailyAvg, useUserType, useTimeZone, usePercent, showPerVehicle, showPerTrip, dailyViewMode = "dow"
) {
  const { mode, routes, curRouteMap, prevRouteMap, compareYoY } = result;
  const idCols = ["정류장 코드", "정류장 순번", "정류장 명칭"];
  if (useUserType) idCols.push("이용자 유형");

  let basePairs;
  if (mode === "annual" || mode === "monthly" || dailyViewMode === "none" || dailyViewMode === "date") {
    basePairs = [["승차", "하차"]];
  } else if (dailyViewMode === "dowSplit") {
    basePairs = [
      ["전체 승차", "전체 하차"],
      ["월 승차", "월 하차"],
      ["화 승차", "화 하차"],
      ["수 승차", "수 하차"],
      ["목 승차", "목 하차"],
      ["금 승차", "금 하차"],
      ["토 승차", "토 하차"],
      ["공 승차", "공 하차"],
    ];
  } else {
    basePairs = [
      ["전체 승차", "전체 하차"],
      ["평일 승차", "평일 하차"],
      ["토 승차", "토 하차"],
      ["공 승차", "공 하차"],
    ];
  }

  const diffSuffix = usePercent ? " 증감(%)" : " 증감";
  const numericCols = [];
  const diffCols = new Set();
  const diffBaseMap = new Map();
  const rideToDiffMap = new Map();
  const goffToRideMap = new Map();

  for (const [rCol, gCol] of basePairs) {
    goffToRideMap.set(gCol, rCol);
    numericCols.push(rCol, gCol);
    if (compareYoY) {
      const dr = `${rCol}${diffSuffix}`;
      const dg = `${gCol}${diffSuffix}`;
      numericCols.push(dr, dg);
      diffCols.add(dr);
      diffCols.add(dg);
      diffBaseMap.set(dr, rCol);
      diffBaseMap.set(dg, gCol);
      rideToDiffMap.set(rCol, dr);
    }
  }
  if (useTimeZone) {
    for (const tz of TIME_ZONES) {
      numericCols.push(`${tz}시 승차`, `${tz}시 하차`);
    }
  }

  const columns = [...idCols, ...numericCols];
  const rows = [];
  const entities = getEffectiveDisplayEntities(routes);
  const displayedRouteIds = [];

  const appendBlockRows = ({ blockId, routeDisplayNo, dateLabel, curAgg, prevAgg }) => {
    displayedRouteIds.push(blockId);

    // 1. 노선 총합 행
    const curTotalVals = curAgg.calcValues(curAgg.totalRaw);
    const prevTotalVals = prevAgg ? prevAgg.calcValues(prevAgg.totalRaw) : null;
    const totalRow = {
      "정류장 코드": dateLabel ? `${routeDisplayNo}\n${dateLabel}` : routeDisplayNo,
      "정류장 순번": null,
      "정류장 명칭": "총합",
      _rowType: "routeTotal",
      _routeId: blockId,
      _routeNo: routeDisplayNo,
      _dateLabel: dateLabel || "",
      _isMetric: false,
    };
    if (useUserType) totalRow["이용자 유형"] = "전체";
    for (const col of numericCols) {
      if (diffCols.has(col)) {
        const base = diffBaseMap.get(col);
        totalRow[col] = prevTotalVals ? computeYoYValue(curTotalVals[base], prevTotalVals[base], usePercent) : null;
      } else {
        totalRow[col] = curTotalVals[col] ?? 0;
      }
    }
    rows.push(totalRow);

    // 2. 대당 승차량 행 (체크 시, 하차 칼럼에 운행대수 직접 입력)
    if (showPerVehicle) {
      rows.push(buildManualMetricRow({
        routeId: blockId,
        metricType: "veh",
        label: "대당 승차량",
        basePairs,
        numericCols,
        diffCols,
        diffBaseMap,
        curTotalVals,
        prevTotalVals,
        useUserType,
        usePercent,
      }));
    }

    // 3. 회당 승차량 행 (체크 시, 하차 칼럼에 운행횟수 직접 입력)
    if (showPerTrip) {
      rows.push(buildManualMetricRow({
        routeId: blockId,
        metricType: "trip",
        label: "회당 승차량",
        basePairs,
        numericCols,
        diffCols,
        diffBaseMap,
        curTotalVals,
        prevTotalVals,
        useUserType,
        usePercent,
      }));
    }

    // 4. 이용자 유형별 총합 행
    if (useUserType) {
      for (const utNm of curAgg.utOrder) {
        const curUtRaw = curAgg.utTotalsRaw.get(utNm);
        if (!curUtRaw) continue;
        const curUtVals = curAgg.calcValues(curUtRaw);
        const prevUtRaw = prevAgg ? prevAgg.utTotalsRaw.get(utNm) : null;
        const prevUtVals = prevUtRaw ? prevAgg.calcValues(prevUtRaw) : null;

        const utRow = {
          "정류장 코드": "",
          "정류장 순번": null,
          "정류장 명칭": "총합",
          "이용자 유형": utNm,
          _rowType: "utTotal",
          _routeId: blockId,
          _isMetric: false,
        };
        for (const col of numericCols) {
          if (diffCols.has(col)) {
            const base = diffBaseMap.get(col);
            utRow[col] = prevUtVals ? computeYoYValue(curUtVals[base], prevUtVals[base], usePercent) : null;
          } else {
            utRow[col] = curUtVals[col] ?? 0;
          }
        }
        rows.push(utRow);
      }
    }

    // 5. 개별 정류장 행 (순번 변동으로 동일 sttn_id가 여러 행일 경우 ID별 통합 합산 후 가장 앞 순번에만 증감 표기)
    const seenSttnDiffKeys = new Set();
    for (const g of curAgg.sortedGroups) {
      const curVals = curAgg.calcValues(g);
      const stMatchKey = useUserType ? `${g.sttnId}|${g.utCd}|${g.utNm}` : g.sttnId;
      const isFirstForSttn = !seenSttnDiffKeys.has(stMatchKey);
      if (isFirstForSttn) seenSttnDiffKeys.add(stMatchKey);

      const curMergedStRaw = isFirstForSttn ? curAgg.bySttnMap.get(stMatchKey) : null;
      const curMergedStVals = curMergedStRaw ? curAgg.calcValues(curMergedStRaw) : null;
      const prevStRaw = (isFirstForSttn && prevAgg) ? prevAgg.bySttnMap.get(stMatchKey) : null;
      const prevVals = prevStRaw ? prevAgg.calcValues(prevStRaw) : null;

      const r = {
        "정류장 코드": g.sttnId,
        "정류장 순번": g.seq,
        "정류장 명칭": curAgg.nmMap.get(`${g.seq}|${g.sttnId}`) || "",
        _rowType: "station",
        _routeId: blockId,
        _isMetric: false,
        _isBranchOnly: !!g._isBranchOnly,
      };
      if (useUserType) r["이용자 유형"] = g.utNm;

      for (const col of numericCols) {
        if (diffCols.has(col)) {
          if (!isFirstForSttn || !curMergedStVals || !prevVals) {
            r[col] = null;
          } else {
            const base = diffBaseMap.get(col);
            r[col] = computeYoYValue(curMergedStVals[base], prevVals[base], usePercent);
          }
        } else {
          r[col] = curVals[col] ?? 0;
        }
      }
      rows.push(r);
    }
  };

  for (const entity of entities) {
    if (mode === "daily" && dailyViewMode === "date") {
      const entityDates = collectEntityDates(entity, curRouteMap);
      for (const ymd of entityDates) {
        const curDateMap = buildSingleDateRouteMap(entity, curRouteMap, ymd);
        const curAgg = aggregateMergedEntity(entity, curDateMap, "daily_single", false, useUserType, useTimeZone, "date");
        if (!curAgg || !curAgg.hasData) continue;

        let prevAgg = null;
        if (compareYoY && prevRouteMap) {
          const prevYmd = shiftYmdByDays(ymd, -364);
          const prevDateMap = buildSingleDateRouteMap(entity, prevRouteMap, prevYmd);
          prevAgg = aggregateMergedEntity(entity, prevDateMap, "daily_single", false, useUserType, false, "date");
        }

        appendBlockRows({
          blockId: `${entity.id}::${ymd}`,
          routeDisplayNo: entity.no,
          dateLabel: formatYmdWithDow(ymd),
          curAgg,
          prevAgg,
        });
      }
    } else {
      const curAgg = aggregateMergedEntity(entity, curRouteMap, mode, useDailyAvg, useUserType, useTimeZone, dailyViewMode);
      if (!curAgg || !curAgg.hasData) continue;

      const prevAgg = (compareYoY && prevRouteMap)
        ? aggregateMergedEntity(entity, prevRouteMap, mode, useDailyAvg, useUserType, false, dailyViewMode)
        : null;

      appendBlockRows({
        blockId: entity.id,
        routeDisplayNo: entity.no,
        dateLabel: formatResultPeriodLabel(result),
        curAgg,
        prevAgg,
      });
    }
  }

  return {
    columns, basePairs, numericCols, diffCols, diffBaseMap,
    rideToDiffMap, goffToRideMap, rows, entities, displayedRouteIds,
  };
}

function getStationMergeKey(row) {
  if (row._rowType !== "station" && row._rowType !== "utTotal") return null;
  const seq = row["정류장 순번"] === null || row["정류장 순번"] === undefined ? "" : String(row["정류장 순번"]);
  return `${row._routeId}|${row._rowType}|${row["정류장 코드"]}|${seq}|${row["정류장 명칭"]}`;
}

const VSCROLL_ROW_HEIGHT = 29;
const VSCROLL_DATE_ROW_HEIGHT = 44;
const VSCROLL_OVERSCAN = 12;
const MERGE_ID_COLS = new Set(["정류장 코드", "정류장 순번", "정류장 명칭"]);

let virtualTableState = null;
let vscrollRafId = 0;

function fastFormatInt(n) {
  if (n >= -999 && n <= 999) return String(n);
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatNumericDisplay(val, isDiff, isMetric, usePercent) {
  if (val === null || val === undefined || val === "") {
    return { text: "-", cls: "diff-muted" };
  }
  const num = Number(val);
  if (!Number.isFinite(num)) return { text: "-", cls: "diff-muted" };

  if (isDiff) {
    if (usePercent) {
      const pct = num * 100;
      const rounded = (Math.round(pct * 10) / 10) || 0;
      const sign = rounded > 0 ? "+" : "";
      const cls = rounded > 0 ? "diff-pos" : (rounded < 0 ? "diff-neg" : "diff-muted");
      return { text: `${sign}${rounded.toFixed(1)}%`, cls };
    }
    const rounded = Math.round(num) || 0;
    const sign = rounded > 0 ? "+" : "";
    const cls = rounded > 0 ? "diff-pos" : (rounded < 0 ? "diff-neg" : "diff-muted");
    return { text: `${sign}${fastFormatInt(rounded)}`, cls };
  }

  const roundedVal = Math.round(num) || 0;
  return { text: fastFormatInt(roundedVal), cls: "" };
}

function formatCellHtml(val, isDiff, isMetric, usePercent, extraAttrs = "") {
  const { text, cls } = formatNumericDisplay(val, isDiff, isMetric, usePercent);
  const fullCls = cls ? `num ${cls}` : "num";
  return `<td class="${fullCls}"${extraAttrs}>${text}</td>`;
}

function formatHeaderHtml(col) {
  if (col === "정류장 코드") return "정류장<br>코드";
  if (col === "정류장 순번") return "정류장<br>순번";
  if (col === "이용자 유형") return "이용자<br>유형";
  if (col.endsWith(" 증감(%)")) {
    return `${escapeHtml(col.slice(0, -" 증감(%)".length))}<br>증감(%)`;
  }
  if (col.endsWith(" 증감")) {
    return `${escapeHtml(col.slice(0, -3))}<br>증감`;
  }
  const m = col.match(/^(전체|평일|월|화|수|목|금|토|공|\d{2}시) (승차|하차)$/);
  if (m) {
    return `${escapeHtml(m[1])}<br>${escapeHtml(m[2])}`;
  }
  return escapeHtml(col);
}

function measureApproxTextPx(str, fontSize = 12.5) {
  let px = 0;
  const s = String(str || "");
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    px += (code >= 0x3000) ? fontSize : (fontSize * 0.58);
  }
  return Math.ceil(px);
}

// DOM table-layout:auto 실측 없이 JS에서 즉시 열 너비 산출 (대용량 시간대별 Reflow 제거)
function estimateColumnWidths(columns, numericCols, rows, diffCols, usePercent) {
  const numSet = new Set(numericCols);
  let maxCodePx = 68;
  let maxSttnPx = 96;
  let maxUtPx = 72;
  let maxNumPx = 56;

  // 헤더 폭 반영
  for (const col of columns) {
    if (!numSet.has(col)) continue;
    const hdr = formatHeaderHtml(col).split("<br>");
    for (const line of hdr) {
      const w = measureApproxTextPx(line, 12) + 14;
      if (w > maxNumPx) maxNumPx = w;
    }
  }

  // 데이터 폭 반영 (수치 열은 routeTotal 중심 + 일부 샘플만 스캔해 O(1)급 속도 유지)
  const sampleLimit = Math.min(rows.length, 300);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r._rowType === "routeTotal") {
      if (r._dateLabel) {
        const labelPx = measureApproxTextPx(r._dateLabel, 9.5) + 12;
        const neededCodePx = Math.ceil(labelPx - 52);
        if (neededCodePx > maxCodePx) maxCodePx = neededCodePx;
      }
      // 수치 열 최대값은 총합 행에서 결정됨
      for (const col of numericCols) {
        const v = r[col];
        if (v === null || v === undefined || v === "") continue;
        const disp = formatNumericDisplay(v, diffCols.has(col), false, usePercent);
        const w = measureApproxTextPx(disp.text, 12.5) + 16;
        if (w > maxNumPx) maxNumPx = w;
      }
    }
    if (i < sampleLimit) {
      if (r._rowType === "station") {
        const codeW = measureApproxTextPx(r["정류장 코드"], 12.5) + 16;
        if (codeW > maxCodePx) maxCodePx = codeW;
      }
      const nm = r["정류장 명칭"];
      if (nm) {
        const nmW = measureApproxTextPx(nm, 12.5) + 16;
        if (nmW > maxSttnPx) maxSttnPx = nmW;
      }
      if (r["이용자 유형"]) {
        const utW = measureApproxTextPx(r["이용자 유형"], 12.5) + 16;
        if (utW > maxUtPx) maxUtPx = utW;
      }
    }
  }

  maxCodePx = Math.min(110, Math.max(68, maxCodePx));
  maxSttnPx = Math.min(200, Math.max(96, maxSttnPx));
  maxUtPx = Math.min(120, Math.max(68, maxUtPx));
  maxNumPx = Math.min(120, Math.max(56, maxNumPx));

  const widths = columns.map(col => {
    if (col === "정류장 코드") return maxCodePx;
    if (col === "정류장 순번") return 52;
    if (col === "정류장 명칭") return maxSttnPx;
    if (col === "이용자 유형") return maxUtPx;
    return maxNumPx;
  });

  const totalWidth = widths.reduce((a, b) => a + b, 0);
  return { widths, totalWidth };
}

function findOffsetIndex(offsets, y) {
  let lo = 0;
  let hi = offsets.length - 2;
  if (hi < 0) return 0;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offsets[mid + 1] <= y) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function rebuildVirtualVisibleRows() {
  if (!virtualTableState) return;
  const { view } = virtualTableState;
  const { rows, useUserType } = view;
  const visibleRows = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r._rowType !== "routeTotal" && collapsedRoutes.has(r._routeId)) continue;
    visibleRows.push({
      row: r,
      origIdx: i,
      sameAsPrev: false,
      sameAsNext: false,
    });
  }

  if (useUserType && visibleRows.length > 1) {
    for (let i = 0; i < visibleRows.length; i++) {
      const k = getStationMergeKey(visibleRows[i].row);
      if (!k) continue;
      if (i > 0 && getStationMergeKey(visibleRows[i - 1].row) === k) {
        visibleRows[i].sameAsPrev = true;
      }
      if (i + 1 < visibleRows.length && getStationMergeKey(visibleRows[i + 1].row) === k) {
        visibleRows[i].sameAsNext = true;
      }
    }
  }

  const rowOffsets = new Array(visibleRows.length + 1);
  rowOffsets[0] = 0;
  for (let i = 0; i < visibleRows.length; i++) {
    const h = visibleRows[i].row._dateLabel ? VSCROLL_DATE_ROW_HEIGHT : VSCROLL_ROW_HEIGHT;
    rowOffsets[i + 1] = rowOffsets[i] + h;
  }

  virtualTableState.visibleRows = visibleRows;
  virtualTableState.rowOffsets = rowOffsets;
  virtualTableState.totalHeight = rowOffsets[visibleRows.length] || 0;
  virtualTableState.lastStart = -1;
  virtualTableState.lastEnd = -1;
}

function buildVirtualRowHtml(entry, state, isFirstVisible) {
  const { view, numSet } = state;
  const { columns, diffCols, diffBaseMap, goffToRideMap, useUserType, usePercent } = view;
  const r = entry.row;
  const origIdx = entry.origIdx;

  const trClasses = [];
  if (r._rowType === "routeTotal") {
    trClasses.push("total-row", "route-total-row");
    if (r._dateLabel) trClasses.push("route-date-row");
  } else if (r._rowType === "utTotal") {
    trClasses.push("total-row");
  } else if (r._rowType === "metric") {
    trClasses.push("metric-row");
  } else if (r._isBranchOnly) {
    trClasses.push("branch-only-row");
  }

  const parts = [];
  const routeIdEsc = escapeHtml(r._routeId);
  if (r._rowType === "routeTotal") {
    parts.push(`<tr class="${trClasses.join(" ")}" data-route-id="${routeIdEsc}" data-row-index="${origIdx}" data-toggle-route="${routeIdEsc}">`);
  } else {
    parts.push(`<tr class="${trClasses.join(" ")}" data-route-id="${routeIdEsc}" data-row-index="${origIdx}">`);
  }

  const isCollapsed = r._rowType === "routeTotal" && collapsedRoutes.has(r._routeId);
  const foldGlyph = isCollapsed ? "▶" : "▼";

  for (let cIdx = 0; cIdx < columns.length; cIdx++) {
    const col = columns[cIdx];

    if (r._rowType === "routeTotal") {
      if (col === "정류장 코드") {
        if (r._dateLabel) {
          parts.push(`<td class="ctr route-date-cell" colspan="2"><span class="fold-icon">${foldGlyph}</span>${escapeHtml(r._routeNo)}<br><span class="route-date-sub">${escapeHtml(r._dateLabel)}</span></td>`);
        } else {
          parts.push(`<td class="ctr" colspan="2"><span class="fold-icon">${foldGlyph}</span>${escapeHtml(r._routeNo)}</td>`);
        }
        continue;
      }
      if (col === "정류장 순번") continue;
    }

    if (r._rowType === "metric" && goffToRideMap.has(col)) {
      const rideCol = goffToRideMap.get(col);
      const placeholder = r._metricType === "veh" ? "대수" : "횟수";
      const valStr = r[col] !== null && r[col] !== undefined ? String(r[col]) : "";
      parts.push(`<td class="num ops-input-cell"><input type="number" class="ops-cell-input" min="0" step="any" placeholder="${placeholder}" value="${escapeHtml(valStr)}" data-row-index="${origIdx}" data-route-id="${routeIdEsc}" data-metric-type="${escapeHtml(r._metricType)}" data-goff-col="${escapeHtml(col)}" data-ride-col="${escapeHtml(rideCol)}" /></td>`);
      continue;
    }

    if (useUserType && MERGE_ID_COLS.has(col) && (r._rowType === "station" || r._rowType === "utTotal")) {
      const baseCls = col === "정류장 순번" ? "ctr" : "txt";
      const cls = entry.sameAsNext ? `${baseCls} merged-has-next` : baseCls;
      if (entry.sameAsPrev && !isFirstVisible) {
        parts.push(`<td class="${cls}"></td>`);
      } else {
        const val = r[col] === null || r[col] === undefined ? "" : String(r[col]);
        parts.push(`<td class="${cls}">${escapeHtml(val)}</td>`);
      }
      continue;
    }

    if (numSet.has(col)) {
      let extraAttrs = "";
      if (r._rowType === "metric") {
        if (diffCols.has(col)) {
          const base = diffBaseMap.get(col);
          if (base && !goffToRideMap.has(base)) {
            extraAttrs = ` data-metric-diff-for="${escapeHtml(base)}"`;
          }
        } else {
          extraAttrs = ` data-metric-val-for="${escapeHtml(col)}"`;
        }
      }
      parts.push(formatCellHtml(r[col], diffCols.has(col), r._isMetric, usePercent, extraAttrs));
    } else {
      const val = r[col] === null || r[col] === undefined ? "" : String(r[col]);
      const cls = col === "정류장 순번" ? "ctr" : "txt";
      parts.push(`<td class="${cls}">${escapeHtml(val)}</td>`);
    }
  }

  parts.push("</tr>");
  return parts.join("");
}

function renderVirtualBody(force = false) {
  if (!virtualTableState) return;
  const tableWrap = document.getElementById("tableWrap");
  const tbody = document.getElementById("resultTbody");
  if (!tableWrap || !tbody) return;

  const { visibleRows, rowOffsets, totalHeight, view } = virtualTableState;
  const totalCount = visibleRows.length;
  if (!totalCount) {
    tbody.innerHTML = "";
    virtualTableState.lastStart = 0;
    virtualTableState.lastEnd = 0;
    return;
  }

  const parentH = tableWrap.parentElement ? (tableWrap.parentElement.clientHeight || 0) : 0;
  const winH = window.innerHeight || 900;
  const viewH = Math.max(tableWrap.clientHeight || 0, parentH > 0 ? parentH : winH, 600);
  const maxScroll = Math.max(0, totalHeight - viewH);
  const scrollTop = Math.min(Math.max(0, tableWrap.scrollTop || 0), maxScroll);
  const firstVis = findOffsetIndex(rowOffsets, scrollTop);
  const lastVis = findOffsetIndex(rowOffsets, scrollTop + viewH);

  const startIdx = Math.max(0, firstVis - VSCROLL_OVERSCAN);
  const endIdx = Math.min(totalCount, lastVis + 1 + VSCROLL_OVERSCAN);

  if (!force && startIdx === virtualTableState.lastStart && endIdx === virtualTableState.lastEnd) {
    return;
  }
  virtualTableState.lastStart = startIdx;
  virtualTableState.lastEnd = endIdx;

  const topPad = rowOffsets[startIdx] || 0;
  const bottomPad = Math.max(0, totalHeight - (rowOffsets[endIdx] || totalHeight));
  const colSpanAll = view.columns.length;

  const parts = [];
  if (topPad > 0) {
    parts.push(`<tr class="vscroll-spacer" aria-hidden="true"><td colspan="${colSpanAll}" style="height:${topPad}px;"></td></tr>`);
  }
  for (let i = startIdx; i < endIdx; i++) {
    parts.push(buildVirtualRowHtml(visibleRows[i], virtualTableState, i === startIdx));
  }
  if (bottomPad > 0) {
    parts.push(`<tr class="vscroll-spacer" aria-hidden="true"><td colspan="${colSpanAll}" style="height:${bottomPad}px;"></td></tr>`);
  }

  tbody.innerHTML = parts.join("");
}

function scheduleVirtualRender() {
  if (vscrollRafId) return;
  vscrollRafId = requestAnimationFrame(() => {
    vscrollRafId = 0;
    renderVirtualBody(false);
  });
}

function applyCollapsedRowStates() {
  if (!virtualTableState) return;
  rebuildVirtualVisibleRows();
  renderVirtualBody(true);
}

function updateMergeButtonUI() {
  const btn = document.getElementById("mergeRoutesBtn");
  if (!btn) return;
  const routeCount = lastResult && Array.isArray(lastResult.routes) ? lastResult.routes.length : 0;
  btn.disabled = routeCount < 2;
  const activeCount = routeMergeGroups.filter(g => g.mainId && g.branchIds && g.branchIds.length > 0).length;
  btn.textContent = activeCount > 0 ? `노선 합치기 (${activeCount})` : "노선 합치기";
  btn.classList.toggle("btn-has-override", activeCount > 0);
}

function renderResultTable() {
  const togglesEl = document.getElementById("toolbarToggles");
  const downloadBtn = document.getElementById("downloadBtn");
  const includeRawWrap = document.getElementById("includeRawWrap");
  const tableControlRow = document.getElementById("tableControlRow");
  const percentWrap = document.getElementById("percentToggleWrap");
  const tableWrap = document.getElementById("tableWrap");

  if (!lastResult) {
    virtualTableState = null;
    togglesEl.style.display = "none";
    downloadBtn.style.display = "none";
    includeRawWrap.style.display = "none";
    if (tableControlRow) tableControlRow.style.display = "none";
    percentWrap.style.display = "none";
    tableWrap.style.display = "none";
    updateMergeButtonUI();
    return;
  }

  const isDaily = lastResult.mode === "daily";
  const byDowWrap = document.getElementById("byDowToggleWrap");
  const splitWeekdayWrap = document.getElementById("splitWeekdayToggleWrap");
  const byDateWrap = document.getElementById("byDateToggleWrap");

  const useDailyAvg = document.getElementById("toggleDailyAvg").checked;
  const useByDow = isDaily && !!document.getElementById("toggleByDow")?.checked;
  const useSplitWeekday = useByDow && !!document.getElementById("toggleSplitWeekday")?.checked;
  const useByDate = isDaily && !useByDow && !!document.getElementById("toggleByDate")?.checked;
  const useUserType = document.getElementById("toggleUserType").checked;
  const useTimeZone = document.getElementById("toggleTimeZone").checked;
  const showPerVehicle = document.getElementById("togglePerVehicle").checked;
  const showPerTrip = document.getElementById("togglePerTrip").checked;
  const usePercent = lastResult.compareYoY && document.getElementById("togglePercent").checked;

  if (byDowWrap) byDowWrap.style.display = isDaily ? "inline-flex" : "none";
  if (splitWeekdayWrap) splitWeekdayWrap.style.display = (isDaily && useByDow) ? "inline-flex" : "none";
  if (byDateWrap) byDateWrap.style.display = isDaily ? "inline-flex" : "none";
  percentWrap.style.display = lastResult.compareYoY ? "inline-flex" : "none";

  let dailyViewMode = "dow";
  if (isDaily) {
    if (useByDate) dailyViewMode = "date";
    else if (useByDow) dailyViewMode = useSplitWeekday ? "dowSplit" : "dow";
    else dailyViewMode = "none";
  }

  const view = buildMultiRouteViewData(
    lastResult, useDailyAvg, useUserType, useTimeZone, usePercent, showPerVehicle, showPerTrip, dailyViewMode
  );
  const { columns, numericCols, diffCols, rows, entities } = view;
  const fullView = { ...view, useUserType, usePercent };
  lastResult.currentView = fullView;
  if (lastResult.periodTag && entities && entities.length) {
    lastResult.filename = buildResultFilename(entities, lastResult.periodTag);
  }

  const table = document.getElementById("resultTable");
  if (!rows.length) {
    virtualTableState = null;
    togglesEl.style.display = "none";
    downloadBtn.style.display = "none";
    includeRawWrap.style.display = "none";
    if (tableControlRow) tableControlRow.style.display = "none";
    tableWrap.style.display = "none";
    updateMergeButtonUI();
    return;
  }

  const { widths, totalWidth } = estimateColumnWidths(columns, numericCols, rows, diffCols, usePercent);
  const colHtml = "<colgroup>" + widths.map(w => `<col style="width:${w}px">`).join("") + "</colgroup>";
  const headHtml = "<thead><tr>" + columns.map(c => `<th>${formatHeaderHtml(c)}</th>`).join("") + "</tr></thead>";

  togglesEl.style.display = "flex";
  downloadBtn.style.display = "inline-block";
  includeRawWrap.style.display = "inline-flex";
  if (tableControlRow) tableControlRow.style.display = "flex";
  tableWrap.style.display = "block";

  table.style.width = `${totalWidth}px`;
  table.style.tableLayout = "fixed";
  table.innerHTML = colHtml + headHtml + '<tbody id="resultTbody"></tbody>';
  updateMergeButtonUI();

  virtualTableState = {
    view: fullView,
    numSet: new Set(numericCols),
    visibleRows: [],
    rowOffsets: [0],
    totalHeight: 0,
    lastStart: -1,
    lastEnd: -1,
  };
  rebuildVirtualVisibleRows();
  renderVirtualBody(true);
}

function handleOpsCellInput(inputEl) {
  if (!lastResult || !lastResult.currentView) return;
  const rowIndex = Number(inputEl.dataset.rowIndex);
  const routeId = inputEl.dataset.routeId;
  const metricType = inputEl.dataset.metricType;
  const goffCol = inputEl.dataset.goffCol;
  const rideCol = inputEl.dataset.rideCol;

  const { rows, rideToDiffMap, usePercent } = lastResult.currentView;
  const row = rows[rowIndex];
  if (!row || row._rowType !== "metric") return;

  const denom = setManualOpsValue(routeId, metricType, goffCol, inputEl.value);
  row[goffCol] = denom;

  const curRide = row._curTotalVals ? row._curTotalVals[rideCol] : null;
  const prevRide = row._prevTotalVals ? row._prevTotalVals[rideCol] : null;

  const newVal = (denom !== null && curRide !== null && curRide !== undefined)
    ? (curRide / denom)
    : null;
  row[rideCol] = newVal;

  const tr = inputEl.closest("tr");
  if (!tr) return;

  const valTd = [...tr.children].find(td => td.dataset.metricValFor === rideCol);
  if (valTd) {
    const disp = formatNumericDisplay(newVal, false, true, usePercent);
    valTd.className = disp.cls ? `num ${disp.cls}` : "num";
    valTd.textContent = disp.text;
  }

  const diffCol = rideToDiffMap.get(rideCol);
  if (diffCol) {
    const newDiff = (denom !== null && curRide !== null && prevRide !== null && prevRide !== undefined)
      ? computeYoYValue(curRide / denom, prevRide / denom, usePercent)
      : null;
    row[diffCol] = newDiff;

    const diffTd = [...tr.children].find(td => td.dataset.metricDiffFor === rideCol);
    if (diffTd) {
      const disp = formatNumericDisplay(newDiff, true, true, usePercent);
      diffTd.className = disp.cls ? `num ${disp.cls}` : "num";
      diffTd.textContent = disp.text;
    }
  }
}

// --- Excel Download (ExcelJS + 노선별 아웃라인 그룹화 + 수식 인젝션 방어) ---
function pxToExcelWidth(px) {
  return Math.round(((px - 5) / 8) * 100) / 100;
}

function safeExcelCell(val) {
  if (val === null || val === undefined) return "";
  if (typeof val === "string" && /^[=+\-@\t\r]/.test(val)) {
    return `'${val}`;
  }
  return val;
}

async function downloadExcel() {
  if (!lastResult || !lastResult.currentView || !lastResult.currentView.rows.length) return;
  const { columns, numericCols, diffCols, goffToRideMap, rows, useUserType, usePercent } = lastResult.currentView;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("집계결과", { views: [{}] });
  ws.properties.outlineProperties = { summaryBelow: false, summaryRight: false };

  ws.addRow(columns);
  const colIndexMap = {};
  columns.forEach((c, idx) => { colIndexMap[c] = idx + 1; });
  const tallTotalRowNums = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const rowVals = columns.map(c => {
      if (r._rowType === "routeTotal" && c === "정류장 순번") return "";
      const v = r[c];
      if (v === null || v === undefined) return "";
      return safeExcelCell(v);
    });
    const added = ws.addRow(rowVals);
    const excelRowNum = i + 2;

    if (r._rowType === "routeTotal") {
      added.font = { bold: true };
      const titleCell = ws.getCell(excelRowNum, 1);
      if (r._dateLabel) {
        titleCell.value = {
          richText: [
            { font: { bold: true, size: 11 }, text: `${safeExcelCell(r._routeNo)}\n` },
            { font: { bold: false, size: 9, color: { argb: "FF6B7280" } }, text: r._dateLabel },
          ],
        };
        tallTotalRowNums.push(excelRowNum);
      }
      ws.mergeCells(excelRowNum, 1, excelRowNum, 2);
      titleCell.alignment = { horizontal: "center", vertical: "middle", wrapText: !!r._dateLabel };
    } else {
      added.outlineLevel = 1;
      if (r._rowType === "utTotal") {
        added.font = { bold: true };
      }
    }

    for (const col of numericCols) {
      const cell = added.getCell(colIndexMap[col]);
      if (typeof cell.value === "number") {
        if (diffCols.has(col)) {
          if (usePercent) {
            cell.numFmt = "+0.0%;-0.0%;0.0%";
          } else {
            cell.numFmt = "+#,##0;-#,##0;0";
          }
          if (cell.value > 0) {
            cell.font = { ...(cell.font || {}), color: { argb: "FF00A651" } };
          } else if (cell.value < 0) {
            cell.font = { ...(cell.font || {}), color: { argb: "FFDC2626" } };
          }
        } else if (r._rowType === "metric" && goffToRideMap.has(col)) {
          cell.numFmt = Number.isInteger(cell.value) ? "#,##0" : "#,##0.##";
        } else {
          cell.numFmt = "#,##0";
        }
      }
    }
  }

  if (useUserType && rows.length > 1) {
    let i = 0;
    while (i < rows.length) {
      const k = getStationMergeKey(rows[i]);
      if (!k) { i++; continue; }
      let j = i + 1;
      while (j < rows.length && getStationMergeKey(rows[j]) === k) j++;
      if (j - i > 1) {
        const startR = i + 2;
        const endR = j + 1;
        for (const mCol of ["정류장 코드", "정류장 순번", "정류장 명칭"]) {
          const cIdx = colIndexMap[mCol];
          if (cIdx) {
            ws.mergeCells(startR, cIdx, endR, cIdx);
            ws.getCell(startR, cIdx).alignment = { vertical: "middle" };
          }
        }
      }
      i = j;
    }
  }

  if (colIndexMap["정류장 코드"]) {
    ws.getColumn(colIndexMap["정류장 코드"]).width = 14;
  }
  if (colIndexMap["정류장 순번"]) {
    ws.getColumn(colIndexMap["정류장 순번"]).width = 10;
  }
  if (colIndexMap["정류장 명칭"]) {
    ws.getColumn(colIndexMap["정류장 명칭"]).width = pxToExcelWidth(350);
  }
  if (colIndexMap["이용자 유형"]) {
    ws.getColumn(colIndexMap["이용자 유형"]).width = pxToExcelWidth(170);
  }

  for (const rNum of tallTotalRowNums) {
    const row = ws.getRow(rNum);
    row.height = 34;
    for (let cIdx = 1; cIdx <= columns.length; cIdx++) {
      const cell = row.getCell(cIdx);
      if (cIdx <= 2) {
        cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
      } else {
        cell.alignment = { ...(cell.alignment || {}), vertical: "middle" };
      }
    }
  }

  const includeRaw = document.getElementById("includeRawData")?.checked;
  if (includeRaw) {
    const allRaw = [];
    const colSet = new Set();
    const pushEntries = routeMap => {
      if (!routeMap) return;
      for (const route of lastResult.routes) {
        const entry = routeMap.get(route.id);
        if (entry && entry.rawItems.length) {
          for (const item of entry.rawItems) {
            allRaw.push(item);
            for (const k of Object.keys(item)) {
              if (k !== "_day_type" && k !== "_dow_key" && k !== "_ymd") colSet.add(k);
            }
          }
        }
      }
    };
    pushEntries(lastResult.curRouteMap);
    if (lastResult.compareYoY && lastResult.prevRouteMap) {
      pushEntries(lastResult.prevRouteMap);
    }
    if (allRaw.length > 0) {
      const rawWs = wb.addWorksheet("원본데이터");
      const rawCols = [...colSet];
      rawWs.addRow(rawCols);
      for (const item of allRaw) {
        rawWs.addRow(rawCols.map(k => safeExcelCell(item[k])));
      }
    }
  }

  const buffer = await wb.xlsx.writeBuffer();
  const blob = new Blob([buffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = lastResult.filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// --- Route Search Modal (최대 30개, 클릭 즉시 반영) ---
function updateRouteModalUI() {
  const preview = document.getElementById("routePreview");
  const countEl = document.getElementById("routeModalCount");
  if (countEl) countEl.textContent = `(${selectedRoutes.length}/${MAX_ROUTES})`;
  preview.textContent = selectedRoutes.map(r => r.no ? `${r.no}(${r.id})` : r.id).join(" ");

  const selectedSet = new Set(selectedRoutes.map(r => r.id));
  document.querySelectorAll("#routeResultBody tr").forEach(tr => {
    const isSel = selectedSet.has(tr.dataset.id);
    tr.classList.toggle("selected-row", isSel);
    const btn = tr.querySelector(".route-radio-btn");
    if (btn) {
      btn.classList.toggle("checked", isSel);
      btn.setAttribute("aria-checked", isSel ? "true" : "false");
    }
  });
}

function toggleDialogRoute(id, no, nm) {
  const idx = selectedRoutes.findIndex(r => r.id === id);
  if (idx >= 0) {
    selectedRoutes.splice(idx, 1);
  } else {
    if (selectedRoutes.length >= MAX_ROUTES) return;
    selectedRoutes.push({ id, no, nm });
  }
  renderSelectedRoutes();
  updateRouteModalUI();
}

function renderRouteSearch(keyword) {
  const tbody = document.getElementById("routeResultBody");
  const tokens = [...new Set(keyword.trim().split(/\s+/).filter(Boolean).map(t => t.toLowerCase()))];
  if (!tokens.length) {
    tbody.innerHTML = "";
    return;
  }

  const fullQuery = keyword.trim().toLowerCase();
  const scored = [];
  for (const r of routeList) {
    const no = (r["노선번호"] || "").trim().toLowerCase();
    const nm = (r["노선명"] || "").toLowerCase();
    const tp = (r["교통수단 상세구분명"] || "").toLowerCase();
    const exactFull = no === fullQuery ? 1 : 0;
    let mc = 0;
    let eb = 0;
    let noStarts = 0;
    let noIncludes = 0;
    for (const t of tokens) {
      if (no.includes(t) || nm.includes(t) || tp.includes(t)) mc++;
      if (no === t) eb++;
      if (no.startsWith(t)) noStarts++;
      if (no.includes(t)) noIncludes++;
    }
    if (mc > 0) scored.push({ r, no, exactFull, mc, eb, noStarts, noIncludes });
  }

  scored.sort((a, b) =>
    b.exactFull - a.exactFull ||
    b.mc - a.mc ||
    b.eb - a.eb ||
    b.noStarts - a.noStarts ||
    b.noIncludes - a.noIncludes ||
    a.no.length - b.no.length ||
    a.no.localeCompare(b.no)
  );
  const top = scored.slice(0, 200);
  const selectedSet = new Set(selectedRoutes.map(r => r.id));

  tbody.innerHTML = top.map(({ r }) => {
    const id = r["노선아이디"] || "";
    const isSel = selectedSet.has(id);
    return `
      <tr class="${isSel ? "selected-row" : ""}" data-id="${escapeHtml(id)}" data-no="${escapeHtml(r["노선번호"])}" data-nm="${escapeHtml(r["노선명"])}">
        <td style="text-align: center;"><button type="button" class="route-radio-btn${isSel ? " checked" : ""}" role="radio" aria-checked="${isSel ? "true" : "false"}" aria-label="노선 선택"></button></td>
        <td>${escapeHtml(id)}</td>
        <td>${escapeHtml(r["노선번호"])}</td>
        <td>${escapeHtml(r["노선명"])}</td>
        <td>${escapeHtml(r["교통수단 상세구분명"])}</td>
        <td>${escapeHtml(r["기점 정류장 명"])}</td>
        <td>${escapeHtml(r["종점 정류장 명"])}</td>
      </tr>
    `;
  }).join("");
}

// --- Route-Specific Region Adjustment Modal (즉시 반영) ---
function ensureRouteOverride(routeId) {
  let ov = routeRegionOverrides.get(routeId);
  if (!ov) {
    ov = { add: [], remove: [] };
    routeRegionOverrides.set(routeId, ov);
  }
  return ov;
}

function cleanupEmptyOverride(routeId) {
  const ov = routeRegionOverrides.get(routeId);
  if (ov && (!ov.add || !ov.add.length) && (!ov.remove || !ov.remove.length)) {
    routeRegionOverrides.delete(routeId);
  }
}

function renderRouteRegionModal() {
  const container = document.getElementById("routeRegionList");
  container.innerHTML = "";

  if (!selectedRoutes.length) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = "먼저 노선 코드를 1개 이상 선택해 주세요.";
    container.appendChild(empty);
    return;
  }

  const useAuto = isAutoAssignRegion();
  const manualBaseCodes = parseCodes(document.getElementById("sggInput").value);

  for (const r of selectedRoutes) {
    const baseCodes = getBaseSggListForRoute(r.id, manualBaseCodes, useAuto);
    const baseSet = new Set(baseCodes);
    const ov = routeRegionOverrides.get(r.id) || { add: [], remove: [] };
    const removeSet = new Set(ov.remove || []);
    const extraAdds = (ov.add || []).filter(c => !baseSet.has(c));
    const effCount = baseCodes.filter(c => !removeSet.has(c)).length + extraAdds.length;

    const card = document.createElement("div");
    card.className = "rr-card";

    const head = document.createElement("div");
    head.className = "rr-card-head";

    const titleWrap = document.createElement("div");
    const label = [r.no, r.nm].filter(Boolean).join(" ") || r.id;
    const titleSpan = document.createElement("span");
    titleSpan.className = "rr-route-title";
    titleSpan.textContent = `${label} (${r.id})`;
    const metaSpan = document.createElement("span");
    metaSpan.className = "rr-route-meta";
    metaSpan.textContent = `적용 지역 ${effCount}건`;
    titleWrap.append(titleSpan, metaSpan);

    const resetBtn = document.createElement("button");
    resetBtn.type = "button";
    resetBtn.className = "btn btn-sm";
    resetBtn.textContent = "기본값 복원";
    resetBtn.addEventListener("click", () => {
      routeRegionOverrides.delete(r.id);
      syncAutoRegionUI();
      renderRouteRegionModal();
    });

    head.append(titleWrap, resetBtn);
    card.appendChild(head);

    const baseSec = document.createElement("div");
    const baseLabel = document.createElement("div");
    baseLabel.className = "rr-section-label";
    baseLabel.textContent = baseCodes.length
      ? (useAuto ? "자동 배정 지역코드" : "기본 지역코드")
      : (useAuto ? "자동 배정된 지역코드가 없습니다." : "기본 지역코드가 비어 있습니다.");
    baseSec.appendChild(baseLabel);

    if (baseCodes.length) {
      const chipRow = document.createElement("div");
      chipRow.className = "rr-chip-row";
      for (const code of baseCodes) {
        const isRemoved = removeSet.has(code);
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = `rr-chip ${isRemoved ? "base-excluded" : "base-included"}`;
        chip.textContent = formatRegionLabel(code);
        chip.addEventListener("click", () => {
          const targetOv = ensureRouteOverride(r.id);
          const idx = targetOv.remove.indexOf(code);
          if (idx >= 0) targetOv.remove.splice(idx, 1);
          else targetOv.remove.push(code);
          cleanupEmptyOverride(r.id);
          syncAutoRegionUI();
          renderRouteRegionModal();
        });
        chipRow.appendChild(chip);
      }
      baseSec.appendChild(chipRow);
    }
    card.appendChild(baseSec);

    const addSec = document.createElement("div");
    const addLabel = document.createElement("div");
    addLabel.className = "rr-section-label";
    addLabel.textContent = "추가 지역코드";
    addSec.appendChild(addLabel);

    if (extraAdds.length) {
      const addRow = document.createElement("div");
      addRow.className = "rr-chip-row";
      addRow.style.marginBottom = "6px";
      for (const code of extraAdds) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "rr-chip extra-added";
        chip.textContent = `+ ${formatRegionLabel(code)} ×`;
        chip.addEventListener("click", () => {
          const targetOv = ensureRouteOverride(r.id);
          targetOv.add = targetOv.add.filter(c => c !== code);
          cleanupEmptyOverride(r.id);
          syncAutoRegionUI();
          renderRouteRegionModal();
        });
        addRow.appendChild(chip);
      }
      addSec.appendChild(addRow);
    }

    const inputRow = document.createElement("div");
    inputRow.className = "rr-add-row";

    const addInput = document.createElement("input");
    addInput.type = "text";
    addInput.className = "rr-add-input";
    addInput.placeholder = "추가할 지역코드 입력 (공백/쉼표 구분)";
    addInput.autocomplete = "off";

    const doAddFromInput = () => {
      const codes = parseCodes(addInput.value);
      if (!codes.length) return;
      const targetOv = ensureRouteOverride(r.id);
      for (const c of codes) {
        if (baseSet.has(c)) {
          targetOv.remove = targetOv.remove.filter(x => x !== c);
        } else if (!targetOv.add.includes(c)) {
          targetOv.add.push(c);
        }
      }
      cleanupEmptyOverride(r.id);
      addInput.value = "";
      syncAutoRegionUI();
      renderRouteRegionModal();
    };

    addInput.addEventListener("keydown", e => {
      if (e.key === "Enter") {
        e.preventDefault();
        doAddFromInput();
      }
    });

    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "btn btn-sm";
    addBtn.textContent = "추가";
    addBtn.addEventListener("click", doAddFromInput);

    const pickBtn = document.createElement("button");
    pickBtn.type = "button";
    pickBtn.className = "btn btn-sm";
    pickBtn.textContent = "목록에서 선택";
    pickBtn.addEventListener("click", () => {
      regionModalTargetRouteId = r.id;
      document.getElementById("regionModalTitle").textContent = `지역코드 추가 (${r.no || r.id})`;
      document.getElementById("regionSearchInput").value = "";
      renderRegionSearch("");
      document.getElementById("regionModal").classList.add("open");
    });

    inputRow.append(addInput, addBtn, pickBtn);
    addSec.appendChild(inputRow);
    card.appendChild(addSec);

    container.appendChild(card);
  }
}

// --- Region Picker Modal (즉시 반영, 띄어쓰기/쉼표 OR 검색 지원) ---
function getActiveRegionModalCodes() {
  if (regionModalTargetRouteId) {
    const manualBase = parseCodes(document.getElementById("sggInput").value);
    const baseSet = new Set(getBaseSggListForRoute(regionModalTargetRouteId, manualBase, isAutoAssignRegion()));
    const ov = routeRegionOverrides.get(regionModalTargetRouteId);
    return ov ? (ov.add || []).filter(c => !baseSet.has(c)) : [];
  }
  return parseCodes(document.getElementById("sggInput").value);
}

function setActiveRegionModalCodes(codes) {
  const unique = [...new Set(codes)];
  if (regionModalTargetRouteId) {
    const manualBase = parseCodes(document.getElementById("sggInput").value);
    const baseSet = new Set(getBaseSggListForRoute(regionModalTargetRouteId, manualBase, isAutoAssignRegion()));
    const targetOv = ensureRouteOverride(regionModalTargetRouteId);
    const added = [];
    for (const c of unique) {
      if (baseSet.has(c)) {
        targetOv.remove = targetOv.remove.filter(x => x !== c);
      } else if (!added.includes(c)) {
        added.push(c);
      }
    }
    targetOv.add = added;
    cleanupEmptyOverride(regionModalTargetRouteId);
    syncAutoRegionUI();
    renderRouteRegionModal();
  } else {
    document.getElementById("sggInput").value = unique.join(" ");
    updateRouteRegionButtonBadge();
  }
  updateRegionModalUI();
}

function updateRegionModalUI() {
  const codes = getActiveRegionModalCodes();
  const preview = document.getElementById("regionPreview");
  preview.textContent = codes.join(" ");
  const selectedSet = new Set(codes);
  document.querySelectorAll("#regionModal .region-btn").forEach(btn => {
    btn.classList.toggle("selected", selectedSet.has(btn.dataset.code));
  });
}

function toggleDialogCode(code) {
  const codes = getActiveRegionModalCodes();
  const idx = codes.indexOf(code);
  if (idx >= 0) codes.splice(idx, 1);
  else codes.push(code);
  setActiveRegionModalCodes(codes);
}

// --- Merge Routes Modal (다중 그룹 본선/지선, 즉시 반영) ---
function createEmptyMergeGroup() {
  const grp = {
    id: `grp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    mainId: null,
    branchIds: [],
  };
  routeMergeGroups.push(grp);
  activeMergeGroupId = grp.id;
  return grp;
}

function getActiveMergeGroup() {
  if (!routeMergeGroups.length) return null;
  let grp = routeMergeGroups.find(g => g.id === activeMergeGroupId);
  if (!grp) {
    grp = routeMergeGroups[routeMergeGroups.length - 1];
    activeMergeGroupId = grp.id;
  }
  return grp;
}

function renderMergeRoutesModal() {
  const bar = document.getElementById("mergeGroupsBar");
  const listEl = document.getElementById("mergeRouteList");
  bar.innerHTML = "";
  listEl.innerHTML = "";

  if (!lastResult || !lastResult.routes || lastResult.routes.length < 2) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = "2개 이상 노선을 조회한 후 사용할 수 있습니다.";
    listEl.appendChild(empty);
    return;
  }

  const routeMapById = new Map(lastResult.routes.map(r => [r.id, r]));
  const activeGrp = getActiveMergeGroup();

  // 그룹 탭 바
  routeMergeGroups.forEach((grp, idx) => {
    const tab = document.createElement("div");
    tab.className = "merge-group-tab" + (activeGrp && grp.id === activeGrp.id ? " active" : "");

    const mainRoute = grp.mainId ? routeMapById.get(grp.mainId) : null;
    const labelSpan = document.createElement("span");
    if (mainRoute) {
      const mainNo = mainRoute.no || mainRoute.id;
      labelSpan.textContent = grp.branchIds.length > 0
        ? `그룹 ${idx + 1}: ${mainNo}(외${grp.branchIds.length})`
        : `그룹 ${idx + 1}: ${mainNo}`;
    } else {
      labelSpan.textContent = grp.branchIds.length > 0
        ? `그룹 ${idx + 1} (지정 대기 · 지선 ${grp.branchIds.length})`
        : `그룹 ${idx + 1} (지정 대기)`;
    }
    tab.addEventListener("click", () => {
      activeMergeGroupId = grp.id;
      renderMergeRoutesModal();
    });

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "merge-group-del";
    delBtn.textContent = "×";
    delBtn.addEventListener("click", e => {
      e.stopPropagation();
      routeMergeGroups = routeMergeGroups.filter(g => g.id !== grp.id);
      if (activeMergeGroupId === grp.id) {
        activeMergeGroupId = routeMergeGroups.length ? routeMergeGroups[routeMergeGroups.length - 1].id : null;
      }
      renderResultTable();
      renderMergeRoutesModal();
    });

    tab.append(labelSpan, delBtn);
    bar.appendChild(tab);
  });

  if (!routeMergeGroups.length) {
    const hint = document.createElement("span");
    hint.className = "muted-hint";
    hint.textContent = "노선을 선택하면 첫 노선이 본선, 이후 노선이 지선으로 합산됩니다.";
    bar.appendChild(hint);
  }

  // 다른 그룹 소속 매핑
  const otherGroupByRoute = new Map();
  routeMergeGroups.forEach((grp, idx) => {
    if (activeGrp && grp.id === activeGrp.id) return;
    if (grp.mainId) otherGroupByRoute.set(grp.mainId, `그룹 ${idx + 1}`);
    for (const bid of grp.branchIds) otherGroupByRoute.set(bid, `그룹 ${idx + 1}`);
  });

  for (const r of lastResult.routes) {
    const rowBtn = document.createElement("button");
    rowBtn.type = "button";
    const isMain = !!(activeGrp && activeGrp.mainId === r.id);
    const isBranch = !!(activeGrp && activeGrp.branchIds.includes(r.id));
    const otherGrpLabel = otherGroupByRoute.get(r.id) || "";

    rowBtn.className = "merge-route-row" +
      (isMain ? " is-main" : "") +
      (isBranch ? " is-branch" : "") +
      (otherGrpLabel ? " is-other-group" : "");

    const dotWrap = document.createElement("span");
    dotWrap.className = "merge-dot-wrap";
    const dot = document.createElement("span");
    dot.className = isMain ? "merge-dot-main" : (isBranch ? "merge-dot-branch" : "merge-dot-empty");
    dotWrap.appendChild(dot);

    const info = document.createElement("span");
    info.className = "merge-route-info";
    const label = [r.no, r.nm].filter(Boolean).join(" ");
    info.textContent = label ? `${label} (${r.id})` : r.id;

    rowBtn.append(dotWrap, info);

    if (isMain) {
      const tag = document.createElement("span");
      tag.className = "merge-role-tag main";
      tag.textContent = "본선";
      rowBtn.appendChild(tag);
    } else if (isBranch) {
      const tag = document.createElement("span");
      tag.className = "merge-role-tag branch";
      tag.textContent = "지선";
      rowBtn.appendChild(tag);
    } else if (otherGrpLabel) {
      const tag = document.createElement("span");
      tag.className = "merge-role-tag other";
      tag.textContent = otherGrpLabel;
      rowBtn.appendChild(tag);
    }

    rowBtn.addEventListener("click", () => {
      if (otherGrpLabel) return;
      let grp = getActiveMergeGroup();
      if (!grp) grp = createEmptyMergeGroup();

      if (grp.mainId === r.id) {
        grp.mainId = null;
      } else if (grp.branchIds.includes(r.id)) {
        grp.branchIds = grp.branchIds.filter(id => id !== r.id);
      } else if (!grp.mainId) {
        grp.mainId = r.id;
      } else {
        grp.branchIds.push(r.id);
      }

      renderResultTable();
      renderMergeRoutesModal();
    });

    listEl.appendChild(rowBtn);
  }
}

function buildRegionAccordions(container, regionDict) {
  container.innerHTML = "";
  for (const [sido, districts] of Object.entries(regionDict)) {
    const details = document.createElement("details");
    details.className = "sido-group";
    const summary = document.createElement("summary");
    summary.textContent = sido;
    details.appendChild(summary);

    const grid = document.createElement("div");
    grid.className = "region-grid";
    for (const [name, code] of Object.entries(districts)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "region-btn";
      btn.dataset.code = code;
      btn.textContent = `${name} (${code})`;
      btn.addEventListener("click", () => toggleDialogCode(code));
      grid.appendChild(btn);
    }
    details.appendChild(grid);
    container.appendChild(details);
  }
}

function renderRegionSearch(query) {
  const box = document.getElementById("regionSearchResults");
  const tabs = document.getElementById("regionTabContainer");
  const tokens = query.trim().split(/[\s,]+/).filter(Boolean);
  if (!tokens.length) {
    box.style.display = "none";
    tabs.style.display = "block";
    updateRegionModalUI();
    return;
  }
  tabs.style.display = "none";
  box.style.display = "block";
  box.innerHTML = "";

  const grid = document.createElement("div");
  grid.className = "region-grid search-grid";
  const selectedSet = new Set(getActiveRegionModalCodes());
  let count = 0;

  for (const [groupLabel, dict] of [["현행", CURRENT_REGIONS], ["과거", PAST_REGIONS]]) {
    for (const [sido, districts] of Object.entries(dict)) {
      for (const [name, code] of Object.entries(districts)) {
        const matched = tokens.some(t => sido.includes(t) || name.includes(t) || code.includes(t));
        if (matched) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "region-btn" + (selectedSet.has(code) ? " selected" : "");
          btn.dataset.code = code;
          const prefix = groupLabel === "현행" ? "" : `[${groupLabel}] `;
          btn.textContent = name === sido
            ? `${prefix}${sido} (${code})`
            : `${prefix}${sido} ${name} (${code})`;
          btn.addEventListener("click", () => toggleDialogCode(code));
          grid.appendChild(btn);
          if (++count >= 80) break;
        }
      }
      if (count >= 80) break;
    }
    if (count >= 80) break;
  }
  box.appendChild(grid);
}

// --- History Modal ---
function formatHistoryTime(ts) {
  const d = new Date(ts);
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${m}/${day} ${hh}:${mm}`;
}

function renderHistoryModal() {
  const listEl = document.getElementById("historyList");
  const items = loadHistoryList();
  listEl.innerHTML = "";

  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = "최근 24시간 내 저장된 조회 기록이 없습니다.";
    listEl.appendChild(empty);
    return;
  }

  for (const item of items) {
    const row = document.createElement("div");
    row.className = "history-item";

    const main = document.createElement("div");
    main.className = "history-main";

    const modeLabel = item.mode === "daily" ? "일별" : (item.mode === "monthly" ? "월별" : "연도별");
    const firstRoute = item.routes[0] ? (item.routes[0].no || item.routes[0].id) : "";
    const routeSummary = item.routes.length > 1
      ? `${firstRoute} 외 ${item.routes.length - 1}개 노선`
      : firstRoute;
    const periodLabel = item.mode === "daily"
      ? `${item.startStr} ~ ${item.endStr}`
      : (item.mode === "monthly" ? `${item.year}-${String(item.month).padStart(2, "0")}` : `${item.year}년`);
    const yoyTag = item.compareYoY ? " · 전년비교" : "";
    const hasOv = item.routeRegionOverrides && Object.keys(item.routeRegionOverrides).length > 0;
    const ovTag = hasOv ? " · 노선별 지역조정" : "";

    const title = document.createElement("div");
    title.className = "history-title";
    title.textContent = `[${modeLabel}] ${routeSummary}${yoyTag}`;

    const sub = document.createElement("div");
    sub.className = "history-sub";
    const regionText = item.useAutoRegion ? "지역 코드 자동 배정" : `지역 ${item.sggList.length}건`;
    const missTag = item.missingDataSearch ? " · 누락탐색" : "";
    sub.textContent = `기간: ${periodLabel} · ${regionText}${ovTag}${missTag} · 저장 ${formatHistoryTime(item.ts)}`;

    main.append(title, sub);
    main.addEventListener("click", () => restoreFromHistory(item));

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "route-remove-btn";
    delBtn.title = "기록 삭제";
    delBtn.textContent = "×";
    delBtn.addEventListener("click", e => {
      e.stopPropagation();
      const updated = loadHistoryList().filter(h => h.id !== item.id);
      saveHistoryList(updated);
      renderHistoryModal();
    });

    row.append(main, delBtn);
    listEl.appendChild(row);
  }
}

async function restoreFromHistory(entry) {
  document.getElementById("historyModal").classList.remove("open");
  showError("");

  currentMode = entry.mode || "daily";
  updateModeVisibility();

  selectedRoutes = entry.routes.map(r => makeRouteEntry(r.id, r.no, r.nm));
  routeRegionOverrides = deserializeOverridesObj(entry.routeRegionOverrides);
  const autoEl = document.getElementById("autoAssignRegion");
  if (autoEl) autoEl.checked = !!entry.useAutoRegion;
  const missEl = document.getElementById("missingDataSearch");
  if (missEl) missEl.checked = !!entry.missingDataSearch;
  document.getElementById("sggInput").value = (entry.sggList || []).join(" ");
  renderSelectedRoutes();
  document.getElementById("compareYoY").checked = !!entry.compareYoY;

  const divEl = document.getElementById("divisorDays");
  if (entry.mode === "annual") {
    document.getElementById("annualYear").value = String(entry.year);
    if (divEl) {
      divEl.max = "366";
      divEl.value = String(entry.divisorDays || getDefaultDays("annual", entry.year));
    }
  } else if (entry.mode === "monthly") {
    document.getElementById("monthlyYear").value = String(entry.year);
    document.getElementById("monthlyMonth").value = String(entry.month);
    if (divEl) {
      divEl.max = "31";
      divEl.value = String(entry.divisorDays || getDefaultDays("monthly", entry.year, entry.month));
    }
  } else {
    document.getElementById("startDate").value = entry.startStr;
    document.getElementById("endDate").value = entry.endStr;
    document.getElementById("includeNoData").checked = !!entry.includeNoData;
    document.getElementById("extraHolidays").value = (entry.extraHolidays || []).join(" ");
    const ex = entry.excludeDays || {};
    const exW = document.getElementById("excludeWeekday");
    const exS = document.getElementById("excludeSat");
    const exH = document.getElementById("excludeHoliday");
    if (exW) exW.checked = !!ex.weekday;
    if (exS) exS.checked = !!ex.sat;
    if (exH) exH.checked = !!ex.holiday;
  }
  updateAdvBadge();

  const curRes = await fetchPeriodForRoutes({
    mode: entry.mode,
    serviceKey: "",
    routes: selectedRoutes,
    baseSggList: entry.sggList,
    overridesMap: routeRegionOverrides,
    useAutoRegion: !!entry.useAutoRegion,
    useMissingSearch: !!entry.missingDataSearch,
    year: entry.year,
    month: entry.month,
    divisorDays: entry.divisorDays,
    startStr: entry.startStr,
    endStr: entry.endStr,
    includeNoData: entry.includeNoData,
    extraHolidays: entry.extraHolidays || [],
    excludeDays: entry.excludeDays || null,
    cacheOnly: true,
  });

  let prevRouteMap = null;
  let prevMissing = 0;
  if (entry.compareYoY) {
    const prevArgs = buildPrevPeriodArgs(entry);
    const prevRes = await fetchPeriodForRoutes({
      ...prevArgs,
      serviceKey: "",
      routes: selectedRoutes,
      baseSggList: entry.sggList,
      overridesMap: routeRegionOverrides,
      useAutoRegion: !!entry.useAutoRegion,
      useMissingSearch: !!entry.missingDataSearch,
      includeNoData: entry.includeNoData,
      extraHolidays: entry.extraHolidays || [],
      excludeDays: entry.excludeDays || null,
      cacheOnly: true,
    });
    prevRouteMap = prevRes.routeDataMap;
    prevMissing = prevRes.failedCount;
  }

  const totalItems = [...curRes.routeDataMap.values()].reduce((acc, v) => acc + v.rawItems.length, 0);
  if (totalItems === 0) {
    showError("캐시가 만료되었거나 데이터가 없습니다. '조회' 버튼을 눌러 다시 불러와 주세요.");
    return;
  }

  collapsedRoutes = new Set();
  pruneRouteMergeGroupsForRoutes(selectedRoutes);
  lastResult = {
    mode: entry.mode,
    routes: selectedRoutes.map(r => ({ ...r })),
    curRouteMap: curRes.routeDataMap,
    prevRouteMap,
    compareYoY: !!entry.compareYoY,
    periodTag: curRes.periodTag,
    filename: buildResultFilename(selectedRoutes, curRes.periodTag),
  };
  renderResultTable();

  const missing = curRes.failedCount + prevMissing;
  if (missing > 0) {
    showError(`일부 캐시(${missing}건)가 만료되어 누락되었습니다. '조회'를 누르면 누락된 항목만 다시 불러옵니다.`);
  }
}

function buildPrevPeriodArgs(params) {
  if (params.mode === "annual") {
    const py = params.year - 1;
    return { mode: "annual", year: py, month: null, divisorDays: getDefaultDays("annual", py) };
  }
  if (params.mode === "monthly") {
    const py = params.year - 1;
    return { mode: "monthly", year: py, month: params.month, divisorDays: getDefaultDays("monthly", py, params.month) };
  }
  return {
    mode: "daily",
    startStr: shiftDateStr(params.startStr, -364),
    endStr: shiftDateStr(params.endStr, -364),
  };
}

// --- Initialization & Events ---
function getSelectedMode() {
  return currentMode;
}

function updateAdvBadge() {
  const badge = document.getElementById("advBadge");
  if (!badge) return;
  let count = 0;
  if (currentMode === "daily") {
    if (document.getElementById("includeNoData")?.checked) count++;
    if ((document.getElementById("extraHolidays")?.value || "").trim()) count++;
  }
  if (document.getElementById("missingDataSearch")?.checked) count++;
  badge.textContent = `${count}개 활성`;
  badge.classList.toggle("visible", count > 0);
}

function syncDivisorDaysDefault() {
  const divEl = document.getElementById("divisorDays");
  if (!divEl) return;
  if (currentMode === "annual") {
    const y = Number(document.getElementById("annualYear").value) || 2025;
    divEl.max = "366";
    divEl.value = String(getDefaultDays("annual", y));
  } else if (currentMode === "monthly") {
    const y = Number(document.getElementById("monthlyYear").value) || 2026;
    const m = Number(document.getElementById("monthlyMonth").value) || 1;
    divEl.max = "31";
    divEl.value = String(getDefaultDays("monthly", y, m));
  }
}

function updateModeVisibility() {
  const mode = getSelectedMode();
  document.querySelectorAll(".seg-btn").forEach(btn => {
    btn.classList.toggle("active", btn.dataset.mode === mode);
  });
  document.getElementById("annualOptions").style.display = mode === "annual" ? "flex" : "none";
  document.getElementById("monthlyOptions").style.display = mode === "monthly" ? "grid" : "none";
  document.getElementById("dailyOptions").style.display = mode === "daily" ? "grid" : "none";
  const dailyExEl = document.getElementById("dailyExcludeOptions");
  if (dailyExEl) dailyExEl.style.display = mode === "daily" ? "flex" : "none";

  const advDaily = document.getElementById("advDailyGroup");
  const advDays = document.getElementById("advDaysGroup");
  if (advDaily) advDaily.style.display = mode === "daily" ? "flex" : "none";
  if (advDays) advDays.style.display = mode === "daily" ? "none" : "flex";

  if (mode === "annual" || mode === "monthly") {
    syncDivisorDaysDefault();
  }
  updateAdvBadge();
}

function showError(msg) {
  const box = document.getElementById("errorBox");
  if (!msg) {
    box.style.display = "none";
    box.textContent = "";
  } else {
    box.style.display = "block";
    box.textContent = msg;
  }
}

function setSidebarDisabled(disabled) {
  const scrollArea = document.getElementById("sidebarScroll");
  if (scrollArea) {
    scrollArea.classList.toggle("is-busy", disabled);
    for (const child of scrollArea.children) {
      child.inert = disabled;
    }
  }
  const turnstileWrap = document.getElementById("turnstileWrap");
  if (turnstileWrap) {
    turnstileWrap.classList.toggle("is-busy", disabled);
    turnstileWrap.inert = disabled;
  }
}

function setProgress(cur, total) {
  const wrap = document.getElementById("progressWrap");
  wrap.style.display = "flex";
  const ratio = Math.min(Math.max(cur, 0) / Math.max(total, 1), 1);
  const pct = Math.min(100, Math.round(ratio * 100));
  const doneInt = Math.min(total, Math.floor(cur + 1e-6));
  document.getElementById("progressFill").style.width = `${(ratio * 100).toFixed(2)}%`;
  document.getElementById("progressText").textContent = `${doneInt} / ${total} (${pct}%)`;
}

document.addEventListener("DOMContentLoaded", () => {
  buildRegionNameMap();

  const kstNow = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const offsetDays = kstNow.getUTCHours() < 9 ? 27 : 26;
  const targetKst = new Date(kstNow.getTime() - offsetDays * 86400000);
  const defaultDailyDate = targetKst.toISOString().slice(0, 10);
  document.getElementById("startDate").value = defaultDailyDate;
  document.getElementById("endDate").value = defaultDailyDate;

  const latestY = targetKst.getUTCFullYear();
  const latestM = targetKst.getUTCMonth() + 1;
  const latestD = targetKst.getUTCDate();
  const lastDayOfLatestMonth = getDefaultDays("monthly", latestY, latestM);

  let defaultMonthlyYear = latestY;
  let defaultMonthlyMonth = latestM;
  if (latestD < lastDayOfLatestMonth) {
    defaultMonthlyMonth -= 1;
    if (defaultMonthlyMonth < 1) {
      defaultMonthlyMonth = 12;
      defaultMonthlyYear -= 1;
    }
  }
  defaultMonthlyYear = Math.max(2024, defaultMonthlyYear);

  const defaultAnnualYear = Math.max(
    2024,
    (latestM === 12 && latestD === 31) ? latestY : latestY - 1
  );

  const monthlyYearEl = document.getElementById("monthlyYear");
  if (defaultMonthlyYear > Number(monthlyYearEl.max || 2030)) {
    monthlyYearEl.max = String(defaultMonthlyYear);
  }
  monthlyYearEl.value = String(defaultMonthlyYear);

  const monthlyMonthEl = document.getElementById("monthlyMonth");
  monthlyMonthEl.value = String(defaultMonthlyMonth);

  const annualYearEl = document.getElementById("annualYear");
  if (defaultAnnualYear > Number(annualYearEl.max || 2030)) {
    annualYearEl.max = String(defaultAnnualYear);
  }
  annualYearEl.value = String(defaultAnnualYear);

  buildRegionAccordions(document.getElementById("regionTabCurr"), CURRENT_REGIONS);
  buildRegionAccordions(document.getElementById("regionTabPast"), PAST_REGIONS);

  let lastValidMonthlyYear = defaultMonthlyYear;
  let lastValidMonthlyMonth = defaultMonthlyMonth;
  let lastValidAnnualYear = defaultAnnualYear;

  const clampYearInput = (el, fallback) => {
    const minY = Number(el.min || 2024);
    const maxY = Number(el.max || 2030);
    const raw = String(el.value || "").trim();
    if (!raw) {
      el.value = String(fallback);
      return fallback;
    }
    const parsed = Math.trunc(Number(raw));
    if (!Number.isFinite(parsed)) {
      el.value = String(fallback);
      return fallback;
    }
    const clamped = Math.min(maxY, Math.max(minY, parsed));
    el.value = String(clamped);
    return clamped;
  };

  const applyMonthlyMonthValue = (rawM, { allowEmpty = false } = {}) => {
    const raw = String(rawM ?? "").trim();
    if (raw === "") {
      if (allowEmpty) return;
      monthlyMonthEl.value = String(lastValidMonthlyMonth);
      if (currentMode === "monthly") syncDivisorDaysDefault();
      return;
    }
    let m = Math.trunc(Number(raw));
    if (!Number.isFinite(m)) {
      if (allowEmpty) return;
      monthlyMonthEl.value = String(lastValidMonthlyMonth);
      if (currentMode === "monthly") syncDivisorDaysDefault();
      return;
    }
    let y = Number(monthlyYearEl.value);
    if (!Number.isFinite(y) || String(monthlyYearEl.value || "").trim() === "") {
      y = lastValidMonthlyYear;
    }
    const minY = Number(monthlyYearEl.min || 2024);
    const maxY = Number(monthlyYearEl.max || 2030);

    if (m === 0) {
      if (y > minY) {
        y -= 1;
        m = 12;
      } else {
        m = 1;
      }
      monthlyYearEl.value = String(y);
      monthlyMonthEl.value = String(m);
    } else if (m === 13) {
      if (y < maxY) {
        y += 1;
        m = 1;
      } else {
        m = 12;
      }
      monthlyYearEl.value = String(y);
      monthlyMonthEl.value = String(m);
    } else if (m < 1 || m > 12) {
      if (allowEmpty) return;
      m = Math.min(12, Math.max(1, m));
      monthlyMonthEl.value = String(m);
    } else if (!allowEmpty) {
      monthlyMonthEl.value = String(m);
    }

    lastValidMonthlyYear = Math.min(maxY, Math.max(minY, Math.trunc(y)));
    lastValidMonthlyMonth = m;
    if (currentMode === "monthly") syncDivisorDaysDefault();
  };

  annualYearEl.addEventListener("change", () => {
    lastValidAnnualYear = clampYearInput(annualYearEl, lastValidAnnualYear);
    if (currentMode === "annual") syncDivisorDaysDefault();
  });
  annualYearEl.addEventListener("blur", () => {
    lastValidAnnualYear = clampYearInput(annualYearEl, lastValidAnnualYear);
    if (currentMode === "annual") syncDivisorDaysDefault();
  });
  monthlyYearEl.addEventListener("change", () => {
    lastValidMonthlyYear = clampYearInput(monthlyYearEl, lastValidMonthlyYear);
    if (currentMode === "monthly") syncDivisorDaysDefault();
  });
  monthlyYearEl.addEventListener("blur", () => {
    lastValidMonthlyYear = clampYearInput(monthlyYearEl, lastValidMonthlyYear);
    if (currentMode === "monthly") syncDivisorDaysDefault();
  });
  monthlyMonthEl.addEventListener("input", () => {
    applyMonthlyMonthValue(monthlyMonthEl.value, { allowEmpty: true });
  });
  monthlyMonthEl.addEventListener("change", () => {
    applyMonthlyMonthValue(monthlyMonthEl.value, { allowEmpty: false });
  });
  monthlyMonthEl.addEventListener("blur", () => {
    applyMonthlyMonthValue(monthlyMonthEl.value, { allowEmpty: false });
  });

  document.querySelectorAll(".spin-step-btn[data-spin-target]").forEach(btn => {
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.spinTarget;
      const delta = Number(btn.dataset.spinDelta || 0);
      if (!delta) return;
      if (targetId === "monthlyMonth") {
        const raw = String(monthlyMonthEl.value || "").trim();
        const cur = raw !== "" && Number.isFinite(Number(raw)) ? Math.trunc(Number(raw)) : lastValidMonthlyMonth;
        applyMonthlyMonthValue(String(cur + delta), { allowEmpty: false });
      } else if (targetId === "monthlyYear") {
        const cur = clampYearInput(monthlyYearEl, lastValidMonthlyYear);
        const minY = Number(monthlyYearEl.min || 2024);
        const maxY = Number(monthlyYearEl.max || 2030);
        const next = Math.min(maxY, Math.max(minY, cur + delta));
        monthlyYearEl.value = String(next);
        lastValidMonthlyYear = next;
        if (currentMode === "monthly") syncDivisorDaysDefault();
      } else if (targetId === "annualYear") {
        const cur = clampYearInput(annualYearEl, lastValidAnnualYear);
        const minY = Number(annualYearEl.min || 2024);
        const maxY = Number(annualYearEl.max || 2030);
        const next = Math.min(maxY, Math.max(minY, cur + delta));
        annualYearEl.value = String(next);
        lastValidAnnualYear = next;
        if (currentMode === "annual") syncDivisorDaysDefault();
      }
    });
  });

  const recalcDivisorDays = e => {
    const val = Number(e.target.value);
    if (
      lastResult &&
      (lastResult.mode === "annual" || lastResult.mode === "monthly") &&
      lastResult.mode === currentMode &&
      Number.isFinite(val) &&
      val > 0
    ) {
      for (const entry of lastResult.curRouteMap.values()) {
        entry.meta.calcDays = val;
      }
      renderResultTable();
    }
  };
  const divisorDaysEl = document.getElementById("divisorDays");
  divisorDaysEl.addEventListener("input", recalcDivisorDays);
  divisorDaysEl.addEventListener("change", recalcDivisorDays);

  document.getElementById("includeNoData").addEventListener("change", updateAdvBadge);
  document.getElementById("extraHolidays").addEventListener("input", updateAdvBadge);
  document.getElementById("missingDataSearch").addEventListener("change", updateAdvBadge);

  document.getElementById("sggInput").addEventListener("input", updateRouteRegionButtonBadge);
  document.getElementById("sggInput").addEventListener("change", updateRouteRegionButtonBadge);
  document.getElementById("autoAssignRegion").addEventListener("change", syncAutoRegionUI);
  syncAutoRegionUI();

  document.querySelectorAll(".seg-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      currentMode = btn.dataset.mode;
      updateModeVisibility();
    });
  });
  currentMode = "daily";
  updateModeVisibility();

  document.getElementById("clearRoutesBtn").addEventListener("click", () => {
    selectedRoutes = [];
    document.getElementById("routeIdInput").value = "";
    renderSelectedRoutes();
    updateRouteModalUI();
  });

  document.getElementById("routeIdInput").addEventListener("keydown", e => {
    if (e.key === "Enter") {
      e.preventDefault();
      const inp = e.target;
      addRouteCodesFromText(inp.value);
      inp.value = "";
    }
  });

  document.getElementById("pwToggleBtn").addEventListener("click", () => {
    const inp = document.getElementById("apiKeyInput");
    const btn = document.getElementById("pwToggleBtn");
    if (inp.type === "password") {
      inp.type = "text";
      btn.textContent = "숨김";
    } else {
      inp.type = "password";
      btn.textContent = "표시";
    }
  });
  const syncOwnKeyUI = () => {
    const own = isUsingOwnKey();
    document.getElementById("ownKeyWrap").style.display = own ? "flex" : "none";
    renderTraffic();
    mountTurnstileIfNeeded();
    syncAdminTurboUI();
  };
  document.getElementById("useOwnKey").addEventListener("change", syncOwnKeyUI);
  document.getElementById("apiKeyInput").addEventListener("input", () => {
    renderTraffic();
    syncAdminTurboUI();
  });
  syncOwnKeyUI();

  // Modals open/close (즉시 반영)
  document.getElementById("openRouteBtn").addEventListener("click", () => {
    const searchInput = document.getElementById("routeSearchInput");
    searchInput.value = "";
    renderRouteSearch("");
    updateRouteModalUI();
    document.getElementById("routeModal").classList.add("open");
    searchInput.focus();
  });

  document.getElementById("openRegionBtn").addEventListener("click", () => {
    regionModalTargetRouteId = null;
    document.getElementById("regionModalTitle").textContent = "지역코드 목록";
    document.getElementById("regionSearchInput").value = "";
    renderRegionSearch("");
    document.getElementById("regionModal").classList.add("open");
  });

  document.getElementById("openRouteRegionBtn").addEventListener("click", () => {
    const routeInput = document.getElementById("routeIdInput");
    if (routeInput.value.trim()) {
      addRouteCodesFromText(routeInput.value);
      routeInput.value = "";
    }
    renderRouteRegionModal();
    document.getElementById("routeRegionModal").classList.add("open");
  });

  document.getElementById("routeRegionResetAllBtn").addEventListener("click", () => {
    routeRegionOverrides = new Map();
    syncAutoRegionUI();
    renderRouteRegionModal();
  });

  document.getElementById("historyBtn").addEventListener("click", () => {
    renderHistoryModal();
    document.getElementById("historyModal").classList.add("open");
  });
  document.getElementById("historyClearBtn").addEventListener("click", () => {
    saveHistoryList([]);
    renderHistoryModal();
  });

  // Merge routes modal & expand/collapse all
  document.getElementById("mergeRoutesBtn").addEventListener("click", () => {
    if (!lastResult || !lastResult.routes || lastResult.routes.length < 2) return;
    renderMergeRoutesModal();
    document.getElementById("mergeRoutesModal").classList.add("open");
  });
  document.getElementById("mergeNewGroupBtn").addEventListener("click", () => {
    const cur = getActiveMergeGroup();
    if (!cur || cur.mainId) {
      createEmptyMergeGroup();
    }
    renderMergeRoutesModal();
  });
  document.getElementById("mergeResetBtn").addEventListener("click", () => {
    routeMergeGroups = [];
    activeMergeGroupId = null;
    renderResultTable();
    renderMergeRoutesModal();
  });

  document.getElementById("expandAllBtn").addEventListener("click", () => {
    collapsedRoutes.clear();
    applyCollapsedRowStates(document.getElementById("resultTable"));
  });
  document.getElementById("collapseAllBtn").addEventListener("click", () => {
    if (!lastResult || !lastResult.currentView) return;
    const ids = lastResult.currentView.displayedRouteIds || [];
    collapsedRoutes = new Set(ids);
    applyCollapsedRowStates(document.getElementById("resultTable"));
  });

  document.querySelectorAll(".modal-close").forEach(btn => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.close;
      if (id === "regionModal") regionModalTargetRouteId = null;
      document.getElementById(id).classList.remove("open");
    });
  });
  document.querySelectorAll(".modal-backdrop").forEach(bg => {
    bg.addEventListener("click", e => {
      if (e.target === bg) {
        if (bg.id === "regionModal") regionModalTargetRouteId = null;
        bg.classList.remove("open");
      }
    });
  });

  // Route modal actions
  document.getElementById("routeSearchInput").addEventListener("input", e => {
    renderRouteSearch(e.target.value);
  });
  document.getElementById("routeResultBody").addEventListener("click", e => {
    const tr = e.target.closest("tr");
    if (!tr || !tr.dataset.id) return;
    toggleDialogRoute(tr.dataset.id, tr.dataset.no || "", tr.dataset.nm || "");
  });
  document.getElementById("routeClearBtn").addEventListener("click", () => {
    selectedRoutes = [];
    renderSelectedRoutes();
    updateRouteModalUI();
  });

  // Region modal actions
  document.getElementById("regionSearchInput").addEventListener("input", e => {
    renderRegionSearch(e.target.value);
  });
  document.getElementById("regionClearBtn").addEventListener("click", () => {
    setActiveRegionModalCodes([]);
  });
  document.querySelectorAll("#regionTabContainer .tab-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#regionTabContainer .tab-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      const tab = btn.dataset.tab;
      document.getElementById("regionTabCurr").style.display = tab === "curr" ? "block" : "none";
      document.getElementById("regionTabPast").style.display = tab === "past" ? "block" : "none";
    });
  });

  // View toggles, fold/unfold, manual ops input, download
  document.getElementById("toggleDailyAvg").addEventListener("change", renderResultTable);
  document.getElementById("toggleByDow").addEventListener("change", e => {
    if (e.target.checked) {
      const byDateEl = document.getElementById("toggleByDate");
      if (byDateEl) byDateEl.checked = false;
    }
    renderResultTable();
  });
  document.getElementById("toggleSplitWeekday").addEventListener("change", renderResultTable);
  document.getElementById("toggleByDate").addEventListener("change", e => {
    if (e.target.checked) {
      const byDowEl = document.getElementById("toggleByDow");
      if (byDowEl) byDowEl.checked = false;
    }
    renderResultTable();
  });
  document.getElementById("toggleUserType").addEventListener("change", renderResultTable);
  document.getElementById("toggleTimeZone").addEventListener("change", renderResultTable);
  document.getElementById("togglePerVehicle").addEventListener("change", renderResultTable);
  document.getElementById("togglePerTrip").addEventListener("change", renderResultTable);
  document.getElementById("togglePercent").addEventListener("change", renderResultTable);
  document.getElementById("downloadBtn").addEventListener("click", downloadExcel);

  const tableWrapEl = document.getElementById("tableWrap");
  if (tableWrapEl) {
    tableWrapEl.addEventListener("scroll", scheduleVirtualRender, { passive: true });
  }
  window.addEventListener("resize", scheduleVirtualRender, { passive: true });

  const resultTable = document.getElementById("resultTable");
  resultTable.addEventListener("click", e => {
    const tr = e.target.closest("tr[data-toggle-route]");
    if (!tr) return;
    const rid = tr.dataset.toggleRoute;
    if (collapsedRoutes.has(rid)) collapsedRoutes.delete(rid);
    else collapsedRoutes.add(rid);
    applyCollapsedRowStates(resultTable);
  });

  resultTable.addEventListener("input", e => {
    const inp = e.target.closest(".ops-cell-input");
    if (!inp) return;
    handleOpsCellInput(inp);
  });

  // Run / Stop query
  document.getElementById("runBtn").addEventListener("click", async () => {
    const runBtn = document.getElementById("runBtn");
    if (isRunning) {
      if (activeQueryAbortController) {
        runBtn.disabled = true;
        runBtn.textContent = "중지 중...";
        activeQueryAbortController.abort();
      }
      return;
    }
    showError("");

    const routeInput = document.getElementById("routeIdInput");
    if (routeInput.value.trim()) {
      addRouteCodesFromText(routeInput.value);
      routeInput.value = "";
    }

    const serviceKey = document.getElementById("apiKeyInput").value;
    const mode = getSelectedMode();
    const routesToQuery = selectedRoutes.slice(0, MAX_ROUTES).map(r => ({ ...r }));
    const useAutoRegion = isAutoAssignRegion();
    const useMissingSearch = isMissingDataSearchEnabled();
    const useTurbo = isTurboActive();
    const workerCount = useTurbo ? TURBO_CONCURRENCY : 1;
    const baseSggList = parseCodes(document.getElementById("sggInput").value);
    const overridesSnapshot = cloneOverridesMap(routeRegionOverrides);
    const compareYoY = document.getElementById("compareYoY").checked;

    if ((isUsingOwnKey() && !serviceKey.trim()) || !routesToQuery.length) return;

    const totalSggPerDay = routesToQuery.reduce(
      (sum, r) => sum + getEffectiveSggListForRoute(r.id, baseSggList, overridesSnapshot, useAutoRegion, useMissingSearch).length,
      0
    );
    if (totalSggPerDay === 0) {
      if (useAutoRegion) {
        showError("선택한 노선에 자동 배정된 지역코드가 없습니다. '노선별 조정'에서 지역코드를 추가하거나 자동 배정을 해제해 주세요.");
      }
      return;
    }

    let year = 0;
    let month = null;
    let divisorDays = 0;
    let startStr = "";
    let endStr = "";
    let includeNoData = false;
    let extraHolidays = [];
    let excludeDays = null;
    let daysCount = 1;
    let prevDaysCount = 1;

    if (mode === "annual") {
      const annualRaw = String(document.getElementById("annualYear").value || "").trim();
      year = Number(annualRaw);
      if (!annualRaw || !Number.isInteger(year) || year < 2000 || year > 2100) {
        showError("조회할 연도를 올바르게 입력해주세요.");
        return;
      }
      divisorDays = Number(document.getElementById("divisorDays").value);
    } else if (mode === "monthly") {
      const yRaw = String(document.getElementById("monthlyYear").value || "").trim();
      const mRaw = String(document.getElementById("monthlyMonth").value || "").trim();
      year = Number(yRaw);
      month = Number(mRaw);
      if (!yRaw || !mRaw || !Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
        showError("조회할 연도와 월(1~12)을 올바르게 입력해주세요.");
        return;
      }
      divisorDays = Number(document.getElementById("divisorDays").value);
    } else {
      startStr = document.getElementById("startDate").value;
      endStr = document.getElementById("endDate").value;
      const rawDates = generateDates(startStr, endStr);
      if (!startStr || !endStr || rawDates.length === 0) return;
      includeNoData = document.getElementById("includeNoData").checked;
      extraHolidays = parseCodes(document.getElementById("extraHolidays").value);
      excludeDays = {
        weekday: !!document.getElementById("excludeWeekday")?.checked,
        sat: !!document.getElementById("excludeSat")?.checked,
        holiday: !!document.getElementById("excludeHoliday")?.checked,
      };
      const filteredDates = filterDailyDates(rawDates, extraHolidays, excludeDays);
      if (filteredDates.length === 0) {
        showError("제외 조건을 적용한 결과 조회할 날짜가 없습니다. 기간 또는 제외 옵션을 확인해주세요.");
        return;
      }
      daysCount = filteredDates.length;
      if (compareYoY) {
        const prevArgsPreview = buildPrevPeriodArgs({ mode, startStr, endStr });
        prevDaysCount = filterDailyDates(generateDates(prevArgsPreview.startStr, prevArgsPreview.endStr), extraHolidays, excludeDays).length;
      }
    }

    isRunning = true;
    activeQueryAbortController = new AbortController();
    const querySignal = activeQueryAbortController.signal;
    runBtn.disabled = false;
    runBtn.textContent = "중지";
    runBtn.classList.add("btn-stop");
    setSidebarDisabled(true);

    resetTurboPacing();
    const totalSteps = mode === "daily"
      ? totalSggPerDay * (daysCount + (compareYoY ? prevDaysCount : 0))
      : totalSggPerDay * daysCount * (compareYoY ? 2 : 1);
    let completedSteps = 0;
    const onStep = (delta = 1) => {
      completedSteps = Math.min(totalSteps, completedSteps + delta);
      setProgress(completedSteps, totalSteps);
    };
    setProgress(0, totalSteps);

    try {
      const curRes = await fetchPeriodForRoutes({
        mode, serviceKey, routes: routesToQuery, baseSggList, overridesMap: overridesSnapshot,
        useAutoRegion, useMissingSearch, turbo: useTurbo, workers: workerCount,
        year, month, divisorDays, startStr, endStr, includeNoData, extraHolidays, excludeDays,
        onStep, signal: querySignal,
      });

      let prevRouteMap = null;
      let prevFailedCount = 0;
      const allErrorReasons = new Set(curRes.errorReasons || []);
      if (compareYoY) {
        const prevArgs = buildPrevPeriodArgs({ mode, year, month, startStr, endStr });
        const prevRes = await fetchPeriodForRoutes({
          ...prevArgs,
          serviceKey,
          routes: routesToQuery,
          baseSggList,
          overridesMap: overridesSnapshot,
          useAutoRegion,
          useMissingSearch,
          turbo: useTurbo,
          workers: workerCount,
          includeNoData,
          extraHolidays,
          excludeDays,
          onStep,
          signal: querySignal,
        });
        prevRouteMap = prevRes.routeDataMap;
        prevFailedCount = prevRes.failedCount;
        for (const r of (prevRes.errorReasons || [])) allErrorReasons.add(r);
      }

      pruneAtomicCacheIfNeeded();

      document.getElementById("progressFill").style.width = "100%";
      document.getElementById("progressText").textContent = "100%";

      const totalItems = [...curRes.routeDataMap.values()].reduce((acc, v) => acc + v.rawItems.length, 0);

      collapsedRoutes = new Set();
      pruneRouteMergeGroupsForRoutes(routesToQuery);
      lastResult = {
        mode,
        routes: routesToQuery,
        curRouteMap: curRes.routeDataMap,
        prevRouteMap,
        compareYoY,
        periodTag: curRes.periodTag,
        filename: buildResultFilename(routesToQuery, curRes.periodTag),
      };
      renderResultTable();

      if (totalItems > 0) {
        saveHistoryEntry({
          mode,
          routes: routesToQuery,
          useAutoRegion,
          missingDataSearch: useMissingSearch,
          sggList: baseSggList,
          routeRegionOverrides: serializeOverridesMap(overridesSnapshot),
          compareYoY,
          year,
          month,
          divisorDays,
          startStr,
          endStr,
          includeNoData,
          extraHolidays,
          excludeDays,
        });
      }

      const failed = curRes.failedCount + prevFailedCount;
      const reasonSummary = formatErrorReasonsSummary(allErrorReasons);
      const reasonSuffix = reasonSummary ? ` (사유: ${reasonSummary})` : "";
      if (totalItems === 0) {
        if (failed > 0) {
          showError(`응답 오류로 데이터를 불러오지 못했습니다.${reasonSuffix}`);
        } else {
          showError("조회된 데이터가 없습니다.");
        }
      } else if (failed > 0) {
        showError(`일부 요청(${failed}건)이 응답 오류로 누락되었습니다.${reasonSuffix} 정상 조회된 데이터는 캐시에 저장되어 다시 조회 시 누락분만 재요청합니다.`);
      }
    } catch (err) {
      if (err instanceof QueryAbortedError) {
        showError("조회가 중지되었습니다. 중지 전까지 완료된 요청은 캐시에 저장되어 다시 조회 시 이어서 불러옵니다.");
      } else if (err instanceof TrafficExceededError) {
        if (isUsingOwnKey()) {
          showError("오늘의 트래픽을 전부 소진하였습니다. 내일 다시 시도하십시오.");
        } else {
          showError("API키가 소진되었습니다. 내일 다시 시도하거나 발급한 내 API키를 사용해주세요.");
        }
      } else if (err instanceof RateLimitedError || err instanceof BotCheckError) {
        showError(err.message);
      }
    } finally {
      isRunning = false;
      activeQueryAbortController = null;
      runBtn.disabled = false;
      runBtn.textContent = "조회";
      runBtn.classList.remove("btn-stop");
      setSidebarDisabled(false);
    }
  });

  loadReferenceData();
  recordVisitOncePerDay();
  initAdminStats();
});

// --- Visitor Counter & Admin-Only Stats ---
const VISIT_DATE_STORAGE_KEY = "bus_visited_dt";
const ADMIN_PW_STORAGE_KEY = "bus_admin_pw";

async function recordVisitOncePerDay() {
  if (!isProxyConfigured()) return;
  const today = todayKstString();
  try {
    if (localStorage.getItem(VISIT_DATE_STORAGE_KEY) === today) return;
  } catch {}
  try {
    const res = await fetch(`${PROXY_BASE_URL.replace(/\/+$/, "")}/visit`, { method: "POST" });
    if (res.ok) {
      try { localStorage.setItem(VISIT_DATE_STORAGE_KEY, today); } catch {}
    }
  } catch {}
}

async function fetchAdminStats(password) {
  const res = await fetch(`${PROXY_BASE_URL.replace(/\/+$/, "")}/admin/stats`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ password }).toString(),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function getStoredAdminPw() {
  try {
    return sessionStorage.getItem(ADMIN_PW_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

function setStoredAdminPw(pw) {
  try {
    sessionStorage.setItem(ADMIN_PW_STORAGE_KEY, pw);
    localStorage.removeItem(ADMIN_PW_STORAGE_KEY);
  } catch {}
}

function clearStoredAdminPw() {
  try {
    sessionStorage.removeItem(ADMIN_PW_STORAGE_KEY);
    localStorage.removeItem(ADMIN_PW_STORAGE_KEY);
  } catch {}
}

function getOrCreateAdminBox() {
  let box = document.getElementById("adminStatsBox");
  if (!box) {
    box = document.createElement("div");
    box.id = "adminStatsBox";
    box.className = "traffic-box";
    const scrollArea = document.getElementById("sidebarScroll") || document.querySelector(".sidebar");
    if (scrollArea) scrollArea.appendChild(box);
  }
  box.style.display = "block";
  return box;
}

function removeAdminBox() {
  adminAuthenticated = false;
  turboEnabled = false;
  const box = document.getElementById("adminStatsBox");
  if (box) box.remove();
}

function syncAdminTurboUI() {
  const wrap = document.getElementById("adminTurboWrap");
  const cb = document.getElementById("adminTurboCheck");
  if (!wrap || !cb) return;

  const ownReady = isUsingOwnKey() && ((document.getElementById("apiKeyInput")?.value || "").trim().length > 0);
  if (!ownReady) {
    turboEnabled = false;
    cb.checked = false;
  }
  cb.disabled = !ownReady;
  wrap.classList.toggle("admin-turbo-disabled", !ownReady);
}

function renderAdminStatsBox(data) {
  adminAuthenticated = true;
  const box = getOrCreateAdminBox();
  box.innerHTML = "";

  const title = document.createElement("strong");
  title.textContent = "방문자 통계 (관리자)";
  box.appendChild(title);

  const line = document.createElement("div");
  const todayCode = document.createElement("code");
  todayCode.textContent = Number(data.today || 0).toLocaleString();
  const totalCode = document.createElement("code");
  totalCode.textContent = Number(data.total || 0).toLocaleString();
  line.append("오늘 ", todayCode, "명 · 전체 ", totalCode, "명");
  box.appendChild(line);

  // 관리자 전용 터보 모드 (내 API키 사용 시 활성화)
  const turboWrap = document.createElement("div");
  turboWrap.id = "adminTurboWrap";
  turboWrap.className = "admin-turbo-box";

  const turboLabel = document.createElement("label");
  turboLabel.className = "check-label";
  const turboCb = document.createElement("input");
  turboCb.type = "checkbox";
  turboCb.id = "adminTurboCheck";
  turboCb.checked = turboEnabled;
  turboCb.addEventListener("change", () => {
    turboEnabled = turboCb.checked;
    syncAdminTurboUI();
  });
  const turboText = document.createElement("span");
  turboText.textContent = "터보 모드 (2배 동시 조회 · 내 API 전용)";
  turboLabel.append(turboCb, turboText);

  turboWrap.append(turboLabel);
  box.appendChild(turboWrap);
  syncAdminTurboUI();

  const btnRow = document.createElement("div");
  btnRow.style.cssText = "display:flex;gap:6px;margin-top:8px;";

  const refreshBtn = document.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.className = "btn";
  refreshBtn.style.cssText = "flex:1;padding:4px 8px;font-size:12px;";
  refreshBtn.textContent = "새로고침";
  refreshBtn.addEventListener("click", async () => {
    const pw = getStoredAdminPw();
    if (!pw) return;
    refreshBtn.disabled = true;
    try {
      const res = await fetchAdminStats(pw);
      if (res.ok) renderAdminStatsBox(res.data);
    } finally {
      refreshBtn.disabled = false;
    }
  });

  const logoutBtn = document.createElement("button");
  logoutBtn.type = "button";
  logoutBtn.className = "btn";
  logoutBtn.style.cssText = "flex:1;padding:4px 8px;font-size:12px;";
  logoutBtn.textContent = "로그아웃";
  logoutBtn.addEventListener("click", () => {
    clearStoredAdminPw();
    removeAdminBox();
  });

  btnRow.append(refreshBtn, logoutBtn);
  box.appendChild(btnRow);
}

function renderAdminLoginBox() {
  const box = getOrCreateAdminBox();
  box.innerHTML = "";

  const title = document.createElement("strong");
  title.textContent = "관리자 인증";
  box.appendChild(title);

  const input = document.createElement("input");
  input.type = "password";
  input.placeholder = "관리자 암호 입력";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.style.cssText = "margin-top:6px;padding:6px 8px;font-size:13px;";
  box.appendChild(input);

  const msg = document.createElement("div");
  msg.style.cssText = "color:#b91c1c;font-size:12px;margin-top:4px;display:none;";
  box.appendChild(msg);

  const btnRow = document.createElement("div");
  btnRow.style.cssText = "display:flex;gap:6px;margin-top:8px;";

  const submitBtn = document.createElement("button");
  submitBtn.type = "button";
  submitBtn.className = "btn btn-primary";
  submitBtn.style.cssText = "flex:1;padding:5px 8px;font-size:12px;";
  submitBtn.textContent = "확인";

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "btn";
  closeBtn.style.cssText = "flex:1;padding:5px 8px;font-size:12px;";
  closeBtn.textContent = "닫기";

  const clearHash = () => {
    if (location.hash === "#admin") {
      history.replaceState(null, "", location.pathname + location.search);
    }
  };

  const doLogin = async () => {
    const pw = input.value.trim();
    if (!pw) return;
    submitBtn.disabled = true;
    msg.style.display = "none";
    try {
      const res = await fetchAdminStats(pw);
      if (res.ok) {
        setStoredAdminPw(pw);
        clearHash();
        renderAdminStatsBox(res.data);
      } else if (res.status === 403) {
        msg.textContent = "암호가 올바르지 않습니다.";
        msg.style.display = "block";
      } else if (res.status === 429) {
        msg.textContent = "잠시 후 다시 시도해 주세요.";
        msg.style.display = "block";
      } else {
        msg.textContent = "통계를 불러오지 못했습니다.";
        msg.style.display = "block";
      }
    } catch {
      msg.textContent = "서버와 통신하지 못했습니다.";
      msg.style.display = "block";
    } finally {
      submitBtn.disabled = false;
    }
  };

  submitBtn.addEventListener("click", doLogin);
  input.addEventListener("keydown", e => {
    if (e.key === "Enter") doLogin();
  });
  closeBtn.addEventListener("click", () => {
    clearHash();
    removeAdminBox();
  });

  btnRow.append(submitBtn, closeBtn);
  box.appendChild(btnRow);
  input.focus();
}

async function initAdminStats() {
  if (!isProxyConfigured()) return;

  // 기존 localStorage 평문 비밀번호 잔여분 즉시 제거
  try { localStorage.removeItem(ADMIN_PW_STORAGE_KEY); } catch {}

  const checkAdmin = async () => {
    const savedPw = getStoredAdminPw();

    if (savedPw) {
      try {
        const res = await fetchAdminStats(savedPw);
        if (res.ok) {
          if (location.hash === "#admin") {
            history.replaceState(null, "", location.pathname + location.search);
          }
          renderAdminStatsBox(res.data);
          return;
        }
        if (res.status === 403) {
          clearStoredAdminPw();
        }
      } catch {
        return;
      }
    }

    if (location.hash === "#admin") {
      renderAdminLoginBox();
    }
  };

  await checkAdmin();
  window.addEventListener("hashchange", () => {
    if (location.hash === "#admin") checkAdmin();
  });
}
