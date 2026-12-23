import hashlib
import io
import os
import re
from openpyxl.styles import Alignment
from openpyxl.utils import get_column_letter
from datetime import date, datetime, timedelta, timezone

import pandas as pd
import streamlit as st

from api_client import (
    DAILY_TRAFFIC_LIMIT,
    MAX_DAILY_RANGE,
    TrafficExceededError,
    fetch_annual_or_monthly,
    fetch_daily,
    get_default_days,
    normalize_service_key,
)
from region import CURRENT_REGIONS, PAST_REGIONS

st.set_page_config(layout="wide")

KST = timezone(timedelta(hours=9))
API_KEY_ISSUE_URL = "https://www.data.go.kr/data/15142057/openapi.do"
TIME_ZONES = [f"{h:02d}" for h in range(4, 24)] + [f"{h:02d}" for h in range(0, 4)]


@st.cache_resource
def get_traffic_store() -> dict:
    return {"date": "", "counts": {}}


def _today_kst() -> str:
    return datetime.now(KST).strftime("%Y-%m-%d")


def _key_hash(service_key: str) -> str:
    norm = normalize_service_key(service_key)
    return hashlib.sha256(norm.encode("utf-8")).hexdigest()


def _sync_traffic_date(store: dict):
    today = _today_kst()
    if store["date"] != today:
        store["date"] = today
        store["counts"] = {}


def get_traffic_count(service_key: str, mode: str) -> int:
    if not service_key.strip():
        return 0
    store = get_traffic_store()
    _sync_traffic_date(store)
    return store["counts"].get((_key_hash(service_key), mode), 0)


def increment_traffic(service_key: str, mode: str) -> int:
    store = get_traffic_store()
    _sync_traffic_date(store)
    key = (_key_hash(service_key), mode)
    cur = store["counts"].get(key, 0)
    store["counts"][key] = cur + 1
    return cur + 1


def render_traffic(placeholder, service_key: str):
    d = get_traffic_count(service_key, "daily")
    m = get_traffic_count(service_key, "monthly")
    a = get_traffic_count(service_key, "annual")
    placeholder.markdown(
        f"**오늘 사용한 트래픽**  \n"
        f"일별 `{d}/{DAILY_TRAFFIC_LIMIT}` · 월별 `{m}/{DAILY_TRAFFIC_LIMIT}` · 연도별 `{a}/{DAILY_TRAFFIC_LIMIT}`"
    )


@st.cache_data
def load_station_lookup(path: str = "station.csv.gz"):
    if not os.path.exists(path):
        return None
    df = pd.read_csv(path, dtype=str).fillna("")
    sgg_col = df["sgg_cd"].str.strip()
    ctpv_col = df["ctpv_cd"].str.strip()
    id_col = df["sttn_id"].str.strip().str.lstrip("0").replace("", "0")
    nm_col = df["sttn_nm"].str.strip()
    sgg_map = dict(zip(zip(sgg_col, id_col), nm_col))
    ctpv_map = dict(zip(zip(ctpv_col, id_col), nm_col))
    id_map = dict(zip(id_col, nm_col))
    return sgg_map, ctpv_map, id_map


@st.cache_data
def load_route_df(path: str = "route.csv.gz") -> pd.DataFrame:
    if not os.path.exists(path):
        return pd.DataFrame()
    return pd.read_csv(path, dtype=str).fillna("")


def parse_codes(raw_text: str) -> list[str]:
    tokens = [t.strip() for t in re.split(r"[\s,]+", raw_text.strip()) if t.strip()]
    return list(dict.fromkeys(tokens))


