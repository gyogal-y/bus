import calendar
import math
import time
import threading
import concurrent.futures
from datetime import datetime, timedelta
from urllib.parse import unquote

import holidays
import pandas as pd
import requests

URLS = {
    "annual": "https://apis.data.go.kr/1613000/RoutebyStopTripVolume/getAnnualRoutebyStopTripVolume",
    "monthly": "https://apis.data.go.kr/1613000/RoutebyStopTripVolume/getMonthlyRoutebyStopTripVolume",
    "daily": "https://apis.data.go.kr/1613000/RoutebyStopTripVolume/getDailyRoutebyStopTripVolume",
}

NUM_OF_ROWS = 1000
MAX_DAILY_RANGE = 31
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
}


def normalize_service_key(service_key: str) -> str:
    """Encoding/Decoding 키 혼용으로 인한 이중 인코딩 오류를 방지합니다."""
    return unquote(service_key.strip())


def get_default_days(mode: str, year: int, month: int | None = None) -> int:
    """연도별(365/366일) 또는 월별(28~31일) 기본 전체 날짜수를 반환합니다."""
    if mode == "annual":
        return 366 if calendar.isleap(year) else 365
    if mode == "monthly" and month is not None:
        return calendar.monthrange(year, month)[1]
    raise ValueError("올바른 조회 유형과 연/월을 입력하세요.")


def _safe_avg(total: int, days: int) -> float:
    return round(total / days, 2) if days > 0 else 0.0


def _extract_items(body: dict) -> list:
    items_container = body.get("items")
    if not isinstance(items_container, dict):
        return []
    items = items_container.get("item", [])
    if isinstance(items, dict):
        return [items]
    return items if isinstance(items, list) else []


def fetch_page(
    url: str,
    service_key: str,
    date_param_name: str,
    date_value: str,
    ctpv_cd: str,
    sgg_cd: str,
    rte_id: str,
    page_no: int,
    max_retries: int = 5,
    request_lock: threading.Lock | None = None,
):
    params = {
        "serviceKey": normalize_service_key(service_key),
        "pageNo": str(page_no),
        "numOfRows": str(NUM_OF_ROWS),
        date_param_name: str(date_value),
        "ctpv_cd": str(ctpv_cd),
        "sgg_cd": str(sgg_cd),
        "rte_id": str(rte_id),
        "dataType": "JSON",
    }

    for attempt in range(1, max_retries + 1):
        try:
            if request_lock is not None:
                with request_lock:
                    time.sleep(0.15)
            response = requests.get(url, params=params, headers=HEADERS, timeout=30)
            response.raise_for_status()
            data = response.json()

            if isinstance(data, dict):
                error_info = data.get("Error") or data.get("error")
                if isinstance(error_info, dict):
                    err_code = str(error_info.get("code", ""))
                    err_msg = str(error_info.get("message", "")).upper()
                    if err_code == "50" or "NO_DATA" in err_msg or "NODATA" in err_msg:
                        return {"Response": {"body": {"totalCount": 0}}}

                root = data.get("Response") or data.get("response")
                if isinstance(root, dict):
                    body = root.get("body")
                    if isinstance(body, dict):
                        return {"Response": {"body": body}}
                    header = root.get("header") if isinstance(root.get("header"), dict) else {}
                    result_code = str(header.get("resultCode", ""))
                    result_msg = str(header.get("resultMsg", "")).upper()
                    if result_code in ("00", "03") or "NODATA" in result_msg or "NO_DATA" in result_msg:
                        return {"Response": {"body": {"totalCount": 0}}}

            raise ValueError(f"비정상 응답 구조: {str(data)[:200]}")
        except (requests.exceptions.RequestException, ValueError):
            if attempt < max_retries:
                time.sleep(2 * attempt)
            else:
                return None


