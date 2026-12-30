"""Host USB receiver flashing, using fake serial devices and no esptool process."""
import hashlib
import io
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
import serial
from serial.tools import list_ports


@pytest.fixture
def bridge(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / 'tcp_serial_bridge'))
    import flash_server
    return flash_server


def port(name, location, rom=False):
    return SimpleNamespace(device=name, location=location, description='S2', vid=0x303a,
                           pid=0x0002 if rom else 0x80c2, serial_number='usb-' + location)


def setup(bridge, monkeypatch, full=False):
    bus = [port('COM3', '1-1'), port('COM4', '1-2', full), port('COM5', '1-3', True)]
    monkeypatch.setattr(list_ports, 'comports', lambda: bus)
    callbacks = bridge.BridgeIO(Mock(), Mock(), lambda: 'COM3', reserve_receiver=Mock())
    state = bridge.FlashServerState(callbacks)
    p = state.receiver_ports()[1]
    expected = {'role': 'receiver_usb', 'product': 'omni', 'version': 49, 'job_id': 'request',
                'port': p['device'], 'token': p['token']}
    if full:
        expected['identity'] = {'node': 21, 'ident': 'RX21', 'board': 11}
    mode = 'full' if full else 'app'
    offsets = list(bridge.FULL_FLASH_OFFSETS) if full else ['0x10000', '0xe000']
    files = {o: 'fixture.bin' for o in offsets}
    expected['digests'] = dict.fromkeys(offsets, 'b' * 64)
    bridge.receiver_flash.validate(mode, expected, files)
    ok, _, job = state.submit(mode, files, {}, receiver=expected)
    assert ok
    monkeypatch.setattr(job._abort_event, 'wait', lambda _: False)
    return state, bus, job


def serial_script(monkeypatch, *responses, on_touch=None):
    replies = iter(responses)
    writes = []

    class Serial:
        def __init__(self, name, *args, **kwargs):
            assert name in ('COM4', 'COM7')
            if kwargs.get('baudrate') == 1200:
                on_touch()
        def __enter__(self):
            return self
        def __exit__(self, *args):
            pass
        def reset_input_buffer(self):
            pass
        def write(self, line):
            writes.append(line.strip())
        def readline(self, _):
            return next(replies)

    monkeypatch.setattr(serial, 'Serial', Serial)
    return writes


READY = b'NODE_ID=21 IDENT=RX21 BOARD_VERSION=11 RADIO=sx1280 FW=49 KEYFP=none\r\n'
BLANK = b'NODE_ID=0 IDENT= BOARD_VERSION=10 RADIO=nrf24 FW=49 KEYFP=none\r\n'


@pytest.mark.parametrize("native_reset", [True, False])
def test_update_follows_only_same_physical_socket_and_preserves_identity(bridge, monkeypatch, native_reset):
    state, bus, job = setup(bridge, monkeypatch)

    def reset():
        bus[1] = port('COM6', '1-2:1.0', True)

    if not native_reset:
        monkeypatch.setattr(bridge.receiver_flash, '_enter_bootloader', lambda *_: None)
    writes = serial_script(monkeypatch, READY.replace(b'FW=49', b'FW=48'), READY, on_touch=reset)
    calls = []

    def spawn(job, name, before):
        calls.append((name, before))
        if name == 'COM4':
            reset()
        else:
            bus[1] = port('COM7', '1-2')
        return SimpleNamespace(stdout=io.BytesIO(), wait=lambda: int(name == 'COM4'))

    monkeypatch.setattr(bridge, '_spawn_esptool', spawn)
    assert not state.submit('app', {}, {})[0]
    assert not state.start_monitor('COM4', 115200)[0]
    bridge._run_job(job, state)
    assert job.phase == 'done' and job.identity['ident'] == 'RX21'
    assert writes == [b'GETID', b'GETID']
    assert calls == ([] if native_reset else [('COM4', 'default_reset')]) + [('COM6', 'no_reset')]
    assert job.port == 'COM7'
    state.bridge_io.pause_serial.assert_not_called()
    state.bridge_io.resume_serial.assert_not_called()
    state.bridge_io.reserve_receiver.assert_called_with(False)


