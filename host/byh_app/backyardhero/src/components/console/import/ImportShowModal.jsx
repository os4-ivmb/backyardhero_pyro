import React, { useEffect, useMemo, useRef, useState } from "react";
import { Modal, Button } from "@/design";
import useAppStore from "@/store/useAppStore";

import StepsHeader from "./StepsHeader";
import Step1SelectSource from "./Step1SelectSource";
import Step2ResolveReceivers from "./Step2ResolveReceivers";
import Step3MatchItems from "./Step3MatchItems";
import Step3Finalize from "./Step3Finalize";
import CueListModal from "./CueListModal";
import ResolveItemsModal from "./ResolveItemsModal";
import DraftSummary from "./DraftSummary";

import {
  IMPORT_SOURCES,
  getImportSource,
  getImportType,
  createConverter,
} from "@/util/showImport/registry";
import { BaseShowConverter } from "@/util/showImport/BaseShowConverter";
import { autoMatchLabels } from "@/util/showImport/itemMatch";
import { readAudioDuration, uploadShowAudio } from "@/util/showImport/audio";
import { apiUrl } from "@/util/clientEnv";

const STEPS = [
  { id: 1, label: "Select & upload" },
  { id: 2, label: "Resolve receivers" },
  { id: 3, label: "Match items" },
  { id: 4, label: "Confirm" },
];

// An agent's draft already names its inventory items, so it starts at the
// receivers and has nothing to match.
const DRAFT_STEPS = [
  { id: 2, number: 1, label: "Review & map receivers" },
  { id: 4, number: 2, label: "Confirm" },
];

async function loadDraft(id) {
  const response = await fetch(apiUrl(`/api/agent/drafts/${encodeURIComponent(id)}`));
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) throw new Error(body?.error || "Could not open the draft.");
  return body;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const deriveName = (filename) =>
  String(filename || "")
    .replace(/\.[^.]+$/, "")
    .trim() || "Imported show";

