/**
 * The visible reason a role picker gives for a role the acting user may not
 * hand out (ADR-0191, `assignable` on the role read model).
 *
 * Pickers MARK such a role (disabled, with this text) rather than hide it, so
 * the administrator sees the role exists and why it is out of reach. While the
 * grant bound is not yet enforced the server still accepts the grant, so the
 * text says the rule is not enforced yet instead of claiming a refusal.
 *
 * `t` is injected so the i18n catalogue gate still sees each literal msgid.
 */
import type { GranterBoundMode } from "../../modules/identity-access/application/granter-bounds";

export type RolePickerRole = {
  id: string;
  roleCode: string;
  assignable: boolean;
};

export function rolePickerNote(
  t: (msgid: string) => string,
  mode: GranterBoundMode
): string {
  return mode === "enforce"
    ? t("Gives more access than you hold")
    : t("Gives more access than you hold (not enforced yet)");
}

/** The option text: the code alone when assignable, else the code and the reason. */
export function rolePickerLabel(
  t: (msgid: string) => string,
  mode: GranterBoundMode,
  role: RolePickerRole
): string {
  return role.assignable
    ? role.roleCode
    : `${role.roleCode} — ${rolePickerNote(t, mode)}`;
}
