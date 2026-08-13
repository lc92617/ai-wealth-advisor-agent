import os
from typing import Optional, List
from pydantic import BaseModel, Field
from pydantic_settings import BaseSettings
from dotenv import load_dotenv

load_dotenv(override=True)


class PerformanceConfig(BaseModel):
    api_rate_limit: str = Field(default="20/minute", description="API请求限流配置")


class SecurityConfig(BaseModel):
    api_key: str = Field(default="", description="API 认证密钥")
    allowed_origins: List[str] = Field(default=["*"], description="CORS 允许的域名")


class ApiConfig(BaseModel):
    mcp_api_base: str = Field(default="", description="MCP API 基础 URL")
    mcp_auth_token: str = Field(default="", description="MCP 认证 Token")
    mcp_cookie: str = Field(default="", description="MCP 认证 Cookie")

    # 东方财富妙想 MCP（独立模块，主要走环境变量 EM_API_KEY）
    eastmoney_mcp_url: str = Field(
        default="https://mxapi.eastmoney.com/mxds/mcp",
        description="东方财富 MCP Server URL",
    )
    eastmoney_mcp_api_key: str = Field(default="", description="东方财富 MCP API Key")


class Config(BaseSettings):
    performance: PerformanceConfig = Field(default_factory=PerformanceConfig)
    security: SecurityConfig = Field(default_factory=SecurityConfig)
    api: ApiConfig = Field(default_factory=ApiConfig)
    
    model_config = {
        "env_file": ".env",
        "env_file_encoding": "utf-8",
        "extra": "allow"
    }


def load_config() -> Config:
    config = Config()
    
    if os.getenv("API_RATE_LIMIT"):
        config.performance.api_rate_limit = os.getenv("API_RATE_LIMIT")
    
    if os.getenv("API_KEY"):
        config.security.api_key = os.getenv("API_KEY")
    if os.getenv("ALLOWED_ORIGINS"):
        config.security.allowed_origins = os.getenv("ALLOWED_ORIGINS").split(",")
    
    if os.getenv("MCP_API_BASE"):
        config.api.mcp_api_base = os.getenv("MCP_API_BASE")
    if os.getenv("MCP_AUTH_TOKEN"):
        config.api.mcp_auth_token = os.getenv("MCP_AUTH_TOKEN")
    if os.getenv("AUTH_COOKIE"):
        config.api.mcp_cookie = os.getenv("AUTH_COOKIE")

    if os.getenv("EM_MCP_URL"):
        config.api.eastmoney_mcp_url = os.getenv("EM_MCP_URL")
    if os.getenv("EM_API_KEY"):
        config.api.eastmoney_mcp_api_key = os.getenv("EM_API_KEY")

    return config


_config: Optional[Config] = None


def get_config() -> Config:
    global _config
    if _config is None:
        _config = load_config()
    return _config
