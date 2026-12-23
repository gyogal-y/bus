import calendar
import math
import time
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
DAILY_TRAFFIC_LIMIT = 1000
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
}


class TrafficExceededError(Exception):
    pass


def normalize_service_key(service_key: str) -> str:
    return unquote(service_key.strip())


def get_default_days(mode: str, year: int, month: int | None = None) -> int:
    if mode == "annual":
        return 366 if calendar.isleap(year) else 365
    if mode == "monthly" and month is not None:
        return calendar.monthrange(year, month)[1]
    raise ValueError("Invalid mode or date.")


def _safe_avg(total: int, days: int) -> float:
    return (total / days) if days > 0 else 0.0


def _extract_items(body: dict) -> list:
    items_container = body.get("items")
    if not isinstance(items_container, dict):
        return []
    items = items_container.get("item", [])
    if isinstance(items, dict):
        return [items]
    return items if isinstance(items, list) else []


def _resolve_station_name(
    sttn_nm: str,
    sgg_cd: str,
    ctpv_cd: str,
    sttn_id: str,
    station_lookup: tuple[dict, dict, dict] | None,
) -> str:
    if sttn_nm:
        return sttn_nm
    if not station_lookup:
        return ""
    sgg_map, ctpv_map, id_map = station_lookup
    raw_id = str(sttn_id).strip()
    norm_id = raw_id.lstrip("0") or "0"
    for candidate in (raw_id, norm_id):
        found = (
            sgg_map.get((sgg_cd, candidate))
            or ctpv_map.get((ctpv_cd, candidate))
            or id_map.get(candidate)
        )
        if found:
            return found
    return ""


def _is_traffic_exceeded_text(text: str) -> bool:
    upper = text.upper()
    return (
        "LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS" in upper
        or ("TRAFFIC" in upper and "EXCEED" in upper)
    )


