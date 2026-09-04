#!/usr/bin/env python
# -*- coding: utf-8 -*-

"""
深思熟虑智能体（Deliberative Agent）- 智能投研助手

基于LangGraph实现的深思熟虑型智能体，适用于投资研究场景，能够整合数据，
进行多步骤分析和推理，生成投资观点和研究报告。

核心流程：
1. 感知：通过进门（Comein）与东方财富（EastMoney）MCP 工具收集实时市场数据和信息
2. 建模：构建内部世界模型，理解市场状态
3. 推理：生成多个候选分析方案并模拟结果
4. 决策：选择最优投资观点并形成报告
5. 报告：生成完整研究报告
"""

import os
import sys
import json
import time
import uuid
import logging
from typing import Dict, List, Any, Literal, TypedDict, Optional, Union, Tuple
from datetime import datetime

from langchain.agents import create_agent
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.prompts import ChatPromptTemplate
from langchain_core.output_parsers import StrOutputParser, JsonOutputParser
from pydantic import BaseModel, Field
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.errors import GraphRecursionError
from langgraph.graph import StateGraph, END

# 添加项目根目录到搜索路径以导入共享模块
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from llm_factory import get_llm, is_llm_available

# 配置日志（注意：web_api.py 的 setup_logging() 会统一配置，此处仅获取 logger）
logger = logging.getLogger(__name__)


def _invoke_llm_with_retry(chain, input_data: dict, stage_name: str, max_retries: int = 3) -> Any:
    """
    通用LLM调用重试函数（修复：抽取5个阶段中重复的重试逻辑）
    :param chain: LangChain链式调用对象
    :param input_data: 输入数据字典
    :param stage_name: 阶段名称（用于日志）
    :param max_retries: 最大重试次数
    :return: LLM调用结果
    :raises Exception: 所有重试均失败时抛出最后一次异常
    """
    for attempt in range(max_retries):
        try:
            return chain.invoke(input_data)
        except Exception as e:
            last_error = str(e)
            if attempt == max_retries - 1:
                # 所有重试均失败，抛出脱敏后的错误信息
                raise RuntimeError(f"{stage_name}处理失败，已重试{max_retries}次") from e
            logger.warning("%s第%d次尝试失败，正在重试...", stage_name, attempt + 1)

# 定义输出模型
class PerceptionOutput(BaseModel):
    """感知阶段输出的市场数据和信息"""
    market_overview: str = Field(..., description="市场概况和最新动态")
    key_indicators: Dict[str, str] = Field(..., description="关键经济和市场指标")
    recent_news: List[str] = Field(..., description="近期重要新闻")
    industry_trends: Dict[str, str] = Field(..., description="行业趋势分析")

class ModelingOutput(BaseModel):
    """建模阶段输出的内部世界模型"""
    market_state: str = Field(..., description="当前市场状态评估")
    economic_cycle: str = Field(..., description="经济周期判断")
    risk_factors: List[str] = Field(..., description="主要风险因素")
    opportunity_areas: List[str] = Field(..., description="潜在机会领域")
    market_sentiment: str = Field(..., description="市场情绪分析")

class ReasoningPlan(BaseModel):
    """推理阶段生成的候选分析方案"""
    plan_id: str = Field(..., description="方案ID")
    hypothesis: str = Field(..., description="投资假设")
    analysis_approach: str = Field(..., description="分析方法")
    expected_outcome: str = Field(..., description="预期结果")
    confidence_level: float = Field(..., description="置信度(0-1)")
    pros: List[str] = Field(..., description="方案优势")
    cons: List[str] = Field(..., description="方案劣势")

class DecisionOutput(BaseModel):
    """决策阶段选择的最优投资观点"""
    selected_plan_id: str = Field(..., description="选中的方案ID")
    investment_thesis: str = Field(..., description="投资论点")
    supporting_evidence: List[str] = Field(..., description="支持证据")
    risk_assessment: str = Field(..., description="风险评估")
    recommendation: str = Field(..., description="投资建议")
    timeframe: str = Field(..., description="时间框架")
    
