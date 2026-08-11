"""
MCP Tools API Service

封装 MCP 工具为 API 服务，添加权限认证和限流功能，防止被刷。
"""

import json
import requests
from fastapi import FastAPI, HTTPException, Depends, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from slowapi import Limiter, _rate_limit_exceeded_handler
from slowapi.util import get_remote_address
from slowapi.errors import RateLimitExceeded
from pydantic import BaseModel
from typing import Dict, Any
from web_api import app

import logger
logger = logger.get_logger(__name__)
from config import get_config

# 获取配置
config = get_config()

# 从配置中读取 MCP 相关配置
MCP_API_BASE = config.api.mcp_api_base
MCP_AUTH_TOKEN = config.api.mcp_auth_token
MCP_COOKIE = config.api.mcp_cookie

# 验证配置
if not MCP_AUTH_TOKEN or not MCP_COOKIE:
    raise ValueError("MCP 认证信息未配置，请设置 MCP_AUTH_TOKEN 和 MCP_COOKIE 环境变量")

def call_mcp_api(flow_id: str, input_data: dict) -> dict:
    """
    调用 MCP API 的通用方法
    
    Args:
        flow_id: 流程 ID
        input_data: 输入数据
    
    Returns:
        API 响应结果
    """
    params = {
        "mode": "WORK_FLOW",
        "releaseState": "1",
        "debugStream": "false",
        "sessionId": "1",
        "flowId": flow_id,
        "inputVariableValue": json.dumps(input_data, ensure_ascii=False)
    }
    
    headers = {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {MCP_AUTH_TOKEN}",
        "Cookie": MCP_COOKIE
    }
    
    try:
        response = requests.get(
            MCP_API_BASE,
            params=params,
            headers=headers,
            timeout=120,
            allow_redirects=True
        )
        response.raise_for_status()
        result = response.json()
        return result
    except requests.exceptions.RequestException as e:
        return {
            "error": f"API 调用失败: {str(e)}",
            "flow_id": flow_id,
            "input_data": input_data
        }


def format_mcp_result(result: dict) -> str:
    """
    格式化 MCP API 返回结果
    
    Args:
        result: MCP API 返回结果
    
    Returns:
        格式化后的字符串
    """
    logger.info(f"原始 MCP 结果: {json.dumps(result, ensure_ascii=False)}")
    if "error" in result:
        return f"查询失败: {result['error']}"
    
    if result.get("code") == 0 and "data" in result:
        data = result["data"]
        if isinstance(data, dict):
            if "text" in data:
                return data["text"]
            return json.dumps(data, ensure_ascii=False, indent=2)
        return str(data)
    
    return f"查询结果: {json.dumps(result, ensure_ascii=False)}"

# 创建 FastAPI 应用
# app = FastAPI(
#     title="MCP Tools API",
#     description="金融证券相关工具的 API 服务",
#     docs_url=None,
#     redoc_url=None,
#     openapi_url=None,
#     openapi_schema_url=None,
#     openapi_tags=None,
#     version="1.0.0"
# )

# 配置 CORS
# app.add_middleware(
#     CORSMiddleware,
#     allow_origins=config.security.allowed_origins,
#     allow_credentials=True,
#     allow_methods=["*"],
#     allow_headers=["*"],
# )

# 配置限流
limiter = Limiter(
    key_func=get_remote_address,
    default_limits=[config.performance.api_rate_limit]
)
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)

# API 密钥认证依赖
def verify_api_key(request: Request):
    """验证 API 密钥，调用 node 服务进行验证"""
    api_key = request.headers.get("X-API-Key")
    email = request.headers.get("X-User-Email")
    
    if not api_key:
        raise HTTPException(
            status_code=401,
            detail="Missing API key"
        )
    
    if not email:
        raise HTTPException(
            status_code=401,
            detail="Missing user email"
        )
    
    # 调用 node 服务验证 API Key
    try:
        response = requests.post(
            "http://localhost:8130/api/api-keys/validate",
            json={"key": api_key, "email": email},
            timeout=5
        )
        
        if response.status_code != 200:
            raise HTTPException(
                status_code=401,
                detail="Invalid API key"
            )
        
        result = response.json()
        if not result.get("success"):
            raise HTTPException(
                status_code=401,
                detail=result.get("error", "Invalid API key")
            )
        
        # 可以在这里记录邮箱和 API Key 的使用情况
        logger.info(f"API Key validated for email: {email}")
        
        return True
    except requests.exceptions.RequestException as e:
        logger.error(f"API Key validation failed: {str(e)}")
        raise HTTPException(
            status_code=500,
            detail="API key validation service unavailable"
        )

# 通用工具调用函数
def call_tool(flow_id: str, query: str) -> Dict[str, Any]:
    """调用工具并返回标准化结果"""
    try:
        result = call_mcp_api(flow_id, {"query": query})
        formatted_result = format_mcp_result(result)
        return {
            "success": True,
            "data": formatted_result
        }
    except Exception as e:
        return {
            "success": False,
            "error": str(e)
        }

# API 端点

@app.get("/api/health")
async def health_check():
    """健康检查端点"""
    return {"status": "healthy"}

class QueryRequest(BaseModel):
    """查询请求模型"""
    query: str

@app.post("/api/finance-search", dependencies=[Depends(verify_api_key)])
@limiter.limit(config.performance.api_rate_limit)
async def api_finance_search(request: Request, query_request: QueryRequest):
    """金融查询工具
    
    使用这个工具来获取标的相关的金融数据，比如宏观数据、财务数据、行情数据、交易数据、个人账户数据、自选股等，涉及股票、美股、港股、基金、指数、宏观、可转债、期货。
    
    Args:
        query: 查询内容，包括具体金融指标或带时间的指标，也可以输入多个指标用于筛选。如果输入指标过多，则需要适当拆分。
    """
    result = call_tool("24839", query_request.query)
    return JSONResponse(content=result)

@app.post("/api/static-search", dependencies=[Depends(verify_api_key)])
@limiter.limit(config.performance.api_rate_limit)
async def api_static_search(request: Request, query_request: QueryRequest):
    """查询券商业务相关信息
    
    用于查询开户/销户、权限、营业部信息、金融规则等业务办理相关内容。
    
    Args:
        query: 业务相关问题
    """
    result = call_tool("24903", query_request.query)
    return JSONResponse(content=result)

@app.post("/api/information-search", dependencies=[Depends(verify_api_key)])
@limiter.limit(config.performance.api_rate_limit)
async def api_information_search(request: Request, query_request: QueryRequest):
    """查询个股最新资讯
    
    用于查询股票、指数、概念、大宗商品等标的的最新新闻和资讯。
    
    Args:
        query: 查询问题
    """
    result = call_tool("24840", query_request.query)
    return JSONResponse(content=result)

@app.post("/api/search-tool", dependencies=[Depends(verify_api_key)])
@limiter.limit(config.performance.api_rate_limit)
async def api_search_tool(request: Request, query_request: QueryRequest):
    """通用搜索工具
    
    类似搜索引擎，用于搜索非结构化数据。
    
    Args:
        query: 搜索关键词（最好不要超过5个）
    """
    result = call_tool("24864", query_request.query)
    return JSONResponse(content=result)

# if __name__ == "__main__":
#     import uvicorn
#     uvicorn.run(
#         "api:app",
#         host="0.0.0.0",
#         port=8129,
#         reload=True
#     )
