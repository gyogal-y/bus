const URLS = {
  annual: "https://apis.data.go.kr/1613000/RoutebyStopTripVolume/getAnnualRoutebyStopTripVolume",
  monthly: "https://apis.data.go.kr/1613000/RoutebyStopTripVolume/getMonthlyRoutebyStopTripVolume",
  daily: "https://apis.data.go.kr/1613000/RoutebyStopTripVolume/getDailyRoutebyStopTripVolume",
};

const PROXY_BASE_URL = "https://bus-api-proxy.gyogael.workers.dev";
const TURNSTILE_SITE_KEY = "0x4AAAAAAHCgzjRQkl5MGszv";

const NUM_OF_ROWS = 1000;
const MAX_DAILY_RANGE = 31;
const OWN_KEY_TRAFFIC_LIMIT = 1000;
const BROWSER_CACHE_NAME = "bus-viewer-cache-v1";
const BROWSER_CACHE_TTL_MS = 60 * 60 * 1000; // 1시간
const BROWSER_CACHE_MAX_ENTRIES = 20;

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
let dialogCodes = [];
let lastResult = null;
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
  const tokens = rawText.trim().split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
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

// --- Browser 1-Hour Result Cache (Cache API, 키/토큰 미포함) ---
function buildBrowserCacheUrl(mode, rteId, sggList, periodKey) {
  const sortedSgg = [...sggList].map(String).sort().join(",");
  const params = new URLSearchParams({
    rte: String(rteId),
    sgg: sortedSgg,
    p: String(periodKey),
  });
  return `https://bus-viewer.local/cache/${mode}?${params.toString()}`;
}

