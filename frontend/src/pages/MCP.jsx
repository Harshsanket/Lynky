import { useState } from 'react';
import { CircleArrowOutUpRightIcon, Copy, Check } from 'lucide-react';
import { Link } from 'react-router';
import Section from '../components/Section';
import McpFrame from '../components/api/McpFrame';
import { MCP_ENDPOINT_URL, MCP_SETUP_URL, SITE_URL } from '../lib/config';

const setupCommand = [
  `Help me add an MCP server named lynky using Streamable HTTP at ${MCP_ENDPOINT_URL}.`,
  'Authenticate with Authorization: Bearer <issued Lynky API key>. Use an existing credential reference if available, or show me how to set the key in my MCP client settings or environment. Keep the key out of chat.',
  `If I need a key, direct me to ${SITE_URL}/api#access.`,
  'If you cannot edit my MCP settings, give me copyable instructions for my client with a placeholder for the key.',
  'Once configured, connect and confirm that tools/list includes shorten_url and get_api_usage. Use get_api_usage if an authenticated usage check is needed. Do not create links during setup.',
].join(' ');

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
        <p>Have a Lynky API key ready for your client’s MCP settings or environment.</p>
        <Link
          to="/api#access"
          className="flex items-center justify-between gap-4 border border-(--color-border) bg-(--color-bg-alt) px-4 py-3 text-(--color-ink) hover:text-(--color-clean)"
        >
          <span className="underline underline-offset-4">Get an API key</span>
          <CircleArrowOutUpRightIcon className="size-4 shrink-0" aria-hidden="true" />
        </Link>
      </Section>
      <Section id="manual-setup" mark="Manual setup" title="Add Lynky in your client settings">
        <p>
          Select Streamable HTTP and use the URL and Authorization header below.
          If your client supports environment variable references, you can use one for the key.
        </p>
        <McpFrame />
        <a className="underline underline-offset-4" href={MCP_SETUP_URL}>
          View the MCP setup reference
        </a>
      </Section>
    </main>
  );
}
