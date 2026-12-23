const URLS = {
  annual: "https://apis.data.go.kr/1613000/RoutebyStopTripVolume/getAnnualRoutebyStopTripVolume",
  monthly: "https://apis.data.go.kr/1613000/RoutebyStopTripVolume/getMonthlyRoutebyStopTripVolume",
  daily: "https://apis.data.go.kr/1613000/RoutebyStopTripVolume/getDailyRoutebyStopTripVolume",
};

const NUM_OF_ROWS = 1000;
const MAX_DAILY_RANGE = 31;
const DAILY_TRAFFIC_LIMIT = 1000;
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

let stationLookup = null;
let routeList = [];
let routeFilterTab = "all";
let dialogCodes = [];
let lastResult = null;
let isRunning = false;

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

// --- Traffic Counter (localStorage, KST midnight reset) ---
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

function getTrafficCount(serviceKey, mode) {
  if (!serviceKey.trim()) return 0;
  const store = loadTrafficStore();
  const kh = simpleHash(normalizeServiceKey(serviceKey));
  return store.counts[`${kh}_${mode}`] || 0;
}

function incrementTraffic(serviceKey, mode) {
  const store = loadTrafficStore();
  const kh = simpleHash(normalizeServiceKey(serviceKey));
  const k = `${kh}_${mode}`;
  store.counts[k] = (store.counts[k] || 0) + 1;
  saveTrafficStore(store);
  renderTraffic();
}

function renderTraffic() {
  const key = document.getElementById("apiKeyInput").value;
  const d = getTrafficCount(key, "daily");
  const m = getTrafficCount(key, "monthly");
  const a = getTrafficCount(key, "annual");
  document.getElementById("trafficBox").innerHTML =
    `<strong>오늘 사용한 트래픽</strong>` +
    `일별 <code>${d}/${DAILY_TRAFFIC_LIMIT}</code> · ` +
    `월별 <code>${m}/${DAILY_TRAFFIC_LIMIT}</code> · ` +
    `연도별 <code>${a}/${DAILY_TRAFFIC_LIMIT}</code>`;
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
  const subwayList = typeof SUBWAY_ROUTES !== "undefined" ? SUBWAY_ROUTES : [];
  routeList = [...subwayList];
  document.getElementById("openRouteBtn").disabled = false;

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
      routeList = [...subwayList, ...routes];
    }
  } catch {}
}

