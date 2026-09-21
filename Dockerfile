FROM python:3.11-slim

# 设置容器时区为北京时间（避免与宿主机/用户差 8 小时）
ENV TZ=Asia/Shanghai \
    DEBIAN_FRONTEND=noninteractive

LABEL maintainer="智能投顾AI助手系统"
LABEL description="基于LangChain+LangGraph的智能投顾AI助手系统"

WORKDIR /app

# 配置国内镜像源（加速 apt 和 pip）
RUN sed -i 's|deb.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources 2>/dev/null; \
    sed -i 's|deb.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list 2>/dev/null; \
    true

# 安装系统依赖（tzdata 提供时区数据库，否则 ENV TZ 不生效）
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    tzdata \
    && ln -snf /usr/share/zoneinfo/${TZ} /etc/localtime \
    && echo "${TZ}" > /etc/timezone \
    && rm -rf /var/lib/apt/lists/*

# 复制依赖文件并安装（使用清华镜像加速）
COPY requirements.txt .
RUN pip install --no-cache-dir -i https://pypi.tuna.tsinghua.edu.cn/simple \
    --trusted-host pypi.tuna.tsinghua.edu.cn \
    -r requirements.txt

# 复制后端代码
COPY *.py ./
# 复制MCP及知识库客户端（各自有同名config.py，必须按目录复制避免覆盖）
COPY eastmoney_mcp ./eastmoney_mcp
COPY comein_mcp ./comein_mcp
COPY knowledge_base_client ./knowledge_base_client
COPY mcp_base ./mcp_base

# 复制企微消息客户端（缺失会导致 WeworkError 回退为 Exception，误捕 HTTPException）
COPY client ./client

# 复制三个子系统
COPY "01-私募基金运作指引问答助手（反应式）" "./01-私募基金运作指引问答助手（反应式）"
COPY "02-智能投研助手（深思熟虑）" "./02-智能投研助手（深思熟虑）"
COPY "03-投顾AI助手（混合式）" "./03-投顾AI助手（混合式）"
COPY "04-财富知识库（知识库）" "./04-财富知识库（知识库）"

# 复制恐惧贪婪指数生成模块
COPY fear_greed ./fear_greed

# 复制企微图文消息封面模板（mpnews 封面 PNG）
COPY template ./template

# 创建日志目录
RUN mkdir -p logs

# 暴露端口
EXPOSE 8002

# 健康检查
HEALTHCHECK --interval=30s --timeout=10s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:8002/')" || exit 1

# 启动命令
CMD ["python", "web_api.py"]
