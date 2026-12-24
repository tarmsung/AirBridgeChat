# AirBridge: one image for the api, worker and scheduler
FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY flow ./flow
COPY scripts ./scripts
USER node
CMD ["node", "src/app/api.js"]
