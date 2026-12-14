import { Card, CardHeader } from "@/design";
import ReceiverUsbPanel from "./ReceiverUsbPanel";
import OtaFlashPanel from "./OtaFlashPanel";
import DongleFlashPanel from "./DongleFlashPanel";

function FlashCard({ title, eyebrow, children }) {
  return (
    <Card padding="md" className="min-w-0">
      <CardHeader title={title} eyebrow={eyebrow} />
      {children}
    </Card>
  );
}

export default function FlashSection() {
  return (
    <div className="grid grid-cols-1 gap-4">
      <FlashCard title="Receiver over USB" eyebrow="Omni or dedicated receiver">
        <ReceiverUsbPanel />
      </FlashCard>
      <FlashCard
        title="OTA firmware flash"
        eyebrow="Receiver update"
      >
        <OtaFlashPanel />
      </FlashCard>

      <FlashCard
        title="Base firmware update"
        eyebrow="Host-side flash"
      >
        <DongleFlashPanel />
      </FlashCard>
    </div>
  );
}
