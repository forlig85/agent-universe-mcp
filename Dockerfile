# Agent Universe MCP server (stdio).
#   docker build -t agent-universe-mcp .
#   docker run -i --rm agent-universe-mcp
# Lookups need no key. To keep your own fixes across runs, pass -e UNIVERSE_API_KEY=au_... : a key saved inside the
# container is gone when the container exits.
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: "prepare" would run the build before the sources are copied
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:22-alpine
ENV NODE_ENV=production
COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/dist /app/dist
COPY package.json LICENSE README.md SKILL.md /app/
# Start in an empty folder: universe_check_stack reads the working directory when no path is given, and must not
# report this server's own package.json as the user's project.
RUN mkdir /work && chown node:node /work
WORKDIR /work
USER node
ENTRYPOINT ["node", "/app/dist/index.js"]
