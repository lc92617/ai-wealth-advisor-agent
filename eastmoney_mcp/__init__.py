"""东方财富妙想 MCP 客户端模块

独立于同花顺 mcp_client.py，基于标准 MCP 协议（StreamableHttp + JSON-RPC）。
通过环境变量 EM_API_KEY 配置，缺失时模块自动降级为空，不影响主流程。
"""
from .client import EastMoneyMcpClient
from .config import load_eastmoney_mcp_config, EastMoneyMcpConfig
from .langchain_tools import get_langchain_tools

__all__ = [
    "EastMoneyMcpClient",
    "EastMoneyMcpConfig",
    "load_eastmoney_mcp_config",
    "get_langchain_tools",
]
