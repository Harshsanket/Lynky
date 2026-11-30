import { CircleArrowOutUpRightIcon } from 'lucide-react';
import { Link } from 'react-router';
import Section from '../components/Section';

const shortcutUrl = 'https://www.icloud.com/shortcuts/4c5acf713aeb47bca3302217d3e92364';
const linkRow = 'flex items-center justify-between gap-4 py-3 text-(--color-ink) hover:text-(--color-clean)';

export default function IPhoneShortcut() {
  return (
    <main className="mx-auto w-full max-w-210 px-6 py-12 sm:px-8 sm:py-16">
      <title>iPhone Shortcut · Lynky</title>
      <header className="pb-10 sm:pb-14">
        <h1 className="font-(family-name:--font-display) text-4xl leading-tight sm:text-5xl">Lynky for iPhone Shortcuts</h1>
        <p className="mt-4 max-w-xl text-lg leading-relaxed text-(--color-ink-soft)">
          Shorten a URL from the iPhone share sheet and copy the short link.
        </p>
      </header>

      <Section id="setup" mark="Setup" title="Install the shortcut and add your key">
        <div className="divide-y divide-(--color-border) border-y border-(--color-border)">
          <a className={linkRow} href={shortcutUrl}>
            <span className="underline underline-offset-4">Download Lynky Shortcut</span>
            <CircleArrowOutUpRightIcon className="size-4 shrink-0" aria-hidden="true" />
          </a>
          <Link className={linkRow} to="/api#access">
            <span className="underline underline-offset-4">Get an API key</span>
            <CircleArrowOutUpRightIcon className="size-4 shrink-0" aria-hidden="true" />
          </Link>
        </div>
        <ol className="list-decimal space-y-2 pl-5">
          <li>Open the download link on your iPhone. Then tap <strong>Add Shortcut</strong>.</li>
          <li>In Shortcuts, open <strong>Lynky Authenticated</strong> in the editor.</li>
          <li>Expand <strong>Get Contents of URL</strong> and open <strong>Headers</strong>.</li>
          <li>In <strong>Authorization</strong>, replace <code className="[overflow-wrap:anywhere]">REPLACE_WITH_YOUR_API_KEY</code> with your Lynky key. Keep <code>Bearer</code> and the space before the key.</li>
          <li>Tap <strong>Done</strong>. Keep the shortcut that contains your key private.</li>
          <li>To test the setup, open a page in Safari and select <strong>Share</strong> → <strong>Lynky Authenticated</strong>. If asked, allow the connection to Lynky. Then paste the copied short link.</li>
        </ol>
      </Section>
    </main>
  );
}
