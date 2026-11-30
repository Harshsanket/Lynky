import { NavLink } from "react-router";

const NAV_LINKS = [
  { to: "/blog", label: "blog" },
  { to: "/api", label: "api" },
  { to: "/about", label: "about" },
];

/** Header — wordmark + primary navigation. */
const Header = () => {
  return (
    <header
      className="sticky top-0 z-50 w-full border-y border-(--color-border) bg-(--color-bg)"
    >
      <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-4 px-6 py-6 sm:px-8">
        <NavLink
          to="/"
          className="text-xl"
          style={{
            fontFamily: "var(--font-display)",
            fontWeight: 600,
            color: "var(--color-ink)",
          }}
        >
          lynky
        </NavLink>

        <nav aria-label="Main" className="flex items-center gap-5">
          {NAV_LINKS.map((link) => (
            <NavLink
              key={link.to}
              to={link.to}
              className="text-xs tracking-widest uppercase transition-colors"
              style={({ isActive }) => ({
                fontFamily: "var(--font-mono)",
                color: isActive ? "var(--color-ink)" : "var(--color-ink-soft)",
              })}
            >
              {link.label}
            </NavLink>
          ))}
        </nav>
      </div>
    </header>
  );
};

export default Header;
