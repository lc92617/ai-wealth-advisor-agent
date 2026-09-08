"""MCP StreamableHttp 传输层（东方财富版）

逻辑复用 mcp_base.StreamableHttpTransport，仅固定鉴权头为 em_api_key。
保留本文件以兼容既有导入路径。
"""
from mcp_base.transport import StreamableHttpTransport as _BaseTransport


class StreamableHttpTransport(_BaseTransport):
    """东方财富 MCP 传输层：鉴权头 em_api_key"""

    def __init__(self, url: str, api_key: str, timeout: int = 60):
        super().__init__(
            url,
            api_key,
            timeout,
            auth_header="em_api_key",
            log_tag="[EM-MCP]",
        )