def fake_clock(bridge, monkeypatch, job, on_tick=lambda now: None):
    """Advance time only when the job waits, so long timeouts run instantly."""
    now = [0.0]

    def wait(seconds):
        now[0] += seconds
        on_tick(now[0])
        return False

    monkeypatch.setattr(bridge.receiver_flash, 'time', SimpleNamespace(monotonic=lambda: now[0]))
    monkeypatch.setattr(job._abort_event, 'wait', wait)
    return now


def without_location(name, rom=False):
    p = port(name, '', rom)
    p.location = None
    return p


@pytest.mark.parametrize('rom_after', [0.5, 20])
@pytest.mark.parametrize('located', [True, False])
@pytest.mark.parametrize('full', [False, True])
def test_windows_bootloader_gets_a_new_com_number(bridge, monkeypatch, located, rom_after, full):
    """BHAR-27: COM4 vanishes on reset and ROM returns late, or with no USB location."""
    state, bus, job = setup(bridge, monkeypatch, full)
    make = (lambda name, rom=False: port(name, '1-2', rom)) if located else without_location
    bus[1] = make('COM4')
    job.receiver['token'] = state.receiver_ports()[1]['token']
    touched = []

    def tick(now):
        if touched and len(bus) == 2 and now >= rom_after:
            bus.append(make('COM6', True))

    now = fake_clock(bridge, monkeypatch, job, tick)

    def reset():
        touched.append(now[0])
        del bus[1]

    after = (BLANK, b'OK SETID', READY) if full else (READY,)
    writes = serial_script(monkeypatch, READY.replace(b'FW=49', b'FW=48'), *after, on_touch=reset)
    calls = []

    def spawn(job, name, before):
        calls.append((name, before))
        bus[-1] = make('COM7')
        return SimpleNamespace(stdout=io.BytesIO(), wait=lambda: 0)

    monkeypatch.setattr(bridge, '_spawn_esptool', spawn)
    bridge._run_job(job, state)
    assert (job.phase, job.error) == ('done', None)
    assert calls == [('COM6', 'no_reset')] and job.port == 'COM7'
    assert (b'SETID 21 RX21 11' in writes) == full
    log = '\n'.join(job.snapshot()['log_tail'])
    assert 'Firmware port COM4 disappeared' in log and 'Firmware on COM7' in log
    elapsed = rom_after if located else rom_after + 0.25
    assert f'Bootloader on COM6 after {elapsed:.2f}s' in log
    assert 'usb-' not in log and job.receiver['token'] not in log
    assert ('Waiting for the bootloader port' in log) == (rom_after > 8)


def test_ignore_rom_without_a_com_name_during_windows_setup(bridge, monkeypatch):
    monkeypatch.setattr(list_ports, 'comports', lambda: [port('', '1-2', True), port('COM6', '1-2', True)])
    assert [p['device'] for p in bridge.receiver_flash.ports('', [])] == ['COM6']


def test_never_write_to_an_existing_rom_at_a_colliding_location(bridge, monkeypatch):
    state, bus, job = setup(bridge, monkeypatch)
    fake_clock(bridge, monkeypatch, job)
    # Windows can report the same shortened USB path for different controllers.
    # This other board arrives during GETID, before we touch the selected port.
    def preflight(*args):
        bus.append(port('COM8', '1-2', True))

    monkeypatch.setattr(bridge.receiver_flash, '_preflight', preflight)
    serial_script(monkeypatch, on_touch=lambda: bus.pop(1))
    spawn = Mock(side_effect=AssertionError('attempted a write to a different board'))
    monkeypatch.setattr(bridge, '_spawn_esptool', spawn)
    bridge._run_job(job, state)
    spawn.assert_not_called()
    assert job.phase == 'error' and 'bootloader port was not found' in job.error


