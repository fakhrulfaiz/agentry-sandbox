#!/usr/bin/python3
"""The live picture of one window, for live.mjs, or of a whole screen that the person may also use from elsewhere, for
screen.mjs. GNOME itself asks the person which window (the ScreenCast portal); the
picture comes through PipeWire and leaves here as VP8. The portal's session lives as long as this program does, so to end
this program is to end the capture.

In, on standard input: first one line of JSON ({"token": ...}), then "whole" (send a whole picture now) or "again" (say the
size again too). The end of the input ends the program.
Out: one letter, 4 bytes of length, the data. S: GNOME gave the window. V: the size. P: a picture (1 byte whole, 8 bytes
time in microseconds, the video). E: why there is no picture.

A whole screen: the first line is {"screen": true}, and GNOME asks at once, while the person is there. S then has its size, and
whether they allowed the mouse and keyboard too. Nothing is captured until "on", and no more after "off". "hands" and
"no hands" say when somebody controls it; then U: a person at this computer used it. A line of JSON is something to do:
["move", x, y], ["button", code, down], ["wheel", across, down], ["key", keysym, down].
"""
import ctypes
import json
import os
import struct
import sys
import threading
import time

import gi

gi.require_version('Gst', '1.0')
gi.require_version('GstVideo', '1.0')
from gi.repository import Gio, GLib, Gst, GstVideo  # noqa: E402

FPS = 12
LARGEST = 1920
BITRATE = 3_000_000
KEY_S = 2.0
BUS_NAME = 'org.freedesktop.portal.Desktop'
BUS_PATH = '/org/freedesktop/portal/desktop'
CAST = 'org.freedesktop.portal.ScreenCast'
REMOTE = 'org.freedesktop.portal.RemoteDesktop'
MONITOR = 1
WINDOW = 2
KEYBOARD_AND_MOUSE = 3
# A whole screen is for a person's own hands, so it has to follow them.
SCREEN_FPS = 24
SCREEN_BITRATE = 6_000_000
HANDS_MS = 100
SHIFT = 0xffe1
# GNOME notes what we sent a moment later.
OURS_S = 0.15

out = sys.stdout.buffer
writing = threading.Lock()
loop = GLib.MainLoop()


def send(kind, data=b''):
    with writing:
        try:
            out.write(kind + struct.pack('>I', len(data)) + data)
            out.flush()
        except OSError:
            os._exit(0)


def told(kind, **what):
    send(kind, json.dumps(what).encode())


class CropMeta(ctypes.Structure):
    """GstVideoCropMeta, which gi cannot read: GstMeta (flags and a pointer), then the place."""
    _fields_ = [('flags', ctypes.c_int), ('info', ctypes.c_void_p), ('x', ctypes.c_uint), ('y', ctypes.c_uint), ('width', ctypes.c_uint), ('height', ctypes.c_uint)]


def take_crop(buffer):
    """Where in the buffer the window is; None when it is all of it."""
    core = ctypes.CDLL('libgstreamer-1.0.so.0')
    api = ctypes.CDLL('libgstvideo-1.0.so.0').gst_video_crop_meta_api_get_type
    api.restype = ctypes.c_size_t
    core.gst_buffer_get_meta.restype = ctypes.c_void_p
    core.gst_buffer_get_meta.argtypes = [ctypes.c_void_p, ctypes.c_size_t]
    # The hash of a gi object of this kind is the address of the C one.
    at = core.gst_buffer_get_meta(hash(buffer), api())
    if not at:
        return None
    meta = CropMeta.from_address(at)
    return (meta.x, meta.y, meta.width, meta.height)


