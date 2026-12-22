import { useRef, useState } from 'react';
import { CircleArrowOutUpRightIcon, Copy, Check } from 'lucide-react';
import { Link } from 'react-router';
import Section from '../components/Section';
import McpFrame from '../components/api/McpFrame';
import { MCP_ENDPOINT_URL, MCP_SETUP_URL, SITE_URL } from '../lib/config';

const setupCommand = [
  `Help me add an MCP server named lynky using Streamable HTTP at ${MCP_ENDPOINT_URL}.`,
  'Authenticate with Authorization: Bearer <issued Lynky API key>. Use an existing credential reference or show me how to supply the key in my client settings or environment. Keep the key out of chat and logs. Send it only to the server origin above.',
  `If I need a key, direct me to ${SITE_URL}/api#access.`,
  'If you cannot edit my MCP settings, give me copyable instructions for my client with a placeholder for the key.',
  'Once configured, confirm that tools/list includes shorten_url and get_api_usage. Call get_api_usage with no arguments to verify access. Do not create links during setup.',
].join(' ');

export default function MCP() {
  const prompt = useRef(null);
  const [copyStatus, setCopyStatus] = useState('');
  const copied = copyStatus === 'copied';

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(setupCommand);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('failed');
      prompt.current?.focus();
      prompt.current?.select();
    }
  };

  return (
    <main className="mx-auto w-full max-w-210 px-6 py-12 sm:px-8 sm:py-16">
      <header className="pb-10 sm:pb-14">
        <h1 className="font-(family-name:--font-display) text-4xl leading-tight sm:text-5xl">Connect an agent to Lynky</h1>
        <p className="mt-4 max-w-xl text-lg leading-relaxed text-(--color-ink-soft)">
          Shorten a link or check your monthly usage from an agent that supports
          Streamable HTTP and bearer authentication.
        </p>
      </header>

      <Section id="agent-setup" mark="Agent setup" title="Ask your agent to add Lynky">
        <p>Paste this prompt into your agent. Keep your key in the client’s settings or environment and out of chat.</p>
        <div className="border border-border bg-bg-alt">
          <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2">
            <label htmlFor="lynky-setup-prompt" className="font-mono text-xs uppercase tracking-wider">Setup prompt</label>
            <button
              type="button"
              onClick={copyCommand}
              className="inline-flex min-h-10 items-center gap-2 text-sm hover:text-clean"
            >
              {copied ? <Check className="size-4 text-clean" aria-hidden="true" /> : <Copy className="size-4" aria-hidden="true" />}
              {copied ? 'Copied' : 'Copy prompt'}
            </button>
          </div>
          <textarea
            ref={prompt}
            id="lynky-setup-prompt"
            readOnly
            rows={7}
            value={setupCommand}
            className="block w-full resize-y bg-transparent px-4 py-3 font-mono text-sm leading-relaxed"
          />
        </div>
        <span role="status" className={copyStatus === 'failed' ? 'block text-sm text-dirty' : 'sr-only'}>
          {copied ? 'Setup prompt copied.' : copyStatus === 'failed' ? 'The prompt is selected. Use your device’s Copy command.' : ''}
        </span>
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
          Choose Streamable HTTP. Set the server URL below and select bearer
          authentication. If your client asks for a token, enter the key alone.
          For a custom header, use <code>Authorization</code> with <code>Bearer</code> followed by a space and the key.
        </p>
        <label className="grid gap-2 text-sm">
          Server URL
          <input
            type="text"
            readOnly
            value={MCP_ENDPOINT_URL}
            onFocus={(event) => event.currentTarget.select()}
            className="min-w-0 w-full border border-border bg-bg-alt px-3 py-2.5 font-mono text-sm"
          />
        </label>
        <p>For clients that accept <code>mcpServers</code> JSON, replace the placeholder in this example privately.</p>
        <McpFrame />
        <a className="underline underline-offset-4" href={MCP_SETUP_URL}>
          View the MCP setup reference
        </a>
      </Section>

      <Section id="verify" mark="Verify" title="Check the connection without creating a link">
        <p>
          Ask your agent to list Lynky’s tools, then call <code>get_api_usage</code> with
          no arguments. You should see the current month, links used, monthly limit and 12-month total.
        </p>
        <p>
          Each successful <code>shorten_url</code> call uses one slot, even if Lynky
          reuses an existing link. Check for a result before retrying a timeout.
        </p>
        <details className="border-y border-border py-4">
          <summary className="cursor-pointer font-medium">Troubleshoot a connection</summary>
          <ul className="mt-3 list-disc space-y-2 pl-5">
            <li><strong>401</strong> — Check the key and make sure the header includes Bearer only once.</li>
            <li><strong>403</strong> — Check that the key is active and the server URL matches the one above.</li>
            <li><strong>405</strong> — Opening the URL in a browser sends a GET. Connect through a Streamable HTTP client using POST.</li>
            <li><strong>429</strong> — Wait for the time in <code>Retry-After</code>. If the tool reports a monthly quota error, check usage before shortening again.</li>
          </ul>
        </details>
      </Section>
    </main>
  );
}
