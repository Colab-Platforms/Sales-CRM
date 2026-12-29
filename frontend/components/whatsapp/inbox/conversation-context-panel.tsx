"use client";

import { useQuery } from "@tanstack/react-query";
import axios from "axios";
import { toast } from "sonner";
import { useState } from "react";
import {
  Archive,
  ArchiveRestore,
  Bot,
  ClipboardList,
  Mail,
  MessageCircle,
  Pencil,
  Phone,
  ShoppingCart,
  User as UserIcon,
  UserPlus,
  UserX,
  Zap,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useConversationCustomer } from "@/hooks/useConversationCustomer";
import { whatsappConversationKeys } from "@/lib/api-client/queries/whatsapp-conversation.queries";
import { whatsappHistoryKeys } from "@/lib/api-client/queries/whatsapp-history.queries";
import { CreateLeadDialog } from "@/components/leads/create-lead-dialog";
import { EditLeadDialog } from "@/components/leads/edit-lead-dialog";
import { useAuthStore } from "@/stores/auth-store";
import { conversationDetailQueryOptions, orderDraftQueryOptions } from "@/lib/api-client/queries/whatsapp-conversation.queries";
import {
  useAssignConversationMutation,
  useConfirmOrderDraftMutation,
  useHandoffConversationMutation,
  useReturnConversationToAiMutation,
} from "@/lib/api-client/mutations/whatsapp-conversation.mutations";
import { getErrorMessage } from "@/lib/api-client/client";
import { formatMoney, formatDateTime } from "@/lib/order-status";
import { LEAD_PRIORITY_LABELS } from "@/lib/customer-status";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { DetailField, DetailGrid } from "@/components/orders/detail-field";
import { Skeleton } from "@/components/ui/skeleton";
import { CustomerStatusBadge } from "@/components/customers/customer-status-badge";
import { NextBestActionCard } from "@/components/customers/next-best-action-card";
import { CustomerOrdersList } from "@/components/customers/customer-orders-list";
import type { Customer360 } from "@/lib/api-client/types/customers.types";
import { useIsAiAdoption } from "@/lib/workspace";