def window_in(buffer, info, stride, box):
    """The window in `box`: the rows and columns with solid pixels, so without the see-through shadow around it. GNOME 49
    also gives a picture as large as the screen with the window in a corner, and does not say where. A mouse pointer
    beside the window is too small to count."""
    if info.finfo.name not in ('BGRA', 'RGBA'):
        return box
    ok, mapped = buffer.map(Gst.MapFlags.READ)
    if not ok:
        return box
    data = mapped.data
    buffer.unmap(mapped)
    x, y, width, height = box

    def row(at):
        return data[at * stride + x * 4 + 3:at * stride + (x + width) * 4:4].count(255) > width // 4

    top = next((at for at in range(y, y + height) if row(at)), None)
    if top is None:
        return box
    bottom = next(at for at in range(y + height - 1, y - 1, -1) if row(at)) + 1

    def column(at):
        return data[top * stride + at * 4 + 3:bottom * stride:stride].count(255) > (bottom - top) // 4

    left = next((at for at in range(x, x + width) if column(at)), None)
    if left is None:
        return box
    right = next(at for at in range(x + width - 1, x - 1, -1) if column(at)) + 1
    return left, top, right - left, bottom - top


def end(why, refused=False):
    told(b'E', why=why, refused=refused)
    os._exit(0)


class Portal:
    def __init__(self):
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION)
        self.sender = self.bus.get_unique_name()[1:].replace('.', '_')
        self.count = 0

    def token(self):
        self.count += 1
        return f'agentry{os.getpid()}_{self.count}'

    def number(self, name):
        try:
            return self.bus.call_sync(BUS_NAME, BUS_PATH, 'org.freedesktop.DBus.Properties', 'Get', GLib.Variant('(ss)', (CAST, name)), None, 0, 5000, None).unpack()[0]
        except GLib.Error:
            return 0

    def ask(self, method, kind, args, options, then, interface=CAST):
        """One call that the portal answers later, through a request object."""
        token = self.token()
        path = f'{BUS_PATH}/request/{self.sender}/{token}'

        def answered(*call):
            self.bus.signal_unsubscribe(subscription)
            code, results = call[5].unpack()
            if code != 0:
                end('GNOME did not give it.', refused=True)
            then(results)

        def called(bus, result):
            try:
                bus.call_finish(result)
            except GLib.Error as error:
                end(f'GNOME refused: {error.message}')

        subscription = self.bus.signal_subscribe(BUS_NAME, 'org.freedesktop.portal.Request', 'Response', path, None, 0, answered)
        options = {**options, 'handle_token': GLib.Variant('s', token)}
        self.bus.call(BUS_NAME, BUS_PATH, interface, method, GLib.Variant(kind, (*args, options)), None, 0, -1, None, called)