# 定义智能体状态
class ResearchAgentState(TypedDict):
    """研究智能体的状态"""
    # 输入
    research_topic: str  # 研究主题
    industry_focus: str  # 行业焦点
    time_horizon: str  # 时间范围(短期/中期/长期)
    
    # 处理状态
    perception_data: Optional[Dict[str, Any]]  # 感知阶段收集的数据
    mcp_tool_calls_count: int  # 感知阶段实际调用的MCP工具次数
    world_model: Optional[Dict[str, Any]]  # 内部世界模型
    reasoning_plans: Optional[List[Dict[str, Any]]]  # 候选分析方案
    selected_plan: Optional[Dict[str, Any]]  # 选中的最优方案
    
    # 输出
    final_report: Optional[str]  # 最终研究报告
    
    # 控制流
    current_phase: Literal["perception", "modeling", "reasoning", "decision", "report"]
    error: Optional[str]  # 错误信息


# 提示模板
PERCEPTION_PROMPT = """你是一个专业的投资研究分析师，请收集和整理关于以下研究主题的市场数据和信息：

研究主题: {research_topic}
行业焦点: {industry_focus}
时间范围: {time_horizon}

已通过 MCP 工具（进门/东方财富）采集的实时市场数据：
{market_data}

请优先基于上述实时数据整理分析；数据未覆盖的部分再用你的专业知识和经验补充，并注明"基于专业知识推断"。

请从以下几个方面进行市场感知：
1. 市场概况和最新动态
2. 关键经济和市场指标
3. 近期重要新闻（至少3条）
4. 行业趋势分析（至少针对3个细分领域）

根据你的专业知识和经验，提供尽可能详细和准确的信息。

输出格式要求为JSON，包含以下字段：
- market_overview: 字符串
- key_indicators: 字典，键为指标名称，值为指标值和简要解释
- recent_news: 字符串列表，每项为一条重要新闻
- industry_trends: 字典，键为细分领域，值为趋势分析
"""

MODELING_PROMPT = """你是一个资深投资策略师，请根据以下市场数据和信息，构建市场内部模型，进行深度分析：

研究主题: {research_topic}
行业焦点: {industry_focus}
时间范围: {time_horizon}

市场数据和信息:
{perception_data}

请构建一个全面的市场内部模型，包括：
1. 当前市场状态评估
2. 经济周期判断
3. 主要风险因素（至少3个）
4. 潜在机会领域（至少3个）
5. 市场情绪分析

输出格式要求为JSON，包含以下字段：
- market_state: 字符串
- economic_cycle: 字符串
- risk_factors: 字符串列表
- opportunity_areas: 字符串列表
- market_sentiment: 字符串
"""

REASONING_PROMPT = """你是一个战略投资顾问，请根据以下市场模型，生成3个不同的投资分析方案：

研究主题: {research_topic}
行业焦点: {industry_focus}
时间范围: {time_horizon}

市场内部模型:
{world_model}

请为每个方案提供：
1. 方案ID（简短标识符）
2. 投资假设
3. 分析方法
4. 预期结果
5. 置信度（0-1之间的小数）
6. 方案优势（至少3点）
7. 方案劣势（至少2点）

这些方案应该有明显的差异，代表不同的投资思路或分析角度。

输出格式要求为JSON数组，每个元素包含以下字段：
- plan_id: 字符串
- hypothesis: 字符串
- analysis_approach: 字符串
- expected_outcome: 字符串
- confidence_level: 浮点数
- pros: 字符串列表
- cons: 字符串列表
"""

DECISION_PROMPT = """你是一个投资决策委员会主席，请评估以下候选分析方案，选择最优方案并形成投资决策：

研究主题: {research_topic}
行业焦点: {industry_focus}
时间范围: {time_horizon}

市场内部模型:
{world_model}

候选分析方案:
{reasoning_plans}

请基于方案的假设、分析方法、预期结果、置信度以及优缺点，选择最优的投资方案，并给出详细的决策理由。
你的决策应该综合考虑投资潜力、风险水平和时间框架的匹配度。

输出格式要求为JSON，包含以下字段：
- selected_plan_id: 字符串
- investment_thesis: 字符串
- supporting_evidence: 字符串列表
- risk_assessment: 字符串
- recommendation: 字符串
- timeframe: 字符串
"""

