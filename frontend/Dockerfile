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
COPY nginx/default.conf /etc/nginx/conf.d/default.conf

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
