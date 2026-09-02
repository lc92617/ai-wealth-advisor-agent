#!/usr/bin/env python3
# -*- coding: utf-8 -*-

"""
智能投顾AI助手系统 - 统一入口

整合三个子系统的统一启动脚本：
1. 私募基金运作指引问答助手（反应式）
2. 智能投研助手（深思熟虑）
3. 投顾AI助手（混合式）

支持通过环境变量或交互式配置自定义LLM模型（兼容所有OpenAI兼容API）：
  LLM_API_KEY        - API密钥（兼容旧变量 DASHSCOPE_API_KEY）
  LLM_BASE_URL       - API基础URL
  LLM_MODEL_NAME     - 模型名称
  LLM_TEMPERATURE    - 采样温度
  LLM_TIMEOUT        - 请求超时秒数
"""

import os
import sys

# 将项目根目录和各子目录添加到模块搜索路径
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, BASE_DIR)
sys.path.insert(0, os.path.join(BASE_DIR, "01-私募基金运作指引问答助手（反应式）"))
sys.path.insert(0, os.path.join(BASE_DIR, "02-智能投研助手（深思熟虑）"))
sys.path.insert(0, os.path.join(BASE_DIR, "03-投顾AI助手（混合式）"))

# 导入共享配置（与 web_api.py 使用同一套配置）
from settings import settings
from llm_factory import is_llm_available, reset_llm


# ========== 常见模型提供商预设 ==========

_MODEL_PRESETS = {
    "1": {
        "name": "通义千问（Qwen）",
        "base_url": "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "model_name": "Qwen-Turbo-2025-04-28",
    },
    "2": {
        "name": "MiniMax",
        "base_url": "https://api.minimax.chat/v1",
        "model_name": "MiniMax-Text-01",
    },
    "3": {
        "name": "DeepSeek",
        "base_url": "https://api.deepseek.com/v1",
        "model_name": "deepseek-chat",
    },
    "4": {
        "name": "Moonshot (Kimi)",
        "base_url": "https://api.moonshot.cn/v1",
        "model_name": "moonshot-v1-8k",
    },
}


def check_api_key():
    """
    检查LLM API密钥是否已配置（支持 LLM_API_KEY 和 DASHSCOPE_API_KEY）
    :return: True表示已配置，False表示未配置
    """
    if is_llm_available():
        return True
    print("=" * 60)
    print("错误：未检测到 LLM_API_KEY（或 DASHSCOPE_API_KEY）环境变量")
    print("请先设置API密钥：")
    print("  Windows: set LLM_API_KEY=your-api-key")
    print("  Linux/Mac: export LLM_API_KEY=your-api-key")
    print("也可在主菜单选择「配置自定义模型」进行交互式配置")
    print("=" * 60)
    return False


def show_model_config():
    """
    显示当前LLM模型配置信息
    """
    api_key = settings.llm_api_key or settings.dashscope_api_key
    base_url = settings.llm_base_url
    model_name = settings.llm_model_name
    temperature = settings.llm_temperature
    timeout = settings.llm_timeout

    # 脱敏显示API Key
    if api_key:
        masked_key = api_key[:4] + "*" * (len(api_key) - 8) + api_key[-4:] if len(api_key) > 8 else "****"
    else:
        masked_key = "未配置"

    print("\n" + "-" * 60)
    print("  当前LLM模型配置")
    print("-" * 60)
    print(f"  API Key:     {masked_key}")
    print(f"  Base URL:    {base_url}")
    print(f"  模型名称:    {model_name}")
    print(f"  采样温度:    {temperature}")
    print(f"  超时(秒):    {timeout}")
    print(f"  状态:        {'✓ 已配置' if api_key else '✗ 未配置'}")
    print("-" * 60)


