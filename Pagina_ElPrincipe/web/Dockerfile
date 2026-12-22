FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY api/package.json ./api/package.json
COPY web/package.json ./web/package.json
RUN npm ci --workspace=@el-principe/web
COPY web ./web
RUN npm run build --workspace=@el-principe/web

FROM nginx:1.27-alpine
ENV API_URL=https://el-principe.onrender.com
ENV NGINX_ENVSUBST_FILTER=^API_URL$
COPY web/nginx.conf /etc/nginx/templates/default.conf.template
COPY --from=build /app/web/dist /usr/share/nginx/html
EXPOSE 80