def build_view_df(
    raw_df: pd.DataFrame,
    mode: str,
    meta: dict,
    use_user_type: bool,
    use_time_zone: bool,
    station_lookup=None,
):
    if raw_df.empty:
        return pd.DataFrame(), []

    work = raw_df.copy()
    work["_seq"] = pd.to_numeric(work["sttn_seq"], errors="coerce").fillna(0).astype(int)
    work["_sttn_id"] = work["sttn_id"].astype(str).str.strip()
    if "sttn_nm" in work.columns:
        work["_sttn_nm"] = work["sttn_nm"].fillna("").astype(str).str.strip()
    else:
        work["_sttn_nm"] = ""

    if station_lookup:
        _, _, id_map = station_lookup
        empty_mask = work["_sttn_nm"] == ""
        if empty_mask.any():
            work.loc[empty_mask, "_sttn_nm"] = (
                work.loc[empty_mask, "_sttn_id"]
                .str.lstrip("0")
                .replace("", "0")
                .map(id_map)
                .fillna("")
            )

    work["_ride"] = pd.to_numeric(work["ride_nope"], errors="coerce").fillna(0).astype(int)
    work["_goff"] = pd.to_numeric(work["goff_nope"], errors="coerce").fillna(0).astype(int)

    if use_user_type:
        work["_ut_cd"] = work["users_type_cd"].fillna("").astype(str).str.strip() if "users_type_cd" in work.columns else ""
        work["_ut_nm"] = work["users_type_nm"].fillna("").astype(str).str.strip() if "users_type_nm" in work.columns else work["_ut_cd"]
        group_keys = ["_seq", "_sttn_id", "_ut_cd", "_ut_nm"]
    else:
        group_keys = ["_seq", "_sttn_id"]

    nm_map = (
        work[work["_sttn_nm"] != ""]
        .groupby(["_seq", "_sttn_id"])["_sttn_nm"]
        .first()
        .to_dict()
    )

    base = work.groupby(group_keys, as_index=False).agg(
        _ride_sum=("_ride", "sum"),
        _goff_sum=("_goff", "sum"),
    )
    base["정류장 코드"] = base["_sttn_id"]
    base["정류장 순번"] = base["_seq"]
    base["정류장 명칭"] = [nm_map.get((s, i), "") for s, i in zip(base["_seq"], base["_sttn_id"])]

    id_cols = ["정류장 코드", "정류장 순번", "정류장 명칭"]
    if use_user_type:
        base["이용자 유형"] = base["_ut_nm"]
        id_cols.append("이용자 유형")

    numeric_cols = []
    if mode in ("annual", "monthly"):
        calc_days = meta.get("calc_days", 1) or 1
        base["일평균 승차"] = base["_ride_sum"] / calc_days
        base["일평균 하차"] = base["_goff_sum"] / calc_days
        base["승차"] = base["_ride_sum"]
        base["하차"] = base["_goff_sum"]
        numeric_cols.extend(["일평균 승차", "일평균 하차", "승차", "하차"])
    else:
        c = meta.get("calc_day_counts", {"all": 0, "weekday": 0, "sat": 0, "holiday": 0})
        base["전체 승차"] = (base["_ride_sum"] / c["all"]) if c["all"] > 0 else 0.0
        base["전체 하차"] = (base["_goff_sum"] / c["all"]) if c["all"] > 0 else 0.0
        numeric_cols.extend(["전체 승차", "전체 하차"])
        idx_tuples = list(zip(*(base[k] for k in group_keys)))
        for dt_key, label in (("weekday", "평일"), ("sat", "토"), ("holiday", "공")):
            days = c[dt_key]
            if "_day_type" in work.columns and days > 0:
                sub = work[work["_day_type"] == dt_key].groupby(group_keys)[["_ride", "_goff"]].sum()
                r_vals = [float(sub.loc[t, "_ride"]) / days if t in sub.index else 0.0 for t in idx_tuples]
                g_vals = [float(sub.loc[t, "_goff"]) / days if t in sub.index else 0.0 for t in idx_tuples]
            else:
                r_vals = [0.0] * len(idx_tuples)
                g_vals = [0.0] * len(idx_tuples)
            base[f"{label} 승차"] = r_vals
            base[f"{label} 하차"] = g_vals
            numeric_cols.extend([f"{label} 승차", f"{label} 하차"])

    if use_time_zone:
        if "tzon" in work.columns:
            work["_tz"] = work["tzon"].fillna("").astype(str).str.strip().str.zfill(2)
        else:
            work["_tz"] = ""
        tz_div = meta.get("calc_day_counts", {}).get("all", 0) if mode == "daily" else 1
        tz_ride = work.pivot_table(index=group_keys, columns="_tz", values="_ride", aggfunc="sum", fill_value=0)
        tz_goff = work.pivot_table(index=group_keys, columns="_tz", values="_goff", aggfunc="sum", fill_value=0)
        idx_tuples = list(zip(*(base[k] for k in group_keys)))
        tz_data = {}
        for tz in TIME_ZONES:
            r_col = tz_ride[tz] if tz in tz_ride.columns else None
            g_col = tz_goff[tz] if tz in tz_goff.columns else None
            if tz_div > 0:
                tz_data[f"{tz}시 승차"] = [
                    float(r_col.loc[t]) / tz_div if (r_col is not None and t in r_col.index) else 0.0
                    for t in idx_tuples
                ]
                tz_data[f"{tz}시 하차"] = [
                    float(g_col.loc[t]) / tz_div if (g_col is not None and t in g_col.index) else 0.0
                    for t in idx_tuples
                ]
            else:
                tz_data[f"{tz}시 승차"] = [0.0] * len(idx_tuples)
                tz_data[f"{tz}시 하차"] = [0.0] * len(idx_tuples)
            numeric_cols.extend([f"{tz}시 승차", f"{tz}시 하차"])
        base = pd.concat([base, pd.DataFrame(tz_data, index=base.index)], axis=1)

    sort_cols = ["_seq", "_sttn_id"] + (["_ut_cd", "_ut_nm"] if use_user_type else [])
    base = base.sort_values(sort_cols, kind="stable").reset_index(drop=True)
    out = base[id_cols + numeric_cols].copy()

    total_rows = []
    overall_row = {col: "" for col in out.columns}
    overall_row["정류장 순번"] = None
    overall_row["정류장 명칭"] = "총합"
    if use_user_type:
        overall_row["이용자 유형"] = "전체"
    for col in numeric_cols:
        overall_row[col] = out[col].sum()
    total_rows.append(overall_row)

    if use_user_type:
        ut_order = (
            base[["_ut_cd", "_ut_nm"]]
            .drop_duplicates()
            .sort_values(["_ut_cd", "_ut_nm"], kind="stable")["_ut_nm"]
            .tolist()
        )
        for ut_nm in ut_order:
            sub = out[out["이용자 유형"] == ut_nm]
            ut_row = {col: "" for col in out.columns}
            ut_row["정류장 순번"] = None
            ut_row["정류장 명칭"] = "총합"
            ut_row["이용자 유형"] = ut_nm
            for col in numeric_cols:
                ut_row[col] = sub[col].sum()
            total_rows.append(ut_row)

    out = pd.concat([out, pd.DataFrame(total_rows)], ignore_index=True)
    return out, numeric_cols