def fetch_page(
    url: str,
    service_key: str,
    date_param_name: str,
    date_value: str,
    ctpv_cd: str,
    sgg_cd: str,
    rte_id: str,
    page_no: int,
    max_retries: int = 3,
    timeout: tuple[int, int] = (10, 45),
    on_api_call=None,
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
        if on_api_call:
            on_api_call()
        try:
            response = requests.get(url, params=params, headers=HEADERS, timeout=timeout)
            if response.status_code == 429 or _is_traffic_exceeded_text(response.text):
                raise TrafficExceededError()
            response.raise_for_status()
            data = response.json()

            if isinstance(data, dict):
                error_info = data.get("Error") or data.get("error")
                if isinstance(error_info, dict):
                    err_code = str(error_info.get("code", ""))
                    err_msg = str(error_info.get("message", "")).upper()
                    if err_code == "22" or "LIMITED_NUMBER_OF_SERVICE_REQUESTS" in err_msg:
                        raise TrafficExceededError()
                    if err_code == "50" or "NO_DATA" in err_msg or "NODATA" in err_msg:
                        return {"Response": {"body": {"totalCount": 0}}}

                root = data.get("Response") or data.get("response")
                if isinstance(root, dict):
                    header = root.get("header") if isinstance(root.get("header"), dict) else {}
                    result_code = str(header.get("resultCode", ""))
                    result_msg = str(header.get("resultMsg", "")).upper()
                    if result_code == "22" or "LIMITED_NUMBER_OF_SERVICE_REQUESTS" in result_msg:
                        raise TrafficExceededError()
                    body = root.get("body")
                    if isinstance(body, dict):
                        return {"Response": {"body": body}}
                    if result_code in ("00", "03") or "NODATA" in result_msg or "NO_DATA" in result_msg:
                        return {"Response": {"body": {"totalCount": 0}}}

            raise ValueError(f"Unexpected response: {str(data)[:200]}")
        except TrafficExceededError:
            raise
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
    station_lookup: tuple[dict, dict, dict] | None = None,
    progress_callback=None,
    on_api_call=None,
):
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
        sgg_cd = str(sgg_cd)
        ctpv_cd = sgg_cd[:2]
        first_data = fetch_page(
            url, service_key, date_param_name, date_val, ctpv_cd, sgg_cd, rte_id, 1,
            timeout=(10, 90),
            on_api_call=on_api_call,
        )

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
                        url, service_key, date_param_name, date_val, ctpv_cd, sgg_cd, rte_id, page_no,
                        timeout=(10, 90),
                        on_api_call=on_api_call,
                    )
                    if page_data is None:
                        failed_requests.append((date_val, sgg_cd, page_no))
                        continue
                    pages_items.append(_extract_items(page_data.get("Response", {}).get("body", {})))

                for items in pages_items:
                    for item in items:
                        seq = int(item["sttn_seq"])
                        sttn_id = str(item["sttn_id"])
                        raw_nm = str(item.get("sttn_nm") or "").strip()
                        sttn_nm = _resolve_station_name(raw_nm, sgg_cd, ctpv_cd, sttn_id, station_lookup)
                        enriched = dict(item)
                        enriched["sttn_nm"] = sttn_nm
                        raw_items.append(enriched)
                        key = (seq, sttn_id)

                        if key not in agg_data:
                            agg_data[key] = {"sttn_nm": sttn_nm, "ride": 0, "goff": 0}
                        elif not agg_data[key]["sttn_nm"] and sttn_nm:
                            agg_data[key]["sttn_nm"] = sttn_nm

                        agg_data[key]["ride"] += int(item["ride_nope"])
                        agg_data[key]["goff"] += int(item["goff_nope"])

        if progress_callback:
            progress_callback(idx, total_tasks)

    rows = []
    for seq, sttn_id in sorted(agg_data.keys(), key=lambda x: (x[0], x[1])):
        info = agg_data[(seq, sttn_id)]
        ride = info["ride"]
        goff = info["goff"]
        rows.append([
            sttn_id,
            seq,
            info["sttn_nm"],
            _safe_avg(ride, calc_days),
            _safe_avg(goff, calc_days),
            ride,
            goff,
        ])

    columns = [
        "정류장 코드",
        "정류장 순번",
        "정류장 명칭",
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
        raise ValueError("Start date cannot be after end date.")
    day_span = (end_dt - start_dt).days + 1
    if day_span > MAX_DAILY_RANGE:
        raise ValueError(f"Max {MAX_DAILY_RANGE} days allowed.")
    return [(start_dt + timedelta(days=i)).strftime("%Y%m%d") for i in range(day_span)]


def fetch_daily(
    service_key: str,
    start_date: str,
    end_date: str,
    sgg_cd_list: list[str],
    rte_id: str,
    include_no_data: bool = False,
    extra_holidays: list[str] | None = None,
    station_lookup: tuple[dict, dict, dict] | None = None,
    progress_callback=None,
    on_api_call=None,
):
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

    total_steps = len(dates) * len(sgg_cd_list)
    completed_steps = 0

    def accumulate_items(items, day_type, sgg_cd, ctpv_cd):
        if not items:
            return 0
        for item in items:
            seq = int(item["sttn_seq"])
            sttn_id = str(item["sttn_id"])
            raw_nm = str(item.get("sttn_nm") or "").strip()
            sttn_nm = _resolve_station_name(raw_nm, sgg_cd, ctpv_cd, sttn_id, station_lookup)
            enriched = dict(item)
            enriched["sttn_nm"] = sttn_nm
            enriched["_day_type"] = day_type
            raw_items.append(enriched)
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

    for opr_ymd in dates:
        day_type = date_type_map[opr_ymd]
        has_data = False

        for sgg_cd in sgg_cd_list:
            sgg_cd = str(sgg_cd)
            ctpv_cd = sgg_cd[:2]
            first_data = fetch_page(
                URLS["daily"], service_key, "opr_ymd", opr_ymd, ctpv_cd, sgg_cd, rte_id, 1,
                on_api_call=on_api_call,
            )

            if first_data is None:
                failed_requests.append((opr_ymd, sgg_cd, 1))
            else:
                body = first_data.get("Response", {}).get("body", {})
                total_count = int(body.get("totalCount", 0) or 0)
                num_of_rows = int(body.get("numOfRows", NUM_OF_ROWS) or NUM_OF_ROWS)

                if total_count > 0:
                    if accumulate_items(_extract_items(body), day_type, sgg_cd, ctpv_cd) > 0:
                        has_data = True

                    total_pages = math.ceil(total_count / num_of_rows)
                    for page_no in range(2, total_pages + 1):
                        page_data = fetch_page(
                            URLS["daily"], service_key, "opr_ymd", opr_ymd, ctpv_cd, sgg_cd, rte_id, page_no,
                            on_api_call=on_api_call,
                        )
                        if page_data is None:
                            failed_requests.append((opr_ymd, sgg_cd, page_no))
                            continue
                        if accumulate_items(_extract_items(page_data.get("Response", {}).get("body", {})), day_type, sgg_cd, ctpv_cd) > 0:
                            has_data = True

            completed_steps += 1
            if progress_callback:
                progress_callback(completed_steps, total_steps)

        if has_data:
            valid_dates.add(opr_ymd)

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
            seq,
            info["sttn_nm"],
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
        "정류장 코드", "정류장 순번", "정류장 명칭",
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
