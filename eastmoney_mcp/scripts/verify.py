"""东方财富 MCP 连通性验证脚本

运行方式（在项目根目录）::

    python -m eastmoney_mcp.scripts.verify

成功后会打印握手结果、工具列表和一次测试调用。
"""
import sys

from eastmoney_mcp import EastMoneyMcpClient


def main():
    client = EastMoneyMcpClient()
    print(f"[1/4] 配置检查 | enabled={client.config.enabled} | url={client.config.url}")
    if not client.config.api_key:
        print("[FAIL] EM_API_KEY 未配置，请先在 .env 中设置")
        sys.exit(1)

    print("[2/4] 握手初始化...")
    if not client.initialize():
        print("[FAIL] 握手失败，请检查 EM_API_KEY 与网络")
        sys.exit(1)
    print("[OK] 握手成功")

    print("[3/4] 获取工具列表...")
    tools = client.list_tools()
    print(f"[OK] 获取到 {len(tools)} 个工具")
    for t in tools[:5]:
        print(f"   - {t['name']}: {t.get('description', '')[:60]}")
    if len(tools) > 5:
        print(f"   ... 还有 {len(tools) - 5} 个")

    print("[4/4] 测试查询（贵州茅台今天最新价）...")
    target = next(
        (
            t
            for t in tools
            if any(
                kw in t["name"].lower()
                for kw in ["stock", "price", "quote", "行情", "股票"]
            )
        ),
        tools[0] if tools else None,
    )
    if not target:
        print("[SKIP] 没有可用工具，跳过调用测试")
        sys.exit(0)

    print(f"   调用工具: {target['name']}")
    result = client.call_tool(target["name"], {"query": "贵州茅台今天最新价"})
    print(f"   返回结果（前 300 字）:\n{result[:300]}")

    client.close()
    print("\n[OK] 验证通过")


if __name__ == "__main__":
    main()
