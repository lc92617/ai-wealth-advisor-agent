# Comein MCP 数据集团客户端

基于标准 MCP 协议（StreamableHttp + JSON-RPC）的 Comein 数据集团 MCP 客户端，独立于同花顺 `mcp_client.py` 和东方财富 `eastmoney_mcp`。

## 快速开始

### 1. 配置环境变量

在项目根目录 `.env` 文件中添加：

```bash
# Comein MCP 数据集团（必填）
COMEIN_MCP_KEY=cm_1458afd56afc459cb3cfcc00016be440

# 以下为可选项，有默认值
COMEIN_MCP_URL=https://mcp-server-global.comein.cn/mcp-servers/mcp-server-brm-data-group
COMEIN_MCP_TIMEOUT=60
```

> `COMEIN_MCP_KEY` 未配置时，模块自动降级为空工具列表，不影响主流程启动。

### 2. 验证连通性

```bash
python -m comein_mcp.scripts.verify
```

输出示例：

```
[1/4] 配置检查 | enabled=True | url=https://mcp-server-global.comein.cn/mcp-servers/mcp-server-brm-data-group
[2/4] 握手初始化...
[OK] 握手成功
[3/4] 获取工具列表...
[OK] 获取到 N 个工具
[4/4] 测试查询...
   返回结果（前 300 字）: ...
[OK] 验证通过
```

### 3. 查看所有可用工具

```bash
python -m comein_mcp.scripts.list_tools
```

## 模块结构

```
comein_mcp/
├── __init__.py            # 包入口，导出 ComeinMcpClient / get_langchain_tools
├── config.py              # 配置读取（COMEIN_MCP_KEY / URL / timeout）
├── transport.py           # StreamableHttp 传输层（httpx + SSE 帧解析）
├── client.py              # MCP 客户端（initialize / list_tools / call_tool）
├── langchain_tools.py     # LangChain StructuredTool 适配器
├── README.md              # 本文件
└── scripts/
    ├── __init__.py
    ├── verify.py          # 连通性验证脚本
    └── list_tools.py      # 工具清单打印脚本
```

## 与 LangGraph Agent 集成

### 方式一：获取 StructuredTool 列表

```python
from comein_mcp import get_langchain_tools

# 获取所有 Comein MCP 工具（自动握手 + list_tools）
comein_tools = get_langchain_tools()
# comein_tools 是 List[StructuredTool]，可直接用于 LangGraph ToolNode 或 LLM.bind_tools()
```

### 方式二：直接调用客户端

```python
from comein_mcp import ComeinMcpClient

client = ComeinMcpClient()
if client.initialize():
    tools = client.list_tools()
    result = client.call_tool("tool_name", {"query": "..."})
    print(result)
client.close()
```

### 方式三：注入到现有 LangGraph Agent

在 Agent 的工具列表中追加（最小侵入）：

```python
from comein_mcp import get_langchain_tools

try:
    comein_tools = get_langchain_tools()
    for tool in comein_tools:
        TOOL_SOURCE_MAP[tool.name] = "Comein数据集团"
    tools.extend(comein_tools)
    logger.info(f"已注入 {len(comein_tools)} 个 Comein MCP 工具")
except Exception as e:
    logger.warning(f"Comein MCP 工具注入失败（不影响主流程）: {e}")
```

## 设计要点

| 特性 | 说明 |
|---|---|
| 协议 | 标准 MCP（JSON-RPC over StreamableHttp） |
| 鉴权 | `x-mcp-key` 请求头 |
| 会话 | `mcp-session-id` 请求头保持会话 |
| 响应解析 | 同时支持 `application/json` 和 `text/event-stream`（SSE） |
| 降级策略 | `COMEIN_MCP_KEY` 缺失或握手失败时返回空列表，不抛异常 |
| 与其他 MCP 关系 | 完全独立，互不依赖 |

## 环境变量说明

| 变量名 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `COMEIN_MCP_KEY` | 是 | - | Comein MCP 鉴权密钥（x-mcp-key） |
| `COMEIN_MCP_URL` | 否 | `https://mcp-server-global.comein.cn/mcp-servers/mcp-server-brm-data-group` | MCP Server URL |
| `COMEIN_MCP_TIMEOUT` | 否 | `60` | 单次请求超时秒数 |
