"""AI 知识库 API 客户端

对接"人工智能知识库API文档V1.0"。

核心约定：
- 网关：http://{gateway}/api/kb-api
- 鉴权：Basic Auth + X-User-Name 换 access_token（POST /api/kb-api/auth/token）
- 业务中转：POST /api/kb-api/kb_common_api（用户端）/ POST /api/kb-api/kb_admin_api（管理）
        通过请求头 ``func_uri`` 指定具体功能路径
- 流式问答：POST /api/kb-api/v1/chat/create（SSE，专用端点）
- 停止问答：POST /api/kb-api/v1/chat/stop（专用端点）

环境变量：
- KB_BASE_URL          网关地址（不含 /api/kb-api）
- KB_CLIENT_ID         应用 ID
- KB_CLIENT_SECRET     应用密钥
- KB_USER_NAME         X-User-Name（默认 default_user）
- KB_TIMEOUT           请求超时秒数（默认 60）
"""

from .config import KnowledgeBaseConfig, load_kb_config
from .client import (
    KnowledgeBaseClient,
    KnowledgeBaseError,
    COMMON_ENTRY,
    ADMIN_ENTRY,
)
from .models import (
    AdminKbInfoResp,
    AdminListKbResp,
    ChatMessageDto,
    ChatRequestDto,
    ChatSseEvent,
    CommonResult,
    ExtractTaskStatus,
    FileExpiryItemDto,
    FileInfoDto,
    FileOcrResult,
    FileSplitPreviewChunkDto,
    FileSplitPreviewRespDto,
    HitTestItemDto,
    HitTestRespDto,
    KBFileInfoDto,
    KBInfoDto,
    KbFilePathDto,
    KbUser,
    LayoutFilePreviewDto,
    ModifyRepoFileRespDto,
    OrganizationDto,
    PageDto,
    Resp,
    TokenInfo,
    UserDto,
    UserOfOrganizationDto,
)
from .langchain_tools import get_langchain_tools

__all__ = [
    # 配置 / 客户端 / 异常
    "KnowledgeBaseConfig",
    "load_kb_config",
    "KnowledgeBaseClient",
    "KnowledgeBaseError",
    "COMMON_ENTRY",
    "ADMIN_ENTRY",
    # 通用响应
    "CommonResult",
    "Resp",
    "TokenInfo",
    "PageDto",
    # 业务模型
    "AdminKbInfoResp",
    "AdminListKbResp",
    "ChatMessageDto",
    "ChatRequestDto",
    "ChatSseEvent",
    "ExtractTaskStatus",
    "FileExpiryItemDto",
    "FileInfoDto",
    "FileOcrResult",
    "FileSplitPreviewChunkDto",
    "FileSplitPreviewRespDto",
    "HitTestItemDto",
    "HitTestRespDto",
    "KBFileInfoDto",
    "KBInfoDto",
    "KbFilePathDto",
    "KbUser",
    "LayoutFilePreviewDto",
    "ModifyRepoFileRespDto",
    "OrganizationDto",
    "UserDto",
    "UserOfOrganizationDto",
    # LangChain 适配
    "get_langchain_tools",
]