"""东方财富妙想 MCP 客户端

基于标准 MCP 协议（JSON-RPC over StreamableHttp），
提供 initialize / list_tools / call_tool 三个核心方法。
独立于同花顺 mcp_client.py。
"""
import logging
from typing import List, Dict, Any, Optional

from .config import load_eastmoney_mcp_config, EastMoneyMcpConfig
from .transport import StreamableHttpTransport

logger = logging.getLogger(__name__)


class EastMoneyMcpClient:
    """东方财富妙想 MCP 客户端

    用法::

        client = EastMoneyMcpClient()
        if client.initialize():
            tools = client.list_tools()
            result = client.call_tool("tool_name", {"query": "贵州茅台"})
        client.close()
    """

    def __init__(self, config: Optional[EastMoneyMcpConfig] = None):
        self._config = config or load_eastmoney_mcp_config()
        self._transport: Optional[StreamableHttpTransport] = None
        self._tools_cache: Optional[List[Dict[str, Any]]] = None
        self._initialized = False
        self._req_id = 0

    @property
    def available(self) -> bool:
        """EM_API_KEY 是否配置且握手是否成功"""
        return self._config.enabled and self._initialized

    @property
    def config(self) -> EastMoneyMcpConfig:
        return self._config

    def _next_id(self) -> int:
        self._req_id += 1
        return self._req_id

    def initialize(self) -> bool:
        """建立 MCP 会话：initialize -> notifications/initialized"""
        if not self._config.enabled:
            logger.info("[EM-MCP] EM_API_KEY 未配置，模块禁用")
            return False
        try:
            self._transport = StreamableHttpTransport(
                self._config.url,
                self._config.api_key,
                self._config.timeout,
            )
            result = self._transport.send(
                "initialize",
                {
                    "protocolVersion": "2024-11-05",
                    "capabilities": {},
                    "clientInfo": {
                        "name": "ai-wealth-advisor-agent",
                        "version": "1.0.0",
                    },
                },
                req_id=self._next_id(),
            )
            if "result" in result:
                self._transport.notify("notifications/initialized")
                self._initialized = True
                server_info = result["result"].get("serverInfo", {})
                logger.info(
                    "[EM-MCP] 握手成功 | server=%s | version=%s",
                    server_info.get("name", "unknown"),
                    server_info.get("version", "unknown"),
                )
                return True
            logger.warning("[EM-MCP] initialize 返回异常: %s", result)
            return False
        except Exception as e:
            logger.warning("[EM-MCP] 握手失败: %s", e)
            return False

    def list_tools(self, refresh: bool = False) -> List[Dict[str, Any]]:
        """获取 MCP 服务端暴露的所有工具"""
        if not self.available:
            return []
        if self._tools_cache is not None and not refresh:
            return self._tools_cache
        try:
            result = self._transport.send(
                "tools/list",
                {},
                req_id=self._next_id(),
            )
            tools = result.get("result", {}).get("tools", [])
            self._tools_cache = tools
            logger.info("[EM-MCP] 获取到 %d 个工具", len(tools))
            return tools
        except Exception as e:
            logger.warning("[EM-MCP] list_tools 失败: %s", e)
            return []

    def call_tool(self, name: str, arguments: Dict[str, Any]) -> str:
        """调用指定工具，返回文本结果（MCP 协议的 content[0].text）"""
        if not self.available:
            return "[EM-MCP 不可用：EM_API_KEY 未配置]"
        try:
            result = self._transport.send(
                "tools/call",
                {"name": name, "arguments": arguments},
                req_id=self._next_id(),
            )
            if "error" in result:
                err = result["error"]
                return f"[EM-MCP 错误] {err.get('message', err)}"
            payload = result.get("result", {})
            contents = payload.get("content", [])
            if contents and isinstance(contents, list):
                texts = [
                    c.get("text", "")
                    for c in contents
                    if c.get("type") == "text"
                ]
                return "\n".join(t for t in texts if t)
            return str(payload)
        except Exception as e:
            logger.warning("[EM-MCP] call_tool(%s) 失败: %s", name, e)
            return f"[EM-MCP 调用失败] {e}"

    def close(self) -> None:
        if self._transport:
            self._transport.close()
            self._transport = None
        self._initialized = False
        self._tools_cache = None
