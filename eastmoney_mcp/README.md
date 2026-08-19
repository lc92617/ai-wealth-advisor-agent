# 东方财富妙想 MCP 客户端

基于标准 MCP 协议（StreamableHttp + JSON-RPC）的东方财富妙想 MCP 客户端，独立于同花顺 `mcp_client.py`。

## 快速开始

### 1. 配置环境变量

在项目根目录 `.env` 文件中添加：

```bash
# 东方财富妙想 MCP（必填）
EM_API_KEY=your_eastmoney_api_key_here

# 以下为可选项，有默认值
EM_MCP_URL=https://mxapi.eastmoney.com/mxds/mcp
EM_MCP_TIMEOUT=60
```

> `EM_API_KEY` 未配置时，模块自动降级为空工具列表，不影响主流程启动。

### 2. 验证连通性

```bash
python -m eastmoney_mcp.scripts.verify
```

输出示例：

```
[1/4] 配置检查 | enabled=True | url=https://mxapi.eastmoney.com/mxds/mcp
[2/4] 握手初始化...
[OK] 握手成功
[3/4] 获取工具列表...
[OK] 获取到 12 个工具
[4/4] 测试查询（贵州茅台今天最新价）...
   返回结果（前 300 字）: ...
[OK] 验证通过
```

### 3. 查看所有可用工具

```bash
python -m eastmoney_mcp.scripts.list_tools
```

## 模块结构

```
eastmoney_mcp/
├── __init__.py            # 包入口，导出 EastMoneyMcpClient / get_langchain_tools
├── config.py              # 配置读取（EM_API_KEY / URL / timeout）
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
from eastmoney_mcp import get_langchain_tools

# 获取所有东方财富 MCP 工具（自动握手 + list_tools）
em_tools = get_langchain_tools()
# em_tools 是 List[StructuredTool]，可直接用于 LangGraph ToolNode 或 LLM.bind_tools()
```

### 方式二：直接调用客户端

```python
from eastmoney_mcp import EastMoneyMcpClient

client = EastMoneyMcpClient()
if client.initialize():
    tools = client.list_tools()
    result = client.call_tool("tool_name", {"query": "贵州茅台今天最新价"})
    print(result)
client.close()
```

### 方式三：注入到现有 LangGraph Agent

在 Agent 的工具字典中追加（最小侵入）：

```python
from eastmoney_mcp import get_langchain_tools

try:
    em_tools = get_langchain_tools()
    for tool in em_tools:
        tools[tool.name] = {
            "func": tool.func,
            "description": tool.description,
            "keywords": [],
        }
    logger.info(f"已注入 {len(em_tools)} 个东方财富 MCP 工具")
except Exception as e:
    logger.warning(f"东方财富 MCP 工具注入失败（不影响主流程）: {e}")
```

## 设计要点

| 特性 | 说明 |
|---|---|
| 协议 | 标准 MCP（JSON-RPC over StreamableHttp） |
| 鉴权 | `em_api_key` 请求头 |
| 会话 | `mcp-session-id` 请求头保持会话 |
| 响应解析 | 同时支持 `application/json` 和 `text/event-stream`（SSE） |
| 降级策略 | `EM_API_KEY` 缺失或握手失败时返回空列表，不抛异常 |
| 与同花顺 MCP 关系 | 完全独立，互不依赖 |

## 环境变量说明

| 变量名 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `EM_API_KEY` | 是 | - | 东方财富妙想 API Key |
| `EM_MCP_URL` | 否 | `https://mxapi.eastmoney.com/mxds/mcp` | MCP Server URL |
| `EM_MCP_TIMEOUT` | 否 | `60` | 单次请求超时秒数 |
