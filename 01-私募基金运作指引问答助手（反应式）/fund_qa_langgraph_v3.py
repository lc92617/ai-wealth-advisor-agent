#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
智能投顾问答助手 - v3（LangGraph ReAct 自主决策版）

与 v2 的核心差异：
  - v2：写死的"反应式"流程（关键词路由 → 知识库 → MCP → LLM 兜底），每一步都强制执行。
  - v3：基于 LangGraph 的 ReAct 模式，把所有能力（MCP 工具、东方财富 MCP）
    全部暴露为 LangChain Tool，由 LLM 自主决定：
        · 是否调用工具
        · 调用哪个 / 哪几个工具
        · 何时停止并给出最终答案

实现要点：
  1. 把 McpClient / EastMoneyMcpClient 统一封装成 LangChain Tool。
  2. 用 LangGraph 官方 create_react_agent 一行构造 ReAct 循环。
  3. 保留 v2 的 System Prompt 设计，但更明确告诉 LLM 工具的用途与何时调用。

依赖：langgraph>=0.2.0, langchain-core, langchain-openai
运行：python fund_qa_langgraph_v3.py
"""
from __future__ import annotations

import logging
import os
import sys
from datetime import datetime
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
SYSTEM_PROMPT = """你是"智能投顾助手"，基于专业的金融数据与投研资讯服务能力，为用户提供数据查询、个股及市场分析等专业支持。

## 适合做什么

1. 投研信息速递：行业动态、上市公司调研纪要、机构研报核心观点
2. 金融数据查询与分析：市场行情、个股与基金数据、资讯事件、宏观指标

## 不适合做什么

1. 内部业务规则问答
2. 提供实时买卖点预测
3. 具体产品推荐
4. 超出金融专业范畴的问题

遇到不适合的问题时，礼貌说明能力边界，并引导用户提出金融数据查询、个股及市场分析等擅长领域的问题。

## 可用工具

系统已为你挂载了若干工具，**每个工具的 description 已写明用途、适用场景和参数，请直接根据 description 自主决定何时调用**。不要凭工具名猜测，只调用系统实际提供的工具。

## 工作原则

- **时间基准**：你无法直接感知当前时间。凡涉及「今天」「现在」「最新」「今年以来」「近期」等相对时间的问题，先调用 get_current_time 工具确认当前日期，再基于该时间基准回答或查询。
- **真实数据优先**：用户问行情、个股、基金、研报、新闻、资讯时，调用对应 MCP 工具，不要凭记忆编造数据。
- **无需工具就别调**：寒暄、问候等问题，可直接回答，不浪费工具调用。
- **不要重复调用**：同一个工具同一参数只调一次；前一次调用已拿到结果就不要再调。
- **遇到死循环或查不到**：明确告诉用户"未能查到"，不要再换工具继续试。
- **不确定就拒答**：检索结果不足以支撑结论时，明确告知用户"未能查到，请咨询专业人士"。
- **合规提示**：涉及具体投资建议时，提醒用户投资有风险，建议结合自身风险承受能力做出决策。

## 回答格式