def _px_to_excel_width(px: int) -> float:
    return round((px - 5) / 8, 2)


def to_excel_bytes(
    df: pd.DataFrame,
    raw_df: pd.DataFrame,
    numeric_cols: list[str],
    use_user_type: bool = False,
) -> bytes:
    buf = io.BytesIO()
    with pd.ExcelWriter(buf, engine="openpyxl") as writer:
        df.to_excel(writer, index=False, sheet_name="집계결과")
        ws = writer.sheets["집계결과"]
        col_map = {name: idx for idx, name in enumerate(df.columns, start=1)}

        numeric_set = set(numeric_cols)
        for col_name, col_idx in col_map.items():
            if col_name in numeric_set:
                for row_idx in range(2, len(df) + 2):
                    cell = ws.cell(row=row_idx, column=col_idx)
                    if isinstance(cell.value, (int, float)):
                        cell.number_format = "#,##0"

        if use_user_type and len(df) > 1:
            def _group_key(row):
                seq = "" if pd.isna(row["정류장 순번"]) else str(row["정류장 순번"])
                return (str(row["정류장 코드"]), seq, str(row["정류장 명칭"]))

            n_rows = len(df)
            i = 0
            while i < n_rows:
                key = _group_key(df.iloc[i])
                j = i + 1
                while j < n_rows and _group_key(df.iloc[j]) == key:
                    j += 1
                if j - i > 1:
                    start_r, end_r = i + 2, j + 1
                    for merge_col in ("정류장 코드", "정류장 순번", "정류장 명칭"):
                        if merge_col in col_map:
                            c_idx = col_map[merge_col]
                            ws.merge_cells(
                                start_row=start_r,
                                start_column=c_idx,
                                end_row=end_r,
                                end_column=c_idx,
                            )
                            ws.cell(row=start_r, column=c_idx).alignment = Alignment(vertical="center")
                i = j

        for col_name, px in (("정류장 명칭", 350), ("이용자 유형", 170)):
            if col_name in col_map:
                ws.column_dimensions[get_column_letter(col_map[col_name])].width = _px_to_excel_width(px)

        if not raw_df.empty:
            clean_raw = raw_df.drop(columns=["_day_type"], errors="ignore")
            clean_raw.to_excel(writer, index=False, sheet_name="원본데이터")
    buf.seek(0)
    return buf.getvalue()