class Capture:
    fps, bitrate = FPS, BITRATE

    def __init__(self, token):
        self.token = token
        self.portal = Portal()
        self.latest = None
        self.lock = threading.Lock()
        self.fresh = False
        self.again = False
        self.whole = True
        self.size = None
        self.shape = None
        self.key_at = 0.0
        self.original = (0, 0)

    def start(self):
        if not self.portal.number('version'):
            end('This desktop cannot give a picture of a window.')
        self.portal.ask('CreateSession', '(a{sv})', (), {'session_handle_token': GLib.Variant('s', self.portal.token())}, self.created)

    def created(self, results):
        self.session = results['session_handle']
        self.portal.bus.signal_subscribe(BUS_NAME, 'org.freedesktop.portal.Session', 'Closed', self.session, None, 0,
                                         lambda *_: end('The sharing was ended on this computer.', refused=True))
        options = {'types': GLib.Variant('u', WINDOW), 'multiple': GLib.Variant('b', False)}
        if self.portal.number('AvailableCursorModes') & 2:
            options['cursor_mode'] = GLib.Variant('u', 2)
        if self.portal.number('version') >= 4:
            options['persist_mode'] = GLib.Variant('u', 2)
            if self.token:
                options['restore_token'] = GLib.Variant('s', self.token)
        self.portal.ask('SelectSources', '(oa{sv})', (self.session,), options, self.selected)

    def selected(self, _results):
        self.portal.ask('Start', '(osa{sv})', (self.session, ''), {}, self.started)

    def started(self, results):
        streams = results.get('streams') or []
        if len(streams) != 1 or streams[0][1].get('source_type', WINDOW) != WINDOW:
            end('That was not one window.', refused=True)
        reply, files = self.portal.bus.call_with_unix_fd_list_sync(
            BUS_NAME, BUS_PATH, CAST, 'OpenPipeWireRemote', GLib.Variant('(oa{sv})', (self.session, {})), None, 0, 5000, None, None)
        fd = files.get(reply.unpack()[0])
        told(b'S', token=results.get('restore_token', ''))
        self.run(fd, streams[0][0])

    def run(self, fd, node):
        Gst.init(None)
        # `always-copy`: a picture is kept here while PipeWire goes on.
        self.source = Gst.parse_launch(f'pipewiresrc fd={fd} path={node} always-copy=true ! video/x-raw ! appsink name=raw max-buffers=1 drop=true sync=false emit-signals=true')
        self.video = Gst.parse_launch(
            'appsrc name=in is-live=true format=time ! videocrop name=cut ! videoscale ! videoconvert ! capsfilter name=size '
            f'! vp8enc deadline=1 cpu-used=8 lag-in-frames=0 threads=2 end-usage=cbr target-bitrate={self.bitrate} keyframe-max-dist=100000 '
            '! appsink name=out sync=false emit-signals=true')
        self.source.get_by_name('raw').connect('new-sample', self.taken)
        self.video.get_by_name('out').connect('new-sample', self.encoded)
        for pipeline in (self.source, self.video):
            bus = pipeline.get_bus()
            bus.add_signal_watch()
            bus.connect('message::error', lambda _bus, m: end(f'It ended: {m.parse_error()[0].message}'))
            bus.connect('message::eos', lambda *_: end('It is closed.'))
            pipeline.set_state(Gst.State.PLAYING)
        self.ticking = GLib.timeout_add(int(1000 / self.fps), self.tick)

    def taken(self, sink):
        sample = sink.emit('pull-sample')
        with self.lock:
            self.latest = sample
            self.fresh = True
        return Gst.FlowReturn.OK

    def tick(self):
        now = time.monotonic()
        with self.lock:
            if self.latest is None or not (self.fresh or self.whole):
                return True
            sample = self.latest
            self.fresh = False
        buffer = sample.get_buffer().copy()
        info = GstVideo.VideoInfo.new_from_caps(sample.get_caps())
        # Mutter's picture of a window is in a corner of a larger one; this says where.
        box = take_crop(buffer) or (0, 0, info.width, info.height)
        meta = GstVideo.buffer_get_video_meta(buffer)
        x, y, width, height = self.place(buffer, info, meta.stride[0] if meta else info.stride[0], box)
        if width < 2 or height < 2:
            return True
        shape = (info.width, info.height, x, y, width, height, sample.get_caps().to_string())
        if shape != self.shape:
            self.shape = shape
            if os.environ.get('CAPTURE_SHAPE'):
                print(shape, file=sys.stderr, flush=True)
            self.original = (width, height)
            scale = min(1.0, LARGEST / max(width, height))
            size = (max(2, int(width * scale)) & ~1, max(2, int(height * scale)) & ~1)
            cut = self.video.get_by_name('cut')
            for name, value in (('left', x), ('top', y), ('right', info.width - x - width), ('bottom', info.height - y - height)):
                cut.set_property(name, max(0, value))
            self.video.get_by_name('size').set_property('caps', Gst.Caps.from_string(f'video/x-raw,format=I420,width={size[0]},height={size[1]},pixel-aspect-ratio=1/1'))
            self.video.get_by_name('in').set_property('caps', sample.get_caps())
            self.whole = True
        if self.whole or now - self.key_at >= KEY_S:
            self.whole = False
            self.key_at = now
            pad = self.video.get_by_name('cut').get_static_pad('sink')
            pad.send_event(GstVideo.video_event_new_downstream_force_key_unit(Gst.CLOCK_TIME_NONE, Gst.CLOCK_TIME_NONE, Gst.CLOCK_TIME_NONE, True, 0))
        buffer.pts = buffer.dts = int(now * Gst.SECOND)
        self.video.get_by_name('in').emit('push-buffer', buffer)
        return True

    def place(self, *picture):
        return window_in(*picture)

    def encoded(self, sink):
        sample = sink.emit('pull-sample')
        caps = sample.get_caps().get_structure(0)
        size = (caps.get_value('width'), caps.get_value('height'))
        buffer = sample.get_buffer()
        whole = not buffer.has_flags(Gst.BufferFlags.DELTA_UNIT)
        if whole and (size != self.size or self.again):
            self.size, self.again = size, False
            told(b'V', codec='vp8', width=size[0], height=size[1], original=self.original)
        if self.size:
            send(b'P', struct.pack('>Bd', 1 if whole else 0, buffer.pts / 1000) + buffer.extract_dup(0, buffer.get_size()))
        return Gst.FlowReturn.OK

    def heard(self, line):
        if line == 'again':
            self.again = True
        if line in ('again', 'whole'):
            self.whole = True


