"""AI 知识库 API 客户端

核心约定（与"人工智能知识库API文档V1.0"一致）：
- 网关入口：http://{gateway}/api/kb-api
- 鉴权：Basic Auth + X-User-Name → access_token
- 业务中转：
    * 用户端业务走 POST /api/kb-api/kb_common_api
    * 管理类业务走 POST /api/kb-api/kb_admin_api
    * 在请求头 ``func_uri`` 指定具体功能路径
    * 请求方法照原功能路径（GET/POST/PUT/DELETE），query/body 照原约定
- 流式问答：POST /api/kb-api/v1/chat/create（SSE，专用端点）
- 停止问答：POST /api/kb-api/v1/chat/stop（专用端点）

环境变量：
- KB_BASE_URL          网关地址（不含 /api/kb-api 前缀）
- KB_CLIENT_ID         应用 ID（Basic Auth 用户名）
- KB_CLIENT_SECRET     应用密钥（Basic Auth 密码）
- KB_USER_NAME         X-User-Name
- KB_TIMEOUT           请求超时秒数（默认 60）
"""
from __future__ import annotations

import base64
import json
import logging
import threading
import time
from typing import (
    Any,
    Dict,
    Iterator,
    List,
    Optional,
    Set,
    Union,
)
from urllib.parse import urljoin

import requests

from .config import KnowledgeBaseConfig, load_kb_config
from .models import (
    AdminKbInfoResp,
    AdminListKbResp,
    ChatSseEvent,
    CommonResult,
    FileExpiryItemDto,
    FileInfoDto,
    FileOcrResult,
    FileSplitPreviewRespDto,
    HitTestRespDto,
    KBFileInfoDto,
    KBInfoDto,
    KbFilePathDto,
    LayoutFilePreviewDto,
    ModifyRepoFileRespDto,
    OrganizationDto,
    PageDto,
    Resp,
    TokenInfo,
    UserDto,
    UserOfOrganizationDto,
)

logger = logging.getLogger(__name__)


# 网关中转入口（不含网关级前缀 /api，由 _url 自动拼接；/kb-api 是知识库命名空间）
COMMON_ENTRY = "/kb-api/kb_common_api"   # 用户态业务
ADMIN_ENTRY = "/kb-api/kb_admin_api"     # 管理类业务


class KnowledgeBaseError(Exception):
    """知识库 API 调用错误"""

    def __init__(
        self,
        message: str,
        *,
        code: Optional[Any] = None,
        status_code: Optional[int] = None,
        response: Optional[Dict[str, Any]] = None,
    ):
        super().__init__(message)
        self.code = code
        self.status_code = status_code
        self.response = response or {}


def _ensure_iter(value: Optional[Union[List, Set, tuple]]) -> Optional[List]:
    """把 list/set 转成 list，过滤 None"""
    if value is None:
        return None
    if isinstance(value, (list, tuple)):
        return list(value)
    if isinstance(value, set):
        return list(value)
    return [value]


def _iter_sse(resp: requests.Response) -> Iterator[Dict[str, Any]]:
    """标准 SSE 解析，逐块 yield ``{event, data, id, retry}``

    支持以 ``data:`` / ``event:`` / ``id:`` / ``retry:`` 开头的行，
    ``:`` 前缀视为注释，空行触发一次 flush。
    """
    event: Optional[str] = None
    data_lines: List[str] = []
    chunk_id: Optional[str] = None
    retry: Optional[str] = None

    def flush() -> Optional[Dict[str, Any]]:
        nonlocal event, data_lines, chunk_id, retry
        if not data_lines and event is None and chunk_id is None and retry is None:
            return None
        chunk = {
            "event": event or "message",
            "data": "\n".join(data_lines),
            "id": chunk_id,
            "retry": retry,
        }
        event = None
        data_lines = []
        chunk_id = None
        retry = None
        return chunk

    for line in resp.iter_lines(decode_unicode=True):
        if line is None:
            yield flush()  # type: ignore[misc]
            continue
        if line == "":
            chunk = flush()
            if chunk is not None:
                yield chunk
            continue
        if line.startswith(":"):
            continue  # 注释行
        if line.startswith("data:"):
            data_lines.append(line[5:].lstrip())
        elif line.startswith("event:"):
            event = line[6:].strip()
        elif line.startswith("id:"):
            chunk_id = line[3:].strip()
        elif line.startswith("retry:"):
            retry = line[6:].strip()
        else:
            data_lines.append(line)

    chunk = flush()
    if chunk is not None:
        yield chunk


