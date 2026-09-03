"""
共享LLM工厂模块
统一管理LLM实例的创建和配置，支持多种模型提供商（千问、MiniMax、DeepSeek、Moonshot等）。
通过OpenAI兼容API接口统一调用，消除三个子系统中的代码重复。

配置来源：settings.py（与 main.py / web_api.py 共享同一套配置）
环境变量（由 settings.py 的 load_dotenv() 加载）：
    LLM_API_KEY        - API密钥（兼容旧变量 DASHSCOPE_API_KEY）
    LLM_BASE_URL       - API基础URL（默认：千问兼容模式地址）
    LLM_MODEL_NAME     - 模型名称（默认：Qwen-Turbo-2025-04-28）
    LLM_TEMPERATURE    - 采样温度（默认：0.3）
    LLM_TIMEOUT        - 请求超时秒数（默认：600）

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
import logging
from typing import Optional, cast
from langchain_openai import ChatOpenAI
from langchain_core.language_models import BaseChatModel

# 导入共享配置（settings.py 会调用 load_dotenv() 加载 .env）
from settings import settings

logger = logging.getLogger(__name__)

_llm_instance: Optional[BaseChatModel] = None


def _init_llm() -> BaseChatModel:
    """
    创建并返回LLM实例（启动时立即调用）

    通过共享配置 settings 读取模型提供商信息，支持所有OpenAI兼容API的模型服务。
    :return: ChatOpenAI LLM实例
    :raises ValueError: 未配置API_KEY时抛出
    """
    global _llm_instance

    api_key = settings.llm_api_key or settings.dashscope_api_key
    if not api_key:
        raise ValueError(
            "未检测到LLM_API_KEY（或DASHSCOPE_API_KEY）环境变量，请先设置：\n"
            "  set LLM_API_KEY=your-api-key\n"
            "  set LLM_BASE_URL=https://api.minimax.chat/v1  (可选)\n"
            "  set LLM_MODEL_NAME=MiniMax-Text-01  (可选)\n"
            "或在 .env 文件中配置，也可在 CLI 主菜单选择「配置自定义模型」"
        )

    base_url = settings.llm_base_url
    resolved_model = settings.llm_model_name
    temperature = settings.llm_temperature
    timeout = settings.llm_timeout

    instance = ChatOpenAI(
        model=resolved_model,
        api_key=api_key,
        base_url=base_url,
        temperature=temperature,
        timeout=timeout,
        # 禁用并行工具调用：部分 OpenAI 兼容 API（如通义千问 DashScope）
        # 在并行工具调用时对 ToolMessage 顺序校验严格，容易触发
        # "tool call result does not follow tool call (2013)" 错误。
        model_kwargs={"parallel_tool_calls": False},
    )
    _llm_instance = instance
    logger.info("LLM实例初始化完成: model=%s, base_url=%s", resolved_model, base_url)
    return instance


def get_llm() -> BaseChatModel:
    """
    获取LLM实例（全局单例，启动时已初始化）

    :return: ChatOpenAI LLM实例
    :raises ValueError: 未配置API_KEY时抛出
    """
    return cast(BaseChatModel, _llm_instance)


def reset_llm():
    """
    重置LLM实例（主要用于测试环境切换模型），重新初始化
    """
    _init_llm()
    logger.info("LLM实例已重置")


# 启动时立即初始化LLM实例
_init_llm()


def is_llm_available() -> bool:
    """
    检查LLM是否可用（API Key是否已配置）
    :return: True表示已配置
    """
    return bool(settings.llm_api_key or settings.dashscope_api_key)
