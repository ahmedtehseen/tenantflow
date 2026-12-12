"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getTenantContext, assertTenantScoping, type TenantContext } from "@/lib/data/tenant";
import {
  normalizeEmail,
  isValidEmail,
  isValidInvitationRole,
  generateInvitationToken,
} from "@/lib/invitations/invitation-utils";
import type { OrgRole, InvitationRole } from "@/types/database";
import { userFacingError } from "@/lib/security/errors";
import { enforceRateLimit } from "@/lib/security/rate-limit-server";
import { RATE_LIMITS } from "@/lib/security/rate-limit";

export interface ActionState {
  error?: string | null;
  success?: string | null;
  organization?: TenantContext["currentOrg"];
}

const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ORG_ROLES: readonly OrgRole[] = ["owner", "admin", "member"];

function isOrgRole(value: unknown): value is OrgRole {
  return typeof value === "string" && (ORG_ROLES as readonly string[]).includes(value);
}

/**
 * Creates a new organization with the caller as creator.
 * The DB trigger on_organization_created automatically grants the creator 'owner' role.
 */
export async function createOrganizationAction(
  prevState: ActionState | null,
  formData: FormData,
): Promise<ActionState> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return { error: "You must be signed in to create an organization." };
  }

  const limited = await enforceRateLimit(RATE_LIMITS.createOrganization, user.id);
  if (limited) {
    return { error: limited };
  }

  const name = formData.get("name")?.toString().trim() ?? "";
  const rawSlug = formData.get("slug")?.toString().trim().toLowerCase() ?? "";

  if (!name || name.length < 1 || name.length > 120) {
    return { error: "Organization name must be between 1 and 120 characters." };
  }

  const slug = rawSlug || name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");

  if (!slug || slug.length < 2 || slug.length > 63 || !SLUG_REGEX.test(slug)) {
    return {
      error:
        "Slug must be 2-63 characters, lowercase alphanumeric with optional hyphens (e.g. 'acme-corp').",
    };
  }

  const { data: org, error } = await supabase
    .from("organizations")
    .insert({
      name,
      slug,
      created_by: user.id,
    })
    .select("id, slug")
    .single();

  if (error) {
    if (error.code === "23505") {
      return {
        error: `The slug "${slug}" is already taken. Please choose a different slug.`,
      };
    }
    return {
      error: userFacingError(error, "Failed to create organization.", "org.create"),
    };
  }

  revalidatePath("/", "layout");
  redirect(`/org/${org.slug}`);
}

/**
 * Updates organization details (name).
 * Requires 'owner' or 'admin' role.
 * Enforces tenant scoping and zero-knowledge isolation (ADRs 0001, 0003).
 */
export async function updateOrganizationAction(
  orgId: string,
  orgSlug: string,
  prevState: ActionState | null,
  formData: FormData,
): Promise<ActionState> {
  const context = await getTenantContext(orgSlug);
  assertTenantScoping(context, orgId);

  if (context.currentRole !== "owner" && context.currentRole !== "admin") {
    return { error: "You must be an owner or admin to update organization details." };
  }

  const name = formData.get("name")?.toString().trim() ?? "";

  if (!name || name.length < 1 || name.length > 120) {
    return { error: "Organization name must be between 1 and 120 characters." };
  }

  const supabase = await createClient();
  const { data: organization, error } = await supabase
    .from("organizations")
    .update({ name })
    .eq("id", orgId)
    .select("id,name,slug,created_by,created_at,updated_at")
    .maybeSingle();

  if (error || !organization) {
    return { error: error?.message || "Failed to update organization." };
  }

  revalidatePath(`/org/${orgSlug}`, "layout");
  return { success: "Organization updated successfully.", organization };
}

/**
 * Deletes an organization permanently.
 * Requires 'owner' role.
 * Enforces tenant scoping and zero-knowledge isolation (ADRs 0001, 0003).
 */
export async function deleteOrganizationAction(
  orgId: string,
  orgSlug: string,
  prevState: ActionState | null,
  formData: FormData,
): Promise<ActionState> {
  const context = await getTenantContext(orgSlug);
  assertTenantScoping(context, orgId);

  if (context.currentRole !== "owner") {
    return { error: "Only owners can delete an organization." };
  }

  const confirmationSlug = formData.get("confirmation")?.toString().trim() ?? "";

  if (confirmationSlug !== orgSlug) {
    return { error: "Confirmation slug does not match." };
  }

  const supabase = await createClient();
  const { error } = await supabase
    .from("organizations")
    .delete()
    .eq("id", orgId);

  if (error) {
    return {
      error: userFacingError(error, "Failed to delete organization.", "org.delete"),
    };
  }

  revalidatePath("/", "layout");
  redirect("/");
}

