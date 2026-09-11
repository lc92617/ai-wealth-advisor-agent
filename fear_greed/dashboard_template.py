# -*- coding: utf-8 -*-
"""
A股恐惧贪婪指数 Dashboard HTML 模板（方案B · 5因子版）。

仅负责渲染：接收上下文数据 → 输出完整 HTML 字符串。
所有数据/计算逻辑请保持在 fear_greed_index_b.py。

用法：
    from dashboard_template import render_dashboard
    html = render_dashboard(ctx)
"""

# ---------------- 渲染入口 ----------------
def bar_color(score):
    """得分→条形颜色。<=40 偏恐惧(绿)；40~55 中立(橙)；>=55 偏贪婪(红)。"""
    if score <= 40:
        return "#27ae60"
    if score <= 55:
        return "#f39c12"
    return "#c0392b"


def build_factor_blocks(factor_summary):
    """把 5 个因子的纯数据列表渲染成 5 段 chart-section HTML。

    factor_summary 每项字段：
        title           : str  - 卡片标题（含 emoji）
        legend_html     : str  - 图例 HTML（chart-legend div）
        chart_id        : str  - echarts 容器 id
        bar_name        : str  - 得分条名称
        bar_score       : float- 得分条数值 (0-100)
        method_color    : str  - 方法说明左侧色条
        method_badge    : str  - 右上角小标签
        method_title    : str  - 方法说明标题
        method_logic    : str  - 方法说明文字
        method_formula  : str  - 方法公式（可空）
    """
    out = []
    for f in factor_summary:
        sc = f["bar_score"]
        w = max(2.0, min(100.0, sc))
        c = bar_color(sc)
        formula_html = (
            f'<div class="method-formula">{f["method_formula"]}</div>'
            if f.get("method_formula") else ""
        )
        out.append(f'''
    <div class="chart-section">
        <h3>{f["title"]}</h3>
        {f["legend_html"]}
        <div class="chart-box" id="{f["chart_id"]}"></div>
        <div class="chart-divider"></div>
        <div class="indicator-row">
            <div class="ind-label">
                <span class="ind-name">{f["bar_name"]}</span>
            </div>
            <div class="ind-bar-wrap">
                <div class="ind-bar" style="width:{w:.2f}%;background:{c}"></div>
            </div>
            <span class="ind-score" style="color:{c}">{sc:.0f}</span>
        </div>
        <div class="method-item" style="border-left-color:{f["method_color"]}">
            <span class="method-num" style="color:{f["method_color"]};background:{f["method_color"]}15">{f["method_badge"]}</span>
            <div class="method-title">{f["method_title"]}</div>
            <div class="method-logic">{f["method_logic"]}</div>
            {formula_html}
        </div>
    </div>''')
    return "".join(out)


def render_dashboard(ctx):
    """渲染完整 Dashboard HTML。

    ctx 字段：
        last_cn        : str                            - 形如 "2026年09月10日"
        last           : pd.Series                      - 最新一行（含 FGI_B / close / amount_yi 等）
        em, lb         : str                            - 表情符号与情绪标签
        gauge_arrow    : float                          - 仪表箭头百分比位置（0-100），已直接拼入 style
        hist_html      : str                            - 与历史同位比较的小HTML块
        factor_summary : list[dict]                     - 5 个因子的纯数据（由 build_factor_blocks 渲染）
        dates_js       : list[str]                      - 日期字符串列表 ["09-10", ...]
        fgi_b_js       : str                            - 恐惧贪婪指数，逗号拼接的数字串
        csi_js         : str                            - 沪深300，逗号拼接的数字串
        erp_js         : str                            - 股债利差ERP，逗号拼接（含 null）
        amt_js         : str                            - 成交额（亿），逗号拼接
        amt_ma_js      : str                            - 成交额20日均线，逗号拼接
        high_js        : str                            - 创新高占比，逗号拼接
        safe_js        : str                            - 股债20日回报差，逗号拼接
        margin_js      : str                            - 融资买入占比，逗号拼接
    """
    last = ctx["last"]
    em = ctx["em"]
    lb = ctx["lb"]
    last_cn = ctx["last_cn"]
    gauge_arrow = ctx["gauge_arrow"]
    hist_html = ctx["hist_html"]
    factor_blocks = build_factor_blocks(ctx["factor_summary"])
    dates_js = ctx["dates_js"]
    fgi_b_js = ctx["fgi_b_js"]
    csi_js = ctx["csi_js"]
    erp_js = ctx["erp_js"]
    amt_js = ctx["amt_js"]
    amt_ma_js = ctx["amt_ma_js"]
    high_js = ctx["high_js"]
    safe_js = ctx["safe_js"]
    margin_js = ctx["margin_js"]

    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>A股恐惧贪婪指数</title>
