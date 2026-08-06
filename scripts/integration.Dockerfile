# The VSCode integration suite, headless.
#
# Node 20 to match the repository's engine constraint, plus the X and GTK libraries a real Electron
# build links against — VSCode will not start without them, and the failure it gives is a bare
# "error while loading shared libraries" rather than anything about the tests.
FROM node:20-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      xvfb \
      xauth \
      libasound2 \
      libatk-bridge2.0-0 \
      libatk1.0-0 \
      libcups2 \
      libdbus-1-3 \
      libdrm2 \
      libgbm1 \
      libgtk-3-0 \
      libnspr4 \
      libnss3 \
      libx11-xcb1 \
      libxcomposite1 \
      libxdamage1 \
      libxfixes3 \
      libxkbcommon0 \
      libxkbfile1 \
      libxrandr2 \
      libsecret-1-0 \
      git \
  && rm -rf /var/lib/apt/lists/*

RUN corepack enable
