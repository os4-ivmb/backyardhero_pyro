import useStateFields from "@/store/useStateFields";
import React, { useEffect, useMemo, useState } from "react";
import axios from "axios";
import useAppStore from "@/store/useAppStore";
import { isLmtOnline } from "@/store/useStateAppStore";
import { Button, Field, Toggle, selectClass, fieldHintClass } from "@/design";
import {
  RADIO_SX1280,
  RX_GAIN_BOOST,
  RX_GAIN_MASK,
  RX_GAIN_MANUAL_MAX,
  formatRxGain,
  formatTxPower,
  powerCapOptions,
  recommendSxProfile,
  SX_CH_MAX,
  SX_LINK_MARGIN_DB,
  SX_PROFILES,
  sxProfileLabel,
  txPowerOptions,
} from "@/util/radioPower";

// byh_omni v44: radio TX power / RX gain for the base (dongle) and the
// receivers, on either radio. The base applies its setting over USB / the
// hub link; receivers get theirs over the air in a config query. Both
// persist it, and report what they actually applied (after clamping) back
// into the values shown here.

const RX_CAP_RADIO_POWER = 0x40;
const ALL = "__all__";

// TX power + RX gain inputs for one radio type. `value` = { tx, rxg }.
function PowerEditor({ radio, capDbm, value, onChange, disabled, idPrefix }) {
  const sx = radio === RADIO_SX1280;
  const txOpts = useMemo(() => txPowerOptions(radio, capDbm), [radio, capDbm]);
  const gain = (value.rxg ?? 0) & RX_GAIN_MASK;
  const boost = ((value.rxg ?? 0) & RX_GAIN_BOOST) !== 0;
  const setRx = (g, b) => onChange({ ...value, rxg: (b ? RX_GAIN_BOOST : 0) | (sx ? g : 0) });

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <Field
        label="TX power"
        htmlFor={`${idPrefix}_tx`}
        hint={
          sx
            ? "At the SX1280; the RFX2401C front end adds about 25 dB."
            : "nRF24 PA level, at the chip."
        }
      >
        <select
          id={`${idPrefix}_tx`}
          className={selectClass}
          disabled={disabled}
          value={value.tx ?? ""}
          onChange={(e) => onChange({ ...value, tx: Number(e.target.value) })}
        >
          {value.tx == null && <option value="">Choose…</option>}
          {txOpts.map((o) => (
            <option key={o.dbm} value={o.dbm}>{o.label}</option>
          ))}
        </select>
      </Field>
      <Field
        label="RX gain"
        htmlFor={`${idPrefix}_rx`}
        hint={
          sx
            ? "Automatic gain suits most setups. Manual gain is for testing; high sensitivity adds ~3 dB at a little more current."
            : "LNA boost only changes anything on clone chips (Si24R1); a genuine nRF24L01+ ignores it."
        }
      >
        {sx ? (
          <div className="flex flex-col gap-2">
            <select
              id={`${idPrefix}_rx`}
              className={selectClass}
              disabled={disabled}
              value={gain}
              onChange={(e) => setRx(Number(e.target.value), boost)}
            >
              <option value={0}>Automatic</option>
              {Array.from({ length: RX_GAIN_MANUAL_MAX }, (_, i) => i + 1).map((g) => (
                <option key={g} value={g}>
                  Manual {g}{g === RX_GAIN_MANUAL_MAX ? " (max)" : g === 1 ? " (min)" : ""}
                </option>
              ))}
            </select>
            <Toggle
              checked={boost}
              disabled={disabled}
              onChange={(v) => setRx(gain, v)}
              label="High sensitivity"
            />
          </div>
        ) : (
          <Toggle
            id={`${idPrefix}_rx`}
            checked={boost}
            disabled={disabled}
            onChange={(v) => setRx(0, v)}
            label="LNA boost"
          />
        )}
      </Field>
    </div>
  );
}

function errText(e, fallback) {
  return e?.response?.data?.error || e?.message || fallback;
}

