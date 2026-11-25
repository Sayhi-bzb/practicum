FROM docker.io/library/node:24.21.0-bookworm-slim AS pi

ARG PI_VERSION=1.0.0
RUN apt-get update \
    && apt-get install -y --no-install-recommends bash ca-certificates git ripgrep \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g --ignore-scripts "@earendil-works/pi-coding-agent@${PI_VERSION}" \
    && mkdir -p /work/task /work/shared /work/sessions

WORKDIR /work/task
ENV HOME=/tmp \
    PI_CODING_AGENT_DIR=/tmp/agent-training-lab-pi
ENTRYPOINT ["pi"]

FROM pi AS relay

WORKDIR /work/relay/reading-lab
COPY relay/ /work/relay/
RUN npm ci --ignore-scripts \
    && mkdir -p content /work/article /work/sessions \
    && ln -s /work/relay/reading-lab/bin/relay.mjs /usr/local/bin/relay \
    && printf '%s\n' '{"workspace":"/work/article"}' > /work/relay-config.json

ENV RELAY_CONFIG_FILE=/work/relay-config.json \
    RELAY_SESSION_ROOT=/work/relay/reading-lab
