FROM node:22-slim

# ffmpeg is required for the transcription fallback (audio extraction).
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev

COPY src ./src

ENV PORT=7700
EXPOSE 7700

# Set BASE_URL at runtime to your public HTTPS URL, e.g.
#   docker run -e BASE_URL=https://subs.example.com -p 7700:7700 hebrew-subs
CMD ["node", "src/server.js"]
