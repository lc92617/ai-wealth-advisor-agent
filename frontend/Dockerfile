FROM node:20-slim AS build

WORKDIR /app

# 使用淘宝 npm 镜像源
RUN npm config set registry https://registry.npmmirror.com

COPY package.json package-lock.json ./
RUN npm install --fetch-timeout=600000 --fetch-retries=5

COPY . .
RUN npm run build

FROM nginx:alpine

# 设置容器时区，避免 nginx 日志等时间与本地差 8 小时
ENV TZ=Asia/Shanghai
RUN apk add --no-cache tzdata \
    && cp /usr/share/zoneinfo/${TZ} /etc/localtime \
    && echo "${TZ}" > /etc/timezone

COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx/default.conf /etc/nginx/conf.d/default.conf

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
