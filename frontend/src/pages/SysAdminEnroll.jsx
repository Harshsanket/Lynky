import { useEffect, useRef, useState } from 'react';
import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { getPasskeyOptions, getSysadminAuthStatus, startSysadminRecovery, startSysadminSetup, verifyPasskey } from '../api/admin.api';
import { TURNSTILE_SITE_KEY } from '../lib/config';
import { loadTurnstileScript } from '../lib/turnstile';
import GuideLink from '../components/GuideLink';
import SysadminPage from '../components/SysadminPage';

const actionStyle = 'self-start bg-ink px-4 py-2.5 text-sm font-medium text-bg-alt hover:opacity-90 disabled:opacity-50';

async function downloadRecoveryPdf(code) {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([480, 310]);
  const body = await pdf.embedFont(StandardFonts.Helvetica);
  const mono = await pdf.embedFont(StandardFonts.CourierBold);
  const ink = rgb(0.12, 0.13, 0.16);
  page.drawText('Lynky Sysadmin recovery code', { x: 44, y: 246, size: 21, font: body, color: ink });
  page.drawText(code, { x: 44, y: 178, size: 32, font: mono, color: ink });
  page.drawText('If your passkey is unavailable, open /sysadmin/recover.', { x: 44, y: 125, size: 12, font: body, color: ink });
  page.drawText('This code is single-use. Keep this file in a secure place.', { x: 44, y: 103, size: 12, font: body, color: ink });
  page.drawText(window.location.origin, { x: 44, y: 65, size: 10, font: body, color: ink });
  const bytes = await pdf.save();
  const objectUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = 'lynky-sysadmin-recovery.pdf';
  link.click();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

function RecoveryChallenge({ onToken }) {
  const element = useRef(null);
  const [status, setStatus] = useState('Loading verification…');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!TURNSTILE_SITE_KEY) return undefined;
    let disposed = false;
    let widgetId;
    let instance;
    const unavailable = () => {
      if (disposed) return;
      onToken('');
      setStatus('Verification failed.');
    };

    loadTurnstileScript().then((turnstile) => {
      if (disposed) return;
      instance = turnstile;
      widgetId = turnstile.render(element.current, {
        sitekey: TURNSTILE_SITE_KEY, action: 'sysadmin_recovery', size: 'compact', 'refresh-expired': 'manual',
        callback: (token) => {
          if (!disposed) { onToken(token); setStatus(''); }
        },
        'expired-callback': () => {
          if (!disposed) { onToken(''); setStatus('Verification expired.'); }
        },
        'error-callback': () => { unavailable(); return true; },
      });
    }).catch(unavailable);

    return () => { disposed = true; if (widgetId !== undefined) instance.remove(widgetId); };
  }, [onToken, attempt]);

  if (!TURNSTILE_SITE_KEY) {
    return import.meta.env.PROD ? <p role="alert" className="text-sm text-dirty">Recovery verification is unavailable.</p> : null;
  }

  return (
    <div>
      <div ref={element} />
      {status && <p role="status" className="text-sm text-ink-soft">{status}</p>}
      {/failed|expired/.test(status) && <button type="button" className="text-sm underline" onClick={() => {
        setStatus('Loading verification…');
        setAttempt((value) => value + 1);
      }}>Retry verification</button>}
    </div>
  );
}

