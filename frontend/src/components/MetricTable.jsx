import { mono, body } from "../lib/theme";

const MetricTable = ({ caption, columns, rows, minWidth = 720 }) => (
  <div
    className="overflow-x-auto border bg-white"
    style={{ borderColor: "var(--color-border)" }}
  >
    <div
      className="border-b px-4 py-3"
      style={{ borderColor: "var(--color-border)" }}
    >
      <span
        className="text-[9px] uppercase tracking-[0.14em]"
        style={{ ...mono, color: "var(--color-ink-soft)" }}
      >
        {caption}
      </span>
    </div>

    <div style={{ minWidth }}>
      <div
        className="grid border-b px-4 py-3"
        style={{
          gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))`,
          borderColor: "var(--color-border)",
        }}
      >
        {columns.map((label) => (
          <span
            key={label}
            className="text-[9px] uppercase tracking-[0.14em]"
            style={{ ...mono, color: "var(--color-ink-soft)" }}
          >
            {label}
          </span>
        ))}
      </div>

      {rows.map((row) => (
        <div
          key={row[0]}
          className="grid border-b px-4 py-3 last:border-b-0"
          style={{
            gridTemplateColumns: `repeat(${columns.length}, minmax(0, 1fr))`,
            borderColor: "var(--color-border)",
          }}
        >
          {row.map((cell, index) => (
            <span
              key={`${row[0]}-${columns[index]}`}
              className="text-xs"
              style={{
                ...(index === 0 ? body : mono),
                color:
                  index === 0
                    ? "var(--color-ink)"
                    : "var(--color-ink-soft)",
                fontWeight: index === 0 ? 600 : 400,
              }}
            >
              {cell}
            </span>
          ))}
        </div>
      ))}
    </div>
  </div>
);

export default MetricTable;