def test_transient_unlocated_rom_is_not_a_target(bridge, monkeypatch):
    _, _, job = setup(bridge, monkeypatch)
    fake_clock(bridge, monkeypatch, job)
    original = dict(device='COM5', location='', bootloader=False, others=set(), base=False)
    rom = dict(device='COM6', location='', bootloader=True, base=False, monitored=False)
    scan = Mock(side_effect=[[rom], [], [dict(rom, device='COM7')], [dict(rom, device='COM7')]])
    assert bridge.receiver_flash._wait_for_port(job, original, scan, True, 5) == 'COM7'


def test_rom_location_prevents_setup_on_an_unrelated_firmware_port(bridge, monkeypatch):
    _, _, job = setup(bridge, monkeypatch)
    fake_clock(bridge, monkeypatch, job)
    wait = bridge.receiver_flash._wait_for_port
    original = dict(device='COM5', location='', bootloader=False, others=set(), base=False)
    rom = dict(device='COM6', location='1-3', bootloader=True, base=False, monitored=False)
    assert wait(job, original, lambda: [rom], True, 5) == 'COM6'
    stranger = dict(rom, device='COM7', location='1-4', bootloader=False)
    assert wait(job, original, lambda: [stranger], False, 5) is None
    # Windows may still have no location for the original firmware interface.
    app = dict(rom, device='COM5', location='', bootloader=False)
    assert wait(job, original, lambda: [app], False, 10) == 'COM5'


@pytest.mark.parametrize('stranger', [None, port('COM6', '9-9', True)])
def test_missing_bootloader_port_never_picks_another_board(bridge, monkeypatch, stranger):
    state, bus, job = setup(bridge, monkeypatch)
    fake_clock(bridge, monkeypatch, job)

    def reset():
        del bus[1]
        if stranger:
            bus.append(stranger)

    serial_script(monkeypatch, READY, on_touch=reset)
    spawn = Mock()
    monkeypatch.setattr(bridge, '_spawn_esptool', spawn)
    bridge._run_job(job, state)
    spawn.assert_not_called()
    assert job.phase == 'error' and 'bootloader port was not found' in job.error
    log = '\n'.join(job.snapshot()['log_tail'])
    assert 'COM5: bootloader, USB location 1-3' in log
    assert ('COM6: bootloader, USB location 9-9' in log) == bool(stranger)


def test_port_without_location_is_not_guessed(bridge, monkeypatch):
    rx = bridge.receiver_flash
    entry = dict(location='', bootloader=True, monitored=False, base=False, desc='')
    original = dict(entry, device='COM4', bootloader=False, others={'COM5'})
    new = dict(entry, device='COM6')
    assert rx._new_port(original, [dict(entry, device='COM5'), new], True) == [new]
    assert not rx._new_port(original, [dict(original), new], True)
    original['base'] = False
    assert not rx._new_port(original, [dict(new, monitored=True)], True)
    # A base coming back is running firmware. Only a new ROM port may reuse its name.
    assert not rx._new_port(dict(original, bootloader=True, device='COM9'),
                            [dict(new, bootloader=False, base=True)], False)
    _, _, job = setup(bridge, monkeypatch)
    fake_clock(bridge, monkeypatch, job)
    assert rx._wait_for_port(job, original, lambda: [new, dict(new, device='COM8')], True, 5) is None


def test_one_sided_location_loss_is_followed(bridge):
    """pyserial 748 can hit the firmware port, the ROM port, or both."""
    entry = dict(monitored=False, base=False)
    for before, after in (('1-2', ''), ('', '1-2')):
        original = dict(entry, device='COM5', location=before, bootloader=False, others=set())
        rom = dict(entry, device='COM6', location=after, bootloader=True)
        assert bridge.receiver_flash._new_port(original, [rom], True) == [rom]


