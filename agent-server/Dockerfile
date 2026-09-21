# ========== 构建阶段：安装依赖并编译 TypeScript ==========
FROM node:22-slim AS build

WORKDIR /app

# 使用淘宝 npm 镜像源（与 frontend/Dockerfile 一致）
RUN npm config set registry https://registry.npmmirror.com

# 先复制依赖清单（利用 Docker 层缓存）
COPY package.json package-lock.json* ./
RUN npm install --no-audit --no-fund --fetch-timeout=600000 --fetch-retries=5

# 编译
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# 重装为纯生产依赖（剔除 tsx/typescript 等 devDependencies）
RUN rm -rf node_modules && npm install --omit=dev --no-audit --no-fund

# ========== 运行阶段 ==========
FROM node:22-slim

# 设置容器时区为北京时间（与其他容器一致）
ENV TZ=Asia/Shanghai \
    DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production

RUN apt-get update && apt-get install -y --no-install-recommends tzdata \
    && ln -snf /usr/share/zoneinfo/${TZ} /etc/localtime \
    && echo "${TZ}" > /etc/timezone \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

EXPOSE 8003

# 健康检查（node 22 内置 fetch；health 端点会校验 pi 运行时与后端连通）
HEALTHCHECK --interval=30s --timeout=15s --start-period=30s --retries=3 \
    CMD node -e "fetch('http://localhost:8003/api/agent/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
