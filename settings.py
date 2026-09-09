#!/usr/bin/env python3
# -*- coding: utf-8 -*-

"""
共享配置模块 - 统一管理应用配置

被 main.py 和 web_api.py 共同使用，确保 CLI 与 Web API 使用同一套配置。
支持环境变量和 .env 文件。

LLM 配置（兼容所有 OpenAI 兼容 API）：
  LLM_API_KEY        - API密钥（兼容旧变量 DASHSCOPE_API_KEY）
  LLM_BASE_URL       - API基础URL
  LLM_MODEL_NAME     - 模型名称
  LLM_TEMPERATURE    - 采样温度
  LLM_TIMEOUT        - 请求超时秒数
"""

from pydantic_settings import BaseSettings
from dotenv import load_dotenv

# 加载 .env 文件到环境变量
# 确保 llm_factory.py 等使用 os.getenv() 的模块也能读取 .env 配置
load_dotenv(override=True)


class Settings(BaseSettings):
    """
    应用配置（支持环境变量和 .env 文件）

    被 main.py（CLI入口）和 web_api.py（Web API）共同使用。
    """

    # ---- 服务配置 ----
    app_host: str = "0.0.0.0"
    app_port: int = 8002
    app_name: str = "智能投顾AI助手系统"
    app_version: str = "1.0.0"
    debug: bool = False

    # ---- API认证（逗号分隔的合法API Key列表，为空则不启用认证）----
    api_keys: str = ""
    api_key_name: str = "X-API-Key"

    # ---- CORS配置（逗号分隔的允许域名列表）----
    cors_origins: str = (
        "http://localhost:5173,http://localhost:3000,"
        "http://127.0.0.1:5173,http://127.0.0.1:3000"
    )

    # ---- 速率限制（每分钟最大请求数）----
    rate_limit_per_minute: int = 30

    # ---- 请求超时（秒）- 投研分析5阶段LLM调用需要较长时间 ----
    request_timeout: int = 600

    # ---- OceanBase 数据库配置（MySQL 兼容协议，替代原 SQLite 存储）----
    # OB_USER 形如: ria@cf_ria#obtest（用户名@租户名#集群名）
    ob_host: str = "10.1.90.89"
    ob_port: int = 2883
    ob_user: str = ""
    ob_password: str = ""
    ob_database: str = "wealth_advisor"
    db_pool_size: int = 8  # 本地连接池大小（不要超过 OceanBase 租户连接数上限）

    # ---- 日志配置 ----
    log_file: str = "logs/app.log"
    log_max_bytes: int = 10 * 1024 * 1024  # 10MB
    log_backup_count: int = 5

    # ---- LLM 配置 ----
    llm_api_key: str = ""
    llm_base_url: str = "https://dashscope.aliyuncs.com/compatible-mode/v1"
    llm_model_name: str = "Qwen-Turbo-2025-04-28"
    llm_temperature: float = 0.3
    llm_timeout: int = 600

    # 旧变量名（向后兼容，llm_api_key 优先）
    dashscope_api_key: str = ""

    # ---- 私募基金问答助手版本 ----
    # v2（反应式硬编码流程）/ v3（LangGraph ReAct 自主决策，默认）
    # 可通过环境变量 FUND_QA_VERSION 覆盖
    fund_qa_version: str = "v3"

    model_config = {
        "env_file": ".env",
        "env_file_encoding": "utf-8",
        "extra": "ignore",
    }


# 全局单例
settings = Settings()
