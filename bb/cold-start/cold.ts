/** Decides whether a message would restart a conversation whose prompt cache is gone. */

export interface Row {
  type: string;
  createdAt: number;
  data: Record<string, any>;
}

export interface Facts {
  /** Tokens the next request sends again. */
  tokens: number;
  /** Time since the last request, in ms. */
  idleMs: number;
  /** The model that read them last, where bb recorded it. */
  model?: string;
}

export const EVENT_TYPES = [
  "thread/contextWindowUsage/updated",
  "thread/tokenUsage/updated",
  "system/operation",
] as const;

const HOUR = 3_600_000;

function tokensOf(data: Row["data"]): number {
  const usage = data.contextWindowUsage ?? {};
  return Number(usage.snapshot?.usedTokens ?? usage.usedTokens ?? 0);
}

/** The session whose cache the newest request used. */
export function sessionOf(rows: Row[]): string | null {
  const id = rows.find((row) => row.type === "thread/tokenUsage/updated")?.data.providerThreadId;
  return typeof id === "string" && /^[\w-]+$/.test(id) ? id : null;
}

/** When warm-handoff's own requests last read the cache; bb has no event for them. `log`: its spend log. */
export function lastCacheRead(log: string): number {
  let latest = 0;
  for (const line of log.split("\n")) {
    try {
      const row = JSON.parse(line);
      const { cache_read_input_tokens: read, cache_creation_input_tokens: written = 0 } = row.message.usage;
      if (read > written) latest = Math.max(latest, Date.parse(row.timestamp) || 0);
    } catch {
      // Blank or cut off.
    }
  }
  return latest;
}

/** `rows`: newest event of each type, in any order. `warmAt`: see lastCacheRead. Null means: let the message go. */
export function coldFacts(rows: Row[], now: number, minTokens: number, warmAt = 0): Facts | null {
  const newest = (type: string) =>
    rows.filter((row) => row.type === type).sort((a, b) => b.createdAt - a.createdAt)[0];
  const size = newest("thread/contextWindowUsage/updated");
  const request = newest("thread/tokenUsage/updated");
  if (!size || !request) return null;
  // Cleared or compacted since the last request: the old size no longer counts.
  const operation = newest("system/operation");
  if (operation && operation.createdAt > request.createdAt && /clear|compact/.test(String(operation.data.operation))) {
    return null;
  }
  const life = Number(request.data.tokenUsage?.promptCacheTtlMs ?? HOUR);
  const idleMs = now - Math.max(request.createdAt, warmAt);
  const tokens = tokensOf(size.data);
  const model = size.data.contextWindowUsage?.snapshot?.model;
  return idleMs > life && tokens >= minTokens ? { tokens, idleMs, ...(model && { model }) } : null;
}

/** What sending `tokens` again takes of the limit, from limit-watch's percent.json. Null where it does not run. */
export function shareOf(file: string, model: unknown, tokens: number): { percent: number; weekly: boolean } | null {
  try {
    const { window, percent_per_mtok: rates } = JSON.parse(file);
    const percent = (tokens / 1e6) * rates[String(model).replace(/\[.*$/, "")].cw1h;
    return percent > 0 ? { percent, weekly: window === "d7" } : null;
  } catch {
    return null;
  }
}

export function reasonText({ tokens, idleMs }: Facts, language: string, share: ReturnType<typeof shareOf> = null): string {
  const percent = share ? share.percent.toFixed(share.percent >= 1 ? 1 : share.percent >= 0.1 ? 2 : 3) : "";
  const minutes = Math.floor(idleMs / 60_000);
  const [days, hours, rest] = [Math.floor(minutes / 1440), Math.floor(minutes / 60) % 24, minutes % 60];
  const thousands = Math.round(tokens / 1000);
  if (language === "ru") {
    const idle = days ? `${days} д ${hours} ч` : `${hours} ч ${rest} мин`;
    return `Чат остыл (${idle} без работы): отправка заново прочитает ${thousands} тыс. токенов${share ? `, это около ${percent.replace(".", ",")}% ${share.weekly ? "недельного" : "пятичасового"} лимита` : ""}. Send now: всё равно отправить. Дешевле: напишите /clear, и через полминуты сообщение само уйдёт в чистый чат.`;
  }
  const idle = days ? `${days} d ${hours} h` : `${hours} h ${rest} min`;
  return `This chat is cold (idle for ${idle}): sending reads ${thousands}k tokens again${share ? `, about ${percent}% of the ${share.weekly ? "weekly" : "5-hour"} limit` : ""}. Send now: send anyway. Cheaper: write /clear, and within half a minute this message goes out by itself into the clean chat.`;
}
