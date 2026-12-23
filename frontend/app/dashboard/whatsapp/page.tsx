import { Suspense } from "react";
import { WhatsAppInboxView } from "@/components/whatsapp/inbox/whatsapp-inbox-view";

export default function WhatsAppPage() {
  // WhatsAppInboxView reads ?leadId= from the URL, which requires a Suspense boundary.
  return (
    <Suspense fallback={null}>
      <WhatsAppInboxView />
    </Suspense>
  );
}
