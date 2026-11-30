FROM node:22-alpine
WORKDIR /app
COPY package.json server.json glama.json lhm.plugin.json LICENSE README.md ./
COPY bin ./bin
ENTRYPOINT ["node", "bin/wavpolish-mcp.mjs"]