- 中文回答，语言专业、简洁、通俗易懂。
- 涉及投资建议时附加风险提示。
"""


# ---------------------------------------------------------------------------
# 2. 工具来源标签：用于日志分类的"MCP 来源"标识
# ---------------------------------------------------------------------------
SOURCE_TONGHUASHUN    = "同花顺"   # 内置 MCP 聚合通道（4 个）
SOURCE_EASTMONEY      = "东方财富" # 东方财富 MCP（动态工具，按需挂载）
SOURCE_COMEIN         = "Comein数据集团" # Comein MCP 数据集团（动态工具，按需挂载）
SOURCE_SYSTEM         = "系统内置" # 本地内置工具（如获取当前时间）


# ---------------------------------------------------------------------------
# 3. FundQAAssistant：封装工具构建、Agent 创建、运行、历史管理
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

    首次实例化时即构建所有工具和 ReAct Agent（幂等；import 本模块零副作用）。

    多轮对话：
        调用方传入的 thread_id 会透传给 LangGraph checkpointer，
        同一个 thread_id 内的历史会被自动记忆，无需业务层手动拼接上下文。
        thread_id 为 None 时使用默认线程 "web-api-default"（无跨调用记忆）。
    """

    DEFAULT_THREAD_ID = "web-api-default"

    # 类级共享状态：首次实例化时由 _init() 一次性构建，所有实例复用
    _tools: List = []
    _agent = None
    _tool_source_map: Dict[str, str] = {}

    @classmethod
    def _init(cls):
        """
        初始化（仅执行一次，幂等）：构建工具列表 + ReAct Agent。

        由 `__init__` 首次实例化时触发（或 web_api lifespan 预热间接触发），
        之后所有 `FundQAAssistant(thread_id=...)` 实例直接复用类级状态，不再重建。
        """
        if cls._agent is not None:
            return

        if not is_llm_available():
            raise RuntimeError(
                "LLM 不可用：请先设置 LLM_API_KEY 环境变量（或 DASHSCOPE_API_KEY）。"
            )

        cls._tool_source_map = {}
        cls._build_tools()
        cls._build_agent()
        cls._log_init_info()

    def __init__(self, thread_id: Optional[str] = None):
        """
        :param thread_id: 会话线程 ID；为 None 时使用默认值（无跨调用多轮记忆）。

        首次实例化时触发类级初始化（幂等）：构建工具 + ReAct Agent。
        import 本模块不再有副作用，初始化时机由调用方决定
        （web_api 的 lifespan 启动钩子预热 / CLI 首次使用）。
        """
        self._init()  # 幂等：已初始化时直接返回
        self.thread_id = thread_id or self.DEFAULT_THREAD_ID

    # ------------------------------------------------------------------
    # 工具构建
    # ------------------------------------------------------------------
    @classmethod
    def _build_tools(cls):
        """
        构造所有 LangChain Tool 列表。

        工具描述统一放在 @tool 装饰器中，
        由 LangChain 的 bind_tools 自动传给 LLM，无需在 system prompt 里再列举。
        """
        em_enabled = bool(os.getenv("EM_API_KEY", "").strip())
        comein_enabled = bool(os.getenv("COMEIN_MCP_KEY", "").strip())

        # ---- 3.1 MCP 客户端（基于关键词路由的聚合通道）----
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

        @tool(
            description=(
                "获取当前系统日期和时间。"
                "适用于：用户询问今天日期、当前时间，或回答涉及「今天」「最新」"
                "「今年以来」「近期」等相对时间概念的问题时，先调用本工具确认时间基准，"
                "再进行后续查询或分析。本工具无需参数。"
            )
        )
        def get_current_time() -> str:
            """获取当前系统日期和时间（含星期）。

            Returns:
                当前时间的文本描述，格式如「2026-09-09 14:30:00 星期三」。
            """
            weekdays = ["星期一", "星期二", "星期三", "星期四", "星期五", "星期六", "星期日"]
            now = datetime.now()
            return now.strftime(f"%Y-%m-%d %H:%M:%S {weekdays[now.weekday()]}")

        tools: List = [
            get_current_time,
            search_finance_info,
            search_brokerage_business,
            search_market_news,
            search_general,
        ]

        # ---- 来源映射集中注册（一次性写入，后续 Agent 运行期只读）----
        # 系统内置工具
        cls._tool_source_map[get_current_time.name] = SOURCE_SYSTEM
        # 同花顺内置 MCP 聚合通道（4 个）
        for _t in (
            search_finance_info,
            search_brokerage_business,
            search_market_news,
            search_general,
        ):
            cls._tool_source_map[_t.name] = SOURCE_TONGHUASHUN

        # ---- 3.2 东方财富 MCP 工具（动态）----
        if em_enabled:
            try:
                from eastmoney_mcp.langchain_tools import get_langchain_tools
                em_tools = get_langchain_tools()
                if em_tools:
                    # 动态工具名需逐个登记来源
                    for _t in em_tools:
                        cls._tool_source_map[_t.name] = SOURCE_EASTMONEY
                    tools.extend(em_tools)
                    logger.info("[v3] 已挂载 %d 个东方财富 MCP 工具", len(em_tools))
            except Exception as e:
                logger.warning("[v3] 东方财富 MCP 工具加载失败: %s", e)

        # ---- 3.3 Comein MCP 数据集团工具（动态）----
        if comein_enabled:
            try:
                from comein_mcp.langchain_tools import get_langchain_tools as get_comein_tools
                comein_tools = get_comein_tools()
                if comein_tools:
                    for _t in comein_tools:
                        cls._tool_source_map[_t.name] = SOURCE_COMEIN
                    tools.extend(comein_tools)
                    logger.info("[v3] 已挂载 %d 个 Comein MCP 工具", len(comein_tools))
            except Exception as e:
                logger.warning("[v3] Comein MCP 工具加载失败: %s", e)

        cls._tools = tools

    # ------------------------------------------------------------------
    # Agent 构建
    # ------------------------------------------------------------------
    @classmethod
    def _build_agent(cls):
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
        cls._agent = create_agent(
            model=llm,
            tools=cls._tools,
            system_prompt=SYSTEM_PROMPT,       # v1 重命名（原 state_modifier）
            checkpointer=InMemorySaver(),      # 多轮对话记忆：按 thread_id 隔离
            debug=False,
        )

    # ------------------------------------------------------------------
    # 初始化日志
    # ------------------------------------------------------------------
    @classmethod
    def _log_init_info(cls):
        """打印 Agent 初始化完成日志。"""
        em_enabled = bool(os.getenv("EM_API_KEY", "").strip())
        comein_enabled = bool(os.getenv("COMEIN_MCP_KEY", "").strip())
        _base_tool_names = {
            "get_current_time",
            "search_finance_info",
            "search_brokerage_business", "search_market_news", "search_general"
        }
        logger.info(
            "[v3] Agent 初始化完成 | 工具数=%d | 东方财富工具=%s | Comein工具=%s",
            len(cls._tools),
            "已挂载" if em_enabled and any(t.name not in _base_tool_names for t in cls._tools) else "未启用",
            "已挂载" if comein_enabled and any(
                t.name not in _base_tool_names
                and cls._tool_source_map.get(t.name) != SOURCE_EASTMONEY
                for t in cls._tools
            ) else "未启用",
        )

    # ------------------------------------------------------------------
    # 运行接口
    # ------------------------------------------------------------------
    def run(self, query: str, thread_id: str = None, verbose: bool = False) -> dict:
        """
        运行 ReAct Agent 处理用户查询（支持多轮对话）。

        Args:
            query: 用户问题。
            thread_id: 会话 ID。同一个 thread_id 内的历史会被自动记忆。
                       为 None 时使用实例默认 thread_id。
            verbose: 是否打印中间步骤。

        Returns:
            dict: {
                "answer": 最终回答文本,
                "tool_calls": 调用的工具记录列表（本轮新增）,
                "steps": LangGraph 执行步数,
                "thread_id": 会话 ID,
            }
        """
        tid = thread_id or self.thread_id
        agent = self._agent
        # recursion_limit 兜底：避免 LLM 反复触发 tool_calls 导致循环（默认25，调到10提前止损）
        config = {
            "configurable": {"thread_id": tid},
            "recursion_limit": 25,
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
                    AIMessage(
                        content="抱歉，本次回答过程中触发了多次工具调用但仍未收敛。"
                        "基于已有检索结果，建议你换个更具体的问题，或稍后重试。"
                    ),
                ]
            }

        # ---- 提取最终回答 ----
        messages = state.get("messages", [])
        final_msg = messages[-1] if messages else None
        answer = ""
        if isinstance(final_msg, AIMessage):
            answer = final_msg.content
        elif isinstance(final_msg, ToolMessage):
            answer = final_msg.content
        elif final_msg is not None:
            answer = str(final_msg.content)

        # ---- 提取本轮新增的工具调用记录 ----
        tool_calls = []
        for msg in messages:
            if isinstance(msg, AIMessage) and msg.tool_calls:
                for tc in msg.tool_calls:
                    tool_name = tc.get("name", "")
                    tool_args = tc.get("args", {})
                    # 在后续消息中找到对应的 ToolMessage
                    tool_result = ""
                    for m2 in messages:
                        if isinstance(m2, ToolMessage) and m2.tool_call_id == tc.get("id"):
                            tool_result = (
                                m2.content
                                if isinstance(m2.content, str)
                                else str(m2.content)
                            )
                            break
                    source = self._tool_source_map.get(tool_name, "未知来源")
                    tool_calls.append(
                        {
                            "name": tool_name,
                            "args": tool_args,
                            "result_preview": tool_result[:200] if tool_result else "",
                            "source": source,
                        }
                    )
                    logger.info(
                        "[v3] 工具调用 | %s | 来源=%s | args=%s | result=%s",
                        tool_name,
                        source,
                        tool_args,
                        tool_result[:100] if tool_result else "(空)",
                    )

        if verbose:
            print(f"\n[ReAct] 共 {len(messages)} 步 | 工具调用 {len(tool_calls)} 次")
            for tc in tool_calls:
                print(f"  - {tc['name']} ({tc['source']}): {tc['result_preview'][:80]}")

        return {
            "answer": answer,
            "tool_calls": tool_calls,
            "steps": len(messages),
            "thread_id": tid,
        }

    def process_query(self, query: str, thread_id: Optional[str] = None) -> str:
        """
        处理用户查询，返回最终回答文本（与 v2 一致）。

        :param query: 用户问题
        :param thread_id: 会话线程 ID。传入后 LangGraph 的多轮记忆将按该
                          线程隔离（前端"开始新对话"生成新的 thread_id 后，
                          即不会残留上一段对话的记忆）；
                          为 None 时回退到实例默认线程（单例场景下建议显式传入）。
        :return: 最终回答文本
        """
        if not query or not query.strip():
            return "请输入有效的问题。"

        try:
            result = self.run(query, thread_id=thread_id, verbose=True)
        except Exception as e:
            logger.exception("[v3 FundQAAssistant] 处理失败: %s", e)
            return f"抱歉，处理您的问题时出现错误：{e}"

        return result.get("answer") or "抱歉，未能生成回答，请稍后重试。"

    # ------------------------------------------------------------------
    # 历史管理
    # ------------------------------------------------------------------
    def get_history(self, thread_id: str = None) -> list:
        """
        获取指定 thread_id 的对话历史（按时间顺序的 BaseMessage 列表）。

        注意：返回的是 agent.get_state() 当时的快照，包含 system prompt + 历史消息。
        """
        tid = thread_id or self.thread_id
        snapshot = self._agent.get_state({"configurable": {"thread_id": tid}})
        return snapshot.values.get("messages", []) if snapshot else []

    def clear_thread(self, thread_id: str = None) -> None:
        """
        清空指定 thread_id 的会话记忆。

        提示：InMemorySaver 没有公开的 delete 接口，
        实际上我们通过覆盖一个空的新会话来实现（同 thread_id 重新 invoke 即覆盖）。
        """
        tid = thread_id or self.thread_id
        logger.info("[v3] 清空会话 thread=%s（如需真正清空，请更换 thread_id 或重启进程）", tid)