def _toggle_dialog_code(code: str):
    codes = list(st.session_state.get("dialog_codes", []))
    if code in codes:
        codes.remove(code)
    else:
        codes.append(code)
    st.session_state["dialog_codes"] = codes


def render_region_groups(region_dict: dict, prefix: str):
    selected_set = set(st.session_state.get("dialog_codes", []))
    for sido, districts in region_dict.items():
        with st.expander(sido, expanded=False):
            items = list(districts.items())
            cols = st.columns(4)
            for idx, (name, code) in enumerate(items):
                is_selected = code in selected_set
                if cols[idx % 4].button(
                    f"{name} ({code})",
                    key=f"reg_{prefix}_{sido}_{code}",
                    type="primary" if is_selected else "secondary",
                    use_container_width=True,
                ):
                    _toggle_dialog_code(code)
                    st.rerun(scope="fragment")


def render_region_search(query: str):
    selected_set = set(st.session_state.get("dialog_codes", []))
    matches = []
    for group_label, region_dict in (("현행", CURRENT_REGIONS), ("과거", PAST_REGIONS)):
        for sido, districts in region_dict.items():
            for name, code in districts.items():
                if query in sido or query in name or query in code:
                    matches.append((group_label, sido, name, code))

    if matches:
        cols = st.columns(3)
        for idx, (group_label, sido, name, code) in enumerate(matches[:60]):
            is_selected = code in selected_set
            label = f"[{group_label}] {sido} ({code})" if name == sido else f"[{group_label}] {sido} {name} ({code})"
            if cols[idx % 3].button(
                label,
                key=f"search_{group_label}_{sido}_{code}",
                type="primary" if is_selected else "secondary",
                use_container_width=True,
            ):
                _toggle_dialog_code(code)
                st.rerun(scope="fragment")


@st.dialog("지역코드 목록", width="large")
def open_region_dialog():
    current_val = " ".join(st.session_state.get("dialog_codes", []))
    col_val, col_clear, col_apply = st.columns([6, 1, 1])
    with col_val:
        st.code(current_val if current_val else " ")
    with col_clear:
        if st.button("초기화", use_container_width=True):
            st.session_state["dialog_codes"] = []
            st.rerun(scope="fragment")
    with col_apply:
        if st.button("적용", type="primary", use_container_width=True):
            st.session_state["pending_sgg_raw"] = current_val
            st.rerun()

    query = st.text_input("시군구 검색", key="dialog_region_search").strip()
    if query:
        render_region_search(query)
    else:
        tab_curr, tab_past = st.tabs(["현행 행정구역", "과거 행정구역"])
        with tab_curr:
            render_region_groups(CURRENT_REGIONS, "curr")
        with tab_past:
            render_region_groups(PAST_REGIONS, "past")


@st.dialog("노선코드 조회", width="large")
def open_route_dialog(route_df: pd.DataFrame):
    keyword = st.text_input("노선번호 / 노선명 / 교통수단 상세구분명", key="dialog_route_search").strip()
    tokens = [t for t in keyword.split() if t]
    if tokens:
        match_count = pd.Series(0, index=route_df.index, dtype=int)
        exact_bonus = pd.Series(0, index=route_df.index, dtype=int)

        for t in tokens:
            hit = (
                route_df["노선번호"].str.contains(t, case=False, na=False, regex=False)
                | route_df["노선명"].str.contains(t, case=False, na=False, regex=False)
                | route_df["교통수단 상세구분명"].str.contains(t, case=False, na=False, regex=False)
            )
            match_count += hit.astype(int)
            exact_bonus += (route_df["노선번호"].str.lower() == t.lower()).astype(int)

        matched = (
            route_df.assign(_mc=match_count, _eb=exact_bonus)
            .loc[match_count > 0]
            .sort_values(by=["_mc", "_eb"], ascending=[False, False], kind="stable")
            .drop(columns=["_mc", "_eb"])
            .head(200)
            .reset_index(drop=True)
        )

        event = st.dataframe(
            matched,
            use_container_width=True,
            hide_index=True,
            on_select="rerun",
            selection_mode="single-row",
            key=f"dialog_route_table_{keyword}",
        )
        selected_rows = event.selection.rows
        if selected_rows and selected_rows[0] < len(matched):
            picked_id = str(matched.iloc[selected_rows[0]]["노선아이디"]).strip()
            st.session_state["pending_rte_id"] = picked_id
            st.rerun()