REPORT_PROMPT = """你是一个专业的投资研究报告撰写人，请根据以下信息生成一份完整的投资研究报告：

报告日期: {current_date}
研究主题: {research_topic}
行业焦点: {industry_focus}
时间范围: {time_horizon}

市场数据和信息:
{perception_data}

市场内部模型:
{world_model}

选定的投资决策:
{selected_plan}

请生成一份结构完整、逻辑清晰的投研报告，包括但不限于：
1. 报告标题和摘要
2. 市场和行业背景
3. 核心投资观点
4. 详细分析论证
5. 风险因素
6. 投资建议
7. 时间框架和预期回报

报告应当专业、客观，同时提供足够的分析深度和洞见。
"""

# ---------------------------------------------------------------------------
# 感知阶段 MCP 工具（进门 Comein + 东方财富 EastMoney）
# ---------------------------------------------------------------------------
_perception_tools: Optional[List[Any]] = None
_perception_tools_loaded = False
_perception_collector = None


def _load_perception_tools() -> List[Any]:
    """懒加载感知阶段的 MCP 工具（进门 + 东方财富），进程内只加载一次。

    任一 MCP 未配置（COMEIN_MCP_KEY / EM_API_KEY 缺失）或握手失败时，
    对应工具列表为空，不影响主流程。
    """
    global _perception_tools, _perception_tools_loaded
    if _perception_tools_loaded:
        return _perception_tools or []
    _perception_tools_loaded = True

    tools: List[Any] = []
    try:
        from comein_mcp import get_langchain_tools as get_comein_tools
        comein_tools = get_comein_tools()
        logger.info("[感知阶段] 进门 MCP 工具加载: %d 个", len(comein_tools))
        tools.extend(comein_tools)
    except Exception as e:  # noqa: BLE001
        logger.warning("[感知阶段] 进门 MCP 工具加载失败: %s", e)

    try:
        from eastmoney_mcp import get_langchain_tools as get_em_tools
        em_tools = get_em_tools()
        logger.info("[感知阶段] 东方财富 MCP 工具加载: %d 个", len(em_tools))
        tools.extend(em_tools)
    except Exception as e:  # noqa: BLE001
        logger.warning("[感知阶段] 东方财富 MCP 工具加载失败: %s", e)

    _perception_tools = tools
    return tools


PERCEPTION_COLLECTOR_PROMPT = """你是投研数据采集员，负责调用已挂载的行情/资讯工具（进门 MCP、东方财富 MCP）收集真实市场数据。

工作原则：
- 优先调用工具获取实时数据，严禁凭记忆编造行情、价格、新闻。
- 同一工具同一参数只调用一次，避免重复调用。
- 某个工具调用失败或无数据时，换用其它工具；全部失败则如实说明。
- 收集完成后，把所有工具结果整理为结构化摘要（市场概况/关键指标/重要新闻/行业趋势），并注明数据来源。"""


def _get_perception_collector():
    """构建（并缓存）感知阶段的 MCP ReAct 数据采集智能体；无工具时返回 None。"""
    global _perception_collector
    if _perception_collector is None:
        tools = _load_perception_tools()
        if not tools:
            return None
        _perception_collector = create_agent(
            model=get_llm(),
            tools=tools,
            system_prompt=PERCEPTION_COLLECTOR_PROMPT,
            checkpointer=InMemorySaver(),
        )
    return _perception_collector


