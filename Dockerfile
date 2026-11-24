FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --chown=node:node app.js server.js ./
COPY --chown=node:node routes ./routes
COPY --chown=node:node db ./db
USER node
EXPOSE 3000
CMD ["npm", "start"]
