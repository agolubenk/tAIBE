// Owner, 12.12: tAI-Boards speaks English and Russian only. Other languages
// were removed with their files; a stored locale of another language falls
// back to the default.
export const supportedLocales = ["en-US", "ru-RU"] as const;

export type AppLocale = (typeof supportedLocales)[number];

// Owner, 01.11: English until a person picks another language in settings;
// the browser language does not override it (RU stays fully translated).
export const defaultLocale: AppLocale = "en-US";

export function isSupportedLocale(locale: string): locale is AppLocale {
  return (supportedLocales as readonly string[]).includes(locale);
}

export async function loadLocale(locale: AppLocale): Promise<object> {
  switch (locale) {
    case "en-US":
      return (await import("./en-US.json")).default;
    case "ru-RU":
      return (await import("./ru-RU.json")).default;
  }
}
