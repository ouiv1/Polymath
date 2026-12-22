FROM node:26-alpine

WORKDIR /usr/src/app

ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts
RUN mkdir -p logs && chown node:node logs

COPY src ./src
COPY lavalink ./lavalink

USER node

EXPOSE 3000

CMD ["npm", "start"]
