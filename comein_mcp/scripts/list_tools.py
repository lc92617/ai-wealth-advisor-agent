"""打印 Comein MCP 所有可用工具及其参数 schema

运行方式（在项目根目录）::

    python -m comein_mcp.scripts.list_tools
"""
import json

from comein_mcp import ComeinMcpClient


def main():
    client = ComeinMcpClient()
    if not client.initialize():
        print("[FAIL] 握手失败，请检查 COMEIN_MCP_KEY")
        return

    tools = client.list_tools()
    print(f"\n共 {len(tools)} 个工具\n")
    for t in tools:
        print("=" * 60)
        print(f"名称: {t['name']}")
        print(f"描述: {t.get('description', '')}")
        print("参数:")
        print(json.dumps(t.get("inputSchema", {}), ensure_ascii=False, indent=2))
    client.close()


if __name__ == "__main__":
    main()
