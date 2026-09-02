"""LangChain 工具适配器

把知识库核心能力转成 LangChain ``StructuredTool``，供 LangGraph Agent ``bind_tools``。

工具一览（均按"人工智能知识库API文档V1.0"中的真实接口实现）：
- kb_chat               流式问答（POST /v1/chat/create；非流式只读事件后聚合）
- kb_check_kb_source    校验知识库文件可用性（POST /v1/chat/check-kb-source）
- kb_search_file        文件搜索（POST /v1/search/file）
- kb_list_kbs           列出用户可读知识库（GET /v1/kb/list）
- kb_kb_info            知识库详情（GET /v1/kb/info）
- kb_kb_hit_test        命中测试（POST /v1/kb/hit-test）
- kb_list_files         列出知识库内文件树（GET /v1/kb/file/tree）
- kb_file_info          文件元信息（GET /v1/file/info）
- kb_file_status        文件状态（GET /v1/file/status）

注意：流式问答需要 ``kbIds``（白名单内）和 ``message`` 列表。
凭据未配置时返回空列表。
"""
from __future__ import annotations

import base64
import json
import logging
from typing import Any, Dict, List, Optional

from langchain_core.tools import StructuredTool
from pydantic import BaseModel, Field

from .client import KnowledgeBaseClient, KnowledgeBaseError

logger = logging.getLogger(__name__)


# ============================================================
# 入参模型
# ============================================================
class KbChatArgs(BaseModel):
    question: str = Field(..., description="用户问题")
    kb_ids: Optional[List[int]] = Field(
        default=None,
        description="目标知识库 ID 列表（白名单内）；不传则使用 .env 中 KB_IDS 配置的默认知识库",
    )
    chat_id: Optional[int] = Field(default=None, description="多轮会话 ID")
    history: Optional[List[Dict[str, Any]]] = Field(
        default=None,
        description="历史消息 [{role: user|assistant|system, content: str}, ...]",
    )
    mode: Optional[str] = Field(default=None, description="问答模式")
    llm_version: Optional[str] = Field(default=None, description="模型版本")
    reason_included: Optional[bool] = Field(default=False, description="是否包含推理过程")


class KbCheckKbSourceArgs(BaseModel):
    kb_ids: List[int] = Field(..., description="要校验的知识库 ID 列表")


class KbSearchFileArgs(BaseModel):
    query: str = Field(..., description="搜索关键字")
    kb_id: Optional[int] = Field(default=None, description="限定知识库 ID；不传则搜全部")
    page: Optional[int] = Field(default=None, description="页码")
    size: Optional[int] = Field(default=None, description="每页条数")


class KbListKbsArgs(BaseModel):
    query: Optional[str] = Field(default=None, description="名字/描述模糊搜索")
    kb_type: Optional[str] = Field(default=None, description="知识库类型过滤")
    page: Optional[int] = Field(default=0, description="页码，从 0 开始")
    size: Optional[int] = Field(default=20, description="每页条数")


class KbKbInfoArgs(BaseModel):
    kb_id: int = Field(..., description="知识库 ID")


class KbHitTestArgs(BaseModel):
    kb_id: int = Field(..., description="知识库 ID")
    query: str = Field(..., description="测试查询语句")


class KbListFilesArgs(BaseModel):
    kb_id: int = Field(..., description="知识库 ID")
    parent_dir_id: Optional[int] = Field(default=None, description="父目录 ID")
    query: Optional[str] = Field(default=None, description="文件名模糊搜索")


class KbFileInfoArgs(BaseModel):
    file_ids: List[str] = Field(..., description="文件 ID 列表")


class KbFileStatusArgs(BaseModel):
    file_ids: List[str] = Field(..., description="文件 ID 列表")


# ============================================================
# 工具实现
# ============================================================
def _safe(payload: Any) -> str:
    try:
        return json.dumps(payload, ensure_ascii=False, indent=2, default=str)
    except Exception:  # noqa: BLE001
        return str(payload)


def _disabled(reason: str) -> str:
    return f"[KB 不可用] {reason}"


def _guard(client: KnowledgeBaseClient) -> Optional[str]:
    if not client.available:
        return _disabled("未配置 KB_BASE_URL / KB_CLIENT_ID / KB_CLIENT_SECRET")
    return None


