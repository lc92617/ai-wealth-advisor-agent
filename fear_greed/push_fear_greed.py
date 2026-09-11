#!/usr/bin/env python3
# -*- coding: utf-8 -*-

"""
推送恐惧贪婪指数报告到企业微信。

该脚本通过 wework_client 发送「文本卡片 / Markdown」消息，
卡片跳转链接指向后端独立报告页（无需鉴权）：
    {BASE_URL}/fear-greed/report/{trade_date}
    {BASE_URL}/fear-greed/report/latest

用法：
    # 推送最新一日（默认 textcard）
    python push_fear_greed.py

    # 推送指定交易日
    python push_fear_greed.py 2026-09-10

    # 指定接收人/部门/标签
    python push_fear_greed.py --touser User1 --toparty 2 --totag 3

    # 公网 base URL（企微用户点击后访问的地址）
    python push_fear_greed.py --base-url https://ai.company.com/wealth-advisor

    # 使用 Markdown 类型（更轻量，纯文本带链接）
    python push_fear_greed.py --markdown

环境变量（与 wework_client 一致）：
    WEWORK_CORP_ID, WEWORK_CORP_SECRET, WEWORK_AGENT_ID
    FEAR_GREED_PUBLIC_BASE_URL    - 报告页公网 base（默认 http://localhost:8002）
    FEAR_GREED_PUBLIC_TOKEN       - 报告页共享令牌（与后端 FEAR_GREED_PUBLIC_TOKEN 对应）
    FEAR_GREED_API_BASE           - 后端 API base（默认 http://localhost:8002/api/v1）
    FEAR_GREED_API_KEY            - 后端 API Key（用于查询 /latest 获取 FGI 数值）
    WEWORK_TOUSER, WEWORK_TOPARTY, WEWORK_TOTAG
"""

import argparse
import logging
import os
import sys

import requests

from client.wework_client import get_wework_client

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
)
logger = logging.getLogger("push_fear_greed")


# ---------- 后端 API 工具 ----------

def _headers(api_key: str) -> dict:
    return {"X-API-Key": api_key} if api_key else {}


def fetch_latest(api_base: str, api_key: str):
    """拉取最新一日的恐惧贪婪指数元信息（不含 HTML 全文）"""
    url = f"{api_base.rstrip('/')}/fear-greed/latest"
    r = requests.get(url, headers=_headers(api_key), timeout=15)
    if r.status_code == 404:
        return None
    r.raise_for_status()
    return r.json()


def fetch_by_date(api_base: str, api_key: str, trade_date: str):
    """拉取指定交易日的元信息"""
    url = f"{api_base.rstrip('/')}/fear-greed/{trade_date}"
    r = requests.get(url, headers=_headers(api_key), timeout=15)
    if r.status_code == 404:
        return None
    r.raise_for_status()
    return r.json()


# ---------- URL 与消息体构造 ----------

def build_report_url(base_url: str, trade_date: str, token: str = "") -> str:
    base = base_url.rstrip("/")
    url = f"{base}/fear-greed/report/{trade_date}"
    if token:
        return f"{url}?t={token}"
    return url


def _fmt(v, digits: int = 1) -> str:
    if v is None:
        return "--"
    try:
        return f"{float(v):.{digits}f}"
    except (TypeError, ValueError):
        return str(v)


def build_textcard(record: dict, report_url: str) -> dict:
    """构造 textcard 消息体"""
    fgi = _fmt(record.get("fgi"))
    label = record.get("label", "")
    emoji = record.get("emoji", "")
    date = record.get("trade_date", "")
    description = (
        f"{date}  A股恐惧贪婪指数（方案B · 5因子等权）\n"
        f"FGI  {fgi}  {emoji} {label}\n"
        "点击下方按钮查看完整报告：5 因子得分 + 近一年走势 + 历史对比"
    )
    return {
        "title": f"📈 A股恐惧贪婪指数  {date}",
        "description": description,
        "url": report_url,
        "btntxt": "查看完整报告",
    }


