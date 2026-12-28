FROM node:24-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0
RUN apk upgrade --no-cache

WORKDIR /work/backend
COPY backend/package*.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

COPY backend/ ./
COPY frontend/ /work/frontend/
RUN npm run config:compile && rm -rf node_modules/@typescript node_modules/typescript /usr/local/lib/node_modules/npm /opt/yarn-* /root/.npm

ENTRYPOINT ["node", "--import", "tsx", "tests/failure-lab/run.mjs"]