/**
 * Creates a token-backed invitation for an email address (ADR 0002).
 * Enforces dual verification and caller role checking (owner or admin).
 * Prevents user enumeration by never probing public.profiles directly.
 */
export async function createInvitationAction(
  orgId: string,
  orgSlug: string,
  prevState: ActionState | null,
  formData: FormData,
): Promise<ActionState & { invitationToken?: string }> {
  const context = await getTenantContext(orgSlug);
  assertTenantScoping(context, orgId);

  if (context.currentRole !== "owner" && context.currentRole !== "admin") {
    return { error: "You must be an owner or admin to invite members." };
  }

  const rawEmail = formData.get("email")?.toString() ?? "";
  const email = normalizeEmail(rawEmail);
  const rawRole = formData.get("role")?.toString().trim() ?? "member";

  if (!isValidEmail(email)) {
    return { error: "Please provide a valid email address." };
  }

  if (!isValidInvitationRole(rawRole)) {
    return { error: "Invalid role selected. Invitations can only be sent for admin or member roles." };
  }
  const role: InvitationRole = rawRole;

  const limited =
    (await enforceRateLimit(RATE_LIMITS.createInvitationPerUser, context.user.id)) ??
    (await enforceRateLimit(RATE_LIMITS.createInvitationPerOrg, orgId));
  if (limited) {
    return { error: limited };
  }

  const supabase = await createClient();

  // 1. Check if the user is already a member of this organization
  const { data: existingMember } = await supabase
    .from("organization_members")
    .select("user_id, profiles!inner(email)")
    .eq("organization_id", orgId)
    .ilike("profiles.email", email)
    .maybeSingle();

  if (existingMember) {
    return { error: "User is already a member of this organization." };
  }

  // 2. Check if an active, unrevoked, unexpired invitation already exists
  const nowIso = new Date().toISOString();
  const { data: existingInvite } = await supabase
    .from("organization_invitations")
    .select("id")
    .eq("organization_id", orgId)
    .ilike("email", email)
    .is("accepted_at", null)
    .is("revoked_at", null)
    .gt("expires_at", nowIso)
    .maybeSingle();

  if (existingInvite) {
    return { error: "An active invitation already exists for this email." };
  }

  // 3. Generate crypto token and insert invitation
  const token = generateInvitationToken();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

  const { error: insertError } = await supabase
    .from("organization_invitations")
    .insert({
      organization_id: orgId,
      email,
      role,
      token,
      invited_by: context.user.id,
      expires_at: expiresAt,
    });

  if (insertError) {
    if (insertError.code === "23505") {
      return { error: "An active invitation already exists for this email." };
    }
    return {
      error: userFacingError(insertError, "Failed to create invitation.", "invitations.create"),
    };
  }

  revalidatePath(`/org/${orgSlug}/members`, "page");
  return {
    success: `Invitation created for ${email}.`,
    invitationToken: token,
  };
}

/**
 * Revokes a pending invitation (ADR 0002).
 * Caller must be 'owner' or 'admin' of the organization.
 */
export async function revokeInvitationAction(
  invitationId: string,
  orgId: string,
  orgSlug: string,
): Promise<ActionState> {
  const context = await getTenantContext(orgSlug);
  assertTenantScoping(context, orgId);

  if (context.currentRole !== "owner" && context.currentRole !== "admin") {
    return { error: "You must be an owner or admin to revoke invitations." };
  }

  const supabase = await createClient();
  const { error: revokeError } = await supabase
    .from("organization_invitations")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", invitationId)
    .eq("organization_id", orgId);

  if (revokeError) {
    return {
      error: userFacingError(revokeError, "Failed to revoke invitation.", "invitations.revoke"),
    };
  }

  revalidatePath(`/org/${orgSlug}/members`, "page");
  return { success: "Invitation revoked successfully." };
}

const INVITATION_UNAVAILABLE = "Invalid, expired, or revoked invitation.";

const ACCEPT_INVITATION_ERRORS: Record<string, string> = {
  invitation_requires_sign_in: "You must be signed in to accept an invitation.",
  invitation_unavailable: INVITATION_UNAVAILABLE,
  invitation_email_mismatch:
    "This invitation was sent to a different email address. Sign in with the invited email to accept it.",
  invitation_email_unconfirmed:
    "Confirm your email address before accepting this invitation.",
};

/**
 * Accepts a pending invitation using its unique token (ADR 0002).
 *
 * Runs as the signed-in user through public.accept_organization_invitation,
 * which locks the invitation row, checks that it is still active, checks that
 * the caller's confirmed email matches the invited address, and then adds the
 * membership and marks the invitation accepted in one transaction (security
 * review H2). No service-role client is involved.
 */
