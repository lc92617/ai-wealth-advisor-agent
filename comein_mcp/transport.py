"""MCP StreamableHttp 传输层（Comein 版）

逻辑复用 mcp_base.StreamableHttpTransport，仅固定鉴权头为 x-mcp-key。
保留本文件以兼容既有导入路径。
"""
from mcp_base.transport import StreamableHttpTransport as _BaseTransport


class StreamableHttpTransport(_BaseTransport):
    """Comein MCP 传输层：鉴权头 x-mcp-key"""

    def __init__(self, url: str, api_key: str, timeout: int = 60):
        super().__init__(
            url,
            api_key,
            timeout,
            auth_header="x-mcp-key",
            log_tag="[COMEIN-MCP]",
        )