async function readBrowserCache(cacheUrl) {
  if (typeof window === "undefined" || !("caches" in window)) return null;
  try {
    const cache = await caches.open(BROWSER_CACHE_NAME);
    const res = await cache.match(cacheUrl);
    if (!res) return null;
    const payload = await res.json();
    if (
      !payload ||
      typeof payload.cachedAt !== "number" ||
      !Array.isArray(payload.rawItems)
    ) {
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

async function writeBrowserCache(cacheUrl, rawItems, extra = {}) {
  if (typeof window === "undefined" || !("caches" in window)) return;
  try {
    const cache = await caches.open(BROWSER_CACHE_NAME);
    const payload = {
      cachedAt: Date.now(),
      rawItems,
      ...extra,
    };
    const res = new Response(JSON.stringify(payload), {
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
    await cache.put(cacheUrl, res);

    // 만료 항목 및 최대 보관 개수(20건) 정리
    const keys = await cache.keys();
    if (keys.length > BROWSER_CACHE_MAX_ENTRIES) {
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
    }
  } catch {}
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
    const [stations, routes] = await Promise.all([
      fetchGzipCsv("station.csv.gz").catch(() => []),
      fetchGzipCsv("route.csv.gz").catch(() => []),
    ]);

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
      document.getElementById("openRouteBtn").disabled = false;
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

async function fetchAnnualOrMonthly({ mode, serviceKey, year, month, sggList, rteId, divisorDays, onProgress }) {
  const url = URLS[mode];
  const dateParamName = mode === "annual" ? "opr_yr" : "opr_ym";
  const dateVal = mode === "annual" ? String(year) : `${year}${String(month).padStart(2, "0")}`;
  const defaultDays = getDefaultDays(mode, year, month);
  const calcDays = divisorDays > 0 ? divisorDays : defaultDays;

  // 1시간 브라우저 캐시 확인
  const cacheUrl = buildBrowserCacheUrl(mode, rteId, sggList, dateVal);
  const cached = await readBrowserCache(cacheUrl);
  if (cached) {
    onProgress(1, 1);
    return { rawItems: cached.rawItems, meta: { dateVal, calcDays }, failedCount: 0 };
  }

  await ensureProxySession();

  const rawItems = [];
  let failedCount = 0;
  const totalTasks = sggList.length;

  for (let idx = 0; idx < totalTasks; idx++) {
    const sggCd = String(sggList[idx]);
    const ctpvCd = sggCd.slice(0, 2);
    const first = await fetchPage({
      url, serviceKey, dateParamName, dateValue: dateVal, ctpvCd, sggCd, rteId, pageNo: 1,
      mode, timeoutMs: 90000,
    });

    if (!first) {
      failedCount++;
    } else {
      const body = first.Response.body || {};
      const totalCount = Number(body.totalCount || 0);
      const numOfRows = Number(body.numOfRows || NUM_OF_ROWS);
      if (totalCount > 0) {
        const allPages = [extractItems(body)];
        const totalPages = Math.ceil(totalCount / numOfRows);
        for (let p = 2; p <= totalPages; p++) {
          const pageData = await fetchPage({
            url, serviceKey, dateParamName, dateValue: dateVal, ctpvCd, sggCd, rteId, pageNo: p,
            mode, timeoutMs: 90000,
          });
          if (pageData) allPages.push(extractItems(pageData.Response.body || {}));
          else failedCount++;
        }
        for (const items of allPages) {
          for (const item of items) {
            const enriched = { ...item };
            enriched.sttn_nm = resolveStationName(item.sttn_nm, sggCd, ctpvCd, item.sttn_id);
            rawItems.push(enriched);
          }
        }
      }
    }
    onProgress(idx + 1, totalTasks);
  }

  if (rawItems.length > 0 && failedCount === 0) {
    await writeBrowserCache(cacheUrl, rawItems);
  }

  return { rawItems, meta: { dateVal, calcDays }, failedCount };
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

async function fetchDaily({ serviceKey, startStr, endStr, sggList, rteId, includeNoData, extraHolidays, onProgress }) {
  const dates = generateDates(startStr, endStr);

  // 1시간 브라우저 캐시 확인 (공휴일 추가/데이터 없는 날짜 포함 옵션은 캐시 데이터로 즉시 재계산)
  const cacheUrl = buildBrowserCacheUrl("daily", rteId, sggList, `${startStr}_${endStr}`);
  const cached = await readBrowserCache(cacheUrl);
  if (cached) {
    onProgress(1, 1);
    const validSet = new Set(Array.isArray(cached.validDates) ? cached.validDates : []);
    const computed = applyDailyDayTypes(cached.rawItems, dates, validSet, includeNoData, extraHolidays);
    return { rawItems: computed.rawItems, meta: { calcDayCounts: computed.calcDayCounts }, failedCount: 0 };
  }

  await ensureProxySession();

  const rawItems = [];
  const validDates = new Set();
  let failedCount = 0;
  const totalSteps = dates.length * sggList.length;
  let completed = 0;

  for (const { ymd } of dates) {
    let hasData = false;

    for (const sggRaw of sggList) {
      const sggCd = String(sggRaw);
      const ctpvCd = sggCd.slice(0, 2);
      const first = await fetchPage({
        url: URLS.daily, serviceKey, dateParamName: "opr_ymd", dateValue: ymd,
        ctpvCd, sggCd, rteId, pageNo: 1, mode: "daily", timeoutMs: 45000,
      });

      if (!first) {
        failedCount++;
      } else {
        const body = first.Response.body || {};
        const totalCount = Number(body.totalCount || 0);
        const numOfRows = Number(body.numOfRows || NUM_OF_ROWS);
        if (totalCount > 0) {
          const allPages = [extractItems(body)];
          const totalPages = Math.ceil(totalCount / numOfRows);
          for (let p = 2; p <= totalPages; p++) {
            const pageData = await fetchPage({
              url: URLS.daily, serviceKey, dateParamName: "opr_ymd", dateValue: ymd,
              ctpvCd, sggCd, rteId, pageNo: p, mode: "daily", timeoutMs: 45000,
            });
            if (pageData) allPages.push(extractItems(pageData.Response.body || {}));
            else failedCount++;
          }
          for (const items of allPages) {
            if (items.length > 0) hasData = true;
            for (const item of items) {
              const enriched = { ...item };
              enriched.sttn_nm = resolveStationName(item.sttn_nm, sggCd, ctpvCd, item.sttn_id);
              enriched._ymd = ymd;
              rawItems.push(enriched);
            }
          }
        }
      }
      completed++;
      onProgress(completed, totalSteps);
    }
    if (hasData) validDates.add(ymd);
  }

  if (rawItems.length > 0 && failedCount === 0) {
    await writeBrowserCache(cacheUrl, rawItems, { validDates: [...validDates] });
  }

  const computed = applyDailyDayTypes(rawItems, dates, validDates, includeNoData, extraHolidays);
  return { rawItems: computed.rawItems, meta: { calcDayCounts: computed.calcDayCounts }, failedCount };
}

// --- Aggregation & Pivot ---
function buildViewData(rawItems, mode, meta, useUserType, useTimeZone) {
  if (!rawItems.length) return { columns: [], numericCols: [], rows: [] };

  const nmMap = new Map();
  const groupMap = new Map();
  const utOrderMap = new Map();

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
  }

  const sortedGroups = [...groupMap.values()].sort((a, b) => {
    if (a.seq !== b.seq) return a.seq - b.seq;
    if (a.sttnId !== b.sttnId) return a.sttnId.localeCompare(b.sttnId);
    if (useUserType) {
      if (a.utCd !== b.utCd) return a.utCd.localeCompare(b.utCd);
      return a.utNm.localeCompare(b.utNm);
    }
    return 0;
  });

  const idCols = ["정류장 코드", "정류장 순번", "정류장 명칭"];
  if (useUserType) idCols.push("이용자 유형");

  const numericCols = [];
  if (mode === "annual" || mode === "monthly") {
    numericCols.push("일평균 승차", "일평균 하차", "승차", "하차");
  } else {
    numericCols.push("전체 승차", "전체 하차", "평일 승차", "평일 하차", "토 승차", "토 하차", "공 승차", "공 하차");
  }
  if (useTimeZone) {
    for (const tz of TIME_ZONES) numericCols.push(`${tz}시 승차`, `${tz}시 하차`);
  }

  const columns = [...idCols, ...numericCols];
  const rows = [];

  for (const g of sortedGroups) {
    const r = {
      "정류장 코드": g.sttnId,
      "정류장 순번": g.seq,
      "정류장 명칭": nmMap.get(`${g.seq}|${g.sttnId}`) || "",
      _isTotal: false,
    };
    if (useUserType) r["이용자 유형"] = g.utNm;

    if (mode === "annual" || mode === "monthly") {
      const div = meta.calcDays || 1;
      r["일평균 승차"] = g.ride / div;
      r["일평균 하차"] = g.goff / div;
      r["승차"] = g.ride;
      r["하차"] = g.goff;
    } else {
      const c = meta.calcDayCounts;
      r["전체 승차"] = c.all > 0 ? g.ride / c.all : 0;
      r["전체 하차"] = c.all > 0 ? g.goff / c.all : 0;
      r["평일 승차"] = c.weekday > 0 ? g.weekday.ride / c.weekday : 0;
      r["평일 하차"] = c.weekday > 0 ? g.weekday.goff / c.weekday : 0;
      r["토 승차"] = c.sat > 0 ? g.sat.ride / c.sat : 0;
      r["토 하차"] = c.sat > 0 ? g.sat.goff / c.sat : 0;
      r["공 승차"] = c.holiday > 0 ? g.holiday.ride / c.holiday : 0;
      r["공 하차"] = c.holiday > 0 ? g.holiday.goff / c.holiday : 0;
    }

    if (useTimeZone) {
      const tzDiv = mode === "daily" ? (meta.calcDayCounts.all || 0) : 1;
      for (const tz of TIME_ZONES) {
        r[`${tz}시 승차`] = tzDiv > 0 ? (g.tzRide[tz] || 0) / tzDiv : 0;
        r[`${tz}시 하차`] = tzDiv > 0 ? (g.tzGoff[tz] || 0) / tzDiv : 0;
      }
    }
    rows.push(r);
  }

  // Total rows
  const overall = {
    "정류장 코드": "",
    "정류장 순번": null,
    "정류장 명칭": "총합",
    _isTotal: true,
  };
  if (useUserType) overall["이용자 유형"] = "전체";
  for (const col of numericCols) {
    overall[col] = rows.reduce((acc, row) => acc + (row[col] || 0), 0);
  }
  rows.push(overall);

  if (useUserType) {
    const utOrder = [...utOrderMap.entries()]
      .sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]))
      .map(e => e[0]);
    for (const utNm of utOrder) {
      const subRows = rows.filter(r => !r._isTotal && r["이용자 유형"] === utNm);
      const utRow = {
        "정류장 코드": "",
        "정류장 순번": null,
        "정류장 명칭": "총합",
        "이용자 유형": utNm,
        _isTotal: true,
      };
      for (const col of numericCols) {
        utRow[col] = subRows.reduce((acc, row) => acc + (row[col] || 0), 0);
      }
      rows.push(utRow);
    }
  }

  return { columns, numericCols, rows };
}

function getGroupKey(row) {
  const seq = row["정류장 순번"] === null || row["정류장 순번"] === undefined ? "" : String(row["정류장 순번"]);
  return `${row["정류장 코드"]}|${seq}|${row["정류장 명칭"]}`;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderResultTable() {
  if (!lastResult) return;
  const useUserType = document.getElementById("toggleUserType").checked;
  const useTimeZone = document.getElementById("toggleTimeZone").checked;
  const { columns, numericCols, rows } = buildViewData(
    lastResult.rawItems, lastResult.mode, lastResult.meta, useUserType, useTimeZone
  );
  lastResult.currentView = { columns, numericCols, rows, useUserType };

  const table = document.getElementById("resultTable");
  if (!rows.length) {
    document.getElementById("toolbar").style.display = "none";
    document.getElementById("tableWrap").style.display = "none";
    return;
  }

  const mergeCols = new Set(["정류장 코드", "정류장 순번", "정류장 명칭"]);
  const numSet = new Set(numericCols);

  const spanMap = new Map();
  if (useUserType) {
    let i = 0;
    while (i < rows.length) {
      const k = getGroupKey(rows[i]);
      let j = i + 1;
      while (j < rows.length && getGroupKey(rows[j]) === k) j++;
      spanMap.set(i, j - i);
      for (let m = i + 1; m < j; m++) spanMap.set(m, 0);
      i = j;
    }
  }

  let html = "<thead><tr>" + columns.map(c => `<th>${escapeHtml(c)}</th>`).join("") + "</tr></thead><tbody>";
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    html += `<tr${r._isTotal ? ' class="total-row"' : ""}>`;
    for (const col of columns) {
      if (useUserType && mergeCols.has(col)) {
        const span = spanMap.get(i);
        if (span === 0) continue;
        const val = r[col] === null || r[col] === undefined ? "" : String(r[col]);
        const cls = col === "정류장 순번" ? "ctr" : "txt";
        html += `<td class="${cls}"${span > 1 ? ` rowspan="${span}"` : ""}>${escapeHtml(val)}</td>`;
      } else if (numSet.has(col)) {
        const num = Number(r[col] || 0);
        html += `<td class="num">${Math.round(num).toLocaleString("ko-KR")}</td>`;
      } else {
        const val = r[col] === null || r[col] === undefined ? "" : String(r[col]);
        const cls = col === "정류장 순번" ? "ctr" : "txt";
        html += `<td class="${cls}">${escapeHtml(val)}</td>`;
      }
    }
    html += "</tr>";
  }
  html += "</tbody>";
  table.innerHTML = html;
  document.getElementById("toolbar").style.display = "flex";
  document.getElementById("tableWrap").style.display = "block";
}

// --- Excel Download (ExcelJS + 수식 인젝션 방어) ---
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
  const { columns, numericCols, rows, useUserType } = lastResult.currentView;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("집계결과");

  ws.addRow(columns);
  const colIndexMap = {};
  columns.forEach((c, idx) => { colIndexMap[c] = idx + 1; });

  for (const r of rows) {
    const rowVals = columns.map(c => safeExcelCell(r[c]));
    const added = ws.addRow(rowVals);
    for (const col of numericCols) {
      const cell = added.getCell(colIndexMap[col]);
      if (typeof cell.value === "number") {
        cell.numFmt = "#,##0";
      }
    }
  }

  if (useUserType && rows.length > 1) {
    let i = 0;
    while (i < rows.length) {
      const k = getGroupKey(rows[i]);
      let j = i + 1;
      while (j < rows.length && getGroupKey(rows[j]) === k) j++;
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

  if (lastResult.rawItems.length > 0) {
    const rawWs = wb.addWorksheet("원본데이터");
    const rawCols = Object.keys(lastResult.rawItems[0]).filter(k => k !== "_day_type" && k !== "_ymd");
    rawWs.addRow(rawCols);
    for (const item of lastResult.rawItems) {
      rawWs.addRow(rawCols.map(k => safeExcelCell(item[k])));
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

// --- Route Search Modal ---
function renderRouteSearch(keyword) {
  const tbody = document.getElementById("routeResultBody");
  const tokens = keyword.trim().split(/\s+/).filter(Boolean).map(t => t.toLowerCase());
  if (!tokens.length) {
    tbody.innerHTML = "";
    return;
  }

  const scored = [];
  for (const r of routeList) {
    const no = (r["노선번호"] || "").toLowerCase();
    const nm = (r["노선명"] || "").toLowerCase();
    const tp = (r["교통수단 상세구분명"] || "").toLowerCase();
    let mc = 0;
    let eb = 0;
    for (const t of tokens) {
      if (no.includes(t) || nm.includes(t) || tp.includes(t)) mc++;
      if (no === t) eb++;
    }
    if (mc > 0) scored.push({ r, mc, eb });
  }

  scored.sort((a, b) => b.mc - a.mc || b.eb - a.eb);
  const top = scored.slice(0, 200);

  tbody.innerHTML = top.map(({ r }) => `
    <tr data-id="${escapeHtml(r["노선아이디"])}" data-no="${escapeHtml(r["노선번호"])}" data-nm="${escapeHtml(r["노선명"])}">
      <td>${escapeHtml(r["노선아이디"])}</td>
      <td>${escapeHtml(r["노선번호"])}</td>
      <td>${escapeHtml(r["노선명"])}</td>
      <td>${escapeHtml(r["교통수단 상세구분명"])}</td>
      <td>${escapeHtml(r["기점 정류장 명"])}</td>
      <td>${escapeHtml(r["종점 정류장 명"])}</td>
    </tr>
  `).join("");
}

// --- Region Picker Modal ---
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
  const q = query.trim();
  if (!q) {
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
        if (sido.includes(q) || name.includes(q) || code.includes(q)) {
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
          if (++count >= 60) break;
        }
      }
      if (count >= 60) break;
    }
    if (count >= 60) break;
  }
  box.appendChild(grid);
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

function setProgress(cur, total) {
  const wrap = document.getElementById("progressWrap");
  wrap.style.display = "flex";
  const ratio = Math.min(cur / Math.max(total, 1), 1);
  const pct = Math.round(ratio * 100);
  document.getElementById("progressFill").style.width = `${pct}%`;
  document.getElementById("progressText").textContent = `${cur} / ${total} (${pct}%)`;
}

document.addEventListener("DOMContentLoaded", () => {
  // Default daily / monthly / annual dates (KST 09:00 update 기준 26일 전)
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

  // Populate month select & apply default year/month/days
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

  // Build region accordions
  buildRegionAccordions(document.getElementById("regionTabCurr"), CURRENT_REGIONS);
  buildRegionAccordions(document.getElementById("regionTabPast"), PAST_REGIONS);

  // Sync default divisor days on year/month change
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

  // 연도별/월별 기준 일수 변경 시 API 재호출 없이 즉시 일평균 재계산
  const recalcAnnualDays = e => {
    const val = Number(e.target.value);
    if (lastResult && lastResult.mode === "annual" && Number.isFinite(val) && val > 0) {
      lastResult.meta.calcDays = val;
      renderResultTable();
    }
  };
  const recalcMonthlyDays = e => {
    const val = Number(e.target.value);
    if (lastResult && lastResult.mode === "monthly" && Number.isFinite(val) && val > 0) {
      lastResult.meta.calcDays = val;
      renderResultTable();
    }
  };
  document.getElementById("annualDays").addEventListener("input", recalcAnnualDays);
  document.getElementById("annualDays").addEventListener("change", recalcAnnualDays);
  document.getElementById("monthlyDays").addEventListener("input", recalcMonthlyDays);
  document.getElementById("monthlyDays").addEventListener("change", recalcMonthlyDays);

  // Mode toggle
  document.querySelectorAll('input[name="mode"]').forEach(el => {
    el.addEventListener("change", updateModeVisibility);
  });
  updateModeVisibility();

  // Password show/hide & traffic refresh on API key input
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

  // Modal open/close
  document.getElementById("openRouteBtn").addEventListener("click", () => {
    document.getElementById("routeModal").classList.add("open");
    document.getElementById("routeSearchInput").focus();
  });
  document.getElementById("openRegionBtn").addEventListener("click", () => {
    dialogCodes = parseCodes(document.getElementById("sggInput").value);
    document.getElementById("regionSearchInput").value = "";
    renderRegionSearch("");
    document.getElementById("regionModal").classList.add("open");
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

  // Route search & row click
  document.getElementById("routeSearchInput").addEventListener("input", e => {
    renderRouteSearch(e.target.value);
  });
  document.getElementById("routeResultBody").addEventListener("click", e => {
    const tr = e.target.closest("tr");
    if (!tr || !tr.dataset.id) return;
    const label = [tr.dataset.id, tr.dataset.no, tr.dataset.nm]
      .map(v => (v || "").trim())
      .filter(Boolean)
      .join(" ");
    document.getElementById("routeIdInput").value = label;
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
    document.getElementById("sggInput").value = dialogCodes.join(" ");
    document.getElementById("regionModal").classList.remove("open");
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

  // View toggles & download
  document.getElementById("toggleUserType").addEventListener("change", renderResultTable);
  document.getElementById("toggleTimeZone").addEventListener("change", renderResultTable);
  document.getElementById("downloadBtn").addEventListener("click", downloadExcel);

  // Run query
  document.getElementById("runBtn").addEventListener("click", async () => {
    if (isRunning) return;
    showError("");

    const serviceKey = document.getElementById("apiKeyInput").value;
    const mode = getSelectedMode();
    const rteId = document.getElementById("routeIdInput").value.trim().split(/\s+/)[0] || "";
    const sggList = parseCodes(document.getElementById("sggInput").value);

    if ((isUsingOwnKey() && !serviceKey.trim()) || !rteId || !sggList.length) return;

    let startStr = "";
    let endStr = "";
    if (mode === "daily") {
      startStr = document.getElementById("startDate").value;
      endStr = document.getElementById("endDate").value;
      if (!startStr || !endStr || generateDates(startStr, endStr).length === 0) return;
    }

    isRunning = true;
    const runBtn = document.getElementById("runBtn");
    runBtn.disabled = true;
    setProgress(0, 1);

    try {
      let result;
      let fileTag;
      if (mode === "annual") {
        const year = Number(document.getElementById("annualYear").value);
        const divisorDays = Number(document.getElementById("annualDays").value);
        result = await fetchAnnualOrMonthly({
          mode, serviceKey, year, month: null, sggList, rteId, divisorDays, onProgress: setProgress,
        });
        fileTag = `${rteId}_${result.meta.dateVal}`;
      } else if (mode === "monthly") {
        const year = Number(document.getElementById("monthlyYear").value);
        const month = Number(document.getElementById("monthlyMonth").value);
        const divisorDays = Number(document.getElementById("monthlyDays").value);
        result = await fetchAnnualOrMonthly({
          mode, serviceKey, year, month, sggList, rteId, divisorDays, onProgress: setProgress,
        });
        fileTag = `${rteId}_${result.meta.dateVal}`;
      } else {
        const includeNoData = document.getElementById("includeNoData").checked;
        const extraHolidays = parseCodes(document.getElementById("extraHolidays").value);
        result = await fetchDaily({
          serviceKey, startStr, endStr, sggList, rteId, includeNoData, extraHolidays, onProgress: setProgress,
        });
        fileTag = `${rteId}_${startStr.replace(/-/g, "")}_${endStr.replace(/-/g, "")}`;
      }

      document.getElementById("progressFill").style.width = "100%";
      document.getElementById("progressText").textContent = "100%";

      lastResult = {
        mode,
        rawItems: result.rawItems,
        meta: result.meta,
        filename: `${fileTag}.xlsx`,
      };
      renderResultTable();

      const failed = Number(result.failedCount || 0);
      if (result.rawItems.length === 0) {
        if (failed > 0) {
          showError("공공데이터포털 서버 오류로 데이터를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.");
        } else {
          showError("조회된 데이터가 없습니다.");
        }
      } else if (failed > 0) {
        showError(`일부 요청(${failed}건)이 서버 오류로 누락되었습니다.`);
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