# ---------- 流式问答 ----------
def _kb_chat(
    client: KnowledgeBaseClient,
    *,
    question: str,
    kb_ids: Optional[List[int]],
    chat_id: Optional[int],
    history: Optional[List[Dict[str, Any]]],
    mode: Optional[str],
    llm_version: Optional[str],
    reason_included: Optional[bool],
) -> str:
    err = _guard(client)
    if err:
        return err

    # kb_ids 未传时使用 .env 中 KB_IDS 配置的默认知识库
    if not kb_ids:
        kb_ids = client._config.kb_ids
    if not kb_ids:
        return "[KB 问答失败] 未指定知识库 ID，请在 .env 中配置 KB_IDS 或调用时传入 kb_ids"

    messages: List[Dict[str, Any]] = []
    for item in history or []:
        if not isinstance(item, dict):
            continue
        role = item.get("role") or "user"
        content = item.get("content")
        if content is None:
            continue
        messages.append({"role": role, "content": content})
    messages.append({"role": "user", "content": question})

    try:
        pieces: List[str] = []
        reasoning: List[str] = []
        kb_session_id: Optional[str] = None
        for ev in client.chat_create_parsed(
            kb_ids=kb_ids,
            messages=messages,
            chat_id=chat_id,
            mode=mode,
            llm_version=llm_version,
            reason_included=reason_included,
        ):
            if ev.kbSessionId and not kb_session_id:
                kb_session_id = ev.kbSessionId

            # SSE data 字段为 base64 编码的纯文本，解码后累加
            if isinstance(ev.data, str) and ev.data:
                try:
                    pieces.append(base64.b64decode(ev.data).decode("utf-8"))
                except Exception:
                    pieces.append(ev.data)

            if ev.reasoning and reason_included:
                reasoning.append(ev.reasoning)

        answer = "".join(pieces)
        logger.info("[KB chat] SSE 聚合完成, 文本长度=%d", len(answer))
        return _safe({
            "answer": answer,
            "reasoning": "".join(reasoning) if reason_included else None,
            "kbSessionId": kb_session_id,
            "kbIds": kb_ids,
        })
    except KnowledgeBaseError as e:
        return f"[KB 问答失败] {e}"


# ---------- 其余接口 ----------
def _kb_check_kb_source(client: KnowledgeBaseClient, *, kb_ids: List[int]) -> str:
    err = _guard(client)
    if err:
        return err
    try:
        ok = client.chat_check_kb_source(kb_ids=kb_ids)
        return _safe({"kbIds": kb_ids, "valid": ok})
    except KnowledgeBaseError as e:
        return f"[KB 校验失败] {e}"


def _kb_search_file(
    client: KnowledgeBaseClient,
    *,
    query: str,
    kb_id: Optional[int],
    page: Optional[int],
    size: Optional[int],
) -> str:
    err = _guard(client)
    if err:
        return err
    try:
        return _safe(client.search_file(query=query, kb_id=kb_id, page=page, size=size))
    except KnowledgeBaseError as e:
        return f"[KB 检索失败] {e}"


def _kb_list_kbs(
    client: KnowledgeBaseClient,
    *,
    query: Optional[str],
    kb_type: Optional[str],
    page: Optional[int],
    size: Optional[int],
) -> str:
    err = _guard(client)
    if err:
        return err
    try:
        page_dto = client.kb_list(query=query, kb_type=kb_type, page=page, size=size)
        return _safe({
            "total": page_dto.total,
            "pageSize": page_dto.pageSize,
            "currentPage": page_dto.currentPage,
            "hasNextPage": page_dto.hasNextPage,
            "items": [kb.model_dump(exclude_none=True) for kb in page_dto.items()],
        })
    except KnowledgeBaseError as e:
        return f"[KB 列出知识库失败] {e}"


def _kb_kb_info(client: KnowledgeBaseClient, *, kb_id: int) -> str:
    err = _guard(client)
    if err:
        return err
    try:
        return _safe(client.kb_info(kb_id).model_dump(exclude_none=True))
    except KnowledgeBaseError as e:
        return f"[KB 知识库详情失败] {e}"


def _kb_hit_test(client: KnowledgeBaseClient, *, kb_id: int, query: str) -> str:
    err = _guard(client)
    if err:
        return err
    try:
        return _safe(client.kb_hit_test(kb_id=kb_id, query=query).model_dump(exclude_none=True))
    except KnowledgeBaseError as e:
        return f"[KB 命中测试失败] {e}"


def _kb_list_files(
    client: KnowledgeBaseClient,
    *,
    kb_id: int,
    parent_dir_id: Optional[int],
    query: Optional[str],
) -> str:
    err = _guard(client)
    if err:
        return err
    try:
        tree = client.kb_file_tree(kb_id, parent_dir_id=parent_dir_id, query=query)
        return _safe([n.model_dump(exclude_none=True) for n in tree])
    except KnowledgeBaseError as e:
        return f"[KB 列出文件失败] {e}"


