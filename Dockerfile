FROM node:24-bookworm-slim
WORKDIR /app
RUN npm install --global pnpm@10.32.1
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY src ./src
COPY static ./static
COPY svelte.config.js tsconfig.json vite.config.ts ./
RUN pnpm run build
USER node
EXPOSE 3000
CMD ["node", "build/index.js"]