export default function SysAdminEnroll({ mode }) {
  const recovering = mode === 'recovery';
  const [stage, setStage] = useState('loading');
  const [secret, setSecret] = useState('');
  const [token, setToken] = useState('');
  const [challengeVersion, setChallengeVersion] = useState(0);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const running = useRef(false);

  useEffect(() => {
    let disposed = false;
    getSysadminAuthStatus().then(({ data }) => {
      if (disposed) return;
      if (data.kind === mode && data.stage) setStage(data.stage);
      else if (recovering ? data.active : data.configured && !data.active) setStage('start');
      else setStage(data.active && !recovering ? 'active' : 'unavailable');
    }).catch((failure) => {
      if (!disposed) { setError(failure.message); setStage('unavailable'); }
    });
    return () => { disposed = true; };
  }, [mode, recovering]);

  const run = async (work) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (failure) {
      if (failure.data?.code === 'admin_enrollment_expired') setStage('start');
      setError(failure.name === 'NotAllowedError' ? 'Passkey verification was cancelled or timed out. Try again.' : failure.message);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  const begin = (event) => {
    event.preventDefault();
    return run(async () => {
      try {
        if (recovering) await startSysadminRecovery(secret, token);
        else await startSysadminSetup(secret.trim());
        setSecret('');
        setStage('register');
      } finally {
        if (recovering) { setToken(''); setChallengeVersion((value) => value + 1); }
      }
    });
  };

  const register = () => run(async () => {
    const { data } = await getPasskeyOptions('enroll');
    await verifyPasskey('enroll', data.challengeId, await startRegistration({ optionsJSON: data.options }));
    setStage('activate');
  });

  const activate = () => run(async () => {
    const { data } = await getPasskeyOptions('activate');
    const verified = await verifyPasskey('activate', data.challengeId, await startAuthentication({ optionsJSON: data.options }));
    setCode(verified.data.recoveryCode);
    setStage('download');
  });

  const download = () => run(async () => {
    await downloadRecoveryPdf(code);
    setCode('');
    setStage('done');
  });

  return (
    <SysadminPage
      title={recovering ? 'Recover Sysadmin' : 'Set up Sysadmin'}
      intro={recovering ? 'Use your backup code to set up a replacement passkey.' : 'Use an operator-issued token to enroll your first passkey.'}
    >
      <div className="grid max-w-xl gap-3 border-t border-border pt-8">
        <div className="flex min-w-0 flex-col gap-4 border border-border bg-white p-5 sm:p-6">
          {stage === 'loading' && <p role="status" className="text-sm text-ink-soft">Checking setup status…</p>}
          {stage === 'unavailable' && !error && (
            <p className="text-sm text-ink-soft">
              {recovering ? 'Recovery is available after you verify your first passkey and save the backup PDF.' : 'Run the operator setup command to get a one-time token.'}
            </p>
          )}
          {stage === 'active' && <p className="text-sm text-ink-soft">Sysadmin already has an active passkey. You can sign in now.</p>}
          {stage === 'start' && (
            <form className="flex flex-col gap-4" onSubmit={begin}>
              <label className="flex flex-col gap-2 text-sm">
                {recovering ? 'Backup code' : 'One-time setup token'}
                <input type="password" value={secret} onChange={(event) => setSecret(event.target.value)} autoComplete="off" required
                  maxLength={recovering ? 8 : 43} className="border border-border bg-bg-alt px-3 py-2 font-mono" />
              </label>
              {recovering && <RecoveryChallenge key={challengeVersion} onToken={setToken} />}
              <button className={actionStyle} disabled={busy || (recovering && (TURNSTILE_SITE_KEY || import.meta.env.PROD) && !token)}>
                {busy ? 'Verifying…' : 'Continue'}
              </button>
            </form>
          )}
          {stage === 'register' && <button type="button" className={actionStyle} disabled={busy} onClick={register}>Create passkey</button>}
          {stage === 'activate' && <button type="button" className={actionStyle} disabled={busy} onClick={activate}>Verify new passkey</button>}
          {stage === 'download' && <>
            <p className="text-sm text-ink-soft">Save the backup code somewhere you can access without this device. This page offers one download.</p>
            <button type="button" className={actionStyle} disabled={busy} onClick={download}>Download backup code PDF</button>
          </>}
          {stage === 'done' && <p role="status" className="text-sm text-ink-soft">Keep the PDF somewhere safe. Your passkey is ready to use.</p>}
          {error && <p role="alert" className="text-sm text-dirty">{error}</p>}
        </div>
        {recovering && stage === 'unavailable' && !error && (
          <GuideLink to="/sysadmin/setup" label="Set up your first passkey">
            Use a one-time token from the operator.
          </GuideLink>
        )}
        {stage !== 'download' && (
          <GuideLink to="/sysadmin" label="Back to sign-in">
            Open the Sysadmin sign-in page.
          </GuideLink>
        )}
      </div>
    </SysadminPage>
  );
}
