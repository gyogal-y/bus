const URLS = {
  annual: "https://apis.data.go.kr/1613000/RoutebyStopTripVolume/getAnnualRoutebyStopTripVolume",
  monthly: "https://apis.data.go.kr/1613000/RoutebyStopTripVolume/getMonthlyRoutebyStopTripVolume",
  daily: "https://apis.data.go.kr/1613000/RoutebyStopTripVolume/getDailyRoutebyStopTripVolume",
};

const PROXY_BASE_URL = "https://bus-api-proxy.gyogael.workers.dev";
const TURNSTILE_SITE_KEY = "0x4AAAAAAHCgzjRQkl5MGszv";

const NUM_OF_ROWS = 1000;
const MAX_DAILY_RANGE = 31;
const MAX_ROUTES = 20;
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

let stationLookup = null;
let routeList = [];
let routeByIdMap = new Map();
let regionCodeNameMap = new Map();
let routeRegionAutoMap = new Map();      // exact rtd_id -> string[]
let routeRegionAutoNormMap = new Map();  // stripLeadingZeros(rtd_id) -> string[]
let routeRegionAutoLoaded = false;
let selectedRoutes = []; // [{ id, no, nm }]
let routeRegionOverrides = new Map(); // routeId -> { add: string[], remove: string[] }
let dialogRouteRegionDraft = new Map(); // 모달 편집 임시 상태
let regionModalTargetRouteId = null; // null이면 기본 지역코드 편집, 문자열이면 특정 노선 추가 지역코드 편집
let dialogRoutes = [];
let dialogCodes = [];
let lastResult = null;
let collapsedRoutes = new Set();
let manualOpsValues = new Map(); // `${routeId}|${metricType}|${goffCol}` -> number
let isRunning = false;
let proxySessionToken = "";
let proxySessionExpiresAt = 0;
let turnstileWidgetId = null;
let turnstileToken = "";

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