class KnowledgeBaseClient:
    """知识库 API 客户端"""

    _TOKEN_SKEW_SECONDS = 60

    def __init__(
        self,
        config: Optional[KnowledgeBaseConfig] = None,
        session: Optional[requests.Session] = None,
    ):
        self._config = config or load_kb_config()
        self._session = session or requests.Session()
        self._token: Optional[TokenInfo] = None
        self._token_obtained_at: float = 0.0
        self._lock = threading.Lock()

    # ============================================================
    # 属性
    # ============================================================
    @property
    def config(self) -> KnowledgeBaseConfig:
        return self._config

    @property
    def available(self) -> bool:
        return self._config.enabled

    @property
    def base_url(self) -> str:
        return self._config.base_url

    @property
    def user_name(self) -> str:
        return self._config.user_name

    # ============================================================
    # 工具：URL / Header
    # ============================================================
    def _url(self, path: str) -> str:
        if not path.startswith("/"):
            path = "/" + path
        return urljoin(self.base_url.rstrip("/") + "/", path.lstrip("/"))

    def _basic_auth(self) -> str:
        raw = f"{self._config.client_id}:{self._config.client_secret}".encode("utf-8")
        return "Basic " + base64.b64encode(raw).decode("ascii")

    def _headers_with_token(self, *, extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
        headers = {
            "Authorization": f"Bearer {self._ensure_token().access_token}",
            "X-User-Name": self._config.user_name,
            "Accept": "application/json",
            "User-Agent": "ai-wealth-advisor-agent/1.0 (kb-client)",
        }
        if extra:
            headers.update(extra)
        return headers

    # ============================================================
    # 鉴权 / §1
    # ============================================================
    def _ensure_token(self) -> TokenInfo:
        with self._lock:
            if self._token is None:
                return self._fetch_token_via_basic(query=None, refresh_token=None)
            expires_in = self._token.expires_in or 0
            elapsed = time.time() - self._token_obtained_at
            if elapsed >= max(expires_in - self._TOKEN_SKEW_SECONDS, 0):
                logger.info("[KB] access_token 临近过期，自动刷新")
                return self.refresh_token()
            return self._token

    def _fetch_token_via_basic(
        self,
        *,
        query: Optional[Dict[str, Any]],
        refresh_token: Optional[str],
    ) -> TokenInfo:
        if not self.available:
            raise KnowledgeBaseError(
                "知识库客户端未启用：缺少 KB_BASE_URL / KB_CLIENT_ID / KB_CLIENT_SECRET"
            )
        params = dict(query or {})
        if refresh_token is not None:
            params.setdefault("refresh_token", refresh_token)

        url = self._url("/kb-api/auth/token")
        try:
            resp = self._session.post(
                url,
                params=params,
                headers={
                    "Authorization": self._basic_auth(),
                    "X-User-Name": self._config.user_name,
                    "Accept": "application/json",
                },
                timeout=self._config.timeout,
            )
        except requests.RequestException as e:
            raise KnowledgeBaseError(f"换取 token 网络错误: {e}") from e

        try:
            payload = resp.json()
        except ValueError:
            payload = {"raw": resp.text}

        result = CommonResult[Dict[str, Any]](**payload) if isinstance(payload, dict) else None
        if resp.status_code >= 400 or (result and not result.is_success):
            raise KnowledgeBaseError(
                f"换取 token 失败: status={resp.status_code}, body={payload}",
                code=result.code if result else None,
                status_code=resp.status_code,
                response=payload,
            )

        data = (result.data if result else None) or {}
        token = TokenInfo(**(data if isinstance(data, dict) else {}))
        if not token.access_token and isinstance(payload, dict):
            token = TokenInfo(**payload)
        if not token.access_token:
            raise KnowledgeBaseError(
                f"token 响应缺少 access_token: {payload}",
                status_code=resp.status_code,
                response=payload,
            )

        self._token = token
        self._token_obtained_at = time.time()
        return token

    def get_token(self) -> TokenInfo:
        """``POST /api/kb-api/auth/token`` 换取新 token"""
        with self._lock:
            return self._fetch_token_via_basic(query=None, refresh_token=None)

    def refresh_token(self, refresh_token: Optional[str] = None) -> TokenInfo:
        """``POST /api/kb-api/auth/refresh-token`` 用 refresh_token 换新 token"""
        with self._lock:
            existing = self._token.refresh_token if self._token else None
            rt = refresh_token if refresh_token is not None else existing
            return self._fetch_token_via_basic(
                query={"refresh_token": rt},
                refresh_token=rt,
            )

    def revoke_token(self, access_token: Optional[str] = None) -> bool:
        """``DELETE /api/kb-api/auth/token`` 销毁 token"""
        token_str = access_token or (self._token.access_token if self._token else "")
        if not token_str:
            raise KnowledgeBaseError("缺少 access_token")
        if not self.available:
            raise KnowledgeBaseError("知识库客户端未启用")
        url = self._url("/kb-api/auth/token")
        try:
            resp = self._session.delete(
                url,
                params={"access_token": token_str},
                headers={
                    "Authorization": self._basic_auth(),
                    "X-User-Name": self._config.user_name,
                    "Accept": "application/json",
                },
                timeout=self._config.timeout,
            )
        except requests.RequestException as e:
            raise KnowledgeBaseError(f"销毁 token 网络错误: {e}") from e

        try:
            payload = resp.json()
        except ValueError:
            payload = {"raw": resp.text}
        result = CommonResult[Any](**payload) if isinstance(payload, dict) else None
        if resp.status_code >= 400 or (result and not result.is_success):
            raise KnowledgeBaseError(
                f"销毁 token 失败: {payload}",
                code=result.code if result else None,
                status_code=resp.status_code,
                response=payload,
            )
        # 当前 token 已被销毁
        if self._token and self._token.access_token == token_str:
            self._token = None
        return bool(result.data) if result and result.data is not None else True

    # ============================================================
    # 中转调用核心
    # ============================================================
    def _forward(
        self,
        entry: str,
        func_uri: str,
        method: str,
        *,
        params: Optional[Dict[str, Any]] = None,
        json_body: Optional[Dict[str, Any]] = None,
        files: Optional[Dict[str, Any]] = None,
        extra_headers: Optional[Dict[str, str]] = None,
        timeout: Optional[int] = None,
    ) -> Dict[str, Any]:
        """通过中转入口调用业务接口

        Args:
            entry: ``/api/kb-api/kb_common_api`` 或 ``/api/kb-api/kb_admin_api``
            func_uri: 请求头 func_uri，例如 ``/v1/kb/info``
            method: 原功能路径的 HTTP 方法（GET/POST/PUT/DELETE）
            params: URL query 参数
            json_body: JSON body
            files: multipart 表单（文件上传场景）
            extra_headers: 额外请求头
            timeout: 本次超时（秒）
        """
        method = method.upper()
        if method not in {"GET", "POST", "PUT", "DELETE"}:
            raise KnowledgeBaseError(f"不支持的方法: {method}")

        url = self._url(entry)
        # set / list 在 query 里需要传多次，requests 用列表值即可
        q = params.copy() if params else {}
        for k, v in list(q.items()):
            if isinstance(v, set):
                q[k] = list(v)

        headers = self._headers_with_token()
        headers["func_uri"] = func_uri
        if json_body is not None and files is None:
            headers["Content-Type"] = "application/json"
        if files is not None:
            # 上传由 requests 自动加 Content-Type
            headers.pop("Content-Type", None)
        if extra_headers:
            headers.update(extra_headers)

        try:
            resp = self._session.request(
                method,
                url,
                params=q,
                json=json_body,
                files=files,
                headers=headers,
                timeout=timeout or self._config.timeout,
            )
        except requests.RequestException as e:
            raise KnowledgeBaseError(f"{func_uri} 网络错误: {e}") from e

        try:
            payload = resp.json()
        except ValueError:
            payload = {"raw": resp.text}

        if resp.status_code >= 400:
            raise KnowledgeBaseError(
                f"{func_uri} HTTP {resp.status_code}: {json.dumps(payload, ensure_ascii=False, default=str)}",
                status_code=resp.status_code,
                response=payload,
            )
        return payload

    def _biz(
        self,
        entry: str,
        func_uri: str,
        method: str,
        *,
        params: Optional[Dict[str, Any]] = None,
        json_body: Optional[Dict[str, Any]] = None,
        files: Optional[Dict[str, Any]] = None,
        timeout: Optional[int] = None,
    ) -> Dict[str, Any]:
        """中转调用，并按 ``Resp`` 校验业务返回"""
        payload = self._forward(
            entry, func_uri, method,
            params=params, json_body=json_body, files=files, timeout=timeout,
        )
        resp = Resp[Any](**payload) if isinstance(payload, dict) else None
        if resp and not resp.is_success:
            desc = resp.desc or resp.message or resp.msg or ""
            code = resp.code if resp.code is not None else 0
            raise KnowledgeBaseError(
                f"{func_uri} 业务失败: code={code} desc={desc}",
                code=resp.code,
                response=payload,
            )
        return payload

    # ============================================================
    # §2 知识库（用户端）
    # ============================================================
    def kb_validate(self, kb_id: int) -> bool:
        """``POST /v1/kb/validate`` 状态/读权限校验"""
        payload = self._biz(COMMON_ENTRY, "/v1/kb/validate", "POST", json_body={"kbId": kb_id})
        resp = Resp[Any](**payload)
        return resp.is_success

    def kb_hit_test(self, kb_id: int, query: str) -> HitTestRespDto:
        """``POST /v1/kb/hit-test`` 命中测试"""
        payload = self._biz(
            COMMON_ENTRY, "/v1/kb/hit-test", "POST",
            json_body={"kbId": kb_id, "query": query},
        )
        resp = Resp[Dict[str, Any]](**payload)
        return HitTestRespDto(**(resp.data or {}))

    def kb_info(self, kb_id: int) -> KBInfoDto:
        """``GET /v1/kb/info`` 知识库详情"""
        payload = self._biz(
            COMMON_ENTRY, "/v1/kb/info", "GET",
            params={"kbId": kb_id},
        )
        resp = Resp[Dict[str, Any]](**payload)
        return KBInfoDto(**(resp.data or {}))

    def kb_list(
        self,
        *,
        query: Optional[str] = None,
        kb_type: Optional[str] = None,
        page: int = 0,
        size: Optional[int] = None,
    ) -> PageDto[KBInfoDto]:
        """``GET /v1/kb/list`` 知识库列表

        文档约定：``page`` 从 0 开始（默认 0）。
        """
        params: Dict[str, Any] = {"page": page}
        if query is not None:
            params["query"] = query
        if kb_type is not None:
            params["kbType"] = kb_type
        if size is not None:
            params["size"] = size

        payload = self._biz(COMMON_ENTRY, "/v1/kb/list", "GET", params=params)
        resp = Resp[Dict[str, Any]](**payload)
        raw = resp.data or {}
        items = [KBInfoDto(**it) for it in (raw.get("data") or [])]
        page_dto = PageDto[KBInfoDto](
            data=items,
            total=raw.get("total"),
            pageSize=raw.get("pageSize"),
            currentPage=raw.get("currentPage"),
            hasNextPage=raw.get("hasNextPage"),
        )
        return page_dto

    # ============================================================
    # §3 知识库文件
    # ============================================================
    def kb_file_new_dir(
        self,
        kb_id: int,
        dir_name: str,
        *,
        parent_dir_id: Optional[int] = None,
    ) -> KBFileInfoDto:
        """``PUT /v1/kb/file/newDir`` 新建分组"""
        params: Dict[str, Any] = {"kbId": kb_id, "dirName": dir_name}
        if parent_dir_id is not None:
            params["parentDirId"] = parent_dir_id
        payload = self._biz(COMMON_ENTRY, "/v1/kb/file/newDir", "PUT", params=params)
        resp = Resp[Dict[str, Any]](**payload)
        return KBFileInfoDto(**(resp.data or {}))

    def kb_file_delete(
        self,
        kb_id: int,
        file_node_ids: Union[List[int], Set[int]],
    ) -> ModifyRepoFileRespDto:
        """``DELETE /v1/kb/file/delete`` 删除文件/目录（支持批量）"""
        payload = self._biz(
            COMMON_ENTRY, "/v1/kb/file/delete", "DELETE",
            params={"kbId": kb_id, "fileNodeId": list(file_node_ids)},
        )
        resp = Resp[Dict[str, Any]](**payload)
        return ModifyRepoFileRespDto(**(resp.data or {}))

    def kb_file_rename(self, kb_id: int, file_node_id: int, new_name: str) -> None:
        """``POST /v1/kb/file/rename`` 重命名文件/目录"""
        self._biz(
            COMMON_ENTRY, "/v1/kb/file/rename", "POST",
            params={"kbId": kb_id, "fileNodeId": file_node_id, "newName": new_name},
        )

    def kb_file_resort(
        self,
        kb_id: int,
        node_id: int,
        parent_id: int,
        new_sort: int,
    ) -> None:
        """``GET /v1/kb/file/resort`` 文件排序"""
        self._biz(
            COMMON_ENTRY, "/v1/kb/file/resort", "GET",
            params={"kbId": kb_id, "nodeId": node_id, "parentId": parent_id, "newSort": new_sort},
        )

    def kb_file_tree(
        self,
        kb_id: int,
        *,
        parent_dir_id: Optional[int] = None,
        query: Optional[str] = None,
    ) -> List[KBFileInfoDto]:
        """``GET /v1/kb/file/tree`` 文件树"""
        params: Dict[str, Any] = {"kbId": kb_id}
        if parent_dir_id is not None:
            params["parentDirId"] = parent_dir_id
        if query is not None:
            params["query"] = query
        payload = self._biz(COMMON_ENTRY, "/v1/kb/file/tree", "GET", params=params)
        resp = Resp[List[Dict[str, Any]]](**payload)
        return [KBFileInfoDto(**it) for it in (resp.data or [])]

    def kb_file_path(self, kb_id: int, file_id: str) -> List[KbFilePathDto]:
        """``GET /v1/kb/file/path`` 文件路径"""
        payload = self._biz(
            COMMON_ENTRY, "/v1/kb/file/path", "GET",
            params={"kbId": kb_id, "fileId": file_id},
        )
        resp = Resp[List[Dict[str, Any]]](**payload)
        return [KbFilePathDto(**it) for it in (resp.data or [])]

    def kb_file_expiry_list(
        self,
        kb_id: int,
        *,
        file_name: Optional[str] = None,
        expired_only: Optional[bool] = None,
        page_num: int = 1,
        page_size: int = 20,
    ) -> PageDto[FileExpiryItemDto]:
        """``POST /v1/kb/file/expiry/list`` 有效期列表"""
        body: Dict[str, Any] = {"kbId": kb_id, "pageNum": page_num, "pageSize": page_size}
        if file_name is not None:
            body["fileName"] = file_name
        if expired_only is not None:
            body["expiredOnly"] = expired_only
        payload = self._biz(COMMON_ENTRY, "/v1/kb/file/expiry/list", "POST", json_body=body)
        resp = Resp[Dict[str, Any]](**payload)
        raw = resp.data or {}
        items = [FileExpiryItemDto(**it) for it in (raw.get("data") or [])]
        return PageDto[FileExpiryItemDto](
            data=items,
            total=raw.get("total"),
            pageSize=raw.get("pageSize"),
            currentPage=raw.get("currentPage"),
            hasNextPage=raw.get("hasNextPage"),
        )

    def kb_file_set_expiry(self, kb_id: int, file_id: str, expire_time: str) -> None:
        """``PUT /v1/kb/file/expiry`` 设置有效期（expire_time 允许过去时间触发立即过期）"""
        self._biz(
            COMMON_ENTRY, "/v1/kb/file/expiry", "PUT",
            json_body={"kbId": kb_id, "fileId": file_id, "expireTime": expire_time},
        )

    # ============================================================
    # §4 文件
    # ============================================================
    def file_upload(
        self,
        kb_id: int,
        *,
        file_path: Optional[str] = None,
        file_obj: Optional[Any] = None,
        url: Optional[str] = None,
        file_type: Optional[str] = None,
        parse_type: Optional[str] = None,
        target_parent_id: Optional[int] = None,
        chunk_size: Optional[int] = None,
    ) -> FileInfoDto:
        """``POST /v1/file/upload`` 上传文件

        Args:
            kb_id: 知识库 ID
            file_path: 本地文件路径（与 ``url`` 二选一）
            file_obj: 已打开的文件对象（与 ``file_path``/``url`` 二选一）
            url: 远程文件 URL（与 ``file`` 二选一）
            file_type: 文件类型，默认 ``wiki``
            parse_type: 解析类型（``AUTO``/``OCR``/``TEXT``），默认 ``AUTO``
            target_parent_id: 目标目录 ID，默认根目录
            chunk_size: 分块大小
        """
        params: Dict[str, Any] = {"knowledgeBaseId": kb_id}
        if file_type is not None:
            params["fileType"] = file_type
        if parse_type is not None:
            params["parseType"] = parse_type
        if target_parent_id is not None:
            params["targetParentId"] = target_parent_id
        if chunk_size is not None:
            params["chunkSize"] = chunk_size
        if url is not None:
            params["url"] = url

        if file_path is not None:
            with open(file_path, "rb") as fh:
                payload = self._biz(
                    COMMON_ENTRY, "/v1/file/upload", "POST",
                    params=params,
                    files={"file": fh},
                )
        elif file_obj is not None:
            payload = self._biz(
                COMMON_ENTRY, "/v1/file/upload", "POST",
                params=params,
                files={"file": file_obj},
            )
        else:
            payload = self._biz(
                COMMON_ENTRY, "/v1/file/upload", "POST",
                params=params,
            )

        resp = Resp[Dict[str, Any]](**payload)
        return FileInfoDto(**(resp.data or {}))

    def file_info(self, file_ids: Union[List[str], Set[str]]) -> List[FileInfoDto]:
        """``GET /v1/file/info`` 文件信息（按 fileId 集合）"""
        payload = self._biz(
            COMMON_ENTRY, "/v1/file/info", "GET",
            params={"fileId": list(file_ids)},
        )
        resp = Resp[List[Dict[str, Any]]](**payload)
        return [FileInfoDto(**it) for it in (resp.data or [])]

    def file_status(self, file_ids: List[str]) -> List[FileInfoDto]:
        """``GET /v1/file/status`` 文件状态（按 fileId 列表）"""
        payload = self._biz(
            COMMON_ENTRY, "/v1/file/status", "GET",
            params={"fileId": file_ids},
        )
        resp = Resp[List[Dict[str, Any]]](**payload)
        return [FileInfoDto(**it) for it in (resp.data or [])]

    def file_chunk_list(self, file_id: str, *, need_content: bool = True) -> List[Dict[str, Any]]:
        """``GET /v1/file/chunk-list`` 文件分块"""
        payload = self._biz(
            COMMON_ENTRY, "/v1/file/chunk-list", "GET",
            params={"fileId": file_id, "needContent": need_content},
        )
        resp = Resp[List[Dict[str, Any]]](**payload)
        return resp.data or []

    def file_split_preview(
        self,
        file_id: str,
        kb_id: int,
        *,
        parse_type: Optional[str] = None,
        chunk_size: Optional[int] = None,
    ) -> FileSplitPreviewRespDto:
        """``POST /v1/file/split/preview`` 切分预览"""
        body: Dict[str, Any] = {"fileId": file_id, "kbId": kb_id}
        if parse_type is not None:
            body["parseType"] = parse_type
        if chunk_size is not None:
            body["chunkSize"] = chunk_size
        payload = self._biz(COMMON_ENTRY, "/v1/file/split/preview", "POST", json_body=body)
        resp = Resp[Dict[str, Any]](**payload)
        return FileSplitPreviewRespDto(**(resp.data or {}))

    def file_split_apply(
        self,
        file_id: str,
        kb_id: int,
        *,
        chunk_size: Optional[int] = None,
        num_per_chunk: Optional[int] = None,
    ) -> None:
        """``POST /v1/file/split/apply`` 应用切分配置"""
        body: Dict[str, Any] = {"fileId": file_id, "kbId": kb_id}
        if chunk_size is not None:
            body["chunkSize"] = chunk_size
        if num_per_chunk is not None:
            body["numPerChunk"] = num_per_chunk
        self._biz(COMMON_ENTRY, "/v1/file/split/apply", "POST", json_body=body)

    def file_re_embedding(self, file_id: str) -> ModifyRepoFileRespDto:
        """``POST /v1/file/re-embedding`` 重新向量化"""
        payload = self._biz(
            COMMON_ENTRY, "/v1/file/re-embedding", "POST",
            json_body={"fileId": file_id},
        )
        resp = Resp[Dict[str, Any]](**payload)
        return ModifyRepoFileRespDto(**(resp.data or {}))

    def file_pdf_path(self, file_id: str) -> str:
        """``GET /v1/file/pdfPath`` PDF 路径"""
        payload = self._biz(
            COMMON_ENTRY, "/v1/file/pdfPath", "GET",
            params={"fileId": file_id},
        )
        resp = Resp[str](**payload)
        return resp.data or ""

    def _file_re_summary_base(self, func_uri: str, file_id: str) -> None:
        """重新生成概述/要点/关键词（共用内部）"""
        self._biz(COMMON_ENTRY, func_uri, "POST", json_body={"fileId": file_id})

    def file_summary_start(self, file_id: str) -> None:
        """``POST /v1/file/summary/start`` 发起概述任务"""
        self._file_re_summary_base("/v1/file/summary/start", file_id)

    def file_re_summary(self, file_id: str) -> None:
        """``POST /v1/file/re-summary-file`` 重新生成概述"""
        self._file_re_summary_base("/v1/file/re-summary-file", file_id)

    def file_re_summary_key_point(self, file_id: str) -> None:
        """``POST /v1/file/re-summary-key-point`` 重新生成要点"""
        self._file_re_summary_base("/v1/file/re-summary-key-point", file_id)

    def file_re_summary_keywords(self, file_id: str) -> None:
        """``POST /v1/file/re-summary-keywords`` 重新生成关键词"""
        self._file_re_summary_base("/v1/file/re-summary-keywords", file_id)

    def file_delete_status(self, file_id: str) -> bool:
        """``GET /v1/file/status/delete`` 文件删除状态"""
        payload = self._biz(
            COMMON_ENTRY, "/v1/file/status/delete", "GET",
            params={"fileId": file_id},
        )
        resp = Resp[bool](**payload)
        return bool(resp.data)

    def file_click(self, file_id: str) -> None:
        """``POST /v1/file/click`` 增加点击量"""
        self._biz(COMMON_ENTRY, "/v1/file/click", "POST", json_body={"fileId": file_id})

    def file_layout(self, file_id: str, *, page: int = 0) -> FileOcrResult:
        """``GET /v1/file/layout`` 版式（OCR 结果）"""
        payload = self._biz(
            COMMON_ENTRY, "/v1/file/layout", "GET",
            params={"fileId": file_id, "page": page},
        )
        resp = Resp[Dict[str, Any]](**payload)
        return FileOcrResult(**(resp.data or {}))

    def file_ppt_preview(self, file_id: str) -> List[LayoutFilePreviewDto]:
        """``GET /v1/file/v1/file/pptPreview`` PPT 预览（路径含双前缀）"""
        payload = self._biz(
            COMMON_ENTRY, "/v1/file/v1/file/pptPreview", "GET",
            params={"fileId": file_id},
        )
        resp = Resp[List[Dict[str, Any]]](**payload)
        return [LayoutFilePreviewDto(**it) for it in (resp.data or [])]

    # ============================================================
    # §5 问答
    # ============================================================
    def chat_check_kb_source(self, kb_ids: List[int]) -> bool:
        """``POST /v1/chat/check-kb-source`` 校验知识库文件（kbIds 须在白名单内）"""
        payload = self._biz(
            COMMON_ENTRY, "/v1/chat/check-kb-source", "POST",
            json_body={"kbIds": kb_ids},
        )
        resp = Resp[bool](**payload)
        return bool(resp.data)

    # ============================================================
    # §6 流式问答（SSE）
    # ============================================================
    def chat_create(
        self,
        kb_ids: List[int],
        messages: List[Dict[str, Any]],
        *,
        chat_id: Optional[int] = None,
        files: Optional[List[Dict[str, Any]]] = None,
        mode: Optional[str] = None,
        llm_version: Optional[str] = None,
        reason_included: Optional[bool] = None,
        save_chat_history: Optional[bool] = None,
        timeout: Optional[int] = None,
    ) -> Iterator[Dict[str, Any]]:
        """``POST /kb-api/v1/chat/create`` 创建聊天（流式 SSE）

        文档约定：
        - ``kbIds`` 必填且在白名单内；空数组/缺失将被网关拒绝
        - 首事件返回 ``kbSessionId``，用于 ``chat_stop``
        - 网关 SSE 超时 6 分钟

        Yields:
            SSE 解析后的 chunk dict，字段：
            ``event`` / ``data``（原始 JSON 字符串）/ ``id`` / ``retry``
        """
        body: Dict[str, Any] = {"kbIds": kb_ids, "message": messages}
        if chat_id is not None:
            body["chatId"] = chat_id
        if files is not None:
            body["files"] = files
        if mode is not None:
            body["mode"] = mode
        if llm_version is not None:
            body["llmVersion"] = llm_version
        if reason_included is not None:
            body["reasonIncluded"] = reason_included
        if save_chat_history is not None:
            body["saveChatHistory"] = save_chat_history

        url = self._url("/kb-api/v1/chat/create")
        headers = self._headers_with_token()
        headers["Content-Type"] = "application/json"
        headers["Accept"] = "text/event-stream"

        try:
            resp = self._session.post(
                url, headers=headers, json=body, stream=True,
                timeout=timeout or self._config.timeout,
            )
        except requests.RequestException as e:
            raise KnowledgeBaseError(f"流式问答网络错误: {e}") from e

        if resp.status_code >= 400:
            try:
                payload = resp.json()
            except ValueError:
                payload = {"raw": resp.text}
            raise KnowledgeBaseError(
                f"流式问答 HTTP {resp.status_code}: {payload}",
                status_code=resp.status_code,
                response=payload,
            )

        try:
            for chunk in _iter_sse(resp):
                yield chunk
        finally:
            resp.close()

    def chat_create_parsed(
        self,
        kb_ids: List[int],
        messages: List[Dict[str, Any]],
        **kwargs: Any,
    ) -> Iterator[ChatSseEvent]:
        """``chat_create`` 的解析版本：每条 chunk 解码为 :class:`ChatSseEvent`"""
        for chunk in self.chat_create(kb_ids, messages, **kwargs):
            raw_data = chunk.get("data")
            parsed: Dict[str, Any] = {}
            if isinstance(raw_data, str) and raw_data.strip():
                try:
                    parsed = json.loads(raw_data)
                except json.JSONDecodeError:
                    parsed = {"data": raw_data}
            elif isinstance(raw_data, dict):
                parsed = raw_data
            parsed.setdefault("event", chunk.get("event"))
            yield ChatSseEvent(**parsed)

    def chat_stop(self, kb_session_id: str) -> bool:
        """``POST /kb-api/v1/chat/stop`` 停止聊天

        专用端点（不走 kb_common_api），响应为 ``CommonResult<Void>``。
        """
        url = self._url("/kb-api/v1/chat/stop")
        headers = self._headers_with_token()
        headers["Content-Type"] = "application/json"

        try:
            resp = self._session.post(
                url,
                headers=headers,
                json={"kbSessionId": kb_session_id},
                timeout=self._config.timeout,
            )
        except requests.RequestException as e:
            raise KnowledgeBaseError(f"停止问答网络错误: {e}") from e

        try:
            payload = resp.json()
        except ValueError:
            payload = {"raw": resp.text}
        result = CommonResult[Any](**payload) if isinstance(payload, dict) else None
        if resp.status_code >= 400 or (result and not result.is_success):
            raise KnowledgeBaseError(
                f"停止问答失败: status={resp.status_code}, body={payload}",
                code=result.code if result else None,
                status_code=resp.status_code,
                response=payload,
            )
        return True

    # ============================================================
    # §7 搜索
    # ============================================================
    def search_file(
        self,
        *,
        query: Optional[str] = None,
        kb_id: Optional[int] = None,
        page: Optional[int] = None,
        size: Optional[int] = None,
    ) -> Dict[str, Any]:
        """``POST /v1/search/file`` 搜索文件（kbId 不传则搜全部可读知识库）"""
        body: Dict[str, Any] = {}
        if query is not None:
            body["query"] = query
        if kb_id is not None:
            body["kbId"] = kb_id
        if page is not None:
            body["page"] = page
        if size is not None:
            body["size"] = size
        payload = self._biz(COMMON_ENTRY, "/v1/search/file", "POST", json_body=body)
        resp = Resp[Any](**payload)
        return resp.data or {}

    # ============================================================
    # §8 QA 萃取
    # ============================================================
    def qa_extract_create(
        self,
        file_ids: Union[List[str], Set[str]],
        *,
        chunk_size: Optional[int] = None,
        num_per_chunk: Optional[int] = None,
        max_answer_size: Optional[int] = None,
        topics: Optional[List[str]] = None,
    ) -> List[str]:
        """``POST /v1/qa-extract/task/create`` 创建萃取任务

        文档约定：所有参数（含 ``fileIds``）都在 **query** 位置。
        返回任务 ID 列表。
        """
        params: Dict[str, Any] = {"fileIds": list(file_ids)}
        if chunk_size is not None:
            params["chunkSize"] = chunk_size
        if num_per_chunk is not None:
            params["numPerChunk"] = num_per_chunk
        if max_answer_size is not None:
            params["maxAnswerSize"] = max_answer_size
        if topics is not None:
            params["topics"] = list(topics)
        payload = self._biz(COMMON_ENTRY, "/v1/qa-extract/task/create", "POST", params=params)
        resp = Resp[List[str]](**payload)
        return resp.data or []

    # ============================================================
    # §9 知识库（管理后台）
    # ============================================================
    def admin_kb_list(
        self,
        *,
        is_private: Optional[bool] = None,
        org_id: Optional[int] = None,
        name: Optional[str] = None,
        start_time: Optional[str] = None,
        end_time: Optional[str] = None,
        enabled: Optional[bool] = None,
        page: Optional[int] = None,
        size: Optional[int] = None,
    ) -> PageDto[AdminListKbResp]:
        """``POST /v2/admin/kb/list`` 管理端知识库列表"""
        body: Dict[str, Any] = {}
        if is_private is not None:
            body["isPrivate"] = is_private
        if org_id is not None:
            body["orgId"] = org_id
        if name is not None:
            body["name"] = name
        if start_time is not None:
            body["startTime"] = start_time
        if end_time is not None:
            body["endTime"] = end_time
        if enabled is not None:
            body["enabled"] = enabled
        if page is not None:
            body["page"] = page
        if size is not None:
            body["size"] = size
        payload = self._biz(ADMIN_ENTRY, "/v2/admin/kb/list", "POST", json_body=body)
        resp = Resp[Dict[str, Any]](**payload)
        raw = resp.data or {}
        items = [AdminListKbResp(**it) for it in (raw.get("data") or [])]
        return PageDto[AdminListKbResp](
            data=items,
            total=raw.get("total"),
            pageSize=raw.get("pageSize"),
            currentPage=raw.get("currentPage"),
            hasNextPage=raw.get("hasNextPage"),
        )

    def admin_kb_info(self, kb_id: int) -> AdminKbInfoResp:
        """``GET /v2/admin/kb/info`` 管理端知识库详情"""
        payload = self._biz(ADMIN_ENTRY, "/v2/admin/kb/info", "GET", params={"id": kb_id})
        resp = Resp[Dict[str, Any]](**payload)
        return AdminKbInfoResp(**(resp.data or {}))

    def admin_kb_edit(
        self,
        kb_id: int,
        *,
        name: str,
        description: Optional[str] = None,
        org_id: Optional[int] = None,
        maintainer_ids: Optional[List[int]] = None,
        sharer_ids: Optional[List[int]] = None,
    ) -> None:
        """``POST /v2/admin/kb/editKb`` 编辑知识库

        文档约定：
        - ``id`` / ``name`` 必填（``name`` ≤100）
        - ``description`` ≤200
        - 公开知识库 ``orgId``、``maintainerIds`` 必填且 ``maintainerIds`` 非空
        - ``sharerIds`` 可选
        """
        if not name:
            raise ValueError("admin_kb_edit: 'name' 必填（≤100）")
        body: Dict[str, Any] = {"id": kb_id, "name": name}
        if description is not None:
            body["description"] = description
        if org_id is not None:
            body["orgId"] = org_id
        if maintainer_ids is not None:
            if not maintainer_ids:
                raise ValueError("admin_kb_edit: 'maintainerIds' 公开知识库不可为空")
            body["maintainerIds"] = list(maintainer_ids)
        if sharer_ids is not None:
            body["sharerIds"] = list(sharer_ids)
        self._biz(ADMIN_ENTRY, "/v2/admin/kb/editKb", "POST", json_body=body)

    def admin_kb_change_status(self, kb_id: int) -> None:
        """``POST /v2/admin/kb/changeKbStatus`` 切换知识库状态

        文档约定：字段名为 ``kbId``（请求体/查询皆可）。
        """
        self._biz(ADMIN_ENTRY, "/v2/admin/kb/changeKbStatus", "POST", json_body={"kbId": kb_id})

    # ============================================================
    # §10 组织（管理后台）
    # ============================================================
    def admin_org_tree(self) -> List[OrganizationDto]:
        """``GET /v2/organization/tree`` 组织树"""
        payload = self._biz(ADMIN_ENTRY, "/v2/organization/tree", "GET")
        resp = Resp[List[Dict[str, Any]]](**payload)
        return [OrganizationDto(**it) for it in (resp.data or [])]

    def admin_org_info(self, org_id: int) -> OrganizationDto:
        """``GET /v2/organization/info`` 组织详情"""
        payload = self._biz(ADMIN_ENTRY, "/v2/organization/info", "GET", params={"id": org_id})
        resp = Resp[Dict[str, Any]](**payload)
        return OrganizationDto(**(resp.data or {}))

    def admin_org_user_list(
        self,
        org_id: int,
        *,
        only_self: Optional[bool] = None,
        search_term: Optional[str] = None,
        page: Optional[int] = None,
        size: Optional[int] = None,
    ) -> PageDto[UserOfOrganizationDto]:
        """``GET /v2/organization/user/list`` 组织内用户分页"""
        params: Dict[str, Any] = {"orgId": org_id}
        if only_self is not None:
            params["onlySelf"] = only_self
        if search_term is not None:
            params["searchTerm"] = search_term
        if page is not None:
            params["page"] = page
        if size is not None:
            params["size"] = size
        payload = self._biz(ADMIN_ENTRY, "/v2/organization/user/list", "GET", params=params)
        resp = Resp[Dict[str, Any]](**payload)
        raw = resp.data or {}
        items = [UserOfOrganizationDto(**it) for it in (raw.get("data") or [])]
        return PageDto[UserOfOrganizationDto](
            data=items,
            total=raw.get("total"),
            pageSize=raw.get("pageSize"),
            currentPage=raw.get("currentPage"),
            hasNextPage=raw.get("hasNextPage"),
        )

    def admin_user_info(self, user_id: int) -> UserDto:
        """``GET /v2/organization/user/info`` 用户详情"""
        payload = self._biz(ADMIN_ENTRY, "/v2/organization/user/info", "GET", params={"id": user_id})
        resp = Resp[Dict[str, Any]](**payload)
        return UserDto(**(resp.data or {}))

    # ============================================================
    # 资源释放
    # ============================================================
    def close(self) -> None:
        try:
            self._session.close()
        except requests.RequestException:  # noqa: BLE001
            logger.debug("[KB] session.close 失败", exc_info=True)

    def __enter__(self) -> "KnowledgeBaseClient":
        return self

    def __exit__(self, *exc_info: Any) -> None:
        self.close()