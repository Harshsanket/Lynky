import { CircleArrowOutUpRightIcon } from "lucide-react";

export default function AccessPanel() {
  return (
    <div className="border border-(--color-border) bg-white">
      <p className="px-4 pt-4 text-sm sm:px-5">
        Lynky issues API keys by email. Describe how you plan to use the API
        when you request one.
      </p>
      <a
        href="mailto:harshsanket.dev@gmail.com"
        className="flex items-center justify-between gap-4 px-4 pt-2 pb-4 text-(--color-ink) hover:text-(--color-clean) sm:px-5"
      >
        <span className="underline underline-offset-4">Request an API key</span>
        <CircleArrowOutUpRightIcon className="size-4 shrink-0" aria-hidden="true" />
      </a>
    </div>
  );
}
