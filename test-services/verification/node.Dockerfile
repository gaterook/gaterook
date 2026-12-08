ARG NODE_VERSION
FROM node:${NODE_VERSION}-alpine AS dependencies
WORKDIR /src
COPY package.json package-lock.json ./
COPY ui/package.json ui/package.json
COPY desktop/package.json desktop/package.json
COPY bridge/package.json bridge/package.json
RUN npm install --global "$(node -p 'require("./package.json").packageManager')" \
    && npm ci --ignore-scripts --cache=/opt/gaterook-npm-cache \
    && rm -rf /opt/gaterook-npm-cache/_logs
FROM node:${NODE_VERSION}-alpine
COPY --from=dependencies /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
COPY --from=dependencies /opt/gaterook-npm-cache /opt/gaterook-npm-cache
