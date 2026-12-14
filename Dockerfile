FROM node:22-slim
ENV TZ=Asia/Shanghai
ENV PORT=8591
ENV NW_HOST=0.0.0.0
WORKDIR /app
COPY package.json server.js ./
COPY lib ./lib
COPY public ./public
EXPOSE 8591
VOLUME ["/app/data"]
USER node
CMD ["node", "server.js"]
