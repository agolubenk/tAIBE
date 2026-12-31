import { cleanup, render, screen } from "@testing-library/react";
import i18next from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import { afterEach, describe, expect, it } from "vite-plus/test";
import en from "@i18n/en-US.json";
import ru from "@i18n/ru-RU.json";
import { ReadyStep } from "./ready-step";

afterEach(cleanup);

async function renderReady(lng: string, taskCount: number) {
  const i18n = i18next.createInstance();
  await i18n.use(initReactI18next).init({
    lng,
    resources: { en, ru },
    interpolation: { escapeValue: false },
  });
  render(
    <I18nextProvider i18n={i18n}>
      <ReadyStep
        workspaceName="Acme"
        project={{ projectId: "p1", projectName: "Site", taskCount }}
        requestedTaskCount={5}
        invitedCount={0}
        opening={false}
        onOpen={() => {}}
      />
    </I18nextProvider>,
  );
}

describe("ReadyStep starter tasks (TB-354)", () => {
  it.each([
    ["en", 3, "Starter tasks created: 3 of 5."],
    ["en", 0, "Starter tasks created: 0 of 5."],
    ["ru", 3, "Создано стартовых задач: 3 из 5."],
    ["ru", 0, "Создано стартовых задач: 0 из 5."],
  ])("names the created number, %s %i of 5", async (lng, created, line) => {
    await renderReady(lng, created);
    expect(screen.getByText(line)).toBeInTheDocument();
  });

  it("adds no line when every task was created", async () => {
    await renderReady("en", 5);
    expect(screen.queryByText(/Starter tasks created/)).toBeNull();
  });
});
