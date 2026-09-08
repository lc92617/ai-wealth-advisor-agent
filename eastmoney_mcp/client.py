"""东方财富妙想 MCP 客户端

基于标准 MCP 协议（JSON-RPC over StreamableHttp），
逻辑复用 mcp_base.BaseMcpClient，仅指定鉴权头与日志前缀。
独立于同花顺 mcp_client.py。
"""
from typing import Optional

from mcp_base.client import BaseMcpClient

from .config import EastMoneyMcpConfig, load_eastmoney_mcp_config


class EastMoneyMcpClient(BaseMcpClient):
    """东方财富妙想 MCP 客户端

    用法::

        client = EastMoneyMcpClient()
        if client.initialize():
            tools = client.list_tools()
            result = client.call_tool("tool_name", {"query": "贵州茅台"})
        client.close()
    """

    LOG_TAG = "[EM-MCP]"
    AUTH_HEADER = "em_api_key"
    UNAVAILABLE_HINT = "EM-MCP 不可用：EM_API_KEY 未配置"

    def __init__(self, config: Optional[EastMoneyMcpConfig] = None):
        super().__init__(config or load_eastmoney_mcp_config())
