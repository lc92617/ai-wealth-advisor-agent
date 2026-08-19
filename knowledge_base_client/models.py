"""知识库 API 数据模型

基于"人工智能知识库API文档V1.0"。
"""
from __future__ import annotations

from typing import Any, Dict, Generic, List, Optional, TypeVar

from pydantic import BaseModel, Field

T = TypeVar("T")


# ============================================================
# 统一响应
# ============================================================
class CommonResult(BaseModel, Generic[T]):
    """网关响应 ``CommonResult<T>``

    用于鉴权接口、停止问答、网关校验失败。
    区分依据：含 ``msg`` 字段、无 ``sid``/``desc``；``code`` 通常为 0 或 1010xxxx。
    """

    code: Optional[int] = Field(default=None, description="0 成功；1010xxxx 网关错误")
    msg: Optional[str] = Field(default=None, description="描述/错误信息")
    success: Optional[bool] = Field(default=None)
    timestamp: Optional[str] = None
    traceId: Optional[str] = None
    data: Optional[T] = Field(default=None, description="业务数据")

    @property
    def is_success(self) -> bool:
        if self.success is not None:
            return bool(self.success)
        return self.code in (0, 200, None)


class Resp(BaseModel, Generic[T]):
    """业务响应 ``Resp<T>``

    用于 ``kb_common_api`` / ``kb_admin_api`` 中转后的业务响应。
    区分依据：含 ``sid``/``desc`` 字段；``code=0`` 成功。
    """

    code: Optional[int] = Field(default=None)
    desc: Optional[str] = Field(default=None, description="描述/错误信息")
    message: Optional[str] = Field(default=None, description="兼容字段")
    msg: Optional[str] = Field(default=None, description="兼容字段")
    sid: Optional[str] = Field(default=None, description="请求追踪 ID")
    success: Optional[bool] = None
    data: Optional[T] = None

    @property
    def is_success(self) -> bool:
        if self.success is not None:
            return bool(self.success)
        return self.code in (0, 200, None)


# ============================================================
# 鉴权
# ============================================================
class TokenInfo(BaseModel):
    """oauth token 响应数据"""

    access_token: str = ""
    refresh_token: Optional[str] = None
    token_type: Optional[str] = "Bearer"
    expires_in: Optional[int] = None
    scope: Optional[str] = None


# ============================================================
# 通用数据结构
# ============================================================
class PageDto(BaseModel, Generic[T]):
    """分页结果 ``PageDto<T>``"""

    data: Optional[List[T]] = Field(default=None, description="当前页数据")
    total: Optional[int] = Field(default=None, description="总记录数")
    pageSize: Optional[int] = Field(default=None, description="每页条数")
    currentPage: Optional[int] = Field(default=None, description="当前页码，从 1 开始")
    hasNextPage: Optional[bool] = Field(default=None, description="是否有下一页")

    def items(self) -> List[T]:
        return self.data or []


class KBInfoDto(BaseModel):
    """知识库详情"""

    id: Optional[int] = None
    name: Optional[str] = None
    description: Optional[str] = None
    createTime: Optional[str] = None
    kbType: Optional[str] = None
    role: Optional[str] = None
    status: Optional[str] = None
    organizationId: Optional[int] = None
    organizationName: Optional[str] = None
    creatorUid: Optional[int] = None
    creatorName: Optional[str] = None
    kbFiles: Optional[List[Dict[str, Any]]] = None


class KBFileInfoDto(BaseModel):
    """知识库文件树节点"""

    id: Optional[int] = None
    fileId: Optional[str] = None
    name: Optional[str] = None
    createTime: Optional[str] = None
    fileType: Optional[str] = None
    fileStatus: Optional[str] = None
    extension: Optional[str] = None
    parseType: Optional[str] = None
    parentId: Optional[int] = None
    children: Optional[List["KBFileInfoDto"]] = None
    kbId: Optional[int] = None
    sort: Optional[int] = None


KBFileInfoDto.model_rebuild()


class FileInfoDto(BaseModel):
    """文件信息"""

    fileId: Optional[str] = None
    fileName: Optional[str] = None
    createTime: Optional[str] = None
    fileStatus: Optional[str] = None
    extension: Optional[str] = None
    parseType: Optional[str] = None
    summary: Optional[str] = None
    keyPoint: Optional[str] = None
    keywords: Optional[List[str]] = None
    uploadUserName: Optional[str] = None


class HitTestItemDto(BaseModel):
    """命中测试的单条结果"""

    content: Optional[str] = None
    question: Optional[str] = None
    answer: Optional[str] = None
    score: Optional[float] = None
    fileId: Optional[str] = None
    fileName: Optional[str] = None
    index: Optional[int] = None


class HitTestRespDto(BaseModel):
    """命中测试结果"""

    chunks: Optional[List[HitTestItemDto]] = None
    qaPairs: Optional[List[HitTestItemDto]] = None


class KbFilePathDto(BaseModel):
    """文件路径"""

    id: Optional[int] = None
    type: Optional[str] = None
    name: Optional[str] = None


