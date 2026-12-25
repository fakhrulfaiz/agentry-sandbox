# The desktop sandbox image: the standard image plus Chromium (what the browser
# image adds, without Playwright's headless shell) and a virtual screen. TigerVNC's
# Xvnc serves display :99 (1280x800x24) and real VNC on a Unix socket only (no TCP
# port); websockify 6080 turns that into a WebSocket for the port relay. Also the
# openbox window manager, a tint2 taskbar (Browser, Terminal, Files, Text editor),
# a persistent browser (profile ~/.config/agentry-chromium, DevTools on
# 127.0.0.1:9222; the bundled Chromium, or Chrome, Edge or Brave when the desktop chose it
# and the admin allows it: Chrome is baked in on amd64, Edge and Brave are installed on that
# desktop at first start; Firefox as an optional extra app the same way),
# a small screen server on port 6081 (GET /screen.png,
# /screen.json, /stream.mjpg live, GET/POST /control and POST /input for a person
# taking control) and desktop-mcp, a stdio MCP server an agent uses to see and
# act on the screen.
#
# envd is the container's entrypoint (the service injects it), so nothing here
# starts by itself. Agentry Sandbox runs /etc/agentry/on-start on every start
# of a sandbox (see src/places/bootstrap.ts), which brings the desktop up again
# after the sandbox was stopped and started.
FROM ghcr.io/fakhrulfaiz/agentry-sandbox:1

ARG NODE_VERSION=24.21.0
ARG PNPM_VERSION=11.28.5
ARG PLAYWRIGHT_MCP_VERSION=0.0.80

ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright DISPLAY=:99

# Same pinned Playwright MCP and shared read-only /opt/ms-playwright as the browser image (the API's
# browser bridge expects these paths); only the headless shell is left out (--no-shell).
RUN npm install -g "@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}" \
 && node "$(npm root -g)/@playwright/mcp/node_modules/playwright-core/cli.js" install --with-deps --no-shell chromium \
 && rm -rf /var/lib/apt/lists/* /root/.npm \
 && chmod -R a+rX /opt/ms-playwright \
 && playwright-mcp --version

RUN apt-get update \
 && apt-get install -y --no-install-recommends tigervnc-standalone-server openbox imagemagick x11-utils xdotool fonts-dejavu-core \
      ffmpeg tint2 xfce4-terminal pcmanfm mousepad adwaita-icon-theme websockify \
      dbus at-spi2-core libatk-adaptor libgail-common \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /tmp/.X11-unix /etc/agentry /usr/local/lib/agentry \
 && chmod 1777 /tmp/.X11-unix \
 && printf 'DISPLAY=:99\n' >> /etc/environment \
 && printf 'export DISPLAY=:99\n' > /etc/profile.d/agentry-display.sh \
 && printf '\nexport DISPLAY=:99\n' >> /home/agent/.bashrc \
 && chown agent:agent /home/agent/.bashrc

# The CUA driver (MIT, https://github.com/trycua/cua): reads the names of buttons and fields in apps. One fixed version, checked.
ARG CUA_DRIVER_VERSION=0.85.0
RUN set -e; \
    case "$(dpkg --print-architecture)" in \
      amd64) arch=x86_64; sha=c4923535c44a171b6e688c4bcbda0ab104b928470b47de81828d83fd114b3880 ;; \
      arm64) arch=arm64; sha=1f2a4c2338b13534322f272e9e0a94f5efec5d5d10f358046a6947168e9eb54a ;; \
    esac; \
    release="cua-driver-rs-v${CUA_DRIVER_VERSION}"; dir=/usr/local/lib/agentry/driver; mkdir -p "$dir"; \
    curl -fsSL --retry 3 -o /tmp/driver.tgz "https://github.com/trycua/cua/releases/download/${release}/cua-driver-rs-${CUA_DRIVER_VERSION}-linux-${arch}-cli.tar.gz"; \
    echo "$sha  /tmp/driver.tgz" | sha256sum -c --quiet; \
    tar xzf /tmp/driver.tgz -C "$dir" --no-same-owner cua-driver LICENSE THIRD_PARTY_NOTICES.md; rm /tmp/driver.tgz; \
    "$dir/cua-driver" --version

# The file manager as a list: only there it tells where each file is, so that an agent can click one by its name.
RUN sed -i 's/^view_mode=.*/view_mode=list/' /etc/xdg/pcmanfm/default/pcmanfm.conf && grep -q '^view_mode=list' /etc/xdg/pcmanfm/default/pcmanfm.conf

# Google Chrome, the desktops' default browser, baked in on amd64 so its first launch downloads nothing (arm64 has no
# Chrome build; Edge, Brave and Firefox still install on demand). chromium-agentry uses it when present.
RUN if [ "$(dpkg --print-architecture)" = amd64 ]; then \
      curl -fsSL -o /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
   && apt-get update && apt-get install -y --no-install-recommends /tmp/chrome.deb \
   && rm -f /tmp/chrome.deb && rm -rf /var/lib/apt/lists/* \
   && google-chrome-stable --version; \
    fi

COPY screen-server.mjs /usr/local/lib/agentry/screen-server.mjs
COPY desktop-mcp.mjs secret-typing.mjs recording.mjs apps.mjs looks.mjs /usr/local/lib/agentry/
COPY tint2rc /usr/local/lib/agentry/tint2rc
COPY chromium-agentry firefox-agentry chromium-keep vnc-keep /usr/local/bin/
COPY agentry-browser.desktop agentry-firefox.desktop /usr/local/share/applications/
COPY on-start.sh /etc/agentry/on-start
# Normal windows open maximised and without a frame; the taskbar is left alone.
COPY openbox-rc.xml /home/agent/.config/openbox/rc.xml
RUN chmod 0755 /etc/agentry/on-start /usr/local/bin/chromium-agentry /usr/local/bin/firefox-agentry /usr/local/bin/chromium-keep /usr/local/bin/vnc-keep \
 && chmod 0644 /usr/local/lib/agentry/*.mjs /usr/local/lib/agentry/tint2rc /usr/local/share/applications/*.desktop \
 && chown -R agent:agent /home/agent/.config

# Repeat the standard labels so the Providers page lists this image's software.
LABEL org.agentry.runtimes="{\"node\":\"${NODE_VERSION}\",\"pnpm\":\"${PNPM_VERSION}\",\"python\":\"3.11\"}" \
      org.agentry.python-packages="numpy pandas python-dateutil python-docx python-pptx openpyxl Pillow lxml XlsxWriter" \
      org.agentry.tools="git curl jq build-essential sudo chromium playwright-mcp tigervnc-standalone-server openbox imagemagick xdotool ffmpeg tint2 xfce4-terminal pcmanfm mousepad websockify cua-driver"
