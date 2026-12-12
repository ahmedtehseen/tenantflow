"use server";

import { scheduleWebhookDispatch } from "@/lib/webhooks/schedule";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getTenantContext, assertTenantScoping } from "@/lib/data/tenant";
import {
  canTransitionTicket,
  canEditTicket,
  canReassignTicket,
} from "@/lib/tickets/lifecycle";
import {
  computeTicketSLADeadlines,
  evaluateStatusTransitionSLA,
  recalculateTicketSLA,
} from "#sla/ticket-sla";
import type { Ticket, TicketStatus, TicketPriority } from "@/types/database";
import {
  isSameTicketVersion,
  TICKET_VERSION_CONFLICT_MESSAGE,
} from "#tickets/versioning";

export interface TicketActionState {
  error?: string | null;
  success?: string | null;
  ticketId?: string;
  ticket?: Ticket;
  /** True when the save was refused because the ticket changed since the form loaded. */
  conflict?: boolean;
}

const VALID_STATUSES: TicketStatus[] = [
  "open",
  "in_progress",
  "resolved",
  "closed",
];
const VALID_PRIORITIES: TicketPriority[] = ["low", "medium", "high", "urgent"];
const MAX_DESCRIPTION_LENGTH = 10000;

/**
 * Creates a ticket within an organization.
 * Caller must be an authenticated member of the organization.
 */
interface ValidatedTicketData {
  title: string;
  description: string | null;
  status: TicketStatus;
  priority: TicketPriority;
  assigned_to: string | null;
}

async function validateTicketInput(
  formData: FormData,
  orgId: string,
  supabase: Awaited<ReturnType<typeof createClient>>,
): Promise<{ data?: ValidatedTicketData; error?: string }> {
  const title = formData.get("title")?.toString().trim() ?? "";
  const description = formData.get("description")?.toString().trim() ?? "";
  const status = (formData.get("status")?.toString().trim() ??
    "open") as TicketStatus;
  const priority = (formData.get("priority")?.toString().trim() ??
    "medium") as TicketPriority;
  const rawAssignedTo = formData.get("assigned_to")?.toString().trim() ?? "";
  const assigned_to = rawAssignedTo === "" ? null : rawAssignedTo;

  if (!title || title.length < 1 || title.length > 200) {
    return { error: "Ticket title must be between 1 and 200 characters." };
  }

  if (description.length > MAX_DESCRIPTION_LENGTH) {
    return {
      error: `Ticket description must be ${MAX_DESCRIPTION_LENGTH.toLocaleString("en-US")} characters or fewer.`,
    };
  }

  if (!VALID_STATUSES.includes(status)) {
    return { error: "Invalid status." };
  }

  if (!VALID_PRIORITIES.includes(priority)) {
    return { error: "Invalid priority." };
  }

  if (assigned_to) {
    const { data: isMember } = await supabase
      .from("organization_members")
      .select("user_id")
      .eq("organization_id", orgId)
      .eq("user_id", assigned_to)
      .maybeSingle();

    if (!isMember) {
      return {
        error: "The selected assignee is not a member of this organization.",
      };
    }
  }

  return {
    data: {
      title,
      description: description || null,
      status,
      priority,
      assigned_to,
    },
  };
}

export async function createTicketAction(
  orgId: string,
  orgSlug: string,
  prevState: TicketActionState | null,
  formData: FormData,
): Promise<TicketActionState> {
  const context = await getTenantContext(orgSlug);
  assertTenantScoping(context, orgId);

  const supabase = await createClient();
  const user = context.user;

  if (!user) {
    return { error: "You must be signed in to create a ticket." };
  }

  const validation = await validateTicketInput(formData, orgId, supabase);
  if (validation.error || !validation.data) {
    return { error: validation.error || "Invalid ticket data." };
  }

  // Load organization SLA policy (falls back gracefully if not configured)
  const { data: slaPolicy, error: policyError } = await supabase
    .from("organization_sla_policies")
    .select("*")
    .eq("organization_id", orgId)
    .maybeSingle();

  if (policyError) return { error: "Unable to load SLA policy." };

  const slaDeadlines = slaPolicy
    ? computeTicketSLADeadlines(new Date(), validation.data.priority, slaPolicy)
    : null;

  const { data: newTicket, error } = await supabase
    .from("tickets")
    .insert({
      organization_id: orgId,
      title: validation.data.title,
      description: validation.data.description,
      status: validation.data.status,
      priority: validation.data.priority,
      created_by: user.id,
      assigned_to: validation.data.assigned_to,
      ...(validation.data.status !== "open" && {
        first_responded_at: new Date().toISOString(),
      }),
      ...(["resolved", "closed"].includes(validation.data.status) && {
        resolved_at: new Date().toISOString(),
      }),
      ...(slaDeadlines && {
        first_response_due_at: slaDeadlines.first_response_due_at.toISOString(),
        resolution_due_at: slaDeadlines.resolution_due_at.toISOString(),
      }),
    })
    .select("id")
    .single();

  if (error) {
    console.error("[tickets] create failed:", error.message);
    return { error: "Failed to create ticket." };
  }

  // The "created" audit entry is written by a database trigger (security review M2).

  scheduleWebhookDispatch(orgId);
  revalidatePath(`/org/${orgSlug}/tickets`);
  revalidatePath(`/org/${orgSlug}`);
  return { success: "Ticket created successfully.", ticketId: newTicket.id };
}

