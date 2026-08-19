FROM python:3.11-slim

LABEL maintainer="智能投顾AI助手系统"
LABEL description="基于LangChain+LangGraph的智能投顾AI助手系统"

WORKDIR /app

# 配置国内镜像源（加速 apt 和 pip）
RUN sed -i 's|deb.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources 2>/dev/null; \
    sed -i 's|deb.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list 2>/dev/null; \
    true

# 安装系统依赖
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    && rm -rf /var/lib/apt/lists/*

# 复制依赖文件并安装（使用清华镜像加速）
COPY requirements.txt .
RUN pip install --no-cache-dir -i https://pypi.tuna.tsinghua.edu.cn/simple \
    --trusted-host pypi.tuna.tsinghua.edu.cn \
    -r requirements.txt

# 复制后端代码
COPY web_api.py .
COPY api.py .
COPY config.py .
COPY mcp_client.py .
COPY main.py .
COPY db.py .
COPY auth.py .
COPY llm_factory.py .
#COPY .env.example .env
# 复制东方财富MCP
COPY eastmoney_mcp "./eastmoney_mcp"

# 复制三个子系统
COPY "01-私募基金运作指引问答助手（反应式）" "./01-私募基金运作指引问答助手（反应式）"
COPY "02-智能投研助手（深思熟虑）" "./02-智能投研助手（深思熟虑）"
COPY "03-投顾AI助手（混合式）" "./03-投顾AI助手（混合式）"



# 创建日志目录
RUN mkdir -p logs

# 暴露端口
EXPOSE 8002

# 健康检查
HEALTHCHECK --interval=30s --timeout=10s --retries=3 \
    CMD python -c "import urllib.request; urllib.request.urlopen('http://localhost:8002/')" || exit 1

# 启动命令
CMD ["python", "web_api.py"]
