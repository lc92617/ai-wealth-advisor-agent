"""AI 知识库 API 配置

从环境变量加载。"""
import os
from typing import Optional
from pydantic import BaseModel, Field


class KnowledgeBaseConfig(BaseModel):
    """知识库 API 配置"""

    base_url: str = Field(
        default="",
        description="网关基础地址，例如 http://10.0.0.1:8080（不含 /api/kb-api）",
    )
    client_id: str = Field(default="", description="应用 ID（Basic Auth 用户名）")
    client_secret: str = Field(default="", description="应用密钥（Basic Auth 密码）")
    user_name: str = Field(
        default="default_user",
        description="终端用户名，作为 X-User-Name 头部",
    )
    timeout: int = Field(default=60, description="单次请求超时秒数")
    enabled: bool = Field(
        default=False,
        description="模块开关；凭据缺失时自动置 False",
    )


def load_kb_config() -> KnowledgeBaseConfig:
    """从环境变量加载知识库配置"""
    base_url = os.getenv("KB_BASE_URL", "").strip().rstrip("/")
    client_id = os.getenv("KB_CLIENT_ID", "").strip()
    client_secret = os.getenv("KB_CLIENT_SECRET", "").strip()
    user_name = os.getenv("KB_USER_NAME", "default_user").strip() or "default_user"
    timeout = int(os.getenv("KB_TIMEOUT", "60"))

    enabled = bool(base_url and client_id and client_secret)
    return KnowledgeBaseConfig(
        base_url=base_url,
        client_id=client_id,
        client_secret=client_secret,
        user_name=user_name,
        timeout=timeout,
        enabled=enabled,
    )