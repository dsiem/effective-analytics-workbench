import { statuses, type Filters, type Row } from "./report.js";

const labels = new Map([
  ["1-URGENT", "Urgent"],
  ["2-HIGH", "High"],
  ["3-MEDIUM", "Medium"],
  ["4-NOT SPECIFIED", "Unspecified"],
  ["5-LOW", "Low"],
]);

const format = (n: bigint) => n.toLocaleString("en-US");

export function page(filters: Filters, rows: readonly Row[], live: boolean) {
  const groups = new Map<
    string | null,
    { size: bigint; counts: Map<string, bigint> }
  >();
  let total = 0n;
  let max = 1n;
  let hasOther = false;
  for (const { priority, status, orders } of rows) {
    const group = groups.get(priority) ?? {
      size: 0n,
      counts: new Map<string, bigint>(),
    };
    const key =
      status !== null && Object.hasOwn(statuses, status) ? status : "other";
    if (key === "other") hasOther = true;
    group.counts.set(key, (group.counts.get(key) ?? 0n) + orders);
    group.size += orders;
    groups.set(priority, group);
    total += orders;
    if (group.size > max) max = group.size;
  }
  const columns = Object.entries(statuses).filter(
    ([key]) => filters.status === "all" || filters.status === key,
  );
  if (hasOther) columns.push(["other", "Other"]);
  const body = [...groups]
    .sort(([a], [b]) => (a ?? "z").localeCompare(b ?? "z"))
    .map(([priority, { size, counts }]) => {
      const segments = columns.map(([key]) => ({
        key,
        n: counts.get(key) ?? 0n,
      }));
      return `<tr><th scope="row">${labels.get(priority ?? "") ?? "Unknown"}</th>
      <td class="bar" aria-hidden="true"><div>${segments
        .map(
          ({ key, n }) =>
            `<i class="${key}" style="width:${(100 * Number(n)) / Number(max)}%"></i>`,
        )
        .join("")}</div></td>
      ${segments.map(({ n }) => `<td>${format(n)}</td>`).join("")}
      <td><strong>${format(size)}</strong></td></tr>`;
    })
    .join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Order insights</title><link rel="icon" href="data:,">
<style>
*{box-sizing:border-box}body{margin:0;background:#f6f7f5;color:#182f36;font:15px system-ui,sans-serif;font-variant-numeric:tabular-nums}
main,header{width:min(1080px,93%);margin:auto}header,form,h1,section{display:flex;align-items:center}
header{height:78px;border-bottom:1px solid #d5dddb;gap:12px;font-weight:650;font-size:17px}
svg{background:#183c40;border-radius:9px;padding:7px}small{margin-left:auto;font-size:12px;font-weight:500;color:#416165}
h1{font-size:clamp(30px,5vw,46px);margin:44px 0 6px;letter-spacing:-.045em}p{margin:0 0 26px;color:#51676c}
form{flex-wrap:wrap;gap:12px;align-items:end}label{flex:1;display:grid;gap:7px;font-size:13px;font-weight:600}
input,select,button{font:400 15px system-ui;color:inherit;background:white;border:1px solid #c6d2d1;border-radius:7px;height:44px;padding:0 12px}
button{color:white;background:#12675e;border-color:transparent;font-weight:600;cursor:pointer;padding:0 22px}
button:hover{background:#18423f}a{color:#24655f;padding:12px}
article{border:1px solid #d8e0de;border-radius:16px;background:white;margin:30px 0;padding:26px;overflow-x:auto}
section{gap:12px;align-items:baseline;color:#51676c}b{color:#183c40;font-size:34px;letter-spacing:-.035em}
table{width:100%;border-collapse:collapse;white-space:nowrap}th,td{text-align:right;padding:18px 10px;border-bottom:1px solid #e6eceb}
th:first-child{text-align:left;padding-left:0}thead th{font-size:13px;font-weight:500;color:#52686c}tfoot th,tfoot td{border:none;font-weight:650}
.bar{width:42%}.bar div{display:flex;height:17px;border-radius:4px;overflow:hidden;background:#f2f5f4}
.O{background:#ed8946}.P{background:#7d84c9}.F{background:#188378}.other{background:#939d9c}
th i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:6px}
footer{font-size:13px;color:#52686c}article p{margin:25px 0 0}
@media(max-width:800px){.bar{display:none}article{padding:16px}th,td{padding:15px 5px}thead th{white-space:normal}}
@media(max-width:520px){header{font-size:15px}small{max-width:125px;text-align:right}h1{margin-top:24px}table,thead th{font-size:12px}th,td{padding:13px 3px}article{padding:12px;margin:18px 0}label{min-width:42%}input,select{min-width:0;width:100%}button{padding:0 10px}a{padding:12px 0}}
</style></head>
<body><header><svg width="34" height="34" viewBox="0 0 20 20" aria-hidden="true"><path stroke="#bcead3" stroke-width="4" d="M3 19V11M10 19V6M17 19V1"/></svg>
Order insights<small>${live ? "Databricks SQL · TPC-H" : "DuckDB · Demo data"}</small></header>
<main><h1>Orders by priority</h1><p>Compare order volume and fulfillment status across priority levels.</p>
<form action="/" method="get">
<label>From<input type="date" name="from" required value="${filters.from}"></label>
<label>Through<input type="date" name="to" required value="${filters.to}"></label>
<label>Status<select name="status">${Object.entries({
    all: "All statuses",
    ...statuses,
  })
    .map(
      ([key, title]) =>
        `<option value="${key}"${filters.status === key ? " selected" : ""}>${title}</option>`,
    )
    .join("")}</select></label>
<button>Apply filters</button><a href="/">Reset</a></form>
<article><section><b>${format(total)}</b> ${total === 1n ? "order" : "orders"}</section>
${
  total === 0n
    ? "<p>No matching orders. Try a wider date range or reset the filters.</p>"
    : `
<table aria-label="Orders by priority and status"><thead><tr><th>Priority</th><th class="bar" aria-hidden="true"></th>
${columns.map(([key, title]) => `<th><i class="${key}"></i>${title}</th>`).join("")}<th>Total</th></tr></thead>
<tbody>${body}</tbody></table>`
}</article>
<footer>${live ? "Source · samples.tpch.orders" : "Demo · Synthetic orders from 1992 through 1998"} · Both dates included</footer>
</main></body></html>`;
}
