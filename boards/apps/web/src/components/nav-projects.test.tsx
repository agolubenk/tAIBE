import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  cloneElement,
  createContext,
  type ReactElement,
  type ReactNode,
  useContext,
  useState,
} from "react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vite-plus/test";

const m = vi.hoisted(() => ({
  deleteProject: vi.fn(),
  reorderProjects: vi.fn(),
  navigate: vi.fn(),
  invalidateQueries: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  params: { workspaceId: "w1", projectId: "p1" } as {
    workspaceId?: string;
    projectId?: string;
  },
}));

const projects = [
  {
    id: "p1",
    name: "Alpha",
    icon: "Layout",
    statistics: { completionPercentage: 0 },
  },
  {
    id: "p2",
    name: "Beta",
    icon: "Layout",
    statistics: { completionPercentage: 0 },
  },
];

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => m.navigate,
  useParams: () => m.params,
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: m.invalidateQueries }),
}));
vi.mock("@/hooks/queries/project/use-get-projects", () => ({
  default: () => ({ data: projects }),
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "w1" } }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canCreateProjects: () => true,
    canDeleteProjects: () => true,
    canUpdateProjects: () => true,
  }),
}));
vi.mock("@/hooks/mutations/project/use-delete-project", () => ({
  default: () => ({ mutateAsync: m.deleteProject }),
}));
vi.mock("@/hooks/mutations/project/use-reorder-projects", () => ({
  default: () => m.reorderProjects,
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: m.toastSuccess, error: m.toastError },
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/components/project-progress", () => ({
  ProjectProgress: () => null,
}));
vi.mock("@/components/shared/modals/create-project-modal", () => ({
  default: () => null,
}));
vi.mock("@dnd-kit/core", () => ({
  closestCenter: () => [],
  DndContext: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DragOverlay: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  MouseSensor: () => null,
  TouchSensor: () => null,
  useSensor: () => null,
  useSensors: () => [],
}));
vi.mock("@dnd-kit/modifiers", () => ({
  restrictToFirstScrollableAncestor: () => null,
  restrictToVerticalAxis: () => null,
}));
vi.mock("@dnd-kit/sortable", () => ({
  SortableContext: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  useSortable: () => ({
    listeners: {},
    setNodeRef: () => undefined,
    transform: null,
    transition: undefined,
    isDragging: false,
  }),
  arrayMove: <T,>(value: T[], from: number, to: number) => {
    const next = [...value];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    return next;
  },
  verticalListSortingStrategy: null,
}));
vi.mock("@dnd-kit/utilities", () => ({
  CSS: { Transform: { toString: () => undefined } },
}));

vi.mock("@/components/ui/collapsible", () => ({
  Collapsible: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  CollapsiblePanel: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  CollapsibleTrigger: ({
    children,
    render,
  }: {
    children: ReactNode;
    render?: ReactElement;
  }) =>
    render ? (
      cloneElement(render, {}, children)
    ) : (
      <button type="button">{children}</button>
    ),
}));

vi.mock("@/components/ui/sidebar", () => ({
  SidebarGroup: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  SidebarGroupAction: ({
    children,
    ...props
  }: {
    children: ReactNode;
    onClick?: () => void;
    title?: string;
  }) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  SidebarGroupContent: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  SidebarGroupLabel: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  SidebarMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SidebarMenuButton: ({
    children,
    onClick,
  }: {
    children: ReactNode;
    onClick?: () => void;
  }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
  SidebarMenuItem: ({
    children,
    style,
    ...props
  }: {
    children: ReactNode;
    style?: Record<string, unknown>;
  }) => (
    <div style={style} {...props}>
      {children}
    </div>
  ),
  useSidebar: () => ({ isMobile: false }),
}));

const MenuContext = createContext<{
  open: boolean;
  setOpen: (open: boolean) => void;
}>({ open: false, setOpen: () => undefined });

vi.mock("@/components/ui/menu", () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => {
    const [open, setOpen] = useState(false);
    return (
      <MenuContext.Provider value={{ open, setOpen }}>
        <div>{children}</div>
      </MenuContext.Provider>
    );
  },
  DropdownMenuTrigger: ({
    render: trigger,
    children,
  }: {
    render: ReactElement;
    children: ReactNode;
  }) => {
    const { setOpen } = useContext(MenuContext);
    return cloneElement(
      trigger,
      { onClick: () => setOpen(true) } as Record<string, unknown>,
      children,
    );
  },
  DropdownMenuContent: ({ children }: { children: ReactNode }) => {
    const { open } = useContext(MenuContext);
    return open ? <div>{children}</div> : null;
  },
  DropdownMenuItem: ({
    children,
    onClick,
  }: {
    children: ReactNode;
    onClick?: () => void;
  }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
  DropdownMenuSeparator: () => null,
}));

