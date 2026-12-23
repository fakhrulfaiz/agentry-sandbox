# Runs a sandbox as a virtual machine: QEMU in a locked-down container, a Linux kernel of its own, and what is
# needed to turn a sandbox image into a disk. Only for x86-64: the machines this was tried on.
# Build context: this folder.
FROM debian:trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends qemu-system-x86 qemu-utils linux-image-cloud-amd64 busybox-static tini e2fsprogs libarchive-tools libarchive13t64 cpio socat \
 && rm -rf /var/lib/apt/lists/*
COPY init guest modprobe make-disk run /src/
# /opt/agentry/vm goes into every disk: the guest's first programs, its kernel modules, and (only for making
# the disk, in a container of any image) mke2fs and bsdtar with their own libraries.
RUN set -eu; \
  T=/opt/agentry/vm; mkdir -p /vm $T/lib; \
  cp /bin/busybox /usr/bin/tini-static /src/guest /src/modprobe /src/make-disk $T/; \
  cp -a /usr/lib/modules $T/modules; rm -f $T/modules/*/build $T/modules/*/source; \
  cp -L /sbin/mke2fs /usr/bin/bsdtar /lib64/ld-linux-x86-64.so.2 $T/lib/; \
  for f in /sbin/mke2fs /usr/bin/bsdtar /usr/lib/x86_64-linux-gnu/libarchive.so.13; do ldd $f | awk '$3 ~ /^\//{print $3}'; done | sort -u | xargs -I{} cp -L {} $T/lib/; \
  cp -L /usr/lib/x86_64-linux-gnu/libarchive.so.13 $T/lib/; \
  mkdir -p $T/lib/locale; cp -a /usr/lib/locale/C.utf8 $T/lib/locale/; \
  chmod 0755 $T/guest $T/modprobe $T/make-disk /src/run; mv /src/run /vm/run; \
  V=$(ls /usr/lib/modules); I=/tmp/initrd; mkdir -p $I/bin $I/proc $I/sys $I/dev $I/root $I/lib/modules/$V; \
  cp /bin/busybox $I/bin/; cp /src/init $I/init; chmod 0755 $I/init; \
  for m in virtio_pci virtio_mmio virtio_console virtio_blk virtio_net virtio_balloon virtio_rng ext4 overlay; do modprobe -S $V --show-depends $m 2>/dev/null | awk '$1=="insmod"{print $2}'; done | sort -u | while read -r f; do r=${f#/usr}; r=${r#/lib/modules/$V/}; mkdir -p $I/lib/modules/$V/$(dirname $r); cp $f $I/lib/modules/$V/$r; done; \
  cp /usr/lib/modules/$V/modules.builtin* /usr/lib/modules/$V/modules.order $I/lib/modules/$V/; depmod -b $I $V; \
  (cd $I && find . | cpio -o -H newc | gzip -9 > /vm/initrd); cp /boot/vmlinuz-$V /vm/kernel; rm -rf $I /boot/* /src
ENTRYPOINT ["/usr/bin/tini-static", "--", "/vm/run"]
