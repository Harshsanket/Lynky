import { useEffect } from "react";

export default function SysadminPage({ title, intro, action, wide = false, children }) {
  // Signing in changes the view without changing the route.
  useEffect(() => { document.title = title + " · Lynky"; }, [title]);

  return (
    <main className={`mx-auto w-full flex-1 px-6 py-12 sm:px-8 sm:py-16 ${wide ? "max-w-6xl" : "max-w-210"}`}>
      <header className="flex flex-wrap items-start justify-between gap-5 pb-8 sm:pb-10">
        <div>
          <h1 className="font-display text-4xl leading-tight text-ink sm:text-5xl">{title}</h1>
          {intro && <div className="mt-4 max-w-xl text-sm leading-relaxed text-ink-soft sm:text-base">{intro}</div>}
        </div>
        {action}
      </header>
      <div className="flex flex-col gap-10">{children}</div>
    </main>
  );
}