def configure_model():
    """
    交互式配置自定义LLM模型
    通过运行时设置环境变量，并重置LLM单例以使新配置生效
    """
    print("\n" + "=" * 60)
    print("  配置自定义LLM模型")
    print("=" * 60)
    print("\n请选择模型提供商（也可自定义）：\n")
    for key, preset in _MODEL_PRESETS.items():
        print(f"  {key}. {preset['name']}")
    print(f"  0. 自定义配置")
    print()

    choice = input("请输入选项(0-4): ").strip()

    if choice in _MODEL_PRESETS:
        preset = _MODEL_PRESETS[choice]
        base_url = preset["base_url"]
        model_name = preset["model_name"]
        print(f"\n已选择: {preset['name']}")
        print(f"  Base URL: {base_url}")
        print(f"  模型名称: {model_name}")
        # 允许覆盖模型名称
        custom_model = input(f"模型名称（回车保留默认 {model_name}）: ").strip()
        if custom_model:
            model_name = custom_model
    elif choice == "0":
        base_url = input("请输入 API Base URL: ").strip()
        model_name = input("请输入模型名称: ").strip()
        if not base_url or not model_name:
            print("Base URL 和模型名称不能为空，配置已取消。")
            return
    else:
        print("无效选项，配置已取消。")
        return

    api_key = input("请输入 API Key: ").strip()
    if not api_key:
        print("API Key 不能为空，配置已取消。")
        return

    temperature = input("采样温度（回车默认 0.3）: ").strip()
    if not temperature:
        temperature = "0.3"

    timeout = input("请求超时秒数（回车默认 600）: ").strip()
    if not timeout:
        timeout = "600"

    # 设置环境变量（运行时生效，供 llm_factory 等模块读取）
    os.environ['LLM_API_KEY'] = api_key
    os.environ['LLM_BASE_URL'] = base_url
    os.environ['LLM_MODEL_NAME'] = model_name
    os.environ['LLM_TEMPERATURE'] = temperature
    os.environ['LLM_TIMEOUT'] = timeout

    # 同步更新共享 settings 对象（与 web_api.py 使用同一实例）
    settings.llm_api_key = api_key
    settings.llm_base_url = base_url
    settings.llm_model_name = model_name
    settings.llm_temperature = float(temperature)
    settings.llm_timeout = int(timeout)

    # 重置LLM单例，使新配置在下次调用时生效
    reset_llm()

    print("\n✓ 模型配置已保存（仅当前会话有效）")
    show_model_config()


def run_fund_qa():
    """
    启动私募基金问答助手（反应式）
    版本可通过环境变量 FUND_QA_VERSION 切换：v3（默认，LangGraph ReAct）/ v2（反应式硬编码流程）
    """
    if not check_api_key():
        return

    version = settings.fund_qa_version.lower().strip()
    if version == "v2":
        from fund_qa_langgraph_v2 import FundQAAssistant
        assistant = FundQAAssistant()
        version_label = "v2（反应式硬编码流程）"
    elif version == "v3":
        from fund_qa_langgraph_v3 import FundQAAssistant as FundQAAssistantV3
        assistant = FundQAAssistantV3()
        version_label = "v3（LangGraph ReAct 自主决策）"
    else:
        print(f"不支持的 FUND_QA_VERSION={version!r}，仅支持 'v2' 或 'v3'")
        return

    print("\n" + "=" * 60)
    print(f"  私募基金运作指引问答助手（反应式）[{version_label}]")
    print("  输入 exit 退出，输入 help 查看帮助")
    print("=" * 60 + "\n")

    while True:
        try:
            query = input("请输入您的私募基金问题：")
        except (EOFError, KeyboardInterrupt):
            print("\n已退出。")
            break
        if query.strip().lower() == "exit":
            print("已退出。")
            break
        if query.strip().lower() == "help":
            print("支持以下类型的提问：")
            print("  - 标准问法：私募基金的合格投资者标准是什么？")
            print("  - 关键词查询：合格投资者")
            print("  - 口语化表达：想投私募基金需要什么条件？")
            print("  - 场景化提问：公司投资私募基金有什么要求？")
            continue
        if not query.strip():
            continue
        answer = assistant.process_query(query)
        print(f"\n{answer}\n")


def run_research_assistant():
    """
    启动智能投研助手（深思熟虑）
    """
    if not check_api_key():
        return
    from deliberative_research_langgraph import run_research_agent

    print("\n" + "=" * 60)
    print("  智能投研助手（深思熟虑）")
    print("=" * 60 + "\n")

    topic = input("请输入研究主题 (例如: 新能源汽车行业投资机会): ").strip()
    if not topic:
        print("研究主题不能为空。")
        return
    industry = input("请输入行业焦点 (例如: 电动汽车制造、电池技术): ").strip()
    if not industry:
        industry = "综合"
    horizon = input("请输入时间范围 [短期/中期/长期]: ").strip()
    if horizon not in ("短期", "中期", "长期"):
        horizon = "中期"

    print(f"\n智能投研助手开始工作...\n")
    try:
        result = run_research_agent(topic, industry, horizon)
        if result.get("error"):
            print(f"\n发生错误: {result['error']}")
        else:
            print("\n=== 最终研究报告 ===\n")
            print(result.get("final_report", "未生成报告"))
    except Exception as e:
        print(f"\n运行过程中发生错误: {str(e)}")


