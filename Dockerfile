# Nomi WA Agent — cloud deploy (Render / Railway / koi bhi Docker host)
FROM node:20-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV NODE_ENV=production
# Dashboard PORT env par sunta hai (cloud platform khud deta hai),
# warna DASHBOARD_PORT (default 3100).
CMD ["node", "src/index.js"]
