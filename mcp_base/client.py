"""MCP 客户端基类（共享实现）

基于标准 MCP 协议（JSON-RPC over StreamableHttp），
提供 initialize / list_tools / call_tool / close 四个核心方法。
子包（comein_mcp / eastmoney_mcp）通过继承并指定
LOG_TAG / AUTH_HEADER / UNAVAILABLE_HINT 即可复用全套逻辑。
"""
import logging
from typing import List, Dict, Any, Optional

from .transport import StreamableHttpTransport

logger = logging.getLogger(__name__)


class BaseMcpClient:
    """MCP 客户端基类

    子类需覆盖的类属性：
        LOG_TAG          日志前缀
        AUTH_HEADER      鉴权头名称
        UNAVAILABLE_HINT call_tool 在未握手时返回的提示文案

    子类需在 __init__ 中以各自配置调用 super().__init__(config)；
    config 只需包含 url / api_key / timeout / enabled 四个属性。

    用法::

        client = SomeMcpClient()
        if client.initialize():
            tools = client.list_tools()
            result = client.call_tool("tool_name", {"query": "..."})
        client.close()
    """

    LOG_TAG = "[MCP]"
    AUTH_HEADER = "x-mcp-key"
    UNAVAILABLE_HINT = "MCP 不可用：API Key 未配置"

    def __init__(self, config):
        self._config = config
        self._transport: Optional[StreamableHttpTransport] = None
        self._tools_cache: Optional[List[Dict[str, Any]]] = None
        self._initialized = False
        self._req_id = 0

    @property
    def available(self) -> bool:
        """API Key 是否配置且握手是否成功"""
        return self._config.enabled and self._initialized

    @property
    def config(self):
        return self._config

    def _next_id(self) -> int:
        self._req_id += 1
        return self._req_id

    def initialize(self) -> bool:
        """建立 MCP 会话：initialize -> notifications/initialized"""
        tag = self.LOG_TAG
        if not self._config.enabled:
            logger.info("%s API Key 未配置，模块禁用", tag)
            return False
        try:
            self._transport = StreamableHttpTransport(
                self._config.url,
                self._config.api_key,
                self._config.timeout,
                auth_header=self.AUTH_HEADER,
                log_tag=tag,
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
                    "%s 握手成功 | server=%s | version=%s",
                    tag,
                    server_info.get("name", "unknown"),
                    server_info.get("version", "unknown"),
                )
                return True
            logger.warning("%s initialize 返回异常: %s", tag, result)
            return False
        except Exception as e:
            logger.warning("%s 握手失败: %s", tag, e)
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
            logger.info("%s 获取到 %d 个工具", self.LOG_TAG, len(tools))
            return tools
        except Exception as e:
            logger.warning("%s list_tools 失败: %s", self.LOG_TAG, e)
            return []

    def call_tool(self, name: str, arguments: Dict[str, Any]) -> str:
        """调用指定工具，返回文本结果（MCP 协议的 content[0].text）"""
        if not self.available:
            return f"[{self.UNAVAILABLE_HINT}]"
        try:
            result = self._transport.send(
                "tools/call",
                {"name": name, "arguments": arguments},
                req_id=self._next_id(),
            )
            if "error" in result:
                err = result["error"]
                return f"[{self.LOG_TAG} 错误] {err.get('message', err)}"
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
            logger.warning("%s call_tool(%s) 失败: %s", self.LOG_TAG, name, e)
            return f"[{self.LOG_TAG} 调用失败] {e}"

    def close(self) -> None:
        if self._transport:
            self._transport.close()
            self._transport = None
        self._initialized = False
        self._tools_cache = None
