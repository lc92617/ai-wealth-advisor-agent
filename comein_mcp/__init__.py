"""Comein MCP 数据集团客户端模块

基于标准 MCP 协议（StreamableHttp + JSON-RPC），
通过环境变量 COMEIN_MCP_KEY 配置，缺失时模块自动降级为空，不影响主流程。
"""
from .client import ComeinMcpClient
from .config import load_comein_mcp_config, ComeinMcpConfig
from .langchain_tools import get_langchain_tools

__all__ = [
    "ComeinMcpClient",
    "ComeinMcpConfig",
    "load_comein_mcp_config",
    "get_langchain_tools",
]