class FileExpiryItemDto(BaseModel):
    """有效期条目"""

    nodeId: Optional[int] = None
    fileId: Optional[str] = None
    fileName: Optional[str] = None
    extension: Optional[str] = None
    createTime: Optional[str] = None
    expireTime: Optional[str] = None
    expired: Optional[bool] = None


class ModifyRepoFileRespDto(BaseModel):
    """批量操作结果"""

    failedList: Optional[List[str]] = None


class ChatMessageDto(BaseModel):
    """问答消息"""

    role: Optional[str] = Field(default="user", description="角色，默认 user")
    content: Optional[str] = Field(default=None, description="消息内容")


class FileInKb(BaseModel):
    """问答时的文件范围"""

    fileId: Optional[str] = None
    kbId: Optional[int] = None


class ChatRequestDto(BaseModel):
    """问答请求体"""

    kbIds: List[int] = Field(..., description="知识库 ID 列表（必填且在白名单内）")
    message: List[ChatMessageDto] = Field(..., description="消息列表（非空）")
    chatId: Optional[int] = Field(default=None, description="多轮对话时传")
    files: Optional[List[FileInKb]] = Field(default=None, description="文件范围")
    mode: Optional[str] = Field(default=None, description="问答模式")
    llmVersion: Optional[str] = Field(default=None, description="模型版本")
    reasonIncluded: Optional[bool] = Field(default=False, description="是否包含推理")
    saveChatHistory: Optional[bool] = Field(default=True, description="是否保存历史")


class ChatSseEvent(BaseModel):
    """流式问答事件载荷"""

    kbSessionId: Optional[str] = None
    reasoning: Optional[str] = None
    content: Optional[str] = None
    searchItem: Optional[Dict[str, Any]] = None
    message: Optional[str] = None
    finish: Optional[bool] = None
    done: Optional[bool] = None
    event: Optional[str] = None
    data: Optional[Any] = None
    extra: Optional[Dict[str, Any]] = None

    @property
    def is_done(self) -> bool:
        return bool(self.done or self.finish)


class FileSplitPreviewChunkDto(BaseModel):
    """切分预览片段"""

    fileId: Optional[str] = None
    chunkIndex: Optional[int] = None
    content: Optional[str] = None
    pageIndex: Optional[int] = None


class FileSplitPreviewRespDto(BaseModel):
    """切分预览"""

    status: Optional[str] = None
    chunks: Optional[List[FileSplitPreviewChunkDto]] = None


class FileOcrResult(BaseModel):
    """OCR 版式结果"""

    totalPage: Optional[int] = None
    layout: Optional[Dict[str, Any]] = None


class LayoutFilePreviewDto(BaseModel):
    """PPT 预览页"""

    url: Optional[str] = None
    note: Optional[str] = None
    pageNo: Optional[int] = None
    fileId: Optional[str] = None
    width: Optional[int] = None
    height: Optional[int] = None


class AdminListKbResp(BaseModel):
    """管理端知识库列表项"""

    id: Optional[int] = None
    name: Optional[str] = None
    fileCount: Optional[int] = None
    createTime: Optional[str] = None
    updateTime: Optional[str] = None
    kbStatus: Optional[str] = None
    isPrivate: Optional[bool] = None
    organizationId: Optional[int] = None
    organizationName: Optional[str] = None
    creatorUid: Optional[int] = None
    creatorName: Optional[str] = None


class KbUser(BaseModel):
    """知识库用户"""

    userId: Optional[int] = None
    userName: Optional[str] = None


class AdminKbInfoResp(AdminListKbResp):
    """管理端知识库详情"""

    description: Optional[str] = None
    maintainers: Optional[List[KbUser]] = None
    sharers: Optional[List[KbUser]] = None


class OrganizationDto(BaseModel):
    """组织"""

    id: Optional[int] = None
    organizationName: Optional[str] = None
    parentId: Optional[int] = None
    parentName: Optional[str] = None
    directMemberCount: Optional[int] = None
    totalMemberCount: Optional[int] = None


class UserDto(BaseModel):
    """用户"""

    id: Optional[int] = None
    userName: Optional[str] = None
    phone: Optional[str] = None
    email: Optional[str] = None
    isAdmin: Optional[bool] = None
    organization: Optional[Dict[str, Any]] = None


class UserOfOrganizationDto(BaseModel):
    """组织内用户"""

    id: Optional[int] = None
    userName: Optional[str] = None
    phone: Optional[str] = None
    email: Optional[str] = None
    userSource: Optional[str] = None
    isAdmin: Optional[bool] = None
    organizationId: Optional[int] = None
    organizationName: Optional[str] = None


class ExtractTaskStatus(BaseModel):
    """萃取任务状态"""

    taskId: Optional[str] = None
    kbId: Optional[int] = None
    fileId: Optional[str] = None
    status: Optional[str] = None
    progress: Optional[float] = None
    fileName: Optional[str] = None