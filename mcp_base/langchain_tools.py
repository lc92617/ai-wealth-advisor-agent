"""LangChain 工具适配器（共享实现）

把 MCP tools/list 返回的工具定义转成 LangChain StructuredTool 列表，
让 LangGraph Agent 可以直接 bind_tools 使用。
"""
import logging
from typing import List

from langchain_core.tools import StructuredTool
from pydantic import Field, create_model

logger = logging.getLogger(__name__)


def _json_type_to_python(json_type: str):
    """JSON Schema type -> Python type"""
    return {
        "string": str,
        "integer": int,
        "number": float,
        "boolean": bool,
        "array": list,
        "object": dict,
    }.get(json_type, str)


def _build_args_schema(tool_def: dict):
    """根据 MCP inputSchema 动态创建 Pydantic 模型"""
    schema = tool_def.get("inputSchema", {}) or {}
    if schema.get("type") != "object":
        schema = {"type": "object", "properties": {}}
    properties = schema.get("properties", {})
    required = set(schema.get("required", []))

    fields = {}
    for prop_name, prop_schema in properties.items():
        py_type = _json_type_to_python(prop_schema.get("type", "string"))
        description = prop_schema.get("description", "")
        default = ... if prop_name in required else None
        fields[prop_name] = (py_type, Field(default=default, description=description))

    if not fields:
        fields["query"] = (str, Field(description="工具入参"))
    return create_model(f"{tool_def['name']}Args", **fields)  # type: ignore


def build_langchain_tools(client, log_tag: str) -> List[StructuredTool]:
    """把 MCP 工具转成 LangChain StructuredTool 列表

    Args:
        client: MCP 客户端（BaseMcpClient 及子类）；未握手时自动尝试 initialize。
        log_tag: 日志前缀，如 "[COMEIN-MCP]"

    Returns:
        StructuredTool 列表。API Key 未配置或握手失败时返回空列表。
    """
    if not client.available and not client.initialize():
        logger.info("%s 不可用，返回空工具列表", log_tag)
        return []

    tools_def = client.list_tools()
    tools: List[StructuredTool] = []

    for tool_def in tools_def:
        name = tool_def["name"]
        description = tool_def.get("description", "")
        args_schema = _build_args_schema(tool_def)

        def _make_call(n: str):
            def _call(**kwargs) -> str:
                return client.call_tool(
                    n,
                    {k: v for k, v in kwargs.items() if v is not None},
                )
            return _call

        tools.append(
            StructuredTool(
                name=name,
                description=description,
                func=_make_call(name),
                args_schema=args_schema,
            )
        )

    logger.info("%s 已生成 %d 个 LangChain 工具", log_tag, len(tools))
    return tools