<script src="https://cdn.jsdelivr.net/npm/echarts@5.5.0/dist/echarts.min.js"></script>
<style>
*{{margin:0;padding:0;box-sizing:border-box}}
body{{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:#f4f6ff;color:#2d3436;min-height:100vh}}
.container{{max-width:480px;margin:0 auto;padding:20px 16px}}
.header{{text-align:center;padding:24px 0 8px}}
.header h1{{font-size:22px;font-weight:700;color:#4a6cf7;letter-spacing:4px}}
.header .date-heading{{font-size:18px;color:#4a6cf7;font-weight:600;margin-top:4px;letter-spacing:2px}}
.header .subtitle{{font-size:12px;color:#636e72;margin-top:2px}}
.version-tag{{display:inline-block;font-size:10px;color:#fff;background:linear-gradient(90deg,#8e44ad,#4a6cf7);border-radius:10px;padding:2px 10px;margin-top:6px;letter-spacing:1px}}
.gauge-section{{background:linear-gradient(135deg,#f0f4ff,#f8f0ff);border-radius:16px;padding:28px 24px;text-align:center;margin-bottom:18px;border:1px solid #e8e6ff;box-shadow:0 4px 20px rgba(74,108,247,0.08);position:relative;overflow:hidden}}
.gauge-section::before{{content:'';position:absolute;top:0;left:0;right:0;height:3px;background:linear-gradient(90deg,#e74c3c40,#4a6cf740,#a55eea40,#e74c3c40)}}
.gauge-value{{font-size:72px;font-weight:800;color:#4a6cf7;line-height:1.1}}
.gauge-emoji{{font-size:36px;margin-bottom:4px}}
.gauge-label{{font-size:20px;color:#4a6cf7;font-weight:700;margin:4px 0}}
.gauge-sub{{font-size:12px;color:#636e72;margin-top:2px}}
.meter{{height:8px;border-radius:4px;background:linear-gradient(to right,#2ecc71 0%,#27ae60 25%,#f39c12 50%,#e74c3c 75%,#c0392b 100%);margin:20px 0 4px;position:relative;box-shadow:inset 0 1px 3px rgba(0,0,0,0.1)}}
.meter-arrow{{position:absolute;top:-8px;width:20px;height:20px;background:#fff;border-radius:50%;border:3px solid #4a6cf7;box-shadow:0 0 12px #4a6cf760;transform:translateX(-50%);left:{gauge_arrow:.2f}%;transition:left 0.8s ease}}
.meter-labels{{display:flex;justify-content:space-between;font-size:10px;color:#636e72;padding:0 2px}}
.hist-compare{{display:flex;justify-content:space-around;margin-top:12px;padding-top:12px;border-top:1px solid #e8e6ff}}
.hist-item{{text-align:center;flex:1}}
.hist-label{{display:block;font-size:10px;color:#636e72;margin-bottom:2px}}
.hist-val{{display:block;font-size:18px;font-weight:700;color:#2d3436}}
.chart-section{{background:#ffffff;border-radius:16px;padding:20px 16px;margin-bottom:14px;border:1px solid #e8e6ff;box-shadow:0 2px 12px rgba(74,108,247,0.06)}}
.chart-section h3{{font-size:14px;color:#4a6cf7;margin-bottom:10px;font-weight:600}}
.chart-box{{width:100%;height:260px}}
.chart-divider{{height:1px;background:#e8e6ff;margin:14px 0 12px}}
.chart-legend{{display:flex;gap:16px;margin-bottom:8px;font-size:10px;color:#636e72}}
.chart-legend span{{display:flex;align-items:center;gap:4px}}
.chart-legend .dot{{display:inline-block;width:8px;height:8px;border-radius:50%}}
.indicator-row{{display:flex;align-items:center;margin-bottom:10px;gap:10px}}
.ind-label{{flex:0 0 158px;min-width:0}}
.ind-name{{display:block;font-size:13px;color:#2d3436;font-weight:500}}
.ind-desc{{display:block;font-size:10px;color:#636e72;margin-top:2px}}
.ind-bar-wrap{{flex:1;height:10px;background:#f0f0ff;border-radius:5px;overflow:hidden}}
.ind-bar{{height:100%;border-radius:5px;transition:width 0.6s ease;box-shadow:0 0 8px currentColor30}}
.ind-score{{flex:0 0 36px;text-align:right;font-size:16px;font-weight:800;color:#2d3436}}
.methodology-intro-box{{font-size:12px;color:#555;line-height:1.7;margin-bottom:14px;padding:12px 14px;background:#f8f9ff;border-radius:12px;border:1px solid #e8e6ff;border-left:3px solid #4a6cf7;box-shadow:0 2px 8px rgba(74,108,247,0.04)}}
.method-item{{background:#f8f9ff;border-radius:10px;padding:14px 16px;border-left:3px solid #ddd;margin-top:10px}}
.method-num{{display:inline-block;font-size:10px;color:#4a6cf7;background:#e8e6ff;border-radius:4px;padding:1px 6px;margin-right:8px;vertical-align:middle}}
.method-title{{font-size:13px;color:#2d3436;font-weight:600;margin-bottom:4px}}
.method-logic{{font-size:11px;color:#636e72;line-height:1.6}}
.method-formula{{font-size:10px;color:#999;font-family:monospace;margin-top:4px}}
.disclaimer{{font-size:10px;color:#999;text-align:center;padding:0 16px 24px;line-height:1.8}}
.disclaimer .advisor{{font-size:13px;color:#555;font-weight:600;margin-bottom:4px}}
.disclaimer .team{{font-size:11px;color:#777}}
.disclaimer .note{{font-size:10px;color:#aaa}}
.footer{{text-align:center;padding:16px 0;font-size:10px;color:#bbb}}
</style>
</head>
<body>
<div class="container">
    <div class="header">
        <h1>A股恐惧贪婪指数</h1>
        <div class="date-heading">{last_cn}</div>
        <div class="subtitle">5大指标 · 数据来源：Wind</div>
    </div>

    <div class="gauge-section">
        <div class="gauge-emoji">{em}</div>
        <div class="gauge-value">{last['FGI_B']:.1f}</div>
        <div class="gauge-label">{lb}</div>
        <div class="gauge-sub">Fear &amp; Greed Index</div>
        <div class="meter">
            <div class="meter-arrow"></div>
        </div>
        <div class="meter-labels">
            <span>0 极度恐惧</span><span>25 恐惧</span><span>50 中立</span><span>75 贪婪</span><span>100 极度贪婪</span>
        </div>
        <div class="hist-compare">
            {hist_html}
        </div>
    </div>

    <div class="methodology-intro-box">
        <b>A股情绪恐贪指数</b>是跟踪全市场投资者情绪的综合指标，取值区间0-100：<b>0-20 极度恐惧</b> · <b>20-40 恐惧</b> · <b>40-60 中立</b> · <b>60-80 贪婪</b> · <b>80-100 极度贪婪</b>，<b>越低越恐惧、越高越贪婪</b>。<br>
        指数基于<b>5大指标</b>构建，指标构成：<span style="color:#8e44ad">成交量、ERP股债性价比、股价强度、避险需求、融资买入占比</span>。
    </div>

    <!-- Chart 1: FGI vs 沪深300 -->
    <div class="chart-section">
        <h3>📈 恐惧贪婪指数 vs 沪深300</h3>
        <div class="chart-legend">
            <span><i class="dot" style="background:#f0c060"></i>恐惧贪婪指数 {last['FGI_B']:.1f}</span>
            <span><i class="dot" style="background:#4fc3f7"></i>沪深300 {last['close']:.2f}</span>
        </div>
        <div class="chart-box" id="chart-fgi"></div>
    </div>

    {factor_blocks}

    <div class="disclaimer">
        <div class="advisor">投资顾问：黄欢 &nbsp;登记编号：S0800611040012</div>
        <div class="team">西部证券宝鸡金台大道投顾团队</div>
        <div class="note">免责声明：基础数据源自Wind。所载内容和数据仅供投资者作参考之用，不构成投资建议。</div>
    </div>

    <div class="footer">
        A股恐惧贪婪指数 · <span id="gen-time"></span>
    </div>
</div>

<script>
var dates = [{",".join(f'"{d}"' for d in dates_js)}];

function initChart(domId) {{
    return echarts.init(document.getElementById(domId));
}}
function baseGrid() {{
    return {{ left: 52, right: 16, top: 8, bottom: 28 }};
}}
function baseXAxis() {{
    return {{
        type: 'category',
        data: dates,
        axisLabel: {{ color: '#636e72', fontSize: 10, interval: Math.max(1, Math.floor(dates.length/6)) }},
        axisLine: {{ lineStyle: {{ color: '#e8e6ff' }} }},
        axisTick: {{ show: false }}
    }};
}}
function lineSeries(data, name, color, yAxisIndex, areaColor) {{
    var s = {{
        name: name, type: 'line', data: data, yAxisIndex: yAxisIndex || 0,
        lineStyle: {{ color: color, width: 1.5 }}, itemStyle: {{ color: color }},
        symbol: 'none', smooth: true
    }};
    if (areaColor) {{
        s.areaStyle = {{ color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
            {{ offset: 0, color: areaColor }}, {{ offset: 1, color: 'rgba(0,0,0,0)' }} ]) }};
    }}
    return s;
}}

// ===== Chart 1: FGI + 沪深300 =====
(function() {{
    var c = initChart('chart-fgi');
    c.setOption({{
        tooltip: {{
            trigger: 'axis', backgroundColor: '#ffffff', borderColor: '#e8e6ff',
            textStyle: {{ color: '#2d3436', fontSize: 11 }},
            formatter: function(params) {{
                var b = params[0].value, sh = params[1].value;
                var emo = b < 20 ? '😱极度恐惧' : b < 40 ? '😟恐惧' : b < 60 ? '😐中立' : b < 80 ? '😤贪婪' : '🤩极度贪婪';
                return '<b>' + params[0].axisValue + '</b><br/>恐惧贪婪指数: ' + (b != null ? b.toFixed(1) : '-') + ' ' + emo +
                       '<br/>沪深300: ' + (sh != null ? sh.toFixed(2) : '-');
            }}
        }},
        grid: {{ left: 48, right: 52, top: 8, bottom: 28 }},
        xAxis: baseXAxis(),
        yAxis: [
            {{ type: 'value', name: 'FGI', min: 0, max: 100, nameTextStyle: {{ color: '#f0c060', fontSize: 10 }}, axisLabel: {{ color: '#f0c060', fontSize: 10 }}, splitLine: {{ lineStyle: {{ color: '#f0f0ff' }} }} }},
            {{ type: 'value', name: '沪深300', scale: true, nameTextStyle: {{ color: '#4fc3f7', fontSize: 10 }}, axisLabel: {{ color: '#4fc3f7', fontSize: 10 }}, splitLine: {{ show: false }} }}
        ],
        series: [
            {{
                name: '恐惧贪婪指数', type: 'line', data: [{fgi_b_js}], yAxisIndex: 0,
                lineStyle: {{ color: '#f0c060', width: 2 }}, itemStyle: {{ color: '#f0c060' }},
                symbol: 'none', smooth: true,
                areaStyle: {{ color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
                    {{ offset: 0, color: 'rgba(240,192,96,0.2)' }}, {{ offset: 1, color: 'rgba(0,0,0,0)' }} ]) }},
                markLine: {{ silent: true, symbol: 'none', lineStyle: {{ color: '#555', type: 'dashed', width: 1 }},
                    data: [{{ yAxis: 50, label: {{ formatter: '50 中立', color: '#636e72', fontSize: 10 }} }}] }}
            }},
            {{
                name: '沪深300', type: 'line', data: [{csi_js}], yAxisIndex: 1,
                lineStyle: {{ color: '#4fc3f7', width: 1.5 }}, itemStyle: {{ color: '#4fc3f7' }},
                symbol: 'none', smooth: true
            }}
        ]
    }});
    window.addEventListener('resize', function() {{ c.resize(); }});
}})();

// ===== Chart 2: 两市成交额 =====
(function() {{
    var c = initChart('chart-volume');
    c.setOption({{
        tooltip: {{
            trigger: 'axis', backgroundColor: '#ffffff', borderColor: '#e8e6ff',
            textStyle: {{ color: '#2d3436', fontSize: 11 }},
            formatter: function(params) {{
                var raw = params[0].value, ma = params[1].value;
                return '<b>' + params[0].axisValue + '</b><br/>成交额: ' + (raw != null ? raw.toFixed(0) + '亿' : '-') + '<br/>20日均: ' + (ma != null ? ma.toFixed(0) + '亿' : '-');
            }}
        }},
        grid: baseGrid(), xAxis: baseXAxis(),
        yAxis: [{{ type: 'value', axisLabel: {{ color: '#e74c3c', fontSize: 10, formatter: function(v) {{ return v.toFixed(0) + '亿'; }} }}, splitLine: {{ lineStyle: {{ color: '#f0f0ff' }} }} }}],
        series: [
            lineSeries([{amt_js}], '成交额(亿)', '#e74c3c', 0, 'rgba(231,76,60,0.12)'),
            {{
                name: '20日均线', type: 'line', data: [{amt_ma_js}],
                lineStyle: {{ color: '#f39c12', width: 1.5, type: 'dashed' }}, itemStyle: {{ color: '#f39c12' }},
                symbol: 'none', smooth: true
            }}
        ]
    }});
    window.addEventListener('resize', function() {{ c.resize(); }});
}})();

// ===== Chart 3: ERP =====
(function() {{
    var c = initChart('chart-erp');
    c.setOption({{
        tooltip: {{
            trigger: 'axis', backgroundColor: '#ffffff', borderColor: '#e8e6ff',
            textStyle: {{ color: '#2d3436', fontSize: 11 }},
            formatter: function(params) {{
                var v = params[0].value;
                return '<b>' + params[0].axisValue + '</b><br/>ERP: ' + (v != null ? v.toFixed(2) + '%' : '-');
            }}
        }},
        grid: baseGrid(), xAxis: baseXAxis(),
        yAxis: [{{ type: 'value', name: '%', min: function(v) {{ var pad = (v.max - v.min) * 0.1; return Math.floor((v.min - pad) * 10) / 10; }}, max: function(v) {{ var pad = (v.max - v.min) * 0.1; return Math.ceil((v.max + pad) * 10) / 10; }}, axisLabel: {{ color: '#8e44ad', fontSize: 10, formatter: '{{value}}%' }}, splitLine: {{ lineStyle: {{ color: '#f0f0ff' }} }} }}],
        series: [lineSeries([{erp_js}], 'ERP(%)', '#8e44ad', 0, 'rgba(142,68,173,0.12)')]
    }});
    window.addEventListener('resize', function() {{ c.resize(); }});
}})();

// ===== Chart 4: 股价强度 =====
(function() {{
    var c = initChart('chart-strength');
    c.setOption({{
        tooltip: {{
            trigger: 'axis', backgroundColor: '#ffffff', borderColor: '#e8e6ff',
            textStyle: {{ color: '#2d3436', fontSize: 11 }},
            formatter: function(params) {{
                var hi = params[0].value;
                return '<b>' + params[0].axisValue + '</b><br/>创新高占比: ' + (hi != null ? hi.toFixed(2) + '%' : '-');
            }}
        }},
        grid: baseGrid(), xAxis: baseXAxis(),
        yAxis: {{ type: 'value', name: '%', axisLabel: {{ color: '#a29bfe', fontSize: 10, formatter: '{{value}}%' }}, splitLine: {{ lineStyle: {{ color: '#f0f0ff' }} }} }},
        series: [
            lineSeries([{high_js}], '创新高占比(%)', '#4a6cf7', 0, 'rgba(74,108,247,0.10)')
        ]
    }});
    window.addEventListener('resize', function() {{ c.resize(); }});
}})();

// ===== Chart 5: 避险需求 =====
(function() {{
    var c = initChart('chart-safehaven');
    c.setOption({{
        tooltip: {{
            trigger: 'axis', backgroundColor: '#ffffff', borderColor: '#e8e6ff',
            textStyle: {{ color: '#2d3436', fontSize: 11 }},
            formatter: function(params) {{
                var v = params[0].value;
                var tag = v != null ? (v >= 0 ? '股优于债' : '债优于股') : '';
                return '<b>' + params[0].axisValue + '</b><br/>回报差: ' + (v != null ? v.toFixed(2) + '%' : '-') + ' ' + tag;
            }}
        }},
        grid: baseGrid(), xAxis: baseXAxis(),
        yAxis: [{{ type: 'value', axisLabel: {{ color: '#fdcb6e', fontSize: 10, formatter: function(v) {{ return v.toFixed(1) + '%'; }} }}, splitLine: {{ lineStyle: {{ color: '#f0f0ff' }} }} }}],
        series: [lineSeries([{safe_js}], '股债回报差(%)', '#fdcb6e', 0, 'rgba(253,203,110,0.12)')]
    }});
    window.addEventListener('resize', function() {{ c.resize(); }});
}})();

// ===== Chart 6: 融资买入占比 =====
(function() {{
    var c = initChart('chart-margin');
    c.setOption({{
        tooltip: {{
            trigger: 'axis', backgroundColor: '#ffffff', borderColor: '#e8e6ff',
            textStyle: {{ color: '#2d3436', fontSize: 11 }},
            formatter: function(params) {{
                var v = params[0].value;
                return '<b>' + params[0].axisValue + '</b><br/>融资买入占比: ' + (v != null ? v.toFixed(2) + '%' : '-');
            }}
        }},
        grid: baseGrid(), xAxis: baseXAxis(),
        yAxis: [{{ type: 'value', name: '%', min: function(v) {{ var pad = (v.max - v.min) * 0.1; return Math.floor((v.min - pad) * 10) / 10; }}, max: function(v) {{ var pad = (v.max - v.min) * 0.1; return Math.ceil((v.max + pad) * 10) / 10; }}, axisLabel: {{ color: '#e17055', fontSize: 10, formatter: '{{value}}%' }}, splitLine: {{ lineStyle: {{ color: '#f0f0ff' }} }} }}],
        series: [lineSeries([{margin_js}], '融资买入占比(%)', '#e17055', 0, 'rgba(225,112,85,0.12)')]
    }});
    window.addEventListener('resize', function() {{ c.resize(); }});
}})();

document.getElementById('gen-time').textContent = new Date().toLocaleString('zh-CN', {{ hour12: false }});
</script>
</body>
</html>"""
