#!/usr/bin/env python3
# -*- coding: utf-8 -*-

"""
MCP 多层知识融合客户端

提供关键词路由、多工具聚合、异常降级能力，可被各 Agent 复用。
配置来源：config.py 中的 ApiConfig（MCP_API_BASE / MCP_AUTH_TOKEN / AUTH_COOKIE）。
"""

import json
import logging
from typing import Dict, List, Optional

logger = logging.getLogger(__name__)


class McpClient:
    """MCP 多层知识融合客户端，提供关键词路由、多工具聚合、异常降级"""

    # 默认 Flow ID 映射（可被各 Agent 覆盖）
    DEFAULT_FLOW_IDS: Dict[str, str] = {
        "finance": "24839",       # 金融数据查询（宏观/财务/行情/交易）
        "static": "24903",        # 券商业务查询（开户/权限/规则）
        "information": "24840",   # 个股最新资讯
        "search": "24864",        # 通用搜索引擎
    }

    # 默认关键词触发表
    DEFAULT_KEYWORD_MAP: Dict[str, List[str]] = {
        "finance": [
            "股票", "基金", "行情", "涨跌", "净值", "收益率", "财务", "市盈率",
            "市净率", "K线", "指数", "美股", "港股", "期货", "可转债", "宏观",
            "GDP", "CPI", "PMI", "利率", "汇率", "大宗商品", "成交量", "换手率",
            "估值", "财报", "营收", "利润", "资产负债", "现金流", "ROE", "ROA",
            "PE", "PB", "EPS", "自选股", "持仓", "账户", "资金", "仓位",
        ],
        "information": [
            "新闻", "资讯", "最新", "动态", "公告", "消息", "事件", "热点",
            "传闻", "报道", "快讯", "研报", "分析", "点评",
        ],
        "static": [
            "开户", "销户", "权限", "营业部", "业务办理", "办理", "开通",
            "关闭", "申请", "流程", "手续", "材料", "证件",
        ],
        "search": [],  # 通用搜索作为兜底，无特定关键词
    }

    # 工具中文标签
    TOOL_LABELS: Dict[str, str] = {
        "finance": "金融数据",
        "static": "券商业务",
        "information": "最新资讯",
        "search": "通用搜索",
    }

    def __init__(
        self,
        flow_ids: Optional[Dict[str, str]] = None,
        keyword_map: Optional[Dict[str, List[str]]] = None,
        timeout: int = 120,
        result_max_len: int = 2000,
    ):
        """
        初始化 MCP 客户端，支持自定义 flow_id 和关键词表
        :param flow_ids: 覆盖默认 Flow ID 映射，未覆盖的项保留默认值
        :param keyword_map: 覆盖默认关键词触发表，未覆盖的项保留默认值
        :param timeout: 单次 HTTP 请求超时（秒）
        :param result_max_len: 单工具结果最大字符数，超出截断
        """
        # 合并自定义配置与默认配置
        self._flow_ids = {**self.DEFAULT_FLOW_IDS, **(flow_ids or {})}
        self._keyword_map = {**self.DEFAULT_KEYWORD_MAP, **(keyword_map or {})}
        self._timeout = timeout
        self._result_max_len = result_max_len

        # 延迟加载配置与 requests，避免缺失时直接降级
        self._config = None
        self._requests = None
        self._available = False
        self._init_backend()

    def _init_backend(self) -> None:
        """加载 config 与 requests，任一失败则标记不可用"""
        try:
            import requests  # noqa: F401
            from config import get_config
            cfg = get_config()
            self._config = cfg
            self._requests = requests
            self._available = bool(
                cfg.api.mcp_api_base
                and cfg.api.mcp_auth_token
                and cfg.api.mcp_cookie
            )
            if self._available:
                logger.info(
                    "[MCP] 初始化成功 | api_base=%s | flow_ids=%s | timeout=%ss",
                    cfg.api.mcp_api_base, self._flow_ids, self._timeout,
                )
            else:
                logger.warning(
                    "[MCP] 初始化降级：配置不完整 | api_base=%s | token=%s | cookie=%s",
                    bool(cfg.api.mcp_api_base),
                    bool(cfg.api.mcp_auth_token),
                    bool(cfg.api.mcp_cookie),
                )
        except (ImportError, ValueError, Exception) as e:
            logger.warning("[MCP] 后端初始化失败，降级为不可用: %s", str(e))
            self._available = False
            self._config = None
            self._requests = None

    @property
    def available(self) -> bool:
        """MCP 是否可用（配置齐全且依赖已加载）"""
        return self._available

    @property
    def flow_ids(self) -> Dict[str, str]:
        """当前生效的 Flow ID 映射"""
        return dict(self._flow_ids)

    @property
    def keyword_map(self) -> Dict[str, List[str]]:
        """当前生效的关键词触发表"""
        return {k: list(v) for k, v in self._keyword_map.items()}

    def match_tools(self, query: str) -> List[str]:
        """
        根据关键词路由，返回应调用的工具类型列表（不含 search 兜底）
        :param query: 用户查询文本
        :return: 命中的工具类型列表，如 ["finance", "information"]
        """
        matched: List[str] = []
        matched_keywords: Dict[str, List[str]] = {}
        for tool_type, keywords in self._keyword_map.items():
            if tool_type == "search":
                continue  # 通用搜索单独处理
            hits = [kw for kw in keywords if kw in query]
            if hits:
                matched.append(tool_type)
                matched_keywords[tool_type] = hits
        if matched:
            logger.info(
                "[MCP] 关键词路由命中 | query=%s | tools=%s | keywords=%s",
                query[:50], matched, matched_keywords,
            )
        else:
            logger.debug("[MCP] 关键词路由未命中 | query=%s", query[:50])
        return matched

    def search(self, query: str, tool_type: str) -> Optional[str]:
        """
        单工具搜索
        :param query: 用户查询
        :param tool_type: 工具类型（finance/static/information/search）
        :return: 格式化的 MCP 结果，无结果时返回 None
        """
        flow_id = self._flow_ids.get(tool_type)
        if not flow_id:
            logger.warning("[MCP] 工具类型未配置 flow_id: %s", tool_type)
            return None
        logger.info(
            "[MCP] 调用工具 | tool=%s | flow_id=%s | query=%s",
            tool_type, flow_id, query[:50],
        )
        raw = self._call_api(flow_id, query)
        if not raw:
            logger.info("[MCP] 工具返回空 | tool=%s | flow_id=%s", tool_type, flow_id)
            return None
        label = self.TOOL_LABELS.get(tool_type, tool_type)
        logger.info(
            "[MCP] 工具返回成功 | tool=%s | flow_id=%s | raw_len=%d",
            tool_type, flow_id, len(raw),
        )
        return self.format_result(raw, label, self._result_max_len)

    def auto_search(self, query: str) -> Optional[str]:
        """
        自动关键词匹配 → 多工具调用 → 聚合结果
        :param query: 用户查询
        :return: 聚合后的 MCP 上下文文本，无结果时返回 None
        """
        if not self._available:
            logger.info("[MCP] auto_search 跳过：MCP 不可用 | query=%s", query[:50])
            return None

        matched_tools = self.match_tools(query)
        # 若无特定工具匹配，不触发 MCP（避免对纯法规类问题无谓调用）
        if not matched_tools:
            logger.info("[MCP] auto_search 跳过：无关键词命中 | query=%s", query[:50])
            return None

        logger.info(
            "[MCP] auto_search 开始 | query=%s | tools=%s",
            query[:50], matched_tools,
        )

        # 顺序调用匹配的工具（每个工具独立超时）
        results: List[str] = []
        for tool_type in matched_tools:
            mcp_result = self.search(query, tool_type)
            if mcp_result:
                results.append(mcp_result)

        # 若特定工具无结果，尝试通用搜索兜底
        if not results:
            logger.info("[MCP] 特定工具无结果，尝试通用搜索兜底 | query=%s", query[:50])
            general = self.search(query, "search")
            if general:
                results.append(general)

        if not results:
            logger.warning("[MCP] auto_search 全部工具无结果 | query=%s", query[:50])
            return None

        logger.info(
            "[MCP] auto_search 完成 | query=%s | 成功工具数=%d | 聚合长度=%d",
            query[:50], len(results), len("\n\n---\n\n".join(results)),
        )
        return "\n\n---\n\n".join(results)

    def _call_api(self, flow_id: str, query: str) -> Optional[str]:
        """
        底层 HTTP 调用 + 返回解析（与 api.py call_mcp_api + format_mcp_result 保持一致）
        :param flow_id: MCP 工作流 ID
        :param query: 用户查询
        :return: MCP 返回的文本结果，失败时返回 None
        """
        if not self._available or not self._config or not self._requests:
            return None
        try:
            url = self._config.api.mcp_api_base
            params = {
                "mode": "WORK_FLOW",
                "releaseState": "1",
                "debugStream": "false",
                "sessionId": "1",
                "flowId": flow_id,
                "inputVariableValue": json.dumps(
                    {"query": query}, ensure_ascii=False
                ),
            }
            headers = {
                "Authorization": f"Bearer {self._config.api.mcp_auth_token}",
                "Cookie": self._config.api.mcp_cookie,
                "Content-Type": "application/json",
            }
            logger.debug(
                "[MCP] HTTP 请求 | url=%s | flow_id=%s | params=%s",
                url, flow_id, params,
            )
            resp = self._requests.get(
                url, params=params, headers=headers,
                timeout=self._timeout, allow_redirects=True,
            )
            resp.raise_for_status()
            result = resp.json()
            logger.debug(
                "[MCP] HTTP 响应 | flow_id=%s | status=%d | resp_keys=%s",
                flow_id, resp.status_code,
                list(result.keys()) if isinstance(result, dict) else "N/A",
            )
            # 解析 MCP 返回结构（与 api.py format_mcp_result 一致）
            if not isinstance(result, dict):
                logger.warning(
                    "[MCP] 返回非字典 | flow_id=%s | result_type=%s",
                    flow_id, type(result).__name__,
                )
                return None
            if result.get("code") == 0 and "data" in result:
                data = result["data"]
                if isinstance(data, dict):
                    if "text" in data:
                        text = data["text"]
                        return text.strip() if isinstance(text, str) else str(text)
                    return json.dumps(data, ensure_ascii=False, indent=2)
                return str(data)
            logger.warning(
                "[MCP] 返回结构异常 | flow_id=%s | code=%s | result=%s",
                flow_id, result.get("code"), str(result)[:200],
            )
            return None
        except self._requests.exceptions.Timeout:
            logger.warning("[MCP] 调用超时 (flow_id=%s, timeout=%ss)", flow_id, self._timeout)
            return None
        except self._requests.exceptions.RequestException as e:
            logger.warning("[MCP] 调用网络错误 (flow_id=%s): %s", flow_id, str(e))
            return None
        except (KeyError, ValueError, TypeError) as e:
            logger.warning("[MCP] 返回解析失败 (flow_id=%s): %s", flow_id, str(e))
            return None

    @staticmethod
    def format_result(raw_output: str, label: str, max_len: int = 2000) -> str:
        """
        格式化 MCP 返回结果，截断过长内容
        :param raw_output: MCP 原始输出
        :param label: 工具来源标签
        :param max_len: 最大字符数
        :return: 格式化后的文本
        """
        if not raw_output:
            return ""
        if len(raw_output) > max_len:
            raw_output = raw_output[:max_len] + "\n...(内容已截断)"
        return f"[{label}]\n{raw_output}"
