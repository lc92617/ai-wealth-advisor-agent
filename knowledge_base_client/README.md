# Knowledge Base Client

对接 **人工智能知识库 API 文档 V1.0** 的 Python 客户端。

## 核心约定

- **网关入口**：`http://{gateway}/api/kb-api`
- **鉴权**：Basic Auth (`clientId:clientSecret`) + `X-User-Name` 换 `access_token`
  - `POST /api/kb-api/auth/token` 换取
  - `POST /api/kb-api/auth/refresh-token` 刷新
  - `DELETE /api/kb-api/auth/token` 销毁
- **业务中转**：`func_uri` 走**请求头**（不是 body！），请求方法照原功能路径（GET/POST/PUT/DELETE）
  - 用户端：`POST /api/kb-api/kb_common_api`
  - 管理类：`POST /api/kb-api/kb_admin_api`
- **流式问答**：专用端点 `POST /api/kb-api/v1/chat/create`（SSE）
- **停止问答**：专用端点 `POST /api/kb-api/v1/chat/stop`
- **统一响应**：
  - 网关层 `CommonResult<T>`（含 `msg`，鉴权/停止/网关层）
  - 业务层 `Resp<T>`（含 `desc`/`sid`，`code=0` 成功）

## 环境变量

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `KB_BASE_URL` | ✅ | 网关地址（不含 `/api/kb-api`） |
| `KB_CLIENT_ID` | ✅ | 应用 ID（Basic Auth 用户名） |
| `KB_CLIENT_SECRET` | ✅ | 应用密钥（Basic Auth 密码） |
| `KB_USER_NAME` | – | `X-User-Name`，默认 `default_user` |
| `KB_TIMEOUT` | – | 请求超时秒数，默认 60 |

三项必填缺失时 `KnowledgeBaseClient.available == False`，所有调用快速短路。

## 覆盖接口

| 章节 | 接口数 | 入口 |
| --- | --- | --- |
| §1 鉴权 | 3 | `/api/kb-api/auth/...` |
| §2 知识库（用户端） | 4 | `kb_common_api` |
| §3 知识库文件 | 8 | `kb_common_api` |
| §4 文件 | 16 | `kb_common_api` |
| §5 问答（非流式） | 1 | `kb_common_api` |
| §6 流式问答（SSE） | 2 | `/api/kb-api/v1/chat/...` |
| §7 搜索 | 1 | `kb_common_api` |
| §8 QA 萃取 | 1 | `kb_common_api` |
| §9 知识库（管理后台） | 4 | `kb_admin_api` |
| §10 组织（管理后台） | 4 | `kb_admin_api` |

**全部接口一一对应文档方法**，包括路径、HTTP 方法、参数名与位置（query/body）。

## 快速开始

```python
from knowledge_base_client import KnowledgeBaseClient

client = KnowledgeBaseClient()
if not client.available:
    raise RuntimeError("KB 凭据未配置")

# 1. 鉴权
token = client.get_token()
print("access_token:", token.access_token[:20], "...")

# 2. 知识库列表（page 从 0 开始）
page = client.kb_list(page=0, size=20)
for kb in page.items():
    print(kb.id, kb.name, kb.kbType)

# 3. 流式问答（SSE）
messages = [{"role": "user", "content": "私募基金运作指引有哪些要点？"}]
for event in client.chat_create_parsed(kb_ids=[page.items()[0].id], messages=messages):
    print(event.content or "", end="", flush=True)

# 4. 文件搜索
results = client.search_file(query="净值回撤", kb_id=123, page=1, size=10)
print(results)

client.close()
```

## 上下文管理

```python
with KnowledgeBaseClient() as client:
    client.kb_list(page=0, size=10)
```

## 接入 LangGraph Agent

```python
from knowledge_base_client import get_langchain_tools
from langchain_openai import ChatOpenAI

tools = get_langchain_tools()  # 凭据缺失时返回 []
llm = ChatOpenAI(model="gpt-4o-mini").bind_tools(tools)
```

工具清单：

| 工具 | 文档接口 |
| --- | --- |
| `kb_chat` | `POST /v1/chat/create` |
| `kb_check_kb_source` | `POST /v1/chat/check-kb-source` |
| `kb_search_file` | `POST /v1/search/file` |
| `kb_list_kbs` | `GET /v1/kb/list` |
| `kb_kb_info` | `GET /v1/kb/info` |
| `kb_kb_hit_test` | `POST /v1/kb/hit-test` |
| `kb_list_files` | `GET /v1/kb/file/tree` |
| `kb_file_info` | `GET /v1/file/info` |
| `kb_file_status` | `GET /v1/file/status` |

## 连通性验证

```bash
python scripts/verify_kb_client.py --kb-id 123456
```

可选：
- `--skip-chat`：跳过流式问答自检
- `--question "..."`：自定义测试问句
- `-v`：DEBUG 日志

## 错误处理

```python
from knowledge_base_client import KnowledgeBaseClient, KnowledgeBaseError

client = KnowledgeBaseClient()
try:
    client.kb_list()
except KnowledgeBaseError as e:
    # e.code        业务 code
    # e.status_code HTTP 状态码
    # e.response    原始响应 dict
    ...
```

## 目录结构

```
knowledge_base_client/
├── __init__.py                # 统一对外导出
├── config.py                  # 环境变量配置
├── models.py                  # 响应 / 实体 Pydantic 模型
├── client.py                  # 核心 HTTP 客户端（§1-§10 全部接口）
├── langchain_tools.py         # LangChain 工具适配（9 个）
└── README.md
scripts/
└── verify_kb_client.py        # 连通性验证脚本
```

## 扩展接口

```python
# 未在 client.py 暴露的高阶方法，可直接走 _forward：
client._forward(
    entry=COMMON_ENTRY,
    func_uri="/v1/你的新接口",
    method="POST",
    json_body={...},
)
```