/**
 * Updates ticket details (title, description, status, priority, assignee).
 */
export async function updateTicketAction(
  ticketId: string,
  orgId: string,
  orgSlug: string,
  prevState: TicketActionState | null,
  formData: FormData,
): Promise<TicketActionState> {
  const context = await getTenantContext(orgSlug);
  assertTenantScoping(context, orgId);

  const supabase = await createClient();
  const user = context.user;

  if (!user) {
    return { error: "You must be signed in." };
  }

  const validation = await validateTicketInput(formData, orgId, supabase);
  if (validation.error || !validation.data) {
    return { error: validation.error || "Invalid ticket data." };
  }

  const { data: ticket, error: fetchError } = await supabase
    .from("tickets")
    .select(
      "id, status, priority, title, description, created_by, assigned_to, created_at, updated_at, first_response_breached, resolution_breached, first_response_due_at, first_responded_at, resolution_due_at, resolved_at",
    )
    .eq("id", ticketId)
    .eq("organization_id", orgId)
    .maybeSingle();

  if (fetchError || !ticket) {
    return { error: "Ticket not found." };
  }

  // Optimistic concurrency against the version the form was rendered from. The
  // form submits every field, so saving stale values would silently revert a
  // teammate's change. Callers that omit the field keep the previous behavior.
  const expectedUpdatedAt = formData.get("expected_updated_at")?.toString();
  if (
    expectedUpdatedAt !== undefined &&
    !isSameTicketVersion(expectedUpdatedAt, ticket.updated_at)
  ) {
    return { error: TICKET_VERSION_CONFLICT_MESSAGE, conflict: true };
  }

  const editEval = canEditTicket(ticket, {
    id: user.id,
    role: context.currentRole,
  });
  if (!editEval.allowed) {
    return {
      error:
        editEval.reason || "You do not have permission to edit this ticket.",
    };
  }

  if (validation.data.assigned_to !== ticket.assigned_to) {
    const reassignEval = canReassignTicket(ticket, {
      id: user.id,
      role: context.currentRole,
    });
    if (!reassignEval.allowed) {
      return {
        error:
          reassignEval.reason ||
          "You do not have permission to reassign this ticket.",
      };
    }
  }

  if (validation.data.status !== ticket.status) {
    const evaluation = canTransitionTicket(ticket, validation.data.status, {
      id: user.id,
      role: context.currentRole,
    });

    if (!evaluation.allowed) {
      return { error: evaluation.reason || "Illegal status transition." };
    }
  }

  // Recalculate SLA deadlines from original created_at if priority changed
  let slaRecalcUpdate: Partial<ReturnType<typeof recalculateTicketSLA>> = {};
  if (validation.data.priority !== ticket.priority) {
    const { data: slaPolicy, error: policyError } = await supabase
      .from("organization_sla_policies")
      .select("*")
      .eq("organization_id", orgId)
      .maybeSingle();

    if (policyError) return { error: "Unable to load SLA policy." };
    if (slaPolicy) {
      slaRecalcUpdate = recalculateTicketSLA(
        { ...ticket, priority: validation.data.priority },
        slaPolicy,
        new Date(),
      );
    }
  }

  const slaMilestone = evaluateStatusTransitionSLA({
    fromStatus: ticket.status,
    toStatus: validation.data.status,
    transitionTime: new Date(),
    firstResponseDueAt:
      slaRecalcUpdate.first_response_due_at ?? ticket.first_response_due_at,
    firstRespondedAt: ticket.first_responded_at,
    resolutionDueAt:
      slaRecalcUpdate.resolution_due_at ?? ticket.resolution_due_at,
    resolvedAt: ticket.resolved_at,
  });

  const { data: savedTicket, error } = await supabase
    .from("tickets")
    .update({
      title: validation.data.title,
      description: validation.data.description,
      status: validation.data.status,
      priority: validation.data.priority,
      assigned_to: validation.data.assigned_to,
      ...slaRecalcUpdate,
      ...slaMilestone,
    })
    .eq("id", ticketId)
    .eq("organization_id", orgId)
    .eq("updated_at", ticket.updated_at)
    .select("*")
    .maybeSingle();

  if (error) {
    console.error("[tickets] update failed:", error.message);
    return { error: "Failed to update ticket." };
  }
  if (!savedTicket) {
    // Another write landed between our read and this update.
    return { error: TICKET_VERSION_CONFLICT_MESSAGE, conflict: true };
  }

  // Audit entries for the changed fields are written by a database trigger
  // (security review M2).

  scheduleWebhookDispatch(orgId);
  revalidatePath(`/org/${orgSlug}/tickets/${ticketId}`);
  revalidatePath(`/org/${orgSlug}/tickets`);
  return { success: "Ticket updated successfully.", ticket: savedTicket };
}