function getEffectiveSggListForRoute(
  routeId,
  manualBaseSggList,
  overridesMap = routeRegionOverrides,
  useAuto = isAutoAssignRegion()
) {
  const baseList = getBaseSggListForRoute(routeId, manualBaseSggList, useAuto);
  const ov = overridesMap && overridesMap.get(routeId);
  if (!ov) return baseList;
  const removeSet = new Set(ov.remove || []);
  const out = baseList.filter(c => !removeSet.has(c));
  const outSet = new Set(out);
  for (const c of (ov.add || [])) {
    if (!outSet.has(c)) {
      out.push(c);
      outSet.add(c);
    }
  }
  return out;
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
        summaryEl.textContent = "노선을 선택하면 노선별 시군구가 자동으로 배정됩니다.";
      } else if (!routeRegionAutoLoaded) {
        summaryEl.textContent = "노선별 시군구 데이터를 불러오는 중입니다...";
      } else {
        const missingRoutes = [];
        let totalRegions = 0;
        for (const r of selectedRoutes) {
          const eff = getEffectiveSggListForRoute(r.id, [], routeRegionOverrides, true);
          totalRegions += eff.length;
          if (eff.length === 0) missingRoutes.push(r.no || r.id);
        }
        summaryEl.innerHTML = "";
        const infoDiv = document.createElement("div");
        infoDiv.textContent = `${selectedRoutes.length}개 노선 · 총 ${totalRegions}건 자동 배정됨 (노선별 조정 가능)`;
        summaryEl.appendChild(infoDiv);
        if (missingRoutes.length) {
          const warnDiv = document.createElement("div");
          warnDiv.className = "auto-region-warn";
          warnDiv.textContent = `자동 배정 정보 없음: ${missingRoutes.join(", ")} (노선별 조정에서 추가)`;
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
  const text = await new Response(decompressed).text();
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
  box.classList.toggle("has-items", selectedRoutes.length > 0);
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
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isTrafficExceededText(text) {
  const upper = text.toUpperCase();
  return (
    upper.includes("LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS") ||
    (upper.includes("TRAFFIC") && upper.includes("EXCEED"))
  );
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
  mode, maxRetries = 3, timeoutMs = 45000,
}) {
  const useOwn = isUsingOwnKey();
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

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (useOwn) {
      incrementOwnTraffic(serviceKey, mode);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(fullUrl, {
        signal: controller.signal,
        cache: "no-store",
      });
      clearTimeout(timer);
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
      if (isTrafficExceededText(text)) {
        throw new TrafficExceededError();
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = JSON.parse(text);

      if (data && typeof data === "object") {
        const oapi = data.OpenAPI_ServiceResponse && data.OpenAPI_ServiceResponse.cmmMsgHeader;
        if (oapi && typeof oapi === "object") {
          const rrc = String(oapi.returnReasonCode ?? "");
          const omsg = `${oapi.errMsg ?? ""} ${oapi.returnAuthMsg ?? ""}`.toUpperCase();
          if (rrc === "22" || omsg.includes("LIMITED_NUMBER_OF_SERVICE_REQUESTS")) {
            throw new TrafficExceededError();
          }
        }

        const errInfo = data.Error || data.error;
        if (errInfo && typeof errInfo === "object") {
          const code = String(errInfo.code ?? "");
          const msg = String(errInfo.message ?? "").toUpperCase();
          if (code === "22" || msg.includes("LIMITED_NUMBER_OF_SERVICE_REQUESTS")) {
            throw new TrafficExceededError();
          }
          if (code === "50" || msg.includes("NO_DATA") || msg.includes("NODATA")) {
            return { Response: { body: { totalCount: 0 } } };
          }
        }

        const root = data.Response || data.response;
        if (root && typeof root === "object") {
          const header = root.header && typeof root.header === "object" ? root.header : {};
          const rc = String(header.resultCode ?? "");
          const rm = String(header.resultMsg ?? "").toUpperCase();
          if (rc === "22" || rm.includes("LIMITED_NUMBER_OF_SERVICE_REQUESTS")) {
            throw new TrafficExceededError();
          }
          if (root.body && typeof root.body === "object") {
            return { Response: { body: root.body } };
          }
          if (rc === "00" || rc === "03" || rm.includes("NODATA") || rm.includes("NO_DATA")) {
            return { Response: { body: { totalCount: 0 } } };
          }
        }
      }
      throw new Error("Unexpected response");
    } catch (err) {
      clearTimeout(timer);
      if (
        err instanceof TrafficExceededError ||
        err instanceof RateLimitedError ||
        err instanceof BotCheckError
      ) throw err;
      if (attempt < maxRetries) {
        await sleep(2000 * attempt);
      } else {
        return null;
      }
    }
  }
  return null;
}

// 원자 단위 조회 (mode + rteId + sggCd + dateVal) — 캐시 적중 시 API 미호출, 성공 건 즉시 캐시 저장
async function fetchAtomicUnit({ mode, serviceKey, rteId, sggCd, dateVal, cacheOnly = false }) {
  const cacheUrl = buildAtomicCacheUrl(mode, rteId, sggCd, dateVal);
  const cached = await readAtomicCache(cacheUrl);
  if (cached) {
    return { items: cached.items, failed: false, fromCache: true };
  }
  if (cacheOnly) {
    return { items: [], failed: true, fromCache: false };
  }

  await ensureProxySession();

  const url = URLS[mode];
  const dateParamName = mode === "annual" ? "opr_yr" : (mode === "monthly" ? "opr_ym" : "opr_ymd");
  const timeoutMs = mode === "daily" ? 45000 : 90000;
  const ctpvCd = String(sggCd).slice(0, 2);

  const first = await fetchPage({
    url, serviceKey, dateParamName, dateValue: dateVal, ctpvCd, sggCd, rteId,
    pageNo: 1, mode, timeoutMs,
  });

  if (!first) {
    return { items: [], failed: true, fromCache: false };
  }

  const body = first.Response.body || {};
  const totalCount = Number(body.totalCount || 0);
  const numOfRows = Number(body.numOfRows || NUM_OF_ROWS);
  const collected = [];
  let unitFailed = false;

  if (totalCount > 0) {
    const allPages = [extractItems(body)];
    const totalPages = Math.ceil(totalCount / numOfRows);
    for (let p = 2; p <= totalPages; p++) {
      const pageData = await fetchPage({
        url, serviceKey, dateParamName, dateValue: dateVal, ctpvCd, sggCd, rteId,
        pageNo: p, mode, timeoutMs,
      });
      if (pageData) {
        allPages.push(extractItems(pageData.Response.body || {}));
      } else {
        unitFailed = true;
      }
    }
    for (const items of allPages) {
      for (const item of items) {
        const enriched = { ...item };
        enriched.sttn_nm = resolveStationName(item.sttn_nm, sggCd, ctpvCd, item.sttn_id);
        if (mode === "daily") enriched._ymd = dateVal;
        collected.push(enriched);
      }
    }
  }

  if (!unitFailed) {
    await writeAtomicCache(cacheUrl, collected);
  }
  return { items: collected, failed: unitFailed, fromCache: false };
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

function applyDailyDayTypes(rawItems, dates, validDateSet, includeNoData, extraHolidays) {
  const extraSet = new Set(extraHolidays);
  const dayCounts = { all: dates.length, weekday: 0, sat: 0, holiday: 0 };
  const dateTypeMap = new Map();

  for (const { ymd, dow } of dates) {
    let dt = "weekday";
    if (extraSet.has(ymd) || KR_HOLIDAYS.has(ymd) || dow === 0) dt = "holiday";
    else if (dow === 6) dt = "sat";
    dateTypeMap.set(ymd, dt);
    dayCounts[dt]++;
  }

  const taggedItems = rawItems.map(item => {
    const ymd = String(item._ymd || item.opr_ymd || "").trim();
    return {
      ...item,
      _day_type: dateTypeMap.get(ymd) || "weekday",
    };
  });

  let calcDayCounts = dayCounts;
  if (!includeNoData) {
    calcDayCounts = { all: validDateSet.size, weekday: 0, sat: 0, holiday: 0 };
    for (const d of validDateSet) {
      const dt = dateTypeMap.get(d);
      if (dt) calcDayCounts[dt]++;
    }
  }

  return { rawItems: taggedItems, calcDayCounts };
}

async function fetchPeriodForRoutes({
  mode, serviceKey, routes, baseSggList, overridesMap, useAutoRegion = false, year, month, divisorDays,
  startStr, endStr, includeNoData, extraHolidays,
  onStep, cacheOnly = false,
}) {
  const routeDataMap = new Map();
  let failedCount = 0;

  if (mode === "annual" || mode === "monthly") {
    const dateVal = mode === "annual" ? String(year) : `${year}${String(month).padStart(2, "0")}`;
    const defaultDays = getDefaultDays(mode, year, month);
    const calcDays = divisorDays > 0 ? divisorDays : defaultDays;

    for (const route of routes) {
      const sggList = getEffectiveSggListForRoute(route.id, baseSggList, overridesMap, useAutoRegion);
      const items = [];
      for (const sggRaw of sggList) {
        const sggCd = String(sggRaw);
        const res = await fetchAtomicUnit({ mode, serviceKey, rteId: route.id, sggCd, dateVal, cacheOnly });
        if (res.failed) failedCount++;
        if (res.items.length) items.push(...res.items);
        if (onStep) onStep();
      }
      routeDataMap.set(route.id, {
        route,
        rawItems: items,
        meta: { dateVal, calcDays },
      });
    }
    return { routeDataMap, failedCount, periodTag: dateVal };
  }

  // daily
  const dates = generateDates(startStr, endStr);
  for (const route of routes) {
    const sggList = getEffectiveSggListForRoute(route.id, baseSggList, overridesMap, useAutoRegion);
    const items = [];
    const validDates = new Set();
    for (const { ymd } of dates) {
      let hasData = false;
      for (const sggRaw of sggList) {
        const sggCd = String(sggRaw);
        const res = await fetchAtomicUnit({ mode: "daily", serviceKey, rteId: route.id, sggCd, dateVal: ymd, cacheOnly });
        if (res.failed) failedCount++;
        if (res.items.length > 0) {
          hasData = true;
          items.push(...res.items);
        }
        if (onStep) onStep();
      }
      if (hasData) validDates.add(ymd);
    }
    const computed = applyDailyDayTypes(items, dates, validDates, includeNoData, extraHolidays);
    routeDataMap.set(route.id, {
      route,
      rawItems: computed.rawItems,
      meta: { calcDayCounts: computed.calcDayCounts },
    });
  }

  return {
    routeDataMap,
    failedCount,
    periodTag: `${startStr.replace(/-/g, "")}_${endStr.replace(/-/g, "")}`,
  };
}

// --- Aggregation, Multi-Route, YoY, DailyAvg, Manual Per-Vehicle / Per-Trip ---
function aggregateRouteItems(rawItems, mode, meta, useDailyAvg, useUserType, useTimeZone) {
  const nmMap = new Map();
  const groupMap = new Map();
  const utOrderMap = new Map();
  const bySttnMap = new Map();

  const totalRaw = {
    ride: 0, goff: 0,
    weekday: { ride: 0, goff: 0 },
    sat: { ride: 0, goff: 0 },
    holiday: { ride: 0, goff: 0 },
    tzRide: {}, tzGoff: {},
  };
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

    const stKey = `${seq}|${sttnId}`;
    if (sttnNm && !nmMap.has(stKey)) nmMap.set(stKey, sttnNm);
    if (useUserType && !utOrderMap.has(utNm)) utOrderMap.set(utNm, utCd);

    const gKey = useUserType ? `${seq}|${sttnId}|${utCd}|${utNm}` : stKey;
    if (!groupMap.has(gKey)) {
      groupMap.set(gKey, {
        seq, sttnId, utCd, utNm,
        ride: 0, goff: 0,
        weekday: { ride: 0, goff: 0 },
        sat: { ride: 0, goff: 0 },
        holiday: { ride: 0, goff: 0 },
        tzRide: {}, tzGoff: {},
      });
    }
    const g = groupMap.get(gKey);
    g.ride += ride;
    g.goff += goff;
    if (g[dayType]) {
      g[dayType].ride += ride;
      g[dayType].goff += goff;
    }
    if (useTimeZone && tz) {
      g.tzRide[tz] = (g.tzRide[tz] || 0) + ride;
      g.tzGoff[tz] = (g.tzGoff[tz] || 0) + goff;
    }

    const stMatchKey = useUserType ? `${sttnId}|${utCd}|${utNm}` : sttnId;
    if (!bySttnMap.has(stMatchKey)) {
      bySttnMap.set(stMatchKey, {
        ride: 0, goff: 0,
        weekday: { ride: 0, goff: 0 },
        sat: { ride: 0, goff: 0 },
        holiday: { ride: 0, goff: 0 },
      });
    }
    const sm = bySttnMap.get(stMatchKey);
    sm.ride += ride;
    sm.goff += goff;
    if (sm[dayType]) {
      sm[dayType].ride += ride;
      sm[dayType].goff += goff;
    }

    totalRaw.ride += ride;
    totalRaw.goff += goff;
    if (totalRaw[dayType]) {
      totalRaw[dayType].ride += ride;
      totalRaw[dayType].goff += goff;
    }
    if (useTimeZone && tz) {
      totalRaw.tzRide[tz] = (totalRaw.tzRide[tz] || 0) + ride;
      totalRaw.tzGoff[tz] = (totalRaw.tzGoff[tz] || 0) + goff;
    }

    if (useUserType) {
      if (!utTotalsRaw.has(utNm)) {
        utTotalsRaw.set(utNm, {
          ride: 0, goff: 0,
          weekday: { ride: 0, goff: 0 },
          sat: { ride: 0, goff: 0 },
          holiday: { ride: 0, goff: 0 },
          tzRide: {}, tzGoff: {},
        });
      }
      const ut = utTotalsRaw.get(utNm);
      ut.ride += ride;
      ut.goff += goff;
      if (ut[dayType]) {
        ut[dayType].ride += ride;
        ut[dayType].goff += goff;
      }
      if (useTimeZone && tz) {
        ut.tzRide[tz] = (ut.tzRide[tz] || 0) + ride;
        ut.tzGoff[tz] = (ut.tzGoff[tz] || 0) + goff;
      }
    }
  }

  const calcValues = src => {
    const out = {};
    if (mode === "annual" || mode === "monthly") {
      const div = useDailyAvg ? (meta.calcDays || 1) : 1;
      out["승차"] = src.ride / div;
      out["하차"] = src.goff / div;
      if (useTimeZone) {
        for (const tz of TIME_ZONES) {
          out[`${tz}시 승차`] = (src.tzRide?.[tz] || 0) / div;
          out[`${tz}시 하차`] = (src.tzGoff?.[tz] || 0) / div;
        }
      }
    } else {
      const c = meta.calcDayCounts || { all: 0, weekday: 0, sat: 0, holiday: 0 };
      const dAll = useDailyAvg ? c.all : 1;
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

function buildMultiRouteViewData(
  result, useDailyAvg, useUserType, useTimeZone, usePercent, showPerVehicle, showPerTrip
) {
  const { mode, routes, curRouteMap, prevRouteMap, compareYoY } = result;
  const idCols = ["정류장 코드", "정류장 순번", "정류장 명칭"];
  if (useUserType) idCols.push("이용자 유형");

  const basePairs = (mode === "annual" || mode === "monthly")
    ? [["승차", "하차"]]
    : [
        ["전체 승차", "전체 하차"],
        ["평일 승차", "평일 하차"],
        ["토 승차", "토 하차"],
        ["공 승차", "공 하차"],
      ];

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

  for (const route of routes) {
    const curEntry = curRouteMap.get(route.id);
    if (!curEntry || !curEntry.rawItems.length) continue;

    const curAgg = aggregateRouteItems(curEntry.rawItems, mode, curEntry.meta, useDailyAvg, useUserType, useTimeZone);
    const prevEntry = compareYoY && prevRouteMap ? prevRouteMap.get(route.id) : null;
    const prevAgg = (prevEntry && prevEntry.rawItems.length)
      ? aggregateRouteItems(prevEntry.rawItems, mode, prevEntry.meta, useDailyAvg, useUserType, false)
      : null;

    const routeDisplayNo = route.no || route.id;

    // 1. 노선 총합 행
    const curTotalVals = curAgg.calcValues(curAgg.totalRaw);
    const prevTotalVals = prevAgg ? prevAgg.calcValues(prevAgg.totalRaw) : null;
    const totalRow = {
      "정류장 코드": routeDisplayNo,
      "정류장 순번": null,
      "정류장 명칭": "총합",
      _rowType: "routeTotal",
      _routeId: route.id,
      _routeNo: routeDisplayNo,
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
        routeId: route.id,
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
        routeId: route.id,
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
          _routeId: route.id,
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

    // 5. 개별 정류장 행
    for (const g of curAgg.sortedGroups) {
      const curVals = curAgg.calcValues(g);
      const stMatchKey = useUserType ? `${g.sttnId}|${g.utCd}|${g.utNm}` : g.sttnId;
      const prevStRaw = prevAgg ? prevAgg.bySttnMap.get(stMatchKey) : null;
      const prevVals = prevStRaw ? prevAgg.calcValues(prevStRaw) : null;

      const r = {
        "정류장 코드": g.sttnId,
        "정류장 순번": g.seq,
        "정류장 명칭": curAgg.nmMap.get(`${g.seq}|${g.sttnId}`) || "",
        _rowType: "station",
        _routeId: route.id,
        _isMetric: false,
      };
      if (useUserType) r["이용자 유형"] = g.utNm;

      for (const col of numericCols) {
        if (diffCols.has(col)) {
          const base = diffBaseMap.get(col);
          r[col] = prevVals ? computeYoYValue(curVals[base], prevVals[base], usePercent) : null;
        } else {
          r[col] = curVals[col] ?? 0;
        }
      }
      rows.push(r);
    }
  }

  return { columns, basePairs, numericCols, diffCols, diffBaseMap, rideToDiffMap, goffToRideMap, rows };
}

function getStationMergeKey(row) {
  if (row._rowType !== "station" && row._rowType !== "utTotal") return null;
  const seq = row["정류장 순번"] === null || row["정류장 순번"] === undefined ? "" : String(row["정류장 순번"]);
  return `${row._routeId}|${row._rowType}|${row["정류장 코드"]}|${seq}|${row["정류장 명칭"]}`;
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
    return { text: `${sign}${rounded.toLocaleString("ko-KR")}`, cls };
  }

  const roundedVal = Math.round(num) || 0;
  return { text: roundedVal.toLocaleString("ko-KR"), cls: "" };
}

function formatCellHtml(val, isDiff, isMetric, usePercent, extraAttrs = "") {
  const { text, cls } = formatNumericDisplay(val, isDiff, isMetric, usePercent);
  const fullCls = cls ? `num ${cls}` : "num";
  return `<td class="${fullCls}"${extraAttrs}>${escapeHtml(text)}</td>`;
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
  const m = col.match(/^(전체|평일|토|공|\d{2}시) (승차|하차)$/);
  if (m) {
    return `${escapeHtml(m[1])}<br>${escapeHtml(m[2])}`;
  }
  return escapeHtml(col);
}

// 전체 펼침 기준으로 각 칼럼 너비 측정 후 고정 (가로 스크롤 최소화 + 승차/하차/증감 열 너비 통일)
function lockExpandedColumnWidths(table, columns, numericCols) {
  table.classList.add("measuring-widths");
  table.style.tableLayout = "auto";
  table.style.width = "max-content";
  const oldColgroup = table.querySelector("colgroup");
  if (oldColgroup) oldColgroup.remove();

  const headerCells = table.querySelectorAll("thead th");
  if (!headerCells.length) {
    table.classList.remove("measuring-widths");
    return;
  }

  const widths = [];
  headerCells.forEach(th => {
    widths.push(Math.ceil(th.getBoundingClientRect().width));
  });
  table.classList.remove("measuring-widths");

  // 모든 수치 열(승차/하차/증감/시간대별)을 동일한 컴팩트 너비로 통일
  if (Array.isArray(columns) && Array.isArray(numericCols) && numericCols.length) {
    const numSet = new Set(numericCols);
    const numIndices = [];
    let maxNumWidth = 56;
    columns.forEach((col, idx) => {
      if (numSet.has(col)) {
        numIndices.push(idx);
        if (widths[idx] > maxNumWidth) maxNumWidth = widths[idx];
      }
    });
    for (const idx of numIndices) {
      widths[idx] = maxNumWidth;
    }
  }

  // 정류장 명칭은 과도하게 넓어지지 않도록 상한 적용
  const sttnIdx = columns.indexOf("정류장 명칭");
  if (sttnIdx >= 0 && widths[sttnIdx] > 200) {
    widths[sttnIdx] = 200;
  }

  const totalWidth = widths.reduce((a, b) => a + b, 0);

  const colgroup = document.createElement("colgroup");
  for (const w of widths) {
    const col = document.createElement("col");
    col.style.width = `${w}px`;
    colgroup.appendChild(col);
  }
  table.insertBefore(colgroup, table.firstChild);
  table.style.width = `${totalWidth}px`;
  table.style.tableLayout = "fixed";
}

function applyCollapsedRowStates(table) {
  table.querySelectorAll("tbody tr").forEach(tr => {
    const rid = tr.dataset.routeId;
    if (!rid) return;
    const isCollapsed = collapsedRoutes.has(rid);
    if (tr.dataset.toggleRoute) {
      const icon = tr.querySelector(".fold-icon");
      if (icon) icon.textContent = isCollapsed ? "▶" : "▼";
    } else {
      tr.classList.toggle("hidden-row", isCollapsed);
    }
  });
}

function renderResultTable() {
  const togglesEl = document.getElementById("toolbarToggles");
  const downloadBtn = document.getElementById("downloadBtn");
  const includeRawWrap = document.getElementById("includeRawWrap");
  const percentWrap = document.getElementById("percentToggleWrap");
  const tableWrap = document.getElementById("tableWrap");

  if (!lastResult) {
    togglesEl.style.display = "none";
    downloadBtn.style.display = "none";
    includeRawWrap.style.display = "none";
    percentWrap.style.display = "none";
    tableWrap.style.display = "none";
    return;
  }

  const useDailyAvg = document.getElementById("toggleDailyAvg").checked;
  const useUserType = document.getElementById("toggleUserType").checked;
  const useTimeZone = document.getElementById("toggleTimeZone").checked;
  const showPerVehicle = document.getElementById("togglePerVehicle").checked;
  const showPerTrip = document.getElementById("togglePerTrip").checked;
  const usePercent = lastResult.compareYoY && document.getElementById("togglePercent").checked;

  percentWrap.style.display = lastResult.compareYoY ? "inline-flex" : "none";

  const view = buildMultiRouteViewData(
    lastResult, useDailyAvg, useUserType, useTimeZone, usePercent, showPerVehicle, showPerTrip
  );
  const { columns, numericCols, diffCols, diffBaseMap, goffToRideMap, rows } = view;
  lastResult.currentView = { ...view, useUserType, usePercent };

  const table = document.getElementById("resultTable");
  if (!rows.length) {
    togglesEl.style.display = "none";
    downloadBtn.style.display = "none";
    includeRawWrap.style.display = "none";
    tableWrap.style.display = "none";
    return;
  }

  const mergeCols = new Set(["정류장 코드", "정류장 순번", "정류장 명칭"]);
  const numSet = new Set(numericCols);

  const spanMap = new Map();
  if (useUserType) {
    let i = 0;
    while (i < rows.length) {
      const k = getStationMergeKey(rows[i]);
      if (!k) {
        spanMap.set(i, 1);
        i++;
        continue;
      }
      let j = i + 1;
      while (j < rows.length && getStationMergeKey(rows[j]) === k) j++;
      spanMap.set(i, j - i);
      for (let m = i + 1; m < j; m++) spanMap.set(m, 0);
      i = j;
    }
  }

  let html = "<thead><tr>" + columns.map(c => `<th>${formatHeaderHtml(c)}</th>`).join("") + "</tr></thead><tbody>";

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const trClasses = [];
    if (r._rowType === "routeTotal") {
      trClasses.push("total-row", "route-total-row");
    } else if (r._rowType === "utTotal") {
      trClasses.push("total-row");
    } else if (r._rowType === "metric") {
      trClasses.push("metric-row");
    }

    const attrs = [`data-route-id="${escapeHtml(r._routeId)}"`, `data-row-index="${i}"`];
    if (r._rowType === "routeTotal") {
      attrs.push(`data-toggle-route="${escapeHtml(r._routeId)}"`);
    }
    html += `<tr class="${trClasses.join(" ")}" ${attrs.join(" ")}>`;

    for (let cIdx = 0; cIdx < columns.length; cIdx++) {
      const col = columns[cIdx];

      if (r._rowType === "routeTotal") {
        if (col === "정류장 코드") {
          html += `<td class="ctr" colspan="2"><span class="fold-icon">▼</span>${escapeHtml(r._routeNo)}</td>`;
          continue;
        }
        if (col === "정류장 순번") continue;
      }

      if (r._rowType === "metric" && goffToRideMap.has(col)) {
        const rideCol = goffToRideMap.get(col);
        const placeholder = r._metricType === "veh" ? "대수" : "횟수";
        const valStr = r[col] !== null && r[col] !== undefined ? String(r[col]) : "";
        html += `<td class="num ops-input-cell"><input type="number" class="ops-cell-input" min="0" step="any" placeholder="${placeholder}" value="${escapeHtml(valStr)}" data-row-index="${i}" data-route-id="${escapeHtml(r._routeId)}" data-metric-type="${escapeHtml(r._metricType)}" data-goff-col="${escapeHtml(col)}" data-ride-col="${escapeHtml(rideCol)}" /></td>`;
        continue;
      }

      if (useUserType && mergeCols.has(col) && (r._rowType === "station" || r._rowType === "utTotal")) {
        const span = spanMap.get(i);
        if (span === 0) continue;
        const val = r[col] === null || r[col] === undefined ? "" : String(r[col]);
        const cls = col === "정류장 순번" ? "ctr" : "txt";
        html += `<td class="${cls}"${span > 1 ? ` rowspan="${span}"` : ""}>${escapeHtml(val)}</td>`;
      } else if (numSet.has(col)) {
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
        html += formatCellHtml(r[col], diffCols.has(col), r._isMetric, usePercent, extraAttrs);
      } else {
        const val = r[col] === null || r[col] === undefined ? "" : String(r[col]);
        const cls = col === "정류장 순번" ? "ctr" : "txt";
        html += `<td class="${cls}">${escapeHtml(val)}</td>`;
      }
    }
    html += "</tr>";
  }

  html += "</tbody>";
  togglesEl.style.display = "flex";
  downloadBtn.style.display = "inline-block";
  includeRawWrap.style.display = "inline-flex";
  tableWrap.style.display = "block";
  table.innerHTML = html;

  // 전체 펼친 상태로 칼럼 너비를 고정한 뒤 접힘 상태 반영
  lockExpandedColumnWidths(table, columns, numericCols);
  applyCollapsedRowStates(table);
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
  const ws = wb.addWorksheet("집계결과");
  ws.properties.outlineProperties = { summaryBelow: false, summaryRight: false };

  ws.addRow(columns);
  const colIndexMap = {};
  columns.forEach((c, idx) => { colIndexMap[c] = idx + 1; });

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
      added.outlineLevel = 0;
      added.font = { bold: true };
      ws.mergeCells(excelRowNum, 1, excelRowNum, 2);
      ws.getCell(excelRowNum, 1).alignment = { horizontal: "center", vertical: "middle" };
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

  if (colIndexMap["정류장 명칭"]) {
    ws.getColumn(colIndexMap["정류장 명칭"]).width = pxToExcelWidth(350);
  }
  if (colIndexMap["이용자 유형"]) {
    ws.getColumn(colIndexMap["이용자 유형"]).width = pxToExcelWidth(170);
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
              if (k !== "_day_type" && k !== "_ymd") colSet.add(k);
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

// --- Route Search Modal (최대 20개, 좌측 라디오 토글: 재클릭 시 비활성화) ---
function updateRouteModalUI() {
  const preview = document.getElementById("routePreview");
  const countEl = document.getElementById("routeModalCount");
  if (countEl) countEl.textContent = `(${dialogRoutes.length}/${MAX_ROUTES})`;
  preview.textContent = dialogRoutes.map(r => r.no ? `${r.no}(${r.id})` : r.id).join(" ");

  const selectedSet = new Set(dialogRoutes.map(r => r.id));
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
  const idx = dialogRoutes.findIndex(r => r.id === id);
  if (idx >= 0) {
    dialogRoutes.splice(idx, 1);
  } else {
    if (dialogRoutes.length >= MAX_ROUTES) return;
    dialogRoutes.push({ id, no, nm });
  }
  updateRouteModalUI();
}

function renderRouteSearch(keyword) {
  const tbody = document.getElementById("routeResultBody");
  const tokens = keyword.trim().split(/\s+/).filter(Boolean).map(t => t.toLowerCase());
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
    if (mc > 0) scored.push({ r, no, exactFull, eb, mc, noStarts, noIncludes });
  }

  scored.sort((a, b) =>
    b.exactFull - a.exactFull ||
    b.eb - a.eb ||
    b.mc - a.mc ||
    b.noStarts - a.noStarts ||
    b.noIncludes - a.noIncludes ||
    a.no.length - b.no.length ||
    a.no.localeCompare(b.no)
  );
  const top = scored.slice(0, 200);
  const selectedSet = new Set(dialogRoutes.map(r => r.id));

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

// --- Route-Specific Region Adjustment Modal ---
function ensureDraftOverride(routeId) {
  let ov = dialogRouteRegionDraft.get(routeId);
  if (!ov) {
    ov = { add: [], remove: [] };
    dialogRouteRegionDraft.set(routeId, ov);
  }
  return ov;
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
    const ov = dialogRouteRegionDraft.get(r.id) || { add: [], remove: [] };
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
      dialogRouteRegionDraft.delete(r.id);
      renderRouteRegionModal();
    });

    head.append(titleWrap, resetBtn);
    card.appendChild(head);

    // 기본 지역코드 포함/제외 토글
    const baseSec = document.createElement("div");
    const baseLabel = document.createElement("div");
    baseLabel.className = "rr-section-label";
    baseLabel.textContent = baseCodes.length
      ? (useAuto ? "자동 배정 지역코드 (클릭하여 제외/복원)" : "기본 지역코드 (클릭하여 제외/복원)")
      : (useAuto ? "자동 배정된 지역코드가 없습니다. 아래에서 추가해 주세요." : "기본 지역코드가 비어 있습니다.");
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
        chip.title = isRemoved ? "클릭하여 다시 포함" : "클릭하여 이 노선에서 제외";
        chip.addEventListener("click", () => {
          const targetOv = ensureDraftOverride(r.id);
          const idx = targetOv.remove.indexOf(code);
          if (idx >= 0) targetOv.remove.splice(idx, 1);
          else targetOv.remove.push(code);
          renderRouteRegionModal();
        });
        chipRow.appendChild(chip);
      }
      baseSec.appendChild(chipRow);
    }
    card.appendChild(baseSec);

    // 노선별 추가 지역코드
    const addSec = document.createElement("div");
    const addLabel = document.createElement("div");
    addLabel.className = "rr-section-label";
    addLabel.textContent = "이 노선에 추가된 지역코드";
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
        chip.title = "클릭하여 추가 지역코드 삭제";
        chip.addEventListener("click", () => {
          const targetOv = ensureDraftOverride(r.id);
          targetOv.add = targetOv.add.filter(c => c !== code);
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
      const targetOv = ensureDraftOverride(r.id);
      for (const c of codes) {
        if (baseSet.has(c)) {
          targetOv.remove = targetOv.remove.filter(x => x !== c);
        } else if (!targetOv.add.includes(c)) {
          targetOv.add.push(c);
        }
      }
      addInput.value = "";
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
      const curOv = dialogRouteRegionDraft.get(r.id);
      dialogCodes = curOv ? [...(curOv.add || []).filter(c => !baseSet.has(c))] : [];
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

// --- Region Picker Modal (띄어쓰기/쉼표 OR 검색 지원) ---
function updateRegionModalUI() {
  const preview = document.getElementById("regionPreview");
  preview.textContent = dialogCodes.join(" ");
  const selectedSet = new Set(dialogCodes);
  document.querySelectorAll("#regionModal .region-btn").forEach(btn => {
    btn.classList.toggle("selected", selectedSet.has(btn.dataset.code));
  });
}

function toggleDialogCode(code) {
  const idx = dialogCodes.indexOf(code);
  if (idx >= 0) dialogCodes.splice(idx, 1);
  else dialogCodes.push(code);
  updateRegionModalUI();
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
  const selectedSet = new Set(dialogCodes);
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
    const regionText = item.useAutoRegion ? "시군구 자동배정" : `지역 ${item.sggList.length}건`;
    sub.textContent = `기간: ${periodLabel} · ${regionText}${ovTag} · 저장 ${formatHistoryTime(item.ts)}`;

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

  const modeRadio = document.querySelector(`input[name="mode"][value="${entry.mode}"]`);
  if (modeRadio) modeRadio.checked = true;
  updateModeVisibility();

  selectedRoutes = entry.routes.map(r => makeRouteEntry(r.id, r.no, r.nm));
  routeRegionOverrides = deserializeOverridesObj(entry.routeRegionOverrides);
  const autoEl = document.getElementById("autoAssignRegion");
  if (autoEl) autoEl.checked = !!entry.useAutoRegion;
  document.getElementById("sggInput").value = (entry.sggList || []).join(" ");
  renderSelectedRoutes();
  document.getElementById("compareYoY").checked = !!entry.compareYoY;

  if (entry.mode === "annual") {
    document.getElementById("annualYear").value = String(entry.year);
    document.getElementById("annualDays").value = String(entry.divisorDays || getDefaultDays("annual", entry.year));
  } else if (entry.mode === "monthly") {
    document.getElementById("monthlyYear").value = String(entry.year);
    document.getElementById("monthlyMonth").value = String(entry.month);
    document.getElementById("monthlyDays").value = String(entry.divisorDays || getDefaultDays("monthly", entry.year, entry.month));
  } else {
    document.getElementById("startDate").value = entry.startStr;
    document.getElementById("endDate").value = entry.endStr;
    document.getElementById("includeNoData").checked = !!entry.includeNoData;
    document.getElementById("extraHolidays").value = (entry.extraHolidays || []).join(" ");
  }

  const curRes = await fetchPeriodForRoutes({
    mode: entry.mode,
    serviceKey: "",
    routes: selectedRoutes,
    baseSggList: entry.sggList,
    overridesMap: routeRegionOverrides,
    useAutoRegion: !!entry.useAutoRegion,
    year: entry.year,
    month: entry.month,
    divisorDays: entry.divisorDays,
    startStr: entry.startStr,
    endStr: entry.endStr,
    includeNoData: entry.includeNoData,
    extraHolidays: entry.extraHolidays || [],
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
      includeNoData: entry.includeNoData,
      extraHolidays: entry.extraHolidays || [],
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
  lastResult = {
    mode: entry.mode,
    routes: selectedRoutes.map(r => ({ ...r })),
    curRouteMap: curRes.routeDataMap,
    prevRouteMap,
    compareYoY: !!entry.compareYoY,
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
  return document.querySelector('input[name="mode"]:checked').value;
}

function updateModeVisibility() {
  const mode = getSelectedMode();
  document.getElementById("annualOptions").style.display = mode === "annual" ? "flex" : "none";
  document.getElementById("monthlyOptions").style.display = mode === "monthly" ? "flex" : "none";
  document.getElementById("dailyOptions").style.display = mode === "daily" ? "flex" : "none";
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
  const sidebar = document.querySelector(".sidebar");
  if (!sidebar) return;
  sidebar.classList.toggle("is-busy", disabled);
  sidebar.inert = disabled;
}

function setProgress(cur, total) {
  const wrap = document.getElementById("progressWrap");
  wrap.style.display = "flex";
  const ratio = Math.min(cur / Math.max(total, 1), 1);
  const pct = Math.round(ratio * 100);
  document.getElementById("progressFill").style.width = `${pct}%`;
  document.getElementById("progressText").textContent = `${cur} / ${total} (${pct}%)`;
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

  const monthSel = document.getElementById("monthlyMonth");
  for (let m = 1; m <= 12; m++) {
    const opt = document.createElement("option");
    opt.value = String(m);
    opt.textContent = String(m);
    if (m === defaultMonthlyMonth) opt.selected = true;
    monthSel.appendChild(opt);
  }
  const monthlyYearEl = document.getElementById("monthlyYear");
  if (defaultMonthlyYear > Number(monthlyYearEl.max || 2030)) {
    monthlyYearEl.max = String(defaultMonthlyYear);
  }
  monthlyYearEl.value = String(defaultMonthlyYear);
  document.getElementById("monthlyDays").value = String(
    getDefaultDays("monthly", defaultMonthlyYear, defaultMonthlyMonth)
  );

  const annualYearEl = document.getElementById("annualYear");
  if (defaultAnnualYear > Number(annualYearEl.max || 2030)) {
    annualYearEl.max = String(defaultAnnualYear);
  }
  annualYearEl.value = String(defaultAnnualYear);
  document.getElementById("annualDays").value = String(
    getDefaultDays("annual", defaultAnnualYear)
  );

  buildRegionAccordions(document.getElementById("regionTabCurr"), CURRENT_REGIONS);
  buildRegionAccordions(document.getElementById("regionTabPast"), PAST_REGIONS);

  document.getElementById("annualYear").addEventListener("change", e => {
    const y = Number(e.target.value) || 2025;
    document.getElementById("annualDays").value = getDefaultDays("annual", y);
  });
  const syncMonthlyDays = () => {
    const y = Number(document.getElementById("monthlyYear").value) || 2026;
    const m = Number(document.getElementById("monthlyMonth").value) || 10;
    document.getElementById("monthlyDays").value = getDefaultDays("monthly", y, m);
  };
  document.getElementById("monthlyYear").addEventListener("change", syncMonthlyDays);
  document.getElementById("monthlyMonth").addEventListener("change", syncMonthlyDays);

  const recalcDays = modeTarget => e => {
    const val = Number(e.target.value);
    if (lastResult && lastResult.mode === modeTarget && Number.isFinite(val) && val > 0) {
      for (const entry of lastResult.curRouteMap.values()) {
        entry.meta.calcDays = val;
      }
      renderResultTable();
    }
  };
  document.getElementById("annualDays").addEventListener("input", recalcDays("annual"));
  document.getElementById("annualDays").addEventListener("change", recalcDays("annual"));
  document.getElementById("monthlyDays").addEventListener("input", recalcDays("monthly"));
  document.getElementById("monthlyDays").addEventListener("change", recalcDays("monthly"));

  document.getElementById("sggInput").addEventListener("input", updateRouteRegionButtonBadge);
  document.getElementById("sggInput").addEventListener("change", updateRouteRegionButtonBadge);
  document.getElementById("autoAssignRegion").addEventListener("change", syncAutoRegionUI);
  syncAutoRegionUI();

  document.querySelectorAll('input[name="mode"]').forEach(el => {
    el.addEventListener("change", updateModeVisibility);
  });
  updateModeVisibility();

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
  };
  document.getElementById("useOwnKey").addEventListener("change", syncOwnKeyUI);
  document.getElementById("apiKeyInput").addEventListener("input", renderTraffic);
  syncOwnKeyUI();

  // Modals open/close
  document.getElementById("openRouteBtn").addEventListener("click", () => {
    dialogRoutes = selectedRoutes.map(r => ({ ...r }));
    updateRouteModalUI();
    document.getElementById("routeModal").classList.add("open");
    document.getElementById("routeSearchInput").focus();
  });

  document.getElementById("openRegionBtn").addEventListener("click", () => {
    regionModalTargetRouteId = null;
    document.getElementById("regionModalTitle").textContent = "지역코드 목록";
    dialogCodes = parseCodes(document.getElementById("sggInput").value);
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
    dialogRouteRegionDraft = cloneOverridesMap(routeRegionOverrides);
    renderRouteRegionModal();
    document.getElementById("routeRegionModal").classList.add("open");
  });

  document.getElementById("routeRegionResetAllBtn").addEventListener("click", () => {
    dialogRouteRegionDraft = new Map();
    renderRouteRegionModal();
  });

  document.getElementById("routeRegionApplyBtn").addEventListener("click", () => {
    routeRegionOverrides = cloneOverridesMap(dialogRouteRegionDraft);
    syncAutoRegionUI();
    document.getElementById("routeRegionModal").classList.remove("open");
  });

  document.getElementById("historyBtn").addEventListener("click", () => {
    renderHistoryModal();
    document.getElementById("historyModal").classList.add("open");
  });
  document.getElementById("historyClearBtn").addEventListener("click", () => {
    saveHistoryList([]);
    renderHistoryModal();
  });

  document.querySelectorAll(".modal-close").forEach(btn => {
    btn.addEventListener("click", () => {
      document.getElementById(btn.dataset.close).classList.remove("open");
    });
  });
  document.querySelectorAll(".modal-backdrop").forEach(bg => {
    bg.addEventListener("click", e => {
      if (e.target === bg) bg.classList.remove("open");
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
    dialogRoutes = [];
    updateRouteModalUI();
  });
  document.getElementById("routeApplyBtn").addEventListener("click", () => {
    selectedRoutes = dialogRoutes.map(r => ({ ...r }));
    renderSelectedRoutes();
    document.getElementById("routeModal").classList.remove("open");
  });

  // Region modal actions
  document.getElementById("regionSearchInput").addEventListener("input", e => {
    renderRegionSearch(e.target.value);
  });
  document.getElementById("regionClearBtn").addEventListener("click", () => {
    dialogCodes = [];
    updateRegionModalUI();
  });
  document.getElementById("regionApplyBtn").addEventListener("click", () => {
    if (regionModalTargetRouteId) {
      const manualBase = parseCodes(document.getElementById("sggInput").value);
      const baseSet = new Set(getBaseSggListForRoute(regionModalTargetRouteId, manualBase, isAutoAssignRegion()));
      const targetOv = ensureDraftOverride(regionModalTargetRouteId);
      const added = [];
      for (const c of dialogCodes) {
        if (baseSet.has(c)) {
          targetOv.remove = targetOv.remove.filter(x => x !== c);
        } else if (!added.includes(c)) {
          added.push(c);
        }
      }
      targetOv.add = added;
      regionModalTargetRouteId = null;
      document.getElementById("regionModal").classList.remove("open");
      renderRouteRegionModal();
    } else {
      document.getElementById("sggInput").value = dialogCodes.join(" ");
      updateRouteRegionButtonBadge();
      document.getElementById("regionModal").classList.remove("open");
    }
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
  document.getElementById("toggleUserType").addEventListener("change", renderResultTable);
  document.getElementById("toggleTimeZone").addEventListener("change", renderResultTable);
  document.getElementById("togglePerVehicle").addEventListener("change", renderResultTable);
  document.getElementById("togglePerTrip").addEventListener("change", renderResultTable);
  document.getElementById("togglePercent").addEventListener("change", renderResultTable);
  document.getElementById("downloadBtn").addEventListener("click", downloadExcel);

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

  // Run query
  document.getElementById("runBtn").addEventListener("click", async () => {
    if (isRunning) return;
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
    const baseSggList = parseCodes(document.getElementById("sggInput").value);
    const overridesSnapshot = cloneOverridesMap(routeRegionOverrides);
    const compareYoY = document.getElementById("compareYoY").checked;

    if ((isUsingOwnKey() && !serviceKey.trim()) || !routesToQuery.length) return;

    const totalSggPerDay = routesToQuery.reduce(
      (sum, r) => sum + getEffectiveSggListForRoute(r.id, baseSggList, overridesSnapshot, useAutoRegion).length,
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
    let daysCount = 1;

    if (mode === "annual") {
      year = Number(document.getElementById("annualYear").value);
      divisorDays = Number(document.getElementById("annualDays").value);
    } else if (mode === "monthly") {
      year = Number(document.getElementById("monthlyYear").value);
      month = Number(document.getElementById("monthlyMonth").value);
      divisorDays = Number(document.getElementById("monthlyDays").value);
    } else {
      startStr = document.getElementById("startDate").value;
      endStr = document.getElementById("endDate").value;
      const dates = generateDates(startStr, endStr);
      if (!startStr || !endStr || dates.length === 0) return;
      daysCount = dates.length;
      includeNoData = document.getElementById("includeNoData").checked;
      extraHolidays = parseCodes(document.getElementById("extraHolidays").value);
    }

    isRunning = true;
    const runBtn = document.getElementById("runBtn");
    runBtn.disabled = true;
    setSidebarDisabled(true);

    const totalSteps = totalSggPerDay * daysCount * (compareYoY ? 2 : 1);
    let completedSteps = 0;
    const onStep = () => {
      completedSteps++;
      setProgress(completedSteps, totalSteps);
    };
    setProgress(0, totalSteps);

    try {
      const curRes = await fetchPeriodForRoutes({
        mode, serviceKey, routes: routesToQuery, baseSggList, overridesMap: overridesSnapshot,
        useAutoRegion,
        year, month, divisorDays, startStr, endStr, includeNoData, extraHolidays,
        onStep,
      });

      let prevRouteMap = null;
      let prevFailedCount = 0;
      if (compareYoY) {
        const prevArgs = buildPrevPeriodArgs({ mode, year, month, startStr, endStr });
        const prevRes = await fetchPeriodForRoutes({
          ...prevArgs,
          serviceKey,
          routes: routesToQuery,
          baseSggList,
          overridesMap: overridesSnapshot,
          useAutoRegion,
          includeNoData,
          extraHolidays,
          onStep,
        });
        prevRouteMap = prevRes.routeDataMap;
        prevFailedCount = prevRes.failedCount;
      }

      pruneAtomicCacheIfNeeded();

      document.getElementById("progressFill").style.width = "100%";
      document.getElementById("progressText").textContent = "100%";

      const totalItems = [...curRes.routeDataMap.values()].reduce((acc, v) => acc + v.rawItems.length, 0);

      collapsedRoutes = new Set();
      lastResult = {
        mode,
        routes: routesToQuery,
        curRouteMap: curRes.routeDataMap,
        prevRouteMap,
        compareYoY,
        filename: buildResultFilename(routesToQuery, curRes.periodTag),
      };
      renderResultTable();

      if (totalItems > 0) {
        saveHistoryEntry({
          mode,
          routes: routesToQuery,
          useAutoRegion,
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
        });
      }

      const failed = curRes.failedCount + prevFailedCount;
      if (totalItems === 0) {
        if (failed > 0) {
          showError("공공데이터포털 서버 오류로 데이터를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.");
        } else {
          showError("조회된 데이터가 없습니다.");
        }
      } else if (failed > 0) {
        showError(`일부 요청(${failed}건)이 서버 오류로 누락되었습니다. 정상 조회된 데이터는 캐시에 저장되어 다시 조회 시 누락분만 재요청합니다.`);
      }
    } catch (err) {
      if (err instanceof TrafficExceededError) {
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
      runBtn.disabled = false;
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

function getOrCreateAdminBox() {
  let box = document.getElementById("adminStatsBox");
  if (!box) {
    box = document.createElement("div");
    box.id = "adminStatsBox";
    box.className = "traffic-box";
    const sidebar = document.querySelector(".sidebar");
    if (sidebar) sidebar.appendChild(box);
  }
  box.style.display = "block";
  return box;
}

function removeAdminBox() {
  const box = document.getElementById("adminStatsBox");
  if (box) box.remove();
}

function renderAdminStatsBox(data) {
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

  const btnRow = document.createElement("div");
  btnRow.style.cssText = "display:flex;gap:6px;margin-top:8px;";

  const refreshBtn = document.createElement("button");
  refreshBtn.type = "button";
  refreshBtn.className = "btn";
  refreshBtn.style.cssText = "flex:1;padding:4px 8px;font-size:12px;";
  refreshBtn.textContent = "새로고침";
  refreshBtn.addEventListener("click", async () => {
    let pw = "";
    try { pw = localStorage.getItem(ADMIN_PW_STORAGE_KEY) || ""; } catch {}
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
    try { localStorage.removeItem(ADMIN_PW_STORAGE_KEY); } catch {}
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
        try { localStorage.setItem(ADMIN_PW_STORAGE_KEY, pw); } catch {}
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

  const checkAdmin = async () => {
    let savedPw = "";
    try { savedPw = localStorage.getItem(ADMIN_PW_STORAGE_KEY) || ""; } catch {}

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
          try { localStorage.removeItem(ADMIN_PW_STORAGE_KEY); } catch {}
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
