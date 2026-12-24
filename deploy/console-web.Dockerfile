# syntax=docker/dockerfile:1
ARG CONSOLE_NODE_IMAGE=node:24-alpine
FROM ${CONSOLE_NODE_IMAGE}

WORKDIR /app
ENV NODE_ENV=production
ENV CONSOLE_WEB_PORT=11003

# The Web runtime uses only Node built-ins and never invokes npm or npx.
RUN rm -rf /usr/local/lib/node_modules/npm \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx

COPY --chown=node:node console-web/server.mjs console-web/auth-error.mjs console-web/port.config.mjs ./console-web/
COPY --chown=node:node console-web/public/ ./console-web/public/
COPY --chown=node:node scripts/check-console-smoke.mjs ./scripts/check-console-smoke.mjs

USER node
EXPOSE 11003
CMD ["node", "--input-type=module", "-e", "import { createConsoleWebServer } from './console-web/server.mjs'; createConsoleWebServer().listen(11003, '0.0.0.0');"]
