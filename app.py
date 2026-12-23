import hashlib
import io
import os
import re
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

AVG_COLS_BY_MODE = {
    "annual": ["일평균 승차", "일평균 하차"],
    "monthly": ["일평균 승차", "일평균 하차"],
    "daily": [
        "전체 승차", "전체 하차",
        "평일 승차", "평일 하차",
        "토 승차", "토 하차",
        "공 승차", "공 하차",
    ],
}
SUM_COLS_BY_MODE = {
    "annual": ["승차", "하차"],
    "monthly": ["승차", "하차"],
    "daily": [],
}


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


def get_traffic_count(service_key: str) -> int:
    if not service_key.strip():
        return 0
    store = get_traffic_store()
    _sync_traffic_date(store)
    return store["counts"].get(_key_hash(service_key), 0)


def increment_traffic(service_key: str) -> int:
    store = get_traffic_store()
    _sync_traffic_date(store)
    kh = _key_hash(service_key)
    cur = store["counts"].get(kh, 0)
    store["counts"][kh] = cur + 1
    return cur + 1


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


def build_df_with_total(df: pd.DataFrame, mode: str) -> pd.DataFrame:
    if df.empty:
        return df
    numeric_cols = AVG_COLS_BY_MODE[mode] + SUM_COLS_BY_MODE[mode]
    total_row = {col: "" for col in df.columns}
    total_row["정류장 코드"] = ""
    total_row["정류장 순번"] = None
    total_row["정류장 명칭"] = "총합"
    for col in numeric_cols:
        if col in df.columns:
            total_row[col] = df[col].sum()
    return pd.concat([df, pd.DataFrame([total_row])], ignore_index=True)


def to_excel_bytes(df: pd.DataFrame, raw_df: pd.DataFrame, mode: str) -> bytes:
    buf = io.BytesIO()
    with pd.ExcelWriter(buf, engine="openpyxl") as writer:
        df.to_excel(writer, index=False, sheet_name="집계결과")
        ws = writer.sheets["집계결과"]
        numeric_cols = AVG_COLS_BY_MODE[mode] + SUM_COLS_BY_MODE[mode]
        for col_idx, col_name in enumerate(df.columns, start=1):
            if col_name in numeric_cols:
                for row_idx in range(2, len(df) + 2):
                    cell = ws.cell(row=row_idx, column=col_idx)
                    if isinstance(cell.value, (int, float)):
                        cell.number_format = "#,##0"
        if not raw_df.empty:
            raw_df.to_excel(writer, index=False, sheet_name="원본데이터")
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

    used_traffic = get_traffic_count(service_key)
    traffic_placeholder.metric("오늘 사용한 트래픽", f"{used_traffic}/{DAILY_TRAFFIC_LIMIT}")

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
            year = int(st.number_input("연도", min_value=2015, max_value=2030, value=2025, step=1))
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
            new_count = increment_traffic(service_key)
            traffic_placeholder.metric("오늘 사용한 트래픽", f"{new_count}/{DAILY_TRAFFIC_LIMIT}")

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

            if station_lookup and not df.empty:
                _, _, id_map = station_lookup
                empty_mask = df["정류장 명칭"].astype(str).str.strip() == ""
                df.loc[empty_mask, "정류장 명칭"] = (
                    df.loc[empty_mask, "정류장 코드"]
                    .astype(str)
                    .str.strip()
                    .str.lstrip("0")
                    .replace("", "0")
                    .map(id_map)
                    .fillna("")
                )

            df = build_df_with_total(df, mode)
            progress_bar.progress(1.0, text="100%")
            st.session_state["result"] = {
                "mode": mode,
                "df": df,
                "raw_df": raw_df,
                "filename": f"{file_tag}.xlsx",
            }
        except TrafficExceededError:
            st.error("오늘의 트래픽을 전부 소진하였습니다.")

if "result" in st.session_state:
    res = st.session_state["result"]
    res_mode = res.get("mode", mode)
    df = res["df"]
    raw_df = res["raw_df"]

    if not df.empty:
        excel_bytes = to_excel_bytes(df, raw_df, res_mode)
        st.download_button(
            label="엑셀 다운로드",
            data=excel_bytes,
            file_name=res["filename"],
            mime="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        )
        col_config = {
            col: st.column_config.NumberColumn(format="%.0f")
            for col in (AVG_COLS_BY_MODE[res_mode] + SUM_COLS_BY_MODE[res_mode])
        }
        st.dataframe(
            df,
            use_container_width=True,
            hide_index=True,
            column_config=col_config,
        )
