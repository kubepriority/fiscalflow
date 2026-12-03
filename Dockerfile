FROM node:24-alpine
ENV NODE_ENV=production TZ=America/Sao_Paulo PORT=3000 DATA_DIR=/data
RUN apk add --no-cache tzdata openssl
WORKDIR /app
COPY package.json server.js nfse.js danfse.js danfse-logo.js qr.js serpro.js esocial.js pdftext.js ./
COPY public ./public
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3000
HEALTHCHECK CMD wget -qO- http://localhost:3000/health || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "server.js"]
