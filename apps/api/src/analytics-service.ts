export function csvEscape(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function toCsv(headers: string[], rows: Array<Array<unknown>>): string {
  return `\uFEFF${[headers, ...rows].map((row) => row.map(csvEscape).join(",")).join("\r\n")}\r\n`;
}

export function dateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function toExcelXml(headers: string[], rows: Array<Array<unknown>>): string {
  const escape = (value: unknown) => String(value ?? "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
  const rowXml = [headers, ...rows].map((row) =>
    `<Row>${row.map((cell) => `<Cell><Data ss:Type="${typeof cell === "number" ? "Number" : "String"}">${escape(cell)}</Data></Cell>`).join("")}</Row>`,
  ).join("");
  return `<?xml version="1.0" encoding="UTF-8"?><?mso-application progid="Excel.Sheet"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="LLX Store"><Table>${rowXml}</Table></Worksheet></Workbook>`;
}

/** 按店铺时区取日期键（YYYY-MM-DD）；时区非法时回退 Asia/Shanghai。 */
export function zonedDateKey(date: Date, timeZone = "Asia/Shanghai"): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(date);
    const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
    return `${get("year")}-${get("month")}-${get("day")}`;
  } catch {
    return zonedDateKey(date, "Asia/Shanghai");
  }
}

/** 店铺时区当日 00:00 对应的 UTC 时刻（用于“今日”口径）。 */
export function zonedDayStart(date: Date, timeZone = "Asia/Shanghai"): Date {
  const key = zonedDateKey(date, timeZone);
  let guess = new Date(`${key}T00:00:00.000Z`).getTime();
  for (let index = 0; index < 3; index += 1) {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).formatToParts(new Date(guess));
    const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
    const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
    const target = new Date(`${key}T00:00:00.000Z`).getTime();
    const next = guess + (target - asUtc);
    if (next === guess) break;
    guess = next;
  }
  return new Date(guess);
}

export interface BranchRankRow {
  tenantId: string;
  name: string;
  slug: string;
  status: string;
  isCurrent: boolean;
  orders: number;
  paidOrders: number;
  revenueMinor: number;
}

/** 分站排行：销售额降序，其次已支付单数降序，最后名称升序，保证稳定。 */
export function rankBranches(rows: BranchRankRow[], limit = 10): BranchRankRow[] {
  return [...rows]
    .sort((a, b) =>
      b.revenueMinor - a.revenueMinor
      || b.paidOrders - a.paidOrders
      || a.name.localeCompare(b.name, "zh-CN"))
    .slice(0, limit);
}