def _kb_file_info(client: KnowledgeBaseClient, *, file_ids: List[str]) -> str:
    err = _guard(client)
    if err:
        return err
    try:
        infos = client.file_info(set(file_ids))
        return _safe([i.model_dump(exclude_none=True) for i in infos])
    except KnowledgeBaseError as e:
        return f"[KB 文件信息失败] {e}"


def _kb_file_status(client: KnowledgeBaseClient, *, file_ids: List[str]) -> str:
    err = _guard(client)
    if err:
        return err
    try:
        statuses = client.file_status(file_ids)
        return _safe([i.model_dump(exclude_none=True) for i in statuses])
    except KnowledgeBaseError as e:
        return f"[KB 文件状态失败] {e}"


# ============================================================
# 工厂
# ============================================================
def get_langchain_tools(
    client: Optional[KnowledgeBaseClient] = None,
) -> List[StructuredTool]:
    """构造 LangChain StructuredTool 列表"""
    if client is None:
        client = KnowledgeBaseClient()
    if not client.available:
        logger.info("[KB] 凭据未配置，返回空工具列表")
        return []

    tools: List[StructuredTool] = [
        StructuredTool(
            name="kb_chat",
            description=(
                "对知识库进行 RAG 问答（SSE 流式，工具内部聚合返回完整答案）。"
                "必填 question；kb_ids 可不传（默认使用 .env 中 KB_IDS 配置的知识库）；"
                "可选 chat_id、history、mode、llm_version、reason_included。"
            ),
            func=lambda **kw: _kb_chat(
                client,
                question=kw["question"],
                kb_ids=kw.get("kb_ids"),
                chat_id=kw.get("chat_id"),
                history=kw.get("history"),
                mode=kw.get("mode"),
                llm_version=kw.get("llm_version"),
                reason_included=kw.get("reason_included"),
            ),
            args_schema=KbChatArgs,
        ),
        StructuredTool(
            name="kb_check_kb_source",
            description="校验 kb_ids 内的文件是否可被问答使用（kbIds 须在白名单内）。",
            func=lambda **kw: _kb_check_kb_source(client, kb_ids=kw["kb_ids"]),
            args_schema=KbCheckKbSourceArgs,
        ),
        StructuredTool(
            name="kb_search_file",
            description="在知识库中按关键字搜索文件（POST /v1/search/file）。kb_id 不传则搜全部可读库。",
            func=lambda **kw: _kb_search_file(
                client,
                query=kw["query"],
                kb_id=kw.get("kb_id"),
                page=kw.get("page"),
                size=kw.get("size"),
            ),
            args_schema=KbSearchFileArgs,
        ),
        StructuredTool(
            name="kb_list_kbs",
            description="列出当前用户可读的知识库（GET /v1/kb/list）。",
            func=lambda **kw: _kb_list_kbs(
                client,
                query=kw.get("query"),
                kb_type=kw.get("kb_type"),
                page=kw.get("page"),
                size=kw.get("size"),
            ),
            args_schema=KbListKbsArgs,
        ),
        StructuredTool(
            name="kb_kb_info",
            description="获取知识库详情（GET /v1/kb/info）。",
            func=lambda **kw: _kb_kb_info(client, kb_id=kw["kb_id"]),
            args_schema=KbKbInfoArgs,
        ),
        StructuredTool(
            name="kb_kb_hit_test",
            description="对知识库做命中测试（POST /v1/kb/hit-test）。",
            func=lambda **kw: _kb_hit_test(client, kb_id=kw["kb_id"], query=kw["query"]),
            args_schema=KbHitTestArgs,
        ),
        StructuredTool(
            name="kb_list_files",
            description="列出知识库内的文件树（GET /v1/kb/file/tree）。",
            func=lambda **kw: _kb_list_files(
                client,
                kb_id=kw["kb_id"],
                parent_dir_id=kw.get("parent_dir_id"),
                query=kw.get("query"),
            ),
            args_schema=KbListFilesArgs,
        ),
        StructuredTool(
            name="kb_file_info",
            description="按文件 ID 批量获取文件元信息（GET /v1/file/info）。",
            func=lambda **kw: _kb_file_info(client, file_ids=kw["file_ids"]),
            args_schema=KbFileInfoArgs,
        ),
        StructuredTool(
            name="kb_file_status",
            description="按文件 ID 列表查询文件解析状态（GET /v1/file/status）。",
            func=lambda **kw: _kb_file_status(client, file_ids=kw["file_ids"]),
            args_schema=KbFileStatusArgs,
        ),
    ]
    logger.info("[KB] 已生成 %d 个 LangChain 工具", len(tools))
    return tools