function resolveStationName(rawNm, sggCd, ctpvCd, sttnId) {
  if (rawNm && rawNm.trim()) return rawNm.trim();
  const rawId = String(sttnId ?? "").trim();
  const normId = stripLeadingZeros(rawId);
  const subMap = typeof SUBWAY_STATION_NAMES !== "undefined" ? SUBWAY_STATION_NAMES : null;
  for (const cand of [rawId, normId]) {
    if (!cand) continue;
    if (stationLookup) {
      const found =
        stationLookup.sggMap.get(`${sggCd}|${cand}`) ||
        stationLookup.ctpvMap.get(`${ctpvCd}|${cand}`) ||
        stationLookup.idMap.get(cand);
      if (found) return found;
    }
    if (subMap && subMap[`${ctpvCd}|${cand}`]) {
      return subMap[`${ctpvCd}|${cand}`];
    }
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
  const params = new URLSearchParams({
    serviceKey: normalizeServiceKey(serviceKey),
    pageNo: String(pageNo),
    numOfRows: String(NUM_OF_ROWS),
    [dateParamName]: String(dateValue),
    ctpv_cd: String(ctpvCd),
    sgg_cd: String(sggCd),
    rte_id: String(rteId),
    dataType: "JSON",
  });
  const fullUrl = `${url}?${params.toString()}`;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    incrementTraffic(serviceKey, mode);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(fullUrl, { signal: controller.signal });
      clearTimeout(timer);
      const text = await res.text();
      if (res.status === 429 || isTrafficExceededText(text)) {
        throw new TrafficExceededError();
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = JSON.parse(text);

      if (data && typeof data === "object") {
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
      if (err instanceof TrafficExceededError) throw err;
      if (attempt < maxRetries) {
        await sleep(2000 * attempt);
      } else {
        return null;
      }
    }
  }
  return null;
}

function resolveQueryPlan(rteIdRaw, userSggList) {
  const cleaned = rteIdRaw.trim();
  const normKey = cleaned.split(/[\s,]+/).filter(Boolean).join(",");
  const subwayList = typeof SUBWAY_ROUTES !== "undefined" ? SUBWAY_ROUTES : [];
  const matched = subwayList.find(r => r["노선아이디"] === normKey || r["노선명"] === cleaned);
  const userSggSet = new Set(userSggList.map(String));

  if (matched && Array.isArray(matched.queries)) {
    const tasks = [];
    for (const seg of matched.queries) {
      const includeIds = seg.includeIds ? new Set(seg.includeIds.map(stripLeadingZeros)) : null;
      const excludeIds = seg.excludeIds ? new Set(seg.excludeIds.map(stripLeadingZeros)) : null;
      for (const sgg of seg.sggCodes) {
        if (userSggSet.has(String(sgg))) {
          tasks.push({ rteId: String(seg.rteId), sggCd: String(sgg), includeIds, excludeIds });
        }
      }
    }
    const orderMap = new Map();
    if (Array.isArray(matched.stationOrder)) {
      matched.stationOrder.forEach((id, idx) => orderMap.set(stripLeadingZeros(id), idx + 1));
    }
    return {
      tasks,
      orderMap: orderMap.size > 0 ? orderMap : null,
      orderSize: matched.stationOrder ? matched.stationOrder.length : 0,
      routeLabel: matched["노선명"],
    };
  }

  const rteIds = cleaned.split(/[\s,]+/).filter(Boolean);
  const tasks = [];
  for (const rid of rteIds) {
    for (const sgg of userSggList) {
      tasks.push({ rteId: String(rid), sggCd: String(sgg), includeIds: null, excludeIds: null });
    }
  }
  return { tasks, orderMap: null, orderSize: 0, routeLabel: rteIds.join("_") };
}

function shouldKeepItem(item, task) {
  if (!task.includeIds && !task.excludeIds) return true;
  const nid = stripLeadingZeros(item.sttn_id);
  if (task.includeIds && !task.includeIds.has(nid)) return false;
  if (task.excludeIds && task.excludeIds.has(nid)) return false;
  return true;
}

function assignOrderedSeq(enriched, orderMap, orderSize) {
  if (!orderMap) return;
  const nid = stripLeadingZeros(enriched.sttn_id);
  if (orderMap.has(nid)) {
    enriched._ordered_seq = orderMap.get(nid);
  } else {
    enriched._ordered_seq = orderSize + (Number.parseInt(enriched.sttn_seq, 10) || 9999);
  }
}

async function fetchAnnualOrMonthly({ mode, serviceKey, year, month, tasks, orderMap, orderSize, divisorDays, onProgress }) {
  const url = URLS[mode];
  const dateParamName = mode === "annual" ? "opr_yr" : "opr_ym";
  const dateVal = mode === "annual" ? String(year) : `${year}${String(month).padStart(2, "0")}`;
  const defaultDays = getDefaultDays(mode, year, month);
  const calcDays = divisorDays > 0 ? divisorDays : defaultDays;

  const rawItems = [];
  const totalTasks = tasks.length;

  for (let idx = 0; idx < totalTasks; idx++) {
    const task = tasks[idx];
    const sggCd = task.sggCd;
    const ctpvCd = sggCd.slice(0, 2);
    const rteId = task.rteId;
    const first = await fetchPage({
      url, serviceKey, dateParamName, dateValue: dateVal, ctpvCd, sggCd, rteId, pageNo: 1,
      mode, timeoutMs: 90000,
    });

    if (first) {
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
        }
        for (const items of allPages) {
          for (const item of items) {
            if (!shouldKeepItem(item, task)) continue;
            const enriched = { ...item };
            enriched.sttn_nm = resolveStationName(item.sttn_nm, sggCd, ctpvCd, item.sttn_id);
            assignOrderedSeq(enriched, orderMap, orderSize);
            rawItems.push(enriched);
          }
        }
      }
    }
    onProgress(idx + 1, totalTasks);
  }

  return { rawItems, meta: { dateVal, calcDays } };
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

