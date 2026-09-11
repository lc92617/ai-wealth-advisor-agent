"""MCP StreamableHttp 传输层（共享实现）

关键点：
- 请求头 Accept: application/json, text/event-stream
- 鉴权头：由调用方指定（如 x-mcp-key / em_api_key）
- 会话通过 mcp-session-id 请求头保持
- 响应支持两种格式：JSON 单帧 / SSE 多帧
"""
import json
import logging
from typing import Optional, Dict, Any

import httpx

logger = logging.getLogger(__name__)


class StreamableHttpTransport:
    """MCP StreamableHttp 传输层

    负责底层的 HTTP 通信和 SSE 帧解析，
    对上层提供 send() / notify() / close() 三个方法。

    :param auth_header: 鉴权头名称（不同 MCP 服务商不同，如 x-mcp-key / em_api_key）
    :param log_tag: 日志前缀，如 "[COMEIN-MCP]"
    """

    def __init__(
        self,
        url: str,
        api_key: str,
        timeout: int = 60,
        auth_header: str = "x-mcp-key",
        log_tag: str = "[MCP]",
    ):
        self.url = url
        self._log_tag = log_tag
        self._headers: Dict[str, str] = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            auth_header: api_key,
        }
        self._timeout = timeout
        self._client = httpx.Client(timeout=timeout, headers=self._headers)
        self._session_id: Optional[str] = None

    def _request(self, payload: dict) -> dict:
        """发送 JSON-RPC 请求，统一处理 JSON 与 SSE 响应"""
        headers = dict(self._headers)
        if self._session_id:
            headers["mcp-session-id"] = self._session_id

        resp = self._client.post(self.url, json=payload, headers=headers)
        resp.raise_for_status()

        # 保存会话 ID
        sid = resp.headers.get("mcp-session-id")
        if sid:
            self._session_id = sid

        content_type = resp.headers.get("content-type", "")
        if "text/event-stream" in content_type:
            return self._collect_sse_json(resp)
        return resp.json()

    @staticmethod
    def _collect_sse_json(resp: httpx.Response) -> dict:
        """从 SSE 流中提取最后一个 JSON 帧（MCP 通知帧可忽略）"""
        last_json: Optional[dict] = None
        for line in resp.iter_lines():
            if not line:
                continue
            if line.startswith("data:"):
                data = line[5:].strip()
                if data == "[DONE]":
                    break
                try:
                    last_json = json.loads(data)
                except json.JSONDecodeError:
                    continue
        return last_json or {}

    def send(self, method: str, params: Optional[dict] = None, req_id: int = 1) -> dict:
        """发送 JSON-RPC 请求并返回响应"""
        payload: Dict[str, Any] = {
            "jsonrpc": "2.0",
            "id": req_id,
            "method": method,
            "params": params or {},
        }
        return self._request(payload)

    def notify(self, method: str, params: Optional[dict] = None) -> None:
        """发送 JSON-RPC 通知（无 id，无需响应）"""
        payload: Dict[str, Any] = {
            "jsonrpc": "2.0",
            "method": method,
            "params": params or {},
        }
        try:
            self._client.post(
                self.url,
                json=payload,
                headers={**self._headers, "mcp-session-id": self._session_id or ""},
            )
        except Exception as e:
            logger.warning("%s notify 失败: %s", self._log_tag, e)

    def close(self) -> None:
        self._client.close()
