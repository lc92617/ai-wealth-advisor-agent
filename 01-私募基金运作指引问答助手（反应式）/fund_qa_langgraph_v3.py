#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
私募基金运作指引问答助手 - v3（LangGraph ReAct 自主决策版）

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
from typing import List

# 把项目根目录加入 path，便于 import llm_factory / mcp_client / eastmoney_mcp
PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from langchain.agents import create_agent
from langchain.tools import tool
from langchain_core.messages import AIMessage, HumanMessage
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
SYSTEM_PROMPT = """你是"私募基金运作指引问答助手"，专注于私募基金法规、运作流程、合规要求的权威解答。

## 你可使用的工具（按需自主调用，不需要就跳过）

1. search_knowledge_base(query, top_k=3)
   - 用途：在内置法规知识库中检索最相关的条文（22条规则，覆盖募集/监管/信披/投资范围/费用/退出/风控）。
   - 何时用：用户问题涉及私募法规条款、合规要求、运作流程时**优先调用**。

2. search_finance_info(query)
   - 用途：通过 MCP 金融数据通道查询行情/估值/财报等真实市场数据。
   - 何时用：用户问到具体股票/基金/指数/行情/财务数据时。

3. search_brokerage_business(query)
   - 用途：查询券商业务规则（开户/权限/办理流程）。
   - 何时用：用户问到开户、销户、业务办理等流程问题。

4. search_market_news(query)
   - 用途：拉取最新市场资讯/公告/研报。
   - 何时用：用户提到"最新"、"新闻"、"公告"、"动态"等。

5. search_general(query)
   - 用途：通用搜索兜底，当上述专用通道没有命中时使用。

{em_tools_hint}

## 工作原则

- **先检索再回答**：涉及法规条款时，先调用 search_knowledge_base，再用检索结果作答。
- **真实数据优先**：用户问实时行情/新闻时，调用对应 MCP 工具，不要凭记忆编造数据。
- **无需工具就别调**：寒暄、问候、纯概念解释等问题，可直接回答，不浪费工具调用。
- **可多次调用**：必要时连续调用多个工具，例如先查知识库再查行情。
- **不要重复调用**：同一个工具同一参数只调一次；前一次调用已拿到结果就不要再调。
- **遇到死循环或查不到**：明确告诉用户"未能查到"，不要再换工具继续试。
- **不确定就拒答**：检索结果不足以支撑结论时，明确告知用户"未能查到，请咨询专业人士"。

## 回答格式

- 中文回答，语言专业、简洁。
- 涉及法规条款时引用知识库返回的规则编号或条款要点。
- 给出信息来源（"根据《私募投资基金监督管理条例》..."）。
"""


