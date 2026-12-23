# The egress proxy for sandboxes whose template says "only these sites": an HTTP proxy (CONNECT and plain
# HTTP) that checks each requested host against the sandbox's list and logs what it saw. No dependencies:
# Node runs the TypeScript files as they are. Only the node binary is kept from the Node image (no npm, no yarn).
# Build context: this folder.
FROM node:24-alpine AS node

FROM alpine:3
# iptables is for the firewall helper, which the service starts from this same image with a shell instead of the proxy.
RUN apk add --no-cache libstdc++ iptables
COPY --from=node /usr/local/bin/node /usr/local/bin/node
RUN mkdir -p /run/egress
WORKDIR /app
COPY policy.ts proxy.ts ./
ENV EGRESS_DIR=/run/egress EGRESS_PORT=3128
EXPOSE 3128
ENTRYPOINT ["/usr/local/bin/node", "/app/proxy.ts"]
