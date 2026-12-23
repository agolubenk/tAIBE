import { render } from "@react-email/render";
import { createElement } from "react";
import { describe, expect, it } from "vite-plus/test";
import { OTP_EXPIRY_SECONDS } from "../otp-expiry";
import OtpEmail from "./otp";

describe("OtpEmail", () => {
  it("renders OTP and verification copy in HTML", async () => {
    const html = await render(createElement(OtpEmail, { otp: "123456" }));
    expect(html).toContain("123456");
    expect(html).toContain("verification code");
  });

  it.each([
    ["en-US", "This code expires in 5 minutes."],
    ["ru-RU", "Код действует 5 мин."],
    ["de-DE", "This code expires in 5 minutes."], // English and Russian only (owner, 12.12)
  ])("describes the server expiry in %s", async (locale, expiry) => {
    expect(OTP_EXPIRY_SECONDS).toBe(300);
    const html = await render(
      createElement(OtpEmail, { otp: "123456", locale }),
    );
    expect(html).toContain(expiry);
    expect(html).not.toContain("15 minute");
  });
  it("renders Russian copy for a Russian locale", async () => {
    const html = await render(
      createElement(OtpEmail, { otp: "123456", locale: "ru-RU" }),
    );
    expect(html).toContain("Код для входа");
    expect(html).toContain('lang="ru"');
  });

  it("renders the request details in the recipient's language", async () => {
    const context = {
      otp: "482913",
      email: "maya@example.com",
      instance: "kaneo.example",
      requestedAt: new Date("2026-10-11T14:12:00Z"),
      device: { browser: "Safari", os: "iPhone" },
    };
    const english = await render(createElement(OtpEmail, context));
    expect(english).toContain("Request details");
    expect(english).toContain("Safari on iPhone");
    expect(english).toContain("Oct 11, 2026");
    expect(english).toContain("kaneo.example");

    const russian = await render(
      createElement(OtpEmail, { ...context, locale: "ru-RU" }),
    );
    expect(russian).toContain("Сведения о запросе");
    expect(russian).toContain("Safari на iPhone");
  });

  it("hides the request details when nothing is known", async () => {
    const html = await render(createElement(OtpEmail, { otp: "482913" }));
    expect(html).not.toContain("Request details");
  });
});
