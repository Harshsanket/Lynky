FROM node:26-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f
RUN apk upgrade --no-cache

WORKDIR /work/backend
COPY backend/package*.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

COPY backend/ ./
COPY frontend/ /work/frontend/
RUN npm run config:compile && rm -rf node_modules/@typescript node_modules/typescript /usr/local/lib/node_modules/npm /opt/yarn-* /root/.npm

ENTRYPOINT ["node", "--import", "tsx", "tests/failure-lab/run.mjs"]