def _collect_market_data_via_mcp(
    research_topic: str, industry_focus: str, time_horizon: str
) -> Tuple[str, int]:
    """通过进门/东方财富 MCP 工具的 ReAct 智能体采集实时市场数据。

    无可用工具或执行失败时返回 ("", 0)，感知阶段自动回退为 LLM 基于知识作答。
    :return: (市场数据摘要, 实际调用的MCP工具次数)
    """
    collector = _get_perception_collector()
    if collector is None:
        logger.info("[感知阶段] 无可用 MCP 工具，回退为 LLM 基于知识作答")
        return "", 0

    query = (
        f"研究主题：{research_topic}\n"
        f"行业焦点：{industry_focus}\n"
        f"时间范围：{time_horizon}\n\n"
        "请调用可用的行情/资讯工具，围绕上述主题收集：\n"
        "1. 市场概况与最新动态（大盘指数、板块表现）\n"
        "2. 关键经济与市场指标（指数点位、涨跌幅、成交量等）\n"
        "3. 近期重要新闻/公告/资讯（至少3条）\n"
        "4. 行业细分领域趋势（至少3个细分领域）\n\n"
        "最后将所有工具返回的数据整理为结构化文字摘要。"
    )

    try:
        result = collector.invoke(
            {"messages": [HumanMessage(content=query)]},
            config={
                "configurable": {"thread_id": f"perception-{uuid.uuid4().hex}"},
                "recursion_limit": 15,
            },
        )
        messages = result.get("messages", [])

        # 统计并记录本轮 MCP 工具调用（可观测性 + 前端进度统计）
        tool_call_count = 0
        for msg in messages:
            if isinstance(msg, AIMessage) and msg.tool_calls:
                tool_call_count += len(msg.tool_calls)
                for tc in msg.tool_calls:
                    logger.info(
                        "[感知阶段] MCP 工具调用 | %s | args=%s",
                        tc.get("name", ""),
                        tc.get("args", {}),
                    )
        logger.info("[感知阶段] 共调用 %d 次 MCP 工具", tool_call_count)

        # 提取最终 AI 回答（跳过含 tool_calls 的中间消息）
        for msg in reversed(messages):
            if isinstance(msg, AIMessage) and not msg.tool_calls:
                content = msg.content
                return (content if isinstance(content, str) else str(content)), tool_call_count
        return "", tool_call_count
    except GraphRecursionError:
        logger.warning("[感知阶段] MCP 数据采集达到递归上限，回退为 LLM 知识作答")
        return "", 0
    except Exception as e:  # noqa: BLE001
        logger.warning("[感知阶段] MCP 数据采集失败: %s，回退为 LLM 知识作答", e)
        return "", 0


# 第一阶段：感知 - 通过进门/东方财富 MCP 收集市场数据和信息
def perception(state: ResearchAgentState) -> ResearchAgentState:
    """感知阶段：通过进门/东方财富 MCP 工具收集市场数据，并结构化整理"""

    logger.info("1. 感知阶段：收集市场数据和信息...")
    start_time = time.perf_counter()

    try:
        # 第一步：通过进门/东方财富 MCP ReAct 智能体采集实时市场数据
        market_data, mcp_tool_calls = _collect_market_data_via_mcp(
            state["research_topic"], state["industry_focus"], state["time_horizon"]
        )

        # 第二步：将采集数据结构化为感知输出
        prompt = ChatPromptTemplate.from_template(PERCEPTION_PROMPT)

        # 构建输入
        input_data = {
            "research_topic": state["research_topic"],
            "industry_focus": state["industry_focus"],
            "time_horizon": state["time_horizon"],
            "market_data": market_data or "（无 MCP 实时数据，请基于专业知识和经验作答）"
        }

        # 调用LLM，增加重试机制（使用通用重试函数）
        chain = prompt | get_llm() | JsonOutputParser()
        result = _invoke_llm_with_retry(chain, input_data, "感知阶段")

        # 更新状态
        logger.info("感知阶段完成（耗时 %.2f 秒，MCP工具调用 %d 次）", time.perf_counter() - start_time, mcp_tool_calls)
        return {
            **state,
            "perception_data": result,
            "mcp_tool_calls_count": mcp_tool_calls,
            "current_phase": "modeling"
        }
    except Exception as e:
        logger.error("感知阶段处理失败（耗时 %.2f 秒）: %s", time.perf_counter() - start_time, str(e))
        return {
            **state,
            "error": f"感知阶段处理失败，请稍后重试",
            "current_phase": "perception"  # 保持在当前阶段
        }