@pytest.mark.parametrize('location', ['', '1-2'])
def test_bootloader_may_reuse_a_remembered_base_name(bridge, monkeypatch, location):
    _, _, job = setup(bridge, monkeypatch)
    fake_clock(bridge, monkeypatch, job)
    rom = dict(device='COM3', location=location, bootloader=True, monitored=False, base=True)
    original = dict(rom, device='COM4', bootloader=False, base=False, others=set())
    wait = bridge.receiver_flash._wait_for_port
    assert wait(job, original, lambda: [rom], True, 5) == 'COM3'
    # Present before the reset: that one really is the base's.
    original['others'] = {'COM3'}
    if location:
        with pytest.raises(ValueError, match='in use'):
            wait(job, original, lambda: [rom], True, 10)
    else:
        assert wait(job, original, lambda: [rom], True, 10) is None


def test_duplicate_port_entries_collapse(bridge, monkeypatch):
    monkeypatch.setattr(list_ports, 'comports', lambda: [port('COM4', '1-2'), port('COM4', '1-2')])
    assert len(bridge.receiver_flash.ports('', [])) == 1


def test_windows_device_report_is_logged_and_never_fatal(bridge, monkeypatch):
    rx = bridge.receiver_flash
    log = []
    job = SimpleNamespace(_append_log=log.append)
    run = Mock(return_value=SimpleNamespace(stdout=b'Windows: Error, code 43, USB, Unknown USB Device\r\n'))
    monkeypatch.setattr(rx.subprocess, 'run', run)
    rx._log_windows_usb(job)
    run.assert_not_called()
    monkeypatch.setattr(rx, 'os', SimpleNamespace(name='nt'))
    rx._log_windows_usb(job)
    assert log == ['Windows: Error, code 43, USB, Unknown USB Device']
    assert "-replace '\\\\[^\\\\]*$'" in run.call_args.args[0][-1]
    assert run.call_args.kwargs['check'] is True
    run.side_effect = rx.subprocess.CalledProcessError(1, 'powershell.exe')
    rx._log_windows_usb(job)
    assert log[-1] == 'Windows device check failed: CalledProcessError'
    run.side_effect = rx.subprocess.TimeoutExpired('powershell.exe', 20)
    rx._log_windows_usb(job)
    assert log[-1] == 'Windows device check failed: TimeoutExpired'


def test_enumeration_error_during_reset_is_retried(bridge, monkeypatch):
    _, _, job = setup(bridge, monkeypatch)
    fake_clock(bridge, monkeypatch, job)
    rom = dict(device='COM6', location='1-2', bootloader=True, monitored=False, base=False)
    original = dict(rom, device='COM4', bootloader=False, others=set())
    scan = Mock(side_effect=[OSError('device removed'), [rom]])
    assert bridge.receiver_flash._wait_for_port(job, original, scan, True, 5) == 'COM6'


@pytest.mark.parametrize('last,phase', [(READY, 'done'), (BLANK, 'error'), (READY.replace(b'49', b'48'), 'error')])
def test_full_install_requires_identity_and_version_after_reboot(bridge, monkeypatch, last, phase):
    state, bus, job = setup(bridge, monkeypatch, True)
    writes = serial_script(monkeypatch, BLANK, b'OK SETID NODE_ID=21', last)

    def spawn(job, name, before):
        assert (name, before) == ('COM4', 'no_reset')
        bus[1] = port('COM7', '1-2')
        return SimpleNamespace(stdout=io.BytesIO(), wait=lambda: 0)

    monkeypatch.setattr(bridge, '_spawn_esptool', spawn)
    bridge._run_job(job, state)
    assert job.phase == phase
    assert writes == [b'GETID', b'SETID 21 RX21 11', b'GETID']
    if phase == 'done':
        assert job.identity == job.receiver['identity'] and job.overall_pct == 100


