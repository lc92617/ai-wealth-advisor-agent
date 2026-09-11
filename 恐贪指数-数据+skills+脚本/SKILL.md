---
name: fear-greed-index
description: A股恐惧贪婪指数查询。返回最新FGI数值、5大指标得分、与前一日对比分析。触发词：恐惧贪婪指数、恐贪、FGI。当用户想查询A股市场情绪时使用此技能。
agent_created: true
---

# A股恐惧贪婪指数查询

查询并分析最新的 A 股市场情绪指标。

## 数据来源

- Wind Excel 数据底稿（**用户手动刷新Wind数据**，COM自动化不稳定已弃用）
- 输出 CSV：`C:\Users\admin\WorkBuddy\2026-06-26-16-37-54\output\fear_greed_index.csv`
- Excel底稿路径：`C:\工作文件\研投顾一体化\AI相关需求\恐慌贪婪指数\恐慌贪婪指数计算数据底稿_修改.xlsx`

## 日常更新流程

1. 用户手动打开Excel底稿，等Wind公式刷新，保存关闭
2. 助手更新 CUTOFF_DATE 并运行 `fear_greed_index.py`
3. 16:00 定时任务自动检查Excel修改时间→截图→企微推送"恐贪指数"标签组
4. 如果Excel未更新，定时任务自动暂停并发企微提醒（仅朱陆莹个人）
5. 企微配置：corpid=ww1a726d5db0e2887b, agentid=1000124, totag=123（与每日叙事热榜同一应用）

## 企微推送（push_fgi_wecom.js，2026-08-13 起）

- 命令：`node push_fgi_wecom.js [cloudstudio_base_url]`
- 海报 PNG 通过 `media/uploadimg` 上传企微 CDN（wework.qpic.cn），mpnews 正文引用 CDN 链接，**不依赖 CloudStudio 部署**
- cloudstudio_base_url 为可选参数，仅用于 content_source_url 跳转链接；不传则只推海报卡片
- 推送目标：totag=123（恐贪指数标签组，mpnews 图文卡片）
- 错误提醒：touser=zhuluying（仅朱陆莹个人，text 文本）——两者严格区分

## 工作流程

### 第一步：读取最新数据

读取 CSV 最后两行（最新一日 + 前一日）：

```python
import pandas as pd

csv_path = r"C:\Users\admin\WorkBuddy\2026-06-26-16-37-54\output\fear_greed_index.csv"
df = pd.read_csv(csv_path, names=['date', 'iv', 'volume', 'premium', 'strength', 'safe_haven', 'fgi', 'label'])
df = df.sort_values('date').tail(2)

latest = df.iloc[-1]
prev = df.iloc[-2]
```

### 第二步：计算变化方向

```python
def direction(curr, prev):
    if curr > prev + 3:
        return '↑'
    elif curr < prev - 3:
        return '↓'
    return '→'

changes = {
    'iv': direction(latest['iv'], prev['iv']),
    'volume': direction(latest['volume'], prev['volume']),
    'premium': direction(latest['premium'], prev['premium']),
    'strength': direction(latest['strength'], prev['strength']),
    'safe_haven': direction(latest['safe_haven'], prev['safe_haven']),
}
```

### 第三步：输出分析报告

按以下格式输出：

**{日期} 恐惧贪婪指数**

- FGI = {fgi}（{label}）
- 各指标：波动率 {iv} / 成交量 {volume} / IF升贴水 {premium} / 股价强度 {strength} / 避险需求 {safe_haven}
- 较前一日变化：波动率 {iv变化} / 成交量 {volume变化} / IF升贴水 {premium变化} / 股价强度 {strength变化} / 避险需求 {safe_haven变化}

### 指标说明

| 指标 | 说明 |
|------|------|
| 波动率 | 50ETF隐含波动率(IV)，越高越恐惧 |
| 成交量 | 万得全A成交额偏离20日均线，越低越恐惧 |
| IF升贴水 | IF年化升贴水率，贴水越深越恐惧 |
| 股价强度 | 新高-新低占比合成，越少新高越多新低越恐惧 |
| 避险需求 | 股债20日回报差，股票跑输债券越多越恐惧 |

### 评分区间

- 0-25：极度恐惧（深绿）
- 25-40：恐惧（浅绿）
- 40-55：中立（橙色）
- 55-75：贪婪（红色）
- 75-100：极度贪婪（深红）

## 输出示例

```
2026-07-20 恐惧贪婪指数

FGI = 8.2（极度恐惧），较7/17的8.8继续下探

| 指标 | 7/17 | 7/20 | 变化 |
|------|------|------|------|
| 波动率(IV) | 12.4 | 4.1 | ↓↓ |
| 成交量 | 13.6 | 19.0 | ↑ |
| IF升贴水 | 15.3 | 15.7 | → |
| 股价强度 | 2.9 | 2.1 | ↓ |
| 避险需求 | 0.0 | 0.0 | → |

上证 3796，极端信号：
- 波动率 4.1 分——IV 飙到 21.4%，恐慌性升波
- 避险需求 0 分——股债20日差-9.12%，连续触底
- 股价强度 2.1 分——新低611只，占比11.92%
```
