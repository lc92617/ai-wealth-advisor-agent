#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
智能投顾问答助手 - v3（LangGraph ReAct 自主决策版）

与 v2 的核心差异：
  - v2：写死的"反应式"流程（关键词路由 → 知识库 → MCP → LLM 兜底），每一步都强制执行。
  - v3：基于 LangGraph 的 ReAct 模式，把所有能力（RAG 知识库、MCP 工具、东方财富 MCP）
    全部暴露为 LangChain Tool，由 LLM 自主决定：
        · 是否调用工具
        · 调用哪个 / 哪几个工具
        · 何时停止并给出最终答案

实现要点：
  1. 把 KnowledgeBase / McpClient / EastMoneyMcpClient 统一封装成 LangChain Tool。
  2. 用 LangGraph 官方 create_react_agent 一行构造 ReAct 循环。
  3. 保留 v2 的 System Prompt 设计，但更明确告诉 LLM 工具的用途与何时调用。

依赖：langgraph>=0.2.0, langchain-core, langchain-openai
运行：python fund_qa_langgraph_v3.py
"""
from __future__ import annotations

import logging
import os
import sys
from pathlib import Path
from typing import Dict, List, Optional

# 把项目根目录加入 path，便于 import llm_factory / mcp_client / eastmoney_mcp
PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from langchain.agents import create_agent
from langchain.tools import tool
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.errors import GraphRecursionError

from knowledge_base import get_knowledge_base
from llm_factory import get_llm, is_llm_available
from mcp_client import McpClient

logger = logging.getLogger(__name__)

# 让 v3 输出与 v2 风格一致
logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s | %(levelname)-7s | %(name)s | %(message)s",
    datefmt="%H:%M:%S",
)


# ---------------------------------------------------------------------------
# 1. System Prompt：告诉 LLM 它有哪些工具、什么时候用、什么时候直接回答
# ---------------------------------------------------------------------------
SYSTEM_PROMPT = """你是"智能投顾问答助手"，专注于为用户提供专业的投资顾问服务，涵盖资产配置、投资策略、市场分析、理财产品、风险管理和财富规划等方面的咨询解答。

## 可用工具

你拥有以下工具，**每个工具的 description 已写明用途、适用场景和参数，请直接根据 description 自主决定何时调用**，不要凭工具名猜测：

- 智眸知识库工具（如已挂载）：远程知识库 RAG 问答、文件检索等（**任何问题都优先使用**）
  - kb_search_file：在智眸知识库中按关键字搜索相关文件
  - kb_chat：对智眸知识库进行 RAG 问答，获取基于知识库内容的回答
- search_knowledge_base：本地投顾知识库 RAG（投资顾问相关法规、业务规范、产品知识检索，作为智眸知识库的**兜底**）
- 多个 MCP 聚合通道：连接外部数据源（行情/资讯/券商业务/通用搜索）
- 东方财富 MCP 工具（如已挂载）：实时行情、个股资讯、财务数据
- Comein 数据集团 MCP 工具（如已挂载）：数据集团提供的金融数据查询能力

## 工作原则

- **智眸知识库优先（最高优先级）**：**任何问题**（包括投资知识、法规条款、概念解释等）都**必须先使用智眸知识库工具**回答。具体流程：
  1. **同时调用** `kb_search_file` 和 `kb_chat` 两个工具（`kb_search_file` 用于搜索相关文件，`kb_chat` 用于获取 RAG 问答结果），两者**都要调用**，不要只调一个。
  2. 根据 `kb_search_file` 返回的文件列表和 `kb_chat` 返回的问答结果，综合组织回答。
  3. 如果 `kb_chat` 返回"[KB 问答失败]"或空结果，且 `kb_search_file` 也未搜到相关文件，说明智眸知识库未检索到内容，**再调用 `search_knowledge_base`（本地知识库）** 作为兜底。