function AiHandoffCard({ leadId }: { leadId: string }) {
  const { data, isPending, error } = useQuery(conversationDetailQueryOptions(leadId));
  const currentUser = useAuthStore((s) => s.user);
  const assign = useAssignConversationMutation();
  const handoff = useHandoffConversationMutation();
  const returnToAi = useReturnConversationToAiMutation();
  const isAi = useIsAiAdoption(); // that side has no automatic replies: only who the chat is assigned to

  return (
    <Card className="shrink-0">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          {data?.mode === "AI" ? <Bot className="size-4" /> : <UserIcon className="size-4" />}
          {isAi ? "Assigned to" : "Conversation Mode"}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {isPending ? (
          <Skeleton className="h-16 w-full" />
        ) : axios.isAxiosError(error) && error.response?.status === 404 ? (
          // Never actually an error: this customer has simply never had a WhatsApp conversation start
          // (no inbound message yet) - a normal, common state, not something to show as a failure.
          <p className="text-sm text-muted-foreground">No WhatsApp conversation yet for this customer.</p>
        ) : error || !data ? (
          <p className="text-sm text-destructive">{getErrorMessage(error, "Could not load conversation.")}</p>
        ) : (
          <>
            <div className="flex items-center justify-between">
              {isAi ? null : <Badge className={data.mode === "AI" ? "bg-violet-500/10 text-violet-600 dark:text-violet-400" : ""} variant={data.mode === "AI" ? "default" : "secondary"}>
                {data.mode === "AI" ? "AI is replying" : "Human handling"}
              </Badge>}
              <span className="text-xs text-muted-foreground">{data.assignedTo ? `Assigned: ${data.assignedTo.name}` : "Unassigned"}</span>
            </div>

            {!data.assignedTo && currentUser ? (
              <Button
                size="sm"
                variant="outline"
                className="w-full"
                disabled={assign.isPending}
                onClick={() =>
                  assign.mutate(
                    { leadId, variables: { userId: currentUser.id } },
                    { onError: (err) => toast.error(getErrorMessage(err, "Could not assign.")) },
                  )
                }
              >
                {assign.isPending ? "Assigning..." : "Assign to me"}
              </Button>
            ) : null}

            {isAi ? null : data.mode === "AI" ? (
              <Button
                size="sm"
                variant="outline"
                className="w-full"
                disabled={handoff.isPending}
                onClick={() => handoff.mutate({ leadId, variables: undefined }, { onSuccess: () => toast.success("Handed off to you."), onError: (err) => toast.error(getErrorMessage(err, "Could not hand off.")) })}
              >
                {handoff.isPending ? "Taking over..." : "Take over from AI"}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                className="w-full"
                disabled={returnToAi.isPending || !data.assignedTo}
                title={!data.assignedTo ? "Assign this conversation to a salesperson first" : undefined}
                onClick={() => returnToAi.mutate({ leadId, variables: undefined }, { onSuccess: () => toast.success("Returned to AI."), onError: (err) => toast.error(getErrorMessage(err, "Could not enable AI mode.")) })}
              >
                {returnToAi.isPending ? "Enabling AI..." : "Return to AI"}
              </Button>
            )}

            {data.lastAiHandoffReason ? <p className="text-xs text-muted-foreground">Last AI handoff: {data.lastAiHandoffReason}</p> : null}
            {!data.aiSuggestedReply ? null : (
              <div className="sketch-outline border-violet-500/30 bg-violet-500/10 p-2.5 text-xs">
                <p className="font-medium text-violet-700 dark:text-violet-400">AI-drafted reply (this provider can&apos;t auto-send it):</p>
                <p className="mt-1">{data.aiSuggestedReply}</p>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function OrderDraftCard({ leadId }: { leadId: string }) {
  const { data, isPending } = useQuery(orderDraftQueryOptions(leadId));
  const confirm = useConfirmOrderDraftMutation();

  if (isPending) return <Skeleton className="h-32 w-full shrink-0" />;
  const draft = data?.orderDraft;
  if (!draft || !draft.productId) return null;

  const quantity = draft.quantity ?? 0;
  const unitPrice = Number(draft.unitPrice ?? 0);
  const subtotal = (unitPrice * quantity).toFixed(2);
  const canConfirm = data?.orderState === "ORDER_REVIEW" || data?.orderState === "CUSTOMER_CONFIRMED";

  return (
    <Card className="shrink-0">
      <CardHeader>
        <CardTitle>AI Order Draft</CardTitle>
        <CardDescription>{data?.orderState.replace(/_/g, " ")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-1.5 text-sm">
        <div className="flex justify-between"><span className="text-muted-foreground">Product</span><span>{draft.productName ?? "—"}{draft.variantName ? ` (${draft.variantName})` : ""}</span></div>
        <div className="flex justify-between"><span className="text-muted-foreground">Quantity</span><span>{quantity || "—"}</span></div>
        <div className="flex justify-between"><span className="text-muted-foreground">Price</span><span>{draft.unitPrice ? formatMoney(draft.unitPrice) : "—"}</span></div>
        <div className="flex justify-between font-medium"><span>Subtotal</span><span>{formatMoney(subtotal)}</span></div>
        <div className="flex justify-between"><span className="text-muted-foreground">Payment</span><span>{draft.paymentMethod ?? "—"}</span></div>
        <div className="flex justify-between"><span className="text-muted-foreground">Address</span><span className="text-right">{[draft.addressLine, draft.city, draft.state, draft.pincode].filter(Boolean).join(", ") || "—"}</span></div>

        <Button
          size="sm"
          className="mt-2 w-full"
          disabled={!canConfirm || confirm.isPending}
          onClick={() =>
            confirm.mutate(
              { leadId },
              { onSuccess: () => toast.success("Order created."), onError: (err) => toast.error(getErrorMessage(err, "Could not create the order.")) },
            )
          }
        >
          {confirm.isPending ? "Creating..." : "Confirm order"}
        </Button>
      </CardContent>
    </Card>
  );
}

function ActionsCard({
  data,
  canSendWhatsApp,
  onSendWhatsApp,
  onCreateOrder,
  canCreateOrder,
  createOrderBlockedReason,
  onRetryCreateOrderAccess,
  isArchived,
  onDeleteChat,
  onDeleteCustomer,
  onAddContact,
  onEditContact,
}: {
  data: Customer360 | null | undefined;
  canSendWhatsApp: boolean;
  onSendWhatsApp: () => void;
  onCreateOrder: () => void;
  canCreateOrder: boolean;
  createOrderBlockedReason?: string | null;
  /** Offered next to the blocked reason when the access decision itself failed to load. */
  onRetryCreateOrderAccess?: () => void;
  isArchived: boolean;
  onDeleteChat: () => void;
  onDeleteCustomer: () => void;
  onAddContact: () => void;
  onEditContact: () => void;
}) {
  const isAi = useIsAiAdoption(); // no orders on that side
  return (
    <Card className="shrink-0">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Zap className="size-4" />
          Actions
        </CardTitle>
      </CardHeader>
      <CardContent className="grid grid-cols-2 gap-2">
        {/* Part 4 (WhatsApp Inbox): reuses the exact same Lead create/update APIs and dialogs the
            Leads page already uses (CreateLeadDialog/EditLeadDialog, POST/PATCH /leads) - never a
            second contact model or a duplicate customer record.

            Button's own base classes are `shrink-0 whitespace-nowrap` (correct for a button sitting
            next to other inline content) - but here each button IS the full grid cell, so those two
            defaults are exactly what caused "Rename / Edit Contact" to force its column wider than
            the narrow sidebar and get clipped by the Card's overflow-hidden. min-w-0 lets a grid item
            shrink below its text's natural width; whitespace-normal then lets that text wrap onto a
            second line instead of overflowing. w-full + h-auto/min-h-8 keeps every button filling its
            cell at a consistent height whether its label wraps or not. */}
        <Button size="sm" variant="outline" className="h-auto min-h-8 w-full min-w-0 justify-center py-1.5 text-center leading-tight whitespace-normal" onClick={onAddContact}>
          <UserPlus data-icon="inline-start" />
          Add Contact
        </Button>
        <Button size="sm" variant="outline" className="h-auto min-h-8 w-full min-w-0 justify-center py-1.5 text-center leading-tight whitespace-normal" onClick={onEditContact} disabled={!data || Boolean(data.readOnly)}>
          <Pencil data-icon="inline-start" />
          Rename / Edit Contact
        </Button>
        <Button size="sm" className="h-auto min-h-8 w-full min-w-0 justify-center py-1.5 text-center leading-tight whitespace-normal" onClick={onSendWhatsApp} disabled={!canSendWhatsApp}>
          <MessageCircle data-icon="inline-start" />
          Send WhatsApp
        </Button>
        {isAi ? null : (
          <Button size="sm" variant="outline" className="h-auto min-h-8 w-full min-w-0 justify-center py-1.5 text-center leading-tight whitespace-normal" onClick={onCreateOrder} disabled={!canCreateOrder} title={!canCreateOrder ? createOrderBlockedReason ?? undefined : undefined}>
            <ShoppingCart data-icon="inline-start" />
            Create Order
          </Button>
        )}
        <Button size="sm" variant="outline" className="h-auto min-h-8 w-full min-w-0 justify-center py-1.5 text-center leading-tight whitespace-normal" onClick={onDeleteChat} disabled={!data || Boolean(data.readOnly)}>
          {isArchived ? <ArchiveRestore data-icon="inline-start" /> : <Archive data-icon="inline-start" />}
          {isArchived ? "Restore Chat" : "Delete Chat"}
        </Button>
        <Button
          size="sm"
          variant="outline"
          className="h-auto min-h-8 w-full min-w-0 justify-center py-1.5 text-center leading-tight whitespace-normal text-destructive hover:bg-destructive/10 hover:text-destructive"
          onClick={onDeleteCustomer}
          disabled={!data || Boolean(data.readOnly)}
        >
          <UserX data-icon="inline-start" />
          Delete Customer
        </Button>
        {!isAi && !canCreateOrder && createOrderBlockedReason ? (
          <div className="col-span-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="create-order-blocked">
            <span>{createOrderBlockedReason}</span>
            {onRetryCreateOrderAccess ? <button type="button" className="font-medium text-primary hover:underline" onClick={onRetryCreateOrderAccess}>Retry</button> : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function CustomerCard({ customer }: { customer: Customer360 }) {
  const { profile } = customer;
  return (
    <Card className="shrink-0">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <UserIcon className="size-4" />
          Customer
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <p className="text-base font-semibold">{profile.name}</p>
          <CustomerStatusBadge status={profile.workingStatus} />
          <Badge variant="outline">{LEAD_PRIORITY_LABELS[profile.priority]}</Badge>
        </div>
        <div className="space-y-1 text-sm">
          <p className="flex items-center gap-2">
            <Phone className="size-3.5 shrink-0 text-muted-foreground" />
            <span>{profile.mobile ?? "—"}</span>
          </p>
          <p className="flex items-center gap-2">
            <Mail className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{profile.email ?? "—"}</span>
          </p>
        </div>
        <p className="text-xs text-muted-foreground">Lead #{profile.leadNumber}</p>
      </CardContent>
    </Card>
  );
}

function CustomerDetailsCard({ customer }: { customer: Customer360 }) {
  const { profile } = customer;
  return (
    <Card className="shrink-0">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <ClipboardList className="size-4" />
          Customer Details
        </CardTitle>
      </CardHeader>
      <CardContent>
        <DetailGrid compact>
          <DetailField label="Source">{profile.source?.name ?? "—"}</DetailField>
          <DetailField label="Assigned salesperson">{profile.owner?.name ?? "—"}</DetailField>
          <DetailField label="Last activity">{formatDateTime(profile.lastActivityAt)}</DetailField>
          <DetailField label="Last contacted">{formatDateTime(profile.lastContactedAt)}</DetailField>
          <DetailField label="Customer since">{formatDateTime(profile.createdAt)}</DetailField>
        </DetailGrid>
      </CardContent>
    </Card>
  );
}

export function ConversationContextPanel({
  leadId,
  canSendWhatsApp,
  onSendWhatsApp,
  onCreateOrder,
  canCreateOrder,
  createOrderBlockedReason,
  onRetryCreateOrderAccess,
  isArchived,
  onDeleteChat,
  onDeleteCustomer,
}: {
  leadId: string;
  canSendWhatsApp: boolean;
  onSendWhatsApp: () => void;
  onCreateOrder: () => void;
  /** Server decision for this chat. Omitted = the previous rule (an editable Customer 360 record). */
  canCreateOrder?: boolean;
  createOrderBlockedReason?: string | null;
  onRetryCreateOrderAccess?: () => void;
  isArchived: boolean;
  onDeleteChat: () => void;
  onDeleteCustomer: () => void;
}) {
  const { data, isLoading, error, notFound, refetch, isFetching } = useConversationCustomer(leadId);
  const queryClient = useQueryClient();
  const isAi = useIsAiAdoption();
  const [addContactOpen, setAddContactOpen] = useState(false);
  const [editContactOpen, setEditContactOpen] = useState(false);

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto p-3">
      {/* Required hierarchy: CUSTOMER, ACTIONS, CUSTOMER DETAILS, NEXT BEST ACTION, ORDERS,
          CONVERSATION MODE. AI Order Draft (a separate, existing AI order-taking feature, not part
          of this hierarchy) is kept after it rather than removed. */}
      {isLoading ? (
        <>
          <Skeleton className="h-24 w-full shrink-0" />
          <Skeleton className="h-28 w-full shrink-0" />
        </>
      ) : notFound ? (
        // A genuine contact with no CRM customer: say so honestly and offer to create one (never the misleading "Customer not found").
        <Card className="shrink-0" data-testid="no-customer-linked">
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><UserPlus className="size-4" />No customer record yet</CardTitle>
            <CardDescription>This WhatsApp contact is not linked to a customer in the CRM.</CardDescription>
          </CardHeader>
          <CardContent>
            <Button size="sm" className="w-full" onClick={() => setAddContactOpen(true)}>Create customer</Button>
          </CardContent>
        </Card>
      ) : error || !data ? (
        <>
        <div role="alert" className="shrink-0 space-y-2 rounded-md border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive" data-testid="customer-panel-error">
          <p>{error ?? "Could not load this customer."}</p>
          <Button size="sm" variant="outline" disabled={isFetching} onClick={() => refetch()}>{isFetching ? "Retrying…" : "Try again"}</Button>
        </div>
        <ActionsCard
          data={null}
          canSendWhatsApp={canSendWhatsApp}
          onSendWhatsApp={onSendWhatsApp}
          onCreateOrder={onCreateOrder}
          canCreateOrder={canCreateOrder ?? false}
          createOrderBlockedReason={createOrderBlockedReason}
          onRetryCreateOrderAccess={onRetryCreateOrderAccess}
          isArchived={isArchived}
          onDeleteChat={onDeleteChat}
          onDeleteCustomer={onDeleteCustomer}
          onAddContact={() => {}}
          onEditContact={() => {}}
        />
        </>
      ) : (
        <>
          {data.readOnly ? (
            <p className="shrink-0 rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground" data-testid="read-only-note">
              This customer belongs to another team. You can see their details and orders and reply on WhatsApp; editing, orders and removing are available to their team.
            </p>
          ) : null}
          <CustomerCard customer={data} />
          <ActionsCard
            data={data}
            canSendWhatsApp={canSendWhatsApp}
            onSendWhatsApp={onSendWhatsApp}
            onCreateOrder={onCreateOrder}
            canCreateOrder={canCreateOrder ?? !data.readOnly}
            createOrderBlockedReason={createOrderBlockedReason}
            onRetryCreateOrderAccess={onRetryCreateOrderAccess}
            isArchived={isArchived}
            onDeleteChat={onDeleteChat}
            onDeleteCustomer={onDeleteCustomer}
            onAddContact={() => setAddContactOpen(true)}
            onEditContact={() => setEditContactOpen(true)}
          />
          <CustomerDetailsCard customer={data} />
          {isAi ? null : <NextBestActionCard nba={data.nextBestAction} compact />}
          {isAi ? null : <CustomerOrdersList orders={data.orders} compact />}
        </>
      )}
      <AiHandoffCard leadId={leadId} />
      {isAi ? null : <OrderDraftCard leadId={leadId} />}

      <CreateLeadDialog
        open={addContactOpen}
        onOpenChange={setAddContactOpen}
        onDone={() => {
          setAddContactOpen(false);
          // a customer created from this panel shows up immediately: refresh this conversation's customer and the Inbox list
          void queryClient.invalidateQueries({ queryKey: whatsappConversationKeys.all });
          void queryClient.invalidateQueries({ queryKey: whatsappHistoryKeys.all });
        }}
      />
      <EditLeadDialog leadId={leadId} open={editContactOpen} onOpenChange={setEditContactOpen} onDone={() => setEditContactOpen(false)} />
    </div>
  );
}