/**
 * Quickly updates a ticket's status.
 */
export async function updateTicketStatusAction(
  ticketId: string,
  orgId: string,
  orgSlug: string,
  newStatus: TicketStatus,
): Promise<TicketActionState> {
  const context = await getTenantContext(orgSlug);
  assertTenantScoping(context, orgId);

  const supabase = await createClient();
  const user = context.user;

  if (!user) {
    return { error: "You must be signed in." };
  }

  if (!VALID_STATUSES.includes(newStatus)) {
    return { error: "Invalid status." };
  }

  const { data: ticket, error: fetchError } = await supabase
    .from("tickets")
    .select(
      "id, status, updated_at, created_by, assigned_to, first_response_due_at, first_responded_at, resolution_due_at, resolved_at",
    )
    .eq("id", ticketId)
    .eq("organization_id", orgId)
    .maybeSingle();

  if (fetchError || !ticket) {
    return { error: "Ticket not found." };
  }

  const evaluation = canTransitionTicket(ticket, newStatus, {
    id: user.id,
    role: context.currentRole,
  });

  if (!evaluation.allowed) {
    return { error: evaluation.reason || "Illegal status transition." };
  }

  const slaMilestone = evaluateStatusTransitionSLA({
    fromStatus: ticket.status,
    toStatus: newStatus,
    transitionTime: new Date(),
    firstResponseDueAt: ticket.first_response_due_at,
    firstRespondedAt: ticket.first_responded_at,
    resolutionDueAt: ticket.resolution_due_at,
    resolvedAt: ticket.resolved_at,
  });

  const { data: savedTicket, error } = await supabase
    .from("tickets")
    .update({ status: newStatus, ...slaMilestone })
    .eq("id", ticketId)
    .eq("organization_id", orgId)
    .eq("updated_at", ticket.updated_at)
    .select("id")
    .maybeSingle();

  if (error) {
    console.error("[tickets] status update failed:", error.message);
    return { error: "Failed to change the ticket status." };
  }
  if (!savedTicket) {
    return { error: "Ticket changed. Refresh and try again." };
  }

  scheduleWebhookDispatch(orgId);
  revalidatePath(`/org/${orgSlug}/tickets/${ticketId}`);
  revalidatePath(`/org/${orgSlug}/tickets`);
  return { success: `Status changed to ${newStatus}.` };
}

/**
 * Deletes a ticket.
 * Allowed for ticket creator or org owners/admins (RLS).
 */
export async function deleteTicketAction(
  ticketId: string,
  orgId: string,
  orgSlug: string,
  shouldRedirect: boolean = false,
): Promise<TicketActionState> {
  const context = await getTenantContext(orgSlug);
  assertTenantScoping(context, orgId);

  const supabase = await createClient();
  const user = context.user;

  if (!user) {
    return { error: "You must be signed in." };
  }

  const { error } = await supabase
    .from("tickets")
    .delete()
    .eq("id", ticketId)
    .eq("organization_id", orgId);

  if (error) {
    console.error("[tickets] delete failed:", error.message);
    return { error: "Failed to delete ticket." };
  }

  revalidatePath(`/org/${orgSlug}/tickets`);
  revalidatePath(`/org/${orgSlug}`);

  if (shouldRedirect) {
    redirect(`/org/${orgSlug}/tickets`);
  }

  return { success: "Ticket deleted successfully." };
}
