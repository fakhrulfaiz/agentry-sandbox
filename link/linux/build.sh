#!/usr/bin/env bash
# Makes dist/agentry-link-<version>-1.x86_64.rpm. Needs Node 24 and Docker (a Fedora container packs it).
set -euo pipefail
cd "$(dirname "$0")"
VERSION=$(node -p 'require("./package.json").version')
# The CUA driver (MIT, https://github.com/trycua/cua): one fixed version, checked. The same version as in ../scripts/driver.mjs.
DRIVER=0.85.0
SHA=7fd27976b23f5986e9471a4536b68afa52cce120eb6eb179e5bfd31e5526e1ac
RELEASE=cua-driver-rs-v$DRIVER
FILE=cua-driver-rs-$DRIVER-linux-x86_64-binary.tar.gz
mkdir -p dist/cache
[ -f "dist/cache/$FILE" ] || curl -fsSL "https://github.com/trycua/cua/releases/download/$RELEASE/$FILE" -o "dist/cache/$FILE"
if ! echo "$SHA  dist/cache/$FILE" | sha256sum -c --quiet; then rm -f "dist/cache/$FILE"; echo "The download is not the CUA driver $DRIVER that was checked." >&2; exit 1; fi
[ -f dist/cache/LICENSE.md ] || curl -fsSL "https://raw.githubusercontent.com/trycua/cua/$RELEASE/LICENSE.md" -o dist/cache/LICENSE.md

APP=dist/root/usr/lib/agentry-link
rm -rf dist/root; mkdir -p "$APP/linux" "$APP/driver" dist/root/usr/bin
cp ../{acting,address,apps,connection,control,displays,driver,keep,quiet,sealed,shares,watching}.mjs "$APP/"
cp ./{main,allowed,desktop,limited,live,parts,picture,programs,screen,side,stop-key}.mjs capture.py package.json package-lock.json "$APP/linux/"
(cd "$APP/linux" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund >/dev/null)
tar xzf "dist/cache/$FILE" -C "$APP/driver" cua-driver cua-cursor-theme wayland-helper
cp dist/cache/LICENSE.md "$APP/driver/"
printf '#!/bin/sh\nexec /usr/bin/node /usr/lib/agentry-link/linux/main.mjs "$@"\n' > dist/root/usr/bin/agentry-link
chmod -R u+rwX,go+rX,go-w dist/root; chmod 755 dist/root/usr/bin/agentry-link "$APP"/driver/cua-*

cat > dist/agentry-link.spec <<SPEC
Name: agentry-link
Version: $VERSION
Release: 1
Summary: Lets agents use windows you choose on this computer
License: MIT
URL: https://github.com/fakhrulfaiz/agentry-sandbox
AutoReqProv: no
Requires: nodejs >= 22, glib2, python3, python3-gobject, gstreamer1, gstreamer1-plugins-base, gstreamer1-plugins-good, pipewire-gstreamer, xdg-desktop-portal-gnome
%define debug_package %{nil}
%define __os_install_post %{nil}
%description
Runs in a terminal. You pick the windows; your Agentry Sandbox passes on what agents do in them.
%install
cp -a /build/root/. %{buildroot}/
%files
%defattr(-,root,root)
/usr/bin/agentry-link
/usr/lib/agentry-link
SPEC
docker run --rm --memory 1500m -v "$PWD/dist":/build fedora:43 bash -c "dnf -y -q install rpm-build >/dev/null 2>&1 && rpmbuild -bb --quiet --define '_rpmdir /build' --define '_rpmfilename %%{NAME}-%%{VERSION}-%%{RELEASE}.%%{ARCH}.rpm' /build/agentry-link.spec && chown $(id -u):$(id -g) /build/*.rpm"
ls -la dist/*.rpm