const DialogContext = createContext<{ close: () => void }>({
  close: () => undefined,
});

vi.mock("@/components/ui/alert-dialog", () => ({
  AlertDialog: ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean;
    onOpenChange?: (open: boolean) => void;
    children: ReactNode;
  }) =>
    open ? (
      <DialogContext.Provider value={{ close: () => onOpenChange?.(false) }}>
        <div>{children}</div>
      </DialogContext.Provider>
    ) : null,
  AlertDialogContent: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  AlertDialogHeader: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  AlertDialogTitle: ({ children }: { children: ReactNode }) => (
    <h2>{children}</h2>
  ),
  AlertDialogDescription: ({ children }: { children: ReactNode }) => (
    <p>{children}</p>
  ),
  AlertDialogFooter: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  AlertDialogClose: ({
    render: trigger,
    children,
  }: {
    render: ReactElement;
    children: ReactNode;
  }) => {
    const { close } = useContext(DialogContext);
    const originalOnClick = (
      trigger.props as { onClick?: (event: unknown) => void }
    ).onClick;
    return cloneElement(
      trigger,
      {
        onClick: (event: unknown) => {
          close();
          originalOnClick?.(event);
        },
      } as Record<string, unknown>,
      children,
    );
  },
}));

const { NavProjects } = await import("./nav-projects");

async function openDeleteDialogFor(projectIndex: number) {
  const moreButtons = screen.getAllByRole("button", {
    name: "navigation:sidebar.more",
  });
  fireEvent.click(moreButtons[projectIndex]);
  const items = screen.getAllByRole("button", {
    name: "navigation:projectList.deleteProject",
  });
  fireEvent.click(items[0]);
}

function clickConfirmDelete() {
  const buttons = screen.getAllByRole("button", {
    name: "navigation:projectList.deleteProject",
  });
  fireEvent.click(buttons[buttons.length - 1]);
}

beforeEach(() => {
  vi.clearAllMocks();
  m.deleteProject.mockResolvedValue(undefined);
  m.params = { workspaceId: "w1", projectId: "p1" };
});

afterEach(cleanup);

describe("NavProjects delete", () => {
  it("stays on the current project when deleting another one", async () => {
    render(<NavProjects />);
    await openDeleteDialogFor(1);
    clickConfirmDelete();

    await waitFor(() =>
      expect(m.deleteProject).toHaveBeenCalledWith({ id: "p2" }),
    );
    expect(m.toastSuccess).toHaveBeenCalledWith(
      "navigation:projectList.deletedToast",
      expect.anything(),
    );
    expect(m.invalidateQueries).toHaveBeenCalled();
    expect(m.navigate).not.toHaveBeenCalled();
  });

  it("leaves the deleted project to the workspace when it was open", async () => {
    render(<NavProjects />);
    await openDeleteDialogFor(0);
    clickConfirmDelete();

    await waitFor(() =>
      expect(m.deleteProject).toHaveBeenCalledWith({ id: "p1" }),
    );
    expect(m.navigate).toHaveBeenCalledWith({
      to: "/dashboard/workspace/$workspaceId",
      params: { workspaceId: "w1" },
    });
  });

  it("leaves the deleted project opened from settings without a workspace param", async () => {
    m.params = { projectId: "p1" };
    render(<NavProjects />);
    await openDeleteDialogFor(0);
    clickConfirmDelete();

    await waitFor(() =>
      expect(m.deleteProject).toHaveBeenCalledWith({ id: "p1" }),
    );
    expect(m.navigate).toHaveBeenCalledWith({
      to: "/dashboard/workspace/$workspaceId",
      params: { workspaceId: "w1" },
    });
  });

  it("shows the server error and does not navigate when deleting fails", async () => {
    m.deleteProject.mockRejectedValue(new Error("Nope"));
    render(<NavProjects />);
    await openDeleteDialogFor(1);
    clickConfirmDelete();

    await waitFor(() => {
      expect(m.toastError).toHaveBeenCalledWith("Nope");
    });
    expect(m.toastSuccess).not.toHaveBeenCalled();
    expect(m.invalidateQueries).not.toHaveBeenCalled();
    expect(m.navigate).not.toHaveBeenCalled();
  });
});
