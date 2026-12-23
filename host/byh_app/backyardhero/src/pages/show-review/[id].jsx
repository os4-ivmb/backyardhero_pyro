import Head from "next/head";
import { useEffect, useState } from "react";
import { asyncConfirm } from "@/components/common/AsyncPrompt";
import ImportShowModal from "@/components/console/import/ImportShowModal";
import { Button, Card } from "@/design";
import useAppStore from "@/store/useAppStore";
import { caps } from "@/util/profile";

export function getServerSideProps({ params, res }) {
  if (caps.db !== "sqlite" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(params.id)) {
    return { notFound: true };
  }
  res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "private, no-store");
  return { props: { id: params.id } };
}

function Review({ id }) {
  const [status, setStatus] = useState("loading");
  const [discarding, setDiscarding] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    // Even a fetch causes Zustand to persist the staged show ID. This review
    // window must never write an older selection over the Console's selection.
    const persist = useAppStore.persist;
    const storage = persist?.getOptions().storage;
    if (storage) persist.setOptions({ storage: { ...storage, setItem() {} } });
    let current = true;
    // System config includes both receiver definitions and protocol choices.
    const { fetchSystemConfig, fetchInventory } = useAppStore.getState();
    Promise.all([fetchSystemConfig(), fetchInventory()]).then(([, inventory]) => {
      if (current) setStatus(inventory !== false && useAppStore.getState().systemConfig?.receivers ? "open" : "failed");
    });
    return () => {
      current = false;
      if (storage) persist.setOptions({ storage });
    };
  }, []);

  async function discard() {
    if (!(await asyncConfirm({
      title: "Discard this draft?",
      message: "This removes the draft from Backyard Hero. Saved shows stay unchanged.",
      okLabel: "Discard draft", destructive: true,
    }))) return;
    setDiscarding(true);
    const removed = await useAppStore.getState().discardAgentDraft(id);
    if (removed) setStatus("discarded");
    else setError("Could not discard the draft. Try again.");
    setDiscarding(false);
  }

  if (status === "open") {
    return <ImportShowModal isOpen draftId={id}
      onImported={() => setStatus("created")}
      onClose={() => setStatus(previous => previous === "created" ? previous : "closed")} />;
  }

  return (
    <Card padding="lg" className="w-full max-w-md space-y-3" aria-live="polite">
      <p className="eyebrow">Backyard Hero · Show draft</p>
      {status === "loading" && <p>Opening review…</p>}
      {status === "failed" && <>
        <p role="alert">Could not load inventory or receivers.</p>
        <Button onClick={() => window.location.reload()}>Try again</Button>
      </>}
      {status === "created" && <>
        <h1 className="text-xl font-semibold">Show created</h1>
        <p>The show is in your Console library. It hasn’t been staged. You can close this window.</p>
      </>}
      {status === "discarded" && <p>Draft discarded. You can close this window.</p>}
      {status === "closed" && <>
        <h1 className="text-xl font-semibold">Review closed</h1>
        <p>You can close this window and review the draft later.</p>
        {error && <p className="text-danger-fg" role="alert">{error}</p>}
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" disabled={discarding} onClick={() => { setError(""); setStatus("open"); }}>Reopen review</Button>
          <Button variant="ghost" loading={discarding} onClick={discard}>Discard draft</Button>
        </div>
      </>}
    </Card>
  );
}

export default function ShowReview({ id }) {
  return <>
    <Head>
      <title>Show review · Backyard Hero</title>
      <meta name="robots" content="noindex,nofollow" />
    </Head>
    <main className="grid h-dvh place-items-center overflow-y-auto bg-surface-base p-4 text-sm text-fg-primary [overflow-wrap:anywhere] max-sm:[&_[role=dialog]]:p-1 [&_select]:min-w-0">
      <Review key={id} id={id} />
    </main>
  </>;
}