def fetch_annual_or_monthly(
    mode: str,
    service_key: str,
    year: int,
    sgg_cd_list: list[str],
    rte_id: str,
    month: int | None = None,
    divisor_days: int | None = None,
    progress_callback=None,
):
    """단일 연도 또는 단일 월의 승하차 인원과 일평균을 집계합니다."""
    url = URLS[mode]
    date_param_name = "opr_yr" if mode == "annual" else "opr_ym"
    date_val = str(year) if mode == "annual" else f"{int(year)}{int(month):02d}"

    default_days = get_default_days(mode, int(year), int(month) if month else None)
    calc_days = int(divisor_days) if (divisor_days and int(divisor_days) > 0) else default_days

    agg_data = {}
    raw_items = []
    failed_requests = []
    total_tasks = len(sgg_cd_list)

    for idx, sgg_cd in enumerate(sgg_cd_list, start=1):
        ctpv_cd = str(sgg_cd)[:2]
        first_data = fetch_page(url, service_key, date_param_name, date_val, ctpv_cd, sgg_cd, rte_id, 1)

        if first_data is None:
            failed_requests.append((date_val, sgg_cd, 1))
        else:
            body = first_data.get("Response", {}).get("body", {})
            total_count = int(body.get("totalCount", 0) or 0)
            num_of_rows = int(body.get("numOfRows", NUM_OF_ROWS) or NUM_OF_ROWS)

            if total_count > 0:
                pages_items = [_extract_items(body)]
                total_pages = math.ceil(total_count / num_of_rows)

                for page_no in range(2, total_pages + 1):
                    page_data = fetch_page(
                        url, service_key, date_param_name, date_val, ctpv_cd, sgg_cd, rte_id, page_no
                    )
                    if page_data is None:
                        failed_requests.append((date_val, sgg_cd, page_no))
                        continue
                    pages_items.append(_extract_items(page_data.get("Response", {}).get("body", {})))

                for items in pages_items:
                    raw_items.extend(items)
                    for item in items:
                        seq = int(item["sttn_seq"])
                        sttn_id = str(item["sttn_id"])
                        sttn_nm = str(item.get("sttn_nm") or "").strip()
                        key = (seq, sttn_id)

                        if key not in agg_data:
                            agg_data[key] = {"sttn_nm": sttn_nm, "ride": 0, "goff": 0}
                        elif not agg_data[key]["sttn_nm"] and sttn_nm:
                            agg_data[key]["sttn_nm"] = sttn_nm

                        agg_data[key]["ride"] += int(item["ride_nope"])
                        agg_data[key]["goff"] += int(item["goff_nope"])

        if progress_callback:
            progress_callback(idx, total_tasks, f"[{date_val} | 시군구 {sgg_cd}] 조회 중 ({idx}/{total_tasks})")

    rows = []
    for seq, sttn_id in sorted(agg_data.keys(), key=lambda x: (x[0], x[1])):
        info = agg_data[(seq, sttn_id)]
        ride = info["ride"]
        goff = info["goff"]
        rows.append([
            sttn_id,
            info["sttn_nm"],
            seq,
            _safe_avg(ride, calc_days),
            _safe_avg(goff, calc_days),
            ride,
            goff,
        ])

    columns = [
        "정류장 코드",
        "정류장 명칭",
        "정류장 순번",
        "일평균 승차",
        "일평균 하차",
        "승차",
        "하차",
    ]
    df = pd.DataFrame(rows, columns=columns)
    raw_df = pd.DataFrame(raw_items)
    meta = {
        "date_val": date_val,
        "calc_days": calc_days,
        "default_days": default_days,
        "failed_requests": failed_requests,
    }
    return df, raw_df, meta


def generate_dates(start_date: str, end_date: str) -> list[str]:
    start_dt = datetime.strptime(start_date, "%Y%m%d")
    end_dt = datetime.strptime(end_date, "%Y%m%d")
    if start_dt > end_dt:
        raise ValueError("시작일이 종료일보다 늦을 수 없습니다.")
    day_span = (end_dt - start_dt).days + 1
    if day_span > MAX_DAILY_RANGE:
        raise ValueError(f"일별 조회는 최대 {MAX_DAILY_RANGE}일까지만 가능합니다. (현재 선택: {day_span}일)")
    return [(start_dt + timedelta(days=i)).strftime("%Y%m%d") for i in range(day_span)]


