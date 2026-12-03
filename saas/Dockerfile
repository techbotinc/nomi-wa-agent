# Nomi WA Agent — SaaS (website + multi-user agent server)
# Build context: ye saas/ folder. Render par rootDir=saas rakhein.
FROM node:20-slim
WORKDIR /app
COPY server/package*.json ./server/
RUN cd server && npm ci --omit=dev
COPY server ./server
COPY web ./web
ENV NODE_ENV=production
# DATA_DIR: users/agents/auth ka data. Cloud par persistent disk mile to
# wahan point karein, warna restart par WhatsApp dobara link karna pare ga.
ENV DATA_DIR=/app/data
WORKDIR /app/server
CMD ["node", "src/runner.js"]
