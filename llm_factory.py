"""
共享LLM工厂模块
统一管理LLM实例的创建和配置，支持多种模型提供商（千问、MiniMax、DeepSeek、Moonshot等）。
通过OpenAI兼容API接口统一调用，消除三个子系统中的代码重复。

环境变量配置：
    LLM_API_KEY        - API密钥（兼容旧变量 DASHSCOPE_API_KEY）
    LLM_BASE_URL       - API基础URL（默认：千问兼容模式地址）
    LLM_MODEL_NAME     - 模型名称（默认：Qwen-Turbo-2025-04-28）
    LLM_TEMPERATURE    - 采样温度（默认：0.3）
    LLM_TIMEOUT        - 请求超时秒数（默认：120）

常见提供商配置示例：

  # 通义千问（默认，向后兼容）
  LLM_API_KEY=sk-xxx
  LLM_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
  LLM_MODEL_NAME=Qwen-Turbo-2025-04-28

  # MiniMax
  LLM_API_KEY=xxx
  LLM_BASE_URL=https://api.minimax.chat/v1
  LLM_MODEL_NAME=MiniMax-Text-01

  # DeepSeek
  LLM_API_KEY=sk-xxx
  LLM_BASE_URL=https://api.deepseek.com/v1
  LLM_MODEL_NAME=deepseek-chat

  # Moonshot (Kimi)
  LLM_API_KEY=sk-xxx
  LLM_BASE_URL=https://api.moonshot.cn/v1
  LLM_MODEL_NAME=moonshot-v1-8k
"""
import os
import logging
from typing import Optional
from langchain_openai import ChatOpenAI
from langchain_core.language_models import BaseChatModel

logger = logging.getLogger(__name__)

_llm_instance: Optional[BaseChatModel] = None


def get_llm(model_name: str = None) -> BaseChatModel:
    """
    获取LLM实例（全局单例，延迟初始化）

    通过环境变量配置模型提供商，支持所有OpenAI兼容API的模型服务。
    :param model_name: 可选，覆盖环境变量LLM_MODEL_NAME的模型名称
    :return: ChatOpenAI LLM实例
    :raises ValueError: 未配置API_KEY时抛出
    """
    global _llm_instance
    if _llm_instance is not None:
        return _llm_instance

    api_key = os.getenv('LLM_API_KEY', '') or os.getenv('DASHSCOPE_API_KEY', '')
    if not api_key:
        raise ValueError(
            "未检测到LLM_API_KEY（或DASHSCOPE_API_KEY）环境变量，请先设置：\n"
            "  set LLM_API_KEY=your-api-key\n"
            "  set LLM_BASE_URL=https://api.minimax.chat/v1  (可选)\n"
            "  set LLM_MODEL_NAME=MiniMax-Text-01  (可选)"
        )

    base_url = os.getenv('LLM_BASE_URL', 'https://dashscope.aliyuncs.com/compatible-mode/v1')
    resolved_model = model_name or os.getenv('LLM_MODEL_NAME', 'Qwen-Turbo-2025-04-28')
    temperature = float(os.getenv('LLM_TEMPERATURE', '0.3'))
    timeout = int(os.getenv('LLM_TIMEOUT', '120'))

    _llm_instance = ChatOpenAI(
        model=resolved_model,
        api_key=api_key,
        base_url=base_url,
        temperature=temperature,
        timeout=timeout,
    )
    logger.info("LLM实例初始化完成: model=%s, base_url=%s", resolved_model, base_url)
    return _llm_instance


def reset_llm():
    """
    重置LLM实例（主要用于测试环境切换模型）
    """
    global _llm_instance
    _llm_instance = None
    logger.info("LLM实例已重置")


def is_llm_available() -> bool:
    """
    检查LLM是否可用（API Key是否已配置）
    :return: True表示已配置
    """
    api_key = os.getenv('LLM_API_KEY', '') or os.getenv('DASHSCOPE_API_KEY', '')
    return bool(api_key)
