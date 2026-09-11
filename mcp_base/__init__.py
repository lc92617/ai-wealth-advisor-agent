"""MCP 客户端共享基础包

comein_mcp / eastmoney_mcp 两个包的传输层、客户端、LangChain 工具适配器
逻辑完全一致（仅鉴权头、配置、日志前缀不同），统一抽取到本包复用：

- transport.py       StreamableHttpTransport（JSON-RPC over StreamableHttp + SSE）
- client.py          BaseMcpClient（initialize / list_tools / call_tool / close）
- langchain_tools.py build_langchain_tools（MCP 工具 -> LangChain StructuredTool）

各 MCP 包只需定义子类并指定 LOG_TAG / AUTH_HEADER / 配置加载，即可获得
全套客户端能力；配合包内 get_shared_client() 可实现进程级连接复用。
"""
