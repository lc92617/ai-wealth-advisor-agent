# -*- coding: utf-8 -*-
"""
方案B 恐惧贪婪指数 Dashboard 生成器（生产版，2026-09-01 起自包含单脚本）
B = 成交量 + ERP(替代IF) + 股价强度(只用新高) + 避险需求 + 融资买入占比，5因子等权
数据源（全部来自 Wind 底稿 Excel，无需先跑原版A）：
  - 成交量: 底稿「万得全A 881001.WI 日成交额」(col12/col14) → 偏离20日均 → 242日百分位
  - ERP: 底稿「万得全A盈利收益率 1/PE_TTM」(col44/col46) − 「10年期国债收益率」(col41/col42)
  - 股价强度: 底稿「中证全指创一年新高」(col7/col8/col9, 只用新高, 360日口径) → 242日百分位
  - 避险需求: 底稿「沪深300」(col19/col20) vs 「国债净价指数」(col23/col24) 20日回报差 → 242日百分位
  - 融资占比: 底稿「融资买入额占比」(col35/col39, 已算好, T-1口径)
输出: output/fear_greed_dashboard.html（供截图/推送）+ output/fear_greed_index_b.csv（核对用）
"""
import io, sys, json, argparse
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")
from pathlib import Path
import pandas as pd
import numpy as np
from dashboard_template import render_dashboard

WORK_DIR = Path(__file__).parent
OUTPUT_DIR = WORK_DIR / "output"
OUT_HTML = OUTPUT_DIR / "fear_greed_dashboard.html"
OUT_CSV = OUTPUT_DIR / "fear_greed_index_b.csv"

LOOKBACK = 242
MA_WINDOW = 20  # 成交量偏离20日均


def rolling_percentile(series, window=LOOKBACK):
    """与生产代码完全一致的实现"""
    result = pd.Series(np.nan, index=series.index, dtype=float)
    s = series.reset_index(drop=True)
    for i in range(len(s)):
        if i < 60:
            result.iloc[i] = 50.0
            continue
        win = s.iloc[max(0, i - window + 1):i + 1].dropna()
        if len(win) < 60:
            result.iloc[i] = 50.0
            continue
        val = s.iloc[i]
        if pd.isna(val):
            result.iloc[i] = 50.0
            continue
        rank = (win < val).sum()
        result.iloc[i] = rank / len(win) * 100.0
    result.index = series.index
    return result


def classify(v):
    if pd.isna(v): return "N/A", "😐"
    if v < 20: return "极度恐惧", "😱"
    if v < 40: return "恐惧", "😟"
    if v < 60: return "中立", "😐"
    if v < 80: return "贪婪", "😤"
    return "极度贪婪", "🤩"


def parse_args():
    """解析命令行参数：仅在 __main__ 处用一次，结果会原样传给 main()。"""
    p = argparse.ArgumentParser(
        description="方案B 恐惧贪婪指数 Dashboard 生成器（数据源：Wind 底稿 Excel）"
    )
    p.add_argument(
        "data_xlsx",
        type=Path,
        help="Wind 底稿 Excel 完整路径（须包含 Sheet2）",
    )
    p.add_argument(
        "--out-dir",
        type=Path,
        default=OUTPUT_DIR,
        help=f"HTML/CSV 输出目录，默认 {OUTPUT_DIR}",
    )
    return p.parse_args()


