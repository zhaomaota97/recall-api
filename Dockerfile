FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --registry=https://registry.npmmirror.com
COPY index.mjs logto-flow.mjs ./
ENV NODE_ENV=production
EXPOSE 3000
CMD ["node", "index.mjs"]