def build_markdown(record: dict, trade_date: str, report_url: str) -> str:
    """构造 markdown 消息体"""
    fgi = _fmt(record.get("fgi"))
    label = record.get("label", "")
    emoji = record.get("emoji", "")
    return (
        f"### 📈 A股恐惧贪婪指数  {trade_date}\n"
        f"> **FGI  {fgi}**  {emoji} {label}\n\n"
        f"5 因子等权 · 近一年走势与历史对比\n"
        f"[👉 查看完整报告]({report_url})"
    )


# ---------- 主流程 ----------

def resolve_record(args) -> tuple[str, dict | None]:
    """根据入参解析出 (trade_date, record)；record 可能为 None（无 API Key 时）"""
    if args.trade_date:
        trade_date = args.trade_date
        record = fetch_by_date(args.api_base, args.api_key, trade_date) if args.api_key else None
        return trade_date, record

    if not args.api_key:
        logger.warning("未提供 --api-key，无法拉取最新一日元信息；将使用 /latest 链接")
        return "latest", None

    record = fetch_latest(args.api_base, args.api_key)
    if record is None:
        logger.error("后端暂无任何恐惧贪婪指数数据，请先调用 /api/v1/fear-greed/generate")
        sys.exit(1)
    return record.get("trade_date"), record


def main():
    p = argparse.ArgumentParser(description="推送恐惧贪婪指数报告到企业微信")
    p.add_argument("trade_date", nargs="?", help="交易日 YYYY-MM-DD；省略则推送最新一日")
    p.add_argument("--api-base", default=os.getenv("FEAR_GREED_API_BASE", "http://localhost:8002/api/v1"),
                   help="后端 API base")
    p.add_argument("--api-key", default=os.getenv("FEAR_GREED_API_KEY", ""),
                   help="后端 API Key（可选；无则跳过元信息查询）")
    p.add_argument("--base-url", default=os.getenv("FEAR_GREED_PUBLIC_BASE_URL", "http://localhost:8002"),
                   help="报告页公网可访问的 base URL")
    p.add_argument("--token", default=os.getenv("FEAR_GREED_PUBLIC_TOKEN", ""),
                   help="报告页共享令牌（与后端 FEAR_GREED_PUBLIC_TOKEN 对应）")
    p.add_argument("--touser", default=os.getenv("WEWORK_TOUSER", "@all"))
    p.add_argument("--toparty", default=os.getenv("WEWORK_TOPARTY", ""))
    p.add_argument("--totag", default=os.getenv("WEWORK_TOTAG", ""))
    p.add_argument("--agent-id", type=int, default=None, help="应用 AgentId（默认读 WEWORK_AGENT_ID）")
    p.add_argument("--markdown", action="store_true", help="改用 markdown 类型（更轻量）")
    args = p.parse_args()

    trade_date, record = resolve_record(args)
    logger.info("准备推送交易日: %s", trade_date)

    report_url = build_report_url(args.base_url, trade_date, args.token)
    logger.info("报告 URL: %s", report_url)

    client = get_wework_client()
    if not client.configured:
        logger.error("未配置 WEWORK_CORP_ID / WEWORK_CORP_SECRET，请先在 .env 中配置")
        sys.exit(1)

    if args.markdown:
        md = build_markdown(record or {}, trade_date, report_url)
        result = client.send(
            "markdown",
            agent_id=args.agent_id,
            touser=args.touser, toparty=args.toparty, totag=args.totag,
            content=md,
        )
    else:
        if record is None:
            record = {"trade_date": trade_date}
        card = build_textcard(record, report_url)
        result = client.send(
            "textcard",
            agent_id=args.agent_id,
            touser=args.touser, toparty=args.toparty, totag=args.totag,
            **card,
        )

    logger.info("推送成功 | msgid=%s", result.get("msgid") or result.get("response_code") or result)


if __name__ == "__main__":
    main()
