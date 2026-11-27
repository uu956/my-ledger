# 个人账本 —— Hugging Face Spaces (Docker) 部署
FROM node:20-slim

# tesseract.js 需要 ICU 数据；安装基本工具
ENV NODE_ENV=production
WORKDIR /app

# 先装依赖（利用 Docker 层缓存）
COPY package.json package-lock.json* ./
RUN npm install --omit=dev

# 再拷贝源码
COPY server.js db.js ./
COPY public ./public

# HF Spaces 容器必须监听 7860 端口（server.js 已默认 PORT=7860）
EXPOSE 7860

CMD ["node", "server.js"]