# 第二阶段：建模 - 构建内部世界模型
def modeling(state: ResearchAgentState) -> ResearchAgentState:
    """建模阶段：构建内部世界模型，理解市场状态"""

    logger.info("2. 建模阶段：构建内部世界模型...")
    start_time = time.perf_counter()

    try:
        # 确保感知数据已存在
        if not state.get("perception_data"):
            logger.error("建模阶段缺少感知数据")
            return {
                **state,
                "error": "建模阶段缺少感知数据",
                "current_phase": "perception"  # 回到感知阶段
            }
        
        # 准备提示
        prompt = ChatPromptTemplate.from_template(MODELING_PROMPT)
        
        # 构建输入
        input_data = {
            "research_topic": state["research_topic"],
            "industry_focus": state["industry_focus"],
            "time_horizon": state["time_horizon"],
            "perception_data": json.dumps(state["perception_data"], ensure_ascii=False, indent=2)
        }
        
        # 调用LLM，增加重试机制（使用通用重试函数）
        chain = prompt | get_llm() | JsonOutputParser()
        result = _invoke_llm_with_retry(chain, input_data, "建模阶段")

        # 更新状态
        logger.info("建模阶段完成（耗时 %.2f 秒）", time.perf_counter() - start_time)
        return {
            **state,
            "world_model": result,
            "current_phase": "reasoning"
        }
    except Exception as e:
        logger.error("建模阶段处理失败（耗时 %.2f 秒）: %s", time.perf_counter() - start_time, str(e))
        return {
            **state,
            "error": f"建模阶段处理失败，请稍后重试",
            "current_phase": "modeling"  # 保持在当前阶段
        }

# 第三阶段：推理 - 生成候选分析方案
def reasoning(state: ResearchAgentState) -> ResearchAgentState:
    """推理阶段：生成多个候选分析方案并模拟结果"""

    logger.info("3. 推理阶段：生成候选分析方案...")
    start_time = time.perf_counter()

    try:
        # 确保世界模型已存在
        if not state.get("world_model"):
            logger.error("推理阶段缺少世界模型")
            return {
                **state,
                "error": "推理阶段缺少世界模型",
                "current_phase": "modeling"  # 回到建模阶段
            }
        
        # 准备提示
        prompt = ChatPromptTemplate.from_template(REASONING_PROMPT)
        
        # 构建输入
        input_data = {
            "research_topic": state["research_topic"],
            "industry_focus": state["industry_focus"],
            "time_horizon": state["time_horizon"],
            "world_model": json.dumps(state["world_model"], ensure_ascii=False, indent=2)
        }
        
        # 调用LLM，增加重试机制（使用通用重试函数）
        chain = prompt | get_llm() | JsonOutputParser()
        result = _invoke_llm_with_retry(chain, input_data, "推理阶段")

        # 更新状态
        logger.info("推理阶段完成（耗时 %.2f 秒）", time.perf_counter() - start_time)
        return {
            **state,
            "reasoning_plans": result,
            "current_phase": "decision"
        }
    except Exception as e:
        logger.error("推理阶段处理失败（耗时 %.2f 秒）: %s", time.perf_counter() - start_time, str(e))
        return {
            **state,
            "error": f"推理阶段处理失败，请稍后重试",
            "current_phase": "reasoning"  # 保持在当前阶段
        }

# 第四阶段：决策 - 选择最优方案
def decision(state: ResearchAgentState) -> ResearchAgentState:
    """决策阶段：评估候选方案并选择最优投资观点"""

    logger.info("4. 决策阶段：选择最优投资观点...")
    start_time = time.perf_counter()

    try:
        # 确保候选方案已存在
        if not state.get("reasoning_plans"):
            logger.error("决策阶段缺少候选方案")
            return {
                **state,
                "error": "决策阶段缺少候选方案",
                "current_phase": "reasoning"  # 回到推理阶段
            }
        
        # 准备提示
        prompt = ChatPromptTemplate.from_template(DECISION_PROMPT)
        
        # 构建输入
        input_data = {
            "research_topic": state["research_topic"],
            "industry_focus": state["industry_focus"],
            "time_horizon": state["time_horizon"],
            "world_model": json.dumps(state["world_model"], ensure_ascii=False, indent=2),
            "reasoning_plans": json.dumps(state["reasoning_plans"], ensure_ascii=False, indent=2)
        }
        
        # 调用LLM，增加重试机制（使用通用重试函数）
        chain = prompt | get_llm() | JsonOutputParser()
        result = _invoke_llm_with_retry(chain, input_data, "决策阶段")

        # 更新状态
        logger.info("决策阶段完成（耗时 %.2f 秒）", time.perf_counter() - start_time)
        return {
            **state,
            "selected_plan": result,
            "current_phase": "report"
        }
    except Exception as e:
        logger.error("决策阶段处理失败（耗时 %.2f 秒）: %s", time.perf_counter() - start_time, str(e))
        return {
            **state,
            "error": f"决策阶段处理失败，请稍后重试",
            "current_phase": "decision"  # 保持在当前阶段
        }