def generate_result(data_xlsx: Path, out_dir: Path = None):
    """生成方案B 恐贪指数 Dashboard。

    参数:
        data_xlsx: Wind 底稿 Excel 路径（须包含 Sheet2）
        out_dir:   HTML/CSV 输出目录；传 None 表示不落地文件，
                   仅返回结构化结果（供 API 直接入库）
    """
    data_xlsx = Path(data_xlsx)
    out_html = out_csv = None
    if out_dir is not None:
        out_dir = Path(out_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        out_html = out_dir / "fear_greed_dashboard.html"
        out_csv = out_dir / "fear_greed_index_b.csv"

    if not data_xlsx.is_file():
        raise FileNotFoundError(f"数据底稿不存在: {data_xlsx}")

    # ---------- 1. 数据源：Wind 底稿 Excel（唯一数据源，自包含，无需先跑原版A） ----------
    # 块结构（横向拼接）：成交额=col14(日期col12) / 沪深300=col20(日期col19) / 国债净价=col24(日期col23)
    # 新高=col8/9(日期col7) / 融资占比=col39(日期col35) / 10Y国债=col42(日期col41) / 1-PE=col46(日期col44)
    ex = pd.read_excel(data_xlsx, header=None, sheet_name="Sheet2")

    def block(dcol, vcol):
        d = pd.to_datetime(ex[dcol], errors="coerce")
        v = pd.to_numeric(ex[vcol], errors="coerce")
        s = pd.DataFrame({"date": d, "val": v}).dropna(subset=["date", "val"])
        return s.drop_duplicates("date").sort_values("date").reset_index(drop=True)

    # 融资买入额占比（Excel 已算好，小数形式，如 0.0868 = 8.68%）
    m = block(35, 39).rename(columns={"val": "margin_ratio"})
    m["融资买入占比得分"] = rolling_percentile(m["margin_ratio"])
    print(f"融资占比: {len(m)} 行, 最新 {m['margin_ratio'].iloc[-1]*100:.2f}%, 得分 {m['融资买入占比得分'].iloc[-1]:.1f}")

    # ---------- 2a. 成交量：万得全A日成交额（col12=日期 col14=成交额元） → 偏离20日均 → 242日百分位 ----------
    amt = block(12, 14).rename(columns={"val": "amount"})
    amt["amount_ma20"] = amt["amount"].rolling(MA_WINDOW).mean()
    amt["deviation"] = (amt["amount"] - amt["amount_ma20"]) / amt["amount_ma20"]
    amt["成交量得分"] = rolling_percentile(amt["deviation"])
    amt["amount_yi"] = amt["amount"] / 1e8          # 元 → 亿
    amt["amount_ma20_yi"] = amt["amount_ma20"] / 1e8
    print(f"成交量: {len(amt)} 行, 最新 {amt['amount_yi'].iloc[-1]:.0f}亿(MA20={amt['amount_ma20_yi'].iloc[-1]:.0f}亿), "
          f"偏离 {amt['deviation'].iloc[-1]*100:.1f}%, 得分 {amt['成交量得分'].iloc[-1]:.1f}")

    # ---------- 2b. 股价强度：只用创新高（底稿 col7=日期 col8=新高数量 col9=成分股总数，360天口径） ----------
    hd = pd.to_datetime(ex[7], errors="coerce")
    hv = pd.to_numeric(ex[8], errors="coerce")
    ht = pd.to_numeric(ex[9], errors="coerce")
    mk = hd.notna() & hv.notna() & ht.notna()
    newh = pd.DataFrame({"date": hd[mk], "high_pct": hv[mk] / ht[mk]}).drop_duplicates("date").sort_values("date").reset_index(drop=True)
    newh["股价强度得分"] = rolling_percentile(newh["high_pct"])
    print(f"股价强度(只用新高): {len(newh)} 行, 最新 {newh['high_pct'].iloc[-1]*100:.2f}%, 得分 {newh['股价强度得分'].iloc[-1]:.1f}")

    # ERP = 万得全A盈利收益率(1/PE_TTM) − 10年期国债收益率（按日期相减）
    inv_pe = block(44, 46).rename(columns={"val": "inv_pe"})   # 小数形式 0.0725 = 7.25%
    y10 = block(41, 42).rename(columns={"val": "yield10"})     # 百分数形式 1.71 = 1.71%
    erp = inv_pe.merge(y10, on="date", how="outer").sort_values("date").reset_index(drop=True)
    erp["yield10"] = erp["yield10"].ffill()                    # 国债缺最新日时顺延
    erp = erp.dropna(subset=["inv_pe"]).reset_index(drop=True)
    erp["erp"] = erp["inv_pe"] * 100.0 - erp["yield10"]        # 统一为百分数
    erp["ERP得分"] = 100.0 - rolling_percentile(erp["erp"])
    print(f"ERP: {len(erp)} 行, 最新 {erp['erp'].iloc[-1]:.3f}% "
          f"(1/PE {erp['inv_pe'].iloc[-1]*100:.2f}% − 10Y {erp['yield10'].iloc[-1]:.2f}%), "
          f"得分 {erp['ERP得分'].iloc[-1]:.1f}")

    # ---------- 2d. 避险需求：沪深300 (col19/20) vs 国债净价指数0322.BOC (col23/24) 20日回报差 → 242日百分位 ----------
    hs300 = block(19, 20).rename(columns={"val": "hs300"})
    bond = block(23, 24).rename(columns={"val": "bond"})
    safe = pd.merge(hs300, bond, on="date", how="inner").sort_values("date").reset_index(drop=True)
    safe["hs300_ret20"] = safe["hs300"].pct_change(20)
    safe["bond_ret20"] = safe["bond"].pct_change(20)
    safe["safehaven"] = safe["hs300_ret20"] - safe["bond_ret20"]
    safe["避险需求得分"] = rolling_percentile(safe["safehaven"])
    print(f"避险需求: {len(safe)} 行, 最新 股债20日回报差 {safe['safehaven'].iloc[-1]*100:.2f}%, 得分 {safe['避险需求得分'].iloc[-1]:.1f}")

    # ---------- 3. 沪深300 收盘（底稿 col19=日期 col20=收盘价，用于走势图） ----------
    px = block(19, 20).rename(columns={"val": "close"})

    # ---------- 4. 统一合并到日期轴（以成交量块为主轴，覆盖最全） ----------
    axis = amt[["date"]].copy()
    axis = axis.merge(amt[["date", "成交量得分", "amount_yi", "amount_ma20_yi"]], on="date", how="left")
    axis = axis.merge(newh[["date", "股价强度得分", "high_pct"]], on="date", how="left")
    axis = axis.merge(erp[["date", "erp", "ERP得分"]], on="date", how="left")
    axis = axis.merge(m[["date", "margin_ratio", "融资买入占比得分"]], on="date", how="left")
    axis = axis.merge(safe[["date", "避险需求得分", "safehaven"]], on="date", how="left")
    axis = axis.merge(px[["date", "close"]], on="date", how="left")
    axis = axis.sort_values("date").reset_index(drop=True)

    # ffill + 缺失填50（与生产逻辑一致；原始值列只ffill不填50）
    score_cols = ["成交量得分", "股价强度得分", "避险需求得分", "ERP得分", "融资买入占比得分"]
    for c in score_cols:
        axis[c] = axis[c].ffill().fillna(50.0)
    for c in ["erp", "margin_ratio", "amount_yi", "amount_ma20_yi", "high_pct", "safehaven", "close"]:
        if c in axis.columns:
            axis[c] = axis[c].ffill()

    # B = 5因子等权
    axis["FGI_B"] = axis[score_cols].mean(axis=1)
    axis["margin_ratio_pct"] = axis["margin_ratio"] * 100.0
    # 展示列统一为百分数口径：col8/col9 相除为小数（0.0076），×100 后 = 0.76（即0.76%）
    axis["high_pct_v"] = axis["high_pct"] * 100.0
    axis["safehaven_pct"] = axis["safehaven"] * 100.0

    # ---------- 7. 最新摘要 ----------
    last = axis.iloc[-1]
    last_cn = last["date"].strftime("%Y年%m月%d日")
    lb, em = classify(last["FGI_B"])
    print(f"\n方案B FGI({last['date'].strftime('%Y-%m-%d')}) = {last['FGI_B']:.1f} ({lb})")
    for c in score_cols:
        print(f"  {c}: {last[c]:.1f}")
    prev = axis["FGI_B"].iloc[-2]
    week = axis.loc[axis["date"] <= axis["date"].iloc[-1] - pd.Timedelta(days=7), "FGI_B"]
    month = axis.loc[axis["date"] <= axis["date"].iloc[-1] - pd.Timedelta(days=30), "FGI_B"]
    year = axis.loc[axis["date"] <= axis["date"].iloc[-1] - pd.Timedelta(days=365), "FGI_B"]
    hist = {"前一天": (prev, last["FGI_B"] - prev),
            "一周前": (week.iloc[-1], last["FGI_B"] - week.iloc[-1]),
            "一月前": (month.iloc[-1], last["FGI_B"] - month.iloc[-1]),
            "一年前": (year.iloc[-1], last["FGI_B"] - year.iloc[-1])}

    # ---------- 8. 输出数据CSV（核对用） ----------

    # ---------- 8. 输出数据CSV（核对用） ----------
    out = axis[["date", "FGI_B", "成交量得分", "ERP得分", "股价强度得分", "避险需求得分",
                "融资买入占比得分", "erp", "margin_ratio_pct", "amount_yi", "amount_ma20_yi",
                "high_pct_v", "safehaven_pct", "close"]].copy()
    out["date"] = out["date"].dt.strftime("%Y-%m-%d")
    csv_text = out.to_csv(index=False)
    if out_csv is not None:
        out.to_csv(out_csv, index=False, encoding="utf-8-sig")
        print(f"数据CSV: {out_csv}")

    # ---------- 9. 生成HTML（近一年，约242个交易日） ----------
    d1y = axis.tail(242).reset_index(drop=True)
    fmt = lambda s, n=2: ",".join(str(round(x, n)) for x in s)
    fmt_raw = lambda s: ",".join("null" if pd.isna(x) else str(round(x, 4)) for x in s)

    dates_js = [d.strftime("%m-%d") for d in d1y["date"]]
    fgi_b_js = fmt(d1y["FGI_B"].fillna(50))
    csi_js = fmt(d1y["close"], 2)
    erp_js = fmt_raw(d1y["erp"])
    erp_score_js = fmt(d1y["ERP得分"])
    amt_js = fmt(d1y["amount_yi"], 0)
    amt_ma_js = fmt(d1y["amount_ma20_yi"], 0)
    high_js = fmt(d1y["high_pct_v"], 2)
    strength_score_js = fmt(d1y["股价强度得分"])
    safe_js = fmt(d1y["safehaven_pct"], 2)
    margin_js = fmt(d1y["margin_ratio_pct"], 2)

    # 历史对比
    hist_html = ""
    for k, (v, d) in hist.items():
        up = d >= 0
        arrow = "↑" if up else "↓"
        color = "#e74c3c" if up else "#2ecc71"
        hist_html += (f'<div class="hist-item"><span class="hist-label">{k}</span>'
                      f'<span class="hist-val">{v:.0f} <span style="color:{color};font-size:14px">{arrow}{abs(d):.0f}</span></span></div>')

    gauge_arrow = min(100, max(0, last["FGI_B"]))

    # 因子「当前状态」动态说明（基于最新值生成，随每日数据自动更新）
    def score_state(s):
        if s < 20: return "极度恐惧"
        if s < 40: return "恐惧"
        if s < 60: return "中立"
        if s < 80: return "贪婪"
        return "极度贪婪"

    def pos_desc(sc):
        if sc < 20: return "近一年最低位附近"
        if sc < 40: return "近一年偏低水平"
        if sc < 60: return "近一年中等水平"
        if sc < 80: return "近一年偏高水平"
        return "近一年最高位附近"

    amt_dev = (last["amount_yi"] / last["amount_ma20_yi"] - 1.0) * 100.0

    _sc = last["成交量得分"]
    vol_logic = (f"目前两市日成交额约{last['amount_yi']:.0f}亿元，较20日均线"
                 f"{'负' if amt_dev < 0 else '正'}偏离{abs(amt_dev):.1f}%，处于{pos_desc(_sc)}。"
                 + ("缩量明显，投资者交投清淡、观望情绪浓厚，对市场偏谨慎看空。"
                    if _sc < 40 else
                    "交投活跃，投资者参与热情较高，情绪偏乐观。"
                    if _sc > 60 else
                    "量能平稳，市场情绪相对中性。"))

    _sc = last["ERP得分"]
    erp_logic = (f"目前ERP为{last['erp']:.2f}%（ERP高=股票性价比高），处于{pos_desc(100.0 - _sc)}。"
                 + ("股票相对债券性价比偏低、估值定价偏乐观，情绪偏贪婪。"
                    if _sc > 60 else
                    "股票相对债券性价比高、具备中长期配置价值，但市场情绪仍偏谨慎。"
                    if _sc < 40 else
                    "股债性价比处于近一年中位区间。"))

    _sc = last["股价强度得分"]
    str_logic = (f"目前创近一年新高个股占比{last['high_pct_v']:.2f}%，处于{pos_desc(_sc)}。"
                 + ("赚钱效应缺失，资金做多意愿不足，情绪偏恐惧。"
                    if _sc < 40 else
                    "市场赚钱效应较强，资金做多积极。"
                    if _sc > 60 else
                    "赚钱效应中等，市场情绪平稳。"))

    _sc = last["避险需求得分"]
    safe_logic = (f"目前股债20日回报差为{last['safehaven_pct']:+.2f}%"
                  f"（{'股票跑赢债券' if last['safehaven_pct'] >= 0 else '债券跑赢股票'}），处于{pos_desc(_sc)}。"
                  + ("资金涌入避险资产、风险偏好较低，情绪偏恐惧。"
                     if _sc < 40 else
                     "风险偏好回升，资金更倾向权益资产。"
                     if _sc > 60 else
                     "股债资金分布相对均衡。"))

    _sc = last["融资买入占比得分"]
    mrg_logic = (f"目前融资买入额占两市成交额{last['margin_ratio_pct']:.2f}%，处于{pos_desc(_sc)}。"
                 + ("杠杆资金明显收缩、参与意愿低，情绪偏恐惧。"
                    if _sc < 40 else
                    "杠杆资金较为活跃，情绪偏贪婪。"
                    if _sc > 60 else
                    "杠杆资金参与度适中。")
                 + "两融数据T+1披露，使用T-1日数据。")

    # ---------- 9. 因子页面数据（页面呈现由 dashboard_template.build_factor_blocks 完成） ----------
    factor_summary = [
        {
            "title": "📊 两市成交额（万得全A）",
            "legend_html": f'<div class="chart-legend"><span><i class="dot" style="background:#e74c3c"></i>日成交额 {last["amount_yi"]:.0f}亿</span><span><i class="dot" style="background:#f39c12"></i>20日均线 {last["amount_ma20_yi"]:.0f}亿</span></div>',
            "chart_id": "chart-volume",
            "bar_name": "成交量偏离", "bar_score": last["成交量得分"],
            "method_color": "#27ae60",
            "method_badge": f"当前{score_state(last['成交量得分'])}",
            "method_title": "两市成交额（万得全A）",
            "method_logic": vol_logic, "method_formula": "",
        },
        {
            "title": "📊 股权风险溢价 ERP（盈利收益率 − 10Y国债）",
            "legend_html": f'<div class="chart-legend"><span><i class="dot" style="background:#8e44ad"></i>ERP {last["erp"]:.2f}%</span></div>',
            "chart_id": "chart-erp",
            "bar_name": "ERP股权风险溢价", "bar_score": last["ERP得分"],
            "method_color": "#8e44ad",
            "method_badge": f"当前{score_state(last['ERP得分'])}",
            "method_title": "ERP股债性价比（反向评分）",
            "method_logic": erp_logic, "method_formula": "",
        },
        {
            "title": "📊 股价强度（创一年新高占比）",
            "legend_html": f'<div class="chart-legend"><span><i class="dot" style="background:#4a6cf7"></i>创新高占比 {last["high_pct_v"]:.2f}%</span></div>',
            "chart_id": "chart-strength",
            "bar_name": "股价强度", "bar_score": last["股价强度得分"],
            "method_color": "#4a6cf7",
            "method_badge": f"当前{score_state(last['股价强度得分'])}",
            "method_title": "股价强度（创一年新高占比）",
            "method_logic": str_logic, "method_formula": "",
        },
        {
            "title": "📊 避险需求（股债20日回报差）",
            "legend_html": f'<div class="chart-legend"><span><i class="dot" style="background:#fdcb6e"></i>股债20日回报差 {last["safehaven_pct"]:+.2f}%</span></div>',
            "chart_id": "chart-safehaven",
            "bar_name": "避险需求", "bar_score": last["避险需求得分"],
            "method_color": "#f39c12",
            "method_badge": f"当前{score_state(last['避险需求得分'])}",
            "method_title": "避险需求（股债回报差）",
            "method_logic": safe_logic, "method_formula": "",
        },
        {
            "title": "📊 融资买入占比（融资买入额 ÷ 两市成交额）",
            "legend_html": f'<div class="chart-legend"><span><i class="dot" style="background:#e17055"></i>融资买入占比 {last["margin_ratio_pct"]:.2f}%</span></div>',
            "chart_id": "chart-margin",
            "bar_name": "融资买入占比", "bar_score": last["融资买入占比得分"],
            "method_color": "#e17055",
            "method_badge": f"当前{score_state(last['融资买入占比得分'])}",
            "method_title": "融资买入占比（T-1日数据）",
            "method_logic": mrg_logic, "method_formula": "",
        },
    ]

    # ---------- 10. 渲染 HTML (页面呈现全部在 dashboard_template.py) ----------
    ctx = {
        "last_cn": last_cn,
        "last": last,
        "em": em,
        "lb": lb,
        "gauge_arrow": gauge_arrow,
        "hist_html": hist_html,
        "factor_summary": factor_summary,
        "dates_js": dates_js,
        "fgi_b_js": fgi_b_js,
        "csi_js": csi_js,
        "erp_js": erp_js,
        "amt_js": amt_js,
        "amt_ma_js": amt_ma_js,
        "high_js": high_js,
        "safe_js": safe_js,
        "margin_js": margin_js,
    }
    html = render_dashboard(ctx)
    if out_html is not None:
        out_html.write_text(html, encoding="utf-8")
        print(f"\nHTML已生成: {out_html} ({len(html)} bytes)")
    print(f"最新({last['date'].strftime('%m-%d')}): B={last['FGI_B']:.2f}")

    # ---------- 11. 返回结构化结果（供 API 入库：5因子得分 + 原始指标 + HTML/CSV 快照） ----------
    def _num(v, n: int = 2):
        try:
            fv = float(v)
        except (TypeError, ValueError):
            return None
        return None if pd.isna(fv) else round(fv, n)

    return {
        "trade_date": last["date"].strftime("%Y-%m-%d"),
        "trade_date_cn": last_cn,
        "fgi": _num(last["FGI_B"]),
        "label": lb,
        "emoji": em,
        "factors": {
            "score_volume": _num(last["成交量得分"]),
            "score_erp": _num(last["ERP得分"]),
            "score_strength": _num(last["股价强度得分"]),
            "score_safehaven": _num(last["避险需求得分"]),
            "score_margin": _num(last["融资买入占比得分"]),
        },
        "raw": {
            "erp": _num(last["erp"], 4),
            "margin_ratio_pct": _num(last["margin_ratio_pct"], 4),
            "amount_yi": _num(last["amount_yi"]),
            "amount_ma20_yi": _num(last["amount_ma20_yi"]),
            "high_pct": _num(last["high_pct_v"], 4),
            "safehaven_pct": _num(last["safehaven_pct"], 4),
            "close": _num(last["close"], 4),
        },
        "history": {k: {"value": _num(v), "delta": _num(d)} for k, (v, d) in hist.items()},
        "html": html,
        "csv": csv_text,
        "html_path": str(out_html) if out_html is not None else None,
        "csv_path": str(out_csv) if out_csv is not None else None,
    }


if __name__ == "__main__":
    _args = parse_args()
    generate_result(_args.data_xlsx, _args.out_dir)