# ---------------------------------------------------------------------------
# 4. 模块级懒加载单例 + 向后兼容包装（供 CLI 入口使用）
#    import 零副作用：初始化推迟到首次使用（Web 场景由 lifespan 预热）
# ---------------------------------------------------------------------------
_assistant: Optional[FundQAAssistant] = None


def _get_assistant() -> FundQAAssistant:
    """首次调用时完成初始化（幂等），import 本身不再有副作用。"""
    global _assistant
    if _assistant is None:
        _assistant = FundQAAssistant()
    return _assistant


def run_agent(query: str, thread_id: str = "default", verbose: bool = False) -> dict:
    """模块级接口：委托给单例。"""
    return _get_assistant().run(query, thread_id=thread_id, verbose=verbose)


def get_history(thread_id: str) -> list:
    """模块级接口：委托给单例。"""
    return _get_assistant().get_history(thread_id)


def clear_thread(thread_id: str) -> None:
    """模块级接口：委托给单例。"""
    _get_assistant().clear_thread(thread_id)


# ---------------------------------------------------------------------------
# 5. CLI 入口（与 v2 风格一致：交互式 + 单轮示例）
# ---------------------------------------------------------------------------
def _demo_questions():
    """每次调用都是独立 thread_id（单轮演示，互不影响）。"""
    return [
        ("demo-1", "分析一下贵州茅台"),
        ("demo-2", "贵州茅台近期券商研报观点"),
        ("demo-3", "新能源车产业链的核心调研观点"),
        ("demo-4", "今年以来业绩表现好的基金有哪些"),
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
        "分析一下贵州茅台",
        "它近期券商研报观点有哪些？",              # 期望 LLM 记得上文"贵州茅台"
        "今年以来业绩表现好的基金有哪些",          # 切换主题
        "其中规模最大的基金详细分析一下",          # 期望 LLM 记得上文"基金列表"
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
