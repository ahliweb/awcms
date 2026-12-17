/**
 * How a role picker presents a role the acting user may not hand out (ADR-0191,
 * `assignable` on the role read model; Amendment 3).
 *
 * Only in `enforce` is such a role DISABLED, with a visible reason. In `report`
 * and `off` the server still accepts the grant, so the role stays ENABLED and
 * carries a visible warning note instead; disabling it would block what the
 * server allows.
 *
 * `t` is injected so the i18n catalogue gate still sees each literal msgid.
 */
import type { GranterBoundMode } from "../../modules/identity-access/application/granter-bounds";

export type RolePickerRole = {
  id: string;
  roleCode: string;
  assignable: boolean;
};

/** Whether the picker must refuse the choice (only when the bound is enforced). */
export function rolePickerDisabled(
  mode: GranterBoundMode,
  role: RolePickerRole
): boolean {
  return mode === "enforce" && !role.assignable;
}

export function rolePickerNote(
  t: (msgid: string) => string,
  mode: GranterBoundMode
): string {
  if (mode === "enforce") return t("Gives more access than you hold");

  return mode === "report"
    ? t(
        "Gives more access than you hold; will be refused once enforcement is on"
      )
    : t("Gives more access than you hold; not enforced");
}

/** The option text: the code alone when assignable, else the code and the note. */
export function rolePickerLabel(
  t: (msgid: string) => string,
  mode: GranterBoundMode,
  role: RolePickerRole
): string {
  return role.assignable
    ? role.roleCode
    : `${role.roleCode} \u2014 ${rolePickerNote(t, mode)}`;
}