// `draftId` opens a draft from the local agent helper instead of a file.
export default function ImportShowModal({ isOpen, onClose, onImported, draftId = null }) {
  const dbReceivers = useAppStore((s) => s.receivers);
  const createShow = useAppStore((s) => s.createShow);
  const systemConfig = useAppStore((s) => s.systemConfig);
  const inventory = useAppStore((s) => s.inventory);
  const inventoryById = useAppStore((s) => s.inventoryById);
  const fetchInventory = useAppStore((s) => s.fetchInventory);
  const discardAgentDraft = useAppStore((s) => s.discardAgentDraft);

  const protocolKeys = useMemo(
    () => Object.keys(systemConfig?.protocols || {}),
    [systemConfig],
  );

  const [step, setStep] = useState(1);
  const [sourceId, setSourceId] = useState(null);
  const [typeId, setTypeId] = useState(null);
  const [file, setFile] = useState(null);

  const [processing, setProcessing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [processError, setProcessError] = useState(null);

  const [conversion, setConversion] = useState(null);
  const [resolutions, setResolutions] = useState({});

  const [name, setName] = useState("");
  const [authCode, setAuthCode] = useState("");
  const [protocol, setProtocol] = useState("");

  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);

  const [cueModal, setCueModal] = useState({ open: false, key: null });

  // Cue-name -> inventory id matches, plus the resolve window's open state.
  const [itemMatches, setItemMatches] = useState({});
  const [resolveOpen, setResolveOpen] = useState(false);

  const [draft, setDraft] = useState(null);
  const [draftError, setDraftError] = useState(null);
  const [audio, setAudio] = useState(null); // { file, durationSec }
  const audioChoice = useRef(null);
  // Kept across a failed save, so a retry does not upload the song again.
  const uploaded = useRef(null);

  // Reset everything whenever the modal (re)opens.
  useEffect(() => {
    if (!isOpen) return;
    setStep(draftId ? 2 : 1);
    setSourceId(null);
    setTypeId(null);
    setFile(null);
    setProcessing(false);
    setProgress(0);
    setProcessError(null);
    setConversion(null);
    setResolutions({});
    setName("");
    setAuthCode("");
    setProtocol(protocolKeys[0] || "");
    setSaving(false);
    setSaveError(null);
    setCueModal({ open: false, key: null });
    setItemMatches({});
    setResolveOpen(false);
    setDraft(null);
    setDraftError(null);
    setAudio(null);
    audioChoice.current = null;
    uploaded.current = null;
    if (!draftId) return;
    let current = true;
    loadDraft(draftId).then((loaded) => {
      if (!current) return;
      setDraft(loaded);
      setConversion(loaded.conversion);
      setResolutions(loaded.check.resolutions);
      setName(loaded.draft.name);
    }).catch((e) => { if (current) setDraftError(e.message); });
    return () => { current = false; };
  }, [isOpen, draftId]); // eslint-disable-line react-hooks/exhaustive-deps

  const source = getImportSource(sourceId);
  const type = getImportType(sourceId, typeId);

  const allResolved = useMemo(() => {
    const recs = conversion?.receivers || [];
    return recs.length > 0 && recs.every((r) => resolutions[r.key]);
  }, [conversion, resolutions]);

  const handleSelectSource = (id) => {
    const src = getImportSource(id);
    setSourceId(id);
    setTypeId(src?.types?.[0]?.id || null);
    setFile(null);
    setProcessError(null);
  };

  const handleSelectType = (id) => {
    setTypeId(id);
    setFile(null);
    setProcessError(null);
  };

  const handleProcess = async () => {
    const converter = createConverter(sourceId, typeId);
    if (!converter || !file) return;
    setProcessing(true);
    setProgress(6);
    setProcessError(null);
    const started = Date.now();
    try {
      const conv = await converter.convert(file, {
        onProgress: (p) => setProgress((prev) => Math.max(prev, p)),
      });
      if (!conv || !conv.cues.length) {
        setProcessError(
          "No cues were found in this file. Double-check the file and import type.",
        );
        setProgress(0);
        setProcessing(false);
        return;
      }
      // Seed resolutions with auto-matches, de-duplicating so two imported
      // receivers can't claim the same real receiver.
      const claimed = new Set();
      const init = {};
      for (const r of conv.receivers) {
        const m = BaseShowConverter.matchReceiverId(r.key, dbReceivers);
        if (m && !claimed.has(m)) {
          init[r.key] = m;
          claimed.add(m);
        } else {
          init[r.key] = "";
        }
      }
      // Keep the processing bar visible long enough to read.
      const elapsed = Date.now() - started;
      if (elapsed < 650) await sleep(650 - elapsed);
      setProgress(100);
      await sleep(180);
      setConversion(conv);
      setResolutions(init);
      // Seed cue-name -> inventory matches from the current inventory.
      setItemMatches(autoMatchLabels(conv.cues, inventory));
      setName((n) => n || conv.suggestedName || deriveName(file.name));
      setStep(2);
    } catch (e) {
      setProcessError(e?.message || "Failed to process the file.");
      setProgress(0);
    } finally {
      setProcessing(false);
    }
  };

  const handleChangeResolution = (key, id) => {
    setResolutions((prev) => ({ ...prev, [key]: id }));
  };

  const handleSetMatch = (label, id) => {
    setItemMatches((prev) => ({ ...prev, [label]: id }));
  };

  const handleSelectAudio = async (chosen) => {
    audioChoice.current = chosen;
    setAudio(chosen ? { file: chosen, durationSec: null } : null);
    if (!chosen) return;
    const durationSec = await readAudioDuration(chosen);
    if (audioChoice.current === chosen) setAudio({ file: chosen, durationSec });
  };

  const goToMatch = () => setStep(3);

  const goToFinalize = () => {
    if (!protocol) setProtocol(protocolKeys[0] || "");
    setStep(4);
  };

  const handleCreate = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      let items = inventoryById;
      if (draftId) {
        // Stock or receivers may have changed since the draft was opened.
        const latest = await loadDraft(draftId);
        if (!latest.check.ok) {
          setDraft(latest);
          setStep(2);
          return;
        }
        await fetchInventory();
        items = useAppStore.getState().inventoryById;
      }
      if (audio && uploaded.current?.file !== audio.file) {
        uploaded.current = { file: audio.file, field: await uploadShowAudio(audio.file, audio.durationSec) };
      }
      const payload = BaseShowConverter.buildShowPayload({
        conversion,
        resolutions,
        name: name.trim(),
        authorization_code: authCode.trim(),
        protocol,
        itemMatches,
        inventoryById: items,
        audioFile: audio ? uploaded.current.field : null,
      });
      const id = await createShow(payload);
      if (!id) {
        setSaveError("Failed to create the show. See console for details.");
        setSaving(false);
        return;
      }
      // The show is saved, so a leftover draft is only clutter.
      if (draftId) await discardAgentDraft(draftId);
      onImported?.(id);
      onClose?.();
    } catch (e) {
      setSaveError(e?.message || "Failed to create the show.");
    } finally {
      setSaving(false);
    }
  };

  const cueModalReceiver =
    cueModal.open && conversion
      ? conversion.receivers.find((r) => r.key === cueModal.key)
      : null;
  const cueModalResolvedId = cueModalReceiver
    ? resolutions[cueModalReceiver.key]
    : null;
  const cueModalResolvedLabel = cueModalResolvedId
    ? dbReceivers?.[cueModalResolvedId]?.label || cueModalResolvedId
    : null;

  const footer = (
    <>
      {step === 1 ? (
        <>
          <Button variant="outline" onClick={onClose} disabled={processing}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={handleProcess}
            loading={processing}
            disabled={!sourceId || !typeId || !file || processing}
          >
            Process
          </Button>
        </>
      ) : null}
      {step === 2 ? (
        <>
          <Button variant="outline" onClick={draftId ? onClose : () => setStep(1)}>
            {draftId ? "Cancel" : "Back"}
          </Button>
          <Button
            variant="primary"
            onClick={draftId ? goToFinalize : goToMatch}
            disabled={!allResolved || (draftId && !draft?.check.ok)}
          >
            Continue
          </Button>
        </>
      ) : null}
      {step === 3 ? (
        <>
          <Button variant="outline" onClick={() => setStep(2)}>
            Back
          </Button>
          <Button variant="primary" onClick={goToFinalize}>
            Continue
          </Button>
        </>
      ) : null}
      {step === 4 ? (
        <>
          <Button variant="outline" onClick={() => setStep(draftId ? 2 : 3)} disabled={saving}>
            Back
          </Button>
          <Button
            variant="primary"
            onClick={handleCreate}
            loading={saving}
            disabled={!name.trim() || !authCode.trim() || !protocol || saving}
          >
            {draftId ? "Create show" : "Create imported show"}
          </Button>
        </>
      ) : null}
    </>
  );

  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={onClose}
        title={draftId ? "Review a show draft" : "Import a show"}
        size="2xl"
        footer={footer}
      >
        <div className="flex flex-col gap-5">
          <StepsHeader
            steps={draftId ? DRAFT_STEPS : STEPS}
            current={step}
            progress={processing ? progress : null}
          />

          {step === 1 ? (
            <Step1SelectSource
              sources={IMPORT_SOURCES}
              sourceId={sourceId}
              onSelectSource={handleSelectSource}
              source={source}
              typeId={typeId}
              onSelectType={handleSelectType}
              type={type}
              file={file}
              onSelectFile={setFile}
              processing={processing}
              processError={processError}
            />
          ) : null}

          {step === 2 && draftId ? <DraftSummary draft={draft} error={draftError} /> : null}

          {step === 2 && (!draftId || draft?.check.ok) ? (
            <Step2ResolveReceivers
              conversion={conversion}
              resolutions={resolutions}
              dbReceivers={dbReceivers}
              onChangeResolution={handleChangeResolution}
              onOpenCueList={(key) => setCueModal({ open: true, key })}
            />
          ) : null}

          {step === 3 ? (
            <Step3MatchItems
              conversion={conversion}
              itemMatches={itemMatches}
              inventoryById={inventoryById}
              onOpenResolve={() => setResolveOpen(true)}
            />
          ) : null}

          {step === 4 ? (
            <Step3Finalize
              conversion={conversion}
              name={name}
              onNameChange={setName}
              authCode={authCode}
              onAuthCodeChange={setAuthCode}
              protocol={protocol}
              onProtocolChange={setProtocol}
              protocols={protocolKeys}
              audio={audio}
              onAudioChange={handleSelectAudio}
              track={draft?.draft.track ?? conversion?.track}
              saveError={saveError}
            />
          ) : null}
        </div>
      </Modal>

      <CueListModal
        isOpen={cueModal.open}
        onClose={() => setCueModal({ open: false, key: null })}
        receiver={cueModalReceiver}
        resolvedLabel={cueModalResolvedLabel}
      />

      <ResolveItemsModal
        isOpen={resolveOpen}
        onClose={() => setResolveOpen(false)}
        cues={conversion?.cues}
        itemMatches={itemMatches}
        onSetMatch={handleSetMatch}
      />
    </>
  );
}
