import { render } from "@react-email/render";
import { createElement } from "react";
import { describe, expect, it } from "vite-plus/test";
import NotificationEmail from "./notification";

describe("NotificationEmail", () => {
  it("renders Russian copy for a Russian locale", async () => {
    const html = await render(
      createElement(NotificationEmail, {
        title: "Задача назначена",
        message: "Проверьте макет.",
        actionUrl: "https://kaneo.example/task/1",
        locale: "ru-RU",
      }),
    );
    expect(html).toContain("Открыть в tAI-Boards");
    expect(html).toContain("Уведомление пришло по настройкам доставки.");
    expect(html).not.toContain("Open in tAI-Boards");
  });

  it("falls back to English for a locale it does not speak", async () => {
    const html = await render(
      createElement(NotificationEmail, {
        title: "Задача назначена",
        message: "Проверьте макет.",
        actionUrl: "https://kaneo.example/task/1",
        locale: "ja-JP",
      }),
    );
    expect(html).toContain("Open in tAI-Boards");
    expect(html).toContain("A notification matched your delivery preferences.");
  });

  it("renders the task card with localized priority and due date", async () => {
    const html = await render(
      createElement(NotificationEmail, {
        title: "Task assigned to you",
        message: "You were assigned to Redesign emails.",
        actionUrl: "https://kaneo.example/task/1",
        breadcrumb: "Acme / Website",
        task: {
          ticket: "KAN-128",
          title: "Redesign emails",
          labels: [{ name: "Design", color: "#8E51FF" }],
          priority: "high",
          dueDate: new Date("2026-10-14T00:00:00Z"),
          dueStatus: "due-soon",
          column: { name: "In progress", icon: "circle-dot", count: 3 },
        },
      }),
    );
    expect(html).toContain("KAN-128");
    expect(html).toContain("Design");
    expect(html).toContain('alt="High priority"');
    expect(html).toContain("Oct 14");
    expect(html).toContain("In progress");
    expect(html).toContain("Open task");
  });
});
