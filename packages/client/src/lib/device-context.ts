/* The device a report or an error says it came from: browser and system from the User-Agent, never the whole string. */

/** A browser's family and major version from its User-Agent (`chrome`, `142`), never the whole string. */
export function browserOf(userAgent: string): { name: string; version: string } | undefined {
  const rules: [RegExp, string][] = [
    [/Edg\/(\d+)/, "edge"],
    [/OPR\/(\d+)/, "opera"],
    [/Firefox\/(\d+)/, "firefox"],
    [/Chrome\/(\d+)/, "chrome"],
    [/Version\/(\d+)[^ ]* (?:Mobile\/\S+ )?Safari\//, "safari"],
  ];
  for (const [rule, name] of rules) {
    const version = rule.exec(userAgent)?.[1];
    if (version) return { name, version };
  }
  return undefined;
}

/**
 * A browser's system from its User-Agent, with the version only where it is true: iOS and Android say theirs, while
 * macOS's stays at 10.15.7 and Windows 11's says 10.0.
 */
export function osOfUserAgent(userAgent: string): { name: string; version?: string } | undefined {
  const ios = /(?:iPhone|iPad|iPod).*? OS (\d+(?:_\d+)*)/.exec(userAgent);
  if (ios?.[1]) return { name: "iOS", version: ios[1].replaceAll("_", ".") };
  const android = /Android (\d+(?:\.\d+)*)/.exec(userAgent);
  if (android?.[1]) return { name: "Android", version: android[1] };
  if (/CrOS/.test(userAgent)) return { name: "ChromeOS" };
  if (/Windows/.test(userAgent)) return { name: "Windows" };
  if (/Macintosh|Mac OS X/.test(userAgent)) return { name: "macOS" };
  if (/Linux|X11/.test(userAgent)) return { name: "Linux" };
  return undefined;
}

/**
 * The system's true version where a Chromium browser tells it (`navigator.userAgentData`, the Windows desktop app's
 * web view included): Windows 10 or 11 (a `platformVersion` of 13 and up is 11) and macOS's own. Undefined elsewhere.
 */
export async function osVersionHint(): Promise<string | undefined> {
  const data = (
    globalThis.navigator as
      | {
          userAgentData?: {
            platform?: string;
            getHighEntropyValues?(hints: string[]): Promise<{ platformVersion?: string }>;
          };
        }
      | undefined
  )?.userAgentData;
  if (!data?.getHighEntropyValues) return undefined;
  try {
    const version = (await data.getHighEntropyValues(["platformVersion"])).platformVersion ?? "";
    const major = Number.parseInt(version, 10);
    if (!(major > 0)) return undefined;
    if (data.platform === "Windows") return major >= 13 ? "11" : "10";
    return data.platform === "macOS" ? version : undefined;
  } catch {
    return undefined;
  }
}
