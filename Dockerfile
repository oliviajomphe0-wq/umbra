FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY server ./server
COPY public ./public
COPY content ./content

USER node
# 3000 = Tor-forwarded app port. 3001 = loopback-only health port (not
# forwarded by Tor; documented here only for the in-container healthcheck).
EXPOSE 3000 3001

CMD ["node", "server/index.js"]