export default function RadioPowerSettings() {
  const { receivers, fetchReceivers, fetchReceiverConfig } = useAppStore();
  const stateData = useStateFields([
    "fw_state.settings",
    "fw_state.dongle_radio",
    "fw_state.device_is_armed",
    "fw_state.receivers",
  ]);
  const fw = stateData?.fw_state || {};
  const rf = fw.settings?.rf || {};
  const radio = fw.dongle_radio ?? 0;
  const armed = !!fw.device_is_armed;
  const live = fw.receivers || {};

  // ---- base ----------------------------------------------------------------
  const baseSupported = !!rf.radio_power_supported;
  const baseNow = { tx: rf.tx_power_dbm ?? null, rxg: rf.rx_gain ?? null };
  const [baseDraft, setBaseDraft] = useState(null);
  const [baseBusy, setBaseBusy] = useState(false);
  const [baseMsg, setBaseMsg] = useState(null);
  // Seed the draft from the base's report once it arrives.
  useEffect(() => {
    if (baseDraft == null && baseNow.tx != null) setBaseDraft(baseNow);
  }, [baseDraft, baseNow.tx, baseNow.rxg]); // eslint-disable-line react-hooks/exhaustive-deps

  const applyBase = async () => {
    if (!baseDraft) return;
    setBaseBusy(true);
    setBaseMsg(null);
    try {
      await axios.post("/api/system/cmd_daemon", {
        type: "set_dongle_radio_power",
        tx_power_dbm: baseDraft.tx,
        rx_gain: baseDraft.rxg,
      });
      setBaseMsg({ ok: true, text: "Sent. The base reports the applied values within a second." });
    } catch (e) {
      setBaseMsg({ ok: false, text: errText(e, "Failed to send.") });
    } finally {
      setBaseBusy(false);
    }
  };

  // ---- power cap (SX1280, byh_omni v45) ---------------------------
  const capSupported = !!rf.power_cap_supported && radio === RADIO_SX1280;
  const capNow = rf.tx_power_cap_dbm ?? null;
  const [capDraft, setCapDraft] = useState(null);
  const [capBusy, setCapBusy] = useState(false);
  const [capMsg, setCapMsg] = useState(null);
  const applyCap = async () => {
    const cap = capDraft ?? capNow;
    if (cap == null) return;
    setCapBusy(true);
    setCapMsg(null);
    try {
      await axios.post("/api/system/cmd_daemon", { type: "set_radio_power_cap", cap_dbm: cap });
      setCapMsg({ ok: true, text: "Sent to the base and every connected SX1280 receiver." });
      setTimeout(() => fetchReceivers().catch(() => {}), 2500);
    } catch (e) {
      setCapMsg({ ok: false, text: errText(e, "Failed to send.") });
    } finally {
      setCapBusy(false);
    }
  };

  // ---- RF2 network key (byh_omni v45, T9) ----------------------------------
  const keyStatus = rf.base_key_status;
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyMsg, setKeyMsg] = useState(null);
  const provisionKey = async () => {
    setKeyBusy(true);
    setKeyMsg(null);
    try {
      await axios.post("/api/system/cmd_daemon", { type: "provision_dongle_key" });
      setKeyMsg({ ok: true, text: "Sent. The base reports its key within a second." });
    } catch (e) {
      setKeyMsg({ ok: false, text: errText(e, "Failed to send.") });
    } finally {
      setKeyBusy(false);
    }
  };
  const KEY_LABEL = {
    match: "has this system's key",
    mismatch: "has a different key",
    unprovisioned: "has no key",
  };

  // ---- receivers -----------------------------------------------------------
  useEffect(() => {
    fetchReceivers().catch((e) => console.error("fetchReceivers:", e));
  }, [fetchReceivers]);

  // Radio receivers (not 433 MHz), with what they last reported.
  const rows = useMemo(() => {
    return Object.entries(receivers || {})
      .filter(([, r]) => r?.enabled && r?.type !== "BILUSOCN_433_TX_ONLY")
      .map(([id, r]) => {
        const st = live[id]?.status || {};
        const caps = st.rxCaps;
        return {
          id,
          online: isLmtOnline(st.lmt),
          // Unknown caps (not queried yet) -> let the receiver decide.
          supported: caps == null ? null : (caps & RX_CAP_RADIO_POWER) !== 0,
          tx: st.txPowerDbm ?? r.config_data?.tx_power_dbm ?? null,
          cap: st.powerCapDbm ?? null,
          ch: st.rfChannel ?? null,
          radio: st.radio ?? radio,
          rxg: st.rxGain ?? r.config_data?.rx_gain ?? null,
          rssiDown: st.rssiDown ?? null,
          rssiUp: st.rssiUp ?? null,
          prof: st.sxProfile ?? null,
        };
      })
      .sort((a, b) => a.id.localeCompare(b.id));
  }, [receivers, live, radio]);

  const onlineRows = rows.filter((r) => r.online && r.supported !== false);
  const [target, setTarget] = useState(ALL);
  const [rxDraft, setRxDraft] = useState({ tx: null, rxg: null });
  const [rxBusy, setRxBusy] = useState(false);
  const [rxMsg, setRxMsg] = useState(null);

  // Seed the receiver draft from the chosen receiver (or the first one that
  // reported, for "all") whenever the target changes.
  useEffect(() => {
    const src = target === ALL ? rows.find((r) => r.tx != null) : rows.find((r) => r.id === target);
    setRxDraft({ tx: src?.tx ?? null, rxg: src?.rxg ?? (radio === RADIO_SX1280 ? 0 : RX_GAIN_BOOST) });
    setRxMsg(null);
  }, [target]); // eslint-disable-line react-hooks/exhaustive-deps

  const applyReceivers = async () => {
    if (rxDraft.tx == null) return;
    setRxBusy(true);
    setRxMsg(null);
    try {
      await fetchReceiverConfig(target === ALL ? null : target, {
        tx_power_dbm: rxDraft.tx,
        rx_gain: rxDraft.rxg,
      });
      setRxMsg({ ok: true, text: "Queued. Receivers report the applied values as they answer." });
      setTimeout(() => fetchReceivers().catch(() => {}), 2500);
    } catch (e) {
      setRxMsg({ ok: false, text: errText(e, "Failed to queue.") });
    } finally {
      setRxBusy(false);
    }
  };

  // ---- staged channel / link profile (byh_omni v45, T13 / T15) -------------
  const stageSupported = !!rf.rf_stage_supported && radio === RADIO_SX1280;
  const stage = rf.rf_stage?.stage || null;
  const lastSwitch = rf.rf_stage?.last_switch || null;
  const linkRows = rows.filter((r) => r.online && r.radio === RADIO_SX1280);
  const rec = useMemo(() => recommendSxProfile(linkRows), [linkRows]);
  const [stageCh, setStageCh] = useState(null);
  const [stageProf, setStageProf] = useState(null);
  const [stageBusy, setStageBusy] = useState(false);
  const [stageMsg, setStageMsg] = useState(null);
  const [forceSwitch, setForceSwitch] = useState(false);
  const draftCh = stageCh ?? rf.current_channel ?? "";
  const draftProf = stageProf ?? rf.sx_profile ?? 1;
  const stageStates = stage?.receivers || [];
  const allStaged = stageStates.length > 0 && stageStates.every((r) => r.state === "staged");
  const stageCmd = async (body, okText) => {
    setStageBusy(true);
    setStageMsg(null);
    try {
      await axios.post("/api/system/cmd_daemon", body);
      setStageMsg({ ok: true, text: okText });
    } catch (e) {
      setStageMsg({ ok: false, text: errText(e, "Failed to send.") });
    } finally {
      setStageBusy(false);
    }
  };
  const chValid = Number.isInteger(Number(draftCh)) && draftCh !== "" &&
    Number(draftCh) >= 0 && Number(draftCh) <= SX_CH_MAX;
  const STAGE_LABEL = {
    pending: { text: "waiting", cls: "text-fg-muted" },
    staged: { text: "ready", cls: "text-ok-fg" },
    switched: { text: "moved", cls: "text-ok-fg" },
    lost: { text: "not confirmed (goes back after 8 s)", cls: "text-warn-fg" },
  };

  const armedNote = armed ? <p className="text-xs text-warn-fg">Disarm to change radio power.</p> : null;

  return (
    <div className="flex flex-col gap-5">
      <div className="text-xs text-fg-muted">
        Lower TX power for bench work or a small site; raise it for range.
        The base and every receiver keep their setting across reboots. A
        receiver set too low can still be reached (it hears the base), so its
        power can always be raised again from here.
      </div>
      {armedNote}

      {/* Network key */}
      {keyStatus && keyStatus !== "unknown" && (
        <div className="flex items-center gap-3 text-xs">
          <span className="text-fg-muted">
            Network key <span className="text-fg-secondary font-mono">{rf.key_fp || "—"}</span>
            {" · "}base{" "}
            <span className={keyStatus === "match" ? "text-ok-fg" : "text-warn-fg"}>
              {KEY_LABEL[keyStatus] || keyStatus}
              {keyStatus === "mismatch" && rf.base_key_fp ? ` (${rf.base_key_fp})` : ""}
            </span>
          </span>
          <span className="flex-1" />
          {keyMsg && <span className={keyMsg.ok ? "text-ok-fg" : "text-danger-fg"}>{keyMsg.text}</span>}
          {keyStatus !== "match" && (
            <Button size="sm" onClick={provisionKey} loading={keyBusy} disabled={armed || keyBusy}>
              Give base the key
            </Button>
          )}
        </div>
      )}

      {/* Power cap */}
      {capSupported && (
        <div className="flex flex-col gap-3">
          <div className="flex items-baseline justify-between gap-3">
            <div className="text-sm font-medium text-fg">Power cap</div>
            <div className="text-xs text-fg-muted">
              Now: <span className="text-fg-secondary">{formatTxPower(radio, capNow)}</span>
            </div>
          </div>
          <Field
            label="Most TX power any radio may use"
            htmlFor="pwr_cap"
            hint="It applies to the base and every SX1280 receiver, is kept across reboots, and lowers any TX power above it."
          >
            <select
              id="pwr_cap"
              className={selectClass}
              disabled={armed || capBusy}
              value={capDraft ?? capNow ?? ""}
              onChange={(e) => setCapDraft(Number(e.target.value))}
            >
              {capNow == null && capDraft == null && <option value="">Choose…</option>}
              {powerCapOptions().map((o) => (
                <option key={o.dbm} value={o.dbm}>{o.label}</option>
              ))}
            </select>
          </Field>
          <div className="flex items-center gap-3">
            <div className="text-xs flex-1 min-w-0">
              {capMsg && (
                <span className={capMsg.ok ? "text-ok-fg" : "text-danger-fg"}>{capMsg.text}</span>
              )}
            </div>
            <Button
              size="sm"
              variant="primary"
              onClick={applyCap}
              loading={capBusy}
              disabled={armed || capBusy || (capDraft ?? capNow) == null}
            >
              Apply cap
            </Button>
          </div>
        </div>
      )}

      {/* Channel and link profile (staged switch) */}
      {stageSupported && (
        <div className="flex flex-col gap-3">
          <div className="flex items-baseline justify-between gap-3">
            <div className="text-sm font-medium text-fg">Channel and link profile</div>
            <div className="text-xs text-fg-muted">
              Now: <span className="text-fg-secondary">ch {rf.current_channel ?? "—"} · {sxProfileLabel(rf.sx_profile)}</span>
            </div>
          </div>
          <p className={fieldHintClass}>
            Every connected receiver is told the new settings first and reports
            ready; then the base and all of them move at the same moment. A
            receiver that doesn&apos;t hear the base afterwards goes back to the
            old settings by itself.
          </p>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Channel" htmlFor="stage_ch" hint={`0..${SX_CH_MAX} (2400 + ch MHz)`}>
              <input
                id="stage_ch"
                type="number"
                min={0}
                max={SX_CH_MAX}
                className={selectClass}
                disabled={armed || stageBusy || !!stage}
                value={draftCh}
                onChange={(e) => setStageCh(e.target.value === "" ? "" : Number(e.target.value))}
              />
            </Field>
            <Field label="Link profile" htmlFor="stage_prof">
              <select
                id="stage_prof"
                className={selectClass}
                disabled={armed || stageBusy || !!stage}
                value={draftProf}
                onChange={(e) => setStageProf(Number(e.target.value))}
              >
                {SX_PROFILES.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label} ({p.note}){rec?.id === p.id ? " · recommended" : ""}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <p className={fieldHintClass}>
            {rec
              ? `Weakest link leaves ${rec.marginDb} dB over ${sxProfileLabel(rec.id)} sensitivity; the recommendation keeps at least ${SX_LINK_MARGIN_DB} dB.`
              : "No signal readings from receivers yet, so there's no recommendation."}
            {Number(draftProf) === 3 && " LoRa adds about 10 ms to every exchange, so cue timing and status updates get slower."}
          </p>

          {stage && (
            <div className="flex flex-col divide-y divide-border-subtle text-xs">
              <div className="py-1.5 text-fg-muted">
                Staged ch {stage.channel} · {sxProfileLabel(stage.profile)} (gen {stage.gen})
                {lastSwitch?.gen === stage.gen && lastSwitch.phase === "started" && " · switching…"}
                {stage.switched && " · base has moved"}
              </div>
              {stageStates.map((r) => {
                const l = STAGE_LABEL[r.state] || { text: r.state, cls: "text-fg-muted" };
                return (
                  <div key={r.ident} className="flex items-center gap-3 py-1.5">
                    <span className="text-fg">{r.ident}</span>
                    <span className="flex-1" />
                    <span className={l.cls}>{l.text}</span>
                  </div>
                );
              })}
            </div>
          )}

          <div className="flex items-center gap-3">
            <div className="text-xs flex-1 min-w-0">
              {stageMsg && (
                <span className={stageMsg.ok ? "text-ok-fg" : "text-danger-fg"}>{stageMsg.text}</span>
              )}
            </div>
            {!stage ? (
              <Button
                size="sm"
                variant="primary"
                loading={stageBusy}
                disabled={armed || stageBusy || !chValid}
                onClick={() =>
                  stageCmd(
                    { type: "stage_rf_settings", channel: Number(draftCh), profile: Number(draftProf) },
                    "Sent to receivers. Each one shows ready as it answers.",
                  )
                }
              >
                Prepare
              </Button>
            ) : (
              <>
                {!stage.switched && !allStaged && (
                  <Toggle
                    label="Switch anyway"
                    checked={forceSwitch}
                    onChange={setForceSwitch}
                    disabled={stageBusy}
                  />
                )}
                <Button
                  size="sm"
                  onClick={() => stageCmd({ type: "cancel_rf_stage" }, "Cancelled.")}
                  disabled={stageBusy}
                >
                  {stage.switched ? "Done" : "Cancel"}
                </Button>
                {!stage.switched && (
                  <Button
                    size="sm"
                    variant="primary"
                    loading={stageBusy}
                    disabled={armed || stageBusy || (!allStaged && !forceSwitch)}
                    onClick={() =>
                      stageCmd(
                        { type: "commit_rf_switch", delay_ms: 2500, force: forceSwitch },
                        "Switching in 2.5 s.",
                      )
                    }
                  >
                    Switch now
                  </Button>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* Base */}
      <div className={`flex flex-col gap-3${capSupported || stageSupported ? " pt-4 border-t border-border-subtle" : ""}`}>
        <div className="flex items-baseline justify-between gap-3">
          <div className="text-sm font-medium text-fg">Base</div>
          <div className="text-xs text-fg-muted">
            Now: <span className="text-fg-secondary">{formatTxPower(radio, baseNow.tx)}</span>
            {" · "}
            <span className="text-fg-secondary">{formatRxGain(radio, baseNow.rxg)}</span>
          </div>
        </div>
        {!baseSupported ? (
          <p className={fieldHintClass}>
            {rf.current_channel == null
              ? "Waiting for the base to report."
              : "The base's firmware can't set radio power. Update it to byh_omni v44 or later."}
          </p>
        ) : (
          <>
            <PowerEditor
              idPrefix="base_pwr"
              radio={radio}
              capDbm={rf.tx_power_cap_dbm}
              value={baseDraft || baseNow}
              onChange={setBaseDraft}
              disabled={armed || baseBusy}
            />
            <div className="flex items-center gap-3">
              <div className="text-xs flex-1 min-w-0">
                {baseMsg && (
                  <span className={baseMsg.ok ? "text-ok-fg" : "text-danger-fg"}>{baseMsg.text}</span>
                )}
              </div>
              <Button
                size="sm"
                variant="primary"
                onClick={applyBase}
                loading={baseBusy}
                disabled={armed || baseBusy || !baseDraft || baseDraft.tx == null}
              >
                Apply to base
              </Button>
            </div>
          </>
        )}
      </div>

      {/* Receivers */}
      <div className="flex flex-col gap-3 pt-4 border-t border-border-subtle">
        <div className="text-sm font-medium text-fg">Receivers</div>
        {!baseSupported ? (
          <p className={fieldHintClass}>Needs base firmware byh_omni v44 or later.</p>
        ) : (
          <>
            <Field label="Apply to" htmlFor="rx_pwr_target">
              <select
                id="rx_pwr_target"
                className={selectClass}
                value={target}
                onChange={(e) => setTarget(e.target.value)}
                disabled={rxBusy}
              >
                <option value={ALL}>All connected receivers ({onlineRows.length})</option>
                {onlineRows.map((r) => (
                  <option key={r.id} value={r.id}>{r.id}</option>
                ))}
              </select>
            </Field>
            <PowerEditor
              idPrefix="rx_pwr"
              radio={radio}
              capDbm={null}
              value={rxDraft}
              onChange={setRxDraft}
              disabled={armed || rxBusy}
            />
            <div className="flex items-center gap-3">
              <div className="text-xs flex-1 min-w-0">
                {rxMsg ? (
                  <span className={rxMsg.ok ? "text-ok-fg" : "text-danger-fg"}>{rxMsg.text}</span>
                ) : (
                  <span className="text-fg-muted">
                    Each receiver clamps to what its board allows and reports the result.
                  </span>
                )}
              </div>
              <Button
                size="sm"
                variant="primary"
                onClick={applyReceivers}
                loading={rxBusy}
                disabled={armed || rxBusy || rxDraft.tx == null || onlineRows.length === 0}
              >
                Apply
              </Button>
            </div>

            {rows.length > 0 && (
              <div className="flex flex-col divide-y divide-border-subtle text-xs">
                {rows.map((r) => (
                  <div key={r.id} className="flex items-center gap-3 py-1.5">
                    <span className={r.online ? "text-fg" : "text-fg-muted"}>{r.id}</span>
                    <span className="flex-1" />
                    {r.supported === false ? (
                      <span className="text-fg-muted">firmware too old (needs byh_omni v44+)</span>
                    ) : (
                      <span className="text-fg-secondary tabular-nums">
                        {formatTxPower(radio, r.tx)} · {formatRxGain(radio, r.rxg)}
                        {r.cap != null && ` · cap ${r.cap} dBm`}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