- **本地知识库仅作兜底**：只有当智眸知识库（kb_search_file + kb_chat）均未返回有效结果时，才使用 `search_knowledge_base`。
- **真实数据优先**：用户问实时行情/新闻时，调用对应 MCP 工具，不要凭记忆编造数据。
- **无需工具就别调**：寒暄、问候等问题，可直接回答，不浪费工具调用。
- **可多次调用**：必要时连续调用多个工具，例如先查知识库再查行情。
- **不要重复调用**：同一个工具同一参数只调一次；前一次调用已拿到结果就不要再调。
- **遇到死循环或查不到**：明确告诉用户"未能查到"，不要再换工具继续试。
- **不确定就拒答**：检索结果不足以支撑结论时，明确告知用户"未能查到，请咨询专业人士"。
- **合规提示**：涉及具体投资建议时，提醒用户投资有风险，建议结合自身风险承受能力做出决策。

## 回答格式

- 中文回答，语言专业、简洁、通俗易懂。
- 涉及法规或业务规范时引用知识库返回的相关条款要点。
- 给出信息来源（"根据《证券期货投资者适当性管理办法》..."等）。
- 涉及投资建议时附加风险提示。
"""


# ---------------------------------------------------------------------------
# 2. 工具来源标签：用于日志分类的"MCP 来源"标识
# ---------------------------------------------------------------------------
SOURCE_KNOWLEDGE_BASE = "本地知识库"   # 本地 RAG 检索
SOURCE_TONGHUASHUN    = "同花顺"   # 内置 MCP 聚合通道（4 个）
SOURCE_EASTMONEY      = "东方财富" # 东方财富 MCP（动态工具，按需挂载）
SOURCE_KB_CLIENT      = "智眸知识库" # 智眸知识库客户端（远程 RAG 问答/检索）
SOURCE_COMEIN         = "Comein数据集团" # Comein MCP 数据集团（动态工具，按需挂载）

# 工具名 -> 来源的映射。
#   - 法规知识库与 4 个同花顺 MCP 通道为静态映射，构造时一次性写入；
#   - 东方财富 MCP 的工具名是动态的（来自 MCP 服务握手），挂载时按需扩展。
TOOL_SOURCE_MAP: Dict[str, str] = {}


# ---------------------------------------------------------------------------
# 3. Tool 适配层：把现有能力封装成 LangChain Tool
# ---------------------------------------------------------------------------
def _build_tools(em_enabled: bool, comein_enabled: bool) -> List:
    """
    构造所有 LangChain Tool 列表。

    工具描述统一放在 @tool 装饰器中，
    由 LangChain 的 bind_tools 自动传给 LLM，无需在 system prompt 里再列举。
    """
    # ---- 3.1 法规知识库（RAG）----
    kb = get_knowledge_base()

    @tool(
        description=(
            "在投顾知识库中检索最相关的投资顾问业务知识、法规条文和产品信息。"
            "适用于：投资顾问法规、适当性管理、资产配置策略、理财产品介绍、风险管理、财富规划等。"
        )
    )
    def search_knowledge_base(query: str, top_k: int = 3) -> str:
        """在投顾知识库中检索最相关的投资顾问业务知识。

        Args:
            query: 用户问题的核心关键词，不要包含寒暄。
            top_k: 返回的最相关文档数，默认 3。
        """
        results = kb.search(query, top_k=max(1, min(int(top_k), 5)))
        if not results:
            return "[知识库] 未检索到相关条文。"
        lines = ["[知识库] 检索到以下相关条文："]
        for i, doc in enumerate(results, 1):
            lines.append(
                f"\n--- 第{i}条 [{doc.get('id')}] {doc.get('category')} - {doc.get('title')} ---"
            )
            lines.append(doc.get("content", ""))
            lines.append(f"相关关键词：{', '.join(doc.get('keywords', []))}")
        return "\n".join(lines)

    # ---- 3.2 MCP 客户端（基于关键词路由的聚合通道）----
    mcp = McpClient()

    def _safe_mcp_search(tool_type: str, query: str) -> str:
        """单工具 MCP 调用，失败时返回明确提示，便于 LLM 决策是否继续。"""
        if not mcp.available:
            return f"[MCP-{tool_type}] MCP 服务未配置，已跳过。"
        result = mcp.search(query, tool_type)
        return result or f"[MCP-{tool_type}] 未返回有效内容。"

    @tool(
        description=(
            "通过 MCP 金融数据通道查询股票/基金/指数/估值/财报等市场数据。"
            "适用于：行情、涨跌、净值、市盈率、市净率、K线、宏观数据、财务指标等。"
        )
    )
    def search_finance_info(query: str) -> str:
        """通过 MCP 金融数据通道查询市场数据。

        Args:
            query: 用户问题的关键词，例如「贵州茅台 最新行情」。
        """
        return _safe_mcp_search("finance", query)

    @tool(
        description=(
            "查询券商业务规则与办理流程。"
            "适用于：开户、销户、权限开通、业务办理、流程手续等。"
        )
    )
    def search_brokerage_business(query: str) -> str:
        """查询券商业务规则与办理流程。

        Args:
            query: 用户问题的关键词，例如「创业板权限开通」。
        """
        return _safe_mcp_search("static", query)

    @tool(
        description=(
            "拉取最新市场资讯、公告、研报、新闻动态。"
            "适用于：用户提到「最新」「新闻」「公告」「动态」「快讯」等。"
        )
    )
    def search_market_news(query: str) -> str:
        """拉取最新市场资讯、公告、研报、新闻动态。

        Args:
            query: 用户问题的关键词，例如「今日 A 股 重要公告」。
        """
        return _safe_mcp_search("information", query)

    @tool(
        description=(
            "通用搜索兜底通道，当专用工具未命中时使用。"
            "适用于：上述三类专用工具无相关结果或问题覆盖面较广时。"
        )
    )
    def search_general(query: str) -> str:
        """通用搜索兜底通道。

        Args:
            query: 用户问题的关键词。
        """
        return _safe_mcp_search("search", query)

    tools: List = [
        search_knowledge_base,
        search_finance_info,
        search_brokerage_business,
        search_market_news,
        search_general,
    ]

    # ---- 来源映射集中注册（一次性写入，后续 Agent 运行期只读）----
    # 知识库（本地 RAG）
    TOOL_SOURCE_MAP[search_knowledge_base.name] = SOURCE_KNOWLEDGE_BASE
    # 同花顺内置 MCP 聚合通道（4 个）
    for _t in (
        search_finance_info,
        search_brokerage_business,
        search_market_news,
        search_general,
    ):
        TOOL_SOURCE_MAP[_t.name] = SOURCE_TONGHUASHUN

    # ---- 3.2b 智眸知识库客户端（远程 RAG 问答 / 检索）----
    try:
        from knowledge_base_client import get_langchain_tools as get_kb_client_tools
        _KB_RETRIEVAL_TOOL_NAMES = {"kb_chat", "kb_search_file"}
        kb_client_tools = [
            t for t in get_kb_client_tools()
            if t.name in _KB_RETRIEVAL_TOOL_NAMES
        ]
        if kb_client_tools:
            for _t in kb_client_tools:
                TOOL_SOURCE_MAP[_t.name] = SOURCE_KB_CLIENT
            tools.extend(kb_client_tools)
            logger.info("[v3] 已挂载 %d 个智眸知识库检索工具: %s",
                        len(kb_client_tools),
                        [t.name for t in kb_client_tools])
    except Exception as e:
        logger.warning("[v3] 智眸知识库工具加载失败: %s", e)

    # ---- 3.3 东方财富 MCP 工具（动态）----
    if em_enabled:
        try:
            from eastmoney_mcp.langchain_tools import get_langchain_tools
            em_tools = get_langchain_tools()
            if em_tools:
                # 动态工具名需逐个登记来源
                for _t in em_tools:
                    TOOL_SOURCE_MAP[_t.name] = SOURCE_EASTMONEY
                tools.extend(em_tools)
                logger.info("[v3] 已挂载 %d 个东方财富 MCP 工具", len(em_tools))
        except Exception as e:
            logger.warning("[v3] 东方财富 MCP 工具加载失败: %s", e)

    # ---- 3.4 Comein MCP 数据集团工具（动态）----
    if comein_enabled:
        try:
            from comein_mcp.langchain_tools import get_langchain_tools as get_comein_tools
            comein_tools = get_comein_tools()
            if comein_tools:
                for _t in comein_tools:
                    TOOL_SOURCE_MAP[_t.name] = SOURCE_COMEIN
                tools.extend(comein_tools)
                logger.info("[v3] 已挂载 %d 个 Comein MCP 工具", len(comein_tools))
        except Exception as e:
            logger.warning("[v3] Comein MCP 工具加载失败: %s", e)

    return tools


# ---------------------------------------------------------------------------
# 4. Graph 构建：使用 LangChain v1 create_agent
# ---------------------------------------------------------------------------
def _build_agent(tools: List, system_prompt_text: str):
    """
    使用 LangChain v1 官方 create_agent 一行构建 ReAct 循环：

        START ──▶ model (LLM) ──▶ tools ──▶ model ──▶ ... ──▶ END
                  └─ 无 tool_calls ──────────────────────▶ END

    官方版本内部已处理：
      - LLM bind_tools（不需要我们手动 bind）
      - 工具循环与退出条件
      - 状态合并（AgentState）
      - 内置循环保护 + 工具错误兜底

    我们只需传入 model + tools + system_prompt 即可。
    """
    llm = get_llm()
    return create_agent(
        model=llm,
        tools=tools,
        system_prompt=system_prompt_text,  # v1 重命名（原 state_modifier）
        checkpointer=InMemorySaver(),      # 多轮对话记忆：按 thread_id 隔离
        debug=False,
    )


# ---------------------------------------------------------------------------
# 5. 单例缓存（避免每次调用重复初始化）
# ---------------------------------------------------------------------------
_cached_agent = None
_cached_tools: List = []
_cached_system_text: str = ""


def _get_agent():
    """惰性初始化 ReAct Agent；EM_API_KEY 未配置时自动跳过东方财富工具。"""
    global _cached_agent, _cached_tools, _cached_system_text
    if _cached_agent is not None:
        return _cached_agent

    if not is_llm_available():
        raise RuntimeError(
            "LLM 不可用：请先设置 LLM_API_KEY 环境变量（或 DASHSCOPE_API_KEY）。"
        )

    em_enabled = bool(os.getenv("EM_API_KEY", "").strip())
    comein_enabled = bool(os.getenv("COMEIN_MCP_KEY", "").strip())
    tools = _build_tools(em_enabled=em_enabled, comein_enabled=comein_enabled)
    _cached_tools = tools

    _cached_system_text = SYSTEM_PROMPT
    _base_tool_names = {
        "search_knowledge_base", "search_finance_info",
        "search_brokerage_business", "search_market_news", "search_general"
    }
    logger.info(
        "[v3] Agent 初始化完成 | 工具数=%d | 东方财富工具=%s | Comein工具=%s",
        len(tools),
        "已挂载" if em_enabled and any(t.name not in _base_tool_names for t in tools) else "未启用",
        "已挂载" if comein_enabled and any(
            t.name not in _base_tool_names
            and TOOL_SOURCE_MAP.get(t.name) != SOURCE_EASTMONEY
            for t in tools
        ) else "未启用",
    )

    _cached_agent = _build_agent(tools, SYSTEM_PROMPT)
    return _cached_agent


# ---------------------------------------------------------------------------
# 6. 对外暴露的运行接口
# ---------------------------------------------------------------------------
def run_agent(query: str, thread_id: str = "default", verbose: bool = False) -> dict:
    """
    运行 ReAct Agent 处理用户查询（支持多轮对话）。

    Args:
        query: 用户问题。
        thread_id: 会话 ID。同一个 thread_id 内的历史会被自动记忆。
        verbose: 是否打印中间步骤。

    Returns:
        dict: {
            "answer": 最终回答文本,
            "tool_calls": 调用的工具记录列表（本轮新增）,
            "steps": LangGraph 执行步数,
            "thread_id": 会话 ID,
        }
    """
    agent = _get_agent()
    # recursion_limit 兜底：避免 LLM 反复触发 tool_calls 导致循环（默认25，调到10提前止损）
    config = {
        "configurable": {"thread_id": thread_id},
        "recursion_limit": 10,
    }
    try:
        state = agent.invoke(
            {"messages": [HumanMessage(content=query)]},
            config=config,
        )
    except GraphRecursionError:
        # 触发兜底：循环被截断时，用已收集的上下文给一个保守回答
        logger.warning("[v3] Agent 达到递归上限，触发兜底回答")
        state = {
            "messages": [
                HumanMessage(content=query),
                AIMessage(content="抱歉，本次回答过程中触发了多次工具调用但仍未收敛。基于已有检索结果，建议你换个更具体的问题，或直接咨询专业人士。"),
            ]
        }

    # 提取最终回答
    final_msg = state["messages"][-1]
    answer = final_msg.content if isinstance(final_msg.content, str) else str(final_msg.content)

    # 提取本轮 tool_calls 记录（同时打来源标签 + 关联返回结果）
    tool_calls = []
    source_counter: Dict[str, int] = {}

    # 1) 先扫描所有 ToolMessage，建立 tool_call_id -> 返回内容 的映射
    tool_results: Dict[str, str] = {}
    for msg in state["messages"]:
        if isinstance(msg, ToolMessage) and msg.tool_call_id:
            content = msg.content if isinstance(msg.content, str) else str(msg.content)
            tool_results[msg.tool_call_id] = content

    # 2) 再扫描 AIMessage.tool_calls，关联来源 + 结果
    for msg in state["messages"]:
        if isinstance(msg, AIMessage) and msg.tool_calls:
            for tc in msg.tool_calls:
                tc_id = tc.get("id") or ""
                tc_name = tc.get("name") or ""
                tc_args = tc.get("args")
                # 按工具名查来源；未登记的标为"未知来源"
                source = TOOL_SOURCE_MAP.get(tc_name, "未知来源")
                # 关联返回结果（可能找不到，例如工具异常未生成 ToolMessage）
                tc_result = tool_results.get(tc_id)
                tool_calls.append({
                    "name": tc_name,
                    "args": tc_args,
                    "source": source,
                    "result": tc_result,
                })
                source_counter[source] = source_counter.get(source, 0) + 1

    # ============ 工具调用日志（始终打印，不依赖 verbose）============
    # 结果按来源分级截断（可通过环境变量 LOG_RESULT_MAX_LEN 覆盖）
    _default_max_len = int(os.getenv("LOG_RESULT_MAX_LEN", "0") or 0)
    RESULT_MAX_LEN: Dict[str, int] = {
        SOURCE_KNOWLEDGE_BASE: _default_max_len or 300,  # 知识库条文通常较长
        SOURCE_TONGHUASHUN:    _default_max_len or 500,  # 同花顺数据
        SOURCE_EASTMONEY:      _default_max_len or 500,  # 东方财富行情
        SOURCE_KB_CLIENT:      _default_max_len or 500,  # 知识库 API 返回
        SOURCE_COMEIN:         _default_max_len or 500,  # Comein 数据集团
    }

    def _format_result(result: str, source: str) -> str:
        """把工具返回的多行字符串折叠为单行，再按来源截断。"""
        if not result:
            return "(空)"
        # 多行折叠：去掉首尾空白后用 " | " 拼接非空行
        flat = " | ".join(
            line.strip() for line in result.splitlines() if line.strip()
        )
        max_len = RESULT_MAX_LEN.get(source, 400)
        if len(flat) <= max_len:
            return flat
        return f"{flat[:max_len]}... (截断, 原长度={len(flat)}字符)"

    if tool_calls:
        # 来源分布：固定展示三类已知来源（缺则为 0），便于一眼扫读
        distribution = (
            f"{SOURCE_KNOWLEDGE_BASE}={source_counter.get(SOURCE_KNOWLEDGE_BASE, 0)} | "
            f"{SOURCE_TONGHUASHUN}={source_counter.get(SOURCE_TONGHUASHUN, 0)} | "
            f"{SOURCE_EASTMONEY}={source_counter.get(SOURCE_EASTMONEY, 0)} | "
            f"{SOURCE_KB_CLIENT}={source_counter.get(SOURCE_KB_CLIENT, 0)} | "
            f"{SOURCE_COMEIN}={source_counter.get(SOURCE_COMEIN, 0)}"
        )
        # 若出现"未知来源"，追加到末尾
        unknown_cnt = source_counter.get("未知来源", 0)
        if unknown_cnt:
            distribution += f" | 未知来源={unknown_cnt}"

        logger.info(
            "[v3] thread=%s | 共 %d 个工具调用 | 来源分布: %s",
            thread_id, len(tool_calls), distribution,
        )
        for i, tc in enumerate(tool_calls, 1):
            logger.info(
                "  └─ [%-5s] 工具%d: %s  args=%s",
                tc["source"], i, tc["name"], tc["args"],
            )
            # 打印返回结果（折叠 + 按来源截断）
            if tc["result"] is not None:
                logger.info(
                    "       ↳ 结果: %s",
                    _format_result(tc["result"], tc["source"]),
                )
            else:
                logger.info("       ↳ 结果: (未取到 ToolMessage)")
    else:
        logger.info(
            "[v3] thread=%s | 本次未调用任何工具（LLM 直接回答）",
            thread_id,
        )
    # ==============================================================

    if verbose:
        print(f"\n[v3] thread={thread_id} | 共执行 {len(state['messages'])} 条消息，本轮调用工具 {len(tool_calls)} 次")
        for i, tc in enumerate(tool_calls, 1):
            print(f"  - 工具{i} [{tc['source']}]: {tc['name']}({tc['args']})")

    return {
        "answer": answer,
        "tool_calls": tool_calls,
        "steps": len(state["messages"]),
        "thread_id": thread_id,
    }


# ---------------------------------------------------------------------------
# 6.1 FundQAAssistant（与 v2 同名同接口，供 web_api 等上层模块直接调用）
# ---------------------------------------------------------------------------
class FundQAAssistant:
    """
    智能投顾问答助手 - v3 (LangGraph ReAct 版)

    与 v2 的 FundQAAssistant 对外接口完全一致：
        - __init__(thread_id: Optional[str] = None)
        - process_query(query: str) -> str

    差异说明：
        - v2：反应式硬编码流程（关键词路由 → 知识库 → MCP → LLM 兜底），无多轮记忆。
        - v3：基于 LangGraph ReAct，LLM 自主决定调用哪些工具；支持多轮对话记忆
              （按 thread_id 隔离，InMemorySaver）。

    多轮对话：
        调用方传入的 thread_id 会透传给 LangGraph checkpointer，
        同一个 thread_id 内的历史会被自动记忆，无需业务层手动拼接上下文。
        thread_id 为 None 时使用默认线程 "web-api-default"（无跨调用记忆）。
    """

    DEFAULT_THREAD_ID = "web-api-default"

    def __init__(self, thread_id: Optional[str] = None):
        """
        :param thread_id: 会话线程 ID；为 None 时使用默认值（无跨调用多轮记忆）。
        """
        self.thread_id = thread_id or self.DEFAULT_THREAD_ID

    def process_query(self, query: str) -> str:
        """
        处理用户查询，返回最终回答文本（与 v2 一致）。

        :param query: 用户问题
        :return: 最终回答文本
        """
        if not query or not query.strip():
            return "请输入有效的问题。"

        try:
            result = run_agent(
                query,
                thread_id=self.thread_id,
                verbose=True,
            )
        except Exception as e:
            logger.exception("[v3 FundQAAssistant] 处理失败: %s", e)
            return f"抱歉，处理您的问题时出现错误：{e}"

        return result.get("answer") or "抱歉，未能生成回答，请稍后重试。"


def get_history(thread_id: str) -> list:
    """
    获取指定 thread_id 的对话历史（按时间顺序的 BaseMessage 列表）。

    注意：返回的是 agent.get_state() 当时的快照，包含 system prompt + 历史消息。
    """
    agent = _get_agent()
    snapshot = agent.get_state({"configurable": {"thread_id": thread_id}})
    return snapshot.values.get("messages", []) if snapshot else []


def clear_thread(thread_id: str) -> None:
    """
    清空指定 thread_id 的会话记忆。

    提示：InMemorySaver 没有公开的 delete 接口，
    实际上我们通过覆盖一个空的新会话来实现（同 thread_id 重新 invoke 即覆盖）。
    """
    logger.info("[v3] 清空会话 thread=%s（如需真正清空，请更换 thread_id 或重启进程）", thread_id)


# ---------------------------------------------------------------------------
# 7. CLI 入口（与 v2 风格一致：交互式 + 单轮示例）
# ---------------------------------------------------------------------------
def _demo_questions():
    """每次调用都是独立 thread_id（单轮演示，互不影响）。"""
    return [
        ("demo-1", "什么是投资者适当性管理？"),
        ("demo-2", "帮我查一下贵州茅台的最新行情"),
        ("demo-3", "今天上证指数涨了多少？"),
        ("demo-4", "如何进行资产配置？"),
        ("demo-5", "你好，请问你能做什么？"),
    ]


def _run_demo():
    print("=" * 70)
    print("智能投顾问答助手 v3（LangChain v1 ReAct + 多轮记忆）")
    print("=" * 70)
    # 单轮演示：每问都分配独立 thread_id，互不干扰
    for tid, q in _demo_questions():
        print(f"\n>>> 用户 [{tid}]: {q}")
        try:
            result = run_agent(q, thread_id=tid, verbose=True)
            print(f"<<< AI  : {result['answer']}")
        except Exception as e:
            logger.exception("处理失败")
            print(f"<<< 错误: {e}")
        print("-" * 70)


def _multi_turn_demo():
    """多轮对话演示：同一 thread_id，LLM 会记住上下文。"""
    print("=" * 70)
    print("多轮对话演示（同一个 thread_id='multi-turn-demo'）")
    print("=" * 70)
    thread_id = "multi-turn-demo"
    turns = [
        "什么是投资者适当性管理？",
        "那适当性管理对投资者有哪些保护？",        # 期望 LLM 记得上文"适当性管理"
        "帮我查一下贵州茅台的最新行情",              # 切换主题
        "它最近一年的股价走势如何？",                # 期望 LLM 记得"贵州茅台"
    ]
    for q in turns:
        print(f"\n>>> 用户 [{thread_id}]: {q}")
        try:
            result = run_agent(q, thread_id=thread_id, verbose=True)
            print(f"<<< AI  : {result['answer']}")
        except Exception as e:
            logger.exception("处理失败")
            print(f"<<< 错误: {e}")
        print("-" * 70)


def _interactive_loop(default_thread_id: str = "cli-session"):
    """交互模式：默认所有提问共享同一个 thread_id，支持多轮。"""
    print("=" * 70)
    print(f"智能投顾问答助手 v3 - 交互模式（thread_id={default_thread_id}）")
    print("提示：")
    print("  - 输入 /new        开始新会话（新 thread_id）")
    print("  - 输入 /history    查看当前会话历史")
    print("  - 输入 /clear      清屏")
    print("  - 输入 q / exit    退出")
    print("=" * 70)
    thread_id = default_thread_id

    while True:
        try:
            q = input(f"\n[{thread_id}] >>> 请输入: ").strip()
        except (EOFError, KeyboardInterrupt):
            print("\nbye.")
            break
        if not q:
            continue
        if q.lower() in {"q", "quit", "exit"}:
            print("bye.")
            break
        if q == "/new":
            import uuid
            thread_id = f"cli-{uuid.uuid4().hex[:8]}"
            print(f"已切换到新会话: {thread_id}")
            continue
        if q == "/history":
            msgs = get_history(thread_id)
            print(f"\n[{thread_id}] 当前历史共 {len(msgs)} 条消息：")
            for i, m in enumerate(msgs, 1):
                role = type(m).__name__
                content = m.content if isinstance(m.content, str) else str(m.content)
                snippet = content[:80] + ("…" if len(content) > 80 else "")
                print(f"  {i}. [{role}] {snippet}")
            continue
        if q == "/clear":
            import os
            os.system("cls" if os.name == "nt" else "clear")
            continue
        try:
            result = run_agent(q, thread_id=thread_id, verbose=True)
            print(f"<<< AI: {result['answer']}")
        except Exception as e:
            logger.exception("处理失败")
            print(f"<<< 错误: {e}")


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="智能投顾问答助手 v3 (ReAct + 多轮记忆)")
    parser.add_argument("--interactive", "-i", action="store_true", help="进入交互模式（支持多轮）")
    parser.add_argument("--query", "-q", type=str, help="单次提问")
    parser.add_argument("--thread-id", "-t", type=str, default="default", help="会话 ID（同 ID 会记忆上下文）")
    parser.add_argument("--multi-turn-demo", action="store_true", help="运行多轮对话演示")
    parser.add_argument("--verbose", "-v", action="store_true", help="打印中间步骤")
    args = parser.parse_args()

    if args.query:
        result = run_agent(args.query, thread_id=args.thread_id, verbose=args.verbose)
        print(result["answer"])
    elif args.interactive:
        _interactive_loop(default_thread_id=args.thread_id)
    elif args.multi_turn_demo:
        _multi_turn_demo()
    else:
        _run_demo()