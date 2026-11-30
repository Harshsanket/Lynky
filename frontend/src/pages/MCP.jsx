import { useState } from 'react';
import { CircleArrowOutUpRightIcon, Copy, Check } from 'lucide-react';
import { Link } from 'react-router';
import Section from '../components/Section';
import { MCP_SETUP_URL } from '../lib/config';

const setupCommand = `Add the Lynky MCP server. Open ${MCP_SETUP_URL} and follow bootstrap.instructions. Ask me if I have an issued Lynky API key. Use your secure secret input for the key. If I have no key, secure input is unavailable, or the key fails validation, stop before changing your MCP configuration.`;

export default function MCP() {
  const [copyStatus, setCopyStatus] = useState('');
  const copied = copyStatus === 'copied';

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(setupCommand);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('failed');
    }
  };

  return (
    <main className="mx-auto w-full max-w-210 px-6 py-12 sm:px-8 sm:py-16">
      <title>MCP setup · Lynky</title>
      <header className="pb-10 sm:pb-14">
        <h1 className="font-(family-name:--font-display) text-4xl leading-tight sm:text-5xl">Connect an agent to Lynky</h1>
        <p className="mt-4 max-w-xl text-lg leading-relaxed text-(--color-ink-soft)">
          Add Lynky to an agent that supports remote MCP.
        </p>
      </header>

      <Section id="agent-setup" mark="Agent setup" title="Ask your agent to add Lynky">
        <div className="flex items-center justify-between gap-4 border border-(--color-border) bg-(--color-bg-alt) px-4 py-3">
          <p>Copy the setup command and paste it into your agent.</p>
          <button
            type="button"
            onClick={copyCommand}
            className="inline-flex size-10 shrink-0 items-center justify-center border border-(--color-border) text-(--color-ink) hover:text-(--color-clean)"
            aria-label={copied ? 'Setup command copied' : 'Copy setup command'}
            title={copied ? 'Copied' : 'Copy setup command'}
          >
            {copied ? <Check className="size-4 text-(--color-clean)" aria-hidden="true" /> : <Copy className="size-4" aria-hidden="true" />}
          </button>
        </div>
        <span role="status" className={copyStatus === 'failed' ? 'block text-sm text-(--color-dirty)' : 'sr-only'}>
          {copied ? 'Setup command copied.' : copyStatus === 'failed' ? 'Could not copy the setup command. Try again.' : ''}
        </span>
        <p>Have a Lynky API key ready. Enter it when your agent opens its secure input.</p>
        <Link
          to="/api#access"
          className="flex items-center justify-between gap-4 border border-(--color-border) bg-(--color-bg-alt) px-4 py-3 text-(--color-ink) hover:text-(--color-clean)"
        >
          <span className="underline underline-offset-4">Get an API key</span>
          <CircleArrowOutUpRightIcon className="size-4 shrink-0" aria-hidden="true" />
        </Link>
      </Section>
    </main>
  );
}
