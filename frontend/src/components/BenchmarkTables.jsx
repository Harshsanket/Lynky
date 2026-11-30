import MetricTable from "./MetricTable";

export default function BenchmarkTables() {
  return (
    <>
      <MetricTable
        caption="Mumbai production and Docker · client time to first byte"
        columns={["Path", "Run", "Samples", "p50", "p95", "p99", "Max"]}
        rows={[
          ["Redirect", "Mumbai production", "100", "65 ms", "88 ms", "114 ms", "126 ms"],
          ["Verified redirect, warm", "Docker", "160", "3.5 ms", "4.7 ms", "5.5 ms", "5.8 ms"],
          ["Verified redirect, cold", "Docker", "160", "7.8 ms", "9.5 ms", "18.3 ms", "23.0 ms"],
          ["Missing link, first lookup", "Docker", "60", "7.2 ms", "8.5 ms", "9.0 ms", "9.0 ms"],
          ["Missing link, repeat lookup", "Docker", "60", "3.1 ms", "4.5 ms", "13.3 ms", "13.3 ms"],
          ["Create via frontend proxy", "Mumbai production", "20", "88 ms", "197 ms", "262 ms", "262 ms"],
          ["Web create via frontend proxy", "Docker", "85,000", "18.3 ms", "31.4 ms", "53.8 ms", "200.6 ms"],
          ["Create direct to backend", "Mumbai production", "10", "71 ms", "239 ms", "—", "239 ms"],
          ["Status direct to backend", "Mumbai production", "10", "47 ms", "324 ms", "—", "324 ms"],
        ]}
        minWidth={730}
      />

      <MetricTable
        caption="Mumbai production · server-side handler time"
        columns={["Route", "Requests", "Average", "Max", "Cache hit / miss", "429 / 5xx"]}
        rows={[
          ["/:code", "83", "27 ms", "366 ms", "59 / 23", "0 / 0"],
          ["/api/v1/urls", "29", "32 ms", "259 ms", "—", "0 / 0"],
        ]}
        minWidth={610}
      />

      <MetricTable
        caption="Docker mixed load · full HTTP response time"
        columns={["Path", "Samples", "p50", "p95", "p99", "Max"]}
        rows={[
          ["Web create", "85,000", "18.3 ms", "31.4 ms", "53.8 ms", "200.6 ms"],
          ["REST create", "7,500", "33.7 ms", "58.4 ms", "91.1 ms", "178.8 ms"],
          ["MCP create", "7,500", "33.2 ms", "57.4 ms", "88.5 ms", "169.6 ms"],
          ["Sysadmin session", "40", "26.5 ms", "43.7 ms", "51.2 ms", "51.2 ms"],
          ["Sysadmin dashboard", "40", "57.4 ms", "89.5 ms", "101.5 ms", "101.5 ms"],
          ["Sysadmin activity", "40", "33.4 ms", "57.2 ms", "252.2 ms", "252.2 ms"],
          ["Sysadmin provider usage", "40", "39.2 ms", "69.7 ms", "274.1 ms", "274.1 ms"],
        ]}
        minWidth={640}
      />
    </>
  );
}