station_lookup = load_station_lookup()
route_df = load_route_df()

if "rte_id_input" not in st.session_state:
    st.session_state["rte_id_input"] = ""
if "sgg_raw_input" not in st.session_state:
    st.session_state["sgg_raw_input"] = ""
if "pending_rte_id" in st.session_state:
    st.session_state["rte_id_input"] = st.session_state.pop("pending_rte_id")
if "pending_sgg_raw" in st.session_state:
    st.session_state["sgg_raw_input"] = st.session_state.pop("pending_sgg_raw")

with st.sidebar:
    traffic_placeholder = st.empty()

    col_key_lbl, col_key_link = st.columns([1, 1], vertical_alignment="bottom")
    with col_key_lbl:
        st.markdown("API 키")
    with col_key_link:
        st.markdown(
            f'<div style="text-align: right;"><a href="{API_KEY_ISSUE_URL}" target="_blank">API키 발급</a></div>',
            unsafe_allow_html=True,
        )
    service_key = st.text_input("API 키", type="password", label_visibility="collapsed")

    render_traffic(traffic_placeholder, service_key)

    mode_label = st.radio("조회 유형", ["일별", "월별", "연도별"], horizontal=True)
    mode = {"일별": "daily", "월별": "monthly", "연도별": "annual"}[mode_label]

    col_rte_lbl, col_rte_btn = st.columns([1, 1.2], vertical_alignment="bottom")
    with col_rte_lbl:
        st.markdown("노선 코드")
    with col_rte_btn:
        if st.button("노선코드 조회", use_container_width=True, disabled=route_df.empty):
            open_route_dialog(route_df)

    rte_id = st.text_input("노선 코드", key="rte_id_input", label_visibility="collapsed").strip()

    col_reg_lbl, col_reg_btn = st.columns([1, 1.2], vertical_alignment="bottom")
    with col_reg_lbl:
        st.markdown("지역 코드")
    with col_reg_btn:
        if st.button("지역코드 목록", use_container_width=True):
            st.session_state["dialog_codes"] = parse_codes(st.session_state.get("sgg_raw_input", ""))
            open_region_dialog()

    sgg_raw = st.text_area(
        "지역 코드",
        key="sgg_raw_input",
        height=100,
        label_visibility="collapsed",
    )

    year = month = divisor_days = None
    start_dt = end_dt = None
    include_no_data = False
    extra_holidays_raw = ""

    if mode == "annual":
        year = int(st.number_input("연도", min_value=2015, max_value=2030, value=2025, step=1))
        default_days = get_default_days("annual", year)
        divisor_days = int(
            st.number_input(
                "기준 일수",
                min_value=1,
                max_value=366,
                value=default_days,
                step=1,
                key=f"annual_days_{year}",
            )
        )
    elif mode == "monthly":
        col_y, col_m = st.columns(2)
        with col_y:
            year = int(st.number_input("연도", min_value=2024, max_value=2030, value=2026, step=1))
        with col_m:
            month = int(st.selectbox("월", list(range(1, 13)), index=9))
        default_days = get_default_days("monthly", year, month)
        divisor_days = int(
            st.number_input(
                "기준 일수",
                min_value=1,
                max_value=31,
                value=default_days,
                step=1,
                key=f"monthly_days_{year}_{month}",
            )
        )
    else:
        today = date.today()
        col_s, col_e = st.columns(2)
        with col_s:
            start_dt = st.date_input("시작일", value=today - timedelta(days=7))
        with col_e:
            end_dt = st.date_input("종료일", value=today - timedelta(days=1))

        include_no_data = st.checkbox("데이터 없는 날짜 포함", value=False)
        extra_holidays_raw = st.text_input("공휴일 추가")

    run_btn = st.button("조회", type="primary", use_container_width=True)

