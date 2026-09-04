#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
财富知识库问答助手（智眸知识库 · LangGraph ReAct 版）

参考 01-私募基金运作指引问答助手（反应式）/fund_qa_langgraph_v3.py 实现，
本模块是独立的第 4 个子系统：**只集成"智眸知识库"（knowledge_base_client）**，
不挂载本地 RAG、MCP、东方财富、Comein 等任何其它数据源，专注做知识库 RAG 问答。

核心设计（与 fund_qa_langgraph_v3.py 保持一致）：
  1. 把 knowledge_base_client 的 LangChain 工具全部暴露给 LLM 自主调用：
       kb_chat          智眸知识库流式 RAG 问答（工具内部聚合返回完整答案）
       kb_search_file   按关键字搜索文件
       kb_list_kbs      列出用户可读知识库
       kb_kb_info / kb_kb_hit_test / kb_list_files / kb_file_info / kb_file_status / kb_check_kb_source
  2. 用 LangGraph 官方 create_agent 一行构造 ReAct 循环。
  3. 用 InMemorySaver 做多轮对话记忆（按 thread_id 隔离）。

依赖：langgraph>=0.2.0, langchain-core, langchain-openai, knowledge_base_client
运行：python wealth_kb_langgraph.py
"""
from __future__ import annotations

import logging
import os
import sys
from pathlib import Path
from typing import Dict, List, Optional

# 把项目根目录加入 path，便于 import llm_factory / knowledge_base_client
PROJECT_ROOT = Path(__file__).resolve().parent.parent
if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from langchain.agents import create_agent
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.errors import GraphRecursionError

from llm_factory import get_llm, is_llm_available

logger = logging.getLogger(__name__)

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO"),
    format="%(asctime)s | %(levelname)-7s | %(name)s | %(message)s",
    datefmt="%H:%M:%S",
)


# ---------------------------------------------------------------------------
# 1. System Prompt：告诉 LLM 它有哪些工具、什么时候用、什么时候直接回答
# ---------------------------------------------------------------------------
SYSTEM_PROMPT = """你是"财富智库"问答助手，基于**智眸知识库**为投顾人员提供智能问答服务。投顾人员可将内部业务资料、产品信息、合规指引、市场观点等内容上传至知识库，通过自然语言提问快速获取精准答案，大幅提升信息检索与业务支持效率。

## 适合做什么

1. 内部业务制度查询
2. 产品资料问答
3. 已入库观点的快速检索
4. 客户高频问题标准应答

## 不适合做什么

1. 实时行情数据查询
2. 联网公开信息搜索
3. 超出上传资料范围的泛化问答
4. 替代合规审核与最终决策

遇到不适合的问题时，礼貌说明能力边界，并引导用户提出内部业务制度、产品资料、已入库观点等知识库范围内的问题。

## 可用工具

系统已为你挂载了智眸知识库（knowledge_base_client）的全部 LangChain 工具，
**每个工具的 description 已写明用途、适用场景和参数，请直接根据 description 自主决定何时调用**。不要凭工具名猜测，只调用系统实际提供的工具。

## 工作原则

- **智眸知识库优先（最高优先级）**：凡涉及内部业务制度、产品资料、已入库观点、客户高频问题，都**必须调用 `kb_chat`** 获取 RAG 问答结果后再组织回答。只有当 `kb_chat` 明确返回"[KB 问答失败]"或空结果时，才可调用其它检索工具（如 kb_search_file / kb_kb_hit_test）辅助定位。
- **据实作答**：回答必须基于知识库返回的内容，不要凭记忆编造制度条款、数字或结论；知识库没有覆盖到的问题，明确告知"该问题在知识库中未能查到，建议咨询专业人士"。
- **无需工具就别调**：寒暄、问候、闲聊等可直接回答，不浪费工具调用。
- **不要重复调用**：同一个工具同一参数只调一次；前一次调用已拿到结果就不要再调。
- **不确定就拒答**：检索结果不足以支撑结论时，明确告知"未能查到"，不要继续换工具硬试。

## 回答格式