def fetch_daily(
    service_key: str,
    start_date: str,
    end_date: str,
    sgg_cd_list: list[str],
    rte_id: str,
    include_no_data: bool = False,
    extra_holidays: list[str] | None = None,
    max_workers: int = 8,
    progress_callback=None,
):
    """최대 31일 기간의 일별 승하차 인원을 조회해 전체/평일/토/공 일평균을 산출합니다."""
    dates = generate_dates(start_date, end_date)
    years = {int(d[:4]) for d in dates}
    kr_holidays = holidays.KR(years=years)
    extra_set = set(extra_holidays or [])

    day_counts = {"all": len(dates), "weekday": 0, "sat": 0, "holiday": 0}
    date_type_map = {}
    for d in dates:
        dt = datetime.strptime(d, "%Y%m%d")
        if d in extra_set or dt.date() in kr_holidays or dt.weekday() == 6:
            d_type = "holiday"
        elif dt.weekday() == 5:
            d_type = "sat"
        else:
            d_type = "weekday"
        date_type_map[d] = d_type
        day_counts[d_type] += 1

    agg_data = {}
    raw_items = []
    failed_requests = []
    valid_dates = set()

    request_lock = threading.Lock()
    data_lock = threading.Lock()
    total_steps = len(dates) * len(sgg_cd_list)
    completed_steps = 0

    def accumulate_items(items, day_type):
        if not items:
            return 0
        raw_items.extend(items)
        for item in items:
            seq = int(item["sttn_seq"])
            sttn_id = str(item["sttn_id"])
            sttn_nm = str(item.get("sttn_nm") or "").strip()
            ride = int(item["ride_nope"])
            goff = int(item["goff_nope"])

            key = (seq, sttn_id)
            if key not in agg_data:
                agg_data[key] = {
                    "sttn_nm": sttn_nm,
                    "all": {"ride": 0, "goff": 0},
                    "weekday": {"ride": 0, "goff": 0},
                    "sat": {"ride": 0, "goff": 0},
                    "holiday": {"ride": 0, "goff": 0},
                }
            elif not agg_data[key]["sttn_nm"] and sttn_nm:
                agg_data[key]["sttn_nm"] = sttn_nm

            agg_data[key]["all"]["ride"] += ride
            agg_data[key]["all"]["goff"] += goff
            agg_data[key][day_type]["ride"] += ride
            agg_data[key][day_type]["goff"] += goff
        return len(items)

    def process_single_date(opr_ymd):
        nonlocal completed_steps
        day_type = date_type_map[opr_ymd]
        has_data = False

        for sgg_cd in sgg_cd_list:
            ctpv_cd = str(sgg_cd)[:2]
            first_data = fetch_page(
                URLS["daily"], service_key, "opr_ymd", opr_ymd, ctpv_cd, sgg_cd, rte_id, 1,
                request_lock=request_lock,
            )

            if first_data is None:
                with data_lock:
                    failed_requests.append((opr_ymd, sgg_cd, 1))
                    completed_steps += 1
                    cur = completed_steps
                if progress_callback:
                    progress_callback(cur, total_steps, f"[{opr_ymd} | 시군구 {sgg_cd}] 조회 중 ({cur}/{total_steps})")
                continue

            body = first_data.get("Response", {}).get("body", {})
            total_count = int(body.get("totalCount", 0) or 0)
            num_of_rows = int(body.get("numOfRows", NUM_OF_ROWS) or NUM_OF_ROWS)

            if total_count > 0:
                first_items = _extract_items(body)
                with data_lock:
                    if accumulate_items(first_items, day_type) > 0:
                        has_data = True

                total_pages = math.ceil(total_count / num_of_rows)
                for page_no in range(2, total_pages + 1):
                    page_data = fetch_page(
                        URLS["daily"], service_key, "opr_ymd", opr_ymd, ctpv_cd, sgg_cd, rte_id, page_no,
                        request_lock=request_lock,
                    )
                    if page_data is None:
                        with data_lock:
                            failed_requests.append((opr_ymd, sgg_cd, page_no))
                        continue
                    page_items = _extract_items(page_data.get("Response", {}).get("body", {}))
                    with data_lock:
                        if accumulate_items(page_items, day_type) > 0:
                            has_data = True

            with data_lock:
                completed_steps += 1
                cur = completed_steps
            if progress_callback:
                progress_callback(cur, total_steps, f"[{opr_ymd} | 시군구 {sgg_cd}] 조회 중 ({cur}/{total_steps})")

        if has_data:
            with data_lock:
                valid_dates.add(opr_ymd)

    with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as executor:
        futures = [executor.submit(process_single_date, d) for d in dates]
        for future in concurrent.futures.as_completed(futures):
            future.result()

    if include_no_data:
        calc_day_counts = day_counts
    else:
        calc_day_counts = {"all": len(valid_dates), "weekday": 0, "sat": 0, "holiday": 0}
        for d in valid_dates:
            calc_day_counts[date_type_map[d]] += 1

    rows = []
    for seq, sttn_id in sorted(agg_data.keys(), key=lambda x: (x[0], x[1])):
        info = agg_data[(seq, sttn_id)]
        rows.append([
            sttn_id,
            info["sttn_nm"],
            seq,
            _safe_avg(info["all"]["ride"], calc_day_counts["all"]),
            _safe_avg(info["all"]["goff"], calc_day_counts["all"]),
            _safe_avg(info["weekday"]["ride"], calc_day_counts["weekday"]),
            _safe_avg(info["weekday"]["goff"], calc_day_counts["weekday"]),
            _safe_avg(info["sat"]["ride"], calc_day_counts["sat"]),
            _safe_avg(info["sat"]["goff"], calc_day_counts["sat"]),
            _safe_avg(info["holiday"]["ride"], calc_day_counts["holiday"]),
            _safe_avg(info["holiday"]["goff"], calc_day_counts["holiday"]),
        ])

    columns = [
        "정류장 코드", "정류장 명칭", "정류장 순번",
        "전체 승차", "전체 하차",
        "평일 승차", "평일 하차",
        "토 승차", "토 하차",
        "공 승차", "공 하차",
    ]
    df = pd.DataFrame(rows, columns=columns)
    raw_df = pd.DataFrame(raw_items)
    meta = {
        "calc_day_counts": calc_day_counts,
        "excluded_dates": sorted(set(dates) - valid_dates) if not include_no_data else [],
        "failed_requests": failed_requests,
    }
    return df, raw_df, meta
