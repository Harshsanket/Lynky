FROM node:24-bookworm-slim

WORKDIR /work/backend
COPY backend/package*.json ./
RUN npm ci --no-audit --no-fund

COPY backend/ ./
COPY frontend/ /work/frontend/
RUN npm run config:compile

ENTRYPOINT ["node", "--import", "tsx", "tests/failure-lab/run.mjs"]
