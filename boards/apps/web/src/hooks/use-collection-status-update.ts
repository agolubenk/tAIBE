import type { LucideIcon } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useUpdateTask } from "@/hooks/mutations/task/use-update-task";
import { refusalWords } from "@/lib/forest-refusal";
import { toast } from "@/lib/toast";
import type Task from "@/types/task";

type CollectionUpdateCopy = {
  success: (count: number) => string;
  error: string;
  icon?: LucideIcon;
};

type CollectionUpdateOutcome = {
  updated: Task[];
  refused: Task[];
};

// One request per card and every answer awaited: a card the server refused is
// reported neither as moved nor as archived, and its refusal names why (TB-343).
// A call during a running one sends nothing and returns null.
export function useCollectionStatusUpdate() {
  // Offline a paused mutation would leave the bulk action silent and forever
  // busy (TB-356): send the request so the refusal reaches the person at once.
  const { mutateAsync: updateTask } = useUpdateTask({ networkMode: "always" });
  const { t } = useTranslation();
  const runningRef = useRef(false);
  const [isUpdating, setIsUpdating] = useState(false);

  const updateCollection = async (
    tasks: Task[],
    status: string,
    copy: CollectionUpdateCopy,
  ): Promise<CollectionUpdateOutcome | null> => {
    if (runningRef.current) return null;
    runningRef.current = true;
    setIsUpdating(true);
    const settled = await Promise.allSettled(
      tasks.map((task) => updateTask({ ...task, status })),
    );
    runningRef.current = false;
    setIsUpdating(false);
    const updated: Task[] = [];
    const refused: { task: Task; error: unknown }[] = [];
    settled.forEach((result, index) => {
      const task = tasks[index];
      if (!task) return;
      if (result.status === "fulfilled") updated.push(task);
      else refused.push({ task, error: result.reason });
    });

    if (updated.length > 0) {
      toast.success(copy.success(updated.length), { icon: copy.icon });
    }
    if (refused.length > 0) {
      toast.error(refusalWords(refused[0]?.error, t) ?? copy.error);
    }

    return { updated, refused: refused.map(({ task }) => task) };
  };

  return { updateCollection, isUpdating };
}
