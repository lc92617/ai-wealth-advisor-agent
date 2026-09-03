"""Comein MCP 数据集团配置

通过环境变量读取，独立于其他 MCP 配置。
"""
import os
from typing import Optional
from pydantic import BaseModel, Field


class ComeinMcpConfig(BaseModel):
    """Comein MCP 数据集团配置"""

    url: str = Field(
        default="https://mcp-server-global.comein.cn/mcp-servers/mcp-server-brm-data-group",
        description="MCP Server URL（StreamableHttp 端点）",
    )
    api_key: str = Field(
        default="",
        description="x-mcp-key 鉴权密钥（来自 COMEIN_MCP_KEY 环境变量）",
    )
    timeout: int = Field(default=60, description="单次请求超时秒数")
    enabled: bool = Field(
        default=True,
        description="模块开关；密钥缺失时自动置 False",
    )


def load_comein_mcp_config() -> ComeinMcpConfig:
    """从环境变量加载 Comein MCP 配置"""
    api_key = os.getenv("COMEIN_MCP_KEY", "").strip()
    return ComeinMcpConfig(
        url=os.getenv(
            "COMEIN_MCP_URL",
            "https://mcp-server-global.comein.cn/mcp-servers/mcp-server-brm-data-group",
        ),
        api_key=api_key,
        timeout=int(os.getenv("COMEIN_MCP_TIMEOUT", "60")),
        enabled=bool(api_key),
    )
