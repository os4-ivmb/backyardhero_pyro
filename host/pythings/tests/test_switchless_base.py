"""Read-only Omni reports. No bridge, hardware, or running daemon threads."""
import json
from unittest.mock import Mock, patch


def test_switchless_report_lifetime(daemon, modules):
    module, _ = modules
    handler = module.BYHProtocolHandler.__new__(module.BYHProtocolHandler)
    handler.parent = daemon
    handler.process_status_msg = Mock()
    daemon.tcp_socket = Mock()
    heartbeat = {"bt": 1, "bv": 12, "fw": 56, "switchless_base": True,
                 "board_sense_hint": "grounded", "receivers": []}
    snapshots = []
    daemon._publish_state_to_socket = lambda data: snapshots.append(json.loads(data)) or True

    def publish(**changes):
        handler.process_serial_in(json.dumps({**heartbeat, **changes}))
        daemon.update_state_file()
        return snapshots[-1]["dongle_board_sense"]

    with patch.object(module.time, "monotonic", return_value=100) as clock:
        assert publish() == {"switchless_base": True, "hint": "grounded"}
        # A new sample is diagnostic only, the firmware owns the boot role.
        assert publish(board_sense_hint="open_or_promoter")["switchless_base"] is True
        clock.return_value = 104
        handler.process_serial_in('{"gpio":"gpio_status","switchless_base":true}')
        assert daemon._current_dongle_sense() is None
        assert publish(switchless_base=False)["switchless_base"] is False
        assert publish(switchless_base="false") is None
        assert publish(bt=0) is None
        assert publish()
        handler.process_serial_in('{"bt":1,"fw":54,"receivers":[]}')
        assert daemon._current_dongle_sense() is None
        assert publish()
        daemon._handle_serial_reopened()
        assert daemon._current_dongle_sense() is None
        assert publish()
        daemon._close_tcp_socket()
        assert daemon._current_dongle_sense() is None
