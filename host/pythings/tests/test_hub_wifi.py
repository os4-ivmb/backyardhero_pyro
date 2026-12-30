"""Base Wi-Fi settings use the existing bridge reader, with no real hardware."""
import io
import json
from email.message import Message
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest


@pytest.fixture
def hub(monkeypatch):
    monkeypatch.syspath_prepend(str(Path(__file__).resolve().parents[2] / "tcp_serial_bridge"))
    import flash_server
    import hub_link

    link = hub_link.HubLink()
    link._sock = Mock()
    link.host = "192.17.76.1"
    link.wifi_session = "a" * 32
    link.send_line = Mock()
    bridge = flash_server.BridgeIO(Mock(), Mock(), Mock(), current_hub=lambda: link)

    def post(body, origin=None):
        raw = json.dumps(body).encode()
        req = flash_server._FlashHandler.__new__(flash_server._FlashHandler)
        req.path = "/hub_wifi"
        req.server = SimpleNamespace(flash_state=SimpleNamespace(bridge_io=bridge))
        req.headers = Message()
        req.headers["Content-Length"] = str(len(raw))
        req.headers["Content-Type"] = "application/json"
        if origin:
            req.headers["Origin"] = origin
        req.rfile = io.BytesIO(raw)
        req._respond = Mock()
        req.do_POST()
        return req._respond.call_args.args

    return SimpleNamespace(link=link, bridge=bridge, post=post, error=hub_link.HubLinkError)


def config(**fields):
    return json.dumps({"type": "wifi_cfg", "ok": True, "hub_active": True,
                       "active_ssid": "Original", "ssid": "Original", "pass_default": True,
                       "reboot_required": False, **fields}).encode()


def test_get_on_live_socket_preserves_batched_telemetry_and_omits_password(hub):
    forwarded = []
    payload = b'K 1\n' + config(ssid="Next", reboot_required=True, **{"pass": "secret"}) + b'\nstatus'
    hub.link.send_line.side_effect = lambda _: hub.link._take_message(1, payload, forwarded)
    status, result = hub.post({"host": hub.link.host})
    hub.link.send_line.assert_called_once_with("wifi_get")
    assert status == 200 and forwarded == [b'K 1', b'status']
    assert result == {"ssid": "Next", "active_ssid": "Original", "pass_default": True,
                      "reboot_required": True, "session": hub.link.wifi_session}
    # An unrelated request after the editor finishes still reaches the daemon.
    hub.link._take_message(1, config(), forwarded)
    assert forwarded[-1] == config()


@pytest.mark.parametrize("changes", [
    {"ssid": "  Café "}, {"pass": ' abc"\\de '}, {"ssid": "Show", "pass": "01234567"},
])
def test_partial_updates_require_confirmation(hub, changes):
    def reply(line):
        assert line.startswith("wifi_set ") and json.loads(line[9:]) == changes
        # Other clients can be reading settings while a save is in flight.
        hub.link._take_message(1, config(), [])
        hub.link._take_message(1, config(ssid=changes.get("ssid", "Original"),
                               pass_default="pass" not in changes, reboot_required=True), [])

    hub.link.send_line.side_effect = reply
    status, saved = hub.post({"host": hub.link.host, "session": hub.link.wifi_session, "changes": changes})
    assert status == 200 and saved["reboot_required"]
    assert saved["ssid"] == changes.get("ssid", "Original")
    assert "pass" not in saved


def test_no_writes_to_stale_sessions_usb_or_arbitrary_targets(hub):
    body = {"host": hub.link.host, "session": hub.link.wifi_session, "changes": {"pass": "abcdefgh"}}
    assert hub.post(body, origin="https://example.test")[0] == 403
    assert hub.post({**body, "host": "other"})[0] == 409
    assert hub.post({**body, "session": "b" * 32})[0] == 409
    for changes in ({}, {"txpower": 1}, {"ssid": " "}, {"ssid": "é" * 17},
                    {"ssid": "abc\n"}, {"pass": "short"}, {"pass": "1234567é"}):
        assert hub.post({**body, "changes": changes})[0] == 400
    hub.bridge.current_hub = lambda: None
    assert hub.post(body)[0] == 409
    hub.link.send_line.assert_not_called()


def test_failed_or_missing_confirmation_never_succeeds_or_echoes_details(hub):
    with pytest.raises(hub.error, match="No Wi-Fi confirmation"):
        hub.link.wifi_config(timeout=0.01)
    hub.link.send_line.side_effect = lambda _: hub.link._take_message(1, config(ok=False, err="secret"), [])
    status, result = hub.post({"host": hub.link.host})
    assert status == 502 and "secret" not in str(result)
    hub.link.send_line.side_effect = lambda _: hub.link.close()
    assert hub.post({"host": hub.link.host})[0] == 502
