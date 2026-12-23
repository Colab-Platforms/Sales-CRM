/** The WhatsApp page with this lead's chat already open. */
export function whatsappChatHref(leadId: string): string {
  return `/dashboard/whatsapp?leadId=${encodeURIComponent(leadId)}`;
}
