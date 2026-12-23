import enUS from "../../../../i18n/en-US.json";
import ruRU from "../../../../i18n/ru-RU.json";

// Owner, 12.12: English and Russian only; any other locale gets English.
function getBundle(locale?: string | null) {
  return locale?.toLowerCase().startsWith("ru") ? ruRU : enUS;
}

export function getWorkspaceInvitationEmailCopy(locale?: string | null) {
  return getBundle(locale).invitations.email;
}

export function getInvitationRoleLabel(locale: string | null, role: string) {
  const labels: Record<string, string> = getBundle(locale).team.roles;

  return role
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => (Object.hasOwn(labels, name) ? labels[name] : name))
    .join(", ");
}