async function fetchDaily({ serviceKey, startStr, endStr, tasks, orderMap, orderSize, includeNoData, extraHolidays, onProgress }) {
  const dates = generateDates(startStr, endStr);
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

  const rawItems = [];
  const validDates = new Set();
  const totalSteps = dates.length * tasks.length;
  let completed = 0;

  for (const { ymd } of dates) {
    const dayType = dateTypeMap.get(ymd);
    let hasData = false;

    for (const task of tasks) {
      const sggCd = task.sggCd;
      const ctpvCd = sggCd.slice(0, 2);
      const rteId = task.rteId;
      const first = await fetchPage({
        url: URLS.daily, serviceKey, dateParamName: "opr_ymd", dateValue: ymd,
        ctpvCd, sggCd, rteId, pageNo: 1, mode: "daily", timeoutMs: 45000,
      });

      if (first) {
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
          }
          for (const items of allPages) {
            for (const item of items) {
              if (!shouldKeepItem(item, task)) continue;
              hasData = true;
              const enriched = { ...item };
              enriched.sttn_nm = resolveStationName(item.sttn_nm, sggCd, ctpvCd, item.sttn_id);
              enriched._day_type = dayType;
              assignOrderedSeq(enriched, orderMap, orderSize);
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

  let calcDayCounts = dayCounts;
  if (!includeNoData) {
    calcDayCounts = { all: validDates.size, weekday: 0, sat: 0, holiday: 0 };
    for (const d of validDates) calcDayCounts[dateTypeMap.get(d)]++;
  }

  return { rawItems, meta: { calcDayCounts } };
}

// --- Aggregation & Pivot ---
function buildViewData(rawItems, mode, meta, useUserType, useTimeZone) {
  if (!rawItems.length) return { columns: [], numericCols: [], rows: [] };

  const nmMap = new Map();
  const groupMap = new Map();
  const utOrderMap = new Map();

  for (const item of rawItems) {
    const seq = item._ordered_seq !== undefined ? item._ordered_seq : (Number.parseInt(item.sttn_seq, 10) || 0);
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
    .replace(/"/g, "&quot;");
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
    document.getElementById("tableWrap").style.display = "none";
    return;
  }

  const mergeCols = new Set(["정류장 코드", "정류장 순번", "정류장 명칭"]);
  const numSet = new Set(numericCols);

  // Precompute rowspans when useUserType is true
  const spanMap = new Map(); // rowIndex -> rowspan (0 means skip)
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

// --- Excel Download (ExcelJS) ---
function pxToExcelWidth(px) {
  return Math.round(((px - 5) / 8) * 100) / 100;
}

async function downloadExcel() {
  if (!lastResult || !lastResult.currentView || !lastResult.currentView.rows.length) return;
  const { columns, numericCols, rows, useUserType } = lastResult.currentView;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("집계결과");

  ws.addRow(columns);
  const numSet = new Set(numericCols);
  const colIndexMap = {};
  columns.forEach((c, idx) => { colIndexMap[c] = idx + 1; });

  for (const r of rows) {
    const rowVals = columns.map(c => (r[c] === null || r[c] === undefined ? "" : r[c]));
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

  // Raw data sheet
  if (lastResult.rawItems.length > 0) {
    const rawWs = wb.addWorksheet("원본데이터");
    const rawCols = Object.keys(lastResult.rawItems[0]).filter(k => k !== "_day_type" && k !== "_ordered_seq");
    rawWs.addRow(rawCols);
    for (const item of lastResult.rawItems) {
      rawWs.addRow(rawCols.map(k => item[k] ?? ""));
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

  const pool = routeList.filter(r => {
    if (routeFilterTab === "subway") return !!r.isSubway;
    if (routeFilterTab === "bus") return !r.isSubway;
    return true;
  });

  let rows;
  if (!tokens.length) {
    if (routeFilterTab === "subway") {
      rows = pool;
    } else {
      tbody.innerHTML = "";
      return;
    }
  } else {
    const scored = [];
    for (const r of pool) {
      const no = (r["노선번호"] || "").toLowerCase();
      const nm = (r["노선명"] || "").toLowerCase();
      const tp = (r["교통수단 상세구분명"] || "").toLowerCase();
      let mc = 0;
      let eb = 0;
      for (const t of tokens) {
        if (no.includes(t) || nm.includes(t) || tp.includes(t)) mc++;
        if (no === t || nm === t) eb++;
      }
      if (mc > 0) scored.push({ r, mc, eb });
    }
    scored.sort((a, b) => b.mc - a.mc || b.eb - a.eb);
    rows = scored.slice(0, 200).map(x => x.r);
  }

  tbody.innerHTML = rows.map(r => `
    <tr data-id="${escapeHtml(r["노선아이디"])}" data-sgg="${escapeHtml((r.sggCodes || []).join(" "))}">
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
  // Populate month select (default 10월)
  const monthSel = document.getElementById("monthlyMonth");
  for (let m = 1; m <= 12; m++) {
    const opt = document.createElement("option");
    opt.value = String(m);
    opt.textContent = String(m);
    if (m === 10) opt.selected = true;
    monthSel.appendChild(opt);
  }

  // Default daily dates (today - 7 ~ today - 1)
  const now = new Date();
  const fmt = d => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  };
  document.getElementById("startDate").value = fmt(new Date(now.getTime() - 7 * 86400000));
  document.getElementById("endDate").value = fmt(new Date(now.getTime() - 1 * 86400000));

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
  document.getElementById("apiKeyInput").addEventListener("input", renderTraffic);
  renderTraffic();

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

  // Route search, filter tabs & row click
  document.getElementById("routeSearchInput").addEventListener("input", e => {
    renderRouteSearch(e.target.value);
  });
  document.querySelectorAll("#routeFilterTabs .tab-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll("#routeFilterTabs .tab-btn").forEach(b => b.classList.remove("active"));
      btn.classList.add("active");
      routeFilterTab = btn.dataset.routeTab;
      renderRouteSearch(document.getElementById("routeSearchInput").value);
    });
  });
  document.getElementById("routeResultBody").addEventListener("click", e => {
    const tr = e.target.closest("tr");
    if (!tr || !tr.dataset.id) return;
    document.getElementById("routeIdInput").value = tr.dataset.id;
    if (tr.dataset.sgg) {
      document.getElementById("sggInput").value = tr.dataset.sgg;
    }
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
    const rteId = document.getElementById("routeIdInput").value.trim();
    const sggList = parseCodes(document.getElementById("sggInput").value);

    if (!serviceKey.trim() || !rteId || !sggList.length) return;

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

    const plan = resolveQueryPlan(rteId, sggList);
    if (!plan.tasks.length) {
      isRunning = false;
      runBtn.disabled = false;
      return;
    }

    try {
      let result;
      let fileTag;
      if (mode === "annual") {
        const year = Number(document.getElementById("annualYear").value);
        const divisorDays = Number(document.getElementById("annualDays").value);
        result = await fetchAnnualOrMonthly({
          mode, serviceKey, year, month: null, tasks: plan.tasks, orderMap: plan.orderMap, orderSize: plan.orderSize, divisorDays, onProgress: setProgress,
        });
        fileTag = `${plan.routeLabel}_${result.meta.dateVal}`;
      } else if (mode === "monthly") {
        const year = Number(document.getElementById("monthlyYear").value);
        const month = Number(document.getElementById("monthlyMonth").value);
        const divisorDays = Number(document.getElementById("monthlyDays").value);
        result = await fetchAnnualOrMonthly({
          mode, serviceKey, year, month, tasks: plan.tasks, orderMap: plan.orderMap, orderSize: plan.orderSize, divisorDays, onProgress: setProgress,
        });
        fileTag = `${plan.routeLabel}_${result.meta.dateVal}`;
      } else {
        const includeNoData = document.getElementById("includeNoData").checked;
        const extraHolidays = parseCodes(document.getElementById("extraHolidays").value);
        result = await fetchDaily({
          serviceKey, startStr, endStr, tasks: plan.tasks, orderMap: plan.orderMap, orderSize: plan.orderSize, includeNoData, extraHolidays, onProgress: setProgress,
        });
        fileTag = `${plan.routeLabel}_${startStr.replace(/-/g, "")}_${endStr.replace(/-/g, "")}`;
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
    } catch (err) {
      if (err instanceof TrafficExceededError) {
        showError("오늘의 트래픽을 전부 소진하였습니다.");
      }
    } finally {
      isRunning = false;
      runBtn.disabled = false;
    }
  });

  loadReferenceData();
});
