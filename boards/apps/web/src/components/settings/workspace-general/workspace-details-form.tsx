import { useWorkspaceAutosave } from "@/components/settings/workspace-general/use-workspace-autosave";
import { WorkspaceDetailsSection } from "@/components/settings/workspace-general/workspace-details-section";

type WorkspaceDetailsFormProps = {
  workspaceId: string | undefined;
  name: string | undefined;
  description: string;
  canEdit: boolean;
};

// Render it with key={workspaceId}: the timer, the queue and the typed text
// belong to one workspace, and the pending edit is saved there on unmount.
export function WorkspaceDetailsForm({
  workspaceId,
  name,
  description,
  canEdit,
}: WorkspaceDetailsFormProps) {
  const form = useWorkspaceAutosave({
    workspaceId,
    name,
    description,
    canEdit,
  });

  return <WorkspaceDetailsSection form={form} canEdit={canEdit} />;
}
