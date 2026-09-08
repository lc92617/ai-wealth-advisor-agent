"""LangChain 工具适配器（东方财富版）

转换逻辑复用 mcp_base.build_langchain_tools；
本文件额外提供进程级共享客户端，多个 Agent（v3 问答 / 投研等）
复用同一条 MCP 会话，避免重复握手。
"""
from typing import List, Optional

from langchain_core.tools import StructuredTool

from mcp_base.langchain_tools import build_langchain_tools

from .client import EastMoneyMcpClient

# 进程级共享客户端：缓存握手会话，跨 Agent 复用
_shared_client: Optional[EastMoneyMcpClient] = None


def get_shared_client() -> EastMoneyMcpClient:
    """获取进程级共享的东方财富 MCP 客户端（懒加载，仅握手一次）"""
    global _shared_client
    if _shared_client is None:
        _shared_client = EastMoneyMcpClient()
        _shared_client.initialize()
    return _shared_client


def get_langchain_tools(
    client: Optional[EastMoneyMcpClient] = None,
) -> List[StructuredTool]:
    """把 MCP 工具转成 LangChain StructuredTool 列表

    Args:
        client: 可选的 EastMoneyMcpClient 实例。为 None 时使用进程级共享客户端
                （多个 Agent 复用同一条 MCP 会话，避免重复握手）。

    Returns:
        StructuredTool 列表。EM_API_KEY 未配置或握手失败时返回空列表。
    """
    if client is None:
        client = get_shared_client()
    return build_langchain_tools(client, "[EM-MCP]")