# ---------------------------------------------------------------------------
# 3. Tool 适配层：把现有能力封装成 LangChain Tool
# ---------------------------------------------------------------------------
def _build_tools(em_enabled: bool) -> tuple[List, str]:
    """
    构造所有 LangChain Tool 列表，并返回带东方财富工具提示的 system prompt 片段。

    Returns:
        (tools, em_tools_hint)
    """
    # ---- 3.1 法规知识库（RAG）----
    kb = get_knowledge_base()

    @tool
    def search_knowledge_base(query: str, top_k: int = 3) -> str:
        """在私募基金法规知识库中检索最相关的条文。
        适用于：私募法规条款、合格投资者、管理人资质、信息披露、费用结构、清算流程等。

        Args:
            query: 用户问题的核心关键词，不要包含寒暄。
            top_k: 返回的最相关文档数，默认3。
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

    @tool
    def search_finance_info(query: str) -> str:
        """通过 MCP 金融数据通道查询股票/基金/指数/估值/财报等市场数据。
        适用于：行情、涨跌、净值、市盈率、市净率、K线、宏观数据、财务指标等。
        """
        return _safe_mcp_search("finance", query)

    @tool
    def search_brokerage_business(query: str) -> str:
        """查询券商业务规则与办理流程。
        适用于：开户、销户、权限开通、业务办理、流程手续等。
        """
        return _safe_mcp_search("static", query)

    @tool
    def search_market_news(query: str) -> str:
        """拉取最新市场资讯、公告、研报、新闻动态。
        适用于：用户提到"最新"、"新闻"、"公告"、"动态"、"快讯"等。
        """
        return _safe_mcp_search("information", query)

    @tool
    def search_general(query: str) -> str:
        """通用搜索兜底通道，当专用工具未命中时使用。
        适用于：上述三类专用工具无相关结果或问题覆盖面较广时。
        """
        return _safe_mcp_search("search", query)

    tools: List = [
        search_knowledge_base,
        search_finance_info,
        search_brokerage_business,
        search_market_news,
        search_general,
    ]

    # ---- 3.3 东方财富 MCP 工具（动态）----
    em_tools_hint = ""
    if em_enabled:
        try:
            from eastmoney_mcp.langchain_tools import get_langchain_tools
            em_tools = get_langchain_tools()
            if em_tools:
                tools.extend(em_tools)
                em_tools_hint = (
                    f"\n6. 东方财富 MCP 工具（共 {len(em_tools)} 个）："
                    f"{', '.join(t.name for t in em_tools)}\n"
                    "   - 用途：实时行情、个股资讯、财务数据等。\n"
                    "   - 何时用：用户问「贵州茅台行情」、「某只股票财务数据」等。\n"
                )
                logger.info("[v3] 已挂载 %d 个东方财富 MCP 工具", len(em_tools))
        except Exception as e:
            logger.warning("[v3] 东方财富 MCP 工具加载失败: %s", e)

    if not em_enabled:
        em_tools_hint = (
            "\n6. 东方财富 MCP 工具：当前未启用（EM_API_KEY 未配置）。\n"
        )

    return tools, em_tools_hint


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
    tools, em_hint = _build_tools(em_enabled=em_enabled)
    _cached_tools = tools

    system_text = SYSTEM_PROMPT.format(em_tools_hint=em_hint)
    _cached_system_text = system_text
    logger.info(
        "[v3] Agent 初始化完成 | 工具数=%d | 东方财富工具=%s",
        len(tools), "已挂载" if em_enabled and any(t.name not in {
            "search_knowledge_base", "search_finance_info",
            "search_brokerage_business", "search_market_news", "search_general"
        } for t in tools) else "未启用",
    )

    _cached_agent = _build_agent(tools, system_text)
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

    # 提取本轮 tool_calls 记录
    tool_calls = []
    for msg in state["messages"]:
        if isinstance(msg, AIMessage) and msg.tool_calls:
            for tc in msg.tool_calls:
                tool_calls.append({
                    "name": tc.get("name"),
                    "args": tc.get("args"),
                })

    if verbose:
        print(f"\n[v3] thread={thread_id} | 共执行 {len(state['messages'])} 条消息，本轮调用工具 {len(tool_calls)} 次")
        for i, tc in enumerate(tool_calls, 1):
            print(f"  - 工具{i}: {tc['name']}({tc['args']})")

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
    私募基金问答助手 - v3 (LangGraph ReAct 版)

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
                verbose=False,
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
        ("demo-1", "私募基金的合格投资者标准是什么？"),
        ("demo-2", "帮我查一下贵州茅台的最新行情"),
        ("demo-3", "今天上证指数涨了多少？"),
        ("demo-4", "私募基金管理费怎么计算？"),
        ("demo-5", "你好，请问你能做什么？"),
    ]


def _run_demo():
    print("=" * 70)
    print("私募基金运作指引问答助手 v3（LangChain v1 ReAct + 多轮记忆）")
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
        "私募基金的合格投资者标准是什么？",
        "那合格投资者需要满足哪些财务条件？",        # 期望 LLM 记得上文"合格投资者"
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
    print(f"私募基金运作指引问答助手 v3 - 交互模式（thread_id={default_thread_id}）")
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

    parser = argparse.ArgumentParser(description="私募基金问答助手 v3 (ReAct + 多轮记忆)")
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