def run_wealth_advisor():
    """
    启动投顾AI助手（混合式）
    """
    if not check_api_key():
        return
    from hybrid_wealth_advisor_langgraph import run_wealth_advisor, SAMPLE_CUSTOMER_PROFILES

    print("\n" + "=" * 60)
    print("  投顾AI助手（混合式）")
    print("=" * 60 + "\n")

    # 示例查询
    sample_queries = [
        "今天上证指数的表现如何？",
        "请解释一下什么是ETF？",
        "根据当前市场情况，我应该如何调整投资组合以应对可能的经济衰退？",
        "考虑到我的退休目标，请评估我当前的投资策略并提供优化建议。",
        "我想为子女准备教育金，请帮我设计一个10年期的投资计划。",
    ]

    print("请选择一个示例查询或输入您自己的查询:\n")
    for i, query in enumerate(sample_queries, 1):
        print(f"  {i}. {query}")
    print("  0. 输入自定义查询")

    choice = input("\n请输入选项数字(0-5): ").strip()
    if choice == "0":
        user_query = input("请输入您的查询: ").strip()
    else:
        try:
            idx = int(choice) - 1
            if 0 <= idx < len(sample_queries):
                user_query = sample_queries[idx]
            else:
                print("无效选择，使用默认查询")
                user_query = sample_queries[0]
        except ValueError:
            print("无效输入，使用默认查询")
            user_query = sample_queries[0]

    if not user_query:
        print("查询不能为空。")
        return

    # 选择客户画像
    print("\n选择客户画像:")
    for cid, profile in SAMPLE_CUSTOMER_PROFILES.items():
        print(f"  {cid}: {profile['risk_tolerance']}投资者 (组合价值: {profile['portfolio_value']:,.0f}元)")
    customer_choice = input("请输入客户ID (默认customer1): ").strip()
    customer_id = customer_choice if customer_choice in SAMPLE_CUSTOMER_PROFILES else "customer1"

    print(f"\n正在处理...\n")
    try:
        from datetime import datetime
        start_time = datetime.now()
        result = run_wealth_advisor(user_query, customer_id)
        end_time = datetime.now()

        if result.get("error"):
            print(f"处理过程中发生错误: {result['error']}")
            print(f"\n最终响应: {result.get('final_response', '未能生成响应')}")
        else:
            process_mode = result.get("processing_mode", "未知")
            if process_mode == "reactive":
                print("【处理模式: 反应式】- 快速响应简单查询")
            else:
                print("【处理模式: 深思熟虑】- 深度分析复杂查询")

            print("\n=== 响应结果 ===\n")
            print(result.get("final_response", "未生成响应"))

        process_time = (end_time - start_time).total_seconds()
        print(f"\n处理用时: {process_time:.2f}秒")
    except Exception as e:
        print(f"\n运行过程中发生意外错误: {str(e)}")


def main():
    """
    主入口函数，提供子系统选择菜单
    """
    print("\n" + "=" * 60)
    print("       智能投顾AI助手系统")
    print("=" * 60)
    print("\n请选择要启动的子系统：\n")
    print("  1. 私募基金运作指引问答助手（反应式）")
    print("     - 22条私募基金规则智能问答")
    print("     - 适合：合规查询、规则咨询")
    print()
    print("  2. 智能投研助手（深思熟虑）")
    print("     - 五阶段深度投研分析")
    print("     - 适合：行业研究、投资报告生成")
    print()
    print("  3. 投顾AI助手（混合式）")
    print("     - 智能路由+个性化投资建议")
    print("     - 适合：财富管理、投资规划")
    print()
    print("  4. 配置自定义模型")
    print("     - 交互式配置LLM提供商、模型、API Key等")
    print()
    print("  5. 查看当前模型配置")
    print("     - 显示当前LLM模型配置信息")
    print()
    print("  0. 退出")
    print()

    while True:
        choice = input("请输入选项(0-5): ").strip()
        if choice == "1":
            run_fund_qa()
            break
        elif choice == "2":
            run_research_assistant()
            break
        elif choice == "3":
            run_wealth_advisor()
            break
        elif choice == "4":
            configure_model()
        elif choice == "5":
            show_model_config()
        elif choice == "0":
            print("已退出。")
            break
        else:
            print("无效选项，请重新输入(0-5)。")


if __name__ == "__main__":
    main()
