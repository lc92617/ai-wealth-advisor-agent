"""东方财富妙想 MCP 配置

独立于同花顺 MCP 配置，通过环境变量读取。
"""
import os
from typing import Optional
from pydantic import BaseModel, Field


class EastMoneyMcpConfig(BaseModel):
    """东方财富妙想 MCP 配置（独立于同花顺 MCP）"""

    url: str = Field(
        default="https://mxapi.eastmoney.com/mxds/mcp",
        description="MCP Server URL（StreamableHttp 端点）",
    )
    api_key: str = Field(
        default="",
        description="em_api_key（来自 EM_API_KEY 环境变量）",
    )
    timeout: int = Field(default=60, description="单次请求超时秒数")
    enabled: bool = Field(
        default=True,
        description="模块开关；密钥缺失时自动置 False",
    )


def load_eastmoney_mcp_config() -> EastMoneyMcpConfig:
    """从环境变量加载东方财富 MCP 配置"""
    api_key = os.getenv("EM_API_KEY", "").strip()
    return EastMoneyMcpConfig(
        url=os.getenv("EM_MCP_URL", "https://mxapi.eastmoney.com/mxds/mcp"),
        api_key=api_key,
        timeout=int(os.getenv("EM_MCP_TIMEOUT", "60")),
        enabled=bool(api_key),
    )
