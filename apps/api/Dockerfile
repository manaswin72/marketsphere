FROM node:22-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY src ./src
COPY migrations ./migrations
COPY openapi.json ./openapi.json
RUN mkdir -p uploads
EXPOSE 4000
CMD ["npm", "start"]
