"""Comein MCP 数据集团客户端

基于标准 MCP 协议（JSON-RPC over StreamableHttp），
逻辑复用 mcp_base.BaseMcpClient，仅指定鉴权头与日志前缀。
"""
from typing import Optional

from mcp_base.client import BaseMcpClient

from .config import ComeinMcpConfig, load_comein_mcp_config


class ComeinMcpClient(BaseMcpClient):
    """Comein MCP 数据集团客户端

    用法::

        client = ComeinMcpClient()
        if client.initialize():
            tools = client.list_tools()
            result = client.call_tool("tool_name", {"query": "..."})
        client.close()
    """

    LOG_TAG = "[COMEIN-MCP]"
    AUTH_HEADER = "x-mcp-key"
    UNAVAILABLE_HINT = "COMEIN-MCP 不可用：COMEIN_MCP_KEY 未配置"

    def __init__(self, config: Optional[ComeinMcpConfig] = None):
        super().__init__(config or load_comein_mcp_config())