def test_reject_stale_base_monitored_and_mismatched_devices(bridge, monkeypatch):
    state, bus, job = setup(bridge, monkeypatch)
    rx = bridge.receiver_flash
    p = state.receiver_ports()[1]
    bus.append(SimpleNamespace(vid=0x303a, pid=0x9999))
    assert len(state.receiver_ports()) == 3
    for invalid in [dict(p, base=True), dict(p, monitored=True), dict(p, token='different')]:
        with pytest.raises(ValueError):
            rx.selected([invalid], job.receiver)
    with pytest.raises(ValueError):
        rx.selected([dict(p, base=True)], dict(job.receiver, releaseBase=True))
    with pytest.raises(ValueError):
        rx.validate('app', job.receiver, {**job.files, '0x9000': 'not-allowed'})
    job.receiver.update(source='latest')
    serial_script(monkeypatch, READY.replace(b'FW=49', b'FW=50'), READY.replace(b' RADIO=sx1280', b''))
    with pytest.raises(ValueError, match='newer'):
        rx._preflight(job, 'COM4')
    with pytest.raises(ValueError, match='different product'):
        rx._preflight(job, 'COM4')
    bus[1] = port('COM4', '3-6')
    spawn = Mock()
    monkeypatch.setattr(bridge, '_spawn_esptool', spawn)
    bridge._run_job(job, state)
    assert job.phase == 'error' and 'changed' in job.error
    spawn.assert_not_called()


def test_aborted_job_does_not_provision_or_claim_success(bridge, monkeypatch):
    state, _, job = setup(bridge, monkeypatch, True)
    spawn = Mock()
    monkeypatch.setattr(bridge, '_spawn_esptool', spawn)
    job._abort_event.set()
    bridge._run_job(job, state)
    spawn.assert_not_called()
    assert job.phase == 'aborted' and not job.identity
    state.bridge_io.reserve_receiver.assert_called_with(False)


def test_multi_image_progress_on_esptool_4_and_5(bridge, tmp_path):
    path = tmp_path / 'image'
    path.write_bytes(bytes(8192))
    job = bridge.FlashJob('test', 'app', dict.fromkeys(['0xe000', '0x10000'], str(path)), {})
    bridge._handle_line(job, 'Writing at 0x0000e000... (100 %)')
    assert job.overall_pct == 50
    bridge._handle_line(job, 'Hash of data verified.')
    bridge._handle_line(job, 'Writing at 0x00011000 [==>   ] 50.0% 4096/8192 bytes...')
    assert job.phase == 'writing' and job.overall_pct == 75


def test_daemon_routes_usb_without_a_base_and_rechecks_digests(daemon, tmp_path, monkeypatch):
    drv = daemon.receiver_usb
    f = tmp_path / 'app'
    f.write_bytes(b'image')
    files = dict.fromkeys(['0x10000', '0xe000'], str(f))
    expected = dict(role='receiver_usb', port='COM3', version=38, product='receiver', job_id='request',
                    digests=dict.fromkeys(files, hashlib.sha256(b'image').hexdigest()))
    command = dict(type='receiver_usb_start', cmd_id='request', mode='app', files=files, expected=expected)
    daemon.is_armed = True
    with pytest.raises(ValueError, match='Disarm'):
        daemon._handle_command_now(command)
    daemon.is_armed = False
    daemon.protocol_handler = SimpleNamespace(show_loaded=True)
    assert not daemon.start_receiver_usb(command)[0]
    daemon.protocol_handler = SimpleNamespace(ota_driver=SimpleNamespace(is_busy=lambda: True))
    assert not daemon.start_receiver_usb(command)[0]
    daemon.protocol_handler = None
    f.write_bytes(b'changed')
    assert 'digest' in daemon.start_receiver_usb(command)[1]
    f.write_bytes(b'image')
    monkeypatch.setattr(drv, '_http_post', Mock(return_value={'job_id': 'bridge-job'}))
    monkeypatch.setattr(drv, '_http_get', Mock(return_value={
        'job_id': 'bridge-job', 'phase': 'done', 'identity': {'node': 1, 'ident': 'R1', 'board': 9},
    }))
    assert daemon.start_receiver_usb(command)[0]
    drv._poll_thread.join(2)
    assert drv._http_post.call_args.args[0] == '/flash_receiver'
    assert drv.snapshot()['verified'] and drv.snapshot()['expected'] == expected
    assert daemon._is_slow_command(command)
    assert not daemon._is_slow_command({'type': 'receiver_usb_abort'})
    drv._snapshot['phase'] = 'writing'
    daemon._handle_command_now({'type': 'receiver_usb_abort', 'job_id': 'stale'})
    assert drv._http_post.call_count == 1
    daemon._handle_command_now({'type': 'receiver_usb_abort', 'job_id': 'request'})
    drv._http_post.assert_called_with('/flash_receiver/abort', {'job_id': 'bridge-job'})


