FROM node:20-slim AS build

WORKDIR /app

# 使用淘宝 npm 镜像源
RUN npm config set registry https://registry.npmmirror.com

COPY package.json package-lock.json ./
RUN npm install --fetch-timeout=600000 --fetch-retries=5

COPY . .
RUN npm run build

FROM nginx:alpine

COPY --from=build /app/dist /usr/share/nginx/html

# Nginx配置：二级路径 /wealth-advisor 下的 SPA路由回退 + API代理
RUN echo 'server { \
    listen 80; \
    root /usr/share/nginx/html; \
    index index.html; \
    location /wealth-advisor/ { \
        alias /usr/share/nginx/html/; \
        try_files $uri $uri/ /wealth-advisor/index.html; \
    } \
    location /wealth-advisor/api/ { \
        proxy_pass http://backend:8002/api/; \
        proxy_set_header Host $host; \
        proxy_set_header X-Real-IP $remote_addr; \
        proxy_read_timeout 120s; \
    } \
}' > /etc/nginx/conf.d/default.conf

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