# 第五阶段：报告 - 生成完整研究报告
def report_generation(state: ResearchAgentState) -> ResearchAgentState:
    """报告阶段：生成完整的投资研究报告"""

    logger.info("5. 报告阶段：生成完整研究报告...")
    start_time = time.perf_counter()

    try:
        # 确保选定方案已存在
        if not state.get("selected_plan"):
            logger.error("报告阶段缺少选定方案")
            return {
                **state,
                "error": "报告阶段缺少选定方案",
                "current_phase": "decision"  # 回到决策阶段
            }
        
        # 准备提示
        prompt = ChatPromptTemplate.from_template(REPORT_PROMPT)
        
        # 构建输入
        input_data = {
            "current_date": datetime.now().strftime("%Y年%m月%d日"),
            "research_topic": state["research_topic"],
            "industry_focus": state["industry_focus"],
            "time_horizon": state["time_horizon"],
            "perception_data": json.dumps(state["perception_data"], ensure_ascii=False, indent=2),
            "world_model": json.dumps(state["world_model"], ensure_ascii=False, indent=2),
            "selected_plan": json.dumps(state["selected_plan"], ensure_ascii=False, indent=2)
        }
        
        # 调用LLM，增加重试机制（使用通用重试函数）
        chain = prompt | get_llm() | StrOutputParser()
        result = _invoke_llm_with_retry(chain, input_data, "报告生成阶段")

        # 更新状态
        logger.info("报告生成阶段完成（耗时 %.2f 秒）", time.perf_counter() - start_time)
        return {
            **state,
            "final_report": result,
            "current_phase": "completed"
        }
    except Exception as e:
        logger.error("报告生成阶段处理失败（耗时 %.2f 秒）: %s", time.perf_counter() - start_time, str(e))
        return {
            **state,
            "error": "报告生成阶段处理失败，请稍后重试",
            "current_phase": "report"  # 保持在当前阶段
        }

# 创建智能体工作流图
def create_research_agent_workflow() -> StateGraph:
    """创建深思熟虑型研究智能体工作流图"""
    
    # 创建状态图
    workflow = StateGraph(ResearchAgentState)
    
    # 添加节点
    workflow.add_node("perception", perception)
    workflow.add_node("modeling", modeling)
    workflow.add_node("reasoning", reasoning)
    workflow.add_node("decision", decision)
    workflow.add_node("report", report_generation)
    
    # 设置入口点
    workflow.set_entry_point("perception")
    
    # 设置边和转换条件
    workflow.add_edge("perception", "modeling")
    workflow.add_edge("modeling", "reasoning")
    workflow.add_edge("reasoning", "decision")
    workflow.add_edge("decision", "report")
    workflow.add_edge("report", END)
    
    # 编译工作流
    return workflow.compile()

# 测试函数
def run_research_agent(topic: str, industry: str, horizon: str) -> Dict[str, Any]:
    """
    运行研究智能体并返回结果（同步版本）
    :param topic: 研究主题
    :param industry: 行业焦点
    :param horizon: 时间范围
    :return: 智能体运行结果
    """
    # 创建工作流
    agent = create_research_agent_workflow()

    # 准备初始状态
    initial_state = {
        "research_topic": topic,
        "industry_focus": industry,
        "time_horizon": horizon,
        "perception_data": None,
        "mcp_tool_calls_count": 0,
        "world_model": None,
        "reasoning_plans": None,
        "selected_plan": None,
        "final_report": None,
        "current_phase": "perception",
        "error": None
    }
    logger.info("LangGraph Mermaid流程图：")
    logger.info(agent.get_graph().draw_mermaid())

    # 运行智能体
    result = agent.invoke(initial_state)

    return result


async def arun_research_agent(topic: str, industry: str, horizon: str) -> Dict[str, Any]:
    """
    运行研究智能体并返回结果（异步版本）
    :param topic: 研究主题
    :param industry: 行业焦点
    :param horizon: 时间范围
    :return: 智能体运行结果
    """
    import asyncio
    return await asyncio.to_thread(run_research_agent, topic, industry, horizon)