if run_btn:
    sgg_cd_list = parse_codes(sgg_raw)
    valid_daily = True
    if mode == "daily":
        day_span = (end_dt - start_dt).days + 1
        valid_daily = 1 <= day_span <= MAX_DAILY_RANGE

    if service_key.strip() and rte_id and sgg_cd_list and valid_daily:
        progress_bar = st.progress(0.0, text="0%")

        def on_progress(cur, total):
            ratio = min(cur / max(total, 1), 1.0)
            progress_bar.progress(ratio, text=f"{cur} / {total} ({int(ratio * 100)}%)")

        def on_api_call():
            increment_traffic(service_key, mode)
            render_traffic(traffic_placeholder, service_key)

        try:
            if mode in ("annual", "monthly"):
                df, raw_df, meta = fetch_annual_or_monthly(
                    mode=mode,
                    service_key=service_key,
                    year=year,
                    month=month,
                    sgg_cd_list=sgg_cd_list,
                    rte_id=rte_id,
                    divisor_days=divisor_days,
                    station_lookup=station_lookup,
                    progress_callback=on_progress,
                    on_api_call=on_api_call,
                )
                file_tag = f"{rte_id}_{meta['date_val']}"
            else:
                extra_holidays = parse_codes(extra_holidays_raw)
                start_str = start_dt.strftime("%Y%m%d")
                end_str = end_dt.strftime("%Y%m%d")
                df, raw_df, meta = fetch_daily(
                    service_key=service_key,
                    start_date=start_str,
                    end_date=end_str,
                    sgg_cd_list=sgg_cd_list,
                    rte_id=rte_id,
                    include_no_data=include_no_data,
                    extra_holidays=extra_holidays,
                    station_lookup=station_lookup,
                    progress_callback=on_progress,
                    on_api_call=on_api_call,
                )
                file_tag = f"{rte_id}_{start_str}_{end_str}"

            progress_bar.progress(1.0, text="100%")
            st.session_state["result"] = {
                "mode": mode,
                "raw_df": raw_df,
                "meta": meta,
                "filename": f"{file_tag}.xlsx",
            }
        except TrafficExceededError:
            st.error("오늘의 트래픽을 전부 소진하였습니다.")

if "result" in st.session_state:
    res = st.session_state["result"]
    res_mode = res.get("mode", mode)
    raw_df = res.get("raw_df", pd.DataFrame())
    res_meta = res.get("meta", {})

    if not raw_df.empty:
        col_opt1, col_opt2, col_dl, _ = st.columns([1.2, 1.2, 1.5, 4], vertical_alignment="center")
        with col_opt1:
            use_user_type = st.toggle("이용자 유형", value=False)
        with col_opt2:
            use_time_zone = st.toggle("시간대별", value=False)

        view_df, numeric_cols = build_view_df(
            raw_df=raw_df,
            mode=res_mode,
            meta=res_meta,
            use_user_type=use_user_type,
            use_time_zone=use_time_zone,
            station_lookup=station_lookup,
        )

        with col_dl:
            excel_bytes = to_excel_bytes(view_df, raw_df, numeric_cols, use_user_type=use_user_type)
            st.download_button(
                label="엑셀 다운로드",
                data=excel_bytes,
                file_name=res["filename"],
                mime="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                use_container_width=True,
            )

        display_df = view_df.copy()
        if use_user_type and len(display_df) > 1:
            dup_mask = display_df.duplicated(
                subset=["정류장 코드", "정류장 순번", "정류장 명칭"],
                keep="first",
            )
            dup_idx = dup_mask.index[dup_mask]
            display_df.loc[dup_idx, "정류장 코드"] = ""
            display_df.loc[dup_idx, "정류장 순번"] = None
            display_df.loc[dup_idx, "정류장 명칭"] = ""

        display_df["정류장 순번"] = display_df["정류장 순번"].apply(
            lambda v: "" if pd.isna(v) or str(v).strip() == "" else str(int(v))
        )

        col_config = {
            col: st.column_config.NumberColumn(format="%.0f")
            for col in numeric_cols
        }
        st.dataframe(
            display_df,
            use_container_width=True,
            hide_index=True,
            column_config=col_config,
        )