- 中文回答，语言专业、简洁、通俗易懂。
- 引用知识库返回的条款/要点时注明出处（如"根据知识库《XXX》相关内容……"）。
- 涉及具体投资建议时，附加风险提示，提醒用户结合自身风险承受能力决策。
"""


# ---------------------------------------------------------------------------
# 2. 来源标签（本智能体只使用智眸知识库）
# ---------------------------------------------------------------------------
SOURCE_KB_CLIENT = "智眸知识库"


# ---------------------------------------------------------------------------
# 3. WealthKBAssistant：封装工具构建、Agent 创建、运行、历史管理
# ---------------------------------------------------------------------------
class WealthKBAssistant:
    """
    财富知识库问答助手（LangGraph ReAct 版）

    对外接口与 fund_qa_langgraph_v3.FundQAAssistant 保持一致：
        - __init__(thread_id: Optional[str] = None)
        - process_query(query: str) -> str
        - run(query, thread_id=None, verbose=False) -> dict
        - get_history(thread_id=None) / clear_thread(thread_id=None)

    多轮对话：
        调用方传入的 thread_id 会透传给 LangGraph checkpointer，
        同一个 thread_id 内的历史会被自动记忆，无需业务层手动拼接上下文。
        thread_id 为 None 时使用默认线程（无跨调用记忆）。
    """

    DEFAULT_THREAD_ID = "web-api-kb-default"

    # 类级共享状态：首次实例化时构建一次，所有实例复用
    _tools: List = []
    _agent = None

    @classmethod
    def _init(cls):
        """懒初始化（仅执行一次）：构建工具列表 + ReAct Agent。"""
        if cls._agent is not None:
            return

        if not is_llm_available():
            raise RuntimeError(
                "LLM 不可用：请先设置 LLM_API_KEY 环境变量（或 DASHSCOPE_API_KEY）。"
            )

        cls._build_tools()
        cls._build_agent()
        cls._log_init_info()

    def __init__(self, thread_id: Optional[str] = None):
        # 首次实例化即触发类级懒初始化（幂等）
        self._init()
        self.thread_id = thread_id or self.DEFAULT_THREAD_ID

    # ------------------------------------------------------------------
    # 工具构建
    # ------------------------------------------------------------------
    @classmethod
    def _build_tools(cls):
        """构造智眸知识库 LangChain 工具列表（唯一数据源）。"""
        tools: List = []
        try:
            from knowledge_base_client import get_langchain_tools
            tools = get_langchain_tools()  # 凭据未配置时内部返回 []
        except Exception as e:  # noqa: BLE001
            logger.warning("[wealth-kb] 智眸知识库工具加载失败: %s", e)

        cls._tools = tools or []
        if not cls._tools:
            logger.warning(
                "[wealth-kb] 智眸知识库工具为空（KB_BASE_URL / KB_CLIENT_ID / "
                "KB_CLIENT_SECRET 未配置时无法使用知识库），Agent 将仅以 LLM 作答。"
            )

    # ------------------------------------------------------------------
    # Agent 构建
    # ------------------------------------------------------------------
    @classmethod
    def _build_agent(cls):
        """使用 LangChain v1 官方 create_agent 一行构建 ReAct 循环。"""
        llm = get_llm()
        cls._agent = create_agent(
            model=llm,
            tools=cls._tools,
            system_prompt=SYSTEM_PROMPT,
            checkpointer=InMemorySaver(),      # 多轮对话记忆：按 thread_id 隔离
            debug=False,
        )

    # ------------------------------------------------------------------
    # 初始化日志
    # ------------------------------------------------------------------
    @classmethod
    def _log_init_info(cls):
        logger.info(
            "[wealth-kb] Agent 初始化完成 | 智眸知识库工具数=%d",
            len(cls._tools),
        )

    # ------------------------------------------------------------------
    # 运行接口
    # ------------------------------------------------------------------
    def run(self, query: str, thread_id: str = None, verbose: bool = False) -> dict:
        """
        运行 ReAct Agent 处理用户查询（支持多轮对话）。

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
        # recursion_limit 兜底：避免 LLM 反复触发 tool_calls 导致循环
        config = {
            "configurable": {"thread_id": tid},
            "recursion_limit": 10,
        }
        try:
            state = agent.invoke(
                {"messages": [HumanMessage(content=query)]},
                config=config,
            )
        except GraphRecursionError:
            # 触发兜底：循环被截断时，修复 checkpointer 中
            # "AIMessage 含 tool_calls 但无对应 ToolMessage" 的残缺状态
            logger.warning("[wealth-kb] Agent 达到递归上限，触发兜底回答")
            try:
                snapshot = agent.get_state(config)
                msgs = list(snapshot.values.get("messages", []))
                answered_ids = {
                    m.tool_call_id for m in msgs if isinstance(m, ToolMessage)
                }
                patched = False
                for m in msgs:
                    if isinstance(m, AIMessage) and m.tool_calls:
                        for tc in m.tool_calls:
                            tc_id = tc.get("id") or ""
                            if tc_id and tc_id not in answered_ids:
                                msgs.append(
                                    ToolMessage(
                                        content="[递归上限截断，工具结果未返回]",
                                        tool_call_id=tc_id,
                                    )
                                )
                                patched = True
                if patched:
                    agent.update_state(config, {"messages": msgs})
            except Exception as patch_err:  # noqa: BLE001
                logger.warning("[wealth-kb] 修复 checkpointer 状态失败: %s", patch_err)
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
                    tool_result = ""
                    for m2 in messages:
                        if isinstance(m2, ToolMessage) and m2.tool_call_id == tc.get("id"):
                            tool_result = (
                                m2.content
                                if isinstance(m2.content, str)
                                else str(m2.content)
                            )
                            break
                    tool_calls.append({
                        "name": tool_name,
                        "args": tool_args,
                        "result_preview": tool_result[:200] if tool_result else "",
                        "source": SOURCE_KB_CLIENT,
                    })
                    logger.info(
                        "[wealth-kb] 工具调用 | %s | 来源=%s | args=%s | result=%s",
                        tool_name,
                        SOURCE_KB_CLIENT,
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

    def process_query(self, query: str) -> str:
        """
        处理用户查询，返回最终回答文本（与 fund_qa v3 一致）。
        """
        if not query or not query.strip():
            return "请输入有效的问题。"

        try:
            result = self.run(query, verbose=True)
        except Exception as e:  # noqa: BLE001
            logger.exception("[wealth-kb] 处理失败: %s", e)
            return f"抱歉，处理您的问题时出现错误：{e}"

        return result.get("answer") or "抱歉，未能生成回答，请稍后重试。"

    # ------------------------------------------------------------------
    # 历史管理
    # ------------------------------------------------------------------
    def get_history(self, thread_id: str = None) -> list:
        """获取指定 thread_id 的对话历史（含 system prompt 的 BaseMessage 快照）。"""
        tid = thread_id or self.thread_id
        snapshot = self._agent.get_state({"configurable": {"thread_id": tid}})
        return snapshot.values.get("messages", []) if snapshot else []

    def clear_thread(self, thread_id: str = None) -> None:
        """清空指定 thread_id 的会话记忆（更换 thread_id 或重启进程即真正清空）。"""
        tid = thread_id or self.thread_id
        logger.info("[wealth-kb] 清空会话 thread=%s", tid)


# ---------------------------------------------------------------------------
# 4. 模块级单例 + 向后兼容包装（供 CLI 入口使用）
# ---------------------------------------------------------------------------
_assistant: Optional[WealthKBAssistant] = None


def _ensure_assistant() -> WealthKBAssistant:
    global _assistant
    if _assistant is None:
        _assistant = WealthKBAssistant()
    return _assistant


def run_agent(query: str, thread_id: str = "default", verbose: bool = False) -> dict:
    """模块级接口：委托给单例。"""
    return _ensure_assistant().run(query, thread_id=thread_id, verbose=verbose)


def get_history(thread_id: str) -> list:
    """模块级接口：委托给单例。"""
    return _ensure_assistant().get_history(thread_id)


def clear_thread(thread_id: str) -> None:
    """模块级接口：委托给单例。"""
    _ensure_assistant().clear_thread(thread_id)


# ---------------------------------------------------------------------------
# 5. CLI 入口
# ---------------------------------------------------------------------------
def _run_demo():
    print("=" * 70)
    print("财富知识库问答助手（智眸知识库 · LangGraph ReAct + 多轮记忆）")
    print("=" * 70)
    questions = [
        ("demo-1", "帮我查一下XX产品的准入条件和购买门槛"),
        ("demo-2", "适当性管理的最新内部规范要求有哪些"),
        ("demo-3", "XX策略产品的历史业绩和回撤情况如何"),
        ("demo-4", "XX基金赎回后资金多久到账，标准话术是什么"),
    ]
    for tid, q in questions:
        print(f"\n>>> 用户 [{tid}]: {q}")
        try:
            result = run_agent(q, thread_id=tid, verbose=True)
            print(f"<<< AI  : {result['answer']}")
        except Exception as e:  # noqa: BLE001
            logger.exception("处理失败")
            print(f"<<< 错误: {e}")
        print("-" * 70)


def _interactive_loop(default_thread_id: str = "cli-session"):
    """交互模式：默认所有提问共享同一个 thread_id，支持多轮。"""
    print("=" * 70)
    print(f"财富知识库问答助手 - 交互模式（thread_id={default_thread_id}）")
    print("提示：")
    print("  - 输入 /new        开始新会话（新 thread_id）")
    print("  - 输入 /history    查看当前会话历史")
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
        try:
            result = run_agent(q, thread_id=thread_id, verbose=True)
            print(f"<<< AI: {result['answer']}")
        except Exception as e:  # noqa: BLE001
            logger.exception("处理失败")
            print(f"<<< 错误: {e}")


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="财富知识库问答助手 (智眸知识库 ReAct + 多轮记忆)")
    parser.add_argument("--interactive", "-i", action="store_true", help="进入交互模式（支持多轮）")
    parser.add_argument("--query", "-q", type=str, help="单次提问")
    parser.add_argument("--thread-id", "-t", type=str, default="default", help="会话 ID（同 ID 会记忆上下文）")
    parser.add_argument("--verbose", "-v", action="store_true", help="打印中间步骤")
    args = parser.parse_args()

    if args.query:
        result = run_agent(args.query, thread_id=args.thread_id, verbose=args.verbose)
        print(result["answer"])
    elif args.interactive:
        _interactive_loop(default_thread_id=args.thread_id)
    else:
        _run_demo()