def run_research_agent_stream(topic: str, industry: str, horizon: str):
    """
    运行研究智能体并流式返回每个阶段的结果（生成器版本）
    每个阶段按节点逐步执行，yield SSE兼容的事件字典
    :param topic: 研究主题
    :param industry: 行业焦点
    :param horizon: 时间范围
    :yield: 阶段事件字典，包含 stage / status / data 字段
    """
    agent = create_research_agent_workflow()
    stages = [
        ("perception", "感知阶段", "正在收集市场数据和信息..."),
        ("modeling", "建模阶段", "正在构建行业分析模型..."),
        ("reasoning", "推理阶段", "正在生成投资逻辑和策略..."),
        ("decision", "决策阶段", "正在评估和选择最优方案..."),
        ("report", "报告阶段", "正在生成完整投研报告..."),
    ]

    # 初始状态
    state: Dict[str, Any] = {
        "research_topic": topic,
        "industry_focus": industry,
        "time_horizon": horizon,
        "perception_data": None,
        "mcp_tool_calls_count": 0,
        "world_model": None,
        "reasoning_plans": None,
        "selected_plan": None,
        "final_report": None,
        "current_phase": "perception",
        "error": None
    }

    # 逐节点执行并推送进度
    for stage_key, stage_name, stage_desc in stages:
        yield {"event": "stage_start", "stage": stage_key, "name": stage_name, "message": stage_desc}

        try:
            node_fn = {
                "perception": perception,
                "modeling": modeling,
                "reasoning": reasoning,
                "decision": decision,
                "report": report_generation,
            }[stage_key]
            state = node_fn(state)

            if state.get("error"):
                yield {"event": "error", "stage": stage_key, "error": state["error"]}
                return

            # 推送阶段完成和概要数据
            summary = ""
            if stage_key == "perception" and state.get("perception_data"):
                mcp_count = state.get("mcp_tool_calls_count") or 0
                if mcp_count > 0:
                    summary = f"完成数据收集，识别了{mcp_count}条市场信息"
                else:
                    summary = "完成数据收集"
            elif stage_key == "modeling" and state.get("world_model"):
                summary = "完成行业模型构建"
            elif stage_key == "reasoning" and state.get("reasoning_plans"):
                summary = f"生成了投资策略方案"
            elif stage_key == "decision" and state.get("selected_plan"):
                summary = "已选择最优投资方案"
            elif stage_key == "report" and state.get("final_report"):
                summary = "投研报告生成完毕"

            yield {"event": "stage_done", "stage": stage_key, "name": stage_name, "summary": summary}

        except Exception as e:
            logger.exception("阶段 %s 执行失败", stage_key)
            yield {"event": "error", "stage": stage_key, "error": str(e)}
            return

    # 推送完整报告
    yield {
        "event": "complete",
        "report": state.get("final_report", "未生成报告"),
        "topic": topic,
        "industry": industry,
        "horizon": horizon,
    }

# 主函数
if __name__ == "__main__":
    print("=== 深思熟虑智能体 - 智能投研助手 ===\n")
    print("使用模型：Qwen-Turbo-2025-04-28\n")
    
    # 用户输入
    topic = input("请输入研究主题 (例如: 新能源汽车行业投资机会): ")
    industry = input("请输入行业焦点 (例如: 电动汽车制造、电池技术): ")
    horizon = input("请输入时间范围 [短期/中期/长期]: ")
    
    print("\n智能投研助手开始工作...\n")
    
    try:
        # 运行智能体
        result = run_research_agent(topic, industry, horizon)
        
        # 处理结果
        if result.get("error"):
            print(f"\n发生错误: {result['error']}")
        else:
            print("\n=== 最终研究报告 ===\n")
            print(result.get("final_report", "未生成报告"))
            
            # 保存报告
            timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
            filename = f"research_report_{timestamp}.txt"
            
            with open(filename, "w", encoding="utf-8") as f:
                f.write(result.get("final_report", "未生成报告"))
            
            print(f"\n报告已保存为: {filename}")
            
    except Exception as e:
        print(f"\n运行过程中发生错误: {str(e)}") 