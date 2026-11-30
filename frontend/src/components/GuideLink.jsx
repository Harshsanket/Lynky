import { CircleArrowOutUpRightIcon } from "lucide-react";
import { Link } from "react-router";

export default function GuideLink({ to, label, children }) {
  return (
    <Link
      to={to}
      className="flex items-center justify-between gap-4 border border-(--color-border) bg-white px-4 py-4 text-(--color-ink) hover:text-(--color-clean) sm:px-5"
    >
      <span>
        <span className="block underline underline-offset-4">{label}</span>
        <span className="mt-1 block text-sm text-(--color-ink-soft)">{children}</span>
      </span>
      <CircleArrowOutUpRightIcon className="size-4 shrink-0" aria-hidden="true" />
    </Link>
  );
}