class Screen(Capture):
    """A whole screen, and the mouse and keyboard with it when the person allows that in the same question."""
    fps, bitrate = SCREEN_FPS, SCREEN_BITRATE

    def __init__(self):
        super().__init__('')
        self.source = self.video = self.node = self.cookie = None
        self.watched = self.held = self.hands = False
        self.sent = 0.0

    def start(self):
        if not self.portal.number('version'):
            end('This desktop cannot give a picture of the screen.')
        bus = self.portal.bus
        bus.signal_subscribe('org.gnome.ScreenSaver', 'org.gnome.ScreenSaver', 'ActiveChanged', None, None, 0,
                             lambda *call: end('The screen is locked.') if call[5].unpack()[0] else None)
        self.portal.ask('CreateSession', '(a{sv})', (), {'session_handle_token': GLib.Variant('s', self.portal.token())}, self.created, REMOTE)

    def created(self, results):
        self.session = results['session_handle']
        self.portal.bus.signal_subscribe(BUS_NAME, 'org.freedesktop.portal.Session', 'Closed', self.session, None, 0,
                                         lambda *_: end('It was ended in GNOME.', refused=True))
        self.portal.ask('SelectDevices', '(oa{sv})', (self.session,), {'types': GLib.Variant('u', KEYBOARD_AND_MOUSE)}, self.chosen, REMOTE)

    def chosen(self, _results):
        options = {'types': GLib.Variant('u', MONITOR), 'multiple': GLib.Variant('b', False)}
        if self.portal.number('AvailableCursorModes') & 2:
            options['cursor_mode'] = GLib.Variant('u', 2)
        self.portal.ask('SelectSources', '(oa{sv})', (self.session,), options, self.selected)

    def selected(self, _results):
        self.portal.ask('Start', '(osa{sv})', (self.session, ''), {}, self.started, REMOTE)

    def started(self, results):
        streams = results.get('streams') or []
        if len(streams) != 1 or streams[0][1].get('source_type', MONITOR) != MONITOR:
            end('That was not one screen.', refused=True)
        self.node = streams[0][0]
        width, height = streams[0][1].get('size', (0, 0))
        if width < 1 or height < 1:
            end('GNOME did not say how large the screen is.')
        self.hands = results.get('devices', 0) & KEYBOARD_AND_MOUSE == KEYBOARD_AND_MOUSE
        told(b'S', width=width, height=height, hands=self.hands)

    def place(self, _buffer, _info, _stride, box):
        return box

    def awake(self, method, args, then=lambda _: None):
        """Nobody touches a computer that is watched from elsewhere, so GNOME would turn the screen off, and lock."""
        def answered(bus, result):
            try:
                then(bus.call_finish(result))
            except GLib.Error:
                pass

        self.portal.bus.call('org.gnome.SessionManager', '/org/gnome/SessionManager', 'org.gnome.SessionManager', method, args, None, 0, 5000, None, answered)

    def on(self):
        if self.watched or self.node is None:
            return
        self.watched = True
        self.latest, self.shape, self.size, self.fresh, self.whole = None, None, None, False, True
        reply, files = self.portal.bus.call_with_unix_fd_list_sync(
            BUS_NAME, BUS_PATH, CAST, 'OpenPipeWireRemote', GLib.Variant('(oa{sv})', (self.session, {})), None, 0, 5000, None, None)
        self.run(files.get(reply.unpack()[0]), self.node)

        def kept(answer):
            self.cookie = answer.unpack()[0]
            if not self.watched:
                self.let_sleep()

        self.awake('Inhibit', GLib.Variant('(susu)', ('Agentry Link', 0, 'Somebody watches this screen', 8)), kept)

    def let_sleep(self):
        if self.cookie is not None:
            self.awake('Uninhibit', GLib.Variant('(u)', (self.cookie,)))
        self.cookie = None

    def off(self):
        if not self.watched:
            return
        self.watched = False
        self.let_sleep()
        GLib.source_remove(self.ticking)
        for pipeline in (self.source, self.video):
            pipeline.get_bus().remove_signal_watch()
            pipeline.set_state(Gst.State.NULL)

    def notify(self, method, kind, *args):
        self.sent = time.monotonic()
        self.portal.bus.call(BUS_NAME, BUS_PATH, REMOTE, f'Notify{method}', GLib.Variant(f'(oa{{sv}}{kind})', (self.session, {}, *args)), None, 0, 2000, None, None)

    def do(self, what, *args):
        if not (self.hands and self.held):
            return
        if what == 'move':
            self.notify('PointerMotionAbsolute', 'udd', self.node, float(args[0]), float(args[1]))
        elif what == 'button':
            self.notify('PointerButton', 'iu', int(args[0]), 1 if args[1] else 0)
        elif what == 'wheel':
            for axis, steps in ((1, args[0]), (0, args[1])):
                if steps:
                    self.notify('PointerAxisDiscrete', 'ui', axis, int(steps))
        elif what == 'key':
            self.notify('KeyboardKeysym', 'iu', int(args[0]), 1 if args[1] else 0)

    def look(self):
        """GNOME counts the time since the last key or movement, also of one that we sent."""
        def answered(bus, result):
            try:
                idle = bus.call_finish(result).unpack()[0] / 1000
            except GLib.Error:
                return
            if self.held and time.monotonic() - idle > self.sent + OURS_S:
                self.sent = time.monotonic()
                told(b'U')

        if self.held:
            self.portal.bus.call('org.gnome.Mutter.IdleMonitor', '/org/gnome/Mutter/IdleMonitor/Core', 'org.gnome.Mutter.IdleMonitor', 'GetIdletime',
                                 None, None, 0, 1000, None, answered)
        return self.held

    def heard(self, line):
        if line.startswith('['):
            self.do(*json.loads(line))
        elif line == 'on':
            self.on()
        elif line == 'off':
            self.off()
        elif line == 'hands' and not self.held:
            self.held, self.sent = True, time.monotonic()
            # A computer without a keyboard gets one with the first key, and programs miss that key. Shift alone does nothing.
            self.do('key', SHIFT, True)
            self.do('key', SHIFT, False)
            GLib.timeout_add(HANDS_MS, self.look)
        elif line == 'no hands':
            self.held = False
        else:
            super().heard(line)


def main():
    # It ends with the program that started it, however that ends.
    ctypes.CDLL(None).prctl(1, 9)
    first = sys.stdin.readline()
    if not first:
        return
    asked = json.loads(first)
    capture = Screen() if asked.get('screen') is True else Capture(str(asked.get('token', '')))

    def listen():
        for line in sys.stdin:
            GLib.idle_add(capture.heard, line.strip())
        os._exit(0)

    threading.Thread(target=listen, daemon=True).start()
    capture.start()
    loop.run()


main()
