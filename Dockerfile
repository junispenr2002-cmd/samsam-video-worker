# The playwright image already contains Chromium; its tag must match the "playwright" version in package.json.
FROM mcr.microsoft.com/playwright:v1.49.1-noble
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg fonts-liberation fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.js ./
ENV NODE_ENV=production
EXPOSE 10000
CMD ["node", "server.js"]