def test_dedicated_full_install_through_bridge_http(bridge, daemon, tmp_path, monkeypatch):
    """A lone ROM device can be auto-assigned to the base before the tab opens."""
    import threading
    import sys

    bus = [port('COM4', '1-2', True)]
    monkeypatch.setattr(list_ports, 'comports', lambda: bus)
    callbacks = bridge.BridgeIO(Mock(), Mock(), lambda: 'COM4', reserve_receiver=Mock())
    state = bridge.FlashServerState(callbacks)
    blank = b'NODE_ID=0 IDENT= BOARD_VERSION=1 FW=38\r\n'
    ready = b'NODE_ID=21 IDENT=RX21 BOARD_VERSION=11 FW=38\r\n'
    writes = serial_script(monkeypatch, blank, b'OK SETID NODE_ID=21', ready)
    images = {off: off.encode() for off in bridge.FULL_FLASH_OFFSETS}
    files = {}
    for offset, data in images.items():
        path = tmp_path / (offset + '.bin')
        path.write_bytes(data)
        files[offset] = str(path)

    def spawn(job, name, before):
        assert (name, before) == ('COM4', 'no_reset')
        assert {k: Path(v).read_bytes() for k, v in job.files.items()} == images
        assert callbacks.pause_serial.called
        bus[0] = port('COM7', '1-2')
        monkeypatch.setattr(job._abort_event, 'wait', lambda _: False)
        return SimpleNamespace(stdout=io.BytesIO(), wait=lambda: 0)

    monkeypatch.setattr(bridge, '_spawn_esptool', spawn)
    driver = daemon.receiver_usb
    with bridge.ThreadingHTTPServer(('127.0.0.1', 0), bridge._FlashHandler) as server:
        server.flash_state = state
        monkeypatch.setattr(sys.modules[type(driver).__module__], 'FLASH_BASE_URL',
                            'http://127.0.0.1:' + str(server.server_port))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            p, = driver._http_get('/flash_receiver/ports')['ports']
            assert p['base'] and p['bootloader']
            expected = dict(role='receiver_usb', port=p['device'], token=p['token'], version=38,
                            product='receiver', job_id='request', releaseBase=True,
                            identity=dict(node=21, ident='RX21', board=11),
                            digests={o: hashlib.sha256(b).hexdigest() for o, b in images.items()})
            command = dict(type='receiver_usb_start', mode='full', files=files,
                           expected=expected, cmd_id='request')
            daemon._handle_command_now(command)
            driver._poll_thread.join(5)
            snap = driver.snapshot()
            assert snap['phase'] == 'done' and snap['verified']
            assert snap['port'] == 'COM7' and snap['identity'] == expected['identity']
            assert writes == [b'GETID', b'SETID 21 RX21 11', b'GETID']
            callbacks.resume_serial.assert_called_once()
        finally:
            server.shutdown()