export async function acceptInvitationAction(
  token: string,
): Promise<ActionState & { orgSlug?: string }> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return { error: ACCEPT_INVITATION_ERRORS.invitation_requires_sign_in };
  }

  if (!token || typeof token !== "string" || !token.trim()) {
    return { error: INVITATION_UNAVAILABLE };
  }

  const { data: orgSlug, error } = await supabase.rpc(
    "accept_organization_invitation",
    { p_token: token.trim() },
  );

  if (error || typeof orgSlug !== "string" || !orgSlug) {
    const known = error?.message ? ACCEPT_INVITATION_ERRORS[error.message] : undefined;
    if (known) {
      return { error: known };
    }
    return {
      error: userFacingError(error, INVITATION_UNAVAILABLE, "invitations.accept"),
    };
  }

  revalidatePath("/", "layout");
  revalidatePath(`/org/${orgSlug}`, "layout");

  return {
    success: "Joined organization successfully.",
    orgSlug,
  };
}

/**
 * @deprecated Direct member addition via profiles query is deprecated in favor of token-based invitations (ADR 0002).
 * Delegates directly to createInvitationAction without querying public.profiles.
 */
export async function addMemberAction(
  orgId: string,
  orgSlug: string,
  prevState: ActionState | null,
  formData: FormData,
): Promise<ActionState> {
  return createInvitationAction(orgId, orgSlug, prevState, formData);
}

/**
 * Updates a member's role.
 * Governed by tenant scoping and role authority:
 * owners can update anyone; admins cannot update owners or grant ownership.
 */
export async function updateMemberRoleAction(
  orgId: string,
  orgSlug: string,
  targetUserId: string,
  newRole: OrgRole,
): Promise<ActionState> {
  const context = await getTenantContext(orgSlug);
  assertTenantScoping(context, orgId);

  if (context.currentRole !== "owner" && context.currentRole !== "admin") {
    return { error: "You must be an owner or admin to update member roles." };
  }

  // Server actions can be called with any payload, so check the role at
  // runtime rather than trusting the TypeScript type (security review L2).
  if (!isOrgRole(newRole)) {
    return { error: "Invalid role selected." };
  }

  if (newRole === "owner" && context.currentRole !== "owner") {
    return { error: "Only owners can assign the owner role." };
  }

  const supabase = await createClient();

  // If caller is admin, prevent modifying an owner
  if (context.currentRole === "admin") {
    const { data: targetMember } = await supabase
      .from("organization_members")
      .select("role")
      .eq("organization_id", orgId)
      .eq("user_id", targetUserId)
      .maybeSingle();

    if (targetMember?.role === "owner") {
      return { error: "Admins cannot modify an owner's role." };
    }
  }

  const { error } = await supabase
    .from("organization_members")
    .update({ role: newRole })
    .eq("organization_id", orgId)
    .eq("user_id", targetUserId);

  if (error) {
    return {
      error: userFacingError(error, "Failed to update member role.", "members.updateRole"),
    };
  }

  revalidatePath(`/org/${orgSlug}/members`, "page");
  return { success: `Member role updated to ${newRole}.` };
}

/**
 * Removes a member from an organization.
 * DB trigger prevent_last_owner_removal ensures at least one owner remains.
 */
export async function removeMemberAction(
  orgId: string,
  orgSlug: string,
  targetUserId: string,
): Promise<ActionState> {
  const context = await getTenantContext(orgSlug);
  assertTenantScoping(context, orgId);

  if (context.currentRole !== "owner" && context.currentRole !== "admin") {
    return { error: "You must be an owner or admin to remove members." };
  }

  const supabase = await createClient();

  // If caller is admin, prevent removing an owner
  if (context.currentRole === "admin") {
    const { data: targetMember } = await supabase
      .from("organization_members")
      .select("role")
      .eq("organization_id", orgId)
      .eq("user_id", targetUserId)
      .maybeSingle();

    if (targetMember?.role === "owner") {
      return { error: "Admins cannot remove an owner." };
    }
  }

  const { error } = await supabase
    .from("organization_members")
    .delete()
    .eq("organization_id", orgId)
    .eq("user_id", targetUserId);

  if (error) {
    return {
      error: userFacingError(error, "Failed to remove member.", "members.remove"),
    };
  }

  revalidatePath(`/org/${orgSlug}/members`, "page");
  return { success: "Member removed from organization." };
}

/**
 * Self-removal / leaving an organization.
 */
export async function leaveOrganizationAction(
  orgId: string,
): Promise<ActionState> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return { error: "You must be signed in." };
  }

  const { error } = await supabase
    .from("organization_members")
    .delete()
    .eq("organization_id", orgId)
    .eq("user_id", user.id);

  if (error) {
    return {
      error: userFacingError(error, "Failed to leave organization.", "members.leave"),
    };
  }

  revalidatePath("/", "layout");
  redirect("/");
}
