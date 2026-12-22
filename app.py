import io
import os
import re
from datetime import date, timedelta

import pandas as pd
import streamlit as st

from api_client import (
    MAX_DAILY_RANGE,
    fetch_annual_or_monthly,
    fetch_daily,
    get_default_days,
)

st.set_page_config(layout="wide")


@st.cache_data
def load_station_lookup(path: str = "station.csv.gz"):
    if not os.path.exists(path):
        return None
    df = pd.read_csv(path, dtype=str).fillna("")
    sgg_map = dict(zip(zip(df["sgg_cd"], df["sttn_id"]), df["sttn_nm"]))
    ctpv_map = dict(zip(zip(df["ctpv_cd"], df["sttn_id"]), df["sttn_nm"]))
    id_map = dict(zip(df["sttn_id"], df["sttn_nm"]))
    return sgg_map, ctpv_map, id_map


@st.cache_data
def load_route_df(path: str = "route.csv.gz") -> pd.DataFrame:
    if not os.path.exists(path):
        return pd.DataFrame()
    return pd.read_csv(path, dtype=str).fillna("")


def parse_codes(raw_text: str) -> list[str]:
    tokens = [t.strip() for t in re.split(r"[\s,]+", raw_text.strip()) if t.strip()]
    return list(dict.fromkeys(tokens))


def to_excel_bytes(df: pd.DataFrame, raw_df: pd.DataFrame) -> bytes:
    buf = io.BytesIO()
    with pd.ExcelWriter(buf, engine="openpyxl") as writer:
        df.to_excel(writer, index=False, sheet_name="집계결과")
        if not raw_df.empty:
            raw_df.to_excel(writer, index=False, sheet_name="원본데이터")
    buf.seek(0)
    return buf.getvalue()


station_lookup = load_station_lookup()
route_df = load_route_df()

if "rte_id_input" not in st.session_state:
    st.session_state["rte_id_input"] = ""

if not route_df.empty:
    with st.expander("노선 코드 검색", expanded=False):
        keyword = st.text_input("노선번호 / 노선명").strip()
        if keyword:
            mask = (
                route_df["노선번호"].str.contains(keyword, case=False, na=False)
                | route_df["노선명"].str.contains(keyword, case=False, na=False)
            )
            matched = route_df[mask].head(200)
            st.dataframe(matched, use_container_width=True, hide_index=True)

            if not matched.empty:
                options = [
                    f"{r['노선아이디']} | {r['노선번호']} ({r['교통수단 상세구분명']}) | {r['기점 정류장 명']} - {r['종점 정류장 명']}"
                    for _, r in matched.iterrows()
                ]
                col_sel, col_btn = st.columns([5, 1])
                with col_sel:
                    selected = st.selectbox("선택", options, label_visibility="collapsed")
                with col_btn:
                    if st.button("적용", use_container_width=True):
                        st.session_state["rte_id_input"] = selected.split(" | ")[0]
                        st.rerun()

with st.sidebar:
    service_key = st.text_input("API 키", type="password")

    mode_label = st.radio("조회 유형", ["일별", "월별", "연도별"], horizontal=True)
    mode = {"일별": "daily", "월별": "monthly", "연도별": "annual"}[mode_label]

    rte_id = st.text_input("노선 코드", key="rte_id_input").strip()
    sgg_raw = st.text_area("지역 코드", height=100)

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
            )
            file_tag = f"{rte_id}_{start_str}_{end_str}"

        progress_bar.progress(1.0, text="100%")
        st.session_state["result"] = {
            "df": df,
            "raw_df": raw_df,
            "filename": f"{file_tag}.xlsx",
        }

if "result" in st.session_state:
    res = st.session_state["result"]
    df = res["df"]
    raw_df = res["raw_df"]

    if not df.empty:
        excel_bytes = to_excel_bytes(df, raw_df)
        st.download_button(
            label="엑셀 다운로드",
            data=excel_bytes,
            file_name=res["filename"],
            mime="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        )
        st.dataframe(df, use_container_width=True, hide_index=True)
